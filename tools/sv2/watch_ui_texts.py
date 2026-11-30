"""只读：周期性采样界面文本，输出差分（新增/消失）作为实时事件流。

速度优化：首帧扫描得到实例地址表并缓存，后续帧只读缓存地址（<0.3s/帧），
每隔 --rescan 帧重新扫描一次以捕获新建对象。

用法:
    python watch_ui_texts.py --pid 11600 --interval 1 --samples 30
    python watch_ui_texts.py --pid 11600 --save events.jsonl --quiet
"""
from __future__ import annotations

import argparse
import json
import os
import struct
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

META_LO = 0x01E000000000
META_HI = 0x01F000000000
TEXT_OFFSET = 0xE0
DEFAULT_KLASS = 0x01E008532930


def u32(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<I", buf, off)[0]
    except struct.error:
        return 0


def u64(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<Q", buf, off)[0]
    except struct.error:
        return 0


def read_il2cpp_string(handle: int, ptr: int) -> str | None:
    if not (META_LO <= ptr < META_HI):
        return None
    hdr = read_memory(handle, ptr, 0x14)
    if not hdr or len(hdr) < 0x14:
        return None
    length = u32(hdr, 0x10)
    if length == 0 or length > 4000:
        return None
    raw = read_memory(handle, ptr + 0x14, length * 2)
    if not raw or len(raw) < length * 2:
        return None
    try:
        return raw.decode("utf-16-le", errors="replace")
    except Exception:
        return None


def read_texts_at(handle: int, addresses: list[int], max_len: int) -> dict[str, int]:
    counts: dict[str, int] = {}
    for addr in addresses:
        buf = read_memory(handle, addr + TEXT_OFFSET, 8)
        if not buf or len(buf) < 8:
            continue
        text = read_il2cpp_string(handle, u64(buf, 0))
        if not text:
            continue
        text = text.strip()
        if not text or len(text) > max_len:
            continue
        counts[text] = counts.get(text, 0) + 1
    return counts


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klass", default=hex(DEFAULT_KLASS))
    ap.add_argument("--max-hits", type=int, default=6000)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--samples", type=int, default=30)
    ap.add_argument("--rescan", type=int, default=20, help="每 N 帧重扫一次地址表")
    ap.add_argument("--max-len", type=int, default=120)
    ap.add_argument("--save")
    ap.add_argument("--quiet", action="store_true", help="只输出变化，不输出基线详情")
    args = ap.parse_args()

    klass = int(args.klass, 0)
    handle = open_process(args.pid)
    out = open(args.save, "w", encoding="utf-8") if args.save else None

    addresses: list[int] = []
    prev: dict[str, int] | None = None
    try:
        for i in range(args.samples):
            t0 = time.time()
            rescanned = False
            if not addresses or (args.rescan > 0 and i % args.rescan == 0):
                addresses = search(handle, struct.pack("<Q", klass), args.max_hits,
                                   0x01E200000000, 0x0200_0000_0000)
                rescanned = True
            cur = read_texts_at(handle, addresses, args.max_len)
            stamp = time.strftime("%H:%M:%S")
            elapsed = time.time() - t0

            if prev is None:
                print(f"[{stamp}] 基线：{len(addresses)} 实例 / {len(cur)} 唯一文本（{elapsed:.2f}s）")
            else:
                added = sorted(k for k in cur if k not in prev)
                removed = sorted(k for k in prev if k not in cur)
                changed = {k: (prev[k], cur[k]) for k in cur if k in prev and cur[k] != prev[k]}
                if added or removed or changed:
                    tag = " (重扫)" if rescanned else ""
                    print(f"\n[{stamp}] +{len(added)} -{len(removed)} ~{len(changed)}{tag}  {elapsed:.2f}s")
                    for k in added:
                        print(f"  + {k}")
                    for k in removed:
                        print(f"  - {k}")
                    for k, (a, b) in sorted(changed.items()):
                        print(f"  ~ {k}  ({a} -> {b})")
                elif not args.quiet:
                    print(f"[{stamp}] 无变化  {elapsed:.2f}s  ({len(cur)} 文本)", end="\r")
                if out and (added or removed or changed):
                    out.write(json.dumps(
                        {"t": stamp, "added": added, "removed": removed,
                         "changed": {k: list(v) for k, v in changed.items()}},
                        ensure_ascii=False) + "\n")
                    out.flush()
            prev = cur
            if i + 1 < args.samples:
                time.sleep(args.interval)
    finally:
        if out:
            out.close()
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
