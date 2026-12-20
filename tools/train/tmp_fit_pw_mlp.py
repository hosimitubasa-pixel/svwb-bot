# MLP V 表训练器（pairwise logistic），导出 phi-learned.js 可直接读的 kind:'mlp' 表。
#
# 数据口径与 tmp_fit_pw.mjs 完全一致：
#   <prefix>.x.f32  N × PHI_VECTOR_DIM
#   <prefix>.y.f32  N × 5 = [y 胜负, dpid, gid, leafPhi, hp 终局血量差]
#
# 与线性版的差别只有三处：
#   1) 32 -> H(ReLU) -> 1，多一层隐层。
#   2) 特征先标准化（mu/sd 写进表；phi-learned.js 前向自动做 (x-mu)/sd）。
#      近常量维 sd 会被 clamp，避免 1/sd 爆炸（线性版曾因此崩到 17.88%）。
#   3) 训练后把输出均值/标准差对齐到 anchor 表（--match-anchor，默认 d11），
#      因为 rollout 用的是 Φ + λ·V，V 的量纲要与 Φ 保持配比，否则 λ 全废。
#
# 用法：
#   .tools\python\python.exe tools\train\tmp_fit_pw_mlp.py \
#     --src logs/train/pw_d142pool,logs/train/pw_d142pool_1,... \
#     --out data/phi-learned-d142-mlp.json --hidden 64 --epochs 40
import argparse
import copy
import json
import math
import sys
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn

DIM = 32
STRIDE = 1000000


def read_f32(path: Path, ncol: int) -> np.ndarray:
    a = np.fromfile(str(path), dtype="<f4")
    if a.size % ncol != 0:
        raise SystemExit(f"{path} 长度 {a.size} 不是 {ncol} 的整数倍")
    return a.reshape(-1, ncol).astype(np.float32)


