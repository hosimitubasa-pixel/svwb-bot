"""点击结束回合，然后轮询等待回到我方回合。用法: _end_turn_wait.py [超时秒]"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import click_exec as ce  # noqa: E402
import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 34376
# ui_layout.end_turn.xy = [2249,610]（窗口） → 屏幕 +(31,36)
END_XY_WINDOW = (2249, 610)


def line_of(st) -> str:
    me, opp = st["players"][0], st["players"][1]
    return (f"turn={me['turn']} ally_turn={st.get('is_ally_turn')} ended={st.get('is_turn_ended')} "
            f"PP={me['pp']}/{me['max_pp']} hand={len(me['hand'])} field={len(me['field'])} "
            f"life={me['life']} EP={me.get('ep')} SEP={me.get('sep')} | opp life={opp['life']} "
            f"hand={len(opp['hand'])} field={len(opp['field'])}")


def main() -> int:
    timeout = float(sys.argv[1]) if len(sys.argv) > 1 else 90.0
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)
    lay = ua.load_layout()
    sx, sy = END_XY_WINDOW[0] + 31, END_XY_WINDOW[1] + 36

    with R.LiveReader(PID) as rd:
        st = rd.state()
        print(f"点击前 {line_of(st)}")
        if not st.get("is_ally_turn"):
            print("!! 不是我方回合，放弃")
            return 1
        ce.ensure_foreground(hwnd)
        print(f"-- 左键结束回合 ({sx},{sy})")
        ce.click_at(sx, sy, button="left", settle=1.2)

        t0 = time.time()
        prev = st
        while time.time() - t0 < timeout:
            time.sleep(1.0)
            st = rd.state()
            if st.get("is_ally_turn") and st["players"][0]["turn"] != prev["players"][0]["turn"]:
                print(f"[ok] 回到我方回合，耗时 {time.time()-t0:.1f}s")
                break
            if int(time.time() - t0) % 5 == 0:
                print(f"   ... {line_of(st)}")
        else:
            print("[warn] 超时")

        print(f"\n=== 新回合 {line_of(st)} ===")
        me, opp = st["players"][0], st["players"][1]
        print("-- 我方手牌 --")
        for i, c in enumerate(me["hand"], 1):
            print(f"   #{i} {c['name']}({c['cost']}) {c['atk']}/{c['life']} uid={c['unique_id']} type={c.get('card_type')}")
        print("-- 我方场面 --")
        for f in me["field"]:
            print(f"   {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} guard={f.get('has_guard')}")
        print("-- 敌方场面 --")
        for f in opp["field"]:
            print(f"   {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} guard={f.get('has_guard')} cd={f.get('countdown')}")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
