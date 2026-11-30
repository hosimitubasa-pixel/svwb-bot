"""同一批决策点上，手写 Φ 与学习到 V 的 AUC 正面对比。

要回答的唯一问题：0.6447 这个数字**没有对照组** —— 手写 Φ 自己有多少 AUC？
  · Φ ≳ 0.70 ⇒ 学 V 是退步，用户「学 V(Φ特征)」的方案该否决；
  · Φ ≈ 0.55 ⇒ V 是大幅提升，那条路有明确空间。
两个评估器跑在完全相同的样本、相同的标签上，所以差值本身就是可比增量，
不掺分布差异（0.6447 原值是在 heldout_2k.bcx 教师数据上算的，与此处不同源，
因此**只与表中 V 列比，不要直接和 0.6447 比**）。

同时给出 phi_tuned 与 phi_tuned_sg 的 AUC 差 —— 那是「土印特征进不进排序」
是否携带信息的直接检验（用户第 2 点「把制胜手段加进评分」）。

用法：
  python tools/train/tmp_auc_cmp.py --prefix E:/dswork/cardbot/logs/train/auc_phi_d63 \
      --ckpt E:/dswork/cardbot/logs/train/dh_pre_raw128.pt
"""

import argparse
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from value_auc import auc_rank  # noqa: E402
from bc_eval import load_student  # noqa: E402
from value_pretrain import value_forward  # noqa: E402

# 与 value_auc.py 完全相同的分桶：前 1/4 是唯一有判据意义的桶。
BUCKETS = [
    (0.0, 0.25, "局内前1/4"),
    (0.25, 0.5, "1/4-1/2"),
    (0.5, 0.75, "1/2-3/4"),
    (0.75, 1.01, "后1/4"),
]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prefix", required=True)
    ap.add_argument("--ckpt", default="E:/dswork/cardbot/logs/train/dh_pre_raw128.pt")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--batch", type=int, default=8192)
    args = ap.parse_args()

    info = {}
    jp = args.prefix + ".json"
    if os.path.exists(jp):
        with open(jp, "r", encoding="utf-8") as f:
            info = json.load(f)

    obs = np.fromfile(args.prefix + ".obs.f16", dtype=np.float16)
    meta = np.fromfile(args.prefix + ".meta.f32", dtype=np.float32)
    dim = int(info.get("obsDim", 532))
    n = meta.size // 5
    assert obs.size % dim == 0, f"obs 尺寸 {obs.size} 不是 {dim} 的整数倍"
    nobs = obs.size // dim
    assert nobs == n, f"obs 行数 {nobs} 与 meta 行数 {n} 不一致"
    obs = obs.reshape(n, dim)
    meta = meta.reshape(n, 5)

    pb = meta[:, 0]
    pt = meta[:, 1]
    ps = meta[:, 2]
    frac = meta[:, 3]
    y = meta[:, 4].astype(bool)

    print(f"文件   {args.prefix}")
    print(
        f"样本   {n} 步 / {info.get('games', '?')} 局"
        f"（胜 {info.get('win', '?')} / 负 {info.get('loss', '?')} / 丢弃 {info.get('dropped', '?')}）"
    )
    print(f"正值   {int(y.sum())} ({y.mean() * 100:.1f}%)   负值 {int((~y).sum())}")
    sg = np.abs(ps - pt) > 0
    print(f"土印改变 Φ 取值 {int(sg.sum())} / {n} ({sg.mean() * 100:.1f}%)")
    print()

    # ---- 网络前向（只走评估支路，策略支路不参与）----
    import torch

    dev = args.device if (args.device != "cuda" or torch.cuda.is_available()) else "cpu"
    net, ck = load_student(args.ckpt, dev)
    net.eval()
    vi = getattr(net, "_v_in", None) or ck.get("value_input") or "h"
    has_win = any(k.startswith("win.") for k in net.state_dict())
    print(f"网络   {os.path.basename(args.ckpt)}   value_input={vi}   win头={has_win}")

    xs = torch.from_numpy(obs.astype(np.float32))
    vv = np.empty(n, dtype=np.float32)
    ww = np.empty(n, dtype=np.float32)
    with torch.no_grad():
        for i in range(0, n, args.batch):
            xb = xs[i : i + args.batch].to(dev)
            vv[i : i + args.batch] = value_forward(net, xb, vi, "value").float().cpu().numpy()
            if has_win:
                ww[i : i + args.batch] = value_forward(net, xb, vi, "win").float().cpu().numpy()

    scorers = [
        ("Φ base (VALUE)", pb),
        ("Φ tuned (TUNED_VALUE)", pt),
        ("Φ tuned+sigil1.5", ps),
        ("V value 头", vv),
    ]
    if has_win:
        scorers.append(("V win 头", ww))

    # ---- 总表 ----
    head = f"{'评分器':<24}{'总体':>8}"
    for _, _, nm in BUCKETS:
        head += f"{nm:>12}"
    print()
    print(head)
    print("-" * (24 + 8 + 12 * len(BUCKETS)))
    table = {}
    for name, v in scorers:
        row = f"{name:<24}{auc_rank(v, y):>8.4f}"
        per = []
        for lo, hi, _ in BUCKETS:
            m = (frac >= lo) & (frac < hi)
            a = auc_rank(v[m], y[m]) if m.sum() > 10 else float("nan")
            per.append(a)
            row += f"{a:>12.4f}"
        table[name] = {"all": float(auc_rank(v, y)), "buckets": [float(x) for x in per]}
        print(row)

    # ---- 关键比较 ----
    print()
    v_all = table["V value 头"]["all"]
    v_early = table["V value 头"]["buckets"][0]
    for name, _ in scorers[:3]:
        d_all = v_all - table[name]["all"]
        d_early = v_early - table[name]["buckets"][0]
        sign = "优于" if d_all > 0 else "劣于"
        print(
            f"V value 头 vs {name:<20} 总体 {d_all:+.4f}（{sign} Φ）  "
            f"前1/4 {d_early:+.4f}"
        )
    if has_win:
        print(
            f"V win   头 vs Φ tuned             总体 "
            f"{table['V win 头']['all'] - table['Φ tuned (TUNED_VALUE)']['all']:+.4f}  "
            f"前1/4 {table['V win 头']['buckets'][0] - table['Φ tuned (TUNED_VALUE)']['buckets'][0]:+.4f}"
        )

    d_sg = table["Φ tuned+sigil1.5"]["all"] - table["Φ tuned (TUNED_VALUE)"]["all"]
    d_sg_e = table["Φ tuned+sigil1.5"]["buckets"][0] - table["Φ tuned (TUNED_VALUE)"]["buckets"][0]
    print(
        f"\n土印特征进 Φ 的 AUC 增量：总体 {d_sg:+.4f}  前1/4 {d_sg_e:+.4f}"
        f"  （{'有' if d_sg > 0.005 else '几乎没有'}信息量）"
    )
    print(
        f"\n注：本表 V 与 Φ 同分布同标签，差值是干净的增量；"
        f"0.6447 是 heldout_2k.bcx 教师数据上的旧值，不可与本表绝对值直接对齐。"
    )


if __name__ == "__main__":
    main()
