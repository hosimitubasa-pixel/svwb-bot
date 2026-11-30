"""核对开局换牌(mulligan)规则：可选 0~4 张，补牌随机。

结论要回答三件事：
1. 可选张数是否覆盖 0~4，是否硬上限 4（起手 5 张时也不能换 5 张）；
2. mask=0（全部保留）是否真的不动手牌；
3. 换来的牌是否随机（不同 seed 同 mask 结果应不同）。
"""
import sys
from collections import Counter
from pathlib import Path

SRC = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")
sys.path.insert(0, str(SRC))
sys.path.insert(0, str(SRC / "tests"))

import test_real_card_rules_batch as T  # noqa: E402
from swb.engine.card_rules import RuleBook  # noqa: E402
from swb.engine.commands import Choose  # noqa: E402
from swb.engine.resolution import GameConfig, GameEngine  # noqa: E402


def make_engine(seed, starting_hand=4):
    return GameEngine(
        deck_a=[T._card(i) for i in range(1000, 1040)],
        deck_b=[T._card(i) for i in range(2000, 2040)],
        class_a=1,
        class_b=1,
        seed=seed,
        rulebook=RuleBook(()),
        config=GameConfig(
            starting_hand=starting_hand,
            enable_mulligan=True,
            starting_player=0,
        ),
    )


def hand_ids(engine, player=0):
    return [card.definition.card_id for card in engine.players[player].hand]


def deck_ids(engine, player=0):
    return [card.card_id for card in engine.players[player].deck]


def list_options(engine):
    request = engine.state.pending_choice
    if request is None:
        return None, Counter()
    masks = []
    for option in request.options:
        masks.append(int(option.option_id.split(":", 1)[1]))
    return request, Counter(bin(mask).count("1") for mask in masks)


def case_option_space(starting_hand):
    print("=" * 72)
    print(f"情形：starting_hand={starting_hand}，enable_mulligan=True")
    engine = make_engine(7, starting_hand=starting_hand)
    engine.reset(seed=7)
    request, dist = list_options(engine)
    if request is None:
        print("  reset 后没有 pending_choice —— mulligan 未触发")
        return
    print(f"  待换牌玩家: {request.player_index}, 提示: {request.prompt}")
    print(f"  选项总数: {len(request.options)}")
    print(f"  换牌张数分布: {dict(sorted(dist.items()))}")
    print(f"  样例选项: {[o.label for o in request.options[:4]]}")
    print(f"  -> 是否覆盖 0 张: {0 in dist}")
    print(f"  -> 是否覆盖 4 张: {4 in dist}")
    over = [count for count in dist if count > 4]
    print(f"  -> 是否存在超过 4 张的选项: {bool(over)} {sorted(over)}")


def case_keep_all():
    print("=" * 72)
    print("情形：mask=0（全部保留）")
    engine = make_engine(11)
    engine.reset(seed=11)
    before_hand = hand_ids(engine)
    before_deck = deck_ids(engine)
    engine.apply(Choose(0, "mulligan:0"))
    after_hand = hand_ids(engine)
    after_deck = deck_ids(engine)
    print(f"  手牌前: {before_hand}")
    print(f"  手牌后: {after_hand}")
    print(f"  -> 手牌完全不变: {before_hand == after_hand}")
    print(f"  -> 牌库顺序不变: {before_deck == after_deck}")
    print(f"  -> 牌库张数: {len(before_deck)} -> {len(after_deck)}")


def case_replacement_is_random():
    print("=" * 72)
    print("情形：固定 mask=0b0101（换第 1、3 张）在不同 seed 下的结果")
    seen = []
    for seed in (1, 2, 3, 4, 5):
        engine = make_engine(seed)
        engine.reset(seed=seed)
        before_hand = hand_ids(engine)
        before_deck_len = len(deck_ids(engine))
        engine.apply(Choose(0, "mulligan:5"))
        after_hand = hand_ids(engine)
        after_deck = deck_ids(engine)
        replaced_slots = [
            (before_hand[i], after_hand[i]) for i in (0, 2)
        ]
        kept_slots_ok = before_hand[1] == after_hand[1] and before_hand[3] == after_hand[3]
        print(
            f"  seed={seed}: 起手={before_hand} -> {after_hand} "
            f"替换={replaced_slots} 未选位保持不变={kept_slots_ok}"
        )
        print(
            f"      牌库 {before_deck_len} -> {len(after_deck)} 张；"
            f"换掉的牌已回牌库={all(cid in after_deck for cid in (before_hand[0], before_hand[2]))}"
        )
        seen.append(tuple(after_hand))
    print(f"  -> 不同 seed 得到不同结果: {len(set(seen)) > 1}（{len(set(seen))}/5 种）")


def case_full_replace():
    print("=" * 72)
    print("情形：mask=0b1111（换全部 4 张）")
    engine = make_engine(13)
    engine.reset(seed=13)
    before_hand = hand_ids(engine)
    engine.apply(Choose(0, "mulligan:15"))
    after_hand = hand_ids(engine)
    print(f"  {before_hand} -> {after_hand}")
    print(f"  -> 一张都没留下: {set(before_hand).isdisjoint(after_hand)}")
    print(f"  -> 手牌张数: {len(before_hand)} -> {len(after_hand)}")


def main():
    print(f"python: {sys.version.split()[0]}")
    case_option_space(starting_hand=4)
    case_option_space(starting_hand=5)
    case_keep_all()
    case_replacement_is_random()
    case_full_replace()


if __name__ == "__main__":
    main()
