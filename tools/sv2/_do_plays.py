"""手动执行一个回合的出牌序列，每步读内存验证。用法: _do_plays.py <uid> [<uid> ...]"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

PID = 34376


def snap(rd):
    st = rd.state()
    me, opp = st["players"][0], st["players"][1]
    return st, f"turn={me['turn']} PP={me['pp']}/{me['max_pp']} hand={len(me['hand'])} " \
               f"field={len(me['field'])} life={me['life']} | opp field={len(opp['field'])} life={opp['life']}"


def main() -> int:
    uids = [int(a) for a in sys.argv[1:]]
    if not uids:
        raise SystemExit("用法: _do_plays.py <uid> [...]")

    hwnd = ua.find_game_hwnd()
    lay = ua.load_layout()
    print(f"hwnd=0x{hwnd:X}")

    with R.LiveReader(PID) as rd:
        st, line = snap(rd)
        print(f"开始 {line}")

        for uid in uids:
            st, _ = snap(rd)
            hand = st["players"][0]["hand"]
            idx = next((i for i, c in enumerate(hand) if c["unique_id"] == uid), None)
            if idx is None:
                print(f"[skip] 手牌无 uid={uid}，现有 {[c['unique_id'] for c in hand]}")
                continue
            name = hand[idx].get("name") or uid
            before_hand = len(hand)
            print(f"\n-- 出牌 {name} (uid={uid}) 手牌#{idx}/{before_hand}")
            try:
                xy = ua.play_card(idx, before_hand, lay, hwnd=hwnd)
                print(f"   点击 {xy} (右键)")
            except Exception as exc:  # noqa: BLE001
                print(f"   !! 出牌失败: {exc}")
                continue
            time.sleep(1.8)
            st2, line = snap(rd)
            after_hand = len(st2["players"][0]["hand"])
            changed = (after_hand != before_hand) or (st2["players"][0]["pp"] != st["players"][0]["pp"])
            print(f"   状态 {line}  {'✓ 生效' if changed else '✗ 无变化'}")

        print("\n=== 回合末状态 ===")
        st, line = snap(rd)
        print(line)
        me = st["players"][0]
        for i, c in enumerate(me["hand"], 1):
            print(f"   #{i} {c['name']}({c['cost']}) uid={c['unique_id']}")
        for f in st["players"][1]["field"]:
            print(f"   [敌] {f['name']} {f['atk']}/{f['life']} guard={f.get('has_guard')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
