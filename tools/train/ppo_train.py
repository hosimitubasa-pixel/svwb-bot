"""PPO 训练：在 cardbot 的 JS 环境池上做在线策略梯度。

分工（见 docs/rl-human-level-plan.md）：
    JS 侧  —— 规则、读态、枚举合法动作、执行、对手 AI。规则的唯一真源。
    Python —— 批前向、采样、GAE、PPO 更新。只碰张量。

一批 K 个环境同步推进，一次 IPC 往返换取 K 步 —— 这是把 SWB-RL 的
72 步/s 基线拉到 6500+ 的关键，而不是把网络改小。瓶颈已经不在 GPU：
`bench_e2e.py` 显示前向只占 11%，88% 的时间在 JS 侧推进 + IPC。

用法：
    D:\\dswork\\.venv-cuda\\Scripts\\python.exe tools/train/ppo_train.py --steps 200000
    ... --k 256 --rollout 32 --eval-every 50000

吞吐数据与取舍见 docs/ppo-throughput.md。

指标诚实性：
    * 训练对手是 JS 侧的脚本 AI，不是本策略的副本，所以不构成自评。
    * 但「对训练对手的胜率」仍不能当作水平证据 —— M3 的结论必须用 held-out
      seed 段 + 外部对手池（启发式 1-ply、SWB-RL）另行评估。
    * 这里的 eval 只用 disjoint seed（>= 900001），仅作「有没有学崩」的哨兵。
"""

from __future__ import annotations

import argparse
import time

import numpy as np

from env_client import CAND_DIM, CAND_SLOTS, OBS_DIM, EnvClient, build_net, load_schema

SCHEMA = load_schema()
EVAL_SEED_BASE = 900001


def masked_log_softmax(logits, mask):
    """mask 为 0 的位置概率恒 0。全 0 行给它 0 概率，不产生 NaN。"""
    import torch

    neg = torch.finfo(logits.dtype).min / 4
    z = torch.where(mask > 0, logits, torch.full_like(logits, neg))
    return torch.log_softmax(z, dim=-1)


class Rollout:
    """定长环形缓冲。存 CPU，更新时整块搬到 GPU —— 每步单独 H2D 只有 8KB，
    但那是 2048 次小拷贝，反而比一次性搬慢。"""

    def __init__(self, horizon: int, k: int):
        import torch

        self.T, self.K = horizon, k
        self.state = torch.zeros(horizon, k, OBS_DIM)
        self.cand = torch.zeros(horizon, k, CAND_SLOTS, CAND_DIM)
        self.mask = torch.zeros(horizon, k, CAND_SLOTS, dtype=torch.bool)
        self.act = torch.zeros(horizon, k, dtype=torch.long)
        self.logp = torch.zeros(horizon, k)
        self.val = torch.zeros(horizon, k)
        self.rew = torch.zeros(horizon, k)
        self.done = torch.zeros(horizon, k)
        self.ptr = 0

    def reset(self) -> None:
        self.ptr = 0

    def add_obs(self, i, state, cand, mask, act, logp, val) -> None:
        """s_i, a_i, logp_i, v_i —— 必须在 cli.step() 之前落库。

        帧里的 ndarray 是 self._payload 上的视图，step() 的下一次读会原地
        覆盖它。所以这里必须拷贝：省这次拷贝的代价是「缓冲区装着 s_{t+1}
        却配着 s_t 的动作」，那种错位不会崩，只会让 ratio 整体漂移、
        kl 变成 inf —— 一个看起来还在训练、实际学不动的 bug。
        """
        import torch

        self.state[i] = torch.from_numpy(np.array(state, copy=True))
        self.cand[i] = torch.from_numpy(np.array(cand, copy=True))
        self.mask[i] = torch.from_numpy(np.array(mask, copy=True, dtype=bool))
        self.act[i] = torch.as_tensor(act, dtype=torch.long)
        self.logp[i] = torch.as_tensor(logp, dtype=torch.float32)
        self.val[i] = torch.as_tensor(val, dtype=torch.float32)

    def add_outcome(self, i, rew, done) -> None:
        """r_{i+1}, done_{i+1} —— 只能在 cli.step() 之后写。"""
        import torch

        self.rew[i] = torch.from_numpy(np.array(rew, copy=True))
        self.done[i] = torch.from_numpy(np.array(done, copy=True, dtype=np.float32))

    @property
    def full(self) -> bool:
        return self.ptr >= self.T


