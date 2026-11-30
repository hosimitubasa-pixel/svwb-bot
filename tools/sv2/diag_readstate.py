"""调用 read_battle_state 的内部函数，打印中间值定位 players 为空的原因。"""
from __future__ import annotations

import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import read_battle_state as R  # noqa: E402

MODEL = 0x01E2EB8038C0


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else 11600
    mem = R.Mem(pid)
    try:
        rx = mem.ptr(MODEL + R.OFF_MODEL_ROOT)
        root = mem.ptr(rx + R.OFF_RXPROP_VALUE)
        print(f"rx      = {R.hx(rx)}")
        print(f"root    = {R.hx(root)}")
        print(f"root klass = {R.hx(mem.ptr(root))}")

        slot = mem.ptr(root + R.OFF_ROOT_PLAYERS)
        print(f"slot(root+0x10) = {R.hx(slot)}")
        print(f"arr_ptrs        = {[R.hx(x) for x in mem.arr_ptrs(slot)]}")

        st = R.read_state(mem, MODEL, {})
        print(f"read_state players = {len(st['players'])}")
        print(f"is_ally_turn={st['is_ally_turn']} is_turn_ended={st['is_turn_ended']}")
        for p in st["players"]:
            print(f"  player{p['idx']} life={p['life']} pp={p['pp']}/{p['max_pp']} "
                  f"hand={len(p['hand'])} field={len(p['field'])}")
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
