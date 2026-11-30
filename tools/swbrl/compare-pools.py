# 对比 SWB-RL 的卡池与本项目（官方 API）的卡池。
# 用途：确认 SWB-RL 的数据是否覆盖到最新卡包，以及它的规则能参考到哪一代为止。
import json
import sqlite3
import sys
from collections import Counter
from pathlib import Path

CARD_BOT = Path(__file__).resolve().parents[2]
SWBRL_DB = CARD_BOT / "data/cards/raw/swb-rl/src/data/cards.sqlite3"
MINE = CARD_BOT / "data/cards/sv-cards.json"

con = sqlite3.connect(SWBRL_DB)
con.row_factory = sqlite3.Row
tables = [
    r[0]
    for r in con.execute(
        "select name from sqlite_master where type='table' order by name"
    )
]
print("SWB-RL sqlite 表：", ", ".join(tables))

cols = [r["name"] for r in con.execute("pragma table_info(cards)")]
print("cards 列：", ", ".join(cols))
print()

rows = con.execute("select * from cards").fetchall()
print(f"SWB-RL cards 行数：{len(rows)}")

# 找出可能的卡包字段
set_col = next(
    (
        c
        for c in cols
        if c.lower() in ("card_set_id", "set_id", "setid", "expansion_id", "pack")
    ),
    None,
)
id_col = "card_id" if "card_id" in cols else cols[0]
print(f"用 id 列 = {id_col}, set 列 = {set_col}")
print()

their_ids = {str(r[id_col]) for r in rows}
their_sets = Counter()
if set_col:
    for r in rows:
        their_sets[str(r[set_col])] += 1
    print("SWB-RL 卡包分布（前 20）：")
    for s, n in their_sets.most_common(20):
        print(f"  {s:<10} {n:>5}")

mine = json.loads(MINE.read_text(encoding="utf-8"))
mine_cards = mine if isinstance(mine, list) else mine.get("cards", [])
my_ids = {str(c["id"]) for c in mine_cards}
my_sets = Counter(str(c.get("setId")) for c in mine_cards)

print()
print(f"本项目卡数：{len(my_ids)}   SWB-RL 卡数：{len(their_ids)}")
inter = my_ids & their_ids
print(f"共同 id：{len(inter)}")
print(f"仅本项目有：{len(my_ids - their_ids)}")
print(f"仅 SWB-RL 有：{len(their_ids - my_ids)}")

# 仅 SWB-RL 有的按前 5 位（卡包）归类 —— 说明它覆盖了哪些我没有的卡包
extra_pref = Counter(i[:5] for i in (their_ids - my_ids))
print()
print("仅 SWB-RL 有的卡，按 id 前 5 位分组：")
for p, n in extra_pref.most_common(20):
    print(f"  {p}  {n:>5}")

# 仅我有的按卡包分组
miss_pref = Counter(i[:5] for i in (my_ids - their_ids))
print()
print("仅本项目有的卡，按 id 前 5 位分组（即我的 setId 口径）：")
for p, n in miss_pref.most_common(20):
    name = next(
        (str(c.get("set")) for c in mine_cards if str(c["id"]).startswith(p)), "?"
    )
    print(f"  {p}  {n:>5}   {name}")
