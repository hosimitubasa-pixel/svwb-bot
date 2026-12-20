"""普通双选 AI P3 —— 分层岭回归 DraftModel 训练器。

输入：logs/twopick/p3-pilot/draft_data.jsonl
输出：data/twopick/draft-model-pilot.json（Rust 零依赖直接加载）

要点：
- 按选牌索引 `idx % 5 == 0` 严格留出验证；
- 把对手职业与对手基础分作为协变量吸收方差，导出时只保留己方牌组权重；
- 对结构特征 (0..58) 与 307 维稀疏卡牌计数 (58..365) 施加强度不同的分层岭正则，
  通过留出集 RMSE / pairwise 排序准确率选择 (alpha_struct, alpha_card)。
"""
import argparse
import json
from pathlib import Path

import numpy as np


def pairwise_acc(y: np.ndarray, pred: np.ndarray, cls: np.ndarray) -> tuple[float, int]:
    """同职业、胜负不同的任意两副牌组的预测排序准确率。"""
    ok = 0.0
    tot = 0
    for c in range(1, 8):
        idx = np.where(cls == c)[0]
        if idx.size < 2:
            continue
        yc = y[idx]
        pc = pred[idx]
        for i in range(idx.size):
            for j in range(i + 1, idx.size):
                if abs(yc[i] - yc[j]) < 1e-6:
                    continue
                tot += 1
                diff_y = yc[i] - yc[j]
                diff_p = pc[i] - pc[j]
                if diff_y * diff_p > 0:
                    ok += 1.0
                elif diff_p == 0:
                    ok += 0.5
    return (ok / tot if tot > 0 else 0.5), tot


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default="logs/twopick/p3-v2")
    ap.add_argument("--out", default="data/twopick/draft-model-v2.json")
    args = ap.parse_args()
    src_dir = Path(args.src)
    src = src_dir / "draft_data.jsonl"
    out = Path(args.out)
    rows = [json.loads(l) for l in src.read_text(encoding="utf-8").splitlines() if l.strip()]
    n = len(rows)
    if n < 50:
        raise SystemExit(f"样本太少: {n}")

    card_ids = rows[0].get("cardOrder")
    # cardOrder 保存在独立 meta 文件中以节省 jsonl 体积
    meta = json.loads((src_dir / "meta.json").read_text(encoding="utf-8"))
    card_ids = meta["cardOrder"]
    n_struct = int(meta["structDim"])
    n_cards = len(card_ids)
    feat_dim = n_struct + n_cards

    X_deck = np.asarray([r["features"] for r in rows], dtype=np.float64)
    assert X_deck.shape == (n, feat_dim), f"维度不符 {X_deck.shape} != {(n, feat_dim)}"
    y = np.asarray([r["winScore"] for r in rows], dtype=np.float64)
    cls_arr = np.asarray([r["cls"] for r in rows], dtype=np.int64)
    opp_cls = np.asarray([r["oppCls"] for r in rows], dtype=np.int64)
    opp_base = np.asarray([r["oppBaseSum"] for r in rows], dtype=np.float64)

    # 构造对手协变量（7 维 one-hot + 1 维中心化对手基础分），仅用于训练期降噪。
    C_opp = np.zeros((n, 8), dtype=np.float64)
    for i, oc in enumerate(opp_cls):
        if 1 <= oc <= 7:
            C_opp[i, oc - 1] = 1.0
    opp_mu = float(opp_base.mean())
    opp_sd = float(opp_base.std()) or 1.0
    C_opp[:, 7] = (opp_base - opp_mu) / opp_sd

    is_hold = np.asarray([(r["idx"] % 5) == 0 for r in rows], dtype=bool)
    is_tr = ~is_hold

    # 标准化只在训练集拟合。
    mu = X_deck[is_tr].mean(axis=0)
    sd = X_deck[is_tr].std(axis=0)
    sd = np.where(sd < 1e-4, 1.0, sd)
    Z_deck = (X_deck - mu) / sd

    # 拼接 [截距, Z_deck, C_opp]
    ones = np.ones((n, 1), dtype=np.float64)
    A_all = np.concatenate([ones, Z_deck, C_opp], axis=1)
    A_tr = A_all[is_tr]
    y_tr = y[is_tr]
    A_ho = A_all[is_hold]
    y_ho = y[is_hold]
    d_total = A_all.shape[1]

    # 对照基准：仅用基础单卡分 (特征索引 7) 排序
    base_ho = X_deck[is_hold, 7]
    base_pw, n_pairs = pairwise_acc(y_ho, base_ho, cls_arr[is_hold])
    print(f"[data] n={n} train={is_tr.sum()} hold={is_hold.sum()} feat_dim={feat_dim} (struct={n_struct}, cards={n_cards})")
    print(f"[baseline] base_sum hold pairwise_acc={base_pw:.4f} (pairs={n_pairs})")

    XtX = A_tr.T @ A_tr
    Xty = A_tr.T @ y_tr

    best = None
    for a_struct in [100.0, 300.0, 1000.0, 3000.0, 10000.0]:
        for a_card in [1000.0, 3000.0, 10000.0, 30000.0, 100000.0]:
            reg = np.zeros(d_total, dtype=np.float64)
            reg[1 : 1 + n_struct] = a_struct
            reg[1 + n_struct : 1 + feat_dim] = a_card
            reg[1 + feat_dim :] = 10.0  # 对手协变量轻量正则
            w = np.linalg.solve(XtX + np.diag(reg), Xty)
            # 推理时不含对手协变量，仅评估己方牌组特征预测。
            pred_ho = w[0] + Z_deck[is_hold] @ w[1 : 1 + feat_dim]
            rmse = float(np.sqrt(np.mean((pred_ho - y_ho) ** 2)))
            pw, _ = pairwise_acc(y_ho, pred_ho, cls_arr[is_hold])
            corr = float(np.corrcoef(pred_ho, y_ho)[0, 1]) if pred_ho.std() > 1e-9 else 0.0
            cand = (rmse, -pw, a_struct, a_card, pw, corr, w)
            print(f"  a_struct={a_struct:6.0f} a_card={a_card:7.0f} | rmse={rmse:.4f} corr={corr:.4f} pw={pw:.4f}")
            if best is None or cand < best:
                best = cand

    rmse, _, a_struct, a_card, pw, corr, w_best = best
    # 将标准化 folded 回原始特征空间，方便 Rust 直接做 dot(w, x) + bias。
    w_z = w_best[1 : 1 + feat_dim]
    w_raw = w_z / sd
    bias_raw = float(w_best[0] - np.sum(w_z * mu / sd))

    # 同时导出 top 正/负单卡残差权重便于人工诊断。
    card_w = list(zip(card_ids, w_raw[n_struct:].tolist()))
    card_w_sorted = sorted(card_w, key=lambda kv: kv[1], reverse=True)
    model = {
        "version": meta["version"],
        "source": "stratified_ridge_p3_v2_default2_unrestricted",
        "experimental": True,
        "structDim": n_struct,
        "cardOrder": card_ids,
        "bias": bias_raw,
        "weights": w_raw.tolist(),
        "scaleToDeckEval": 120.0,
        "hyperparams": {"alphaStruct": a_struct, "alphaCard": a_card},
        "metrics": {
            "trainDecks": int(is_tr.sum()),
            "holdDecks": int(is_hold.sum()),
            "holdPairs": int(n_pairs),
            "baseSumPairwiseAcc": round(base_pw, 4),
            "holdRmse": round(rmse, 4),
            "holdCorr": round(corr, 4),
            "holdPairwiseAcc": round(pw, 4),
            "topPositiveCards": card_w_sorted[:10],
            "topNegativeCards": card_w_sorted[-10:],
        },
    }
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(model, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[best] a_struct={a_struct:.0f} a_card={a_card:.0f} rmse={rmse:.4f} corr={corr:.4f} pw={pw:.4f} (vs base {base_pw:.4f}) -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
