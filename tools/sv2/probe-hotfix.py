"""探测国服影之诗2 (2.2.0) 的热更程序集是否为简单 XOR 加密。

只读，不写任何文件。用法：
    python tools/sv2/probe-hotfix.py
"""

from __future__ import annotations

import struct
import sys
from pathlib import Path

HOTFIX = Path(
    r"D:\Shadowverse\MuMu模拟器x影之诗高清版_Data\StreamingAssets\Hotfix\Release"
)


def probe(name: str, keys: tuple[int, ...] = (0x5A, 0x00)) -> None:
    path = HOTFIX / name
    if not path.is_file():
        print(f"{name}: missing")
        return
    raw = path.read_bytes()
    head = raw[:16]
    print(f"{name}: size={len(raw)} head={head.hex(' ')}")
    for key in keys:
        dec = bytes(b ^ key for b in head)
        print(f"  xor 0x{key:02X} -> {dec.hex(' ')}  ascii={dec!r}")
        if dec[:2] != b"MZ":
            continue
        window = bytes(b ^ key for b in raw[:0x200])
        e_lfanew = struct.unpack_from("<I", window, 0x3C)[0]
        print(f"    MZ ok, e_lfanew=0x{e_lfanew:X}")
        sig = bytes(b ^ key for b in raw[e_lfanew : e_lfanew + 4])
        print(f"    PE signature at e_lfanew = {sig!r}")
        if sig == b"PE\0\0":
            machine = struct.unpack_from("<H", bytes(
                b ^ key for b in raw[e_lfanew + 4 : e_lfanew + 6]
            ), 0)[0]
            print(f"    machine=0x{machine:04X} (0x8664=x64, 0x14C=x86)")


def main() -> int:
    if not HOTFIX.is_dir():
        print(f"hotfix dir missing: {HOTFIX}")
        return 1
    for name in ("Model.bytes", "Application.bytes", "Presentation.bytes", "View.bytes"):
        probe(name)
    return 0


if __name__ == "__main__":
    sys.exit(main())
