#!/usr/bin/env python
"""value 头胜负监督预训练（M3 → M4 的前置修复）。

为什么需要：`ppo_train.py` 的 `load_init` 把 `value.*` 整个丢弃重置（BC 只用 CE 训
策略，那个头是随机构造出来的），所以每次 PPO 都从零学价值。实测三个存档的 value
AUC 全在 0.46–0.53，最好的策略配最差的价值 —— M4 的 MCTS 会是用噪声导航。

数据从哪来：`.bcx` 每局 header 都带该局最终 winner（1 我 / 2 敌 / 0 平），而每一步
记录都属于某一局，于是「每步 → 该局胜负」是现成的标签，零额外生成成本，不需要再
跑一次环境。

口径：value 头输出 logit，目标 winner∈{0,1}，BCE。AUC 只看排序，与 PPO 的 ±折扣
回报目标同向，PPO 微调时会自行校准尺度。

判据：held-out 局内前 1/4 的 AUC > 0.65（`docs/m4-preflight.md` §7 的门槛）。
局内前 1/4 单独看，是因为 MCTS 真正需要的是「开局就分清好坏」，而不是「终局前
必然知道结果」——后者用 winner 标签会轻易刷出很高的总体 AUC，但毫无用处。

缓存（与 bc_train.py 的 cache 同目录，向后兼容地多三个文件）：
  wins.npy   (N,)  int8   1 我赢 / 0 敌赢 / -1 平（训练时丢弃）
  pos.npy    (N,)  int16  该步在本局内的序号
  nsteps.npy (N,)  int16  该局总步数
行号与 `states.f16` 一致（都按 .bcx 的步序）。
"""
import argparse
import json
import mmap
import struct
import sys
import time
from pathlib import Path

import numpy as np

HDR = struct.Struct("<4s10I")
GAME = struct.Struct("<IBBHII")
STEP = struct.Struct("<HH")


def scan(src: Path, with_states: bool = False) -> dict:
    """走一遍 .bcx，抽每步所属局的 winner。with_states 时才拷贝 obs（否则只读头部）。

    只读 header 与每步的 4 字节头，候选段整个跳过 —— 4.4M 步约 6 秒。
    """
    f = open(src, "rb")
    mm = mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ)
    try:
        (magic, version, _g_dim, cand_dim, obs_dim, _cand_slots,
         _n_class, games, teacher, _mirror, _res) = HDR.unpack_from(mm, 0)
        if magic != b"BCX1":
            raise SystemExit(f"{src} 不是 BCX1 数据集（魔数 {magic!r}）")
        score_bytes = 1 if version >= 2 else 0
        off = HDR.size
        wins, pos, nsteps = [], [], []
        blocks = [] if with_states else None
        for _gi in range(games):
            _seed, _seat, winner, _turns, ns, _deck = GAME.unpack_from(mm, off)
            off += GAME.size
            w = 1 if winner == 1 else (0 if winner == 2 else -1)
            for si in range(ns):
                n, _label = STEP.unpack_from(mm, off)
                off += STEP.size
                if with_states:
                    blocks.append(np.frombuffer(mm, dtype="<f2", count=obs_dim, offset=off).copy())
                off += obs_dim * 2 + n * cand_dim * 2 + n * 2 * score_bytes
                wins.append(w)
                pos.append(si)
                nsteps.append(ns)
        if off != len(mm):
            raise SystemExit(f"解析完 {off} 字节，文件 {len(mm)} 字节 —— 格式与读取端不一致")
    finally:
        mm.close()
        f.close()
    st = np.stack(blocks).astype(np.float32) if with_states and blocks else None
    return dict(wins=np.asarray(wins, np.int8), pos=np.asarray(pos, np.int16),
                nsteps=np.asarray(nsteps, np.int16), state=st, obs_dim=obs_dim,
                cand_dim=cand_dim, games=games, teacher=teacher)


