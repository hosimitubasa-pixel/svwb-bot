"""在给定范围内扫描手牌点击坐标。"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import click_exec as ce  # noqa: E402
import read_battle_state as R  # noqa: E402

HWND = 0x2B3044E
PID = 34376


def snap(rd):
    st = rd.state()
    me = st["players"][0]
    return (me["pp"], len(me["hand"]), len(me["field"]))


def main() -> int:
    xs = [int(a) for a in sys.argv[1:]] or [2080, 2110, 2140, 2170]
    with R.LiveReader(PID) as rd:
        base = snap(rd)
        print("起始 PP=%s hand=%d field=%d" % base)
        ce.set_target(HWND)
        ce.ensure_foreground(HWND)
        time.sleep(0.3)
        for x in xs:
            ce.click_at(x, 1290, button="right")
            time.sleep(0.85)
            cur = snap(rd)
            hit = cur != base
            print("right (%d,1290) -> PP=%s hand=%d field=%d%s"
                  % (x, cur[0], cur[1], cur[2], "  **生效**" if hit else ""))
            if hit:
                print(">>> 命中 x=%d" % x)
                return 0
        print("本轮全部未生效")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
