"""临时：结束回合并复核状态。用完即删。"""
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
    print(f"[{tag}] turn={me['turn']} ally={st['is_ally_turn']} me life {me['life']} "
          f"PP {me['pp']}/{me['max_pp']} hand{len(me['hand'])} field{len(me['field'])} | "
          f"opp life {opp['life']} field{len(opp['field'])}")
    for f in me["field"]:
        print(f"   我: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']}")
    for f in opp["field"]:
        print(f"   敌: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} "
              f"countdown={f.get('countdown')}")


def main() -> int:
    hwnd = ua.find_game_hwnd()
    lay = ua.load_layout(win_rect=ua.window_rect(hwnd))
    with R.LiveReader(PID) as rd:
        brief(rd.state(), "前")
        print("[end_turn]", lay["end_turn"]["xy"])
        ua.end_turn(lay, confirm=True)
        time.sleep(3.0)
        brief(rd.state(), "后")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
