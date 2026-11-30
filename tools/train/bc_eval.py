#!/usr/bin/env python
"""BC 学生网评估（M2 验收口径）。

两件事，都用同一份权重：

1. **一致率**（`--data`）：在一批「换 seed 生成」的 .bcx 上，比较学生 argmax
   与教师 argmax 是否同一个候选。这是 M2 的验收主口径 —— 计划文档 L48 写明
   「M2 只求不退化、M3 才要求超过教师」，所以 M2 衡量的相似度，不是胜率。
   用另一批 seed 的数据而不是训练时的 val 切分，是为了排除「两条轨迹恰好
   长得像」：教师同款但轨迹不同的数据，学生仍然要跟得上。
   按先手/后手分组报，直接对应「后手不塌」。

2. **胜率**（`--games`）：真开局打。对手是 JS 教师（与打标签同一个策略），
   座位与卡组都对称（`--seat` 分两批跑、`--deck mirror`），两批各取一半再
   平均，抵消这个规则集里后手方多一张牌 + 透支 PP 的结构性优势。
   胜率在 M2 里是辅助信息（说明学生至少没把对局打崩），M3 才是主口径。

用法：
  python tools/train/bc_eval.py --ckpt E:/bc/bc_student.pt --data E:/bc/heldout.bcx
  python tools/train/bc_eval.py --ckpt E:/bc/bc_student.pt --games 600 --k 32
"""
import argparse
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))


def load_student(ckpt_path, dev):
    import torch
    from env_client import build_net

    ck = torch.load(ckpt_path, map_location=dev, weights_only=False)
    # BC 存档存 state_dict，PPO 存档存 net：两者结构同为 build_net，直接吃下，
    # 这样同一个评估脚本能横向比较「模仿出来的」和「训练出来的」两批权重。
    sd = ck.get("state_dict") or ck.get("net") or ck
    vi, vh = ck.get("value_input"), ck.get("value_hidden")
    if vi is None or vh is None:
        # 早期存档没写这两个字段，从张量形状反推，避免评估因 value 支路形态而失败。
        from env_client import OBS_DIM
        w0 = sd.get("value.0.weight")
        if w0 is None:
            vi, vh = "h", 0
        else:
            vh = int(w0.shape[0])
            ind = int(w0.shape[1])
            vi = "h" if ind == ck.get("model", 256) else ("raw" if ind == OBS_DIM else "both")
    win_head = bool(ck.get("win_head")) or any(k.startswith("win.") for k in sd)
    net = build_net(dev, hidden=ck.get("hidden", 512), model=ck.get("model", 256),
                    cand_hidden=ck.get("cand_hidden", 128),
                    value_input=vi, value_hidden=vh, win_head=win_head)
    # strict=True 会在「存档多一个 win 头」或「存档少一个 win 头」时直接失败；
    # 这里只放过评估头（value./win.）的缺失，策略张量仍然必须是完整的。
    missing, unexpected = net.load_state_dict(sd, strict=False)
    bad = [k for k in list(missing) + list(unexpected)
           if not (k.startswith("value.") or k.startswith("win."))]
    if bad:
        raise SystemExit(f"存档与网络结构不符：{bad}")
    net.eval()
    return net, ck


