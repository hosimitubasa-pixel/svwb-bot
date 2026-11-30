"""临时：按手牌序号出牌（默认右键直出），并读状态复核。用完即删。

用法：python _play2.py <1基手牌序号> [left|right] [落点x 落点y]
不给落点就走右键直出；给了落点则右键后左键点该点。
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import click_exec as ce  # noqa: E402
import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 4100
X0, STEP, CARD_Y = 578, 168, 1168


def brief(st: dict, tag: str) -> None:
    me, opp = st["players"][0], st["players"][1]
    print(f"[{tag}] PP {me['pp']}/{me['max_pp']} hand{len(me['hand'])} "
          f"field{len(me['field'])} life{me['life']} | opp life{opp['life']} "
          f"field{len(opp['field'])}")
    for f in me["field"]:
        print(f"   我: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']}")


def main() -> int:
    idx = int(sys.argv[1])
    button = sys.argv[2] if len(sys.argv) > 2 else "right"
    drop = (int(sys.argv[3]), int(sys.argv[4])) if len(sys.argv) > 4 else None
    hwnd = ua.find_game_hwnd()
    lay = ua.load_layout(win_rect=ua.window_rect(hwnd))
    left, top = lay["_resolved"]["window_rect"][0], lay["_resolved"]["window_rect"][1]
    with R.LiveReader(PID) as rd:
        st = rd.state()
        me = st["players"][0]
        n = len(me["hand"])
        if not 1 <= idx <= n:
            print(f"[err] 序号越界 1..{n}")
            return 1
        card = me["hand"][idx - 1]
        x = X0 + (idx - 1) * STEP
        brief(st, "前")
        print(f"[card] #{idx}/{n} {card['name']} cost={card['cost']} uid={card['unique_id']}")
        print(f"[click] rel=({x},{CARD_Y}) -> screen=({x + left},{CARD_Y + top}) {button}")
        ce.click_at(x + left, CARD_Y + top, button=button, settle=1.0)
        time.sleep(0.9)
        if drop is not None:
            print(f"[drop] rel={drop}")
            ce.click_at(drop[0] + left, drop[1] + top, button="left", settle=1.2)
            time.sleep(1.2)
        else:
            time.sleep(1.0)
        brief(rd.state(), "后")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
