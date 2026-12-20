"""Parameterized four-arm paired evaluation & report for FiLM 52k ablation.

Runs live (66d incumbent), plain (93d retrained), film (93d FiLM), and film.experts
using identical seeds, seats, opponents, and search caps. Never overwrites live models.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import random
import subprocess
from pathlib import Path

import numpy as np


MAIN_FAMILIES = [8, 5, 9, 4, 11, 1, 0, 2]
EARTH_KEYS = ["lala4", "lalaevidence", "lalatetra"]
ARMS = ["live", "plain", "film", "film.experts"]


def read_json(p: Path):
    return json.loads(p.read_bytes())


def save_json(p: Path, obj):
    p.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")


def build_eval_schedule(decks: list[dict], earth_per_variant: int, other_per_family: int) -> list[dict]:
    fam = [d["family"] for d in decks]
    keys = [d["key"] for d in decks]
    pairs = []
    for f in range(16):
        ids = [i for i, g in enumerate(fam) if g == f]
        if f == 5:
            count = (earth_per_variant * len(EARTH_KEYS)) // 2
        else:
            count = other_per_family // 2
        for i in range(count):
            for seat in ("first", "second"):
                pairs.append((ids[i % len(ids)], seat))
    random.Random(2026).shuffle(pairs)
    schedule = [
        dict(gameIdx=i, oppId=keys[j], oppIndex=j, seat=s, seed=175400000 + i)
        for i, (j, s) in enumerate(pairs)
    ]
    # Pair seeds identically across the three Lala variants as well as all four arms.
    for key in EARTH_KEYS:
        for seat in ("first", "second"):
            subset = [t for t in schedule if t["oppId"] == key and t["seat"] == seat]
            for i, t in enumerate(subset):
                t["seed"] = 178400000 + i * 2 + (seat == "second")
    return schedule


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True, help="Experiment directory containing plain.json, film.json, film.experts.json")
    ap.add_argument("--base", default=".", help="Bundle/meta directory containing config.json/decks.json/requests")
    ap.add_argument("--config", default="config.json", help="Base config JSON relative to --base (or absolute)")
    ap.add_argument("--exe", default="native/cardbot-core/target/release/cardbot-core")
    ap.add_argument("--roster", default="data/film-roster.json")
    ap.add_argument("--node-cap", type=int, default=1000)
    ap.add_argument("--threads", type=int, default=16)
    ap.add_argument("--chunk", type=int, default=100)
    ap.add_argument("--earth-per-variant", type=int, default=200, help="Games per Lala variant per arm (even)")
    ap.add_argument("--other-per-family", type=int, default=100, help="Games per other family per arm (even)")
    ap.add_argument("--report-only", action="store_true")
    args = ap.parse_args()

    home = Path(args.home).resolve()
    base = Path(args.base).resolve()
    exe = Path(args.exe).resolve()
    roster = read_json(Path(args.roster).resolve())
    decks = roster["decks"]
    keys = [d["key"] for d in decks]
    fam = [d["family"] for d in decks]
    manifest = read_json(base / "decks.json") if (base / "decks.json").exists() else None

    def req(k: str):
        if manifest is not None:
            return read_json(base / manifest["decks"][k])
        raise SystemExit(f"Missing decks.json in {base}")

    cfg_path = Path(args.config)
    if not cfg_path.is_absolute():
        cfg_path = (base / cfg_path).resolve()
    cfg = read_json(cfg_path)
    for k in ARMS[1:]:
        p = home / f"{k}.json"
        if not p.exists():
            raise SystemExit(f"Missing model file: {p}")
        cfg["models"][k] = str(p)
    eval_cfg = home / "eval-config.json"
    save_json(eval_cfg, cfg)

    sched_path = home / "eval-schedule.json"
    if sched_path.exists():
        schedule = read_json(sched_path)
    else:
        schedule = build_eval_schedule(decks, args.earth_per_variant, args.other_per_family)
        save_json(sched_path, schedule)

    def run_batch(body: dict) -> list[dict]:
        out = subprocess.check_output(
            [str(exe), "eval_matches_batch", str(eval_cfg)],
            cwd=base,
            input=json.dumps(body).encode(),
            env=dict(os.environ, RAYON_NUM_THREADS=str(args.threads)),
        )
        return json.loads(out)["results"]

    if not args.report_only:
        r = req("midnm")
        others = [req(k) for k in keys]
        r.update(
            oppDecks=[o["myDeck"] for o in others],
            oppDeciders=[o["myDecider"] for o in others],
            oppMulligans=[o["mulligan"] for o in others],
            captureDecisions=False,
            collectCards=False,
        )
        for v in [r["myDecider"], r["forkDecider"], *r["oppDeciders"]]:
            v["teOpts"]["nodeCap"] = args.node_cap
            v["useTurnCache"] = True
        incumbent = r["myDecider"]["modelKey"]
        for j in range(0, len(schedule), args.chunk):
            r["tasks"] = schedule[j : j + args.chunk]
            for i in range(4):
                arm = ARMS[(i + j // args.chunk) % 4]
                f = home / f"eval-{arm}-{j}.json"
                if f.exists():
                    continue
                r["myDecider"]["modelKey"] = incumbent if arm == "live" else arm
                rows = run_batch(r)
                if len(rows) != len(r["tasks"]):
                    raise SystemExit(f"Count mismatch for {f}: {len(rows)} vs {len(r['tasks'])}")
                for t, b in zip(r["tasks"], rows):
                    if not all(b[k] == t[k] for k in ("gameIdx", "oppId", "seat")):
                        raise SystemExit(f"Task mismatch in {f}")
                    if b["rejects"] or b["deciderErrors"] or not b["decisionNs"]:
                        raise SystemExit(f"Error in {f}: {b}")
                save_json(f, rows)
                print(f"[eval] {j}/{len(schedule)} {arm} wins={sum(x['winner'] == 'me' for x in rows)}/{len(rows)}", flush=True)

    # Aggregate report
    all_rows = [
        [b for j in range(0, len(schedule), args.chunk) for b in read_json(home / f"eval-{arm}-{j}.json")]
        for arm in ARMS
    ]
    n = len(schedule)
    for group in all_rows:
        assert len(group) == n
    wins = np.array([[r["winner"] == "me" for r in values] for values in all_rows], dtype=float)
    family_arr = np.array([fam[t["oppIndex"]] for t in schedule])

    def fam_rates(f: int):
        return wins[:, family_arr == f].mean(1)

    def pct(x):
        return np.round(x * 100, 2)

    print(f"\n=== Eval Summary ({n} games/arm, nodeCap={args.node_cap}) ===")
    print("arms:", ARMS)
    print("raw wins:", wins.sum(1).astype(int).tolist(), "raw rates%:", pct(wins.mean(1)).tolist())
    summary = {"gamesPerArm": n, "nodeCap": args.node_cap, "arms": ARMS, "rawWins": wins.sum(1).astype(int).tolist()}
    for label, ids in [("main8", MAIN_FAMILIES), ("other8", [f for f in range(16) if f not in MAIN_FAMILIES]), ("all16", list(range(16)))]:
        val = pct(np.mean([fam_rates(f) for f in ids], axis=0))
        summary[label] = {a: float(v) for a, v in zip(ARMS, val)}
        print(f"{label}:", dict(zip(ARMS, val.tolist())))

    with (home / "matchups.csv").open("w", newline="", encoding="utf-8-sig") as fp:
        w = csv.writer(fp)
        w.writerow(["对手", "每版局数", *ARMS])
        for f, name in enumerate(roster["names"]):
            w.writerow([name, int((family_arr == f).sum()), *pct(fam_rates(f))])
        for k in keys:
            mask = np.array([t["oppId"] == k for t in schedule])
            name = req(k)["myDeck"]["name"] if manifest else k
            w.writerow([name, int(mask.sum()), *pct(wins[:, mask].mean(1))])

    with (home / "paired-games.csv").open("w", newline="", encoding="utf-8-sig") as fp:
        w = csv.writer(fp)
        w.writerow(["seed", "seat", "opp", *ARMS])
        for i, t in enumerate(schedule):
            w.writerow([t["seed"], t["seat"], t["oppId"], *[r[i]["winner"] for r in all_rows]])

    diffs = {}
    for i, j in [(2, 1), (3, 2), (3, 1), (3, 0), (2, 0), (1, 0)]:
        diff = wins[i] - wins[j]
        m = np.stack([np.array([d for d, t in zip(diff, schedule) if t["oppId"] == k]) for k in EARTH_KEYS])
        a = diff[family_arr != 5]
        err = 1.96 * np.sqrt(len(a) * a.var(ddof=1) + m.shape[1] * m.sum(0).var(ddof=1)) / n
        key = f"{ARMS[i]}_vs_{ARMS[j]}"
        row = {
            "gained": int(np.sum(diff > 0)),
            "lost": int(np.sum(diff < 0)),
            "meanPct": float(round(diff.mean() * 100, 2)),
            "ci95Pct": [float(round((diff.mean() - err) * 100, 2)), float(round((diff.mean() + err) * 100, 2))],
        }
        diffs[key] = row
        print(f"diff {key}: +{row['gained']} -{row['lost']} | {row['meanPct']:+.2f}pp CI95={row['ci95Pct']}")
    summary["pairedDiffs"] = diffs

    lat = {}
    for arm, values in zip(ARMS, all_rows):
        t = np.concatenate([r["decisionNs"] for r in values]) / 1e6
        lat[arm] = {"decisions": int(len(t)), "meanMs": round(float(t.mean()), 3), "medianMs": round(float(np.median(t)), 3), "p95Ms": round(float(np.percentile(t, 95)), 3), "perGameMs": round(float(t.sum() / n), 3)}
        print(f"latency {arm}: {lat[arm]}")
    summary["latency"] = lat
    save_json(home / "eval-summary.json", summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
