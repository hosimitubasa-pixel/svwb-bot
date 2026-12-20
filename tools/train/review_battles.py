"""Read Rust evaluation matches and report decisions worth replaying. No simulation."""
import argparse
import collections
import gzip
import json
from pathlib import Path


def read_match(path):
    with gzip.open(path, "rt", encoding="utf8") as stream:
        return json.load(stream)


def review(directory):
    groups = collections.defaultdict(collections.Counter)
    issues = []
    pairs = {}
    for path in sorted(directory.glob("*.json.gz")):
        match = read_match(path)
        task = match["task"]
        stage = match["stage"]
        group = (stage, match["kind"], match["lambda"])
        key = (stage, match["gameIdx"])
        identity = (task["seed"], match["seat"], match["oppIndex"])
        if pairs.setdefault(key, identity) != identity:
            raise ValueError(f"Unpaired seed or opponent in {path}")
        stats = groups[group]
        stats["games"] += 1
        stats[match["winner"]] += 1
        stats["rejects"] += match["rejects"]
        stats["errors"] += match["deciderErrors"]
        steps = match["decisions"]
        if not steps:
            raise ValueError(f"No decisions in {path}")
        lost_chances = set()
        for i, step in enumerate(steps):
            action = step["chosen"]
            legal = step["legal"]
            view = step["before"]
            side = step["side"]
            stats[side + "Steps"] += 1

            def flag(reason):
                stats[reason] += 1
                issues.append(dict(file=path.name, index=i, side=side, turn=step["turn"],
                                   seed=task["seed"], reason=reason, chosen=action))

            if not step["ok"]:
                flag("executionFailure")
            if action not in legal:
                flag("outsideLegal")
            if len(view["hand"]) != view["actor"]["handCount"]:
                flag("handMismatch")
            if i and steps[i-1]["side"] == side and steps[i-1]["turn"] == step["turn"]:
                if steps[i-1]["after"] != view:
                    flag("stateGap")
            face = {a["attackerIndex"] for a in legal
                    if a["type"] == "ATTACK" and a.get("targetKind") == "LEADER"}
            attacks = [view["actor"]["board"][j] for j in face]
            hp = view["foe"]["hp"]
            damage = sum(u[2] * max(1, u[7]) for u in attacks)
            if match["winner"] != side and 0 < hp <= damage and side not in lost_chances:
                flag("lostWithFaceDamage")
                lost_chances.add(side)
            if action["type"] != "END_TURN":
                continue
            stats[side + "Turns"] += 1
            if step["after"]["foe"]["hp"] <= 0:
                continue
            if attacks:
                stats[side + "UnusedFace"] += 1
                if max(u[2] for u in attacks) >= hp:
                    flag("singleHitLethal")
                elif damage >= hp:
                    flag("possibleLethal")
            if view["actor"]["pp"] > 0 and any(a["type"] == "PLAY_CARD" for a in legal):
                stats[side + "HeldPlayable"] += 1
    if not groups:
        raise ValueError("No .json.gz battles found")
    return {"groups": [dict(stage=k[0], kind=k[1], lam=k[2], **v) for k, v in groups.items()],
            "totals": dict(sum(groups.values(), collections.Counter())), "issues": issues}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("path", type=Path)
    parser.add_argument("--step", type=int)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.path.is_file():
        result = read_match(args.path)
        if args.step is not None:
            result = result["decisions"][args.step]
    else:
        result = review(args.path)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.output:
        args.output.write_text(text + "\n", encoding="utf8")
        print(result.get("totals", {}))
    else:
        print(text)


if __name__ == "__main__":
    main()
