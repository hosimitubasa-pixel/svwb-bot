"""离线验证 MatchSimulator 能否构造并加载 checkpoint（不启动 HTTP 服务）。

只做构造 + 属性检查：能在这一步过，说明数据库、卡表、模型、卡组、贴图
四条链路都通，再启动 serve 就不会在启动阶段炸。
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path

SRC = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")
os.chdir(SRC)
sys.path.insert(0, str(SRC))

from swb.simulator.service import MatchSimulator  # noqa: E402

CHECKPOINT = (
    SRC / "data" / "checkpoints" / "ppo_evolving_league"
    / "generation_001" / "seed_20260906" / "final.pt"
)

started = time.time()
sim = MatchSimulator(
    database=SRC / "data" / "cards.sqlite3",
    checkpoint=CHECKPOINT,
    card_catalog=SRC / "shadowverse_cards.json",
    image_directory=SRC / "data" / "card_images",
    history_directory=SRC / "data" / "match_history",
    checkpoint_directory=SRC / "data" / "checkpoints",
    device="cpu",
)
elapsed = time.time() - started

print(f"构造耗时: {elapsed:.1f}s")
print(f"可玩模型: {len(sim.available_models)}")
print(f"当前模型: {sim.current_model.display_name}")
print(f"兼容性告警: {list(sim.compatibility_warnings) or '无'}")
print(f"专用卡组: {getattr(sim.specialist_deck_recipe, 'name', None)}")
print(f"可选卡组: {len(sim.available_deck_recipes)}")
print(f"贴图张数: {len(sim.texture_paths)}")
print(f"卡牌总数: {len(sim.snapshot.cards) if hasattr(sim.snapshot, 'cards') else 'n/a'}")
