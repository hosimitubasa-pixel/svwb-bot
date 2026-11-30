"""只读：验证哪些候选地址是真正的 Sv2WarchessWorldData 实例。

判据（来自 live 类布局）：
    +0x28 IsBattleDataInited (bool)
    +0x40 CachedBattlePlayers (ptr)
    +0x78 CurRound   (int32)
    +0x7c MaxRound   (int32)
    +0x80 CurPoint   (int32)   PP
    +0x84 MaxPoint   (int32)
    +0x8c EvolvePoint(int32)
    +0x94 NeedShowEvolve (bool)
    +0x95 IsWin (bool)
    +0x108 IsRoundEnd (bool)

用法:
    python verify_worlddata.py --pid 11600 --klass 0x01E0E1BF3A80
"""
from __future__ import annotations

import argparse
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

SIZE = 0x110


def i32(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<i", buf, off)[0]
    except struct.error:
        return 0


def u8(buf: bytes, off: int) -> int:
    try:
        return buf[off]
    except IndexError:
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
    ap.add_argument("--max-hits", type=int, default=512)
    args = ap.parse_args()

    klass = int(args.klass, 0)
    handle = open_process(args.pid)
    hits = search(handle, struct.pack("<Q", klass), args.max_hits, 0x0100_0000_0000, 0x0200_0000_0000)
    print(f"候选 {len(hits)} 处\n")

    print(f"{'addr':>14} {'cur':>4} {'max':>4} {'pp':>3} {'maxpp':>5} {'evo':>4} {'init':>4} {'win':>4} {'end':>4}  verdict")
    for addr in hits:
        buf = read_memory(handle, addr, SIZE)
        if not buf or len(buf) < SIZE:
            continue
        cur = i32(buf, 0x78)
        mx = i32(buf, 0x7C)
        pp = i32(buf, 0x80)
        mpp = i32(buf, 0x84)
        evo = i32(buf, 0x8C)
        init = u8(buf, 0x28)
        win = u8(buf, 0x95)
        end = u8(buf, 0x108)
        players = u64(buf, 0x40)

        score = 0
        if 1 <= cur <= 30:
            score += 1
        if mx in (10, 20, 30):
            score += 2
        if 0 <= pp <= 12:
            score += 1
        if mpp in (1, 2, 3, 10, 20):
            score += 1
        if 0 <= evo <= 5:
            score += 1
        if init in (0, 1):
            score += 1
        if 0x0100_0000_0000 <= players < 0x0200_0000_0000:
            score += 2

        verdict = "*** LIKELY" if score >= 7 else ("? maybe" if score >= 5 else "")
        print(f"0x{addr:012X} {cur:4d} {mx:4d} {pp:3d} {mpp:5d} {evo:4d} {init:4d} {win:4d} {end:4d}  {score:2d} {verdict}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