def compute_gae(rew, val, done, gamma, lam):
    """逐步回看的 GAE。

    done 那一步的 next value 必须是 0：那一格的 reward 已经是终局回报，
    再往后 bootstrap 就等于给败局补了一个「未来还能赢」的期望。
    """
    T, K = rew.shape
    adv = rew.new_zeros(T, K)
    last = rew.new_zeros(K)
    for t in range(T - 1, -1, -1):
        nv = last if t == T - 1 else val[t + 1]
        nv = nv * (1.0 - done[t])
        delta = rew[t] + gamma * nv - val[t]
        last = delta + gamma * lam * (1.0 - done[t]) * last
        adv[t] = last
    return adv


def win_target(rew, done):
    """把「本局最终胜负」反推给同一局的每一帧。

    done[t]==1 表示 step t 之后这一局结束了，所以 rew[t] 就是终局奖励
    （±1；判平为 0）。从尾往前扫，把最近的终局符号刷给所有更早的帧。
    跨缓冲区边界的那几帧拿不到结果，z 留 0，后面用 mask 丢掉——PPO 的
    rollout 只有 8192 步，一局通常跨不了几次，损失样本可以忽略。
    """
    import torch

    T, K = rew.shape
    z = rew.new_zeros(T, K)
    nxt = rew.new_zeros(K)
    for t in range(T - 1, -1, -1):
        fin = done[t] > 0.5
        zt = torch.where(fin, rew[t].sign(), nxt)
        z[t] = zt
        nxt = zt
    return z


def ppo_update(net, opt, buf, device, args, metrics):
    """在收集到的 rollout 上做若干 epoch 的裁剪目标更新。"""
    import torch
    import torch.nn.functional as F

    state = buf.state.to(device, non_blocking=True)
    cand = buf.cand.to(device, non_blocking=True)
    mask = buf.mask.to(device, non_blocking=True)
    act = buf.act.to(device, non_blocking=True)
    old_logp = buf.logp.to(device, non_blocking=True)
    val = buf.val.to(device, non_blocking=True)
    rew = buf.rew.to(device, non_blocking=True)
    done = buf.done.to(device, non_blocking=True)

    with torch.no_grad():
        adv = compute_gae(rew, val, done, args.gamma, args.lam)
        ret = adv + val
        adv = (adv - adv.mean()) / (adv.std() + 1e-8)
        wt = win_target(rew, done) if args.win_coef > 0 else None

    N = buf.T * buf.K

    def flat(x):
        return x.reshape(N, *x.shape[2:])

    state, cand, mask, act = flat(state), flat(cand), flat(mask), flat(act)
    old_logp, ret, adv = old_logp.reshape(N), ret.reshape(N), adv.reshape(N)
    wt = None if wt is None else wt.reshape(N)

    idx = torch.randperm(N, device=device)
    mb = max(1, args.minibatch)
    tot = {"pi": 0.0, "v": 0.0, "ent": 0.0, "kl": 0.0, "clip": 0.0, "w": 0.0, "nb": 0}
    for _ in range(args.epochs):
        for s in range(0, N, mb):
            j = idx[s : s + mb]
            logits, v, w = net.forward_all(state[j], cand[j])
            logp_all = masked_log_softmax(logits, mask[j])
            logp = logp_all.gather(1, act[j].unsqueeze(1)).squeeze(1)
            ratio = (logp - old_logp[j]).exp()
            a = adv[j]
            unclipped = ratio * a
            clipped = ratio.clamp(1 - args.clip, 1 + args.clip) * a
            pi_loss = -torch.min(unclipped, clipped).mean()
            v_loss = F.mse_loss(v, ret[j])
            ent = -(logp_all.exp() * logp_all).sum(-1).mean()
            loss = pi_loss + args.vf_coef * v_loss - args.ent_coef * ent

            if wt is not None and w is not None:
                # 只用真正有胜负结论的帧：z=±1 才进 BCE，平局和跨边界的 0 都丢掉。
                zj = wt[j]
                m = zj.abs() > 0.5
                if bool(m.any()):
                    w_loss = F.binary_cross_entropy_with_logits(w[m], (zj[m] > 0).float())
                    loss = loss + args.win_coef * w_loss
                    tot["w"] += w_loss.item()

            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), args.max_grad)
            opt.step()

            with torch.no_grad():
                tot["pi"] += pi_loss.item()
                tot["v"] += v_loss.item()
                tot["ent"] += ent.item()
                tot["kl"] += (old_logp[j] - logp).mean().item()
                tot["clip"] += ((ratio - 1).abs() > args.clip).float().mean().item()
                tot["nb"] += 1

    nb = max(1, tot["nb"])
    for k in ("pi", "v", "ent", "kl", "clip", "w"):
        metrics[k] = tot[k] / nb


