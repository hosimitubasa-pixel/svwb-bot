"""只读：dump 指定 Dictionary 的 _entries，反推 Entry 布局（含 key/value）。"""
from __future__ import annotations

import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import read_battle_state as R  # noqa: E402

MODEL = 0x01E2EB8038C0


def u32(b: bytes, o: int) -> int:
    return int.from_bytes(b[o:o + 4], "little")


def ptr(b: bytes, o: int) -> int:
    return int.from_bytes(b[o:o + 8], "little")


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 11600
    name = sys.argv[2] if len(sys.argv) > 2 else "AttackTargetsMap"
    off = int(sys.argv[3], 0) if len(sys.argv) > 3 else 0x38
    mem = R.Mem(pid)
    try:
        rx = mem.ptr(MODEL + R.OFF_MODEL_ROOT)
        root = mem.ptr(rx + R.OFF_RXPROP_VALUE)
        d = mem.ptr(root + off)
        print(f"root={R.hx(root)}  {name}@{off:#x} = {R.hx(d)}")
        if not d:
            print("  <null>")
            return 0

        buckets = mem.ptr(d + 0x10)
        entries = mem.ptr(d + 0x18)
        head = mem.raw(d + 0x20, 0x18)
        if head is None:
            print("  <unreadable>")
            return 0
        ints = [u32(head, i) for i in range(0, 0x18, 4)]
        print(f"  _buckets={R.hx(buckets)}  _entries={R.hx(entries)}")
        print(f"  +0x20..+0x34 ints = {ints}")
        if not entries:
            print("  entries == null (空字典)")
            return 0

        n = mem.u32(entries + 0x18)
        print(f"  entries.len = {n}")
        total = 0x20 + n * 32
        raw = mem.raw(entries, total)
        if raw is None:
            print("  <entries unreadable>")
            return 0

        print("\n  raw（每元素 32 字节窗口）:")
        for i in range(n):
            base = 0x20 + i * 32
            chunk = raw[base:base + 32]
            if len(chunk) < 32:
                break
            print(f"    [{i}] {[u32(chunk, j) for j in range(0, 32, 4)]}")
            print(f"         ptrs {[R.hx(ptr(chunk, j)) for j in range(0, 32, 8)]}")

        print("\n  按 Entry=24 字节 (hashCode:int, next:int, key:int, pad:int, value:ptr8) 解读:")
        for i in range(n):
            base = 0x20 + i * 24
            chunk = raw[base:base + 24]
            if len(chunk) < 24:
                break
            h = u32(chunk, 0)
            nx = u32(chunk, 4)
            key = u32(chunk, 8)
            val = ptr(chunk, 16)
            note = ""
            if val:
                sub = mem.uidset(val)
                note = f"  value(HashSet)={sub}"
            print(f"    [{i}] hash={h:>12} next={nx:>12} key={key:>6} value={R.hx(val)}{note}")
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
