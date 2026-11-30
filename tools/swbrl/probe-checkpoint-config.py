"""读取 checkpoint 内嵌的 PPOConfig，打印外部对手 manifest 路径。

模拟器启动时 PPOTrainer 会按这个路径去读文件；release 快照里路径结构
变过（generation_000_lineage_manifests → generations/generation_001/
lineage_manifests），所以要确认每个模型到底期望哪个文件名。
"""

from __future__ import annotations

import sys
from pathlib import Path

import torch

SRC = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")
CHECKPOINTS = SRC / "data" / "checkpoints"

targets = sorted((CHECKPOINTS / "ppo_evolving_league").rglob("*.pt"))
targets += sorted((CHECKPOINTS / "ppo_7x7_scaling_20260801").glob("*/final*.pt"))

for path in targets:
    payload = torch.load(path, map_location="cpu", weights_only=False)
    config = payload.get("trainer", {}).get("config", {})
    manifest = config.get("opponent_external_manifest")
    print(str(path.relative_to(CHECKPOINTS)).replace("\\", "/"))
    print(f"  manifest : {manifest}")
    print(f"  exists   : {Path(manifest).exists() if manifest else 'n/a'}")
    print(f"  weight   : {config.get('opponent_external_weight')}")
