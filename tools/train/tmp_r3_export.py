# R3 前置：把学到的 V(PhiVec) 固化成可被 JS 直接执行的权重表。
#
# == 为什么要把 D 段两维清零 ==
# `x.facePotential` / `x.lethalLine` 只有传 opts.actions 时才有值。A4 rollout 内部
# 对每个 rolled state 都重算一遍 enumerateActions 是不可接受的（12 步 x 候选数），
# 所以部署时这两维恒为 0。训练若不跟着置 0，权重会学到部署时永远拿不到的输入，
# 属于典型的 train/serve skew。这里显式清零并重训，让两边口径一致。
# （`x.terminal` 不依赖 actions，保留。）
#
# == 输出 ==
# data/phi-learned-d63.json：mu/sd/w/b（原始尺度），JS 侧一次读入即可跑。
# 网络是 logit = w.(x-mu)/sd + b，单调等价于分数，量纲不重要；但 terminal 时
# JS 侧要自己夹 +-1000（positionValue 原来在内部做这件事）。

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn


def auc_rank(y, s):
    y = np.asarray(y).ravel()
    s = np.asarray(s, dtype=np.float64).ravel()
    n1 = int((y == 1).sum())
    n0 = len(s) - n1
    if n1 == 0 or n0 == 0:
        return float("nan")
    _, inv, counts = np.unique(s, return_inverse=True, return_counts=True)
    csum = np.cumsum(counts)
    avg_rank = (csum - counts) + (counts + 1) / 2.0
    ranks = avg_rank[inv]
    return float((ranks[y == 1].sum() - n1 * (n1 + 1) / 2.0) / (n1 * n0))


