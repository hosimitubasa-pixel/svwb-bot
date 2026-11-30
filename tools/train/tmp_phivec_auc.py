# R1 验收：只用 ΦVec（32 维手工特征）训线性模型，量它自己有多少排序能力。
#
# == 为什么必须按局切 hold-out ==
# 一批样本来自 2000 局、平均 58 步/局，同一局的多步样本**共享同一个终局标签**。
# 随机切 hold-out 会让同一个局的兄弟样本同时落在训练段和测试段，AUC 因此虚高。
# 实测这个差异不是小数（随机切几乎不衰减）。所以本脚本的主指标是
# **按局切（group split by gid）**，并且 Φ 标量走**完全相同的切分**做对照——
# 否则又是一个没有对照组的数字。
#
# == 判定 ==
# 按局切下 ΦVec 线性 AUC >= 0.66 即认为「手工知识被完整表达出来了」，可以进 R2。
# 更重要的是它要**明显高于同切分下的 Φ 标量**，否则「拆成 32 维」这件事没有价值。
#
# 对照（全样本口径，未按局切，只能同表内互比）：Φ 标量 0.6694 / V value 0.7203 / V win 0.7289

import argparse
import json
import sys

import numpy as np
import torch
import torch.nn as nn


def auc_rank(y, s):
    """Mann-Whitney AUC，**带并列处理**。

    Φ 系特征取值高度离散（boardValue 是整数组合），并列极多；
    不处理并列会把 AUC 算偏。
    """
    y = np.asarray(y).ravel()
    s = np.asarray(s, dtype=np.float64).ravel()
    n = len(s)
    n1 = int((y == 1).sum())
    n0 = n - n1
    if n1 == 0 or n0 == 0:
        return float("nan")
    _, inv, counts = np.unique(s, return_inverse=True, return_counts=True)
    csum = np.cumsum(counts)
    start = csum - counts
    avg_rank = start + (counts + 1) / 2.0
    ranks = avg_rank[inv]
    return float((ranks[y == 1].sum() - n1 * (n1 + 1) / 2.0) / (n1 * n0))


def load(prefix):
    with open(prefix + ".json", "r", encoding="utf-8") as f:
        info = json.load(f)
    dim = info["dim"]
    n = info["samples"]
    x = np.fromfile(prefix + ".x.f32", dtype=np.float32)
    y = np.fromfile(prefix + ".y.f32", dtype=np.float32)
    assert x.size == n * dim, f"x 尺寸不符: {x.size} != {n}*{dim}"
    assert y.size == n * 4, f"y 尺寸不符: {y.size} != {n}*4（旧格式只有 2 列，请重跑收割）"
    return x.reshape(n, dim), y.reshape(n, 4), info


def buckets(frac):
    """按局内进度 frac 切桶，与 m4-preflight 的早期桶口径一致。"""
    return [
        ("早期 (0,0.25)", frac < 0.25),
        ("中前 (0.25,0.5)", (frac >= 0.25) & (frac < 0.5)),
        ("中后 (0.5,0.75)", (frac >= 0.5) & (frac < 0.75)),
        ("后期 (0.75,1]", frac >= 0.75),
    ]


