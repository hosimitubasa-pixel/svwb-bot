"""只读：在内存中定位 MonoBehaviour 实例。

判据：MonoBehaviour 布局
    +0x00 klass              (== 目标类 klass)
    +0x10 m_CachedPtr        (native 对象指针)
    +0x18 m_InstanceID       (int32，通常为较小的正数)
    +0x20 m_GameObject       (指向 GameObject 实例，其 +0x00 == GameObject klass)

只有同时满足 +0x20 指向对象头为 GameObject klass 的候选才是真实例。

用法:
    python verify_mb.py --pid 11600 --klass 0x01E0E1B99CE0 --go-klass 0x01E0012A97B0
"""
from __future__ import annotations

import argparse
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

SIZE = 0x40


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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klass", required=True)
    ap.add_argument("--go-klass", required=True)
    ap.add_argument("--max-hits", type=int, default=4096)
    args = ap.parse_args()

    klass = int(args.klass, 0)
    go_klass = int(args.go_klass, 0)
    handle = open_process(args.pid)

    hits = search(handle, struct.pack("<Q", klass), args.max_hits, 0x0100_0000_0000, 0x0200_0000_0000)
    print(f"klass 0x{klass:012X} 命中 {len(hits)} 处")

    confirmed = []
    for addr in hits:
        buf = read_memory(handle, addr, SIZE)
        if not buf or len(buf) < SIZE:
            continue
        cached = u64(buf, 0x10)
        inst_id = u32(buf, 0x18)
        go_ptr = u64(buf, 0x20)
        if not (0x0100_0000_0000 <= go_ptr < 0x0200_0000_0000):
            continue
        go_hdr = read_memory(handle, go_ptr, 0x8)
        if not go_hdr or len(go_hdr) < 8:
            continue
        go_klass_actual = u64(go_hdr, 0)
        if go_klass_actual == go_klass:
            confirmed.append((addr, cached, inst_id, go_ptr))

    print(f"确认为 MonoBehaviour 实例: {len(confirmed)} 处\n")
    for addr, cached, inst_id, go_ptr in confirmed:
        print(f"0x{addr:012X}  m_CachedPtr=0x{cached:012X}  InstanceID={inst_id}  GameObject=0x{go_ptr:012X}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
