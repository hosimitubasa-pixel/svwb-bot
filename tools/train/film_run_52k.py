"""Train plain 93d, pure FiLM, and FiLM+experts on a prepared single-source directory."""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--home", required=True, help="Experiment directory containing data.{x,y,family}.f32 & data.json")
    ap.add_argument("--epochs", type=int, default=65)
    ap.add_argument("--threads", type=int, default=16)
    ap.add_argument("--seed", type=int, default=17)
    ap.add_argument("--arms", default="plain,film")
    ap.add_argument("--deck-name", default="中速梦·徒姬亡者")
    args = ap.parse_args()

    home = Path(args.home).resolve()
    src = home / "data"
    if not (src.with_suffix(".json")).exists():
        raise SystemExit(f"Missing prepared dataset: {src}.json")

    arms = [a.strip() for a in args.arms.split(",") if a.strip()]
    env = dict(
        os.environ,
        OMP_NUM_THREADS=str(args.threads),
        MKL_NUM_THREADS=str(args.threads),
        TORCH_NUM_THREADS=str(args.threads),
    )
    trainer = Path(__file__).resolve().parent / "tmp_fit_pw_mlp.py"

    for arm in arms:
        out_path = home / f"{arm}.json"
        log_path = home / f"{arm}.log"
        cmd = [
            sys.executable, "-X", "utf8", "-u", str(trainer),
            "--src", str(src),
            "--out", str(out_path),
            "--layers", "128,128,64",
            "--act", "silu",
            "--residual",
            "--dropout", "0.1",
            "--cosine",
            "--epochs", str(args.epochs),
            "--lr", ".002",
            "--wd", ".0002",
            "--loss", "hybrid",
            "--hybrid-pw-w", ".6",
            "--reg-scale", "100",
            "--reg-hp", ".02",
            "--seed", str(args.seed),
            "--feature-mask", "auto",
            "--deck-name", args.deck_name,
        ]
        if arm == "film":
            cmd.append("--film")
        t0 = time.monotonic()
        print(f"[train] start {arm} -> {out_path} (threads={args.threads}, epochs={args.epochs})", flush=True)
        with log_path.open("w", encoding="utf-8") as log:
            subprocess.run(cmd, env=env, stdout=log, stderr=subprocess.STDOUT, check=True)
        meta = json.loads(out_path.read_text(encoding="utf-8"))
        print(
            f"[train] done {arm} in {round(time.monotonic() - t0, 1)}s | "
            f"bestEp={meta['train']['bestEpoch']} holdAcc={meta['train']['holdAcc']:.4f}",
            flush=True,
        )
        if arm == "film":
            exp_path = home / "film.experts.json"
            if exp_path.exists():
                em = json.loads(exp_path.read_text(encoding="utf-8"))
                kept = [e["family"] for e in em["film"]["experts"]]
                print(f"[train] experts kept={kept} validation={em.get('expertValidation')}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
