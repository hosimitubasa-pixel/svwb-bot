"""价值头质量检查：网络输出的 v 能不能区分「最后会不会赢」。

用途：M4（AlphaZero + MCTS）的搜索靠 value 头剪枝，如果 v 只比常数好一点点，
MCTS 就是用噪声在导航——先量出 AUC，再决定要不要加宽/加深 value 通路。

口径：
  - 一个样本 = 一局里的一个决策步（v_t），标签 = 该局最终胜负（我胜=1）。
  - 平局与血量兜底终局（|r| != 1）整体丢弃：标签本身不可靠。
  - AUC 用 Mann-Whitney 秩和，并列取平均秩。
  - **必须看分桶**：局末几步局势已定，AUC 天然接近 1，那是平凡的高分。
    真正的判据是「局内前 1/4 步」的 AUC——MCTS 在早期就要靠它。
  - 0.5 = 无信息；0.65 左右算「有一点信号」；>0.75 才算能给搜索用。

用法：
  python tools/train/value_auc.py --ckpt logs/train/ppo_long.pt --games 300 --k 32
"""

import argparse
import os
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))


def auc_rank(v, y):
    """Mann-Whitney U / (n_pos*n_neg)，并列取平均秩。"""
    v = np.asarray(v, dtype=np.float64)
    y = np.asarray(y, dtype=bool)
    n = v.size
    npos = int(y.sum())
    nneg = n - npos
    if npos == 0 or nneg == 0:
        return float("nan")
    order = np.argsort(v, kind="mergesort")
    sv = v[order]
    ranks = np.empty(n, dtype=np.float64)
    i = 0
    while i < n:
        j = i
        while j + 1 < n and sv[j + 1] == sv[i]:
            j += 1
        ranks[order[i:j + 1]] = (i + j) / 2.0 + 1.0
        i = j + 1
    u = ranks[y].sum() - npos * (npos + 1) / 2.0
    return float(u / (npos * nneg))


