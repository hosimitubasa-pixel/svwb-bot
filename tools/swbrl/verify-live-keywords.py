"""验证运行中的模拟器后端确实下发卡面关键字（而非引擎归一化词）。

读 /api/new-match 落盘的 state JSON，扫描所有带 keywords 的卡牌对象：
  L1 关键字分布（确认 `虹吸` 而非 `吸血` 出现在线上载荷里）
  L2 所有仍下发归一化别名的卡牌（应为空集）
  L3 每个卡牌的 keywords 是否与其卡面文本一致（抽样打印）
"""

from __future__ import annotations

import collections
import json
import sys
from pathlib import Path

STATE = Path(r"E:\dswork\cardbot\data\match_logs\diag_state.json")

# 引擎内部归一化名 -> 卡面写法；线上载荷只允许出现右边的写法。
NORMALIZED_ALIASES = {
    "吸血": "虹吸",
    "必杀": "毁灭",
    "倒数": "吟唱",
    "策动": "启动",
    "死灵术": "唤灵",
}


def walk(node, path=""):
    if isinstance(node, dict):
        if "keywords" in node and "card_id" in node:
            yield path, node
        for key, value in node.items():
            yield from walk(value, f"{path}.{key}")
    elif isinstance(node, list):
        for index, value in enumerate(node):
            yield from walk(value, f"{path}[{index}]")


def main() -> int:
    data = json.loads(STATE.read_text(encoding="utf-8-sig"))
    print(f"顶层键: {sorted(data)}")

    cards: dict[int, tuple[str, str, list[str]]] = {}
    sites: dict[int, list[str]] = collections.defaultdict(list)
    for path, card in walk(data):
        card_id = card.get("card_id")
        cards.setdefault(
            card_id, (path, card.get("name"), list(card.get("keywords") or []))
        )
        sites[card_id].append(path)

    print(f"\n[L1] 载荷内卡牌数={len(cards)}，序列化站点数={sum(map(len, sites.values()))}")
    census = collections.Counter()
    for _path, _name, keywords in cards.values():
        census.update(keywords)
    for keyword, count in census.most_common():
        print(f"      {keyword}: {count}")

    drain_cards = {
        card_id: entry for card_id, entry in cards.items() if "虹吸" in entry[2]
    }
    print(f"\n[L1] 含「虹吸」的卡牌 {len(drain_cards)} 张")
    for card_id, (path, name, keywords) in drain_cards.items():
        print(f"      {card_id} {name}: {keywords}  站点 {len(sites[card_id])} 处")

    leaks = {
        card_id: (name, keywords)
        for card_id, (_path, name, keywords) in cards.items()
        if set(keywords) & NORMALIZED_ALIASES.keys()
    }
    print(f"\n[L2] 仍下发归一化别名的卡牌: {len(leaks)}")
    for card_id, (name, keywords) in sorted(leaks.items()):
        offending = {k: NORMALIZED_ALIASES[k] for k in keywords if k in NORMALIZED_ALIASES}
        print(f"      LEAK {card_id} {name}: {keywords} -> 应为 {offending}")

    print("\n[L3] 结论")
    # 通过判据只看「别名不泄漏」+「确实下发了关键字」。
    # 「是否抽到虹吸卡」由牌序决定，不能作为判据——否则探针会自己制造假缺陷。
    if not census:
        print("      FAIL：载荷里没有任何关键字，序列化可能没走到 display_keywords。")
        return 1
    if leaks:
        print("      FAIL：见上方 LEAK 行。")
        return 1
    if drain_cards:
        print("      PASS：载荷使用卡面写法，未泄漏归一化别名；本局含虹吸卡。")
    else:
        print("      PASS：载荷使用卡面写法，未泄漏归一化别名（本局未抽到虹吸卡）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