def agreement(ckpt, data_path, dev, batch=4096):
    """学生 argmax 与教师 label 的一致率，按座位分组。"""
    import torch
    from bc_train import read_bcx

    t0 = time.time()
    net, ck = load_student(ckpt, dev)
    hdr, data = read_bcx(Path(data_path))
    n_arr, lab = data["n"], data["label"]
    # 每步属于哪一局 → 先手/后手、我方卡组下标。用 n_steps 展开。
    seat_of_step = np.empty(len(n_arr), dtype=np.int8)
    deck_of_step = np.empty(len(n_arr), dtype=np.int32)
    p = 0
    for _seed, seat_first, _w, _t, n_steps, deck_idx in data["games"]:
        seat_of_step[p:p + n_steps] = seat_first
        deck_of_step[p:p + n_steps] = deck_idx
        p += n_steps
    if p != len(n_arr):
        raise SystemExit(f"局头步数合计 {p} 与实读 {len(n_arr)} 不一致 —— 数据集损坏")

    cor = np.zeros(len(n_arr), dtype=bool)
    tie_ok = np.zeros(len(n_arr), dtype=bool)
    sc_map = data.get("score")
    states = data["state"]
    with torch.no_grad():
        for n in sorted(data["cand"].keys()):
            rows = np.where(n_arr == n)[0]
            if len(rows) == 0:
                continue
            block = np.stack(data["cand"][n]).reshape(len(rows), n, -1).astype(np.float32)
            sblock = (np.stack(sc_map[n]).reshape(len(rows), n).astype(np.float32)
                      if sc_map is not None else None)
            for i in range(0, len(rows), batch):
                sl = slice(i, i + batch)
                st = torch.from_numpy(np.ascontiguousarray(states[rows[sl]])).to(dev).float()
                cd = torch.from_numpy(np.ascontiguousarray(block[sl])).to(dev)
                pred = net(st, cd)[0].argmax(-1).cpu().numpy()
                cor[rows[sl]] = pred == lab[rows[sl]]
                if sblock is not None:
                    sb = sblock[sl]
                    got = np.take_along_axis(sb, pred[:, None], 1)[:, 0]
                    top = sb.max(1)
                    # f16 存过一遍，同分判定要留量化余量
                    tol = np.maximum(0.02, np.abs(top) * 2e-3)
                    tie_ok[rows[sl]] = got >= top - tol
    res = dict(steps=int(len(n_arr)), games=int(hdr["games"]), seconds=round(time.time() - t0, 1))
    first = seat_of_step == 1
    second = ~first
    res["all"] = float(cor.mean())
    res["first"] = float(cor[first].mean()) if first.any() else float("nan")
    res["second"] = float(cor[second].mean()) if second.any() else float("nan")
    # 单候选步是白送的，去掉后才是真本事
    multi = n_arr >= 2
    res["multi"] = float(cor[multi].mean()) if multi.any() else float("nan")
    res["multi_first"] = float(cor[multi & first].mean()) if (multi & first).any() else float("nan")
    res["multi_second"] = float(cor[multi & second].mean()) if (multi & second).any() else float("nan")
    res["mean_cand"] = float(n_arr.mean())
    res["ckpt_val_acc"] = ck.get("val_acc")
    # 逐卡组（职业）一致率：最弱职业才是「跨职业不塌」的真实证据
    per = {}
    for d in np.unique(deck_of_step):
        m = deck_of_step == d
        if m.sum() >= 100:
            per[int(d)] = (int(m.sum()), float(cor[m].mean()))
    if per:
        res["per_deck"] = per
        res["deck_min"] = min(v[1] for v in per.values())
        res["deck_max"] = max(v[1] for v in per.values())
    if sc_map is not None:
        res["tie_all"] = float(tie_ok.mean())
        res["tie_multi"] = float(tie_ok[multi].mean()) if multi.any() else float("nan")
        res["tie_first"] = float(tie_ok[first].mean()) if first.any() else float("nan")
        res["tie_second"] = float(tie_ok[second].mean()) if second.any() else float("nan")
    else:
        res["tie_all"] = None
    return res


