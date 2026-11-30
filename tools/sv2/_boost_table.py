"""从卡牌文本构建「魔力增幅贡献」表。

X（对手的增幅次数）不应该只数法术。规则上：
  - 施放法术 → 手牌中所有带【魔力增幅时】的卡 +1（基础贡献，任何法术都有）
  - 但随从/护符的入场曲、进化时、谢幕曲、攻击时、交战时、回合结束时
    也会「使自己的所有手牌发动 N 次魔力增幅」，这部分按卡牌文本变化

所以
  X = 打出的法术张数 + Σ(打出的每张牌实际触发的增幅贡献)

注意两个坑：
  1. 进化时的文本在独立的 `evoText` 字段，不在 `text` 里
  2. 「自己的回合结束时，使自己的所有手牌发动X次魔力增幅。X为本随从的攻击力」
     的 N 是动态的，这里记为 -1，由调用方按当时攻击力填
"""
from __future__ import annotations

import json
import re
import sys

CARDS = r"E:\dswork\cardbot\data\cards\sv-cards.json"

PAT_ALL = re.compile(r"使自己的所有手牌发动(\d+)次魔力增幅")
PAT_ONE = re.compile(r"使其发动(\d+)次魔力增幅")
PAT_X = re.compile(r"使自己的所有手牌发动X次魔力增幅")

TRIGGERS = [
    ("入场曲", "entry"),
    ("超进化时", "super_evolve"),
    ("进化时", "evolve"),
    ("谢幕曲", "lastwords"),
    ("攻击时", "attack"),
    ("交战时", "clash"),
    ("回合结束时", "turn_end"),
]

# 额外段字段 → 触发名
EXTRA_TEXTS = [
    ("evoText", "evolve"),
    ("superEvoText", "super_evolve"),
    ("sevText", "super_evolve"),
]

DYNAMIC = -1  # X 型，动态值


def load_cards() -> list[dict]:
    with open(CARDS, encoding="utf-8") as f:
        return json.load(f)


def split_segments(text: str) -> list[tuple[str, str]]:
    out = []
    for chunk in re.split(r"<hr>", text):
        tag = "none"
        for zh, code in TRIGGERS:
            if zh in chunk:
                tag = code
                break
        out.append((tag, chunk))
    return out


def card_segments(card: dict) -> list[tuple[str, str]]:
    segs = []
    t = card.get("text") or ""
    if t:
        segs.extend(split_segments(t))
    for key, tag in EXTRA_TEXTS:
        v = card.get(key)
        if v:
            segs.append((tag, v))
    return segs


def analyze(card: dict) -> list[tuple[str, int, str]]:
    """返回 [(触发, 次数或DYNAMIC, 'all'|'one')]。"""
    segs = card_segments(card)
    hits = []
    for tag, chunk in segs:
        if "魔力增幅" not in chunk:
            continue
        for m in PAT_ALL.finditer(chunk):
            hits.append((tag, int(m.group(1)), "all"))
        for m in PAT_ONE.finditer(chunk):
            hits.append((tag, int(m.group(1)), "one"))
        if PAT_X.search(chunk):
            hits.append((tag, DYNAMIC, "all"))
    seen = set()
    uniq = []
    for h in hits:
        if h in seen:
            continue
        seen.add(h)
        uniq.append(h)
    return uniq


def build_table() -> dict[str, list[tuple[str, int, str]]]:
    """card_id(str) → [(触发, 次数, 类型)]，只含有额外增幅贡献的卡。"""
    table = {}
    for c in load_cards():
        hits = analyze(c)
        if hits:
            table[str(c.get("id"))] = hits
    return table


def main() -> None:
    cards = load_cards()
    keys = set()
    for c in cards:
        keys.update(c.keys())
    print("卡牌字段：", sorted(keys), "\n")

    table = build_table()
    by_id = {str(c.get("id")): c for c in cards}

    print(f"能提供额外增幅的卡 {len(table)} 张\n")
    print(f"{'card_id':<11}{'名称':<26}{'类型':<8}{'费用':>4}  贡献")
    for cid, hits in sorted(table.items(), key=lambda kv: (by_id[kv[0]].get("type") or "", by_id[kv[0]].get("cost") or 0)):
        c = by_id[cid]
        desc = "  ".join(
            f"{tag}+{'X' if n == DYNAMIC else n}{'(单体)' if kind == 'one' else ''}"
            for tag, n, kind in hits
        )
        print(f"{cid:<11}{str(c.get('name'))[:24]:<26}{str(c.get('type')):<8}{c.get('cost'):>4}  {desc}")

    tally = {}
    for hits in table.values():
        for tag, _, _ in hits:
            tally[tag] = tally.get(tag, 0) + 1
    print("\n按触发统计：", tally)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
