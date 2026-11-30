"""只读探测：用「klass 类型指纹」反推 Text 实例里的字段偏移。

思路：不信任元数据偏移表（本 Unity 版本上 Graphic/RectTransform 表存在失真），
改为扫描对象内存每 8 字节槽，若槽值指向的托管对象首个 8 字节 == 目标类的 klass，
则该槽就是该类的一个引用字段。

纯 ReadProcessMemory，不写内存、不调用 Unity API。

用法:
    python probe_field_fingerprint.py --pid 11600
"""
from __future__ import annotations

import argparse
import ctypes
import os
import struct
import sys
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

TEXT_KLASS = 0x01E008532930
OFF_M_TEXT = 0xE0
HOST_LO = 0x01E200000000
HOST_HI = 0x0200_0000_0000

# 名字 -> klass 指针
TARGETS = {
    "GameObject": 0x1E0012A97B0,
    "RectTransform": 0x1E002942530,
    "Transform": 0x1E0029426C0,
    "CanvasRenderer": 0x1E002DAA5B0,
    "Canvas": 0x1E002A423D0,
    "TMP_Text": 0x1E00144EFF0,
    "TextMeshProUGUI": 0x1E0040B0100,
    "Wizard2.View.Text": 0x1E008532930,
}


def u64(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<Q", buf, off)[0]
    except struct.error:
        return 0


def u32(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<I", buf, off)[0]
    except struct.error:
        return 0


def read_u64(handle: int, addr: int) -> int:
    b = read_memory(handle, addr, 8)
    return u64(b, 0) if b and len(b) == 8 else 0


def read_il2cpp_string(handle: int, ptr: int) -> str | None:
    if not (HOST_LO <= ptr < HOST_HI):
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
    return raw.decode("utf-16-le", errors="replace")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--sample", type=int, default=200, help="取样实例数")
    ap.add_argument("--span", type=lambda x: int(x, 0), default=0x1000, help="扫描对象前多少字节")
    ap.add_argument("--min-hits", type=int, default=20)
    args = ap.parse_args()

    handle = open_process(args.pid)
    try:
        hits = search(handle, struct.pack("<Q", TEXT_KLASS), 4000, HOST_LO, HOST_HI)
        print(f"Text 实例 {len(hits)} 个，取样 {min(args.sample, len(hits))} 个\n")
        sample = hits[: args.sample]

        # 偏移 -> klass 名 -> 计数
        stats: dict[int, Counter] = {}
        for addr in sample:
            buf = read_memory(handle, addr, args.span)
            if not buf or len(buf) < 0x100:
                continue
            for off in range(0x10, min(len(buf), args.span) - 7, 8):
                p = u64(buf, off)
                if not (HOST_LO <= p < HOST_HI):
                    continue
                k = read_u64(handle, p)
                if k in TARGETS.values():
                    name = next(n for n, v in TARGETS.items() if v == k)
                    stats.setdefault(off, Counter())[name] += 1

        print(f"样本 {len(sample)} 个，偏移命中统计（>= {args.min_hits}）：")
        rows = []
        for off, cnt in stats.items():
            for name, c in cnt.items():
                if c >= args.min_hits:
                    rows.append((off, name, c))
        for off, name, c in sorted(rows):
            print(f"  +0x{off:04X}  {name:<20} {c}/{len(sample)}")
        if not rows:
            print("  （无）")
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)
    return 0


if __name__ == "__main__":
    sys.exit(main())