def value_forward(net, x, mode: str, head: str = "value"):
    """评估支路的前向。mode 决定它吃哪一部分特征（策略侧 enc/cand/q 全不参与）。

    head="value" 是拟合折扣回报的那个头，head="win" 是拟合「本局最终获胜概率」
    的那个头。两者结构相同、输入相同，区别只在训练目标和它在 MCTS 里的角色：
    MSE 拟合回报的最优解在早期局面近乎常数，BCE 拟合胜负才保留排序。
    """
    import torch

    if mode == "raw":
        z = x
    else:
        h = net.enc(x)
        z = h if mode == "h" else torch.cat([h, x], dim=-1)
    return getattr(net, head)(z).squeeze(-1)


def auc_rank(v: np.ndarray, y: np.ndarray) -> float:
    """Mann-Whitney U 的秩形式，并列取平均秩。"""
    v = np.asarray(v, np.float64)
    y = np.asarray(y, np.int64)
    n1 = int((y == 1).sum())
    n0 = int((y == 0).sum())
    if n1 == 0 or n0 == 0:
        return float("nan")
    order = np.argsort(v, kind="mergesort")
    sv = v[order]
    ranks = np.empty(len(v), np.float64)
    i = 0
    while i < len(sv):
        j = i
        while j + 1 < len(sv) and sv[j + 1] == sv[i]:
            j += 1
        ranks[order[i:j + 1]] = (i + j) / 2.0 + 1.0
        i = j + 1
    return float((ranks[y == 1].sum() - n1 * (n1 + 1) / 2.0) / (n1 * n0))


