"""只读探测：按语义 View 类名读取「哪个 UI 文本显示什么」。

对每个 View 类实例，读其私有 Text 字段（如 _lifeText / _ppText / _attackText），
再顺着 Text 实例的 m_text(+0xE0) 读出实际字符串，从而把语义与 UI 控件绑定。

纯 ReadProcessMemory。

用法:
    python probe_view_scan.py --pid 11600
"""
from __future__ import annotations

import argparse
import ctypes
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

HOST_LO = 0x01E200000000
HOST_HI = 0x0200_0000_0000

OFF_M_TEXT = 0xE0
OFF_FONT_COLOR = 0x14C
OFF_GRAPHIC_COLOR = 0x28

TEXT_KLASSES = {
    0x1E008532930: "Text",
    0x1E0E07EAF90: "UIText",
    0x1E0E106D7F0: "Text3D",
    0x1E00144EFF0: "TMP_Text",
    0x1E0040B0100: "TextMeshProUGUI",
}

# (显示名, klass, [(字段名, 偏移)])
TARGETS = [
    ("Wizard2.View.AllyPP", 0x1E0E0FBE8E0, [("_ppText", 0x20)]),
    ("Wizard2.View.OppoPP", 0x1E0E100DD70, [("_ppText", 0x28)]),
    ("Wizard2.View.BattleLifeUIForWatch", 0x1E0E102BC10, [("_lifeText", 0x20)]),
    ("Sv2Warchess.Sv2WarchessBattlePlayerInfoPopup", 0x1E0E1BED8B0,
     [("_lifeText", 0x28), ("_heroNameText", 0x30), ("_playerNameText", 0x38)]),
    ("Sv2Warchess.Sv2WarchessLeaderPanelView", 0x1E0E1BAD9B0,
     [("_lifeText", 0x30), ("_attackText", 0x50)]),
    ("Wizard2.View.BattleLogHistoryItem", 0x1E0E0FC2620, [("_turnText", 0x88)]),
]


def u64(b, off=0):
    try:
        return struct.unpack_from("<Q", b, off)[0]
    except struct.error:
        return 0


def u32(b, off=0):
    try:
        return struct.unpack_from("<I", b, off)[0]
    except struct.error:
        return 0


def read_q(handle, addr):
    b = read_memory(handle, addr, 8)
    return u64(b) if b and len(b) == 8 else 0


def read_str(handle, ptr):
    if not (HOST_LO <= ptr < HOST_HI):
        return None
    hdr = read_memory(handle, ptr, 0x14)
    if not hdr or len(hdr) < 0x14:
        return None
    n = u32(hdr, 0x10)
    if n == 0 or n > 4000:
        return None
    raw = read_memory(handle, ptr + 0x14, n * 2)
    if not raw or len(raw) < n * 2:
        return None
    return raw.decode("utf-16-le", errors="replace")


def inspect_text(handle, p):
    """返回 (klass名, 文本, fontColorA, colorA) 或 None。"""
    if not (HOST_LO <= p < HOST_HI):
        return None
    k = read_q(handle, p)
    if k not in TEXT_KLASSES:
        return None
    txt = read_str(handle, read_q(handle, p + OFF_M_TEXT))
    buf = read_memory(handle, p + OFF_FONT_COLOR, 4)
    fa = buf[3] if buf and len(buf) == 4 else -1
    cbuf = read_memory(handle, p + OFF_GRAPHIC_COLOR, 16)
    ca = None
    if cbuf and len(cbuf) == 16:
        ca = round(struct.unpack_from("<f", cbuf, 12)[0], 3)
    return TEXT_KLASSES[k], txt, fa, ca


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--max-hits", type=int, default=200)
    args = ap.parse_args()

    handle = open_process(args.pid)
    try:
        for label, klass, fields in TARGETS:
            hits = search(handle, struct.pack("<Q", klass), args.max_hits, HOST_LO, HOST_HI)
            print(f"\n=== {label}  klass=0x{klass:012X}  实例候选 {len(hits)} 个 ===")
            if not hits:
                print("   （无实例）")
                continue
            for addr in hits:
                parts = []
                ok = 0
                for fname, off in fields:
                    p = read_q(handle, addr + off)
                    info = inspect_text(handle, p)
                    if info:
                        ok += 1
                        kname, txt, fa, ca = info
                        t = (txt or "").replace("\n", "\\n")
                        parts.append(f"{fname}=[{kname}] \"{t}\" a32={fa} aC={ca}")
                    else:
                        parts.append(f"{fname}=<0x{p:X} 非文本>")
                flag = "*" if ok == len(fields) else ("" if ok else "x")
                print(f"  {flag} 0x{addr:012X}  " + " | ".join(parts))
    finally:
        ctypes.windll.kernel32.CloseHandle(handle)
    return 0


if __name__ == "__main__":
    sys.exit(main())
