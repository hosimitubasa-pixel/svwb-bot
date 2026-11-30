# -*- coding: utf-8 -*-
"""Probe: what does the engine do with a card whose effect carries a
target requirement, when no legal target exists?

Card 10632310 「正常的侵蚀」 declares two operations:
  op[0] destroy own_unit with board_filter.card_id=10631110 (天晶魔手)
  op[1] draw_filtered 2 巫师·随从

`bind_successful_targets` is NOT set, so op[1] is a plain sibling of op[0].
Question: when the board has no 天晶魔手, is the card still playable, and does
op[1] still draw?

Run from the swb-rl `src` directory:
    python ../../../../tools/swbrl/probe-erosion-condition.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "data/cards/raw/swb-rl/src"))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "data/cards/raw/swb-rl/src/tests"))

from swb.engine.card_rules import RuleBook                      # noqa: E402
from swb.engine.commands import Choose, PlayCard                # noqa: E402

import test_real_card_rules_batch as T                          # noqa: E402

CARD = 10632310        # 正常的侵蚀
CRYSTAL_HAND = 10631110  # 天晶魔手


def _setup(*, with_crystal_hand: bool):
    rulebook = RuleBook.from_directory(
        str(Path(__file__).resolve().parents[2] / "data/cards/raw/swb-rl/src/data/rules")
    )
    engine = T._make_engine(rulebook=rulebook)
    engine.reset(seed=42)
    if with_crystal_hand:
        engine.players[0].board = [
            T.Unit.summon(
                T._card(CRYSTAL_HAND, name="天晶魔手", class_id=3, class_name="巫师")
            )
        ]
    engine.players[0].deck = [
        T._card(751, class_id=3, class_name="巫师", card_type="随从"),
        T._card(752, class_id=3, class_name="巫师", card_type="随从"),
        T._card(753, class_id=1, class_name="精灵", card_type="随从"),
        T._card(754, class_id=1, class_name="精灵", card_type="随从"),
    ]
    T._insert_card(
        engine,
        T._card(CARD, card_type="法术", cost=1, attack=None, life=None),
    )
    engine.players[0].mana = 10
    return engine


def _run(label: str, *, with_crystal_hand: bool) -> None:
    print("=" * 72)
    print(f"{label}  (场上天晶魔手: {'有' if with_crystal_hand else '无'})")
    engine = _setup(with_crystal_hand=with_crystal_hand)
    hand_before = len(engine.players[0].hand)
    print(f"  手牌 {hand_before} 张, 牌库 {len(engine.players[0].deck)} 张, mana={engine.players[0].mana}")

    try:
        engine.apply(PlayCard(0, 0))
    except Exception as exc:                                    # noqa: BLE001
        print(f"  打出结果: 被拒绝 -> {type(exc).__name__}: {exc}")
        return

    print("  打出结果: 接受")
    choices = [c for c in engine.legal_commands() if isinstance(c, Choose)]
    print(f"  待选目标数: {len(choices)}")
    for c in choices:
        print(f"    option_id={c.option_id}")
    if choices:
        engine.apply(choices[0])

    hand_after = len(engine.players[0].hand)
    drew = hand_after - hand_before + 1  # 打出消耗 1 张，抽牌补回
    print(f"  手牌 {hand_before} -> {hand_after} 张")
    print(f"  净抽牌数: {drew}")
    print(f"  场上天晶魔手残留: "
          f"{any(u.definition.card_id == CRYSTAL_HAND for u in engine.players[0].board)}")
    print(f"  抽到的手牌 card_id: {[h.definition.card_id for h in engine.players[0].hand]}")


def main() -> int:
    _run("对照组", with_crystal_hand=True)
    _run("实验组", with_crystal_hand=False)
    print("=" * 72)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
