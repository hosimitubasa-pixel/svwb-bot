"""只读探测：定位场上随从视图实例（FieldCardViewBase 族）并列出其持有的全部文本。

FieldCardViewBase._allTexts @0x130 是 Text[]，长度 @0x18、元素 @0x20。

用法:
    python probe_card_views.py --pid 11600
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

OFF_ALL_TEXTS = 0x130
OFF_CARD_ID = 0x70
OFF_COST = 0x7C
OFF_M_TEXT = 0xE0

TEXT_KLASSES = {
    0x1E008532930: "Text",
    0x1E0E07EAF90: "UIText",
    0x1E0E106D7F0: "Text3D",
    0x1E00144EFF0: "TMP_Text",
    0x1E0040B0100: "TextMeshProUGUI",
}

CANDIDATES = [
    ("Wizard2.View.FieldCardViewBase", 0x01E0E1008170),
    ("Wizard2.View.FieldCardViewCreator", 0x01E0E1008E00),
]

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
    if not (HOST_LO <= p < HOST_HI):
        return None
    k = read_q(h, p)
    if k not in TEXT_KLASSES:
        return None
    return TEXT_KLASSES[k], read_str(h, read_q(h, p + OFF_M_TEXT))


def dump_array(h, arr, limit=32):
    if not (HOST_LO <= arr < HOST_HI):
        return []
    hdr = read_memory(h, arr, 0x20)
    if not hdr or len(hdr) < 0x20:
        return []
    n = min(u32(hdr, 0x18) or 0, limit)
    if n == 0:
        return []
    body = read_memory(h, arr + 0x20, n * 8)
    if not body or len(body) < n * 8:
        return []
    return [u64(body, i * 8) for i in range(n)]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--max-hits", type=int, default=80)
    args = ap.parse_args()

    with open(TABLE, encoding="utf-8") as f:
        names = {int(k): v for k, v in json.load(f).items()}

    h = open_process(args.pid)
    try:
        for label, kl in CANDIDATES:
            hits = search(h, struct.pack("<Q", kl), args.max_hits, HOST_LO, HOST_HI)
            print(f"\n=== {label}  klass=0x{kl:012X}  命中 {len(hits)} ===")
            for a in hits:
                blob = read_memory(h, a, 0x140)
                if not blob or len(blob) < 0x140:
                    continue
                cid = struct.unpack_from("<i", blob, OFF_CARD_ID)[0]
                cost = struct.unpack_from("<i", blob, OFF_COST)[0]
                arr = u64(blob, OFF_ALL_TEXTS)
                texts = dump_array(h, arr)
                shown = []
                for t in texts:
                    r = text_of(h, t)
                    if r and r[1]:
                        shown.append(r[1].replace("\n", "\\n"))
                k = read_q(h, a)
                print(f"  0x{a:012X} [{names.get(k, hex(k))}] CardId={cid} Cost={cost} allTexts={len(texts)} {shown}")
    finally:
        ctypes.windll.kernel32.CloseHandle(h)
    return 0


if __name__ == "__main__":
    sys.exit(main())
