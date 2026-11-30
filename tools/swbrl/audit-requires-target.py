# -*- coding: utf-8 -*-
"""Survey rule JSON for play rules whose target requirement is unenforced.

`GameEngine._operation_consumes_target` treats a selected-target operation as
optional when it is paired with another independently-resolving operation, so
`all_require_target` is False and play stays legal even with zero candidates.
`requires_target: true` is the explicit schema switch for cards whose text
prohibits that path.

This script lists every such rule so the missing declarations are visible.

Run from the swb-rl `src` directory:
    python ../../../../tools/swbrl/audit-requires-target.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "data/cards/raw/swb-rl/src"
sys.path.insert(0, str(SRC))

from swb.engine.effects import TargetKind                    # noqa: E402
from swb.engine.targeting import is_choice_target            # noqa: E402

RULES_DIR = SRC / "data/rules"

# `_operation_consumes_target` returns False for these kinds regardless of target.
WRAPPER_KINDS = {"conditional", "choose_one", "optional", "target_exists"}


def _target_kind(raw):
    value = raw.get("target")
    if value is None:
        return None
    try:
        return TargetKind(value)
    except ValueError:
        return None


def _consumes(raw) -> bool:
    if raw.get("kind") in WRAPPER_KINDS:
        return False
    kind = _target_kind(raw)
    return kind is not None and is_choice_target(kind)


def main() -> int:
    files = sorted(RULES_DIR.glob("*.json"))
    total_play = 0
    risky = []
    already = 0

    for path in files:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            print(f"跳过 {path.name}: {exc}")
            continue
        for rule in data.get("rules") or []:
            if rule.get("trigger") != "play":
                continue
            total_play += 1
            ops = rule.get("operations") or []
            if not ops:
                continue
            consumers = [op for op in ops if _consumes(op)]
            if not consumers:
                continue
            flagged = [op for op in consumers if op.get("requires_target")]
            if flagged:
                already += 1
                continue
            # Every op consuming a target means the engine already blocks play.
            if len(consumers) == len(ops):
                continue
            risky.append(
                {
                    "file": path.name,
                    "card_id": rule.get("card_id"),
                    "ops": len(ops),
                    "consumer_targets": [op.get("target") for op in consumers],
                    "other_kinds": [
                        op.get("kind") for op in ops if not _consumes(op)
                    ],
                }
            )

    print(f"规则文件 {len(files)} 个, play 规则 {total_play} 条")
    print(f"已声明 requires_target 的 play 规则: {already} 条")
    print(f"需选目标但未声明 requires_target、且同规则内有独立效果: {len(risky)} 条")
    print("-" * 78)
    for item in risky:
        print(
            f"{item['file']:<44} card {item['card_id']:<10} "
            f"ops={item['ops']} 选目标={item['consumer_targets']} "
            f"独立效果={item['other_kinds']}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
