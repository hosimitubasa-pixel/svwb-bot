"""临时探针：打印当前手牌逐张估值，检查 _hand_card_value 的分辨力。

注意：_hand_card_value / _exp_output 吃的是「手牌条目」（只含 card_id + 内存身材），
不是 _cards() 里的 DB 条目 —— 它们内部用 _db(card) 靠 card_id 回查文本。
"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")

import read_battle_state as R
import turn_search as TS

st = R.LiveReader(34376).state()
g = TS.from_state(st)

p0 = st["players"][0]
print(f"T{p0['turn']}  PP {g.me.pp}/{p0['max_pp']}  EP {g.me.ep} SEP {g.me.sep}")
print(f"{'卡名':<28}{'费':>3} {'身材':>7} {'估值':>7} {'实验体':>5}  特征")
for c in g.me.hand:
    db = TS._db(c)
    v = TS._hand_card_value(c)
    ex = TS._exp_output(c)
    txt = TS.E.clean_text(db.get("text") or "")
    tags = []
    if "疾驰" in txt:
        tags.append(f"疾驰+{TS.WEIGHTS['hand_storm']:.0f}")
    if "抽" in txt:
        tags.append(f"抽牌+{TS.WEIGHTS['hand_draw']:.0f}")
    atk, life = db.get("atk"), db.get("life")
    stat = f"{atk}/{life}" if atk is not None else "法术"
    cost = c.get("cost", db.get("cost"))
    print(
        f"{str(c.get('name')):<28}{cost!s:>3} {stat:>7} {v:>7.1f} {ex:>5.1f}  {' '.join(tags)}"
    )

print(f"\n手牌总估值 = {sum(TS._hand_card_value(c) for c in g.me.hand):.1f}")
try:
    print("本回合可打脸(hand_face_damage, 按PP限制) =", TS.hand_face_damage(g.me.hand, g.me.pp))
except Exception as exc:
    print("hand_face_damage 失败:", exc)
try:
    print("face_reach(累计可打脸) =", TS.face_reach(g))
except Exception as exc:
    print("face_reach 失败:", exc)
