# 实测：SWB-RL 在真实对局里到底触发了多少 placeholder（未覆盖能力）。
# 权威静态清单见 scripts/ability_status.py；本脚本回答「实战影响面有多大」。
import argparse
import random
import sys
from collections import Counter
from pathlib import Path

CARD_BOT = Path(__file__).resolve().parents[2]
SWBRL_SRC = CARD_BOT / "data/cards/raw/swb-rl/src"
sys.path.insert(0, str(SWBRL_SRC))

from swb.db.repository import CardRepository  # noqa: E402
from swb.engine import ShadowverseEnv  # noqa: E402
from swb.engine.card_rules import RuleBook  # noqa: E402
from swb.engine.environment import MATCH_SETUP_OFFICIAL  # noqa: E402
from swb.rl.baseline_policy import (  # noqa: E402
    MULLIGAN_POLICY_RANDOM,
    select_baseline_action,
)
from swb.rl.catalog import TrainableCardCatalog  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--games", type=int, default=50)
    ap.add_argument("--seed", type=int, default=11)
    ap.add_argument("--database", default=str(SWBRL_SRC / "data/cards.sqlite3"))
    args = ap.parse_args()

    repository = CardRepository(args.database)
    catalog = TrainableCardCatalog.from_repository(repository)
    rulebook = RuleBook.from_directory(ShadowverseEnv.DEFAULT_RULE_DIRECTORY)
    rng = random.Random(args.seed)

    by_keyword: Counter[str] = Counter()
    by_card: Counter[str] = Counter()
    by_pair: Counter[str] = Counter()
    per_game: list[int] = []
    total = 0
    total_steps = 0

    for game in range(args.games):
        class_a = rng.randint(1, 7)
        class_b = rng.randint(1, 7)
        env = ShadowverseEnv(
            catalog.sample_deck(class_a, rng),
            catalog.sample_deck(class_b, rng),
            class_a=class_a,
            class_b=class_b,
            seed=args.seed + game,
            rulebook=rulebook,
            card_resolver=catalog.resolve,
            match_setup=MATCH_SETUP_OFFICIAL,
            training_event_history_limit=8192,
        )
        _obs, info = env.reset()
        while not (env.terminated or env.truncated):
            action = select_baseline_action(
                env,
                list(info["action_mask"]),
                rng,
                mulligan_policy=MULLIGAN_POLICY_RANDOM,
                curve_keep_cost=3,
            )
            info = env.step(action).info
            total_steps += 1

        n = 0
        for ev in env.placeholder_ability_events:
            n += 1
            total += 1
            by_keyword[ev.ability.value] += 1
            by_card[f"{ev.card_name} ({ev.card_id})"] += 1
            by_pair[f"{ev.ability.value} @ {ev.card_name}"] += 1
        per_game.append(n)

    games_with_any = sum(1 for n in per_game if n)
    print(f"对局数 {args.games}   总步数 {total_steps}")
    print(
        f"触发过占位符的对局 {games_with_any}/{args.games} "
        f"({games_with_any / args.games * 100:.1f}%)   事件总数 {total}"
    )
    print(f"平均每局 {total / args.games:.1f} 次，单局最多 {max(per_game)} 次")
    print()
    print("按关键词：")
    for kw, n in by_keyword.most_common():
        print(f"  {kw:<10} {n:>6}")
    print()
    print("涉及卡牌数：", len(by_card))
    print("出现最多的卡：")
    for card, n in by_card.most_common(20):
        print(f"  {n:>5}  {card}")
    print()
    print("出现最多的 (关键词, 卡)：")
    for pair, n in by_pair.most_common(20):
        print(f"  {n:>5}  {pair}")


if __name__ == "__main__":
    main()
