#!/usr/bin/env python3
"""读取影之诗2 客户端指定地址的原始内存并解析结构（只读）。

用来判断一段内存到底是什么：
  - 是否是 Il2CppString（首 8 字节是 klass 指针，指向 GameAssembly）
  - 是否是一组对象指针
  - 是否是可读字符串

用法：
    python tools/sv2/peek.py --pid 11600 --addr 0x01E2A2E39E08 --len 96
    python tools/sv2/peek.py --pid 11600 --addr 0x01E2A2E6EA38 --len 128 --ptrs
"""

from __future__ import annotations

import argparse
import ctypes
import pathlib
import struct
import sys

TOOLS_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS_DIR))

from memscan import open_process, read_memory  # noqa: E402

k32 = ctypes.WinDLL("kernel32", use_last_error=True)

# 进程内已知模块区间的粗判（GameAssembly 与常见系统 DLL）
HEAP_LOW, HEAP_HIGH = 0x0100_0000_0000, 0x0200_0000_0000
MOD_LOW, MOD_HIGH = 0x7F00_0000_0000, 0x8000_0000_0000


def classify(value: int) -> str:
    if value == 0:
        return "null"
    if HEAP_LOW <= value < HEAP_HIGH:
        return "heap-ptr"
    if MOD_LOW <= value < MOD_HIGH:
        return "module-ptr"
    if value < 0x10000:
        return f"small-int({value})"
    return "other"


def try_utf16(data: bytes) -> str | None:
    """把字节当 UTF-16LE 试解码，要求大部分是可打印字符。"""
    if len(data) < 4:
        return None
    try:
        text = data.decode("utf-16-le", errors="strict")
    except UnicodeDecodeError:
        return None
    text = text.split("\x00")[0]
    if len(text) < 2:
        return None
    printable = sum(1 for ch in text if ch.isprintable() or ch in "\r\n\t")
    if printable / len(text) < 0.9:
        return None
    return text


def hexdump(addr: int, data: bytes) -> list[str]:
    lines = []
    for off in range(0, len(data), 16):
        chunk = data[off : off + 16]
        hexpart = " ".join(f"{b:02X}" for b in chunk)
        asciipart = "".join(chr(b) if 32 <= b < 127 else "." for b in chunk)
        lines.append(f"  {addr + off:012X}  {hexpart:<47}  {asciipart}")
    return lines


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="读影之诗2 进程内存并解析")
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--addr", required=True, help="起始地址，如 0x01E2A2E39E08")
    ap.add_argument("--len", type=int, default=64)
    ap.add_argument("--ptrs", action="store_true", help="按 8 字节解析指针")
    ap.add_argument("--back", type=int, default=0, help="从地址往前多看 N 字节")
    args = ap.parse_args(argv)

    addr = int(args.addr, 16)
    start = addr - args.back
    size = args.len + args.back

    handle = open_process(args.pid)
    try:
        data = read_memory(handle, start, size)
    finally:
        k32.CloseHandle(handle)

    if not data:
        print(f"[!] 读取失败: 0x{start:012X} len={size}")
        return 1

    print(f"=== 内存 0x{start:012X} .. 0x{start + len(data):012X}（{len(data)} 字节）===")
    for line in hexdump(start, data):
        print(line)

    if args.ptrs:
        print(f"\n=== 8 字节指针解析（自 0x{start:012X}）===")
        for off in range(0, len(data) - 7, 8):
            (val,) = struct.unpack_from("<Q", data, off)
            kind = classify(val)
            if kind == "null":
                continue
            print(f"  +0x{off:03X}  0x{val:016X}  {kind}")

    text = try_utf16(data)
    if text:
        print(f"\n=== 整段按 UTF-16LE 解读 ===\n  {text!r}")
    else:
        # 尝试从任意偏移找可读 UTF-16 串
        found = []
        for off in range(0, len(data) - 3, 2):
            sub = try_utf16(data[off:])
            if sub and len(sub) >= 2:
                found.append((off, sub))
                break
        if found:
            off, sub = found[0]
            print(f"\n=== 自 +0x{off:X} 起读到 UTF-16 串 ===\n  {sub!r}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
