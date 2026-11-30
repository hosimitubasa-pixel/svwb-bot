"""用 SWB-RL 引擎自对弈，导出逐局对战日志。

这是「原始经验素材」的采集器，不参与 cardbot 运行时决策。
产出 JSONL：一行一局，含引擎自带的中文文本日志 + 结构化事件 + 换牌/ExtraPP 记账。

用法（任意 cwd 均可，路径基于本文件定位 SWB-RL 源码）：

    python tools/swbrl/export-selfplay.py --games 20 --seed 7
    python tools/swbrl/export-selfplay.py --games 200 --out data/logs/swb-rl/selfplay.jsonl

依赖：.tools/python 的 python312._pth 已把 SWB-RL 的 src 加进 sys.path。
"""

from __future__ import annotations

import argparse
import json
import random
import sys
import time
from pathlib import Path

# ---------------------------------------------------------------------------
# 路径：SWB-RL 源码副本在 data/cards/raw/swb-rl/src，默认不依赖 cwd。
# ---------------------------------------------------------------------------
CARD_BOT = Path(__file__).resolve().parents[2]
SWBRL_SRC = CARD_BOT / "data" / "cards" / "raw" / "swb-rl" / "src"
if str(SWBRL_SRC) not in sys.path:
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

SCHEMA = "cardbot.swbrl.selfplay/1"

# 与 swb/simulator/timeline.py 的 INTERESTING_EVENTS 保持一致：
# 只留对「读懂一局棋」有用的事件，丢掉结算噪声。
INTERESTING = {
    "card_played",
    "card_drawn",
    "follower_summoned",
    "spell_resolved",
    "amulet_activated",
    "attack_declared",
    "damage_applied",
    "damage_prevented",
    "follower_destroyed",
    "amulet_destroyed",
    "card_banished",
    "card_returned_to_hand",
    "card_returned_to_deck",
    "card_discarded",
    "follower_evolved",
    "follower_super_evolved",
    "leader_healed",
    "follower_healed",
    "follower_stats_increased",
    "follower_stats_decreased",
    "last_words_start",
    "emblem_gained",
    "emblem_triggered",
    "faith_placed",
    "faith_value_changed",
    "faith_ability_triggered",
    "game_ended",
    "extra_pp_activated",
    "extra_pp_used",
    "extra_pp_refunded",
    "extra_pp_refreshed",
}


def event_to_dict(event: object) -> dict[str, object]:
    """把 GameEvent 压成可 JSON 化的一行；字段取自 timeline.py 的用法。"""
    row: dict[str, object] = {"type": getattr(event.type, "value", str(event.type))}
    for name in ("player_index", "source_id", "target_id", "amount"):
        value = getattr(event, name, None)
        if value is not None:
            row[name] = value
    metadata = getattr(event, "metadata", None)
    if isinstance(metadata, dict):
        # 只留轻量标量，避免把整个定义对象写进日志
        flat = {
            key: value
            for key, value in metadata.items()
            if isinstance(value, (str, int, float, bool)) and key != "card_id"
        }
        card_id = metadata.get("card_id")
        if isinstance(card_id, int):
            flat["card_id"] = card_id
        if flat:
            row["meta"] = flat
    return row


