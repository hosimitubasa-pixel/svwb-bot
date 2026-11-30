"""扫巫师卡组里某张卡的投入情况。"""
import glob
import json
import os

TARGET = "10834110"  # 恩爱的大地·坦忒拉&拉缇卡
BASE = r"E:\dswork\cardbot\data\decks"

rows = []
for f in sorted(glob.glob(os.path.join(BASE, "svwb-巫师-*.json"))):
    d = json.load(open(f, encoding="utf-8"))
    hit = None
    for c in d.get("cards", []):
        if str(c.get("id")) == TARGET:
            hit = c
            break
    rows.append((os.path.basename(f), str(d.get("name"))[:24], hit))

for nm, name, hit in rows:
    if hit:
        print(f"{nm:<18} {name:<26} presence={hit.get('presence')!s:<6} "
              f"avg={hit.get('avgCount')!s:<6} count={hit.get('count')}")
    else:
        print(f"{nm:<18} {name:<26} --- 不带 ---")
print("巫师卡组总数", len(rows))
with_hit = sum(1 for _, _, h in rows if h)
print("带恩爱大地的", with_hit)
