"""全职业扫描「阈值型」key 卡：需要时间培养才达标的牌。

两类累积：
  A 增幅型 X   —— X = 该牌在手期间发生的增幅次数
  B 累计型  张数 —— 本局打出/进场的张数
"""
import json
import re

cards = {str(c["id"]): c for c in json.load(
    open(r"E:\dswork\cardbot\data\cards\sv-cards.json", encoding="utf-8"))}

PAT_X = re.compile(r"若X为(\d+)或以上")
PAT_BARE = re.compile(r"若为(\d+)或以上")
PAT_COUNT = re.compile(r"张数为(\d+)张或以上")
PAT_NUM = re.compile(r"(\d+)次或以上|(\d+)张或以上|(\d+)点或以上")

by_cls: dict[str, list] = {}
for cid, c in cards.items():
    parts = [c.get("text") or "", c.get("evoText") or "", c.get("superEvoText") or ""]
    t = "\n".join(p for p in parts if p)
    if not t:
        continue
    gates = []
    for m in PAT_X.finditer(t):
        gates.append(("X", int(m.group(1))))
    for m in PAT_BARE.finditer(t):
        gates.append(("X", int(m.group(1))))       # 「若为N或以上」承接前面的 X
    for m in PAT_COUNT.finditer(t):
        gates.append(("张", int(m.group(1))))
    if not gates:
        continue
    cls = c.get("cls") or "?"
    by_cls.setdefault(cls, []).append((cid, c, sorted(set(gates))))

for cls in sorted(by_cls):
    rows = by_cls[cls]
    print(f"\n===== {cls}  ({len(rows)} 张) =====")
    for cid, c, gates in rows:
        g = " ".join(f"{k}{n}" for k, n in gates)
        one = (c.get("text") or "").replace("\n", " ")[:64]
        print(f"{cid} {str(c.get('name'))[:20]:<22} {c.get('cost')}费 "
              f"{c.get('type'):<6} [{g}]")
        print(f"     {one}")