def train_linear(x_tr, y_tr, x_te, epochs, lr, wd, seed):
    """在 x_tr 上拟合，返回 (训练段分数, 测试段分数, 还原到原始尺度的权重)。

    标准化统计量只来自训练段，否则测试段 AUC 会被泄漏抬高。
    """
    torch.manual_seed(seed)
    mu = x_tr.mean(0, keepdim=True)
    sd = x_tr.std(0, keepdim=True).clamp_min(1e-6)
    net = nn.Linear(x_tr.shape[1], 1)
    opt = torch.optim.Adam(net.parameters(), lr=lr, weight_decay=wd)
    lossf = nn.BCEWithLogitsLoss()
    xs = (x_tr - mu) / sd
    for _ in range(epochs):
        opt.zero_grad()
        loss = lossf(net(xs).squeeze(1), y_tr)
        loss.backward()
        opt.step()
    with torch.no_grad():
        s_tr = net(xs).squeeze(1).numpy()
        s_te = net(((x_te - mu) / sd)).squeeze(1).numpy()
    w = (net.weight.detach().squeeze(0) / sd.squeeze(0)).numpy()
    return s_tr, s_te, w, float(loss.item())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="E:/dswork/cardbot/logs/train/phivec_d63")
    ap.add_argument("--epochs", type=int, default=600)
    ap.add_argument("--lr", type=float, default=0.05)
    ap.add_argument("--wd", type=float, default=1e-4)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--holdout", type=float, default=0.2)
    args = ap.parse_args()

    x, meta, info = load(args.src)
    yv = meta[:, 0]
    frac = meta[:, 1]
    gid = meta[:, 2].astype(np.int64)
    phi = meta[:, 3]
    n, dim = x.shape
    nGames = int(gid.max()) + 1

    print(f"[PhiVec] {args.src}")
    print(f"  deck {info['deckIndex']} {info.get('deckName')}  weights={info.get('weights')}")
    print(f"  samples {n}  dim {dim}  games {nGames}  (win {info['win']} / loss {info['loss']})")
    print(f"  positive rate {yv.mean():.4f}  samples/game {n / max(1, nGames):.1f}")

    xt = torch.from_numpy(x.astype(np.float32))
    yt = torch.from_numpy(yv.astype(np.float32))

    # ---- 1. 全样本（含局内泄漏，只能同表内互比）----
    s_all, _, w, loss = train_linear(xt, yt, xt, args.epochs, args.lr, args.wd, args.seed)
    auc_vec_all = auc_rank(yv, s_all)
    auc_phi_all = auc_rank(yv, phi)
    print(f"\n  [全样本 / 有局内泄漏]")
    print(f"    Phi scalar AUC = {auc_phi_all:.4f}")
    print(f"    PhiVec(32) AUC = {auc_vec_all:.4f}   (loss {loss:.4f})")

    # ---- 2. 按局切（主指标）----
    rng = np.random.default_rng(args.seed)
    perm = rng.permutation(nGames)
    nTe = max(1, int(nGames * args.holdout))
    teG = np.zeros(nGames, dtype=bool)
    teG[perm[:nTe]] = True
    mTe = teG[gid]
    mTr = ~mTe
    print(f"\n  [按局切 / 主指标]  train {int(mTr.sum())} pts ({nGames - nTe} games)"
          f"  test {int(mTe.sum())} pts ({nTe} games)")
    if mTe.sum() < 100 or mTr.sum() < 100:
        print("  样本太少，切不动")
        return 2

    _, s_te, w_g, _ = train_linear(
        xt[torch.from_numpy(mTr)], yt[torch.from_numpy(mTr)],
        xt[torch.from_numpy(mTe)], args.epochs, args.lr, args.wd, args.seed,
    )
    auc_vec_g = auc_rank(yv[mTe], s_te)
    auc_phi_g = auc_rank(yv[mTe], phi[mTe])
    print(f"    Phi scalar AUC = {auc_phi_g:.4f}")
    print(f"    PhiVec(32) AUC = {auc_vec_g:.4f}")
    print(f"    delta = {auc_vec_g - auc_phi_g:+.4f}")

    # ---- 3. 分桶（全样本模型，看形状不看绝对水平）----
    print("\n  [分桶 AUC / 全样本模型]")
    for name, m in buckets(frac):
        if m.sum() < 50:
            continue
        print(f"    {name:16s} n={int(m.sum()):7d}  Phi={auc_rank(yv[m], phi[m]):.4f}"
              f"  PhiVec={auc_rank(yv[m], s_all[m]):.4f}")

    # ---- 4. 分项权重 ----
    print("\n  [分项权重 / 原始尺度，正=局面越好；共线特征符号可互换，看绝对值]")
    names = info["names"]
    for i in np.argsort(-np.abs(w)):
        print(f"    {names[i]:20s} {w[i]:+9.3f}")

    # ---- 5. 结论 ----
    ok = auc_vec_g >= 0.66 and auc_vec_g > auc_phi_g
    print(f"\n[验收] 按局切 PhiVec AUC {auc_vec_g:.4f}  门槛 0.6600  对照 Phi {auc_phi_g:.4f}"
          f"  -> {'PASS' if ok else 'FAIL'}")
    print("  对照(全样本口径): Phi 0.6694 / V value 0.7203 / V win 0.7289")
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