def report(name: str, v: np.ndarray, y: np.ndarray, pos: np.ndarray, nsteps: np.ndarray) -> dict:
    """整体 AUC + 局内四个分位桶（与 tools/train/value_auc.py 同一口径）。"""
    frac = pos.astype(np.float64) / np.maximum(1, (nsteps - 1).astype(np.float64))
    edges = [0.0, 0.25, 0.5, 0.75, 1.0001]
    names = ["局内前 1/4", "1/4–2/4", "2/4–3/4", "后 1/4（含末步）"]
    out = dict(overall=auc_rank(v, y), pos_rate=float((y == 1).mean()),
               vmin=float(v.min()), vmax=float(v.max()), vmean=float(v.mean()), buckets={})
    print(f"{name}  总体 AUC {out['overall']:.4f}   正样本 {out['pos_rate']:.3f}   "
          f"value 范围 [{out['vmin']:+.3f}, {out['vmax']:+.3f}] 均值 {out['vmean']:+.3f}")
    for i in range(4):
        m = (frac >= edges[i]) & (frac < edges[i + 1])
        a = auc_rank(v[m], y[m])
        out["buckets"][names[i]] = a
        print(f"    {names[i]:<16} n={int(m.sum()):>7}  AUC {a:.4f}")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="用 .bcx 的终局 winner 监督预训练 value 头")
    ap.add_argument("--cache", default="E:/bc/cache_100k", help="bc_train.py 的缓存目录（提供 states.f16）")
    ap.add_argument("--src", default="E:/bc/m2_100k.bcx", help="与 cache 对应的 .bcx，用来取 winner")
    ap.add_argument("--init", default="E:/bc/bc_100k.pt", help="起点权重（BC 学生网），value 头会被重新初始化再训")
    ap.add_argument("--out", default="logs/train/value_pre.pt")
    ap.add_argument("--head", default="value", choices=["value", "win"],
                    help="value=拟合折扣回报（MSE 语义，PPO 内部用）/ "
                         "win=拟合本局最终获胜（BCE 语义，MCTS 评估用）")
    ap.add_argument("--heldout", default="E:/bc/heldout_2k.bcx", help="独立生成的 held-out，报 AUC 用")
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--batch", type=int, default=4096)
    ap.add_argument("--lr-head", type=float, default=2e-3, help="value 头学习率")
    ap.add_argument("--lr-trunk", type=float, default=0.0, help=">0 时解冻 enc（会动策略特征，默认冻结）")
    ap.add_argument("--value-hidden", type=int, default=0,
                    help=">0 时把 value 头换成 Linear(dim,vh)+ReLU+Linear(vh,1)（不动策略，默认沿用单层）")
    ap.add_argument("--value-input", default="h", choices=["h", "raw", "both"],
                    help="value 支路吃哪部分特征：h=enc 输出 / raw=原始 obs / both=拼接")
    ap.add_argument("--hidden", type=int, default=512)
    ap.add_argument("--model", type=int, default=256)
    ap.add_argument("--cand-hidden", type=int, default=128)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--rescan", action="store_true", help="忽略缓存里的 wins.npy，重扫 .bcx")
    ap.add_argument("--eval-only", action="store_true",
                    help="不训练，只报 --init 在 held-out 上的 AUC（用来检查 PPO 训练有没有把评估头训坏）")
    args = ap.parse_args(argv)

    import torch
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from env_client import build_net

    dev = args.device
    cache = Path(args.cache)
    meta = json.loads((cache / "meta.json").read_text(encoding="utf-8"))
    n_total, obs_dim = int(meta["steps"]), int(meta["obs_dim"])

    wpath, ppath, nspath = cache / "wins.npy", cache / "pos.npy", cache / "nsteps.npy"
    if wpath.exists() and not args.rescan:
        wins, pos, ns = np.load(wpath), np.load(ppath), np.load(nspath)
        print(f"标签        复用 {wpath}（{len(wins)} 步）")
    else:
        print(f"标签        扫描 {args.src} 取 winner（只读头部，不碰候选段）")
        t0 = time.time()
        d = scan(Path(args.src))
        wins, pos, ns = d["wins"], d["pos"], d["nsteps"]
        np.save(wpath, wins)
        np.save(ppath, pos)
        np.save(nspath, ns)
        print(f"             {len(wins)} 步 / {time.time() - t0:.1f}s")
    if len(wins) != n_total:
        raise SystemExit(f"wins {len(wins)} 条，cache 里 {n_total} 步 —— 两者不是同一个 .bcx")
    print(f"胜/负/平     {int((wins == 1).sum())} / {int((wins == 0).sum())} / {int((wins == -1).sum())}"
          f"  （平局 {float((wins == -1).mean()):.2%} 丢弃）")

    states = np.memmap(cache / "states.f16", dtype="<f2", mode="r", shape=(n_total, obs_dim))
    pool = np.where(wins >= 0)[0]
    w_lab = wins.astype(np.float64)

    print(f"held-out    {args.heldout}")
    ho = scan(Path(args.heldout), with_states=True)
    ho_keep = ho["wins"] >= 0
    ho_x = ho["state"][ho_keep]
    ho_y = ho["wins"][ho_keep].astype(np.float64)
    ho_pos, ho_ns = ho["pos"][ho_keep], ho["nsteps"][ho_keep]
    print(f"             {len(ho_y)} 步 / {ho['games']} 局")

    net = build_net(dev, hidden=args.hidden, model=args.model, cand_hidden=args.cand_hidden,
                    win_head=args.head == "win")
    if args.value_input != "h" or args.value_hidden > 0:
        # enc 冻结时 value 头只剩 Linear(256,1) 这 257 个参数，表达力就是「给定特征下
        # 的天花板」（实测前 1/4 AUC 卡在 0.585）。换成独立小 MLP 能提高上限，而
        # enc/cand/q 一个参数都不动 —— 策略一致率必然保持 0.8132。
        in_dim = {"h": args.model, "raw": obs_dim, "both": args.model + obs_dim}[args.value_input]
        if args.value_hidden > 0:
            new = torch.nn.Sequential(
                torch.nn.Linear(in_dim, args.value_hidden), torch.nn.ReLU(),
                torch.nn.Linear(args.value_hidden, 1)).to(dev)
            print(f"{args.head} 头     {args.value_input}:{in_dim} → {args.value_hidden} → 1（策略支路冻结）")
        else:
            new = torch.nn.Linear(in_dim, 1).to(dev)
            print(f"{args.head} 头     {args.value_input}:{in_dim} → 1（策略支路冻结）")
        setattr(net, args.head, new)
    mod = getattr(net, args.head)
    sd_path = Path(args.init)
    if sd_path.exists():
        blob = torch.load(sd_path, map_location=dev, weights_only=False)
        # PPO 存档键名是 net，BC 存档是 state_dict：只认一个的话，另一种会静默
        # 退化成「整个网络随机初始化」，AUC 掉到 0.5 还查不出原因。
        sd = blob.get("state_dict") or blob.get("net") or blob
        if not args.eval_only:
            # --eval-only 时不重建评估头，存档里的权重原样吃下
            sd = {k: v for k, v in sd.items()
                  if not (k.startswith("value.") or k.startswith("win."))}
        net.load_state_dict(sd, strict=False)
        got = [p.detach().std().item() for p in mod.parameters()]
        print(f"起点         {sd_path}  载入 enc/cand/q，{args.head} 头"
              f"{'沿用存档' if args.eval_only else '重新初始化'}"
              f"（头参数 std {got[0]:.4f}）")
    else:
        print(f"起点         {sd_path} 不存在 —— 全部随机初始化")

    for p in net.parameters():
        p.requires_grad_(False)
    for p in mod.parameters():
        p.requires_grad_(True)
    groups = [{"params": list(mod.parameters()), "lr": args.lr_head}]
    if args.lr_trunk > 0:
        # 只有 enc 会收到评估损失的梯度；cand/q 留着不动，策略头一半就保住了。
        trunk = list(net.enc.parameters())
        for p in trunk:
            p.requires_grad_(True)
        groups.append({"params": trunk, "lr": args.lr_trunk})
        print(f"注意         enc 已解冻（lr {args.lr_trunk:g}），策略特征会漂移，跑完要验一致率")
    opt = torch.optim.AdamW(groups, weight_decay=1e-4)
    lossf = torch.nn.BCEWithLogitsLoss()

    @torch.no_grad()
    def predict(x_np: np.ndarray) -> np.ndarray:
        net.eval()
        out = []
        for i in range(0, len(x_np), 8192):
            xb = torch.from_numpy(np.ascontiguousarray(x_np[i:i + 8192])).to(dev).float()
            out.append(value_forward(net, xb, args.value_input, args.head).float().cpu().numpy())
        return np.concatenate(out) if out else np.zeros(0, np.float32)

    print("\n== 预训练前 ==")
    base = report("init", predict(ho_x), ho_y, ho_pos, ho_ns)
    if args.eval_only:
        return 0

    best = -1.0
    hist = []
    rng = np.random.default_rng(args.seed)
    for ep in range(args.epochs):
        net.train()
        order = rng.permutation(pool)
        t0 = time.time()
        tot, lsum, nb = 0, 0.0, 0
        for i in range(0, len(order), args.batch):
            idx = order[i:i + args.batch]
            if len(idx) < 2:
                continue
            xb = torch.from_numpy(np.ascontiguousarray(states[idx])).to(dev).float()
            yb = torch.from_numpy(w_lab[idx]).to(dev).float()
            v = value_forward(net, xb, args.value_input, args.head)
            loss = lossf(v, yb)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_([p for g in opt.param_groups for p in g["params"]], 1.0)
            opt.step()
            tot += int(yb.numel())
            lsum += float(loss.detach())
            nb += 1
        print(f"\n== epoch {ep + 1}/{args.epochs}  loss {lsum / max(1, nb):.4f}  "
              f"{tot} 步  {time.time() - t0:.1f}s ==")
        rep = report("eval", predict(ho_x), ho_y, ho_pos, ho_ns)
        front = rep["buckets"]["局内前 1/4"]
        hist.append(dict(epoch=ep + 1, loss=round(lsum / max(1, nb), 4), **rep))
        if front > best:
            best = front
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            torch.save(dict(state_dict=net.state_dict(), hidden=args.hidden, model=args.model,
                            cand_hidden=args.cand_hidden, value_pretrained=True,
                            value_hidden=args.value_hidden, value_input=args.value_input,
                            head=args.head, win_head=args.head == "win",
                            front_auc=front, overall_auc=rep["overall"], epoch=ep + 1, hist=hist),
                       args.out)
            print(f"  ↑ 存盘 {args.out}（局内前 1/4 AUC {front:.4f}）")

    print(f"\n最好局内前 1/4 AUC {best:.4f}  （起点 {base['buckets']['局内前 1/4']:.4f}，门槛 0.65）")
    print(f"判据 {'通过' if best > 0.65 else '未通过'} —— 存盘 {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
