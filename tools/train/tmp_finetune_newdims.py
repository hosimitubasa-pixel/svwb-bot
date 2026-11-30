"""冻结现役 V 表的 32 维权重，只学新增的 5 个「身材换疾驰/换解场」系数。

为什么不用 `tmp_pairwise_train.py --mode train` 直接重训全表：
Φ 加维后旧 checkpoint 维度校验失败必须重训，但**全表重训会把基准能力打掉**
（实测 mirror 82.99 → 79.87 / 80.80）。加维的目的只是「让 V 能读懂变身这笔交易」，
不需要也不应该重估已有的 32 条权重——那些权重是在旧口径（变身 OFF）的 1200 局上
学出来的，本来就是我们的锚点。所以这里把基座系数原样搬过去（按**列名**映射，
不按位置，因为新维是插在 `x.terminal` 之前的），只在变身数据上优化 5 个新系数。

用法：
  python tools/train/tmp_finetune_newdims.py \
      --base data/phi-learned-d63new-pw.json \
      --src logs/train/pw_d63e3 \
      --out data/phi-learned-d63e3ft-pw.json
"""

import json
import sys
from pathlib import Path

import numpy as np

NEW_NAMES = [
    "x.myRushAtk",
    "x.myHasteAtk",
    "x.oppTopUnitSum",
    "x.oppRushAtk",
    "x.oppHasteAtk",
]


def arg(name, dflt, cast=str):
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return cast(sys.argv[i + 1])
    return dflt


BASE = arg("--base", "data/phi-learned-d63new-pw.json")
SRC = arg("--src", "logs/train/pw_d63e3")
OUT = arg("--out", "data/phi-learned-d63e3ft-pw.json")
EPOCHS = arg("--epochs", 4000, int)
LR = arg("--lr", 0.05, float)
L2 = arg("--l2", 1e-3, float)
HOLDOUT = arg("--holdout", 0.2, float)
SEED = arg("--seed", 7, int)
DROP = "x.terminal,x.turn,x.maxResource,x.myDeckCount,x.oppDeckCount,x.oppHandCount,w.hand,x.oppAmuletCount"


# ---------------- 数据 ----------------
info = json.loads(Path(SRC + ".json").read_text(encoding="utf-8"))
dim = int(info["dim"])
names = info["names"]
x = np.fromfile(SRC + ".x.f32", dtype=np.float32).reshape(-1, dim).astype(np.float64)
y5 = np.fromfile(SRC + ".y.f32", dtype=np.float32).reshape(-1, 5).astype(np.float64)
n = x.shape[0]
yv, dpid, gid, hp = y5[:, 0], y5[:, 1].astype(np.int64), y5[:, 2].astype(np.int64), y5[:, 4]

# 与部署口径一致：这些列训练时清零（部署拿不到的输入）
for nm in [s for s in DROP.split(",") if s]:
    if nm in names:
        x[:, names.index(nm)] = 0.0

for nm in NEW_NAMES:
    if nm not in names:
        print(f"[fatal] 数据集缺少新维 {nm}")
        sys.exit(4)

# ---------------- 基座 ----------------
raw = json.loads(Path(BASE).read_text(encoding="utf-8"))
base_names = raw["names"]
mu_b = np.asarray(raw["mu"], dtype=np.float64)
sd_b = np.asarray(raw["sd"], dtype=np.float64)
w_b = np.asarray(raw["w"], dtype=np.float64)
a_b32 = w_b / np.maximum(np.abs(sd_b), 1e-6) * np.sign(sd_b)
c_base = float(raw["b"]) - float(np.dot(a_b32, mu_b))

# 按名搬到 37 维（新维系数先 0）
pos = {nm: i for i, nm in enumerate(names)}
a_base = np.zeros(dim, dtype=np.float64)
mu = np.zeros(dim, dtype=np.float64)
sd = np.ones(dim, dtype=np.float64)
for k, nm in enumerate(base_names):
    j = pos.get(nm)
    if j is None:
        print(f"[warn] 基座列 {nm} 不在新维度里，丢弃")
        continue
    a_base[j] = a_b32[k]
    mu[j] = mu_b[k]
    sd[j] = sd_b[k]

new_idx = [pos[nm] for nm in NEW_NAMES]
# 新维的标准化统计用本数据集（基座里没有这两列的 mu/sd）
for j in new_idx:
    mu[j] = float(x[:, j].mean())
    sd[j] = float(x[:, j].std()) or 1.0

base_score = a_base @ x.T + c_base if False else (x @ a_base + c_base)

# ---------------- 偏好对 ----------------
order = np.argsort(dpid, kind="stable")
groups = []
cur, last = [], None
for i in order:
    g = dpid[i]
    if last is None or g == last:
        cur.append(int(i))
    else:
        groups.append(cur)
        cur = [int(i)]
    last = g
if cur:
    groups.append(cur)

pi, pj, plab = [], [], []
for idxs in groups:
    for p in range(len(idxs)):
        for q in range(p + 1, len(idxs)):
            i, j = idxs[p], idxs[q]
            vi = (yv[i], hp[i])
            vj = (yv[j], hp[j])
            if vi == vj:
                continue
            pi.append(i)
            pj.append(j)
            plab.append(1.0 if vi > vj else -1.0)
