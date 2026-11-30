"""临时：出一张指定的牌，并对比点前后状态。用完即删。

用法：python _play.py <hand_uid>
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import auto_play as AP  # noqa: E402
import log_battle as LB  # noqa: E402
import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 4100


def brief(st: dict, tag: str) -> None:
    me, opp = st["players"][0], st["players"][1]
    print(f"[{tag}] PP {me['pp']}/{me['max_pp']} hand{len(me['hand'])} "
          f"field{len(me['field'])} life{me['life']} | opp life{opp['life']} "
          f"opp_field{len(opp['field'])}")
    for f in me["field"]:
        print(f"   我方场面: {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} "
              f"evo={f.get('evolve_state')} sneak={f.get('has_sneak')} "
              f"atk_limit={f.get('attack_limit')}")


def main() -> int:
    uid = int(sys.argv[1])
    hwnd = ua.find_game_hwnd()
    lay = ua.load_layout(win_rect=ua.window_rect(hwnd))
    with R.LiveReader(PID) as rd:
        st = rd.state()
        brief(st, "前")
        acts = LB.build_actions(st)
        act = next((a for a in acts
                    if a["type"] == "play_card" and a.get("card_uid") == uid), None)
        if act is None:
            print("!! 没有这个出牌动作；可选 uid:", [a.get("card_uid") for a in acts])
            return 1
        actor = AP.Actor(lay, dry=False, hwnd=hwnd)
        ok = actor.run(act, st)
        print("[run]", ok)
        time.sleep(1.8)
        brief(rd.state(), "后")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
