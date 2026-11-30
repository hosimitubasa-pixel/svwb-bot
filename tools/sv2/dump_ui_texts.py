"""只读：枚举所有 Wizard2.View.Text 实例并读出其显示文本。

原理：TMP_Text.m_text @ +0xE0 是 Il2CppString 引用。
Il2CppString 布局：+0x00 klass, +0x08 monitor, +0x10 u32 length, +0x14 UTF-16LE chars。

用法:
    python dump_ui_texts.py --pid 11600
    python dump_ui_texts.py --pid 11600 --klass 0x01E008532930 --max-hits 4000
"""
from __future__ import annotations

import argparse
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

META_LO = 0x01E000000000
META_HI = 0x01F000000000
TEXT_OFFSET = 0xE0
COLOR_OFFSET = 0x14C  # TMP_Text.m_fontColor32 (0xAABBGGRR, alpha 在高字节)
DEFAULT_KLASS = 0x01E008532930  # Wizard2.View.Text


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


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--klass", default=hex(DEFAULT_KLASS))
    ap.add_argument("--max-hits", type=int, default=4000)
    ap.add_argument("--min-len", type=int, default=1)
    ap.add_argument("--show-empty", action="store_true")
    args = ap.parse_args()

    klass = int(args.klass, 0)
    handle = open_process(args.pid)

    hits = search(handle, struct.pack("<Q", klass), args.max_hits, 0x01E200000000, 0x0200_0000_0000)
    print(f"klass 0x{klass:012X}  实例 {len(hits)} 个\n")

    rows: list[tuple[int, int, str]] = []
    seen: dict[str, int] = {}
    for addr in hits:
        buf = read_memory(handle, addr + TEXT_OFFSET, 8)
        if not buf or len(buf) < 8:
            continue
        text_ptr = u64(buf, 0)
        if text_ptr == 0:
            continue
        text = read_il2cpp_string(handle, text_ptr)
        if text is None:
            continue
        if not args.show_empty and len(text.strip()) < args.min_len:
            continue
        cb = read_memory(handle, addr + COLOR_OFFSET, 4)
        alpha = ((u32(cb, 0) >> 24) & 0xFF) if cb and len(cb) == 4 else -1
        rows.append((addr, alpha, text))
        seen[text] = seen.get(text, 0) + 1

    visible = sum(1 for _, a, _ in rows if a > 0)
    zero = sum(1 for _, a, _ in rows if a == 0)
    print(f"非空文本 {len(rows)} 条，去重 {len(seen)} 条；alpha>0 {visible} 条，alpha==0 {zero} 条\n")

    vis: dict[str, int] = {}
    for _, alpha, text in rows:
        if alpha > 0:
            vis[text] = vis.get(text, 0) + 1
    print(f"--- 可见文本（alpha>0，去重 {len(vis)} 条）---")
    for text, count in sorted(vis.items(), key=lambda kv: (-len(kv[0]), kv[0])):
        print(f"[{count:3d}x] {text.replace(chr(10), chr(92) + 'n')}")

    print("\n--- 全部去重文本 ---")
    for text, count in sorted(seen.items(), key=lambda kv: (-len(kv[0]), kv[0])):
        shown = text.replace("\n", "\\n")
        print(f"[{count:3d}x] {shown}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