def play_one(env: ShadowverseEnv, rng: random.Random) -> dict[str, object]:
    """跑完一局，返回该局的日志记录。"""
    _, info = env.reset()
    steps = 0
    extra_pp_events: list[dict[str, object]] = []
    mulligan_replaced = [0, 0]

    while not (env.terminated or env.truncated):
        mask = list(info["action_mask"])
        action = select_baseline_action(
            env,
            mask,
            rng,
            mulligan_policy=MULLIGAN_POLICY_RANDOM,
            curve_keep_cost=3,
        )
        if info["phase"] == "mulligan":
            seat = int(info["decision_player"])
            mulligan_replaced[seat] += (action - env.CHOICE_OFFSET).bit_count()

        before = sum(player.extra_pp_uses for player in env.players)
        turn_before = env.turn
        result = env.step(action)
        steps += 1
        after = sum(player.extra_pp_uses for player in env.players)
        for _ in range(after - before):
            extra_pp_events.append({"turn": turn_before})
        info = result.info

    debug = env.info(debug=True)
    events = [
        event_to_dict(event)
        for event in debug.get("events", ())
        if getattr(event.type, "value", None) in INTERESTING
    ]
    return {
        "winner": env.winner,
        "turns": debug.get("turn"),
        "first_player": debug.get("first_player"),
        "classes": list(debug.get("player_classes", ())),
        "steps": steps,
        "mulligan_replaced": mulligan_replaced,
        "extra_pp_uses": extra_pp_events,
        "truncated": bool(env.truncated),
        "log": list(debug.get("log", ())),
        "events": events,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--games", type=int, default=20)
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument(
        "--out",
        type=Path,
        default=CARD_BOT / "data" / "logs" / "swb-rl" / "selfplay.jsonl",
    )
    parser.add_argument(
        "--database",
        type=Path,
        default=SWBRL_SRC / "data" / "cards.sqlite3",
    )
    parser.add_argument(
        "--ledger",
        type=Path,
        default=None,
        help="额外的汇总 JSON 路径（默认写在 --out 同目录 _ledger.json）。",
    )
    args = parser.parse_args()

    if args.games <= 0:
        parser.error("games must be positive")

    repository = CardRepository(args.database)
    catalog = TrainableCardCatalog.from_repository(repository)
    rulebook = RuleBook.from_directory(ShadowverseEnv.DEFAULT_RULE_DIRECTORY)
    rng = random.Random(args.seed)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    ledger_path = args.ledger or args.out.with_name(args.out.stem + "_ledger.json")

    started = time.time()
    wins = [0, 0]
    truncations = 0
    total_turns = 0
    total_steps = 0
    extra_pp_total = 0
    class_pairs: dict[str, int] = {}

    with args.out.open("w", encoding="utf-8") as handle:
        for game in range(args.games):
            class_a = rng.randint(1, 7)
            class_b = rng.randint(1, 7)
            game_seed = args.seed + game
            deck_a = catalog.sample_deck(class_a, rng)
            deck_b = catalog.sample_deck(class_b, rng)
            env = ShadowverseEnv(
                deck_a,
                deck_b,
                class_a=class_a,
                class_b=class_b,
                seed=game_seed,
                rulebook=rulebook,
                card_resolver=catalog.resolve,
                match_setup=MATCH_SETUP_OFFICIAL,
                # 默认 256 会截断长局的事件，这里放开
                training_event_history_limit=8192,
            )
            record = play_one(env, rng)
            record["schema"] = SCHEMA
            record["game"] = game
            record["seed"] = game_seed
            record["deck_a"] = [card.card_id for card in deck_a]
            record["deck_b"] = [card.card_id for card in deck_b]
            handle.write(json.dumps(record, ensure_ascii=False) + "\n")

            if record["winner"] is None:
                truncations += int(record["truncated"])
            else:
                wins[int(record["winner"])] += 1
            total_turns += int(record["turns"] or 0)
            total_steps += int(record["steps"])
            extra_pp_total += len(record["extra_pp_uses"])
            key = f"{class_a}v{class_b}"
            class_pairs[key] = class_pairs.get(key, 0) + 1

            if (game + 1) % 20 == 0 or game + 1 == args.games:
                print(
                    f"  {game + 1}/{args.games} 局 "
                    f"({time.time() - started:.1f}s) 最近一局 {record['turns']} 回合",
                    flush=True,
                )

    ledger = {
        "schema": SCHEMA,
        "games": args.games,
        "seed": args.seed,
        "wins": wins,
        "truncations": truncations,
        "mean_turns": total_turns / args.games,
        "mean_steps": total_steps / args.games,
        "extra_pp_uses": extra_pp_total,
        "class_pairs": class_pairs,
        "out": str(args.out),
        "elapsed_seconds": round(time.time() - started, 1),
    }
    ledger_path.write_text(
        json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(
        f"完成：{args.games} 局，wins={wins}，truncations={truncations}，"
        f"mean_turns={ledger['mean_turns']:.1f}，extra_pp={extra_pp_total}"
    )
    print(f"  日志 → {args.out}")
    print(f"  汇总 → {ledger_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
