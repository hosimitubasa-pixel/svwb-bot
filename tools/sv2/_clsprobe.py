import ast
import collections
import json
import pathlib

p = pathlib.Path(__file__).with_name("read_battle_state.py")
ast.parse(p.read_text(encoding="utf-8"))
print("read_battle_state.py ast OK")

d = json.load(open(r"E:\dswork\cardbot\data\cards\sv-cards.json", encoding="utf-8"))
print("cls 分布:", collections.Counter(c.get("cls") for c in d))
print("type 分布:", collections.Counter(c.get("type") for c in d))
