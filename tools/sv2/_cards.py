"""临时：按卡名从卡库打印效果文本。用完即删。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

DB = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")
NAMES = ["玛纳利亚魔弹", "沉溺的实验体", "泥尘巨像"]


def main() -> int:
    cards = json.loads(DB.read_text(encoding="utf-8-sig"))
    if isinstance(cards, dict):
        cards = cards.get("cards") or list(cards.values())
    for n in NAMES:
        hits = [c for c in cards if c.get("name") == n]
        if not hits:
            print(f"!! {n}: 卡库无此名")
            continue
        for c in hits[:3]:
            print(f"== {c['name']} id={c['id']} cost={c.get('cost')} "
                  f"atk={c.get('atk')} life={c.get('life')} type={c.get('typeId')} "
                  f"kw={c.get('keywords')}")
            txt = (c.get("text") or c.get("rawSkillText") or "").replace("\n", " / ")
            print(f"   {txt[:600]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
