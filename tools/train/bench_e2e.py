"""端到端吞吐基准：Python ⇄ node env 服务的二进制往返，可选带策略网前向。

这个脚本存在的意义是把「目标 2000/5000 步每秒」拆成三段分别看：
    env    —— Node 侧读态/枚举/执行（受 CPU 限制，随 K 线性涨）
    往返   —— 管道 + 序列化
    前向   —— GPU 上一批 K 条 obs 的 forward
只报总步/秒的话，任何一个环节塌了都看不出来该改哪儿。

用法（必须用 CUDA venv 的 python）：
    D:\dswork\.venv-cuda\Scripts\python.exe tools/train/bench_e2e.py --k 64 --steps 6400
    ... --policy net --device cuda    # 带上真实前向与采样
"""

from __future__ import annotations

import argparse
import sys
import time

import numpy as np

from env_client import CAND_SLOTS, EnvClient, build_net, sample_masked

def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--k", type=int, default=64)
    ap.add_argument("--steps", type=int, default=6400)
    ap.add_argument("--warm", type=int, default=640)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--policy", choices=["random", "net"], default="random")
    ap.add_argument("--device", default="cuda")
    ap.add_argument("--node", default="node")
    args = ap.parse_args()

    rng = np.random.default_rng(args.seed)
    net = None
    torch = None
    if args.policy == "net":
        import torch as _torch

        torch = _torch
        net = build_net(args.device)

    t0 = time.perf_counter()
    cli = EnvClient(args.k, args.seed, node=args.node)
    boot = time.perf_counter() - t0

    seg = {"env_ipc": 0.0, "fwd": 0.0}
    steps = 0
    episodes = 0

    def one_batch(measure: bool) -> None:
        nonlocal steps, episodes
        # 先在本地拿到当前 obs 的成本已在上一轮结束前计过；这里直接要下一批
        t = time.perf_counter()
        if args.policy == "net":
            with torch.no_grad():
                st = torch.from_numpy(cli.cur["state"]).to(args.device, non_blocking=True)
                cd = torch.from_numpy(cli.cur["cand"]).to(args.device, non_blocking=True)
                logits, _ = net(st, cd)
                logits = logits.float().cpu().numpy()
            choice = sample_masked(logits, cli.cur["mask"], rng)
            if measure:
                seg["fwd"] += time.perf_counter() - t
            t = time.perf_counter()
        else:
            choice = sample_masked(rng.standard_normal((args.k, CAND_SLOTS)), cli.cur["mask"], rng)
        prev_done = cli.cur["done"]
        episodes += int(prev_done.sum())
        cli.cur = cli.step(choice)
        steps += args.k
        if measure:
            seg["env_ipc"] += time.perf_counter() - t

    # 预热（含 CUDA kernel 首次编译）
    for _ in range(max(1, args.warm // args.k)):
        one_batch(measure=False)

    t0 = time.perf_counter()
    batches = max(1, args.steps // args.k)
    for _ in range(batches):
        one_batch(measure=True)
    wall = time.perf_counter() - t0

    cli.close()

    sps = steps / wall
    sps_env = steps / seg["env_ipc"] if seg["env_ipc"] else float("nan")
    print("\n=== 端到端吞吐 ===")
    print(f"{'K':<22} {args.k}")
    print(f"{'策略':<22} {args.policy} ({args.device})")
    print(f"{'启动耗时':<22} {boot*1000:.0f} ms")
    print(f"{'计时步数':<22} {steps}")
    print(f"{'墙钟':<22} {wall:.3f} s")
    print(f"{'步/秒':<22} {sps:.0f}")
    print(f"{'us/步':<22} {wall*1e6/steps:.2f}")
    print("\n--- 分段 ---")
    if args.policy == "net":
        print(f"{'前向+采样':<22} {seg['fwd']:.3f} s ({seg['fwd']/wall*100:.1f}%)  {seg['fwd']*1e6/steps:.2f} us/步")
    print(f"{'往返+环境':<22} {seg['env_ipc']:.3f} s ({seg['env_ipc']/wall*100:.1f}%)  {seg['env_ipc']*1e6/steps:.2f} us/步")
    print(f"{'(不含前向的步/秒)':<22} {sps_env:.0f}")
    print(f"\n完成局数 {episodes}（{episodes/wall:.1f} 局/s）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