def binary_auc(win_v, lose_v):
    # Mann-Whitney statistic with half credit for ties, using linear memory.
    ordered = np.sort(lose_v)
    lo = np.searchsorted(ordered, win_v, side="left")
    hi = np.searchsorted(ordered, win_v, side="right")
    return float((lo.sum() + hi.sum()) / (2 * max(1, win_v.size * lose_v.size)))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="逗号分隔的前缀列表")
    ap.add_argument("--out", required=True)
    ap.add_argument("--hidden", type=int, default=64)
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--lr", type=float, default=3e-3)
    ap.add_argument("--wd", type=float, default=1e-6)
    ap.add_argument("--temp", type=float, default=33.7297, help="pairwise logit 温度（与线性版一致）")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--hold-every", type=int, default=5, help="gid %% k == 0 -> holdout")
    ap.add_argument("--max-pairs", type=int, default=3_000_000)
    ap.add_argument("--match-anchor", default="data/phi-learned-d11-pw.json")
    ap.add_argument(
        "--loss",
        default="pw",
        choices=["pw", "reg", "hybrid"],
        help="pw=pairwise logistic；reg=直接回归胜负；hybrid=归一化回归+pairwise联合损失",
    )
    ap.add_argument("--hybrid-pw-w", type=float, default=0.6, help="hybrid 模式下 pairwise logistic 损失权重")
    ap.add_argument("--reg-scale", type=float, default=100.0, help="reg 模式下 ±1 目标乘的尺度")
    ap.add_argument("--reg-hp", type=float, default=0.0, help="reg 模式下终局血量差的权重（0=只用胜负）")
    ap.add_argument("--deck-index", type=int, default=0)
    ap.add_argument("--deck-name", default="")
    ap.add_argument("--no-early-best", action="store_true", help="关闭按 holdout loss 恢复最佳 epoch 权重")
    ap.add_argument("--layers", default="", help="逗号分隔的隐层宽度，如 128,128,64；留空则沿用 --hidden 单隐层")
    ap.add_argument("--act", default="", choices=["", "relu", "silu"], help="激活函数；默认单层 relu、多层 silu")
    ap.add_argument("--residual", action="store_true", help="同宽相邻隐层之间启用残差连接")
    ap.add_argument("--dropout", type=float, default=0.0, help="训练期 Dropout 比例")
    ap.add_argument("--cosine", action="store_true", help="启用 CosineAnnealingLR 学习率衰减")
    ap.add_argument("--grad-clip", type=float, default=1.0, help="梯度裁剪阈值（<=0 关闭）")
    ap.add_argument("--feature-mask", choices=("auto", "none", "lean"), default="auto",
                    help="93d/95d train-only per-deck mask. lean additionally disables columns 31 and 60.")
    ap.add_argument("--gcs-games", type=int, default=0, help="Expected games in one cloud round")
    ap.add_argument("--film", action="store_true", help="Use Rust public family posterior sidecars")
    ap.add_argument("--center-by-family", action="store_true",
                    help="Subtract train-only family mean from reg/hybrid MSE target so FiLM focuses on ranking")
    ap.add_argument("--skip-experts", action="store_true", help="Skip residual expert fitting after FiLM")
    ap.add_argument("--expert-input", choices=("hidden", "raw"), default="hidden",
                    help="Expert residual input: frozen last hidden (64d) or standardized raw 93d features")
    args = ap.parse_args()

    raw_layers = [int(x.strip()) for x in args.layers.split(",") if x.strip()] if args.layers.strip() else []
    layer_dims = raw_layers if raw_layers else [int(args.hidden)]
    is_explicit_deep = bool(raw_layers) or len(layer_dims) > 1 or bool(args.act and args.act != "relu") or bool(args.residual)
    act_name = args.act if args.act else ("silu" if len(layer_dims) > 1 else "relu")

    srcs = [s.strip() for s in args.src.split(",") if s.strip()]
    if not srcs:
        raise SystemExit("--src 必填")

    names = None
    dim = DIM
    Xp, Yp = [], []
    games = 0
    for k, p in enumerate(srcs):
        cloud = p.startswith("gs://")
        if cloud:
            if len(srcs) != 1:
                raise SystemExit("Use one gs:// round per fit")
            from gcp_store import load_round
            info, x, y = load_round(p, args.gcs_games)
        else:
            info = json.loads(Path(f"{p}.json").read_text(encoding="utf-8"))
        if names is None:
            unified_board = bool(info.get("unifiedBoard", False))
            names = list(info["names"])
            dim = len(names)
        elif bool(info.get("unifiedBoard", False)) != unified_board:
            raise SystemExit("Cannot mix different opponent board scoring versions")
        elif info["names"] != names:
            raise SystemExit(f"{p} 的 names 与首个分片不一致")
        if not cloud:
            x = read_f32(Path(f"{p}.x.f32"), dim)
            y = read_f32(Path(f"{p}.y.f32"), 5)
        if x.shape[0] != y.shape[0]:
            raise SystemExit(f"{p} 样本数不一致 {x.shape[0]} vs {y.shape[0]}")
        y = y.copy()
        y[:, 1] += k * STRIDE
        y[:, 2] += k * STRIDE
        Xp.append(x)
        Yp.append(y)
        games += int(info.get("games") or 0)
        print(f"[data] {p}: samples={x.shape[0]} games={info.get('games')}")

    X = np.concatenate(Xp, axis=0)
    Y = np.concatenate(Yp, axis=0)
    n = X.shape[0]
    if names is None or len(names) != dim:
        raise SystemExit(f"names 维度不符：{len(names) if names else None} != {dim}")

    # ---- holdout 按 gid 分组 ----
    is_hold = (np.round(Y[:, 2]).astype(np.int64) % args.hold_every) == 0
    # ---- 生成偏好对：同 dpid 内按 (y, hp) 字典序 ----
    # 注意 np.lexsort 的「最后一个键才是主键」，且组内顺序必须是「赢在前、输在后」
    # （与 tmp_fit_pw.mjs L133-147 的 cmp>0 -> Pa 一致）；负号用于降序。
    order = np.lexsort((-Y[:, 4], -Y[:, 0], Y[:, 1]))  # 主键 dpid 升序，次 y 降序(赢在前)，再 hp 降序
    dpid_sorted = Y[order, 1]
    # 同一 dpid 连续段
    bounds = np.flatnonzero(np.diff(dpid_sorted)) + 1
    starts = np.concatenate(([0], bounds))
    ends = np.concatenate((bounds, [n]))
    pa, pb = [], []
    rng = np.random.default_rng(args.seed)
    for s, e in zip(starts, ends):
        m = e - s
        if m < 2:
            continue
        # 组内全配对（前优于后），组太大时随机下采样
        npr = m * (m - 1) // 2
        if npr <= 400:
            ii, jj = np.triu_indices(m, k=1)
            ii, jj = ii.astype(np.int64), jj.astype(np.int64)
        else:
            cnt = 400
            ii = rng.integers(0, m - 1, size=cnt)
            jj = ii + 1 + rng.integers(0, m - 1 - ii, size=cnt)
            keep = ii < jj
            ii, jj = ii[keep], jj[keep]
        a_idx = order[s + ii]
        b_idx = order[s + jj]
        strict = (Y[a_idx, 0] > Y[b_idx, 0]) | (
            (Y[a_idx, 0] == Y[b_idx, 0]) & (Y[a_idx, 4] > Y[b_idx, 4])
        )
        if not np.any(strict):
            continue
        pa.append(a_idx[strict])
        pb.append(b_idx[strict])
    if not pa:
        raise SystemExit("没有生成任何偏好对")
    Pa = np.concatenate(pa)
    Pb = np.concatenate(pb)
    if Pa.size > args.max_pairs:
        sel = rng.choice(Pa.size, size=args.max_pairs, replace=False)
        Pa, Pb = Pa[sel], Pb[sel]
    n_pairs = int(Pa.size)

    # ---- 标准化参数（训练行上统计；近常量维 clamp）----
    tr_rows = np.flatnonzero(~is_hold)
    if not tr_rows.size:
        raise SystemExit("Empty training partition")
    mu = X[tr_rows].mean(axis=0, dtype=np.float64)
    sd = X[tr_rows].std(axis=0, dtype=np.float64)
    flat = sd < 1e-3
    sd = np.where(flat, 1.0, sd)
    # Preserve the training mean so constant columns center at zero.
    print(f"[norm] flat dims={int(flat.sum())} -> {[names[i] for i in np.flatnonzero(flat)]}")

    Xs = (X - mu.astype(np.float32)) / sd.astype(np.float32)
    mode = args.feature_mask if dim in (93,95) else "none"
    reasons = {}
    if mode != "none":
        for i in np.flatnonzero(flat):
            reasons[int(i)] = "train_sd<1e-3"
        for i, j in ((2, 8), (3, 7)):
            if not flat[j] and np.allclose(np.abs(Xs[tr_rows, i] - Xs[tr_rows, j]), 0, atol=1e-5):
                reasons[i] = f"scaled copy of {names[j]}"
            elif not flat[j] and np.allclose(Xs[tr_rows, i], -Xs[tr_rows, j], atol=1e-5):
                reasons[i] = f"negative scaled copy of {names[j]}"
        if np.array_equal(X[tr_rows, 65], X[tr_rows, 33]):
            reasons.setdefault(65, "same as " + names[33])
        if mode == "lean":
            for i in (31, 60):
                reasons.setdefault(i, "ablation")
    masked = sorted(reasons)
    Xs[:, masked] = 0
    print(f"[mask] {mode} {reasons}")

    cond = None
    if args.film or args.center_by_family:
        if args.film and (dim != 93 or args.loss not in ("hybrid", "pw") or layer_dims != [128,128,64] or act_name != "silu"):
            raise ValueError("FiLM requires hybrid/pw SiLU 93/128/128/64")
        cond = np.concatenate([read_f32(Path(f"{p}.family.f32"), 16) for p in srcs])
        if len(cond) != n or not np.isfinite(cond).all() or cond.min() < 0 or cond.max() > 1:
            raise ValueError("invalid public context")
        if not np.array_equal(cond[Pa], cond[Pb]):
            raise ValueError("context changed inside fork")
    torch.manual_seed(args.seed)

    class DeepPhiNet(nn.Module):
        def __init__(self, in_dim: int, h_dims: list[int], act: str, residual: bool, dropout: float):
            super().__init__()
            self.hidden_layers = nn.ModuleList()
            prev = in_dim
            for h in h_dims:
                self.hidden_layers.append(nn.Linear(prev, h))
                prev = h
            self.out = nn.Linear(prev, 1)
            self.act_fn = nn.SiLU() if act == "silu" else nn.ReLU()
            self.residual = bool(residual)
            self.drop = nn.Dropout(dropout) if dropout > 0.0 else None

            if args.film:
                self.modulation=nn.Parameter(torch.zeros(16,2*h_dims[0]))

        def forward(self, x: torch.Tensor, features=False) -> torch.Tensor:
            cur = x[:,:dim]
            for i, lin in enumerate(self.hidden_layers):
                h = self.act_fn(lin(cur))
                if args.film and i == 0:
                    gamma,beta=(x[:,dim:] @ self.modulation).chunk(2,dim=1)
                    h=h*(1+gamma)+beta
                if i > 0 and self.residual and h.shape[-1] == cur.shape[-1]:
                    h = h + cur
                if self.drop is not None:
                    h = self.drop(h)
                cur = h
            return cur if features else self.out(cur)

    net = DeepPhiNet(dim, layer_dims, act_name, args.residual, float(args.dropout))
    # Zero both activations and weights, including when a constant changes at inference.
    with torch.no_grad():
        net.hidden_layers[0].weight[:, masked] = 0
    opt = torch.optim.Adam(net.parameters(), lr=args.lr, weight_decay=args.wd)
    scheduler = (
        torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=max(1, args.epochs), eta_min=args.lr * 0.05)
        if args.cosine
        else None
    )
    T = float(args.temp)

    Xt = torch.from_numpy(np.column_stack((Xs,cond)) if args.film else Xs)
    tr_pair_mask = ~(is_hold[Pa] | is_hold[Pb])
    Pa_t = torch.from_numpy(Pa[tr_pair_mask].astype(np.int64))
    Pb_t = torch.from_numpy(Pb[tr_pair_mask].astype(np.int64))
    n_tr = int(Pa_t.numel())
    print(f"[fit] samples={n} pairs={n_pairs} train_pairs={n_tr} layers={layer_dims} act={act_name} residual={bool(args.residual)} drop={args.dropout} T={T}")

    @torch.no_grad()
    def eval_forward(tensor: torch.Tensor, features: bool = False, chunk: int = 32768) -> torch.Tensor:
        net.eval()
        if tensor.size(0) <= chunk:
            out = net(tensor, features=features)
            return out if features else out.squeeze(-1)
        parts = []
        for s0 in range(0, tensor.size(0), chunk):
            out = net(tensor[s0 : s0 + chunk], features=features)
            parts.append(out if features else out.squeeze(-1))
        return torch.cat(parts, dim=0)

    @torch.no_grad()
    def pair_acc(ii: np.ndarray, jj: np.ndarray) -> float:
        if ii.size == 0:
            return 0.0
        v = eval_forward(Xt)
        d = (v[torch.from_numpy(ii)] - v[torch.from_numpy(jj)]).numpy()
        return float(((d > 0).sum() + 0.5 * (d == 0).sum()) / ii.size)

    hold_mask = is_hold[Pa] | is_hold[Pb]
    Pa_h, Pb_h = Pa[hold_mask], Pb[hold_mask]
    if Pa_h.size > 200_000:
        sel = rng.choice(Pa_h.size, size=200_000, replace=False)
        Pa_h, Pb_h = Pa_h[sel], Pb_h[sel]
    if Pa_h.size == 0:
        Pa_h, Pb_h = Pa[:20000], Pb[:20000]

    BATCH = 4096
    # Distinct terminal outcomes with identical visible features within a decision.
    opposite = Y[Pa_h, 0] != Y[Pb_h, 0]
    left, right = Pa_h[opposite], Pb_h[opposite]
    aliases = sum(int(np.all(Xs[a] == Xs[b], axis=1).sum())
                  for a, b in zip(np.array_split(left, 32), np.array_split(right, 32)))
    loss_curve = []
    best_hold_loss = float("inf")
    best_ep = 0
    best_state = None
    Pa_h_t = torch.from_numpy(Pa_h.astype(np.int64))
    Pb_h_t = torch.from_numpy(Pb_h.astype(np.int64))
    idx_ho = torch.arange(n, dtype=torch.int64)[torch.from_numpy(is_hold.astype(np.bool_))]
    # reg / hybrid 模式的目标：t = (胜 +1 / 负 -1) * reg_scale，可选叠加终局血量差
    reg_t = None
    reg_scale2 = float(max(1.0, args.reg_scale)) ** 2
    idx_tr = torch.empty(0, dtype=torch.int64)
    if args.loss in ("reg", "hybrid"):
        sgn = np.where(Y[:, 0] > 0.5, 1.0, -1.0)
        reg_t = (sgn * args.reg_scale + args.reg_hp * Y[:, 4]).astype(np.float32)
        if args.center_by_family and cond is not None:
            tr_m = ~is_hold
            c_tr = cond[tr_m].astype(np.float64)
            y_tr = reg_t[tr_m].astype(np.float64)
            # Ridge regression on training posterior matrix estimates per-family baseline cleanly.
            lam = 10.0
            fam_mean = np.linalg.solve(c_tr.T @ c_tr + lam * np.eye(16), c_tr.T @ y_tr)
            baseline = (cond.astype(np.float64) @ fam_mean).astype(np.float32)
            reg_t = reg_t - baseline
            print(f"[center] subtracted train-only family baseline: min={fam_mean.min():.2f} max={fam_mean.max():.2f} mean={fam_mean.mean():.2f}")
        reg_t_t = torch.from_numpy(reg_t)
        idx_all = torch.arange(n, dtype=torch.int64)
        idx_tr = idx_all[torch.from_numpy((~is_hold).astype(np.bool_))]
        print(
            f"[{args.loss}] target mean={reg_t.mean():.2f} sd={reg_t.std():.2f} "
            f"winShare={float((Y[:, 0] > 0.5).mean()):.3f} hybridPwW={args.hybrid_pw_w}"
        )
    for ep in range(1, args.epochs + 1):
        net.train()
        if args.loss == "reg":
            perm = idx_tr[torch.randperm(int(idx_tr.numel()))]
            n_tr_ep = int(perm.numel())
        elif args.loss == "hybrid":
            perm = torch.randperm(n_tr)
            perm_pts = idx_tr[torch.randperm(max(1, int(idx_tr.numel())))]
            n_tr_ep = max(n_tr, int(perm_pts.numel()))
        else:
            perm = torch.randperm(n_tr)
            n_tr_ep = n_tr
        tot = 0.0
        steps = 0
        for s0 in range(0, n_tr_ep, BATCH):
            if args.loss == "reg":
                idx = perm[s0 : s0 + BATCH]
                pred = net(Xt[idx]).squeeze(-1)
                loss = torch.nn.functional.mse_loss(pred, reg_t_t[idx])
            elif args.loss == "hybrid":
                p_start = s0 % max(1, n_tr)
                idx_pair = perm[p_start : p_start + BATCH]
                if idx_pair.numel() == 0:
                    idx_pair = perm[:BATCH]
                pt_start = s0 % max(1, int(perm_pts.numel()))
                idx_pt = perm_pts[pt_start : pt_start + BATCH]
                if idx_pt.numel() == 0:
                    idx_pt = perm_pts[:BATCH]
                pred_pt = net(Xt[idx_pt]).squeeze(-1)
                mse_norm = torch.nn.functional.mse_loss(pred_pt, reg_t_t[idx_pt]) / reg_scale2
                a, b = Pa_t[idx_pair], Pb_t[idx_pair]
                va = net(Xt[a]).squeeze(-1)
                vb = net(Xt[b]).squeeze(-1)
                pw_loss = torch.nn.functional.softplus(-(va - vb) / T).mean()
                loss = mse_norm + float(args.hybrid_pw_w) * pw_loss
            else:
                idx = perm[s0 : s0 + BATCH]
                a, b = Pa_t[idx], Pb_t[idx]
                va = net(Xt[a]).squeeze(-1)
                vb = net(Xt[b]).squeeze(-1)
                d = (va - vb) / T
                loss = torch.nn.functional.softplus(-d).mean()
            opt.zero_grad()
            loss.backward()
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(net.parameters(), args.grad_clip)
            opt.step()
            tot += float(loss.detach())
            steps += 1
        if scheduler is not None:
            scheduler.step()
        net.eval()
        with torch.no_grad():
            if args.loss == "reg":
                if int(idx_ho.numel()) > 0:
                    hold_loss = float(torch.nn.functional.mse_loss(eval_forward(Xt[idx_ho]), reg_t_t[idx_ho]))
                else:
                    hold_loss = tot / max(1, steps)
            elif args.loss == "hybrid":
                v_ho = eval_forward(Xt)
                hold_pw = float(torch.nn.functional.softplus(-(v_ho[Pa_h_t] - v_ho[Pb_h_t]) / T).mean())
                if int(idx_ho.numel()) > 0:
                    hold_mse = float(torch.nn.functional.mse_loss(v_ho[idx_ho], reg_t_t[idx_ho]))
                    hold_loss = (hold_mse / reg_scale2) + float(args.hybrid_pw_w) * hold_pw
                else:
                    hold_loss = hold_pw
            else:
                v_ho = eval_forward(Xt)
                hold_loss = float(torch.nn.functional.softplus(-(v_ho[Pa_h_t] - v_ho[Pb_h_t]) / T).mean())
        loss_curve.append(float(hold_loss))
        if hold_loss < best_hold_loss:
            best_hold_loss = hold_loss
            best_ep = ep
            best_state = copy.deepcopy(net.state_dict())
        if ep == 1 or ep % 5 == 0 or ep == args.epochs:
            if args.loss in ("reg", "hybrid"):
                with torch.no_grad():
                    pr = eval_forward(Xt).numpy()
                win_v = pr[Y[:, 0] > 0.5]
                lose_v = pr[Y[:, 0] <= 0.5]
                auc = binary_auc(win_v, lose_v)
                if args.loss == "hybrid":
                    extra = f"auc={auc:.4f} holdAcc={pair_acc(Pa_h, Pb_h):.4f} holdLoss={hold_loss:.4f}"
                else:
                    extra = f"auc={auc:.4f} holdMse={hold_loss:.2f}"
            else:
                extra = (
                    f"trainAcc={pair_acc(Pa[tr_pair_mask][:200000], Pb[tr_pair_mask][:200000]):.4f} "
                    f"holdAcc={pair_acc(Pa_h, Pb_h):.4f} holdLoss={hold_loss:.4f}"
                )
            print(f"[fit] ep {ep}/{args.epochs} loss={tot / max(1, steps):.4f} {extra}", flush=True)

    if not args.no_early_best and best_state is not None:
        net.load_state_dict(best_state)
        print(f"[early-best] restored epoch={best_ep} holdLoss={best_hold_loss:.4f}", flush=True)
    net.eval()

    # ---- 导出参数 ----
    exported_layers = []
    for lin in net.hidden_layers:
        exported_layers.append({
            "w": lin.weight.detach().numpy().astype(np.float64),
            "b": lin.bias.detach().numpy().astype(np.float64),
        })
    w_out = net.out.weight.detach().numpy().reshape(-1).astype(np.float64)
    b_out = float(net.out.bias.detach().item())

    # ---- 量纲对齐 anchor：v' = (v - m) / s * s_a + m_a ----
    anchor_info = {}
    with torch.no_grad():
        v_all = eval_forward(Xt).numpy().astype(np.float64)
    m, s = float(v_all.mean()), float(v_all.std() or 1.0)
    anchor_path = Path(args.match_anchor)
    if args.loss in ("reg", "hybrid"):
        # 回归/混合目标已经给出绝对尺度，再做均值/方差对齐会破坏校准
        print(f"[anchor] 跳过（--loss {args.loss} 自带绝对尺度）mlp mean/sd {m:.3f}/{s:.3f}")
        anchor_info = {"anchor": None, "mlpMean": m, "mlpSd": s}
    elif anchor_path.exists():
        raw = json.loads(anchor_path.read_text(encoding="utf-8"))
        idx = {nm: i for i, nm in enumerate(names)}
        a = np.zeros(dim)
        c = float(raw.get("b") or 0.0)
        raw_sd = raw.get("sd") or []
        raw_w = raw.get("w") or []
        raw_mu = raw.get("mu") or []
        for j, nm in enumerate(raw["names"]):
            k = idx.get(nm)
            if k is None:
                continue
            sdj = abs(float(raw_sd[j] if j < len(raw_sd) else 1.0)) or 1.0
            aj = float(raw_w[j] if j < len(raw_w) else 0.0) / sdj
            a[k] = aj
            c -= aj * float(raw_mu[j] if j < len(raw_mu) else 0.0)
        a_all = X.astype(np.float64) @ a + c
        m_a, s_a = float(a_all.mean()), float(a_all.std() or 1.0)
        anchor_info = {
            "anchor": str(anchor_path),
            "anchorMean": m_a,
            "anchorSd": s_a,
            "mlpMean": m,
            "mlpSd": s,
        }
        k_scale = s_a / s
        w_out = w_out * k_scale
        b_out = b_out * k_scale + (m_a - m * k_scale)
        print(f"[anchor] mlp mean/sd {m:.3f}/{s:.3f} -> anchor {m_a:.3f}/{s_a:.3f} scale={k_scale:.4f}")
    else:
        print(f"[anchor] 跳过（{anchor_path} 不存在）")

    # 对齐后再测一次 holdAcc（缩放是单调变换，acc 不变，这里只做记录）
    hold_acc = pair_acc(Pa_h, Pb_h)

    export_deep = is_explicit_deep or len(exported_layers) > 1 or act_name != "relu"
    out = {
        "version": 1,
        "kind": "mlp_deep" if export_deep else "mlp",
        "hidden": int(layer_dims[0]),
        "names": names,
        "mu": mu.tolist(),
        "sd": sd.tolist(),
        "zeroed": [names[i] for i in np.flatnonzero(flat)],
        "dropped": [names[i] for i in masked],
        "featureMask": mode,
        "unifiedBoard": unified_board,
        "maskReasons": {names[i]: reasons[i] for i in masked},
        **(
            {
                "act": act_name,
                "residual": bool(args.residual),
                "layers": [{"w": l["w"].tolist(), "b": l["b"].tolist()} for l in exported_layers],
                "wOut": w_out.tolist(),
                "bOut": float(b_out),
            }
            if export_deep
            else {
                "w1": exported_layers[0]["w"].tolist(),
                "b1": exported_layers[0]["b"].tolist(),
                "w2": w_out.tolist(),
                "b2": float(b_out),
            }
        ),
        "train": {
            "samples": int(n),
            "pairs": int(n_pairs),
            "trainPairs": int(n_tr),
            "games": int(games),
            "holdAcc": float(hold_acc),
            "bestEpoch": int(best_ep),
            "validationLoss": loss_curve,
            "heldOutPairs": int(hold_mask.sum()),
            "oppositePairs": int(len(left)),
            "identicalOppositePairs": int(aliases),
            "epochs": int(args.epochs),
            "lr": float(args.lr),
            "temp": float(T),
        },
        "meta": {
            "deckIndex": int(args.deck_index),
            "deckName": args.deck_name,
            "srcs": srcs,
            "hidden": int(layer_dims[0]),
            "layerDims": layer_dims,
            "act": act_name,
            "residual": bool(args.residual),
            "dropout": float(args.dropout),
            "holdEvery": int(args.hold_every),
            "loss": args.loss,
            "regScale": float(args.reg_scale),
            "regHp": float(args.reg_hp),
            "builtAt": None,
            **anchor_info,
        },
    }
    if args.film:
        roster=json.loads((Path(__file__).resolve().parents[2]/'data/film-roster.json').read_bytes())
        out['film']=dict(names=roster['names'],params=net.modulation.detach().tolist(),experts=[])
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    if args.film and not args.skip_experts and args.loss == "hybrid":
        from fit_experts import fit
        with torch.no_grad():
            hidden = eval_forward(Xt, features=True)
            pred = net.out(hidden).flatten()
        fit(out,Path(args.out),hidden,pred,torch.from_numpy(cond),reg_t_t,Pa,Pb,is_hold,T,args,
            raw_x=torch.from_numpy(Xs),masked=masked)
    print(f"[out] {args.out}  holdAcc={hold_acc:.4f}  w2norm={float(np.linalg.norm(w_out)):.3f}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
