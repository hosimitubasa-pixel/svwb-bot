"""只读：在游戏内存中搜索指定 klass 指针的 8 字节出现位置，定位对象实例。

原理：IL2CPP 对象布局为 +0x00 = Il2CppClass*。klass 指针是元数据常量，
在堆中只作为对象头出现，因此搜索该 8 字节值即可枚举所有实例。

纯 ReadProcessMemory，不写任何内存。

用法:
    python memfind_klass.py --pid 11600 --klass 0x01E0E1BF3A80
    python memfind_klass.py --pid 11600 --klass 0x01E0E1BF3A80 --verify WorldData
"""
from __future__ import annotations

import argparse
import os
import struct
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memscan import (
    MEM_COMMIT,
    PROTECT_MASK,
    READABLE_PROTECT,
    iter_regions,
    open_process,
    power_guard,
    read_memory,
)

CHUNK = 1 << 22  # 4 MB
OVERLAP = 16


def search(handle, pattern: bytes, max_hits: int, min_addr: int, max_addr: int) -> list[int]:
    hits: list[int] = []
    for base, size, state, protect in iter_regions(handle):
        if state != MEM_COMMIT:
            continue
        if (protect & PROTECT_MASK) not in READABLE_PROTECT:
            continue
        if power_guard(protect):
            continue
        if base + size <= min_addr or base >= max_addr:
            continue
        offset = 0
        while offset < size:
            take = min(CHUNK, size - offset)
            buf = read_memory(handle, base + offset, take)
            if not buf:
                offset += take
                continue
            idx = buf.find(pattern)
            while idx != -1 and len(hits) < max_hits:
                hits.append(base + offset + idx)
                idx = buf.find(pattern, idx + 1)
            if len(hits) >= max_hits:
                return hits
            if take < CHUNK:
                break
            # 保留重叠，避免跨块漏检
            offset += take - OVERLAP
    return hits


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klass", required=True, help="klass 指针，如 0x01E0E1BF3A80")
    ap.add_argument("--max-hits", type=int, default=64)
    ap.add_argument("--min-addr", type=lambda s: int(s, 0), default=0x0100_0000_0000)
    ap.add_argument("--max-addr", type=lambda s: int(s, 0), default=0x0200_0000_0000)
    args = ap.parse_args()

    klass = int(args.klass, 0)
    pattern = struct.pack("<Q", klass)
    print(f"klass = 0x{klass:012X}   pattern = {pattern.hex(' ')}")

    handle = open_process(args.pid)
    t0 = time.time()
    hits = search(handle, pattern, args.max_hits, args.min_addr, args.max_addr)
    dt = time.time() - t0

    print(f"命中 {len(hits)} 处（{dt:.1f}s）")
    for h in hits:
        print(f"  0x{h:012X}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
