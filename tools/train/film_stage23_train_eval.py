"""Stage 2 & 3: Train and evaluate 120-epoch + family-centered + raw93-expert variants.

Trains on the exact same verified 52k dataset without touching stage 1 (65-epoch) artifacts:
  1) plain120:         93d plain MLP, 120 epochs, hybrid loss
  2) film120:          93d pure FiLM, 120 epochs, hybrid loss
  3) film_center120:   93d FiLM, 120 epochs, family-centered hybrid loss (+ raw93 experts -> film_center120.raw.experts.json)
  4) film_pw120:       93d pure FiLM, 120 epochs, pure pairwise loss (ranking only)
Then runs paired evaluation across all 16 families (240 games/family, 240/Lala variant)
against the 65-epoch winners (plain65, film65) and live 66d, plus a 400-game direct mirror
for every candidate vs film65.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

MAIN_FAMILIES = [8, 5, 9, 4, 11, 1, 0, 2]
EARTH_KEYS = ["lala4", "lalaevidence", "lalatetra"]


def train_models(data_dir: Path, out_dir: Path, threads: int, seed: int) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    trainer = Path(__file__).resolve().parent / "tmp_fit_pw_mlp.py"
    env = dict(
        os.environ,
        OMP_NUM_THREADS=str(threads),
        MKL_NUM_THREADS=str(threads),
        TORCH_NUM_THREADS=str(threads),
    )
    specs = [
        ("plain120", [
            "--layers", "128,128,64", "--act", "silu", "--residual", "--dropout", "0.1", "--cosine",
            "--epochs", "120", "--lr", ".002", "--wd", ".0002",
            "--loss", "hybrid", "--hybrid-pw-w", ".6", "--reg-scale", "100", "--reg-hp", ".02",
        ]),
        ("film120", [
            "--layers", "128,128,64", "--act", "silu", "--residual", "--dropout", "0.1", "--cosine",
            "--epochs", "120", "--lr", ".002", "--wd", ".0002",
            "--loss", "hybrid", "--hybrid-pw-w", ".6", "--reg-scale", "100", "--reg-hp", ".02",
            "--film", "--skip-experts",
        ]),
        ("film_center120", [
            "--layers", "128,128,64", "--act", "silu", "--residual", "--dropout", "0.1", "--cosine",
            "--epochs", "120", "--lr", ".002", "--wd", ".0002",
            "--loss", "hybrid", "--hybrid-pw-w", ".6", "--reg-scale", "100", "--reg-hp", ".02",
            "--film", "--center-by-family", "--expert-input", "raw",
        ]),
        ("film_pw120", [
            "--layers", "128,128,64", "--act", "silu", "--residual", "--dropout", "0.1", "--cosine",
            "--epochs", "120", "--lr", ".002", "--wd", ".0002",
            "--loss", "pw", "--film", "--skip-experts",
        ]),
    ]
    for name, extra in specs:
        out_path = out_dir / f"{name}.json"
        if out_path.exists():
            print(f"[train] skip cached {name}", flush=True)
            continue
        log_path = out_dir / f"{name}.log"
        cmd = [
            sys.executable, "-X", "utf8", "-u", str(trainer),
            "--src", str(data_dir / "data"),
            "--out", str(out_path),
            "--seed", str(seed),
            "--feature-mask", "auto",
            "--deck-name", "中速梦·徒姬亡者",
            *extra,
        ]
        t0 = time.monotonic()
        print(f"[train] start {name} ...", flush=True)
        with log_path.open("w", encoding="utf-8") as log:
            subprocess.run(cmd, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
        m = json.loads(out_path.read_text(encoding="utf-8"))
        print(
            f"[train] done {name} in {time.monotonic()-t0:.1f}s | "
            f"bestEp={m['train']['bestEpoch']} holdAcc={m['train']['holdAcc']:.4f} "
            f"minVal={min(m['train']['validationLoss']):.5f}",
            flush=True,
        )
        if name == "film_center120":
            rp = out_dir / "film_center120.raw.experts.json"
            if rp.exists():
                em = json.loads(rp.read_text(encoding="utf-8"))
                print("[train] raw93 experts:", em.get("expertValidation"), flush=True)


def evaluate_models(data_dir: Path, out_dir: Path, base: Path, exe: Path, node_cap: int = 1000) -> None:
    cfg = json.loads((base / "config.json").read_text(encoding="utf-8"))
    models_map = {
        "plain65": str((data_dir / "plain.json").resolve()),
        "film65": str((data_dir / "film.json").resolve()),
        "plain120": str((out_dir / "plain120.json").resolve()),
        "film120": str((out_dir / "film120.json").resolve()),
        "film_center120": str((out_dir / "film_center120.json").resolve()),
        "film_center120_raw": str((out_dir / "film_center120.raw.experts.json").resolve()),
        "film_pw120": str((out_dir / "film_pw120.json").resolve()),
    }
    arms = ["live"]
    for k, p in models_map.items():
        if Path(p).exists():
            cfg["models"][k] = p
            arms.append(k)
    eval_cfg = out_dir / "eval-config.json"
    eval_cfg.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")

    roster = json.loads((base / "data/film-roster.json").read_text(encoding="utf-8"))
    decks = roster["decks"]
    fam_names = roster["names"]
    keys = [d["key"] for d in decks]
    fam = [d["family"] for d in decks]
    decks_map = json.loads((base / "decks.json").read_text(encoding="utf-8"))["decks"]

    def load_req(k: str):
        return json.loads((base / decks_map[k]).read_text(encoding="utf-8"))

    # Use 120 games/family (120 per Lala variant -> 2160 games/arm) across 8 arms = 17,280 games (~11 min)
    pairs = []
    for f in range(16):
        ids = [i for i, g in enumerate(fam) if g == f]
        count = 180 if f == 5 else 60  # x2 seats -> 360 Lala (120 each), 120 each other family
        for i in range(count):
            for seat in ("first", "second"):
                pairs.append((ids[i % len(ids)], seat))
    random.Random(20261221).shuffle(pairs)
    schedule = [dict(gameIdx=i, oppId=keys[j], oppIndex=j, seat=s, seed=271000000 + i) for i, (j, s) in enumerate(pairs)]
    for key in EARTH_KEYS:
        for seat in ("first", "second"):
            subset = [t for t in schedule if t["oppId"] == key and t["seat"] == seat]
            assert len(subset) == 60
            for i, t in enumerate(subset):
                t["seed"] = 272000000 + i * 2 + (seat == "second")
    (out_dir / "eval-schedule.json").write_text(json.dumps(schedule, ensure_ascii=False), encoding="utf-8")

    r = load_req("midnm")
    others = [load_req(k) for k in keys]
    r.update(
        oppDecks=[o["myDeck"] for o in others],
        oppDeciders=[o["myDecider"] for o in others],
        oppMulligans=[o["mulligan"] for o in others],
        captureDecisions=False,
        collectCards=False,
    )
    for v in [r["myDecider"], r["forkDecider"], *r["oppDeciders"]]:
        v["teOpts"] = dict(v["teOpts"], nodeCap=node_cap)
        v["useTurnCache"] = True
    incumbent = r["myDecider"]["modelKey"]

    def run_batch(body: dict) -> list[dict]:
        out = subprocess.check_output(
            [str(exe), "eval_matches_batch", str(eval_cfg)],
            cwd=base,
            input=json.dumps(body).encode(),
            env=dict(os.environ, RAYON_NUM_THREADS="16"),
        )
        return json.loads(out)["results"]

    chunk = 180
    for j in range(0, len(schedule), chunk):
        r["tasks"] = schedule[j : j + chunk]
        for i in range(len(arms)):
            arm = arms[(i + j // chunk) % len(arms)]
            fp = out_dir / f"eval-{arm}-{j}.json"
            if fp.exists():
                continue
            r["myDecider"]["modelKey"] = incumbent if arm == "live" else arm
            rows = run_batch(r)
            assert len(rows) == len(r["tasks"]) and all(not b["rejects"] and not b["deciderErrors"] for b in rows)
            fp.write_text(json.dumps([{"gameIdx": b["gameIdx"], "oppId": b["oppId"], "seat": b["seat"], "winner": b["winner"]} for b in rows]), encoding="utf-8")
            print(f"[eval] {j}/{len(schedule)} {arm} {sum(b['winner']=='me' for b in rows)}/{len(rows)}", flush=True)

    all_rows = [[b for j in range(0, len(schedule), chunk) for b in json.loads((out_dir / f"eval-{a}-{j}.json").read_text())] for a in arms]
    n = len(schedule)
    wins = np.array([[b["winner"] == "me" for b in grp] for grp in all_rows], dtype=float)
    farr = np.array([fam[t["oppIndex"]] for t in schedule])
    def fr(f: int): return wins[:, farr == f].mean(1)

    summary = dict(
        gamesPerArm=n, nodeCap=node_cap, arms=arms,
        rawWins=wins.sum(1).astype(int).tolist(),
        rawRatesPct=dict(zip(arms, np.round(wins.mean(1) * 100, 2).tolist())),
        main8=dict(zip(arms, np.round(np.mean([fr(f) for f in MAIN_FAMILIES], axis=0) * 100, 2).tolist())),
        other8=dict(zip(arms, np.round(np.mean([fr(f) for f in range(16) if f not in MAIN_FAMILIES], axis=0) * 100, 2).tolist())),
        all16=dict(zip(arms, np.round(np.mean([fr(f) for f in range(16)], axis=0) * 100, 2).tolist())),
        byFamily={},
        vsLive={},
        vsFilm65={},
    )
    for f in range(16):
        summary["byFamily"][fam_names[f]] = dict(n=int((farr == f).sum()), **dict(zip(arms, np.round(fr(f) * 100, 2).tolist())))

    def paired(i: int, j: int):
        diff = wins[i] - wins[j]
        m = np.stack([np.array([d for d, t in zip(diff, schedule) if t["oppId"] == k]) for k in EARTH_KEYS])
        a = diff[farr != 5]
        err = 1.96 * np.sqrt(len(a) * a.var(ddof=1) + m.shape[1] * m.sum(0).var(ddof=1)) / n
        return dict(gained=int((diff > 0).sum()), lost=int((diff < 0).sum()),
                    meanPct=round(float(diff.mean() * 100), 2),
                    ci95Pct=[round(float((diff.mean() - err) * 100), 2), round(float((diff.mean() + err) * 100), 2)])

    for i, a in enumerate(arms):
        if a != "live":
            summary["vsLive"][a] = paired(i, arms.index("live"))
        if "film65" in arms and a != "film65":
            summary["vsFilm65"][a] = paired(i, arms.index("film65"))

    # Direct head-to-head mirror vs film65 (400 games each, 200 seeds x swap seats)
    mid_req = load_req("midnm")
    mirrors = {}
    for arm in arms:
        if arm in ("film65", "live"):
            continue
        my_dec = dict(mid_req["myDecider"]); my_dec["teOpts"] = dict(my_dec["teOpts"], nodeCap=node_cap); my_dec["useTurnCache"] = True; my_dec["modelKey"] = arm
        opp_dec = dict(mid_req["myDecider"]); opp_dec["teOpts"] = dict(opp_dec["teOpts"], nodeCap=node_cap); opp_dec["useTurnCache"] = True; opp_dec["modelKey"] = "film65"
        n_pairs = 200
        tasks = []
        for i in range(n_pairs):
            seed = 275000000 + i
            tasks.append(dict(gameIdx=2 * i, oppId="midnm", oppIndex=0, seat="first", seed=seed))
            tasks.append(dict(gameIdx=2 * i + 1, oppId="midnm", oppIndex=0, seat="second", seed=seed))
        body = dict(mid_req, myDecider=my_dec, oppDecks=[mid_req["myDeck"]], oppDeciders=[opp_dec], oppMulligans=[mid_req["mulligan"]], tasks=tasks, captureDecisions=False, collectCards=False)
        rows = run_batch(body)
        fw = np.array([1.0 if rows[2 * i]["winner"] == "me" else 0.0 for i in range(n_pairs)])
        sw = np.array([1.0 if rows[2 * i + 1]["winner"] == "me" else 0.0 for i in range(n_pairs)])
        ps = (fw + sw) / 2.0
        mean = float(ps.mean()); se = float(ps.std(ddof=1) / math.sqrt(n_pairs))
        mirrors[f"{arm}_vs_film65"] = dict(
            games=400, wins=int(fw.sum() + sw.sum()), ratePct=round(mean * 100, 2),
            firstPct=round(float(fw.mean() * 100), 2), secondPct=round(float(sw.mean() * 100), 2),
            ci95Pct=[round((mean - 1.96 * se) * 100, 2), round((mean + 1.96 * se) * 100, 2)],
        )
        print(f"[mirror] {arm}_vs_film65: {mirrors[f'{arm}_vs_film65']}", flush=True)
    summary["mirrorsVsFilm65"] = mirrors
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print("[DONE] stage23 summary:", json.dumps(summary, ensure_ascii=False), flush=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--base", default=".")
    ap.add_argument("--exe", default="native/cardbot-core/target/release/cardbot-core")
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--seed", type=int, default=17)
    args = ap.parse_args()
    data_dir = Path(args.data_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    base = Path(args.base).resolve()
    exe = Path(args.exe).resolve()
    train_models(data_dir, out_dir, args.threads, args.seed)
    evaluate_models(data_dir, out_dir, base, exe)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
