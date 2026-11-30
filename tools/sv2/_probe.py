"""临时探针：按分数全量排序终局，检查突进解场线是否被枚举出来。"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")

import read_battle_state as R
import turn_search as TS
import turn_endings as TE

st = R.LiveReader(34376).state()
g = TS.from_state(st)
ends, nodes, trunc = TE.enumerate_endings(g, node_cap=200_000, depth_cap=14)
print(f"nodes={nodes} endings={len(ends)} truncated={trunc}")

rows = sorted(ends.values(), key=lambda t: -t[0])
for i, (sc, plan, gg) in enumerate(rows[:16], 1):
    opp_atk = sum(u.atk for u in gg.opp.field if u.is_follower)
    my_atk = sum(u.atk for u in gg.me.field if u.is_follower)
    print(
        f"[{i:02d}] {sc:9.1f} 敌{gg.opp.life}血 敌场攻{opp_atk} 我场攻{my_atk}"
        f" | {TS.describe_plan(plan)}"
    )

print("\n=== 含『打出 心醉的研究者』且之后有攻击的线 ===")
n = 0
for sc, plan, gg in rows:
    txt = TS.describe_plan(plan)
    if "心醉" not in txt:
        continue
    idx = txt.find("心醉")
    if "攻随从" not in txt[idx:] and "打脸" not in txt[idx:]:
        continue
    n += 1
    if n <= 12:
        print(f"  {sc:9.1f} | {txt}")
print(f"  共 {n} 条")
