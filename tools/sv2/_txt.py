"""打印指定卡的全部文本字段，用于确认抽取模式。"""
import json

cards = {str(c["id"]): c for c in json.load(
    open(r"E:\dswork\cardbot\data\cards\sv-cards.json", encoding="utf-8"))}

for cid in ["10834110", "10833310", "10133310", "10131110", "10931110", "10934110"]:
    c = cards.get(cid)
    if not c:
        print(f"{cid} 缺失")
        continue
    print("=" * 74)
    for k in ("id", "name", "cls", "type", "cost", "atk", "life",
              "text", "evoText", "superEvoText", "rawSkillText"):
        v = c.get(k)
        if v:
            print(f"{k}: {v}")
