"""对照卡库，判断 BattleHandCardMpo.CardId._id 的原始值是否是真实卡号。只读本地 JSON。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

CARDS = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")

# 刚从活内存读到的 CardId._id 原始值
OBSERVED = {
    "HandCard[0]": 0x0523CD00,
    "FieldCard[0]": 0x055DC46A,
}


def main() -> int:
    data = json.loads(CARDS.read_text(encoding="utf-8-sig"))
    if isinstance(data, dict):
        cards = data.get("cards") or data.get("data") or list(data.values())
    else:
        cards = data

    ids: list[int] = []
    for c in cards:
        if not isinstance(c, dict):
            continue
        for key in ("cardId", "card_id", "id"):
            if key in c:
                try:
                    ids.append(int(c[key]))
                except (TypeError, ValueError):
                    pass
                break

    ids = sorted(set(ids))
    print(f"卡库条数           : {len(ids)}")
    if not ids:
        return 1
    print(f"卡号最小值         : {ids[0]}")
    print(f"卡号最大值         : {ids[-1]}")
    print(f"卡号位数分布       : {sorted({len(str(i)) for i in ids})}")

    idset = set(ids)
    print()
    print("观测值比对：")
    for name, val in OBSERVED.items():
        print(f"  {name:<14} raw={val} (0x{val:08X})  直接命中卡库={val in idset}")
        # 尝试若干常见的编码变换
        for label, cand in (
            ("raw>>3", val >> 3),
            ("raw>>2", val >> 2),
            ("raw>>1", val >> 1),
        ):
            print(f"      尝试 {label:<10} -> {cand:<12} 命中={cand in idset}")
        # 与卡号段做模运算找关系
        print(f"      raw % 10000000 -> {val % 10_000_000}")
        print(f"      raw & 0xFFFFFF -> {val & 0xFFFFFF} 命中={val & 0xFFFFFF in idset}")
        print(f"      raw & 0xFFFFF  -> {val & 0xFFFFF} 命中={val & 0xFFFFF in idset}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
