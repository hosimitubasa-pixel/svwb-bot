"""Immutable 100-game objects. No Cloud dependency for ordinary local training."""
import hashlib
import io
import json
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def bucket_path(uri):
    from google.cloud import storage
    bucket, _, prefix = uri.removeprefix("gs://").strip("/").partition("/")
    if not uri.startswith("gs://") or not bucket or not prefix:
        raise ValueError("Expected gs://bucket/unique-run")
    return storage.Client().bucket(bucket), prefix


def snapshot_id(raw):
    h = hashlib.sha256(raw)
    for f in sorted(Path("data").rglob("*.json")):
        h.update(f.read_bytes())
    engine=Path("native/cardbot-core")
    if json.loads(raw).get("engineSchema")==6 and Path("progress-v6/native/cardbot-core/src").is_dir():
        engine=Path("progress-v6/native/cardbot-core")
    for f in sorted((engine/"src").rglob("*")):
        if f.is_file():
            h.update(f.read_bytes())
    h.update((engine/"Cargo.lock").read_bytes())
    return h.hexdigest()


def publish(uri, part, run_id):
    from google.api_core.exceptions import PreconditionFailed
    bucket, prefix = bucket_path(uri)
    def put(key, data, metadata=None):
        blob = bucket.blob(prefix + "/" + key)
        if metadata:
            blob.metadata = metadata
        try:
            blob.upload_from_string(data, if_generation_match=0, checksum="auto")
        except PreconditionFailed:
            if hashlib.sha256(blob.download_as_bytes()).digest() != hashlib.sha256(data).digest():
                raise ValueError("Conflicting cloud shard " + key)
    i = int(part.name)
    rec = json.loads(part.with_suffix(".ok.json").read_bytes())
    if i % 100 or len(rec["tasks"]) != 100:
        raise ValueError("Publish complete aligned 100-game shards only")
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for ext in [".json", ".x.f32", ".y.f32", ".battles.json.gz"]:
            data = Path(str(part) + ext).read_bytes()
            if hashlib.sha256(data).hexdigest() != rec["sha256"][ext]:
                raise ValueError("Damaged shard " + str(part))
            if ext.endswith(".gz"):
                put(f"traces/{i}.json.gz", data)
            else:
                z.writestr(zipfile.ZipInfo(ext), data, compress_type=zipfile.ZIP_DEFLATED)
        z.writestr(zipfile.ZipInfo("record"), json.dumps(dict(rec, run_id=run_id)))
    put(f"train/{i}.zip", buf.getvalue(), {"snapshot":run_id, "samples":str(rec["stats"]["samples"])})


def load_round(uri, games, fetch=None):
    import numpy as np
    if games <= 0 or games % 100:
        raise ValueError("--gcs-games must be a positive multiple of 100")
    if fetch is None:
        bucket, prefix = bucket_path(uri)
        def fetch(i):
            return bucket.blob(f"{prefix}/train/{i}.zip").download_as_bytes(checksum="auto")
    def read(i):
        with zipfile.ZipFile(io.BytesIO(fetch(i))) as z:
            rec = json.loads(z.read("record"))
            def checked(ext):
                data = z.read(ext)
                if hashlib.sha256(data).hexdigest() != rec["sha256"][ext]:
                    raise ValueError(f"Checksum mismatch {i}{ext}")
                return data
            m = json.loads(checked(".json"))
            if (m["games"] != 100 or m["dim"] != 93 or len(m["names"]) != 93
                    or m["unifiedBoard"] or any(m[k] for k in ("rejects","replayFails","deciderErrors"))
                    or [t["gameIdx"] for t in rec["tasks"]] != list(range(i, i+100))):
                raise ValueError(f"Invalid 93d shard {i}")
            x = np.frombuffer(checked(".x.f32"), "<f4").reshape(m["samples"], 93)
            y = np.frombuffer(checked(".y.f32"), "<f4").reshape(m["samples"], 5)
            if (not np.isfinite(x).all() or not np.isfinite(y).all()
                    or not ((y[:,2] >= i) & (y[:,2] < i+100)).all()):
                raise ValueError(f"Invalid data or game ID {i}")
            return rec["run_id"], m["names"], x, y
    with ThreadPoolExecutor(max_workers=6) as pool:
        rows = list(pool.map(read, range(0, games, 100)))
    run, names = rows[0][:2]
    if not run or any(row[:2] != (run, names) for row in rows):
        raise ValueError("Mixed snapshots or feature layouts")
    return (dict(games=games, names=names, unifiedBoard=False),
            np.concatenate([r[2] for r in rows]), np.concatenate([r[3] for r in rows]))
