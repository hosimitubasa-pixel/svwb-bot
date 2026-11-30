"""只读探测：在目标进程内存里批量搜索 UI 控件名字符串（UTF-8 + UTF-16LE）。

目的：定位 native GameObject 的 m_Name 字符串，从而校准 native Object 布局，
进而从 Text 组件的 native 部分反查 GameObject 与 Transform 层级。

纯 ReadProcessMemory。

用法:
    python probe_find_ui_names.py --pid 11600
    python probe_find_ui_names.py --pid 11600 --words LifeText,CostText
"""
from __future__ import annotations

import argparse
import ctypes
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memscan import MEM_COMMIT, READABLE_PROTECT, PROTECT_MASK, iter_regions, open_process, read_memory, power_guard

DEFAULT_WORDS = [
    "LifeText", "HpText", "HPText", "CostText", "AtkText", "AttackText",
    "TurnText", "PpText", "PPText", "PlayerLife", "EnemyLife", "EnemyHp",
    "MyHp", "Life", "Cost", "Turn", "Attack", "Defence", "Defense",
    "PointText", "ManaText", "LeaderLife", "OpponentLife",
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--words", default=None)
    ap.add_argument("--max-region-mb", type=int, default=1024)
    ap.add_argument("--max-per-word", type=int, default=6)
    args = ap.parse_args()

    words = [w for w in (args.words.split(",") if args.words else DEFAULT_WORDS) if w]
    needles: dict[bytes, str] = {}
    for w in words:
        needles[w.encode("utf-8")] = f"{w}/utf8"
        needles[w.encode("utf-16-le")] = f"{w}/utf16"

    handle = open_process(args.pid)
    hits: dict[str, list[int]] = {v: [] for v in needles.values()}
    scanned = 0
    try:
        for base, size, state, protect in iter_regions(handle):
            if state != MEM_COMMIT:
                continue
            if (protect & PROTECT_MASK) not in READABLE_PROTECT:
                continue
            if power_guard(protect):
                continue
            if size / 1024 / 1024 > args.max_region_mb:
                continue
            chunk = 1 << 22  # 4MB
            off = 0
            while off < size:
                take = min(chunk, size - off)
                data = read_memory(handle, base + off, take)
                if data:
                    scanned += len(data)
                    for nd, label in needles.items():
                        arr = hits[label]
                        if len(arr) >= args.max_per_word:
                            continue
                        start = 0
                        while True:
                            idx = data.find(nd, start)
                            if idx < 0:
                                break
                            arr.append(base + off + idx)
                            if len(arr) >= args.max_per_word:
                                break
                            start = idx + 1
                off += take
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)

    print(f"扫描 {scanned/1024/1024:.0f} MB\n")
    for label in sorted(hits):
        arr = hits[label]
        if not arr:
            continue
        print(f"{label:<16} {len(arr)} 处")
        for a in arr:
            print(f"   0x{a:012X}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
