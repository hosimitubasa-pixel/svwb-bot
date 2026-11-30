"""临时：打印当前手牌明细 + 合法动作，供手动决策。用完即删。"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import log_battle as LB  # noqa: E402
import read_battle_state as R  # noqa: E402

PID = 4100


def main() -> int:
    with R.LiveReader(PID) as rd:
        st = rd.state()

    me, opp = st["players"][0], st["players"][1]
    print(f"== 我方 T{me['turn']} life={me['life']} PP={me['pp']}/{me['max_pp']} "
          f"EP={me['ep']}/{me['max_ep']} SEP={me['sep']}/{me['max_sep']} evo_count={me['evolve_count']}")
    print("-- 手牌")
    for i, c in enumerate(me["hand"], 1):
        print(f"  #{i} {c['name']}({c['cost']}) {c['atk']}/{c['life']} type={c['card_type']}"
              f" sb={c.get('spell_boost')} uid={c['unique_id']}")
    print("-- 我方场面")
    for f in me["field"]:
        print(f"  {f['name']} {f['atk']}/{f['life']} evo={f.get('evolve_state')} uid={f['unique_id']}")
    print(f"-- 对方 life={opp['life']} 场面")
    for f in opp["field"]:
        print(f"  {f['name']} {f['atk']}/{f['life']} guard={f.get('has_guard')} uid={f['unique_id']}")

    lg = st["legal"]
    print("-- legal（非空项）")
    for k, v in lg.items():
        if v:
            print(f"  {k}: {v}")
    print("-- actions")
    for a in LB.build_actions(st):
        print(f"  {a['id']} {a['type']} {({k: v for k, v in a.items() if k not in ('id', 'type')})}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
