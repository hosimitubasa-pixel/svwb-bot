"""列出 skill_texts 里出现的全部标记语法，用于决定清洗规则。"""

from __future__ import annotations

import collections
import re
import sqlite3
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "data" / "cards" / "raw" / "swb-rl" / "src"
DB = SRC / "data" / "cards.sqlite3"

if not DB.exists():
    sys.exit(f"找不到数据库: {DB}")

with sqlite3.connect(DB) as conn:
    rows = conn.execute("SELECT card_id, text FROM skill_texts").fetchall()

print(f"技能文本条目: {len(rows)}")

tag_counter: collections.Counter[str] = collections.Counter()
for _, text in rows:
    for tag in re.findall(r"<[^>]*>", text or ""):
        # 归一化：把具体数值抹掉，只看标记种类
        normalized = re.sub(r"\d+", "N", tag)
        tag_counter[normalized] += 1

for tag, count in tag_counter.most_common(40):
    print(f"{count:6}  {tag}")

# 这些卡是否有文本
cards_with_text = len({cid for cid, t in rows if (t or "").strip()})
cards_total = None
with sqlite3.connect(DB) as conn:
    cards_total = conn.execute("SELECT COUNT(*) FROM cards").fetchone()[0]
print(f"\n有技能文本的卡: {cards_with_text} / 全部 {cards_total}")
