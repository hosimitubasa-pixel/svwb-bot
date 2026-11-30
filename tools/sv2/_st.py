"""临时：打印当前对局摘要（不看截图，只看内存状态）。用完即删。"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import log_battle as LB  # noqa: E402
import read_battle_state as R  # noqa: E402

def find_pid() -> int:
    """自动定位游戏 PID：名字带「影之诗」且加载了 GameAssembly.dll 的进程。"""
    import psutil

    cands = []
    for p in psutil.process_iter(["pid", "name"]):
        n = (p.info.get("name") or "").lower()
        if "影之诗" in n or "shadowverse" in n:
            try:
                if any("gameassembly" in (m.path or "").lower() for m in p.memory_maps()):
                    cands.append(p.info["pid"])
            except Exception:
                pass
    if not cands:
        raise SystemExit("未找到影之诗游戏进程（需加载 GameAssembly.dll）")
    return cands[0]


def main() -> int:
    pid = int(sys.argv[1]) if len(sys.argv) > 1 else find_pid()
    print(f"# pid={pid}")
    with R.LiveReader(pid) as rd:
        st = rd.state()
    me, opp = st["players"][0], st["players"][1]
    print(f"turn={me['turn']} ally_turn={st['is_ally_turn']} ended={st['is_turn_ended']}")
    print(f"me  life {me['life']}/{me['max_life']} PP {me['pp']}/{me['max_pp']} "
          f"EP {me['ep']}/{me['max_ep']} SEP {me['sep']}/{me['max_sep']} "
          f"hand{len(me['hand'])} field{len(me['field'])} deck{me['deck_count']}")
    print(f"opp life {opp['life']}/{opp['max_life']} hand{len(opp['hand'])} "
          f"field{len(opp['field'])} deck{opp['deck_count']}")
    print("-- 我方场地")
    for f in me["field"]:
        print(f"   {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} "
              f"evo={f.get('evolve_state')} sneak={f.get('has_sneak')} "
              f"guard={f.get('has_guard')} limit={f.get('attack_limit')}")
    print("-- 敌方场地")
    for f in opp["field"]:
        print(f"   {f['name']} {f['atk']}/{f['life']} uid={f['unique_id']} "
              f"guard={f.get('has_guard')} countdown={f.get('countdown')}")
    print("-- 我方手牌")
    for i, c in enumerate(me["hand"], 1):
        tag = ""
        if c.get("atk") or c.get("life"):
            tag = f" {c['atk']}/{c['life']}"
        print(f"   #{i} {c['name']}({c['cost']}){tag} uid={c['unique_id']} "
              f"type={c.get('card_type')}")
    nz = {k: v for k, v in st["legal"].items() if v}
    print("-- legal(非空)")
    for k, v in nz.items():
        print(f"   {k}: {v}")
    print("-- actions")
    for a in LB.build_actions(st):
        print(f"   {a['id']} {a['type']} {a.get('card_name') or a.get('attacker_name') or ''}"
              f"{a.get('target_name') or ''}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