def cpu_act(logits: np.ndarray, mask: np.ndarray):
    """按 mask 采样一个动作，并返回它的 log 概率。

    logp 必须走 log_softmax 而不是 log(概率)：一旦对概率做 1e-30 之类的
    截断，PPO 的 ratio 就变成 exp(有限 − 被截断的极值)，第一个更新直接
    飞成 inf。这里刻意让 numpy 里的数值路径与 ppo_update 的 torch 路径
    同形，ratio 起点才真能恒为 1。
    """
    S = logits.shape[1]
    lg = logits.astype(np.float64, copy=True)
    lg[mask == 0] = -np.inf
    m = lg.max(axis=1, keepdims=True)
    dead = ~np.isfinite(m).ravel()  # 整行没有合法动作，env 侧会当无效动作
    m[dead] = 0.0
    lse = np.log(np.exp(lg - m).sum(axis=1, keepdims=True))
    lp = lg - m - lse
    if dead.any():
        # 与 torch 侧一致：全 mask 行的 masked_log_softmax 退化成均匀分布。
        lp[dead] = -np.log(S)
    p = np.exp(lp)
    u = np.random.random((p.shape[0], 1))
    choice = (p.cumsum(axis=1) < u).sum(axis=1).clip(0, S - 1).astype(np.int64)
    logp = lp[np.arange(p.shape[0]), choice]
    return choice, logp


def env_extra(args, eval_mode=False) -> list[str]:
    """把对手/座位/卡组开关透传给 JS 侧。默认值即老行为，不传也不影响。

    哨兵评估默认换成更强的对手（--eval-opponent，缺省 search）：训练对手弱一点
    学得快，但「有没有学崩」必须拿固定的强对手量，否则对手跟着变就看不出退步。
    """
    opp = args.eval_opponent if eval_mode else args.opponent
    extra: list[str] = []
    if opp != "builtin":
        extra += ["--opponent", opp]
    if args.seat != "first":
        extra += ["--seat", args.seat]
    if args.deck != "mixed":
        extra += ["--deck", args.deck]
    # 卡组池范围：默认 first 与历史所有跑分口径一致；all 把全库 108 套都放进池子。
    # 训练与评估都透传，否则两边环境分布不同，胜率就没法比。
    if getattr(args, "deck_pool", "first") != "first":
        extra += ["--deck-pool", args.deck_pool]
    # 势能型 shaping 只在训练侧开：评估只看胜负，不需要回报，也就没必要多算 Φ。
    if not eval_mode and getattr(args, "shaping", "off") != "off":
        extra += ["--shaping", args.shaping, "--gamma", repr(args.gamma)]
    return extra


