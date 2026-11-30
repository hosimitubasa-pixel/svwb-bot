import ast
import pathlib
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
base = pathlib.Path(r"E:\dswork\cardbot\tools\sv2")

print("--- 语法检查")
for f in ("auto_play.py", "turn_search.py", "log_battle.py"):
    ast.parse((base / f).read_text(encoding="utf-8"))
    print(f"  {f} OK")

print("\n--- ExpTracker 三阶段")
import auto_play as ap
import turn_search as TS

tr = ap.ExpTracker()


def st_with(field_exp_uids, hand=None):
    return {
        "is_ally_turn": True,
        "is_turn_ended": False,
        "players": [
            {"unique_id": 1, "life": 16, "max_life": 20, "pp": 9, "max_pp": 9,
             "ep": 0, "sep": 1, "deck_count": 26,
             "hand": hand or [], "field": [
                 {"unique_id": u, "card_id": 10931110, "atk": 2, "life": 2,
                  "card_type": 1, "has_guard": False, "has_sneak": True,
                  "has_killer": False}
                 for u in field_exp_uids
             ] + [{"unique_id": 7, "card_id": 10934110, "atk": 4, "life": 4,
                   "card_type": 1, "has_guard": False, "has_sneak": False,
                   "has_killer": False}]},
            {"unique_id": 2, "life": 10, "max_life": 10, "pp": 0,
             "deck_count": 23, "hand": [], "field": []},
        ],
        "legal": {"play_cards": [], "fusion": []},
    }


# 1) 首帧：场上已有 2 张 -> 从 2 起算，不虚增
s = st_with([101, 102])
print(f"  首帧 场上2张 -> total={tr.update(s)}  写入={s['players'][0]['experiments']}")

# 2) 打出乌涅 -> 场上是 101,102,103 -> +1
s = st_with([101, 102, 103])
print(f"  召唤1张 -> total={tr.update(s)}")

# 3) 死了一张、又召唤两张新的 -> 只剩 103,104,105 -> +2
s = st_with([103, 104, 105])
print(f"  死1召2  -> total={tr.update(s)}")

# 4) 状态没变（同一帧重复读）-> 不增加
print(f"  重复读  -> total={tr.update(s)}")

# 5) 任务达成后继续 -> 6
s = st_with([103, 104, 105, 106])
print(f"  再来1张 -> total={tr.update(s)}")

print("\n--- experiments 传进 turn_search")
u = TS._to_side(s["players"][0], True)
print(f"  Side.experiments = {u.experiments}")
g = TS.from_state(s)
print(f"  from_state -> G.me.experiments = {g.me.experiments}")

# 场上已入场的实验体在 turn_search 里应视为已吃过任务加成。
# 当前实现不按 experiments 回算场上随从身材（内存读到的 atk/life 就是真值），只用于预估新召唤。
print("  内存里读到的 atk/life 已是真值，不需要回算；experiments 只影响新召唤的预估")

# 检查 legal_moves 里确实有 fusion
import log_battle as LB

acts = LB.build_actions(s)
print("\n--- build_actions:", [(a["id"], a["type"]) for a in acts])
