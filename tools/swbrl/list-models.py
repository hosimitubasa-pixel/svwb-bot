"""打印 SWB-RL 模拟器 UI 实际会列出的模型清单。

直接复用 service.MatchSimulator._discover_models，避免自己猜排除规则
（tuning/ 与 *_history/ 目录、preflight 与 *_init 文件会被过滤）。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

SRC = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")
os.chdir(SRC)
sys.path.insert(0, str(SRC))

from swb.simulator.service import MatchSimulator  # noqa: E402

DEFAULT = Path("data/checkpoints/ppo_evolving_league/generation_001/seed_20260906/final.pt")
CHECKPOINT_DIR = Path("data/checkpoints")

options = MatchSimulator._discover_models(DEFAULT, CHECKPOINT_DIR)
print(f"共 {len(options)} 个可玩模型（第一个是 --checkpoint 指定的默认模型）")
print()
current_group = None
for index, option in enumerate(options, 1):
    if option.group != current_group:
        current_group = option.group
        print(f"[{current_group}]")
    marker = " <-- 默认" if index == 1 else ""
    size = option.path.stat().st_size / 1024 / 1024
    print(f"  {index:2d}. {option.display_name:<58} {size:6.1f} MB{marker}")
