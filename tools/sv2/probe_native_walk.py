"""只读探测：从 Wizard2.View.Text 实例沿 native 侧挖 GameObject 名字与 RectTransform 布局。

纯 ReadProcessMemory，不调用任何 Unity API，不写内存。

已知：
  Component.m_GameObject          @ +0x20  (托管 GameObject 引用)
  UnityEngine.Object.m_CachedPtr  @ +0x10  (native 指针)
  TMP_Text.m_rectTransform        @ +0x3B0
  Graphic.m_RectTransform         @ +0x50
  Graphic.m_Color                 @ +0x28  (Color, RGBA 4 floats)
  Graphic.m_CanvasRenderer        @ +0x58

用法:
    python probe_native_walk.py --pid 11600
    python probe_native_walk.py --pid 11600 --sample 3
"""
from __future__ import annotations

import argparse
import os
import struct
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from memfind_klass import search
from memscan import open_process, read_memory

TEXT_KLASS = 0x01E008532930
OFF_M_TEXT = 0xE0
OFF_CACHED_PTR = 0x10
OFF_GAMEOBJECT = 0x20
OFF_INSTANCE_ID = 0x18
OFF_TMP_RECT = 0x3B0
OFF_TMP_TRANSFORM = 0x3A8
OFF_GRAPHIC_RT = 0x50
OFF_GRAPHIC_COLOR = 0x28
OFF_GRAPHIC_CR = 0x58

HOST_LO = 0x01E200000000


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


def f32(buf: bytes, off: int) -> float:
    try:
        return struct.unpack_from("<f", buf, off)[0]
    except struct.error:
        return 0.0


def read_ptr(handle: int, addr: int) -> int:
    buf = read_memory(handle, addr, 8)
    return u64(buf, 0) if buf and len(buf) == 8 else 0


def read_cstr(handle: int, addr: int, maxlen: int = 96) -> str | None:
    """读 C 字符串（UTF-8/ASCII）。"""
    if addr < 0x10000 or addr > 0x7FFFFFFFFFFF:
        return None
    buf = read_memory(handle, addr, maxlen)
    if not buf:
        return None
    end = buf.find(b"\x00")
    if end < 0:
        return None
    if end < 1 or end > 64:
        return None
    raw = buf[:end]
    if not all(0x20 <= b < 0x7F for b in raw):
        return None
    return raw.decode("ascii")


def read_il2cpp_string(handle: int, ptr: int) -> str | None:
    if not (HOST_LO <= ptr < 0x0200_0000_0000):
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


def hexdump(buf: bytes, base: int, rows: int = 16) -> str:
    out = []
    for i in range(0, min(len(buf), rows * 16), 16):
        chunk = buf[i : i + 16]
        hx = " ".join(f"{b:02X}" for b in chunk)
        asc = "".join(chr(b) if 0x20 <= b < 0x7F else "." for b in chunk)
        out.append(f"  +{i:03X}  {hx:<48s} {asc}")
    return "\n".join(out)


def probe_object(handle: int, addr: int, label: str) -> None:
    """探测一个托管对象：m_CachedPtr -> native，扫描候选 name 偏移。"""
    buf = read_memory(handle, addr, 0x28)
    if not buf or len(buf) < 0x28:
        print(f"  [{label}] 读失败 0x{addr:X}")
        return
    cached = u64(buf, OFF_CACHED_PTR)
    inst_id = u32(buf, OFF_INSTANCE_ID)
    go = u64(buf, OFF_GAMEOBJECT)
    print(f"  [{label}] 托管 0x{addr:X}  m_CachedPtr=0x{cached:X}  m_InstanceID={inst_id}  m_GameObject=0x{go:X}")
    if cached < 0x10000:
        return
    native = read_memory(handle, cached, 0x80)
    if not native or len(native) < 0x80:
        print(f"    native 读失败 0x{cached:X}")
        return
    print(f"    --- native @ 0x{cached:X} 前 0x80 ---")
    print(hexdump(native, cached, rows=8))
    # 候选 name：每 8 字节读作 char*
    print("    --- 候选 char* 槽位 ---")
    for off in range(0x00, 0x80, 8):
        p = u64(native, off)
        s = read_cstr(handle, p) if p else None
        if s:
            print(f"      +0x{off:02X} -> 0x{p:X}  \"{s}\"")


