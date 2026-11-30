"""离线验证：让搜索自行解最后一局的 T9 局面（对手 10/6 猛犸象 + 两只 1/1）。"""
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import turn_search as T

SAFI = {"unique_id": 42, "card_id": 10934110, "cost": 7, "atk": 4, "life": 4,
        "card_type": 1, "name": "万术的罪人·赛菲"}
UNEH = {"unique_id": 24, "card_id": 10933310, "cost": 5, "atk": 0, "life": 0,
        "card_type": 1, "name": "乌涅"}
MAJESTIC = {"unique_id": 38, "card_id": 10002120, "cost": 7, "atk": 10, "life": 10,
            "card_type": 1, "name": "商队猛犸象"}
MUMEI = {"unique_id": 44, "card_id": 10012110, "cost": 2, "atk": 1, "life": 1,
         "card_type": 1, "name": "冒险精灵·小梅"}
TAMER = {"unique_id": 58, "card_id": 10011110, "cost": 2, "atk": 1, "life": 1,
         "card_type": 1, "name": "妖精驯服者"}
GARDEN = {"unique_id": 64, "card_id": 10011210, "cost": 3, "atk": 0, "life": 0,
          "card_type": 2, "countdown": 1, "name": "缭乱之庭"}

st = {
    "players": [
        {"life": 16, "max_life": 20, "pp": 9, "max_pp": 9, "ep": 0, "sep": 1,
         "hand": [SAFI, UNEH, MAJESTIC], "field": [], "deck_count": 26,
         "cemetery": 0, "rally": 0, "turn": 9},
        {"life": 10, "max_life": 10, "pp": 0, "ep": 0, "sep": 0,
         "hand": [{"unique_id": 200 + k, "card_id": 10012110, "cost": 2,
                   "atk": 1, "life": 1, "card_type": 1, "name": f"手牌{k + 1}"}
                  for k in range(4)],
         "field": [GARDEN, MUMEI, MAJESTIC, TAMER], "deck_count": 23,
         "cemetery": 0, "rally": 0, "turn": 9},
    ],
    "legal": {"play_cards": [42, 24, 38], "fusion": [42],
              "evolve": [42], "super_evolve": [42]},
}

g = T.from_state(st)
print("我方:", g.me.pp, "PP", g.me.sep, "SEP  手牌", len(g.me.hand))
print("敌方场面:", [(u.name, u.atk, u.life, u.uid) for u in g.opp.field])
print("起始分:", round(T.evaluate(g)))

print("\n合法动作:", [(m["type"], m.get("name")) for m in T.legal_moves(g)])

score, plan = T.search(g, verbose=False)
print(f"\n最优分 {score:.0f}")
print("计划:", T.describe_plan(plan))

cur = g
for m in plan:
    cur = T.apply(cur, m)
    if cur is None:
        print("!! 计划不可执行", m)
        break
else:
    print("\n执行后:")
    print("  我方 PP:", cur.me.pp, "SEP:", cur.me.sep, "生命:", cur.me.life)
    print("  我方场面:", [(u.name, f"{u.atk}/{u.life}", "ev" if u.evolved else "",
                          "已动" if u.used else "可动") for u in cur.me.field])
    print("  敌方生命:", cur.opp.life, " 敌方场面:",
          [(u.name, f"{u.atk}/{u.life}") for u in cur.opp.field])
    print("  实验体累计:", cur.me.experiments)
