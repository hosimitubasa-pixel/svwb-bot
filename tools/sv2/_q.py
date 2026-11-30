"""临时：打印手牌各张的 card_id + 数据库效果文本。用完即删。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")

import grab_window as gw  # noqa: E402
import read_battle_state as R  # noqa: E402
import ui_act as ua  # noqa: E402

DB = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")

raw = json.loads(DB.read_text(encoding="utf-8-sig"))
cards = raw.get("cards") if isinstance(raw, dict) else raw
if isinstance(cards, dict):
    cards = list(cards.values())
BY_ID = {str(c.get("id")): c for c in cards}

hwnd = ua.find_game_hwnd()
with R.LiveReader(gw.window_pid(hwnd)) as r:
    st = r.state()

me = st["players"][0]
print("legal:", json.dumps(st.get("legal", {}), ensure_ascii=False)[:400])
for c in me["hand"]:
    cid = str(c.get("card_id"))
    card = BY_ID.get(cid, {})
    txt = (card.get("text") or "").replace("\n", " / ")
    print(f"uid={c['unique_id']} cid={cid} {c['name']}({c['cost']}) {c['atk']}/{c['life']} type={c.get('card_type')}")
    print(f"    {txt[:260]}")
