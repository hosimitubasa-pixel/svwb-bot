"""本地卡库查询：号段分布 / 具体 ID 查询。只读 JSON。"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

CARDS = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")


def load() -> dict[int, dict]:
    data = json.loads(CARDS.read_text(encoding="utf-8-sig"))
    cards = data.get("cards") if isinstance(data, dict) else data
    if not isinstance(cards, list):
        cards = list(data.values()) if isinstance(data, dict) else []
    out: dict[int, dict] = {}
    for c in cards:
        if not isinstance(c, dict):
            continue
        cid = None
        for k in ("cardId", "card_id", "id"):
            if k in c:
                try:
                    cid = int(c[k])
                except (TypeError, ValueError):
                    cid = None
                break
        if cid is not None:
            out[cid] = c
    return out


def name_of(c: dict) -> str:
    for k in ("name", "cardName", "cnName", "title"):
        if c.get(k):
            return str(c[k])
    return "?"


def starter_map(cards: dict[int, dict]) -> dict[int, int]:
    """starterCard(86xxxxxxxx) -> baseId，游戏下发的 BattleCardMpo.CardId 用的是前者。"""
    m: dict[int, int] = {}
    for base_id, c in cards.items():
        s = c.get("starterCard")
        if isinstance(s, str) and s.strip().isdigit():
            s = int(s)
        if isinstance(s, int) and s > 0:
            m[s] = base_id
    return m


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ids", default=None)
    ap.add_argument("--lo", type=int, default=None)
    ap.add_argument("--hi", type=int, default=None)
    ap.add_argument("--stats", action="store_true")
    args = ap.parse_args()

    cards = load()
    smap = starter_map(cards)
    print(f"卡库总数 {len(cards)}  起始卡映射 {len(smap)} 条")

    if args.stats:
        buckets = Counter(cid // 10_000_000 for cid in cards)
        print("\n千万位分布：")
        for b in sorted(buckets):
            ids = [c for c in cards if c // 10_000_000 == b]
            print(f"  {b}xxxxxxxx : {buckets[b]:>4} 张   范围 {min(ids)} ~ {max(ids)}")

    if args.ids:
        print()
        for tok in args.ids.split(","):
            tok = tok.strip()
            if not tok:
                continue
            cid = int(tok, 0)
            c = cards.get(cid)
            if c is None and cid in smap:
                base = smap[cid]
                print(f"  {cid}  -> 起始卡，baseId={base}  {name_of(cards[base])}")
                c = cards[base]
            elif c is not None:
                print(f"  {cid}  {name_of(c)}")
            if c is None:
                print(f"  {cid}  <卡库未收录>")
                continue
            if True:
                for k, v in c.items():
                    if k in ("cardId", "card_id", "id", "name"):
                        continue
                    s = str(v)
                    if len(s) > 60:
                        s = s[:57] + "..."
                    print(f"        {k} = {s}")

    if args.lo is not None and args.hi is not None:
        sel = sorted(c for c in cards if args.lo <= c <= args.hi)
        print(f"\n[{args.lo}, {args.hi}] 命中 {len(sel)} 张：")
        for cid in sel:
            print(f"  {cid}  {name_of(cards[cid])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