pi = np.asarray(pi, dtype=np.int64)
pj = np.asarray(pj, dtype=np.int64)
plab = np.asarray(plab, dtype=np.float64)

# 按局切 holdout
gids = np.unique(gid)
rng = np.random.default_rng(SEED)
te_gids = set(rng.permutation(gids)[: max(1, int(len(gids) * HOLDOUT))].tolist())
is_te_pair = np.array([gid[pi[k]] in te_gids for k in range(len(pi))], dtype=bool)
tr = ~is_te_pair
te = is_te_pair
print(f"[ft] samples {n}  decision-points {len(groups)}  pairs {len(pi)} (train {tr.sum()} / holdout {te.sum()})")


def pair_acc(score):
    """holdout 上的候选对排序准确率（平分为平局，不计入分母）。"""
    s = score
    d = s[pi] - s[pj]
    m = te & (d != 0)
    return float(((d[m] > 0) == (plab[m] > 0)).mean()), int(m.sum())


acc0, tot0 = pair_acc(base_score)
print(f"[ft] 基座单独        holdout pair-acc {acc0:.4f}  comparable {tot0}")

# ---------------- 只学新维 ----------------
X = x[:, new_idx]                     # (n, k)
Z = (X - mu[new_idx]) / sd[new_idx]
Zt, Zj = Z[pi[tr]], Z[pj[tr]]
btr = (base_score[pi[tr]] - base_score[pj[tr]])
lab_tr = plab[tr]

k = len(new_idx)
theta = np.zeros(k)
bias = 0.0
m1 = np.zeros(k + 1)
v1 = np.zeros(k + 1)
beta1, beta2, eps = 0.9, 0.999, 1e-8
t = 0
best = (-1.0, theta.copy(), bias)
for ep in range(EPOCHS):
    diff = Zt - Zj                                     # (P, k)
    s = diff @ theta + bias
    margin = s * lab_tr
    sig = 1.0 / (1.0 + np.exp(np.clip(margin, -40, 40)))
    g_common = (-lab_tr * sig) / len(lab_tr)           # dL/ds
    g = diff.T @ g_common / 1.0 + L2 * theta
    gb = float(g_common.sum())
    # Adam
    t += 1
    grad = np.concatenate([g, [gb]])
    m1 = beta1 * m1 + (1 - beta1) * grad
    v1 = beta2 * v1 + (1 - beta2) * grad * grad
    mh = m1 / (1 - beta1 ** t)
    vh = v1 / (1 - beta2 ** t)
    theta -= LR * mh[:k] / (np.sqrt(vh[:k]) + eps)
    bias -= LR * mh[k] / (np.sqrt(vh[k]) + eps)
    if ep % 200 == 0 or ep == EPOCHS - 1:
        sc = base_score + Z @ theta + bias
        acc, tot = pair_acc(sc)
        if acc > best[0]:
            best = (acc, theta.copy(), bias)
        if ep % 1000 == 0:
            print(f"[ft] ep {ep:5d}  holdout pair-acc {acc:.4f}  loss {np.log1p(np.exp(-np.clip(margin,-40,40))).mean():.4f}")

acc_best, theta_best, bias_best = best
sc_best = base_score + Z @ theta_best + bias_best
acc_final, tot_final = pair_acc(sc_best)
print(f"[ft] 基座 + 新维      holdout pair-acc {acc_final:.4f}  comparable {tot_final}  (Δ {acc_final - acc0:+.4f})")
print(f"[ft] bias {bias_best:+.4f}")
for nm, wv in zip(NEW_NAMES, theta_best):
    print(f"    {nm:<18} w {wv:+.4f}   a(原始尺度) {wv / sd[pos[nm]]:+.4f}")

# ---------------- 导出（phi-learned.js 认 {names, mu, sd, w, b}）----------------
a_full = a_base.copy()
for kk, j in enumerate(new_idx):
    a_full[j] = theta_best[kk] / sd[j]
w_full = a_full * sd
b_full = c_base + bias_best + float(np.dot(a_full, mu))

payload = {
    "version": 3,
    "kind": "linear",
    "hidden": 0,
    "names": names,
    "mu": mu.tolist(),
    "sd": sd.tolist(),
    "zeroed": [s for s in DROP.split(",") if s],
    "dropped": [],
    "w": w_full.tolist(),
    "b": b_full,
    "train": {
        "deckIndex": 63,
        "deckName": info.get("deckName") or info.get("name") or "证据土片巫师",
        "samples": int(n),
        "games": info.get("games"),
        "src": SRC,
        "base": BASE,
        "mode": "finetune-newdims",
        "newNames": NEW_NAMES,
        "newW": theta_best.tolist(),
        "bias": bias_best,
        "holdoutPairAcc": acc_final,
        "holdoutPairAccBase": acc0,
        "epochs": EPOCHS,
        "lr": LR,
        "l2": L2,
        "holdout": HOLDOUT,
        "seed": SEED,
    },
    "meta": {"note": "冻结现役 32 维权重，仅学新增 5 维（变身收益读数）"},
}
Path(OUT).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
print(f"[out] {OUT}  dim {len(names)}")
