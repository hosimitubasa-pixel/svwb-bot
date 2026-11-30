# R3b：pairwise/listwise 训练 V(PhiVec)。
#
# == 与 R3 的目标函数差别（这是全部重点）==
# R3 拟合 P(我赢 | 局面)，标签是整局胜负。问题在于：同一决策点的所有候选往往
# 「最后都赢」或「都输」，胜负这个标签在候选之间没有方差，梯度就学不到「A 比 B 好」。
# 实测过：AUC 0.8068 却单独打平 Φ（-1.13 ±1.09）。
#
# 这里改用**偏好对**：同一决策点内两个候选，按 (胜负, 终局血量差) 字典序定优劣，
# 直接学 log σ(score(A) - score(B))。差分自动消掉全部「候选间恒定」的特征，
# 不需要再手写 --drop。
#
# == 两种模式 ==
#   --mode eval   只算现有分数向量的候选排序准确率（Φ baseline vs 已训的 V）。秒级。
#   --mode train  pairwise 训练 + 导出可折叠的线性权重表。
#
# 用法（Windows / GBK 控制台，输出全 ASCII）：
#   python tools/train/tmp_pairwise_train.py --mode eval --src logs/train/pw_d63
#   python tools/train/tmp_pairwise_train.py --mode train --src logs/train/pw_d63 \
#       --out data/phi-learned-d63-pw.json

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch


def load(src):
    info = json.loads(Path(src + ".json").read_text(encoding="utf-8"))
    dim = int(info["dim"])
    x = np.fromfile(src + ".x.f32", dtype=np.float32)
    n = x.size // dim
    x = x.reshape(n, dim).astype(np.float64)
    y5 = np.fromfile(src + ".y.f32", dtype=np.float32).reshape(n, 5)
    return info, x, y5[:, 0], y5[:, 1].astype(np.int64), y5[:, 2].astype(np.int64), y5[:, 3], y5[:, 4]


def groups(dpid):
    """返回每组的样本下标列表。"""
    order = np.argsort(dpid, kind="stable")
    out = []
    cur = []
    last = None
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


LABEL_MODE = "win-hp"


def better(yv, hp, i, j):
    """>0 表示 i 优于 j，0 表示不可分。
    win-hp：字典序 (胜负, 终局血量差)——同胜负时血多者优。
    win：只看胜负，同胜负即不可分（用来单独检验血量差这一维有没有信息）。
    """
    if LABEL_MODE == "win":
        if yv[i] == yv[j]:
            return 0
        return 1 if yv[i] > yv[j] else -1
    vi = (float(yv[i]), float(hp[i]))
    vj = (float(yv[j]), float(hp[j]))
    if vi == vj:
        return 0
    return 1 if vi > vj else -1


def pair_acc(s, yv, hp, gs):
    """候选对的排序准确率。返回 (正确率, 可比较对数, 平分数)。"""
    tot = 0
    cor = 0
    tie = 0
    for idx in gs:
        for a in range(len(idx)):
            for b in range(a + 1, len(idx)):
                i, j = idx[a], idx[b]
                lab = better(yv, hp, i, j)
                if lab == 0:
                    continue
                if s[i] == s[j]:
                    tie += 1
                    continue
                tot += 1
                if (s[i] > s[j]) == (lab > 0):
                    cor += 1
    return (cor / tot if tot else float("nan")), tot, tie


