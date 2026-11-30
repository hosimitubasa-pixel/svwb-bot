# R3b 诊断：到底是「特征里没有候选优劣的信息」还是「训练代码写错了」。
#
# 做法：绕开训练，直接看每一维特征单独排序候选的能力（pair-acc）。
# 若某维能明显超过 Φ 的 0.5588，说明信号存在、是优化问题；
# 若所有维度都在 0.5 附近抖动，说明 32 维特征里根本没有这个信息，
# 那就不是继续调 loss 能解决的，必须换特征（④）。
#
# 同时跑两个 sanity check：
#   - 全维线性 logistic 回归（pointwise，标签=该候选是否获胜）看能否收敛
#   - 「A 段加权和」（=当前 Φ 本体）与「全部 32 维等权和」的对比

import argparse
import json
from pathlib import Path

import numpy as np
import torch


def load(src):
    info = json.loads(Path(src + ".json").read_text(encoding="utf-8"))
    dim = int(info["dim"])
    x = np.fromfile(src + ".x.f32", dtype=np.float32).reshape(-1, dim).astype(np.float64)
    y5 = np.fromfile(src + ".y.f32", dtype=np.float32).reshape(-1, 5)
    return info, x, y5[:, 0], y5[:, 1].astype(np.int64), y5[:, 2].astype(np.int64), y5[:, 3], y5[:, 4]


def group_index(dpid):
    order = np.argsort(dpid, kind="stable")
    out, cur, last = [], [], None
    for i in order:
        g = dpid[i]
        if last is None or g == last:
            cur.append(int(i))
        else:
            out.append(cur)
            cur = [int(i)]
        last = g
    if cur:
        out.append(cur)
    return out


def pair_acc(s, yv, hp, gs):
    tot = cor = tie = 0
    for idx in gs:
        for a in range(len(idx)):
            for b in range(a + 1, len(idx)):
                i, j = idx[a], idx[b]
                vi = (float(yv[i]), float(hp[i]))
                vj = (float(yv[j]), float(hp[j]))
                if vi == vj:
                    continue
                if s[i] == s[j]:
                    tie += 1
                    continue
                tot += 1
                if (s[i] > s[j]) == (vi > vj):
                    cor += 1
    return (cor / tot if tot else float("nan")), tot, tie


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="E:/dswork/cardbot/logs/train/pw_d63")
    ap.add_argument("--top", type=int, default=14)
    args = ap.parse_args()

    info, x, yv, dpid, gid, phi, hp = load(args.src)
    names = info["names"]
    n, dim = x.shape
    gs = group_index(dpid)
    print(f"[diag] samples {n} dim {dim} points {len(gs)}")

    # ---- 1) 单维排序能力 ----
    rows = []
    for i in range(dim):
        acc, tot, tie = pair_acc(x[:, i], yv, hp, gs)
        rows.append((acc, i, names[i], tot, tie))
    rows.sort(reverse=True)
    print(f"[diag] per-dimension pair-acc (Phi baseline = 0.5588)")
    print(f"    {'dim':<22} {'acc':>7} {'comp':>7} {'ties':>6}  {'sign':>4}")
    for acc, i, nm, tot, tie in rows[: args.top]:
        sgn = "+" if acc >= 0.5 else "-"
        print(f"    {nm:<22} {acc:>7.4f} {tot:>7} {tie:>6}  {sgn:>4}")
    print("    ...")
    for acc, i, nm, tot, tie in rows[-3:]:
        print(f"    {nm:<22} {acc:>7.4f} {tot:>7} {tie:>6}")

    best = rows[0][0]
    print(f"[diag] best single dim = {best:.4f} ({rows[0][2]}), count(acc>0.56) = "
          f"{sum(1 for r in rows if r[0] > 0.56)} / {dim}")

    # ---- 2) 常数权重组合 ----
    for nm, s in [
        ("Phi (A-section sum)", phi),
        ("sum of all 32 dims", x.sum(1)),
        ("sum of non-weighted dims", x[:, 7:].sum(1)),
        ("x.myHp + x.oppHp(-)", x[:, names.index("x.myHp")] - x[:, names.index("x.oppHp")]),
        ("board atk-hp both sides", x[:, names.index("x.myBoardAtk")]
         + x[:, names.index("x.myBoardHp")]
         - x[:, names.index("x.oppBoardAtk")]
         - x[:, names.index("x.oppBoardHp")]),
    ]:
        acc, tot, tie = pair_acc(s, yv, hp, gs)
        print(f"[diag] {nm:<28} pair-acc {acc:.4f}  comp {tot}")

    # ---- 3) sanity：pointwise logistic 能不能收敛 ----
    # 若连「预测这个候选是否获胜」都学不出信号，说明标签侧有问题；
    # 若能学到 AUC 却不改善候选排序，就印证了 R3 的判断（可分方差不在候选之间）。
    xs = torch.from_numpy(x.astype(np.float32))
    ys = torch.from_numpy(yv.astype(np.float32))
    net = torch.nn.Linear(dim, 1)
    opt = torch.optim.Adam(net.parameters(), lr=0.02, weight_decay=1e-4)
    lossf = torch.nn.BCEWithLogitsLoss()
    for _ in range(2000):
        opt.zero_grad()
        loss = lossf(net(xs).squeeze(1), ys)
        loss.backward()
        opt.step()
    with torch.no_grad():
        logit = net(xs).squeeze(1).numpy()
        tr_loss = float(lossf(net(xs).squeeze(1), ys).item())
    acc_pw, tot_pw, _ = pair_acc(logit, yv, hp, gs)
    print(f"[diag] pointwise logistic: train BCE {tr_loss:.4f}  (!) pair-acc {acc_pw:.4f} comp {tot_pw}")

    # ---- 4) 上界参考：把标签直接当分数 ----
    # 用 (yv*100 + hp) 当分数，报它的 pair-acc 必然是 1.0，只用于确认评估逻辑没反。
    s_oracle = yv * 1000.0 + hp
    acc_o, tot_o, tie_o = pair_acc(s_oracle, yv, hp, gs)
    print(f"[diag] oracle(label as score) pair-acc {acc_o:.4f}  comp {tot_o} ties {tie_o}  (should be 1.0000)")
    s_anti = -s_oracle
    acc_a, _, _ = pair_acc(s_anti, yv, hp, gs)
    print(f"[diag] reversed oracle        pair-acc {acc_a:.4f}  (should be 0.0000)")


if __name__ == "__main__":
    main()