def collect(ckpt, dev, games, k, opp, deck, max_turns, seed, head="auto", sample=0.0,
            deck_pool="first", dump=None):
    import torch
    from bc_eval import load_student
    from env_client import EnvClient

    net, _ck = load_student(ckpt, dev)
    extra = ["--opponent", opp, "--seat", "alternate",
             "--deck", deck, "--max-turns", str(max_turns)]
    if deck_pool != "first":
        extra += ["--deck-pool", deck_pool]
    env = EnvClient(k, seed, extra=extra)
    # 每局挂一条 pending 列表：done 之前不知道标签，只能先存着。
    pend = [[] for _ in range(k)]
    pend_x = [[] for _ in range(k)]  # dump 用：与 pend 对齐的原始 obs
    v_all, y_all, frac_all = [], [], []
    x_all = []
    gid_all = []
    w = l = d = 0
    try:
        frame = env.reset(seed)
        while w + l + d < games:
            st = torch.from_numpy(frame["state"]).to(dev).float()
            cd = torch.from_numpy(frame["cand"]).to(dev)
            with torch.no_grad():
                logits, val, wn = net.forward_all(st, cd)
            use_win = head == "win" or (head == "auto" and wn is not None)
            src = wn if use_win else val
            v = src.float().cpu().numpy().reshape(-1)
            lg = logits.float().cpu().numpy()
            m = frame["mask"].astype(bool)
            lg = np.where(m, lg, -np.inf)
            if sample > 0:  # 诊断用：温度采样制造局面多样性（默认 argmax，行为不变）
                pt = torch.from_numpy(lg / max(sample, 1e-6)).to(dev)
                pr = torch.nan_to_num(torch.softmax(pt, dim=1), nan=0.0).clamp_min(1e-12)
                choice = torch.multinomial(pr, 1).squeeze(1).cpu().numpy().astype(np.int32)
            else:
                choice = np.where(np.isfinite(lg.max(axis=1)), lg.argmax(axis=1), 0).astype(np.int32)

            for i in range(k):
                pend[i].append(float(v[i]))
                if dump:
                    pend_x[i].append(frame["state"][i].astype(np.float16))

            frame = env.step(choice)
            r = frame["reward"]
            dn = frame["done"].astype(bool)
            for i in range(k):
                if not dn[i]:
                    continue
                ri = float(r[i])
                seq = pend[i]
                pend[i] = []
                seqx = pend_x[i]
                pend_x[i] = []
                if abs(ri) != 1.0:  # 血量兜底 / 判平：标签不可靠，丢弃
                    d += 1
                    continue
                y = 1 if ri > 0 else 0
                if y:
                    w += 1
                else:
                    l += 1
                T = len(seq)
                for t, vv in enumerate(seq):
                    v_all.append(vv)
                    y_all.append(y)
                    frac_all.append(t / max(1, T - 1))
                if dump:
                    x_all.extend(seqx)
                    gid_all.extend([w + l + d] * len(seqx))
    finally:
        env.close()
    if dump:
        np.savez(dump, x=np.stack(x_all), y=np.asarray(y_all, np.int8),
                 frac=np.asarray(frac_all, np.float32), gid=np.asarray(gid_all, np.int32))
        print(f"[dump] {dump}  x={len(x_all)} 步 / {len(set(gid_all))} 局")
    return (np.array(v_all), np.array(y_all), np.array(frac_all), w, l, d)


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default="logs/train/ppo_long.pt")
    ap.add_argument("--games", type=int, default=300)
    ap.add_argument("--k", type=int, default=32)
    ap.add_argument("--opponent", default="heuristic", choices=["heuristic", "search", "builtin"])
    ap.add_argument("--deck", default="mirror", choices=["mirror", "mixed"])
    ap.add_argument("--deck-pool", default="first", choices=["first", "all"],
                    help="卡组池范围。first = 每职业第一套（历史口径，7 套）；all = 全库 108 套")
    ap.add_argument("--max-turns", type=int, default=40)
    ap.add_argument("--seed", type=int, default=900001)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--head", default="auto", choices=["auto", "value", "win"],
                    help="auto=有 win 头就测 win（MCTS 用的就是它），否则测 value")
    ap.add_argument("--sample", type=float, default=0.0,
                    help=">0 时用该温度做多项式采样而不是 argmax（仅诊断局面多样性用）")
    ap.add_argument("--dump", default=None,
                    help="把本局分布导出成 npz（x=原始 obs f16、y=胜负标签）供离线重校准用")
    args = ap.parse_args(argv)

    v, y, frac, w, l, d = collect(args.ckpt, args.device, args.games, args.k,
                                  args.opponent, args.deck, args.max_turns, args.seed,
                                  args.head, args.sample, args.deck_pool, args.dump)
    print(f"[卡组池] {args.deck_pool}（--deck {args.deck}）")
    print(f"[对局] 胜{w} 负{l} 平/兜底{d}，样本步数={v.size}，v 范围=[{v.min():+.3f}, {v.max():+.3f}]")

    print(f"AUC 全部步           = {auc_rank(v, y):.4f}  (n={v.size})")
    buckets = [(0.0, 0.25, "局内前 1/4"), (0.25, 0.5, "1/4–2/4"),
               (0.5, 0.75, "2/4–3/4"), (0.75, 1.01, "后 1/4（含末步）")]
    for lo, hi, name in buckets:
        sel = (frac >= lo) & (frac < hi)
        if sel.sum() < 50:
            print(f"AUC {name:<16} = 样本不足")
            continue
        print(f"AUC {name:<16} = {auc_rank(v[sel], y[sel]):.4f}  (n={int(sel.sum())})")

    # 常数基线：把标签比例当概率也拿不到 AUC>0.5，这里给出正样本占比供对照。
    print(f"正样本占比 = {y.mean():.3f}（常数预测的 AUC 恒为 0.5）")


if __name__ == "__main__":
    main()