def load_model(path):
    """兼容两种 payload 形态：
    - 折叠好的 {a, c}（本脚本导出）
    - 训练原样的 {w, b, mu, sd}（tmp_r3_export.py 导出）⇒ 运行时折算 a=w/sd、c=b-Σa·mu
    """
    m = json.loads(Path(path).read_text(encoding="utf-8"))
    if "a" in m:
        a = np.asarray(m["a"], dtype=np.float64)
        c = float(m.get("c", 0.0))
    else:
        w = np.asarray(m["w"], dtype=np.float64)
        mu = np.asarray(m["mu"], dtype=np.float64)
        sd = np.asarray(m["sd"], dtype=np.float64)
        b = float(m.get("b", 0.0))
        a = w / np.maximum(sd, 1e-6)
        c = b - float(np.dot(a, mu))
    return m, a, c


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="eval", choices=["eval", "train"])
    ap.add_argument("--src", default="E:/dswork/cardbot/logs/train/pw_d63")
    ap.add_argument("--model", default="E:/dswork/cardbot/data/phi-learned-d63.json",
                    help="eval 模式：现有的 pointwise V（R3 产物）")
    ap.add_argument("--out", default="E:/dswork/cardbot/data/phi-learned-d63-pw.json")
    ap.add_argument("--epochs", type=int, default=1500)
    ap.add_argument("--lr", type=float, default=0.1,
                    help="差分特征已标准化，0.1 是合适量级（未标准化时用 0.02 也会走成抵消解）")
    ap.add_argument("--wd", type=float, default=1e-4)
    ap.add_argument("--holdout", type=float, default=0.2)
    ap.add_argument("--seed", type=int, default=1)
    # 线性表把 32 维当加性项相加，表达不出「key 牌在手 but 未打出」这类交互；
    # --arch mlp 换一层隐层的小网络做同一 pairwise 目标，默认仍走 linear。
    ap.add_argument("--arch", default="linear", choices=["linear", "mlp"])
    ap.add_argument("--hidden", type=int, default=16)
    # 默认丢掉三类维度（依据 tmp_pairwise_diag.py 的单维 pair-acc 实测）：
    #   x.facePotential / x.lethalLine —— 部署时拿不到，恒 0
    #   x.terminal —— 0.1897，浅模拟的终局判定与真胜负强反向，纯噪声
    #   x.turn / x.maxResource / deck 数 / oppHandCount / w.hand —— 组内恒等，差分恒 0
    #   x.oppAmuletCount —— 全数据集只有 3 个可比对，学到的是 3 个样本的过拟合
    #
    # **`w.boost` 已移出本列表**：那条「组内恒等」的结论是在 boostWeight=0 的旧采集上
    # 测的（那时这一列全 0，当然恒等）。deck 63 打开 boostWeight=0.5 后实测
    # 2139 个决策点里 2014 个的组内 boost 有真实差分（同一回合打出不同牌 ⇒ 剩余手牌
    # 的 spellboost 计数不同），保留 drop 等于把「已累积魔力增幅」这条卡组特征
    # 从 V 的视野里删掉，与加它的目的正好相反。
    ap.add_argument("--drop", default=(
        "x.facePotential,x.lethalLine,x.terminal,"
        "x.turn,x.maxResource,x.myDeckCount,x.oppDeckCount,x.oppHandCount,"
        "w.hand,x.oppAmuletCount"),
                    help="逗号分隔，训练时清零这些列（部署时拿不到的输入）")
    ap.add_argument("--label", default="win-hp", choices=["win", "win-hp"],
                    help="偏好对的判优口径：win 只看胜负，win-hp 再比终局血量差")
    args = ap.parse_args()

    global LABEL_MODE
    LABEL_MODE = args.label

    info, x, yv, dpid, gid, phi, hp = load(args.src)
    n, dim = x.shape
    names = info["names"]
    gs = groups(dpid)
    nPairs = sum(len(idxs) * (len(idxs) - 1) // 2 for idxs in gs)
    print(f"[R3b] samples {n}  dim {dim}  decision-points {len(gs)}  candidate-pairs {nPairs}")
    print(f"[R3b] y=1 share {float(yv.mean()):.3f}  hp mean {float(hp.mean()):.1f}")

    zeroed = []
    if args.drop:
        for nm in [s.strip() for s in args.drop.split(",") if s.strip()]:
            if nm not in names:
                print(f"[warn] --drop 未知列 {nm}")
                continue
            x[:, names.index(nm)] = 0.0
            zeroed.append(nm)
    if zeroed:
        print(f"[R3b] zeroed {zeroed}")
        # 硬校验：清零必须真的写进去，否则这些噪声维会带着非零权重进部署表
        for nm in zeroed:
            col = x[:, names.index(nm)]
            if np.any(col != 0):
                print(f"[fatal] 清零失败 {nm} 仍有 {int((col != 0).sum())} 个非零")
                sys.exit(5)
        print(f"[R3b] 清零校验通过：{len(zeroed)} 列全 0")

    # ---- 打分基线：Φ 本体（y 列第 4 项就是 phiVectorScore，与 positionValue 同值）----
    acc_phi, tot_phi, tie_phi = pair_acc(phi, yv, hp, gs)
    print(f"[baseline] Phi solo        pair-acc {acc_phi:.4f}  comparable {tot_phi}  ties {tie_phi}")

    # ---- 现有 pointwise V（R3 产物）----
    try:
        m, a, c = load_model(args.model)
        if a.size == dim:
            s_v = x @ a + c
            acc_v, tot_v, tie_v = pair_acc(s_v, yv, hp, gs)
            print(f"[baseline] V(pointwise)     pair-acc {acc_v:.4f}  comparable {tot_v}  ties {tie_v}")
            for lam in (0.1, 0.3, 1.0, 3.0):
                s_mix = phi + lam * s_v
                am, tm, _ = pair_acc(s_mix, yv, hp, gs)
                print(f"[baseline] Phi + {lam:>4}*V      pair-acc {am:.4f}  comparable {tm}")
        else:
            print(f"[warn] 模型的 a 维度 {a.size} != {dim}，跳过 pointwise V 对照")
    except FileNotFoundError:
        print(f"[warn] 找不到 {args.model}，跳过 pointwise V 对照")

    if args.mode == "eval":
        return

    # ---- 构造偏好对（组内全部对，按 gid 切 holdout）----
    pa, pb, plab, pgid = [], [], [], []
    for idxs in gs:
        for i in range(len(idxs)):
            for j in range(i + 1, len(idxs)):
                ii, jj = idxs[i], idxs[j]
                lab = better(yv, hp, ii, jj)
                if lab == 0:
                    continue
                if lab > 0:
                    pa.append(ii)
                    pb.append(jj)
                else:
                    pa.append(jj)
                    pb.append(ii)
                plab.append(1.0)
                pgid.append(gid[ii])
    pa = np.asarray(pa, dtype=np.int64)
    pb = np.asarray(pb, dtype=np.int64)
    plab = np.asarray(plab, dtype=np.float64)
    pgid = np.asarray(pgid, dtype=np.int64)
    m_pairs = pa.size
    print(f"[R3b] usable pairs {m_pairs}")

    nGames = int(pgid.max()) + 1 if pgid.size else 1
    teG = np.zeros(nGames, dtype=bool)
    teG[np.random.default_rng(args.seed).permutation(nGames)[: max(1, int(nGames * args.holdout))]] = True
    mTe = teG[pgid]
    mTr = ~mTe
    print(f"[R3b] split by game: train pairs {int(mTr.sum())}  holdout pairs {int(mTe.sum())}")

    # 差分特征：pairwise 只依赖 x(A)-x(B)，平移量自动消掉
    # torch 默认 float32，numpy 侧是 float64，必须显式转换否则 Linear 报 dtype 不一致
    dTr = torch.from_numpy((x[pa[mTr]] - x[pb[mTr]]).astype(np.float32))
    dTe = torch.from_numpy((x[pa[mTe]] - x[pb[mTe]]).astype(np.float32))
    if mTe.sum() == 0:
        print("[error] holdout 为空，减少 --holdout")
        sys.exit(4)

    # 差分特征必须逐维标准化。32 维的量纲差两个数量级（x.oppHp 差分 ±20，
    # x.myAmuletCount 差分 ±1），未标准化时 Adam 的条件数极差，实测会收敛到
    # 「大正大负互相抵消」的解——holdout 0.4746、连全样本也只有 0.4499。
    dsd = dTr.numpy().astype(np.float64).std(axis=0)
    dsd[dsd < 1e-9] = 1.0
    dsd_t = torch.from_numpy(dsd.astype(np.float32))
    lossf = torch.nn.BCEWithLogitsLoss()

    def fit(d, epochs):
        """在标准化空间解 pairwise 逻辑回归，返回原尺度权重与最终 loss。

        用 LBFGS + strong-Wolfe 而不是 Adam：这个目标是凸的，Adam 在共线差分特征上
        会僵在初始化附近（实测 3000 步后 loss 仍 0.6785≈ln2、w 只有 0.3 量级），
        而 LBFGS 的二阶近似能把条件数问题吃掉。epochs 按「20 次内部迭代」折算成
        LBFGS 调用轮数，保持与旧命令行参数语义一致。
        """
        torch.manual_seed(args.seed)
        net = torch.nn.Linear(dim, 1, bias=False)  # 无 bias：差分里 bias 项恒为 0
        # 必须显式零初始化。nn.Linear 默认是 kaiming 均匀随机；被 --drop 清零的列
        # 梯度恒为 0，优化器不会改动它们，随机初值就会原封不动留在导出权重表里
        # （实测 x.terminal 残留 +4.75）。目标是凸的，零初始化不改变最优解。
        net.weight.data.zero_()
        opt = torch.optim.LBFGS(net.parameters(), lr=1.0, max_iter=20,
                                history_size=20, line_search_fn='strong_wolfe')
        y = torch.ones(d.shape[0])
        ds = d / dsd_t

        def closure():
            opt.zero_grad()
            loss = lossf(net(ds).squeeze(1), y)
            loss.backward()
            return loss

        for _ in range(max(1, epochs // 20)):
            opt.step(closure)
        with torch.no_grad():
            final = float(lossf(net(ds).squeeze(1), y).item())
            w_std = net.weight.detach().numpy().reshape(-1).astype(np.float64)
        # z = w_std·(d/dsd) = (w_std/dsd)·d ⇒ 换回原尺度
        return w_std / dsd, final

    def run_mlp():
        """一层 ReLU 隐层的 pairwise 排序网络（--arch mlp）。

        与线性分支的唯一结构差异：打分不再是 w·x，而是 w2·relu(w1·((x-mu)/sd)+b1)+b2，
        于是 mu/sd 必须真实导出（线性分支把标准化折进了 w，导出 mu=0/sd=1）。
        部署侧 src/decide/phi-learned.js 已有对应 kind='mlp' 推理分支，字段名必须一致。
        """
        H = args.hidden
        mu = x.mean(axis=0)
        sd = x.std(axis=0)
        sd[sd < 1e-9] = 1.0
        xz = (x - mu) / sd
        dropIdx = [names.index(nm) for nm in zeroed]
        for k in dropIdx:
            xz[:, k] = 0.0
        X = torch.from_numpy(xz.astype(np.float32))

        def fit_mlp(mask):
            torch.manual_seed(args.seed)
            net = torch.nn.Sequential(
                torch.nn.Linear(dim, H), torch.nn.ReLU(), torch.nn.Linear(H, 1))
            with torch.no_grad():
                # 输出层零初始化 => 初始 s 恒为 0，与线性分支零初始化同义。
                # 隐层不能也零初始化：那样 ReLU 输出恒 0，第一层梯度恒 0，网络永远学不动，
                # 所以只把第一层随机值压小（0.1 倍）。
                net[0].weight.mul_(0.1)
                net[0].bias.zero_()
                net[2].weight.zero_()
                net[2].bias.zero_()
            opt = torch.optim.LBFGS(net.parameters(), lr=1.0, max_iter=20,
                                    history_size=20, line_search_fn='strong_wolfe')
            ya = torch.ones(int(mask.sum()))

            def closure():
                opt.zero_grad()
                # 有偏置项后 f(xa)-f(xb) != f(xa-xb)，必须分别前向
                s = net(X[pa[mask]]).squeeze(1) - net(X[pb[mask]]).squeeze(1)
                loss = lossf(s, ya)
                loss.backward()
                return loss

            for _ in range(max(1, args.epochs // 20)):
                opt.step(closure)
            with torch.no_grad():
                s = net(X).squeeze(1).numpy().astype(np.float64)
                fin = float(lossf(torch.from_numpy(
                    (s[pa[mask]] - s[pb[mask]]).astype(np.float32)), ya).item())
            return net, s, fin

        netTr, s_tr, loss_tr = fit_mlp(mTr)
        gs_te = [idxs for idxs in gs if teG[gid[idxs[0]]]]
        acc_te, tot_te, tie_te = pair_acc(s_tr, yv, hp, gs_te)
        acc_phi_te, tot_phi_te, _ = pair_acc(phi, yv, hp, gs_te)
        print(f"[R3b-mlp] H={H} holdout pair-acc {acc_te:.4f}  comparable {tot_te}  ties {tie_te}")
        print(f"[R3b-mlp] 同 holdout 组 Phi {acc_phi_te:.4f} comparable {tot_phi_te}")
        print(f"[R3b-mlp] 增益 {acc_te - acc_phi_te:+.4f}")
        print(f"[R3b-mlp] train loss {loss_tr:.4f}   (ln2=0.6931 表示完全没学到)")

        net, s_all, _ = fit_mlp(np.ones_like(mTr))
        acc_all, tot_all, tie_all = pair_acc(s_all, yv, hp, gs)
        acc_phi, tot_phi_all, _ = pair_acc(phi, yv, hp, gs)
        print(f"[R3b-mlp] full-sample pair-acc {acc_all:.4f}  comparable {tot_all} (虚高，仅参考)")

        s_phi_all = phi[pa] - phi[pb]
        s_v_all = s_all[pa] - s_all[pb]
        scale = float(np.std(s_phi_all) / max(1e-9, np.std(s_v_all)))
        print(f"[R3b-mlp] scale to Phi units: *{scale:.4f}")

        w1 = net[0].weight.detach().numpy().astype(np.float64).copy()
        b1 = net[0].bias.detach().numpy().astype(np.float64).copy()
        w2 = net[2].weight.detach().numpy().reshape(-1).astype(np.float64).copy()
        b2 = float(net[2].bias.detach().item())
        # 被 --drop 的维在训练里输入恒 0，其梯度也恒 0，但隐层是随机初值 ⇒ 该列会留着
        # 非零权重。推理侧这些维不为 0，不显式清零就会在部署时偷偷参与打分。
        for k in dropIdx:
            w1[:, k] = 0.0
        # 整体缩放只作用在输出层，再按 Phi 尺度中心化（与线性分支 b = -base 对齐）
        w2 = w2 * scale
        base = float(np.mean(s_all) * scale)
        b2f = b2 * scale - base

        order = np.argsort(-np.abs(w1).sum(axis=0))
        print("[R3b-mlp] top input dims (|w1| 按列求和降序):")
        for k in order[:12]:
            print(f"    {names[k]:<22} {np.abs(w1[:, k]).sum():.4f}")

        payload = {
            "version": 1,
            "kind": "mlp",
            "hidden": H,
            "names": names,
            "mu": [float(v) for v in mu],
            "sd": [float(v) for v in sd],
            "zeroed": zeroed,
            "dropped": [],
            "w1": w1.tolist(),
            "b1": b1.tolist(),
            "w2": w2.tolist(),
            "b2": b2f,
            # 线性字段留空，便于沿用同一份加载器的旧路径读取时不炸
            "w": [0.0] * dim,
            "b": 0.0,
            "train": {
                "deckIndex": info.get("deckIndex"),
                "deckName": info.get("deckName"),
                "samples": int(n),
                "games": int(info.get("games") or 0),
            },
            "meta": {
                "src": str(args.src),
                "kind": "phi-learned-pairwise",
                "arch": "mlp",
                "hidden": H,
                "samples": int(n),
                "pairs": int(m_pairs),
                "decisionPoints": int(len(gs)),
                "holdoutPairAcc": acc_te,
                "fullPairAcc": acc_all,
                "phiBaselinePairAcc": acc_phi,
                "scale": scale,
                "center": base,
                "epochs": args.epochs,
                "seed": args.seed,
                "objective": "pairwise-logloss over (win, hp-margin) preference",
            },
        }
        Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=1),
                                 encoding="utf-8")
        print(f"[out] {args.out}")

    if args.arch == "mlp":
        run_mlp()
        return

    w_tr, train_loss = fit(dTr, args.epochs)
    # 评估必须和 Phi 基线同口径。pair_acc 会排除双方得分相同的 ties，而
    # (s>0).mean() 把 w·d==0 的对直接判为错——差分特征大量为 0 时两者能差 20pp，
    # 所以只能用 pair_acc 报 holdout，否则数字和 Phi 的 0.5588 不可比。
    s_vec_tr = x @ w_tr
    gs_te = [idxs for idxs in gs if teG[gid[idxs[0]]]]
    acc_te, tot_te, tie_te = pair_acc(s_vec_tr, yv, hp, gs_te)
    # 基线必须报同一批 holdout 组上的数字。0.5588 是全部 18065 对的均值，
    # 和 holdout 的 4177 对不是同一个子集，直接比会误判胜负。
    acc_phi_te, tot_phi_te, _ = pair_acc(phi, yv, hp, gs_te)
    print(f"[R3b] holdout pair-acc {acc_te:.4f}  comparable {tot_te}  ties {tie_te}")
    ok = f"{acc_phi_te:.4f}"
    print(f"[R3b] 同 holdout 组 Phi {ok} comparable {tot_phi_te}")
    print(f"[R3b] 增益 {acc_te - acc_phi_te:+.4f}")
    print(f"[R3b] train loss {train_loss:.4f}   (ln2=0.6931 表示完全没学到)")

    # 全量重训出部署权重
    dAll = torch.from_numpy((x[pa] - x[pb]).astype(np.float32))
    w, _ = fit(dAll, args.epochs)
    s_all_vec = x @ w
    acc_all, tot_all, tie_all = pair_acc(s_all_vec, yv, hp, gs)
    print(f"[R3b] full-sample pair-acc {acc_all:.4f}  comparable {tot_all} (虚高，仅参考)")

    # ---- 尺度对齐：pairwise 只定义到「差分的排序」，绝对尺度任意 ----
    # 部署是 Phi + lam*V，两个尺度必须可比。这里把 V 缩放到与 Phi 在候选内的
    # 标准差相当：Phi 在候选间的 std 就是当前度量单位 1。
    s_phi_all = phi[pa] - phi[pb]
    s_v_all = s_all_vec[pa] - s_all_vec[pb]
    scale = float(np.std(s_phi_all) / max(1e-9, np.std(s_v_all)))
    # 缩放到「同尺度 1:1」（等价于 lam=1 时 V 与 Phi 的贡献同级）
    w = w * scale
    print(f"[R3b] scale to Phi units: *{scale:.4f}")

    # 防御性置零：即使优化器因初值或数值噪声在 --drop 列上留下非零权重，
    # 也必须在导出前清掉，否则这些维会参与部署时的打分。
    for nm in zeroed:
        w[names.index(nm)] = 0.0

    # 中心化：让 V 在数据上的均值为 0，于是它只贡献排序不贡献平移
    base = float(np.mean(x @ w))
    order = np.argsort(-np.abs(w))
    print("[R3b] top weights (|w| 降序):")
    for k in order[:12]:
        print(f"    {names[k]:<22} {w[k]:+.4f}")

    payload = {
        "version": 1,
        "kind": "linear",
        "hidden": 0,
        "names": names,
        "mu": [0.0] * dim,
        "sd": [1.0] * dim,
        "zeroed": zeroed,
        "dropped": [],
        # 加载器 (src/decide/phi-learned.js) 按 a_i = w_i/sd_i、c = b - Σ a_i·mu_i 折叠。
        # 这里 mu=0、sd=1 ⇒ a = w、c = b。scale 已把 V 拉到与 Phi 同量纲，
        # 所以部署侧直接用 Phi + lam*V，lam=1 就是「与 Phi 等权」。
        "w": [float(v) for v in w],
        "b": -base,
        "train": {
            "deckIndex": info.get("deckIndex"),
            "deckName": info.get("deckName"),
            "samples": int(n),
            "games": int(info.get("games") or 0),
        },
        "meta": {
            "src": str(args.src),
            "kind": "phi-learned-pairwise",
            "samples": int(n),
            "pairs": int(m_pairs),
            "decisionPoints": int(len(gs)),
            "holdoutPairAcc": acc_te,
            "fullPairAcc": acc_all,
            "phiBaselinePairAcc": acc_phi,
            "scale": scale,
            "center": base,
            "epochs": args.epochs,
            "lr": args.lr,
            "wd": args.wd,
            "seed": args.seed,
            "objective": "pairwise-logloss over (win, hp-margin) preference",
        },
    }
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[out] {args.out}")


if __name__ == "__main__":
    main()