def winrate(ckpt, dev, games, k, opp, deck, max_turns, seed, policy="argmax"):
    """打两批（先手/后手），返回每批与平均胜率。"""
    import torch
    from env_client import EnvClient

    net, _ck = load_student(ckpt, dev)
    out = {}
    for seat in ("first", "second"):
        env = EnvClient(k, seed, extra=["--opponent", opp, "--seat", seat,
                                        "--deck", deck, "--max-turns", str(max_turns)])
        w = l = d = 0
        bad = 0
        steps = 0
        try:
            frame = env.reset(seed)
            while w + l + d < games:
                st = torch.from_numpy(frame["state"]).to(dev).float()
                cd = torch.from_numpy(frame["cand"]).to(dev)
                with torch.no_grad():
                    logits, _v = net(st, cd)
                lg = logits.float().cpu().numpy()
                m = frame["mask"].astype(bool)
                lg = np.where(m, lg, -np.inf)
                if policy == "argmax":
                    choice = lg.argmax(axis=1)
                else:
                    lg = lg - lg.max(axis=1, keepdims=True)
                    p = np.exp(lg)
                    p = p / p.sum(axis=1, keepdims=True)
                    choice = np.array([np.random.choice(p.shape[1], p=row) for row in p])
                choice = np.where(np.isfinite(lg.max(axis=1)), choice, 0).astype(np.int32)
                frame = env.step(choice)
                steps += int(k)
                r = frame["reward"]
                dn = frame["done"].astype(bool)
                w += int(((r > 0) & dn).sum())
                l += int(((r < 0) & dn).sum())
                d += int(((r == 0) & dn).sum())
                bad += int((np.abs(r) > 1).sum())  # 血量兜底的终局，数量少但要看见
        finally:
            env.close()
        tot = w + l + d
        out[seat] = dict(w=w, l=l, d=d, rate=w / max(1, tot), n=tot, soft=bad)
    out["avg"] = (out["first"]["rate"] + out["second"]["rate"]) / 2
    return out


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default="E:/bc/bc_student.pt")
    ap.add_argument("--data", default=None, help="换 seed 生成的 .bcx，算一致率")
    ap.add_argument("--games", type=int, default=0, help="每座位打多少局（0=不打）")
    ap.add_argument("--k", type=int, default=32)
    ap.add_argument("--opponent", default="heuristic", choices=["heuristic", "search", "builtin"])
    ap.add_argument("--deck", default="mirror", choices=["mirror", "mixed"])
    ap.add_argument("--max-turns", type=int, default=40)
    ap.add_argument("--policy", default="argmax", choices=["argmax", "sample"])
    ap.add_argument("--seed", type=int, default=2027)
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--batch", type=int, default=4096)
    args = ap.parse_args(argv)

    if args.data:
        r = agreement(args.ckpt, args.data, args.device, args.batch)
        print(f"一致率（学生 argmax vs 教师）  {r['games']} 局 / {r['steps']} 步  "
              f"均候选 {r['mean_cand']:.2f}  {r['seconds']}s")
        print(f"  全部           {r['all']:.4f}")
        print(f"  先手 / 后手    {r['first']:.4f} / {r['second']:.4f}")
        print(f"  多候选(≥2)     {r['multi']:.4f}   先手 {r['multi_first']:.4f} / 后手 {r['multi_second']:.4f}")
        if r.get("per_deck"):
            parts = " ".join(f"c{k}:{v[1]:.3f}" for k, v in sorted(r["per_deck"].items()))
            print(f"  逐卡组         {parts}")
            print(f"  最弱 / 最强    {r['deck_min']:.4f} / {r['deck_max']:.4f}")

        if r["tie_all"] is not None:
            print(f"  tie 感知       {r['tie_all']:.4f}   多候选 {r['tie_multi']:.4f}   "
                  f"先手 {r['tie_first']:.4f} / 后手 {r['tie_second']:.4f}")
        else:
            print("  （这份数据没有存分数段，跳过 tie 感知口径；生成时加 --with-scores）")
        if r["ckpt_val_acc"]:
            print(f"  （训练期 val_acc {r['ckpt_val_acc']:.4f}，口径相同但同批轨迹）")

    if args.games:
        r = winrate(args.ckpt, args.device, args.games, args.k, args.opponent, args.deck,
                    args.max_turns, args.seed, args.policy)
        print(f"\n胜率（学生 vs 教师 {args.opponent}，卡组 {args.deck}，策略 {args.policy}）")
        for seat in ("first", "second"):
            s = r[seat]
            print(f"  {seat:6s} 胜{s['w']:4d} 负{s['l']:4d} 平{s['d']:3d}  "
                  f"{s['rate'] * 100:5.1f}%  软终局 {s['soft']}")
        print(f"  两座位平均 {r['avg'] * 100:5.1f}%")
    return 0


if __name__ == "__main__":
    sys.exit(main())
