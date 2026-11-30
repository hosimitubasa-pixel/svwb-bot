# R2 验收：V 吃 ΦVec 到底有没有用，以及**早期桶**有没有涨。
#
# == 为什么门槛是「早期桶」而不是全桶 ==
# R1 已经量清楚：ΦVec 相对 Φ 标量涨的 +0.11 全在后期桶，早期桶 (0,0.25)
# 0.5661 对 0.5667 基本持平。所以「堆状态特征」对早期没有增益这件事，
# 必须在 R2 用同一个门槛再验一次；只看全桶会被后期掩盖。
#
# == 口径 ==
# 数据是 deck63 同一批 116,218 个决策点：
#   raw   = auc_phi_d63.obs.f16   (532 维 encoded obs)
#   phi   = phivec_d63.x.f32      (32 维手工 ΦVec)
# 两者逐行对齐已单独校验过（phi/y/frac 三列 0 偏差）。
# 门槛数字 0.7203 / 0.5667 来自 dh_pre_raw128.pt / Φ 在**同一批点、全样本口径**
# 的结果，所以主判定用全样本模型，分组切分只作稳健性检查。

import argparse
import sys

import numpy as np
import torch
import torch.nn as nn


def auc_rank(y, s):
    """Mann-Whitney AUC，带并列处理（Φ 系特征并列极多，不处理会偏）。"""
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


def buckets(frac):
    return [
        ("early (0,0.25)", frac < 0.25),
        ("mid-early (0.25,0.5)", (frac >= 0.25) & (frac < 0.5)),
        ("mid-late (0.5,0.75)", (frac >= 0.5) & (frac < 0.75)),
        ("late (0.75,1]", frac >= 0.75),
    ]


def fit(x_tr, y_tr, x_te, hidden, epochs, lr, wd, seed):
    """标准化统计只取训练段（避免测试段泄漏）。hidden=0 即线性。"""
    torch.manual_seed(seed)
    mu = x_tr.mean(0, keepdim=True)
    sd = x_tr.std(0, keepdim=True).clamp_min(1e-6)
    d = x_tr.shape[1]
    if hidden > 0:
        net = nn.Sequential(nn.Linear(d, hidden), nn.ReLU(), nn.Linear(hidden, 1))
    else:
        net = nn.Linear(d, 1)
    opt = torch.optim.Adam(net.parameters(), lr=lr, weight_decay=wd)
    lossf = nn.BCEWithLogitsLoss()
    xs, xte = (x_tr - mu) / sd, (x_te - mu) / sd
    for _ in range(epochs):
        opt.zero_grad()
        lossf(net(xs).squeeze(1), y_tr).backward()
        opt.step()
    with torch.no_grad():
        return net(xs).squeeze(1).numpy(), net(xte).squeeze(1).numpy()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="E:/dswork/cardbot/logs/train/phivec_d63")
    ap.add_argument("--obs", default="E:/dswork/cardbot/logs/train/auc_phi_d63.obs.f16")
    ap.add_argument("--obs-dim", type=int, default=532)
    ap.add_argument("--epochs", type=int, default=400)
    ap.add_argument("--lr", type=float, default=0.01)
    ap.add_argument("--wd", type=float, default=1e-4)
    ap.add_argument("--hidden", type=int, default=128,
                    help="0=线性；128 对齐 dh_pre_raw128.pt 的口径")
    ap.add_argument("--holdout", type=float, default=0.2)
    ap.add_argument("--seed", type=int, default=1)
    args = ap.parse_args()

    y4 = np.fromfile(args.src + ".y.f32", dtype=np.float32).reshape(-1, 4)
    n = y4.shape[0]
    obs = np.fromfile(args.obs, dtype=np.float16)
    assert obs.size == n * args.obs_dim, f"obs 尺寸不符 {obs.size} != {n}*{args.obs_dim}"
    raw = obs.reshape(n, args.obs_dim).astype(np.float32)
    phi = np.fromfile(args.src + ".x.f32", dtype=np.float32).reshape(n, -1)
    assert phi.shape[0] == n

    yv = y4[:, 0]
    frac = y4[:, 1]
    gid = y4[:, 2].astype(np.int64)
    nGames = int(gid.max()) + 1
    print(f"[R2] samples {n}  raw {raw.shape[1]}  phi {phi.shape[1]}  games {nGames}")

    nTe = max(1, int(nGames * args.holdout))
    teG = np.zeros(nGames, dtype=bool)
    teG[np.random.default_rng(args.seed).permutation(nGames)[:nTe]] = True
    mTe = teG[gid]

    groups = [
        ("raw", raw),
        ("raw+phi", np.hstack([raw, phi])),
        ("phi", phi),
    ]
    res = {}
    for name, X in groups:
        xt = torch.from_numpy(X)
        yt = torch.from_numpy(yv)
        # 全样本（主判定口径，与 0.7203 / 0.5667 同口径）
        s_all, _ = fit(xt, yt, xt, args.hidden, args.epochs, args.lr, args.wd, args.seed)
        # 按局切（稳健性检查）
        mtr, mte = ~mTe, mTe
        _, s_te = fit(xt[torch.from_numpy(mtr)], yt[torch.from_numpy(mtr)],
                      xt[torch.from_numpy(mte)], args.hidden, args.epochs, args.lr, args.wd,
                      args.seed)
        res[name] = {"all": auc_rank(yv, s_all), "s": s_all,
                     "g": auc_rank(yv[mte], s_te), "s_te": s_te}

    print(f"\n  [全样本 / 有局内泄漏，只作参照]  hidden={args.hidden}")
    for name, _ in groups:
        print(f"    {name:8s} AUC {res[name]['all']:.4f}")
    print(f"\n  [按局切 / 主判定口径]  test {int(mTe.sum())} pts  ({nTe} games)")
    for name, _ in groups:
        print(f"    {name:8s} AUC {res[name]['g']:.4f}")

    # 分桶必须用 hold-out 分数：全样本模型的分数里含着本局标签，
    # 早期桶会因此虚高到 0.87 这种不可能的值（实测过）。
    print("\n  [分桶 AUC / 按局切，只在 hold-out 局上算]")
    y_te, f_te = yv[mTe], frac[mTe]
    early_ok = None
    for bn, m in buckets(f_te):
        if m.sum() < 50:
            continue
        row = {name: auc_rank(y_te[m], res[name]["s_te"][m]) for name, _ in groups}
        print(f"    {bn:22s} n={int(m.sum()):7d}  raw={row['raw']:.4f}"
              f"  raw+phi={row['raw+phi']:.4f}  phi={row['phi']:.4f}"
              f"  d(+phi)={row['raw+phi'] - row['raw']:+.4f}")
        if bn.startswith("early"):
            early_ok = (row["raw+phi"], row["raw"])

    base_all, comb_all = res["raw"]["g"], res["raw+phi"]["g"]
    ok = comb_all > base_all and early_ok is not None and early_ok[0] > early_ok[1]
    print("\n[门槛] 相较 raw 都要涨（这才是「ΦVec 提供 raw 没有的信息」）:")
    print(f"  全桶   raw {base_all:.4f} -> raw+phi {comb_all:.4f}  ({comb_all - base_all:+.4f})")
    if early_ok is not None:
        print(f"  早期桶 raw {early_ok[1]:.4f} -> raw+phi {early_ok[0]:.4f}"
              f"  ({early_ok[0] - early_ok[1]:+.4f})")
    print("[参照] V value(dh_pre_raw128, 现成模型零拟合) 0.7203 / Φ 标量 0.6694")
    print(f"[结论] {'PASS' if ok else 'FAIL'}")
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
