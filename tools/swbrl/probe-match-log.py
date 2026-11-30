"""Probe: does the SWB-RL engine emit usable text logs by default?"""

from __future__ import annotations

import random

from swb.db.repository import CardRepository
from swb.engine import ShadowverseEnv
from swb.engine.card_rules import RuleBook
from swb.engine.environment import MATCH_SETUP_OFFICIAL
from swb.rl.baseline_policy import select_baseline_action
from swb.rl.catalog import TrainableCardCatalog


def main() -> None:
    repository = CardRepository("data/cards.sqlite3")
    catalog = TrainableCardCatalog.from_repository(repository)
    rulebook = RuleBook.from_directory(ShadowverseEnv.DEFAULT_RULE_DIRECTORY)
    rng = random.Random(11)
    class_a, class_b = 3, 5
    deck_a = catalog.sample_deck(class_a, rng)
    deck_b = catalog.sample_deck(class_b, rng)
    env = ShadowverseEnv(
        deck_a,
        deck_b,
        class_a=class_a,
        class_b=class_b,
        seed=11,
        rulebook=rulebook,
        card_resolver=catalog.resolve,
        match_setup=MATCH_SETUP_OFFICIAL,
    )
    _, info = env.reset()
    steps = 0
    while not (env.terminated or env.truncated):
        action = select_baseline_action(env, info["action_mask"], rng)
        result = env.step(action)
        info = result.info
        steps += 1
    print(f"steps={steps} turns={env.turn} winner={env.winner} truncated={env.truncated}")
    print(f"logs lines={len(env.logs)}")
    print("--- first 25 ---")
    for line in env.logs[:25]:
        print(line)
    print("--- last 15 ---")
    for line in env.logs[-15:]:
        print(line)
    print("--- events ---")
    print(f"event_history={len(env.core.event_history)}")
    print("--- state snapshot keys ---")
    observation = env.core.observation()
    print(type(observation).__name__, sorted(observation.keys())[:40])


if __name__ == "__main__":
    main()
