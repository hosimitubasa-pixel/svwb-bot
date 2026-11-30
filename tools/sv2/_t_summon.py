"""离线验证：召唤建模 + 融合动作 + 实验体任务计数。

用的是最后那局 T9 的冻结状态（游戏已关，纯离线重放）。
"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import turn_search as T


def mkstate(hand, pp=9, exp_field=0):
    me = {
        "life": 16, "max_life": 20, "pp": pp, "ep": 0, "sep": 1,
        "hand": hand, "field": [], "deck_count": 26, "cemetery": 0,
        "rally": 0, "turn": 9,
    }
    opp = {
        "life": 10, "max_life": 10, "pp": 0, "ep": 0, "sep": 0,
        "hand": [], "field": [], "deck_count": 23, "cemetery": 0,
        "rally": 0, "turn": 9,
    }
    return {"players": [me, opp], "legal": {"play_cards": [], "fusion": []}}


SAFI = {
    "unique_id": 42, "card_id": 10934110, "cost": 7, "atk": 4, "life": 4,
    "card_type": 1, "name": "万术的罪人·赛菲",
}
UNEH = {
    "unique_id": 24, "card_id": 10933310, "cost": 5, "atk": 0, "life": 0,
    "card_type": 1, "name": "乌涅",
}

print("=" * 60)
print("1) 文本解析")
print("  赛菲 入场曲召唤:", T.summon_specs(SAFI))
print("  赛菲 融合召唤  :", T.fusion_specs(SAFI), "费用", T.fusion_cost(SAFI))
print("  乌涅 入场曲召唤:", T.summon_specs(UNEH), "融合费用", T.fusion_cost(UNEH))

print("=" * 60)
print("2) 出赛菲（9 费）→ 应召唤 2 个 2/2 突进")
g = T.from_state(mkstate([SAFI]))
mv = T.legal_moves(g)
print("  合法动作:", [(m["type"], m.get("name"), m.get("cost")) for m in mv])
g2 = T.apply(g, {"type": "play_card", "card_uid": 42})
print("  PP:", g.me.pp, "->", g2.me.pp)
for u in g2.me.field:
    print(f"  场上: {u.name} {u.atk}/{u.life} sneak={u.sneak} used={u.used} uid={u.uid}")
print("  实验体计数:", g2.me.experiments)

print("=" * 60)
print("3) 融合（先融合再出赛菲）")
g3 = T.apply(g, {"type": "fusion", "card_uid": 42})
print("  融合后 PP:", g3.me.pp, "实验体计数:", g3.me.experiments)
for u in g3.me.field:
    print(f"  场上: {u.name} {u.atk}/{u.life} sneak={u.sneak}")
g4 = T.apply(g3, {"type": "play_card", "card_uid": 42})
print("  再出赛菲后 PP:", g4.me.pp, "实验体计数:", g4.me.experiments,
      "场上总数:", len(g4.me.field))
for u in g4.me.field:
    print(f"  场上: {u.name} {u.atk}/{u.life}")

print("=" * 60)
print("4) 实验体任务：第 6 个起应为 5/5")
g5 = g
for i in range(6):
    g5 = T._summon(g5, T._EXPERIMENT_ID, 1)
    u = g5.me.field[-1]
    print(f"  第{i + 1}个: {u.atk}/{u.life}  累计={g5.me.experiments}")
print("  期望: 前5个 2/2，第6个 5/5")

print("=" * 60)
print("5) 突进的实验体入场当回合能否打脸（应不能）")
st6 = mkstate([])
st6["players"][0]["field"] = [
    {"unique_id": 901, "card_id": 10931110, "cost": 2, "atk": 2, "life": 2,
     "card_type": 1, "has_sneak": 1, "name": "沉溺的实验体"}
]
st6["players"][1]["field"] = [
    {"unique_id": 79, "card_id": 10002120, "cost": 7, "atk": 10, "life": 6,
     "card_type": 1, "name": "商队猛犸象"}
]
g6 = T.from_state(st6)
print("  动作:", [(m["type"], m.get("target_uid")) for m in T.legal_moves(g6)])
