"""离线重校准 `win` 头：用「学生自对弈分布」的样本重训，检验头到底能不能学到排序。

背景（M4 preflight §7.2）：冻结的 `win` 头在学生自对弈局面上市 AUC ≈0.50，而它在
BC 数据（heuristic 路线）上是 0.7665（前 1/4）。两种可能：
  1. 头表达力/特征够，只是没见过这个分布 → 用该分布重训应当显著 >0.5；
  2. 单帧信息本身不足（MCTS 需要的「胜负可判读性」在这类局面里不存在）→ 重训也只能到 0.5–0.6。

本脚本只给证据，不改策略：enc/cand/q 全部冻结，只动 `win` 头参数。

输入：`--src` 是 `value_auc.py --dump` 产出的 npz（x = 原始 obs f16、y = 0/1）。
输出：同分布（随机 20% 留出）AUC + held-out（默认 `E:/bc/heldout_2k.bcx`）AUC，
      用来区分「学到了」和「只是记住了」。

用法：
  python tools/train/win_recal.py --src E:/bc/selfplay_all.npz
"""
import argparse
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))


def auc_rank(v, y):
    from value_pretrain import auc_rank as _a
    return _a(v, y)


def buckets(v, y, frac):
    out = []
    for lo, hi, name in [(0.0, 0.25, "局内前 1/4"), (0.25, 0.5, "1/4-2/4"),
                         (0.5, 0.75, "2/4-3/4"), (0.75, 1.01, "后 1/4")]:
        sel = (frac >= lo) & (frac < hi)
        if sel.sum() < 50:
            out.append((name, float("nan"), int(sel.sum())))
        else:
            out.append((name, auc_rank(v[sel], y[sel]), int(sel.sum())))
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="value_auc.py --dump 产出的 npz")
    ap.add_argument("--init", default="logs/train/ppo_dh2.pt", help="提供冻结 enc 的存档")
    ap.add_argument("--heldout", default="E:/bc/heldout_2k.bcx")
    ap.add_argument("--mode", default="raw", choices=["raw", "h"],
                    help="win 头吃什么：raw=原始 obs（§7.2 最优）/ h=enc 输出")
    ap.add_argument("--hidden", type=int, default=128)
    ap.add_argument("--epochs", type=int, default=60)
    ap.add_argument("--batch", type=int, default=4096)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--val-frac", type=float, default=0.2)
    ap.add_argument("--group-split", action="store_true",
                    help="按局切分留出集（推荐：避免同局相邻步泄漏）")
    ap.add_argument("--mix-cache", default=None,
                    help="可选：额外混入 BC 分布（cache 目录，含 states.f16/wins.npy/meta.json）")
    ap.add_argument("--mix-n", type=int, default=0,
                    help="混入多少步（0 = 与自对弈样本等量）")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--out", default=None, help="可选：把重校准后的 win 头存成 pt")
    args = ap.parse_args(argv)

    import torch

    dev = args.device
    torch.manual_seed(args.seed)
    rng = np.random.default_rng(args.seed)

    d = np.load(args.src)
    x, y, frac = d["x"], d["y"].astype(np.float32), d["frac"]
    n, obs_dim = x.shape
    print(f"样本         {n} 步 / 正样本 {float(y.mean()):.3f} / obs {obs_dim}")
    print(f"标签分布     y=1 {int(y.sum())}  y=0 {int(n - y.sum())}")

    perm = rng.permutation(n)
    nval = int(n * args.val_frac)
    va_idx, tr_idx = perm[:nval], perm[nval:]
    if args.group_split:
        # 同局相邻步高度相关：随机切步会把同一局的片段同时放进训练和留出，
        # 让 AUC 虚高。按局切分才是「没见过这局」的估计。
        if "gid" not in d:
            raise SystemExit("--group-split 需要 npz 里有 gid（value_auc.py --dump 新版才有）")
        gid = d["gid"]
        uniq = np.unique(gid)
        rng.shuffle(uniq)
        k = int(len(uniq) * args.val_frac)
        va_g, tr_g = set(uniq[:k].tolist()), set(uniq[k:].tolist())
        m = np.isin(gid, list(va_g))
        va_idx, tr_idx = np.where(m)[0], np.where(~m)[0]
        print(f"切分口径     按局（留出 {len(va_g)} 局 / 训练 {len(tr_g)} 局）")
    else:
        print("切分口径     按步随机（同局相邻步会跨集，AUC 偏乐观）")
    print(f"切分         训练 {len(tr_idx)} / 同分布留出 {len(va_idx)}")
    print(f"留出集正样本 {float(y[va_idx].mean()):.3f}")

    xtr_np, ytr_np = x[tr_idx], y[tr_idx]
    if args.mix_cache:
        import json
        cc = Path(args.mix_cache)
        meta = json.loads((cc / "meta.json").read_text(encoding="utf-8"))
        cw = np.load(cc / "wins.npy")
        pool_i = np.where(cw >= 0)[0]
        mn = args.mix_n or len(tr_idx)
        pick = rng.choice(pool_i, size=min(mn, pool_i.size), replace=False)
        mm = np.memmap(cc / "states.f16", dtype="<f2", mode="r",
                       shape=(int(meta["steps"]), int(meta["obs_dim"])))
        mx = np.stack([mm[i].copy() for i in pick]).astype(np.float16)
        my = (cw[pick] == 1).astype(np.float32)
        xtr_np = np.concatenate([xtr_np, mx])
        ytr_np = np.concatenate([ytr_np, my])
        print(f"混入 BC      {cc}  取 {len(pick)} 步（正样本 {float(my.mean()):.3f}）"
              f" → 训练合计 {len(ytr_np)}")

    from env_client import build_net
    in_dim = obs_dim if args.mode == "raw" else 256
    net = build_net(dev, win_head=True)
    blob = torch.load(args.init, map_location=dev, weights_only=False)
    sd = blob.get("state_dict") or blob.get("net") or blob
    net.load_state_dict(sd, strict=False)
    for p in net.parameters():
        p.requires_grad_(False)
    head = torch.nn.Sequential(torch.nn.Linear(in_dim, args.hidden), torch.nn.ReLU(),
                               torch.nn.Linear(args.hidden, 1)).to(dev)
    print(f"win 头       {args.mode}:{in_dim} -> {args.hidden} -> 1（策略支路冻结）")

    def feats(xb):
        xt = torch.from_numpy(xb).to(dev).float()
        if args.mode == "raw":
            return xt
        with torch.no_grad():
            return net.enc(xt)

    xtr, ytr = torch.from_numpy(xtr_np).to(dev).float(), torch.from_numpy(ytr_np).to(dev)
    xva, yva = torch.from_numpy(x[va_idx]).to(dev).float(), torch.from_numpy(y[va_idx]).to(dev)
    if args.mode != "raw":
        with torch.no_grad():
            xtr, xva = net.enc(xtr), net.enc(xva)

    opt = torch.optim.AdamW(head.parameters(), lr=args.lr, weight_decay=1e-4)
    lossf = torch.nn.BCEWithLogitsLoss()
    bs = args.batch
    best = -1.0
    for ep in range(1, args.epochs + 1):
        head.train()
        idx = torch.randperm(xtr.shape[0], device=dev)
        tot = 0.0
        for i in range(0, xtr.shape[0], bs):
            j = idx[i:i + bs]
            opt.zero_grad()
            loss = lossf(head(xtr[j]).squeeze(-1), ytr[j])
            loss.backward()
            opt.step()
            tot += float(loss) * j.numel()
        if ep % 10 == 0 or ep == 1:
            head.eval()
            with torch.no_grad():
                pv = head(xva).squeeze(-1).float().cpu().numpy()
            a = auc_rank(pv, yva.cpu().numpy())
            best = max(best, a)
            print(f"epoch {ep:3d}  loss {tot / xtr.shape[0]:.4f}  同分布留出 AUC {a:.4f}")

    head.eval()
    with torch.no_grad():
        pv = head(xva).squeeze(-1).float().cpu().numpy()
    pv_np = pv
    print(f"\n同分布（学生自对弈）AUC 全部 = {auc_rank(pv_np, yva.cpu().numpy()):.4f}"
          f"  最好 {best:.4f}")
    for name, a, cnt in buckets(pv_np, yva.cpu().numpy(), frac[va_idx]):
        print(f"  {name:<12} = {a:.4f}  (n={cnt})" if a == a else f"  {name:<12} = 样本不足")

    ho = Path(args.heldout)
    if ho.exists():
        from value_pretrain import scan
        dd = scan(ho, with_states=True)
        keep = dd["wins"] >= 0
        hx = torch.from_numpy(dd["state"][keep]).to(dev).float()
        hy = dd["wins"][keep].astype(np.float64)
        hfrac = dd["pos"][keep] / np.maximum(1, dd["nsteps"][keep] - 1)
        if args.mode != "raw":
            with torch.no_grad():
                hx = net.enc(hx)
        with torch.no_grad():
            hv = head(hx).squeeze(-1).float().cpu().numpy()
        print(f"\nheld-out    {ho}  {len(hy)} 步 / {dd['games']} 局")
        print(f"  AUC 全部        = {auc_rank(hv, hy):.4f}")
        for name, a, cnt in buckets(hv, hy, hfrac):
            print(f"  {name:<12} = {a:.4f}  (n={cnt})" if a == a else f"  {name:<12} = 样本不足")
    else:
        print(f"\nheld-out 不存在：{ho}")

    if args.out:
        torch.save({"head": head.state_dict(), "mode": args.mode, "hidden": args.hidden,
                    "in_dim": in_dim, "src": str(args.src)}, args.out)
        print(f"\n已保存 {args.out}")


if __name__ == "__main__":
    main()
