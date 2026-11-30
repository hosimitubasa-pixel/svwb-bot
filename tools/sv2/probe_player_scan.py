"""只读探测：读取 BattlePlayerViewAlly / BattlePlayerViewOppo 实例的玩家数据。

字段偏移取自 Frida 元数据（BattlePlayerView）：
    _leaderView 0x58 / _fieldCards 0x70 / UserData 0x98 / PP 0xc0

纯 ReadProcessMemory。用 klass_names.json 把指针翻译成类名。

用法:
    python probe_player_scan.py --pid 11600
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

HOST_LO = 0x01E200000000
HOST_HI = 0x0200_0000_0000

OFF_LEADER_VIEW = 0x58
OFF_FIELD_CARDS = 0x70
OFF_USER_DATA = 0x98
OFF_PP = 0xC0

KL_ALLY = 0x01E0E0FCA790
KL_OPPO = 0x01E0E0FCA9E0
KL_PLAYERVIEW = 0x01E0E0FCA540

TABLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "klass_names.json")


def u32(b, o=0):
    try:
        return struct.unpack_from("<I", b, o)[0]
    except struct.error:
        return None


def u64(b, o=0):
    try:
        return struct.unpack_from("<Q", b, o)[0]
    except struct.error:
        return 0


def i32(b, o=0):
    try:
        return struct.unpack_from("<i", b, o)[0]
    except struct.error:
        return None


def read_q(h, a):
    b = read_memory(h, a, 8)
    return u64(b) if b and len(b) == 8 else 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--max-hits", type=int, default=20)
    args = ap.parse_args()

    with open(TABLE, encoding="utf-8") as f:
        names = {int(k): v for k, v in json.load(f).items()}

    h = open_process(args.pid)
    try:
        for label, kl in (("Ally", KL_ALLY), ("Oppo", KL_OPPO)):
            hits = search(h, struct.pack("<Q", kl), args.max_hits, HOST_LO, HOST_HI)
            print(f"\n=== BattlePlayerView{label}  klass=0x{kl:012X}  实例 {len(hits)} ===")
            for addr in hits:
                raw = read_memory(h, addr, 0x100)
                if not raw or len(raw) < 0x100:
                    continue
                pp = i32(raw, OFF_PP)
                ud = u64(raw, OFF_USER_DATA)
                lv = u64(raw, OFF_LEADER_VIEW)
                fc = u64(raw, OFF_FIELD_CARDS)
                ud_kl = read_q(h, ud) if HOST_LO <= ud < HOST_HI else 0
                lv_kl = read_q(h, lv) if HOST_LO <= lv < HOST_HI else 0
                fc_kl = read_q(h, fc) if HOST_LO <= fc < HOST_HI else 0
                print(f"  0x{addr:012X}  PP={pp}")
                print(f"      UserData   0x{ud:012X}  [{names.get(ud_kl, hex(ud_kl))}]")
                print(f"      LeaderView 0x{lv:012X}  [{names.get(lv_kl, hex(lv_kl))}]")
                print(f"      FieldCards 0x{fc:012X}  [{names.get(fc_kl, hex(fc_kl))}]")
                # UserData 前 0x120 字节概览：找出可能的血量整数字段
                if HOST_LO <= ud < HOST_HI:
                    blob = read_memory(h, ud, 0x120)
                    if blob and len(blob) == 0x120:
                        vals = []
                        for o in range(0x10, 0x120, 4):
                            v = i32(blob, o)
                            if v is not None and 0 <= v <= 60:
                                vals.append(f"+0x{o:X}={v}")
                        print("      UserData 小数值: " + " ".join(vals[:28]))
    finally:
        ctypes.windll.kernel32.CloseHandle(h)
    return 0


if __name__ == "__main__":
    sys.exit(main())
