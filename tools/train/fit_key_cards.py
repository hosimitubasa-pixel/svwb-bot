"""Fit public next-turn key play rates from baseline evaluation games, once per seed."""
import argparse
import collections
import gzip
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("traces", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    cards = {c["id"]: c for c in json.loads(Path("data/cards/sv-cards.json").read_text(encoding="utf8"))}
    groups = collections.defaultdict(list)
    seen = set()
    for path in sorted(args.traces.glob("blind-base-*.json.gz")):
        raw = Path("logs/train_v/raw-battles") / args.traces.name / path.name
        with gzip.open(raw if raw.exists() else path, "rt", encoding="utf8") as stream:
            game = json.load(stream)
        if any(row[0] not in cards for step in game["decisions"] for row in step["before"]["hand"]):
            raise ValueError(f"Missing original card IDs for {path}. Restore {raw}")
        if game["rejects"] or game["deciderErrors"]:
            continue
        seed = game["task"]["seed"]
        if seed in seen:
            raise ValueError("duplicate seed")
        seen.add(seed)
        archive = Path(game["archive"])
        pool = json.loads((archive / "config.json").read_text(encoding="utf8"))["opponents"]
        cls = pool[game["oppIndex"]]["deck"]["class"]
        turns = collections.defaultdict(list)
        for step in game["decisions"]:
            if step["side"] == "opponent":
                turns[step["turn"]].append(step)
        for steps in turns.values():
            board = steps[0]["before"]["actor"]
            pp = board["maxPp"]
            visible = {row[0] for row in board["board"] + board["amulets"]}
            plays = set()
            for step in steps:
                a = step["chosen"]
                if a["type"] != "PLAY_CARD" or a.get("playMode", "normal") != "normal":
                    continue
                card = cards.get(a["cardId"])
                if not card or not 10004 < card["setId"] < 90000 or not 3 <= card["cost"] <= pp:
                    continue
                # A key play is costly or creates an immediate board / damage threat.
                fx = (card.get("effects") or {}).get("onPlay") or {}
                if (card["cost"] >= 5 or "疾驰" in card["keywords"]
                        or any(fx.get(k) for k in ("damage", "destroy", "vanish", "summon"))):
                    plays.add(card["id"])
            groups[cls, pp].append((visible, plays))
    if not seen:
        raise ValueError("no valid blind baseline traces")
    rows = []
    for (cls, pp), samples in sorted(groups.items()):
        counts = collections.Counter(i for _, plays in samples for i in sorted(plays))
        for cid, n in counts.most_common():
            if n < 2:
                continue
            contexts = {}
            for marker in sorted(set().union(*(v for v, _ in samples))):
                subset = [plays for v, plays in samples if marker in v]
                if len(subset) >= 4:
                    contexts[marker] = [sum(cid in p for p in subset), len(subset)]
            rows.append(dict(cls=cls, pp=pp, id=cid, hits=n, turns=len(samples), contexts=contexts))
    args.out.write_text(json.dumps(rows, ensure_ascii=False, indent=1) + "\n", encoding="utf8")
    print(len(seen), "games,", len(rows), "rates,", len({r["id"] for r in rows}), "cards")


if __name__ == "__main__":
    main()
