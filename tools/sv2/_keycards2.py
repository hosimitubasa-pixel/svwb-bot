"""按天梯样本量分层，输出每套卡组的 key 卡及其伤害/门槛。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import opp_model as OM

DECKS = r"E:\dswork\cardbot\data\decks"
idx = json.load(open(os.path.join(DECKS, "_index.json"), encoding="utf-8"))
idx.sort(key=lambda d: -(d.get("sampleDecks") or 0))
total = sum(d.get("sampleDecks") or 0 for d in idx)


def tier_of(n: int) -> str:
    if n >= 40:
        return "T1"
    if n >= 20:
        return "T2"
    if n >= 8:
        return "T3"
    return "T4"


def deck_obj(fn: str) -> dict:
    return json.load(open(os.path.join(DECKS, fn), encoding="utf-8"))


for rank, d in enumerate(idx[:20], 1):
    deck = deck_obj(d["file"])
    db = OM._db()
    parts = []
    for cid in OM.key_cards(deck):
        card = db.get(cid) or {}
        kind, need = OM.gate_of(card)
        dmg = OM.damage_of(card)
        pres, cond = OM._copies_of(deck, cid)
        gate = f"{kind}{need}" if need else ""
        tag = f"{card.get('cost')}费"
        if dmg:
            tag += f" 打{dmg}"
        if gate:
            tag += f" {gate}"
        tag += f" ×{cond:.1f}"
        if pres < 0.95:
            tag += f" {pres * 100:.0f}%"
        parts.append(f"{card.get('name')}({tag})")
    print(f"\n#{rank} [{tier_of(d['sampleDecks'])}] {d['class']} · {d['archetype']}"
          f"  {d['sampleDecks']}局 {d['sampleDecks'] / total * 100:.1f}%")
    for p in parts:
        print(f"   {p}")
