"""抽出各职业的 key 卡候选：带 X 阈值 / 需要时间培养的终结牌。"""
import glob
import json
import os
import re

DECKS_DIR = r"E:\dswork\cardbot\data\decks"
CARDS = r"E:\dswork\cardbot\data\cards\sv-cards.json"

cards = {str(c["id"]): c for c in json.load(open(CARDS, encoding="utf-8"))}

print("=== 各巫师卡组的 signature 卡 ===")
sig_count: dict[str, int] = {}
for f in sorted(glob.glob(os.path.join(DECKS_DIR, "svwb-巫师-*.json"))):
    d = json.load(open(f, encoding="utf-8"))
    sig = d.get("signature") or []
    print(f"{os.path.basename(f)[:28]:<30} {d.get('name')[:18]:<20} {sig}")
    for s in sig:
        sig_count[s] = sig_count.get(s, 0) + 1

print("\n=== 按被列为 signature 的次数排序 ===")
for nm, n in sorted(sig_count.items(), key=lambda kv: -kv[1]):
    print(f"  {n}x  {nm}")

print("\n=== 巫师卡里带 X 阈值 / X 成长的牌 ===")
pat_gate = re.compile(r"X[≥>]=?\s*\d+|若X|X为")
for cid, c in cards.items():
    if c.get("cls") != "巫师":
        continue
    t = (c.get("text") or "") + "\n" + (c.get("evoText") or "")
    if not pat_gate.search(t):
        continue
    if "魔力增幅" not in t:
        continue
    gates = pat_gate.findall(t)
    body = t.replace("\n", " ")[:110]
    print(f"{cid} {str(c.get('name'))[:22]:<24} {c.get('cost')}费 {c.get('atk')}/{c.get('life')}  "
          f"[{','.join(gates)}]")
    print(f"      {body}")