def fit(x, y, hidden, epochs, lr, wd, seed):
    torch.manual_seed(seed)
    mu = x.mean(0, keepdim=True)
    sd = x.std(0, keepdim=True).clamp_min(1e-6)
    d = x.shape[1]
    net = nn.Sequential(nn.Linear(d, hidden), nn.ReLU(), nn.Linear(hidden, 1)) if hidden > 0 \
        else nn.Linear(d, 1)
    opt = torch.optim.Adam(net.parameters(), lr=lr, weight_decay=wd)
    lossf = nn.BCEWithLogitsLoss()
    xs = (x - mu) / sd
    for _ in range(epochs):
        opt.zero_grad()
        lossf(net(xs).squeeze(1), y).backward()
        opt.step()
    with torch.no_grad():
        s = net(xs).squeeze(1).numpy()
    return net, mu, sd, s


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="E:/dswork/cardbot/logs/train/phivec_d63")
    ap.add_argument("--out", default="E:/dswork/cardbot/data/phi-learned-d63.json")
    ap.add_argument("--hidden", type=int, default=0, help="0=线性（32 个参数，JS 直算）")
    ap.add_argument("--epochs", type=int, default=800)
    ap.add_argument("--lr", type=float, default=0.02)
    ap.add_argument("--wd", type=float, default=1e-4)
    ap.add_argument("--holdout", type=float, default=0.2)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--keep-d", action="store_true",
                    help="不清零 facePotential/lethalLine（只用于离线分析，导出会 skew）")
    ap.add_argument("--drop", default="",
                    help="逗号分隔，训练时清零这些列（候选间恒定、只贡献平移的特征）")
    args = ap.parse_args()

    info = json.loads(Path(args.src + ".json").read_text(encoding="utf-8"))
    names = info["names"]
    y4 = np.fromfile(args.src + ".y.f32", dtype=np.float32).reshape(-1, 4)
    x = np.fromfile(args.src + ".x.f32", dtype=np.float32).reshape(y4.shape[0], -1)
    yv, frac, gid = y4[:, 0], y4[:, 1], y4[:, 2].astype(np.int64)
    n, d = x.shape

    zeroed = []
    if not args.keep_d:
        for nm in ("x.facePotential", "x.lethalLine"):
            if nm in names:
                x[:, names.index(nm)] = 0.0
                zeroed.append(nm)
    # --drop：候选之间近似恒定的列。rollout 的叶子比较是「同一时刻的多个候选」，
    # `x.turn` / 双方牌库数在这组候选里几乎一样，只会给所有候选叠加同一个平移，
    # 对 argmax 零贡献，却会占用线性模型的权重并把 logloss 拟合的部分容量吸走。
    # 关掉它们，模型就只能去解释真正在候选间变化的东西。
    dropped = []
    if args.drop:
        for nm in [s.strip() for s in args.drop.split(",") if s.strip()]:
            if nm not in names:
                print(f"[warn] --drop 未知列 {nm}")
                continue
            x[:, names.index(nm)] = 0.0
            dropped.append(nm)
    print(f"[R3] samples {n}  dim {d}  zeroed {zeroed or 'none'}  dropped {dropped or 'none'}")

    xt, yt = torch.from_numpy(x), torch.from_numpy(yv)

    # 按局切报诚实 AUC（全样本数字必然虚高，别报）
    nGames = int(gid.max()) + 1
    nTe = max(1, int(nGames * args.holdout))
    teG = np.zeros(nGames, dtype=bool)
    teG[np.random.default_rng(args.seed).permutation(nGames)[:nTe]] = True
    mTe = teG[gid]
    mTr = ~mTe
    net_g, gmu, gsd, _ = fit(xt[torch.from_numpy(mTr)], yt[torch.from_numpy(mTr)], args.hidden,
                             args.epochs, args.lr, args.wd, args.seed)
    with torch.no_grad():
        s_te = net_g((xt[torch.from_numpy(mTe)] - gmu) / gsd).squeeze(1).numpy()
    for bn, m in (("all", np.ones(int(mTe.sum()), dtype=bool)),
                  ("early", frac[mTe] < 0.25)):
        if m.sum() < 50:
            continue
        print(f"  holdout AUC {bn:6s} n={int(m.sum()):6d}  {auc_rank(yv[mTe][m], s_te[m]):.4f}")

    # 部署用：全量重训
    net, mu, sd, s_all = fit(xt, yt, args.hidden, args.epochs, args.lr, args.wd, args.seed)
    print(f"  full-sample AUC {auc_rank(yv, s_all):.4f}  (虚高，仅记录)")

    payload = {
        "version": 1,
        "kind": "mlp" if args.hidden > 0 else "linear",
        "hidden": args.hidden,
        "names": names,
        "mu": [float(v) for v in mu.squeeze(0)],
        "sd": [float(v) for v in sd.squeeze(0)],
        "zeroed": zeroed,
        "dropped": dropped,
        "train": {
            "deckIndex": info.get("deckIndex"),
            "deckName": info.get("deckName"),
            "weights": info.get("weights"),
            "samples": int(n),
            "games": int(nGames),
        },
    }
    if args.hidden > 0:
        first, last = net[0], net[2]
        payload["w1"] = first.weight.detach().cpu().numpy().tolist()
        payload["b1"] = first.bias.detach().cpu().numpy().tolist()
        payload["w2"] = last.weight.detach().squeeze(0).cpu().numpy().tolist()
        payload["b2"] = float(last.bias.item())
    else:
        w = (net.weight.detach().squeeze(0) / sd.squeeze(0)).cpu().numpy()
        b = float(net.bias.item() - (net.weight.detach().squeeze(0) * mu.squeeze(0)
                                     / sd.squeeze(0)).sum().item())
        # 清零维显式置 0：输入恒 0 时 w 的取值在数学上无影响，但留着 1e-15 的
        # 残值会让「部署时这维确实没用上」这件事在权重表里看不出来。
        for nm in zeroed:
            w[names.index(nm)] = 0.0
        payload["w"] = [float(v) for v in w]
        payload["b"] = b
        print("\n  [原始尺度权重，正=局面越好；D 段两维已清零故为 0]")
        for i in np.argsort(-np.abs(w)):
            print(f"    {names[i]:20s} {w[i]:+9.4f}")

    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    print(f"\n[导出] {args.out}  ({payload['kind']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
