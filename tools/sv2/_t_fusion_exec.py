import json
import pathlib
import sys

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
base = pathlib.Path(r"E:\dswork\cardbot\tools\sv2")

lay = json.loads((base / "ui_layout.json").read_text(encoding="utf-8"))
print("ui_layout.json 解析 OK，顶层键数:", len(lay))
print("detail.buttons:", list((lay.get("detail") or {}).get("buttons", {})))

import auto_play as ap

s = ap.Slots(lay, hwnd=0)
for name in ("fusion", "evolve", "super_evolve", "accelerate"):
    print(f"  detail_button({name}) -> {s.detail_button(name)}")

# 缺坐标时必须跳过，而不是乱点
print("\n融合执行（游戏已关，dry 应直接跳过）:")
import log_battle as lb

st = {
    "players": [
        {"unique_id": 1, "life": 16, "max_life": 20, "pp": 9, "max_pp": 9,
         "ep": 0, "sep": 1, "deck_count": 26, "cemetery": 0, "rally": 0,
         "hand": [{"unique_id": 42, "card_id": 10934110, "cost": 7, "atk": 4,
                   "life": 4, "card_type": 1, "name": "万术的罪人·赛菲"}],
         "field": []},
        {"unique_id": 2, "life": 10, "max_life": 10, "pp": 0, "ep": 0, "sep": 0,
         "deck_count": 23, "hand": [], "field": []},
    ],
    "legal": {"play_cards": [42], "fusion": [42]},
}
acts = lb.build_actions(st)
print("  build_actions 类型:", [a["type"] for a in acts])
fid = next((a["id"] for a in acts if a["type"] == "fusion"), None)
print("  融合动作 id:", fid)

actor = ap.Actor(lay, dry=True, hwnd=0)
ok = actor.run({"type": "fusion", "card_uid": 42}, st)
print("  run(fusion) 返回:", ok, "（False=缺坐标被安全跳过，符合预期）")
