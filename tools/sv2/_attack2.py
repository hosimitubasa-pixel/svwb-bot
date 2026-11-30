"""临时：从 rel 点拖到 rel 点（随从攻击），并读状态复核。用完即删。

用法：python _attack2.py x1 y1 x2 y2
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 4100


def brief(st: dict, tag: str) -> None:
    me, opp = st["players"][0], st["players"][1]
    print(f"[{tag}] turn={me['turn']} me life {me['life']} PP {me['pp']}/{me['max_pp']} "
          f"hand{len(me['hand'])} field{len(me['field'])} | opp life {opp['life']} "
          f"field{len(opp['field'])}")
    for f in me["field"]:
        print(f"   我: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']}")
    for f in opp["field"]:
        print(f"   敌: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']}")


def main() -> int:
    x1, y1, x2, y2 = (int(v) for v in sys.argv[1:5])
    hwnd = ua.find_game_hwnd()
    lay = ua.load_layout(win_rect=ua.window_rect(hwnd))
    with R.LiveReader(PID) as rd:
        brief(rd.state(), "前")
        print(f"[attack] ({x1},{y1}) -> ({x2},{y2})")
        ua.attack((x1, y1), (x2, y2), lay)
        time.sleep(2.2)
        brief(rd.state(), "后")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
