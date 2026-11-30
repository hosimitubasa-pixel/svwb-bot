"""逐步打印 BattleModel -> BattleRootMpo -> Players 链路的每一跳，用于定位偏移错误。"""
from __future__ import annotations

import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
from read_battle_state import Mem, hx  # noqa: E402

MODEL = 0x01E2EB8038C0


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 11600
    mem = Mem(pid)
    try:
        def show(label: str, addr: int, n: int = 32) -> None:
            b = mem.raw(addr, n)
            print(f"{label:<32} @ {hx(addr)}  -> {(b.hex(' ') if b else 'READ-FAIL')}")

        print(f"model = {hx(MODEL)}")
        for off in (0x20, 0x28, 0x30, 0x38):
            v = mem.ptr(MODEL + off)
            print(f"  model+{off:#x} = {hx(v)}")

        rx = mem.ptr(MODEL + 0x30)
        print(f"\nrxprop = {hx(rx)}")
        for off in (0x10, 0x18, 0x20, 0x28, 0x30):
            v = mem.ptr(rx + off)
            print(f"  rx+{off:#x} = {hx(v)}")

        root = mem.ptr(rx + 0x20)
        print(f"\nroot = {hx(root)}")
        print(f"  root klass = {hx(mem.ptr(root))}")
        if root:
            show("root[+0x00..0x20]", root, 32)

        ppl = mem.ptr(root + 0x10)
        print(f"\nplayers array = {hx(ppl)}")
        if ppl:
            print(f"  array klass = {hx(mem.ptr(ppl))}")
            print(f"  array len(+0x18) = {mem.u32(ppl + 0x18)}")
            show("array[+0x10..0x40]", ppl + 0x10, 48)

            print("\narr_ptrs 实测:")
            print(f"  ptr(root+0x10)   = {hx(mem.ptr(root + 0x10))}")
            print(f"  u32(arr+0x18)    = {mem.u32(ppl + 0x18)}")
            got = mem.arr_ptrs(mem.ptr(root + 0x10))
            print(f"  arr_ptrs         = {[hx(x) for x in got]}")

            p0 = got[0] if got else 0
            if p0:
                print(f"\nplayer0 = {hx(p0)}  klass={hx(mem.ptr(p0))}")
                show("player0[+0x00..0x40]", p0, 64)
                print(f"  life(+0x24) = {mem.i32(p0 + 0x24)}")
                print(f"  pp(+0x30)   = {mem.i32(p0 + 0x30)}")
                hand = mem.ptr(p0 + 0x10)
                print(f"  hand arr    = {hx(hand)}  len={mem.u32(hand + 0x18) if hand else 0}")
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