def load_init(net, path: str, dev: str, keep_value: bool = False) -> None:
    """热启动：吃 BC 的 {state_dict} 或 PPO 的 {net}，两种存档都认。

    value 头默认重新初始化——BC 只用 CE 训策略，那个头是随机构造出来的，
    把它当预训练成果继承下来没有意义，还会污染 GAE 初值。
    keep_value=True 时反而保留：那是 value_pretrain.py 用 .bcx 胜负标签
    专门训出来的头（局内前 1/4 AUC 0.645 vs 随机 0.5），丢掉才是浪费。
    """
    import torch

    ck = torch.load(path, map_location=dev, weights_only=False)
    sd = ck.get("state_dict") or ck.get("net") or ck
    heads = ("value.", "win.")
    skipped = [k for k in sd if k.startswith(heads)]
    if not keep_value:
        sd = {k: v for k, v in sd.items() if not k.startswith(heads)}
    else:
        # 存档可能带着形状不同的评估头（value_pretrain.py 用 --head win 时留下的
        # 默认 Linear(256,1) 就是这种）。名字对得上但形状对不上的键必须丢掉，
        # 否则 load_state_dict 会把整次热启动判成「含未知张量」。
        cur = net.state_dict()
        sd = {k: v for k, v in sd.items()
              if not k.startswith(heads) or (k in cur and cur[k].shape == v.shape)}
    missing, unexpected = net.load_state_dict(sd, strict=False)
    if unexpected:
        raise SystemExit(f"热启动权重含未知张量：{unexpected}")
    still = [k for k in missing if not k.startswith(heads)]
    if still:
        raise SystemExit(f"热启动权重缺少策略张量：{still}")
    if keep_value:
        print(f"[热启动] {path}  载入 {len(sd)} 个张量，评估头一并继承"
              f"（仍缺 {len([k for k in missing if k.startswith(heads)])} 个）",
              flush=True)
    else:
        print(
            f"[热启动] {path}  载入 {len(sd)} 个张量，评估头重新随机（跳过 {len(skipped)} 个）",
            flush=True,
        )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--k", type=int, default=256, help="并行环境数")
    ap.add_argument("--rollout", type=int, default=32, help="每次更新前收集的批数")
    ap.add_argument("--steps", type=int, default=200_000, help="目标总环境步数")
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--minibatch", type=int, default=2048)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--gamma", type=float, default=0.99)
    ap.add_argument("--lam", type=float, default=0.95)
    # 势能型奖励 shaping（M3 试验）。off = 历史行为；potential 会把这个 --gamma
    # 一并透传给 JS 侧，两侧必须同值，否则望远镜相消失效（见 docs/m3-reward-shaping.md）。
    ap.add_argument("--shaping", default="off", choices=["off", "potential"])
    ap.add_argument("--clip", type=float, default=0.2)
    ap.add_argument("--ent-coef", type=float, default=0.01)
    ap.add_argument("--vf-coef", type=float, default=0.5)
    ap.add_argument("--max-grad", type=float, default=0.5)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--node", default="node")
    ap.add_argument("--out", default="logs/train/ppo.pt")
    ap.add_argument("--save-every", type=int, default=100_000)
    ap.add_argument("--eval-every", type=int, default=50_000, help="0 关闭")
    ap.add_argument("--eval-batches", type=int, default=16)
    ap.add_argument("--log-every", type=int, default=10, help="每多少个更新打一行")
    # ---- 热启动与对手（M3 用；默认值等于 M1/M2 时期的行为，不改变老结果）
    ap.add_argument("--init", default=None,
                    help="热启动权重：BC 的 state_dict 或 PPO 的 net 存档，两者都认")
    # value 支路的可选独立形态（见 env_client.build_net 与 docs/m4-preflight.md §7）。
    # 默认 h/0/reset 完全等于历史行为，不影响任何已有结果。
    ap.add_argument("--value-input", default="h", choices=["h", "raw", "both"],
                    help="value 支路吃哪部分特征：h=enc 输出（历史）/ raw=原始 obs / both=拼接")
    ap.add_argument("--value-hidden", type=int, default=0,
                    help=">0 时 value 支路改成 in→vh→1 的两层 MLP")
    ap.add_argument("--init-value", default="reset", choices=["reset", "keep"],
                    help="reset=丢掉存档里的 value.* 重新初始化（历史行为）/ "
                         "keep=连 value 头一起继承（配合 value_pretrain.py 的产物）")
    ap.add_argument("--win-head", action="store_true",
                    help="额外加一个预测「本局最终获胜」的 win 头（BCE 监督）。"
                         "MCTS 的局面评估应该吃它，而不是吃 MSE 拟合出来的 value")
    ap.add_argument("--win-coef", type=float, default=0.0,
                    help="win 头 BCE 损失系数；0（默认）=完全不参与，等于没有 win 头")
    ap.add_argument("--opponent", default="builtin", choices=["builtin", "heuristic", "search"],
                    help="训练对手。builtin=内置假 AI（弱），search=启发式 1-ply（M3 验收对手）")
    ap.add_argument("--seat", default="first", choices=["first", "second", "alternate"])
    ap.add_argument("--deck", default="mixed", choices=["mirror", "mixed"])
    ap.add_argument("--deck-pool", default="first", choices=["first", "all"],
                    help="卡组池范围。first = 每职业只取第一套（历史口径，实为 7 套）；"
                         "all = 全库全部卡组（自对弈多样性 / 新弹覆盖）")
    ap.add_argument("--eval-opponent", default="search",
                    choices=["builtin", "heuristic", "search"],
                    help="哨兵评估用的固定对手：用强对手量，退步才看得见")
    args = ap.parse_args()

    import torch

    torch.manual_seed(args.seed)
    dev = args.device
    net = build_net(dev, value_input=args.value_input, value_hidden=args.value_hidden,
                    win_head=args.win_head)
    if args.init:
        load_init(net, args.init, dev, keep_value=args.init_value == "keep")
    opt = torch.optim.Adam(net.parameters(), lr=args.lr, eps=1e-5)
    rng = np.random.default_rng(args.seed)

    cli = EnvClient(args.k, args.seed, node=args.node, extra=env_extra(args))
    buf = Rollout(args.rollout, args.k)
    metrics: dict[str, float] = {}

    print(
        f"[启动] K={args.k} rollout={args.rollout} 每更新 {args.k * args.rollout} 步 "
        f"device={dev} obs={OBS_DIM} cand={CAND_SLOTS}x{CAND_DIM} "
        f"对手={args.opponent} 座位={args.seat} 卡组={args.deck}",
        flush=True,
    )

    total_steps = 0
    episodes = 0
    up = 0
    last_save = 0
    last_eval = 0
    t_start = time.perf_counter()
    t_upd = 0.0

    while total_steps < args.steps:
        frame = cli.cur
        # ---- 前向在 GPU（no_grad），采样回 CPU numpy
        #
        # 为什么采样不留在 GPU：K=64 每轮只采 64 个分类分布，GPU 上那串
        # log_softmax→exp→multinomial→gather 是四五个 kernel launch，
        # 每个 ~5us，加起来比 64×64 的逆 CDF 贵得多。GPU 只负责它划算的
        # 大矩阵乘。
        with torch.no_grad():
            st = torch.from_numpy(frame["state"]).to(dev, non_blocking=True)
            cd = torch.from_numpy(frame["cand"]).to(dev, non_blocking=True)
            logits, v = net(st, cd)
            logits_c = logits.cpu().numpy()
            v_c = v.cpu().numpy()
        choice, logp = cpu_act(logits_c, frame["mask"])

        # 对齐纪律：一条记录是 (s_t, a_t, logp_t, v_t, r_{t+1}, done_{t+1})。
        # 观测必须在 step 之前落库（step 会覆盖读缓冲），回报只能在之后写。
        buf.add_obs(buf.ptr, frame["state"], frame["cand"], frame["mask"], choice, logp, v_c)
        nxt = cli.step(choice)
        buf.add_outcome(buf.ptr, nxt["reward"], nxt["done"])
        buf.ptr += 1
        episodes += int(np.count_nonzero(nxt["done"]))
        total_steps += args.k
        cli.cur = nxt

        if not buf.full:
            continue

        # ---- 更新
        t0 = time.perf_counter()
        ppo_update(net, opt, buf, dev, args, metrics)
        t_upd += time.perf_counter() - t0
        buf.reset()
        up += 1

        if up % args.log_every == 0:
            wall = time.perf_counter() - t_start
            tail = (f" w={metrics['w']:.3f}" if args.win_coef > 0 else "")
            print(
                f"[{up:>5}] 步={total_steps:>8} 步/秒={total_steps/wall:>7.0f} "
                f"局/秒={episodes/wall:>5.1f} | pi={metrics.get('pi',0):+.3f} "
                f"v={metrics.get('v',0):.3f} ent={metrics.get('ent',0):.3f} "
                f"kl={metrics.get('kl',0):+.4f} clip={metrics.get('clip',0):.3f}{tail}",
                flush=True,
            )

        if args.save_every and total_steps - last_save >= args.save_every:
            last_save = total_steps
            torch.save({"net": net.state_dict(), "opt": opt.state_dict(), "steps": total_steps,
                        "value_input": args.value_input, "value_hidden": args.value_hidden,
                        "win_head": args.win_head}, args.out)
            print(f"[存档] {args.out} @ {total_steps} 步", flush=True)

        if args.eval_every and total_steps - last_eval >= args.eval_every:
            last_eval = total_steps
            win = evaluate(net, dev, args)
            print(f"[哨兵评估] 步={total_steps} 对 {args.eval_opponent} held-out 局胜率={win:.1%}",
                  flush=True)

    wall = time.perf_counter() - t_start
    torch.save({"net": net.state_dict(), "opt": opt.state_dict(), "steps": total_steps}, args.out)
    print(
        f"\n=== 训练结束 ===\n总步数 {total_steps}  墙钟 {wall:.1f} s  "
        f"平均 {total_steps/wall:.0f} 步/秒  （其中更新 {t_upd:.1f} s，"
        f"{t_upd/wall*100:.0f}%）\n完成局数 {episodes}  存档 {args.out}",
        flush=True,
    )
    cli.close()
    return 0


def evaluate(net, dev, args) -> float:
    """held-out seed 段的贪心胜率。只用于发现「学崩了」。"""
    import torch

    cli = EnvClient(args.k, EVAL_SEED_BASE, node=args.node, extra=env_extra(args, eval_mode=True))
    wins = losses = 0
    with torch.no_grad():
        for _ in range(args.eval_batches):
            frame = cli.cur
            st = torch.from_numpy(frame["state"].copy()).to(dev)
            cd = torch.from_numpy(frame["cand"].copy()).to(dev)
            mk = torch.from_numpy(frame["mask"].copy()).to(dev).bool()
            logits, _ = net(st, cd)
            choice = masked_log_softmax(logits, mk).argmax(-1)
            cli.cur = cli.step(choice.cpu().numpy())
            r = cli.cur["reward"]
            d = cli.cur["done"]
            wins += int(np.sum(r[d > 0] > 0))
            losses += int(np.sum(r[d > 0] < 0))
    cli.close()
    n = wins + losses
    return wins / n if n else float("nan")


if __name__ == "__main__":
    raise SystemExit(main())
