"""只读：dump 指定 HashSet 的 _entries 数组，反推 Entry 布局并解出 UniqueId。"""
from __future__ import annotations

import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import read_battle_state as R  # noqa: E402

MODEL = 0x01E2EB8038C0
ROOT_PLAYERS = 0x10


def u32(b: bytes, o: int) -> int:
    return int.from_bytes(b[o:o + 4], "little")


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 11600
    name = sys.argv[2] if len(sys.argv) > 2 else "CanAttackFieldCards"
    off = int(sys.argv[3], 0) if len(sys.argv) > 3 else 0x30
    mem = R.Mem(pid)
    try:
        rx = mem.ptr(MODEL + R.OFF_MODEL_ROOT)
        root = mem.ptr(rx + R.OFF_RXPROP_VALUE)
        hs = mem.ptr(root + off)
        print(f"root={R.hx(root)}  {name}@{off:#x} = {R.hx(hs)}")
        if not hs:
            print("  <null>")
            return 0

        buckets = mem.ptr(hs + 0x10)
        entries = mem.ptr(hs + 0x18)
        head = mem.raw(hs + 0x20, 0x18)
        if head is None:
            print("  <unreadable>")
            return 0
        ints = [u32(head, i) for i in range(0, 0x18, 4)]
        print(f"  _buckets={R.hx(buckets)}  _entries={R.hx(entries)}")
        print(f"  +0x20..+0x34 ints = {ints}")

        if not entries:
            print("  entries == null (空集合)")
            return 0
        n = mem.u32(entries + 0x18)
        print(f"  entries.len = {n}")

        raw = mem.raw(entries, 0x20 + n * 24)
        if raw is None:
            print("  <entries unreadable>")
            return 0
        print("\n  entries 原始（每行 24 字节窗口，从 +0x20 起）:")
        for i in range(n):
            base = 0x20 + i * 24
            chunk = raw[base:base + 24]
            if len(chunk) < 24:
                break
            vals = [u32(chunk, j) for j in range(0, 24, 4)]
            print(f"    [{i}] {vals}")

        print("\n  按 Entry=12字节 (hashCode,next,value) 解读:")
        for i in range(n):
            base = 0x20 + i * 12
            chunk = raw[base:base + 12]
            if len(chunk) < 12:
                break
            vals = [u32(chunk, j) for j in range(0, 12, 4)]
            print(f"    [{i}] hash={vals[0]:>12} next={vals[1]:>12} value={vals[2]:>12}")

        # 参考：我方场上随从的 UniqueId
        ppl = mem.arr_ptrs(mem.ptr(root + ROOT_PLAYERS))
        if ppl:
            p = ppl[0]
            fld = mem.arr_ptrs(mem.ptr(p + R.P["field"]))
            print(f"\n  我方场上 {len(fld)} 张，各卡 UniqueId/CardId:")
            for f in fld:
                uid = mem.u32(f + R.F["unique_id"])
                cid = mem.u32(f + R.F["card_id"])
                atk = mem.u32(f + R.F["atk"])
                life = mem.u32(f + R.F["life"])
                print(f"    uid={uid:>6} card={cid:>9} {atk}/{life}")
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
