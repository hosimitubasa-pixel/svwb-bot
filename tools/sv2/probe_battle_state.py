"""只读探测：输出一份当前对局语义状态快照。

数据来源（全部 ReadProcessMemory，偏移取自 Frida IL2CPP 元数据）：
    Wizard2.View.BattlePlayerView    _leaderView 0x58 / _fieldCards 0x70 / PP 0xc0
    Wizard2.View.BattleLeaderView    _isAlly 0x30 / Life 0x90 / MaxLife 0x94
    Wizard2.View.FieldCardViewBase   _allTexts 0x130
    Wizard2.View.AllyPP / OppoPP     _ppText
    Wizard2.View.BattleLifeUIForWatch _lifeText

用法:
    python probe_battle_state.py --pid 11600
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
OFF_PP = 0xC0
OFF_IS_ALLY = 0x30
OFF_LIFE = 0x90
OFF_MAXLIFE = 0x94
OFF_ALL_TEXTS = 0x130
OFF_M_TEXT = 0xE0
OFF_COLOR = 0x28

KL_PLAYERVIEW_ALLY = 0x01E0E0FCA790
KL_PLAYERVIEW_OPPO = 0x01E0E0FCA9E0
KL_ALLY_PP = 0x01E0E0FBE8E0
KL_OPPO_PP = 0x01E0E100DD70
KL_LIFE_WATCH = 0x01E0E102BC10

TEXT_KLASSES = {
    0x1E008532930: "Text",
    0x1E0E07EAF90: "UIText",
    0x1E0E106D7F0: "Text3D",
    0x1E00144EFF0: "TMP_Text",
    0x1E0040B0100: "TextMeshProUGUI",
}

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


def read_q(h, a):
    b = read_memory(h, a, 8)
    return u64(b) if b and len(b) == 8 else 0


def read_str(h, p):
    if not (HOST_LO <= p < HOST_HI):
        return None
    hdr = read_memory(h, p, 0x14)
    if not hdr or len(hdr) < 0x14:
        return None
    n = u32(hdr, 0x10)
    if not n or n > 4000:
        return None
    raw = read_memory(h, p + 0x14, n * 2)
    if not raw or len(raw) < n * 2:
        return None
    return raw.decode("utf-16-le", errors="replace")


def text_of(h, p):
    """若 p 是文本组件，返回 (类型, 字符串)。"""
    if not (HOST_LO <= p < HOST_HI):
        return None
    k = read_q(h, p)
    if k not in TEXT_KLASSES:
        return None
    return TEXT_KLASSES[k], read_str(h, read_q(h, p + OFF_M_TEXT))


def dump_array(h, arr, names, limit=32):
    """Il2CppArray: +0x18 长度, +0x20 元素。返回元素地址列表。"""
    if not (HOST_LO <= arr < HOST_HI):
        return []
    hdr = read_memory(h, arr, 0x20)
    if not hdr or len(hdr) < 0x20:
        return []
    n = u32(hdr, 0x18) or 0
    n = min(n, limit)
    if n == 0:
        return []
    body = read_memory(h, arr + 0x20, n * 8)
    if not body or len(body) < n * 8:
        return []
    return [u64(body, i * 8) for i in range(n)]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--max-hits", type=int, default=8)
    args = ap.parse_args()

    with open(TABLE, encoding="utf-8") as f:
        names = {int(k): v for k, v in json.load(f).items()}

    h = open_process(args.pid)
    try:
        for label, kl in (("我方 Ally", KL_PLAYERVIEW_ALLY), ("对手 Oppo", KL_PLAYERVIEW_OPPO)):
            hits = search(h, struct.pack("<Q", kl), args.max_hits, HOST_LO, HOST_HI)
            print(f"\n########## {label} ##########")
            for addr in hits:
                raw = read_memory(h, addr, 0xD0)
                if not raw or len(raw) < 0xD0:
                    continue
                pp = struct.unpack_from("<i", raw, OFF_PP)[0]
                lv = u64(raw, OFF_LEADER_VIEW)
                fc = u64(raw, OFF_FIELD_CARDS)
                if not (HOST_LO <= lv < HOST_HI):
                    continue
                lraw = read_memory(h, lv, 0xA0)
                if not lraw or len(lraw) < 0xA0:
                    continue
                ally = lraw[OFF_IS_ALLY]
                life = struct.unpack_from("<i", lraw, OFF_LIFE)[0]
                maxlife = struct.unpack_from("<i", lraw, OFF_MAXLIFE)[0]
                uid = struct.unpack_from("<i", lraw, 0x98)[0]
                print(f"  BattlePlayerView  0x{addr:012X}")
                print(f"    PP           = {pp}")
                print(f"    LeaderView  0x{lv:012X}  isAlly={ally}  Life={life} / MaxLife={maxlife}  UniqueId={uid}")

                cards = dump_array(h, fc, names)
                print(f"    FieldCards  ptr=0x{fc:012X} len={len(cards)} raw={[f'0x{x:X}' for x in cards]}")
                for c in cards:
                    if not (HOST_LO <= c < HOST_HI):
                        continue
                    ck = read_q(h, c)
                    cname = names.get(ck, f"0x{ck:X}")
                    allt = read_q(h, c + OFF_ALL_TEXTS)
                    texts = dump_array(h, allt, names, limit=24)
                    shown = []
                    for t in texts:
                        r = text_of(h, t)
                        if r and r[1]:
                            shown.append(r[1].replace("\n", "\\n"))
                    cidbuf = read_memory(h, c + 0x70, 4)
                    cid = struct.unpack_from("<i", cidbuf, 0)[0] if cidbuf and len(cidbuf) == 4 else None
                    print(f"      - 0x{c:012X} [{cname}] CardId={cid} texts={shown}")

        print("\n########## PP 文本 ##########")
        for label, kl, off in (("AllyPP._ppText", KL_ALLY_PP, 0x20), ("OppoPP._ppText", KL_OPPO_PP, 0x28)):
            for a in search(h, struct.pack("<Q", kl), args.max_hits, HOST_LO, HOST_HI):
                r = text_of(h, read_q(h, a + off))
                if r:
                    print(f"  {label:<18} owner=0x{a:012X}  [{r[0]}] \"{r[1]}\"")

        print("\n########## 血量显示文本 ##########")
        for a in search(h, struct.pack("<Q", KL_LIFE_WATCH), args.max_hits, HOST_LO, HOST_HI):
            r = text_of(h, read_q(h, a + 0x20))
            if r:
                print(f"  BattleLifeUIForWatch._lifeText  owner=0x{a:012X}  [{r[0]}] \"{r[1]}\"")
    finally:
        ctypes.windll.kernel32.CloseHandle(h)
    return 0


if __name__ == "__main__":
    sys.exit(main())
