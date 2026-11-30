"""列出 warchess-classes.json 中 battle/player 相关类。"""
import json
import sys

PATH = r"E:\dswork\cardbot\data\sv2\warchess-classes.json"
KEYS = ("Battle", "Player", "Leader", "Unit", "Minion", "Hand", "Card")

with open(PATH, encoding="utf-8") as fh:
    data = json.load(fh)

print("total classes:", len(data))
print()
for h in data:
    name = h["name"]
    if any(k in name for k in KEYS):
        print(f"{name:55s} {len(h['fields']):3d} fields")
        if h["fields"]:
            for f in h["fields"][:6]:
                print("      " + f)
