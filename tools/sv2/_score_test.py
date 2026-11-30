"""离线验证：新加的「质」维度是否真的改变了评分。

构造局面不碰游戏进程，纯 dataclass。
"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")

import turn_search as TS


def U(atk, life, uid=1, **kw):
    return TS.U(uid=uid, card_id=0, name="测试", atk=atk, life=life,
                max_life=life, **kw)


def side(field=(), hand=(), pp=4, life=20, ep=0, sep=0):
    return TS.Side(life=life, max_life=20, field=tuple(field),
                   hand=tuple(hand), pp=pp, ep=ep, sep=sep)


def show(tag, me, opp):
    g = TS.G(me=me, opp=opp)
    return tag, TS.evaluate(g), TS.face_reach(g)


print("=" * 68)
print("T1 守护挡斩杀：我 2 攻疾驰随从，对面 3 血")
a = show("无守护", side(field=[U(2, 2, storm=True)]), side(life=3))
b = show("有 0/2 守护", side(field=[U(2, 2, storm=True)]),
         side(life=3, field=[U(0, 2, uid=9, guard=True)]))
for tag, score, reach in (a, b):
    print(f"  {tag:<12} face_reach={reach:>3}  score={score:>10.1f}")
print(f"  分差 = {a[1] - b[1]:>8.1f}   （期望≈two_turn_lethal=3000）")

print("=" * 68)
print("T2 血量：3/1 vs 3/3")
a = show("3/1", side(field=[U(3, 1)]), side())
b = show("3/3", side(field=[U(3, 3)]), side())
print(f"  3/1 score={a[1]:>10.1f}")
print(f"  3/3 score={b[1]:>10.1f}")
print(f"  分差 = {b[1] - a[1]:>8.1f}   （期望=2点血×board_life 8=16）")

print("=" * 68)
print("T3 必杀：1/1 白板 vs 1/1 必杀")
a = show("白板", side(field=[U(1, 1)]), side())
b = show("必杀", side(field=[U(1, 1, killer=True)]), side())
print(f"  分差 = {b[1] - a[1]:>8.1f}   （期望=killer 55）")

print("=" * 68)
print("T4 敌方守护：1/1 vs 1/1 守护")
a = show("无守护", side(), side(field=[U(1, 1, uid=9)]))
b = show("有守护", side(), side(field=[U(1, 1, uid=9, guard=True)]))
print(f"  分差 = {b[1] - a[1]:>8.1f}   （期望=opp_guard -110）")

print("=" * 68)
print("T5 我方吸血/潜伏")
for tag, kw in (("白板", {}), ("吸血", {"drain": True}), ("潜伏", {"sneak": True})):
    _, score, _ = show(tag, side(field=[U(1, 1, **kw)]), side())
    print(f"  {tag:<6} score={score:>10.1f}")
