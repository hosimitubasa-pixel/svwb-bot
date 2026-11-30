"""只读：按卡牌 id 的 int32 出现位置，反推随从/卡牌数据对象。

思路：若命中地址 a 是某个对象内的 CardId 字段，则对象头 = a - 字段偏移。
对每个命中尝试候选偏移（0x14 = MinionBriefData.CardId, 0x10 = CardParameter.CardId），
校验对象头 klass 落在元数据区，再读出 UnitId/Atk/Life 等邻接字段。

用法:
    python find_card_instances.py --pid 11600 --card-id 10133130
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
META_HI = 0x01E200000000

# 候选：命中地址相对对象头的偏移 -> 说明
CANDIDATE_OFFSETS = {
    0x14: "MinionBriefData.CardId",
    0x10: "CardParameter.CardId",
    0x28: "CardParameter.Path?",
}


def u32(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<I", buf, off)[0]
    except struct.error:
        return 0


def i32(buf: bytes, off: int) -> int:
    try:
        return struct.unpack_from("<i", buf, off)[0]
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
    ap.add_argument("--card-id", type=int, required=True)
    ap.add_argument("--max-hits", type=int, default=4096)
    args = ap.parse_args()

    handle = open_process(args.pid)
    pattern = struct.pack("<i", args.card_id)
    hits = search(handle, pattern, args.max_hits, 0x0100_0000_0000, 0x0200_0000_0000)
    print(f"card_id {args.card_id} (0x{args.card_id:08X}) 命中 {len(hits)} 处\n")

    found = 0
    for a in hits:
        for off, label in CANDIDATE_OFFSETS.items():
            obj = a - off
            if obj < 0x0100_0000_0000:
                continue
            hdr = read_memory(handle, obj, 0x40)
            if not hdr or len(hdr) < 0x40:
                continue
            klass = u64(hdr, 0x00)
            if not (META_LO <= klass < META_HI):
                continue
            unit_id = i32(hdr, 0x10)
            atk = i32(hdr, 0x18)
            life = i32(hdr, 0x20)
            evo = i32(hdr, 0x28)
            found += 1
            print(
                f"obj=0x{obj:012X}  hit@+0x{off:X} ({label})  klass=0x{klass:012X}  "
                f"unitId={unit_id} atk={atk} life={life} evo={evo}"
            )
    print(f"\n候选对象 {found} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())
