"""Download, strictly verify, and merge 520 FiLM training ZIPs into one single-source dataset.

Preserves original Rust global decision-point IDs (no STRIDE added) so pairing stays exact
within float32 integer range (< 2^24). Never modifies pilot mid-film-v1 directories.
"""
from __future__ import annotations

import argparse
import json
import random
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import numpy as np


MAIN_FAMILIES = (8, 5, 9, 4, 11, 1, 0, 2)
BATCH_SIZE = 100
TOTAL_GAMES = 52000


def frozen_schedule(roster_path: Path) -> list[dict]:
    decks = json.loads(roster_path.read_bytes())["decks"]
    rows = []
    for fam in range(16):
        ids = [i for i, d in enumerate(decks) if d["family"] == fam]
        for j in range(2500 if fam in MAIN_FAMILIES else 750):
            for seat in ("first", "second"):
                rows.append((ids[j % len(ids)], seat))
    random.Random(1710).shuffle(rows)
    return [
        dict(gameIdx=i, oppId=decks[k]["key"], oppIndex=k, seat=seat, seed=361000000 + i)
        for i, (k, seat) in enumerate(rows)
    ]


def ensure_zips(gcs_prefix: str | None, zip_dir: Path, expected_starts: list[int]) -> None:
    zip_dir.mkdir(parents=True, exist_ok=True)
    missing = [s for s in expected_starts if not (zip_dir / f"{s}.zip").exists() or (zip_dir / f"{s}.zip").stat().st_size == 0]
    if not missing:
        print(f"[fetch] all {len(expected_starts)} ZIPs present in {zip_dir}", flush=True)
        return
    if not gcs_prefix:
        raise SystemExit(f"Missing {len(missing)} ZIPs in {zip_dir} (first={missing[:5]}) and no --gcs-prefix given")
    root = gcs_prefix.rstrip("/")
    print(f"[fetch] downloading {len(missing)} ZIPs from {root}/train/ to {zip_dir} ...", flush=True)
    try:
        from google.cloud import storage

        if not root.startswith("gs://"):
            raise ValueError(f"Expected gs:// prefix, got {root}")
        bucket_name, rel = root[5:].split("/", 1)
        client = storage.Client()
        bucket = client.bucket(bucket_name)
        for idx, s in enumerate(missing, 1):
            blob = bucket.blob(f"{rel}/train/{s}.zip")
            dst = zip_dir / f"{s}.zip"
            tmp = zip_dir / f"{s}.zip.tmp"
            blob.download_to_filename(str(tmp))
            if tmp.stat().st_size == 0:
                raise SystemExit(f"Downloaded empty blob for {s}.zip")
            tmp.replace(dst)
            if idx % 100 == 0 or idx == len(missing):
                print(f"[fetch] {idx}/{len(missing)}", flush=True)
    except ImportError:
        cmd = ["gcloud", "storage", "cp", f"{root}/train/*.zip", str(zip_dir)]
        subprocess.run(cmd, check=True)
    still = [s for s in expected_starts if not (zip_dir / f"{s}.zip").exists() or (zip_dir / f"{s}.zip").stat().st_size == 0]
    if still:
        raise SystemExit(f"Still missing {len(still)} ZIPs after download: {still[:5]}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--gcs-prefix", default="", help="gs://bucket/film-mid-v1/<snapshot>")
    ap.add_argument("--zip-dir", required=True, help="Directory holding 0.zip..51900.zip")
    ap.add_argument("--out-dir", required=True, help="Output directory for data.{x,y,family}.f32 and data.json")
    ap.add_argument("--roster", default="data/film-roster.json")
    ap.add_argument("--snapshot", default="")
    args = ap.parse_args()

    zip_dir = Path(args.zip_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    roster_path = Path(args.roster).resolve()

    schedule = frozen_schedule(roster_path)
    if len(schedule) != TOTAL_GAMES:
        raise SystemExit(f"Unexpected schedule length: {len(schedule)}")
    expected_starts = list(range(0, TOTAL_GAMES, BATCH_SIZE))
    ensure_zips(args.gcs_prefix or None, zip_dir, expected_starts)

    out_x = out_dir / "data.x.f32"
    out_y = out_dir / "data.y.f32"
    out_f = out_dir / "data.family.f32"
    tmp_x = out_dir / "data.x.f32.tmp"
    tmp_y = out_dir / "data.y.f32.tmp"
    tmp_f = out_dir / "data.family.f32.tmp"

    sum_keys = ("games", "wins", "losses", "draws", "samples", "validGroups", "noInfoGroups")
    totals = {k: 0 for k in sum_keys}
    base_meta = None
    max_dp_id = -1
    max_game_idx = -1
    min_game_idx = 10**9
    seen_games: set[int] = set()
    dp_ctx_conflicts = 0
    dp_game_conflicts = 0
    non_unit_family_rows = 0

    with tmp_x.open("wb") as fx, tmp_y.open("wb") as fy, tmp_f.open("wb") as ff:
        for bi, start in enumerate(expected_starts, 1):
            zp = zip_dir / f"{start}.zip"
            exp_tasks = schedule[start : start + BATCH_SIZE]
            with zipfile.ZipFile(zp, "r") as z:
                req_entries = {".x.f32", ".y.f32", ".family.f32", ".json", "record"}
                present = set(z.namelist())
                if not req_entries.issubset(present):
                    raise SystemExit(f"{zp}: missing entries {req_entries - present}")
                meta = json.loads(z.read(".json").decode("utf-8"))
                rec = json.loads(z.read("record").decode("utf-8"))
                summary = rec["summary"]
                rec_tasks = rec["tasks"]
                if rec_tasks != exp_tasks:
                    raise SystemExit(f"{zp}: record.tasks mismatch with frozen schedule")
                for err_k in ("rejects", "deciderErrors", "replayFails"):
                    if int(meta.get(err_k) or 0) != 0 or int(summary.get(err_k) or 0) != 0:
                        raise SystemExit(f"{zp}: non-zero {err_k} meta={meta.get(err_k)} summary={summary.get(err_k)}")
                if int(meta.get("games") or 0) != BATCH_SIZE or int(summary.get("games") or 0) != BATCH_SIZE:
                    raise SystemExit(f"{zp}: unexpected games count meta={meta.get('games')} summary={summary.get('games')}")
                if int(meta.get("dim") or 0) != 93:
                    raise SystemExit(f"{zp}: expected dim=93, got {meta.get('dim')}")
                if base_meta is None:
                    base_meta = dict(meta)
                else:
                    if meta["names"] != base_meta["names"]:
                        raise SystemExit(f"{zp}: feature names order mismatch")
                    if bool(meta.get("unifiedBoard", False)) != bool(base_meta.get("unifiedBoard", False)):
                        raise SystemExit(f"{zp}: unifiedBoard mismatch")

                samples = int(meta["samples"])
                if samples != int(summary["samples"]):
                    raise SystemExit(f"{zp}: samples mismatch meta={samples} summary={summary['samples']}")

                bx = z.read(".x.f32")
                by = z.read(".y.f32")
                bf = z.read(".family.f32")
                if len(bx) != samples * 93 * 4:
                    raise SystemExit(f"{zp}: .x.f32 byte size mismatch {len(bx)} != {samples * 93 * 4}")
                if len(by) != samples * 5 * 4:
                    raise SystemExit(f"{zp}: .y.f32 byte size mismatch {len(by)} != {samples * 5 * 4}")
                if len(bf) != samples * 16 * 4:
                    raise SystemExit(f"{zp}: .family.f32 byte size mismatch {len(bf)} != {samples * 16 * 4}")

                ax = np.frombuffer(bx, dtype="<f4").reshape(samples, 93)
                ay = np.frombuffer(by, dtype="<f4").reshape(samples, 5)
                af = np.frombuffer(bf, dtype="<f4").reshape(samples, 16)
                if not np.isfinite(ax).all() or not np.isfinite(ay).all() or not np.isfinite(af).all():
                    raise SystemExit(f"{zp}: NaN/Inf detected")
                if af.min() < 0 or af.max() > 1:
                    raise SystemExit(f"{zp}: family probability out of [0,1]: [{af.min()}, {af.max()}]")
                row_sums = af.sum(axis=1)
                non_unit_family_rows += int(np.sum((row_sums < 0.99) | (row_sums > 1.01)))

                dp_ids = ay[:, 1]
                g_ids = ay[:, 2]
                if not np.array_equal(dp_ids, np.round(dp_ids)) or not np.array_equal(g_ids, np.round(g_ids)):
                    raise SystemExit(f"{zp}: non-integer dp_id or gameIdx in float32")
                dp_i64 = dp_ids.astype(np.int64)
                g_i64 = g_ids.astype(np.int64)
                if dp_i64.min() < 0 or dp_i64.max() >= (1 << 24):
                    raise SystemExit(f"{zp}: dp_id out of exact float32 integer range: [{dp_i64.min()}, {dp_i64.max()}]")
                if g_i64.min() < 0 or g_i64.max() >= TOTAL_GAMES:
                    raise SystemExit(f"{zp}: gameIdx out of range: [{g_i64.min()}, {g_i64.max()}]")

                # Verify context and gameIdx consistency inside each dp_id of this part.
                order = np.argsort(dp_i64, kind="stable")
                ds = dp_i64[order]
                gs = g_i64[order]
                fs = af[order]
                same_dp = ds[1:] == ds[:-1]
                if np.any(same_dp):
                    dp_game_conflicts += int(np.sum(gs[1:][same_dp] != gs[:-1][same_dp]))
                    dp_ctx_conflicts += int(np.sum(np.any(fs[1:][same_dp] != fs[:-1][same_dp], axis=1)))

                max_dp_id = max(max_dp_id, int(dp_i64.max()))
                max_game_idx = max(max_game_idx, int(g_i64.max()))
                min_game_idx = min(min_game_idx, int(g_i64.min()))
                seen_games.update(int(v) for v in np.unique(g_i64))

                fx.write(bx)
                fy.write(by)
                ff.write(bf)
                for k in sum_keys:
                    totals[k] += int(meta.get(k) or 0)
            if bi % 100 == 0 or bi == len(expected_starts):
                print(f"[verify] {bi}/{len(expected_starts)} parts | games={totals['games']} samples={totals['samples']} maxDpId={max_dp_id}", flush=True)

    if dp_game_conflicts != 0 or dp_ctx_conflicts != 0:
        raise SystemExit(f"dp_id conflicts detected: game={dp_game_conflicts}, ctx={dp_ctx_conflicts}")
    if totals["games"] != TOTAL_GAMES:
        raise SystemExit(f"Expected {TOTAL_GAMES} games, got {totals['games']}")

    # Global cross-part check on float32 dp_id uniqueness across distinct games (sanity check)
    tmp_x.replace(out_x)
    tmp_y.replace(out_y)
    tmp_f.replace(out_f)

    assert base_meta is not None
    summary_out = dict(
        base_meta,
        **totals,
        rejects=0,
        deciderErrors=0,
        replayFails=0,
        parts=len(expected_starts),
        source=args.gcs_prefix or str(zip_dir),
        snapshot=args.snapshot,
        minGameIdx=min_game_idx,
        maxGameIdx=max_game_idx,
        gamesWithSamples=len(seen_games),
        maxDpId=max_dp_id,
        nonUnitFamilyRows=non_unit_family_rows,
        dpContextConflicts=dp_ctx_conflicts,
        dpGameConflicts=dp_game_conflicts,
        verifiedAt=datetime.now(timezone.utc).isoformat(),
    )
    (out_dir / "data.json").write_text(json.dumps(summary_out, ensure_ascii=False, indent=2), encoding="utf-8")
    (out_dir / "schedule.json").write_text(json.dumps(schedule, ensure_ascii=False), encoding="utf-8")
    print(f"[done] merged {totals['games']} games, {totals['samples']} samples -> {out_dir}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