def scan_vector2_pairs(handle: int, cached: int, dump_len: int = 0x200) -> None:
    """在 native 结构里找连续 5 个 Vector2（anchorMin/anchorMax/anchoredPos/sizeDelta/pivot）。"""
    buf = read_memory(handle, cached, dump_len)
    if not buf:
        return
    print(f"    --- Vector2 连续段扫描 (native+0x00..0x{dump_len:X}) ---")
    for off in range(0, dump_len - 40, 4):
        vals = [f32(buf, off + i * 4) for i in range(10)]
        # pivot 是两个 float 在 [0,1]；anchoredPosition/sizeDelta 可以是任意
        # 判据：第 9、10 个值在 [0,1]（pivot），且全部不是 NaN
        if any(v != v for v in vals):
            continue
        pivot_ok = 0.0 <= vals[8] <= 1.0 and 0.0 <= vals[9] <= 1.0
        # anchor 两组也通常在 [0,1] 附近或 -1..2
        anchor_ok = all(-2.0 <= v <= 3.0 for v in vals[0:4])
        if pivot_ok and anchor_ok:
            pairs = " | ".join(f"({vals[i]:.2f},{vals[i+1]:.2f})" for i in range(0, 10, 2))
            print(f"      +0x{off:03X}  {pairs}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--sample", type=int, default=3)
    ap.add_argument("--klass", default=hex(TEXT_KLASS))
    args = ap.parse_args()

    klass = int(args.klass, 0)
    handle = open_process(args.pid)
    try:
        hits = search(handle, struct.pack("<Q", klass), 4000, HOST_LO, 0x0200_0000_0000)
        print(f"klass 0x{klass:012X}  实例 {len(hits)} 个\n")
        if not hits:
            return 1

        # 挑有文本的前 sample 个
        picked = []
        for addr in hits:
            tp = read_ptr(handle, addr + OFF_M_TEXT)
            txt = read_il2cpp_string(handle, tp) if tp else None
            if txt and txt.strip():
                picked.append((addr, txt))
            if len(picked) >= args.sample:
                break

        for addr, txt in picked:
            print(f"=== 实例 0x{addr:X}  文本=\"{txt[:40]}\" ===")
            probe_object(handle, addr, "Text")
            # m_GameObject 的 native 侧
            go = read_ptr(handle, addr + OFF_GAMEOBJECT)
            if go and HOST_LO <= go < 0x0200_0000_0000:
                print("  -- m_GameObject(托管) --")
                probe_object(handle, go, "GameObject")
                # GameObject native 结构再探
            # 颜色
            cb = read_memory(handle, addr + OFF_GRAPHIC_COLOR, 16)
            if cb and len(cb) == 16:
                rgba = [f32(cb, i * 4) for i in range(4)]
                print(f"  Graphic.m_Color(RGBA) = {rgba}")
            # RectTransform（Graphic 与 TMP 两处都试）
            for label, off in (("Graphic.m_RectTransform", OFF_GRAPHIC_RT), ("TMP.m_rectTransform", OFF_TMP_RECT)):
                rt = read_ptr(handle, addr + off)
                print(f"  {label} @+0x{off:X} = 0x{rt:X}")
                if rt and HOST_LO <= rt < 0x0200_0000_0000:
                    rt_cached = read_ptr(handle, rt + OFF_CACHED_PTR)
                    print(f"     其 m_CachedPtr = 0x{rt_cached:X}")
                    if rt_cached > 0x10000:
                        scan_vector2_pairs(handle, rt_cached)
            print()
    finally:
        import ctypes

        ctypes.windll.kernel32.CloseHandle(handle)
    return 0


if __name__ == "__main__":
    sys.exit(main())
