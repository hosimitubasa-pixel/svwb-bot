"""评分回归：斩杀线预判（face_reach / 对手下回合威胁）必须真的把手牌算进去。

这些断言锁的是**行为**而不是具体数字：权重怎么调都行，只要下面这些方向不变。

跑法：.tools\\python\\python.exe tools\\sv2\\_score_decisions.py
"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")

import effects as E  # noqa: E402
import turn_search as TS  # noqa: E402

fails: list[str] = []


def check(cond, msg):
    print(("  ✓ " if cond else "  ✗ ") + msg)
    if not cond:
        fails.append(msg)


def U(atk, life, uid=1, **kw):
    return TS.U(uid=uid, card_id=kw.pop("card_id", 0), name="测试",
                atk=atk, life=life, max_life=life, **kw)


def side(field=(), hand=(), pp=0, life=20, ep=0, sep=0):
    return TS.Side(life=life, max_life=20, field=tuple(field),
                   hand=tuple(hand), pp=pp, ep=ep, sep=sep)


def G(me, opp):
    return TS.G(me=me, opp=opp)


def _plain_storm():
    """从卡库挑一张「自带疾驰、入场曲不打脸」的随从，避免和法术直伤混淆。"""
    for cid, c in E.load_cards().items():
        if int(c.get("typeId") or 0) != 1:
            continue
        if "疾驰" not in (c.get("keywords") or []):
            continue
        if any(fx.target in TS._FACE_TARGETS for fx in E.effects_of(int(cid))):
            continue
        if int(c.get("atk") or 0) <= 0:
            continue
        return int(cid), c
    return None, None


print("=" * 70)
print("D1 手牌里的疾驰随从必须进 face_reach（否则这回合就能斩也看不见）")
cid, c = _plain_storm()
check(cid is not None, "卡库里能找到「自带疾驰、入场曲不打脸」的随从")
if cid is not None:
    cost, atk = int(c["cost"]), int(c["atk"])
    hand = ({"card_id": cid, "cost": cost, "card_type": 1, "atk": atk},)
    g = G(side(hand=hand, pp=cost), side(life=20))
    check(TS.face_reach(g) == atk,
          f"7 费 6/6 这类疾驰件打出的伤害要算进两回合斩杀线（{c.get('name')} 期望 {atk}）")

    # 场上没位置就落不下来，这部分伤害不该算。
    full = G(side(field=[U(0, 1, uid=i) for i in range(TS.BOARD_MAX)],
                  hand=hand, pp=cost), side(life=20))
    check(TS.face_reach(full) == 0, "场上满 5 只时，手牌疾驰随从落地不了，不算进斩杀线")

print("=" * 70)
print("D2 可以攻击多次的随从，两回合输出按次数算")
multi_id = None
for k, v in E.load_cards().items():
    if int(v.get("typeId") or 0) != 1:
        continue
    times = TS.attack_times(int(k))
    if times > 1 and int(v.get("atk") or 0) > 0:
        multi_id = int(k)
        multi_atk = int(v["atk"])
        multi_times = times
        multi_name = v.get("name")
        break
check(multi_id is not None, "卡库里能找到「可以攻击 2 次以上」的随从")
if multi_id is not None:
    u = U(multi_atk, 5, uid=1, card_id=multi_id, max_attacks=multi_times)
    g = G(side(field=[u]), side(life=20))
    check(TS.face_reach(g) == multi_atk * multi_times * 2,
          f"{multi_name} 单回合 {multi_atk}攻×{multi_times}次，两回合 {multi_atk * multi_times * 2} 点")

print("=" * 70)
print("D3 对手下回合会多抽 1 张，手牌威胁要按「手牌数 + 1」估")
# 我 7 血：对手 3 张手牌时威胁 6（不抽牌）< 7 → 会误判「他斩不了我」；
# 按 4 张算（3+1）威胁 8 ≥ 7 → 正确判成危险，不许再抢脸。
# 对面 8 血正好在「我 4/4 疾驰两回合 8 点」的斩杀线上。
g2 = G(side(field=[U(4, 4, storm=True)], life=7), side(life=8, hand=[{}, {}]))
g3 = G(side(field=[U(4, 4, storm=True)], life=7), side(life=8, hand=[{}, {}, {}]))
gap = TS.evaluate(g2) - TS.evaluate(g3)
check(gap > 1000,
      f"手牌 2→3 张跨过对手斩杀线时，评分必须出现「两回合斩杀不再成立」的落差（实测 {gap:.0f}）")

print("=" * 70)
print("D4 守护仍然挡住斩杀线（回归：不能因为修了疾驰就把墙漏了）")
a = G(side(field=[U(2, 2, storm=True)]), side(life=3))
b = G(side(field=[U(2, 2, storm=True)]), side(life=3, field=[U(0, 2, uid=9, guard=True)]))
check(TS.face_reach(a) == 4 and TS.face_reach(b) == 2,
      f"2 攻疾驰两回合 4 点；对面 0/2 守护时只剩 2 点越过（实测 {TS.face_reach(a)}/{TS.face_reach(b)}）")
check(TS.evaluate(a) - TS.evaluate(b) > 1000, "站着守护就不该拿到两回合斩杀奖励")

print("=" * 70)
if fails:
    print(f"失败 {len(fails)} 项")
    for f in fails:
        print("  - " + f)
    sys.exit(1)
print("全部通过")
