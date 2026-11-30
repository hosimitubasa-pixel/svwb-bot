"""诊断：模拟器加载 PPO checkpoint 时 experiment_versions 为何失配。

不启动服务、不加载模型，只做两件事：
  L1 读出 checkpoint 对应 lineage manifest 里记录的 contract.experiment_versions
  L2 用当前仓库数据重算 WorkerAssetsSnapshot / catalog 的版本字段，逐字段 diff

这样能区分「代码改坏了」和「本地数据/报告产物变了」。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "data" / "cards" / "raw" / "swb-rl" / "src"
sys.path.insert(0, str(SRC))

from swb.db.repository import CardRepository  # noqa: E402
from swb.rl.runtime import WorkerAssetsSnapshot  # noqa: E402

DB = SRC / "data" / "cards.sqlite3"
MANIFEST = (
    SRC
    / "data"
    / "reports"
    / "league_training"
    / "generations"
    / "generation_001"
    / "lineage_manifests"
    / "seed_20260906.json"
)

print(f"manifest = {MANIFEST}")
raw = json.loads(MANIFEST.read_text(encoding="utf-8"))
print(f"顶层键: {sorted(raw)}")
contract = raw.get("contract") or {}
expected = contract.get("experiment_versions") or {}
print(f"contract 键: {sorted(contract)}")

snapshot = WorkerAssetsSnapshot.build(CardRepository(DB))
assets = snapshot.load()
catalog = assets.catalog

actual = {
    "observation_version": None,  # 以下五项由代码常量派生，这里不重算
    "action_layout_version": None,
    "catalog_sha256": catalog.catalog_sha256,
    "card_vocabulary_sha256": catalog.card_vocabulary_sha256,
    "rulebook_sha256": snapshot.rulebook_sha256,
    "coverage_report_sha256": catalog.coverage_report_sha256,
    "training_pool_sha256": catalog.training_pool_sha256,
    "match_setup": getattr(assets.env_config, "match_setup", None)
    if hasattr(assets, "env_config")
    else None,
}

print("\n== 字段对比（expected=manifest 记录 / actual=当前仓库实算）==")
for key in sorted(expected):
    if key in actual and actual[key] is not None:
        same = expected[key] == actual[key]
        mark = "OK  " if same else "DIFF"
        print(f"[{mark}] {key}")
        if not same:
            print(f"        expected={expected[key]}")
            print(f"        actual  ={actual[key]}")
    else:
        print(f"[SKIP] {key} = {expected[key]!r}")

print("\n== 结论 ==")
print("DIFF 的字段即失配原因；若全部 OK，则失配来自代码派生的版本常量。")
