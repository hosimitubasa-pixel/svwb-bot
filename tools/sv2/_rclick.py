"""按屏幕坐标点击一次，然后读内存验证。用法: _rclick.py <x> <y> [left|right]"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import click_exec as ce  # noqa: E402
import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 34376


def snap(rd):
    st = rd.state()
    me, opp = st["players"][0], st["players"][1]
    return st, (f"PP={me['pp']}/{me['max_pp']} hand={len(me['hand'])} field={len(me['field'])} "
                f"life={me['life']} | opp field={len(opp['field'])} life={opp['life']} "
                f"ally_turn={st.get('is_ally_turn')}")


def main() -> int:
    x, y = int(sys.argv[1]), int(sys.argv[2])
    button = sys.argv[3] if len(sys.argv) > 3 else "right"
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)

    with R.LiveReader(PID) as rd:
        _, before = snap(rd)
        print(f"点击前 {before}")
        ce.ensure_foreground(hwnd)
        print(f"-- {button} 点击 ({x},{y})")
        ce.click_at(x, y, button=button, settle=1.6)
        time.sleep(1.5)
        st, after = snap(rd)
        print(f"点击后 {after}")
        if before == after:
            print("✗ 状态无变化")
        else:
            print("✓ 状态已变化")
        me = st["players"][0]
        for i, c in enumerate(me["hand"], 1):
            print(f"   #{i} {c['name']}({c['cost']}) {c.get('atk')}/{c.get('life')} uid={c['unique_id']}")
        for f in st["players"][0]["field"]:
            print(f"   [我] {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
