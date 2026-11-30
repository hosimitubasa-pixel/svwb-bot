"""在运行中的模拟器后端里找一个手牌含「虹吸」卡的开局，取证线上载荷。

后端只序列化手牌与场面，所以要看某个关键字是否以卡面写法下发，必须真的
抽到那张卡。这里循环若干 seed 开局，命中即停，并把该局 state 落盘。

顺带复算：命中卡牌的 keywords 必须含 `虹吸` 且不含 `吸血`。
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

BASE = "http://127.0.0.1:8765"
OUT = Path(r"E:\dswork\cardbot\data\match_logs\diag_state.json")
SEEDS = [2065756676, 101, 7, 424242, 999, 20261017]
DRAIN_MARKERS = ("虹吸",)
NORMALIZED = ("吸血",)


def post(path: str, payload: dict) -> dict:
    request = urllib.request.Request(
        BASE + path,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def find_keyword_cards(state: dict, markers: tuple[str, ...]):
    hits = []

    def walk(node, path=""):
        if isinstance(node, dict):
            keywords = node.get("keywords")
            if isinstance(keywords, list) and node.get("card_id") is not None:
                if any(marker in keywords for marker in markers):
                    hits.append((path, node.get("card_id"), node.get("name"), keywords))
            for key, value in node.items():
                walk(value, f"{path}.{key}")
        elif isinstance(node, list):
            for index, value in enumerate(node):
                walk(value, f"{path}[{index}]")

    walk(state)
    return hits


def main() -> int:
    for seed in SEEDS:
        try:
            state = post("/api/new-match", {"seed": seed, "human_player": 0})
        except urllib.error.HTTPError as error:
            print(f"seed={seed} 开局失败: {error}")
            continue
        hits = find_keyword_cards(state, DRAIN_MARKERS)
        hand = [c.get("name") for c in (state.get("players") or [{}])[0].get("hand", [])]
        print(f"seed={seed} 手牌={hand} 虹吸命中={len(hits)}")
        if hits:
            OUT.write_text(
                json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            print(f"  命中并已落盘 -> {OUT}")
            for path, card_id, name, keywords in hits:
                print(f"  {card_id} {name} @ {path}")
                print(f"    keywords={keywords}")
            bad = find_keyword_cards(state, NORMALIZED)
            print(f"  归一化别名「吸血」出现次数={len(bad)}")
            return 0 if not bad else 1
    print("所有 seed 的手牌都没抽到虹吸卡；无法用开局取证。")
    return 2


if __name__ == "__main__":
    sys.exit(main())
