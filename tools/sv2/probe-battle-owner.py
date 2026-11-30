"""决定性取证：Sv2Warchess 在 AOT 元数据里是什么，热更 DLL 里又有什么。

只读。

输出：
1. global-metadata.dat 中每个 "Sv2Warchess" 命中处的完整 UTF-8 字符串（前后各取 96 字节，
   按 \\0 边界还原所在字符串表项）。
2. Hotfix\\Windows\\Release\\*.bytes 解密（PE 头前 10 字节 XOR 0x5A）后，
   在其中搜索战斗类名，判定归属。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(r"D:\Shadowverse")
META = ROOT / "MuMu模拟器x影之诗高清版_Data" / "il2cpp_data" / "Metadata" / "global-metadata.dat"
HOTFIX = Path.home() / "AppData" / "LocalLow" / "netease" / "MuMu模拟器x影之诗高清版" / "Hotfix" / "Windows" / "Release"

NEEDLES = ("Sv2Warchess", "BattleState", "BattlePlayer", "BattleCard", "MatchState")
HOTFIX_NEEDLES = (
    "Sv2WarchessBattleScene",
    "Sv2WarchessBattleView",
    "Sv2WarchessBattleCardBase",
    "Sv2WarchessBattleMenu",
    "Sv2WarchessBattleSceneInfo",
    "WarChessBattlePlayerInfo",
    "get_BattleState",
    "BattlePlayLog",
    "BattleLog",
)


def context_strings(data: bytes, needle: str, limit: int = 6) -> list[str]:
    raw = needle.encode("utf-8")
    out: list[str] = []
    start = 0
    while len(out) < limit:
        idx = data.find(raw, start)
        if idx < 0:
            break
        lo = max(0, idx - 96)
        hi = min(len(data), idx + 160)
        window = data[lo:hi]
        # 按 \0 切开，取包含 needle 的那一段
        pieces = window.split(b"\x00")
        target = ""
        for piece in pieces:
            if raw in piece:
                target = piece
                break
        try:
            text = target.decode("utf-8")
        except UnicodeDecodeError:
            text = target.decode("utf-8", "replace")
        # 只保留可打印
        text = "".join(ch if ch.isprintable() else "." for ch in text)
        out.append(f"0x{idx:08X}  <{text[:120]}>")
        start = idx + 1
    return out


def decrypt_pe(path: Path) -> bytes:
    data = bytearray(path.read_bytes())
    for i in range(10):
        data[i] ^= 0x5A
    return bytes(data)


def main() -> int:
    print("=" * 76)
    print("[1] AOT 元数据中命中的完整字符串")
    print("=" * 76)
    data = META.read_bytes()
    for needle in NEEDLES:
        print(f"\n-- {needle} --")
        hits = context_strings(data, needle)
        if not hits:
            print("   (无)")
        for line in hits:
            print(f"   {line}")

    print()
    print("=" * 76)
    print("[2] 热更程序集归属判定")
    print("=" * 76)
    if not HOTFIX.exists():
        print(f"   热更目录不存在: {HOTFIX}")
        return 1
    files = sorted(HOTFIX.glob("*.bytes"))
    print(f"   热更程序集 {len(files)} 个")
    for path in files:
        try:
            plain = decrypt_pe(path)
        except OSError as error:
            print(f"   !! {path.name}: {error}")
            continue
        blob = plain
        found = []
        for needle in HOTFIX_NEEDLES:
            count = blob.count(needle.encode("utf-8"))
            if count:
                found.append(f"{needle}x{count}")
        is_pe = plain[:2] == b"MZ"
        size_mb = len(plain) / 1024 / 1024
        if found:
            print(f"   {path.name:<34} {size_mb:6.2f}MB PE={is_pe}  " + ", ".join(found))
        else:
            print(f"   {path.name:<34} {size_mb:6.2f}MB PE={is_pe}  (无战斗类)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
