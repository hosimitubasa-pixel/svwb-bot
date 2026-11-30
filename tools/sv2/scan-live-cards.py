#!/usr/bin/env python3
"""影之诗2 客户端内存里的卡牌名批量扫描（只读）。

用 Aho-Corasick 一次遍历内存，同时匹配全部 904 张卡的名称（中/日文），
用来回答一个关键问题：卡名在内存里是「全量卡牌表」还是「只有当前对局用到的卡」。

只读设计：复用 memscan.py 的 PROCESS_VM_READ 句柄，不做任何写入。

用法：
    python tools/sv2/scan-live-cards.py --pid 11600
    python tools/sv2/scan-live-cards.py --pid 11600 --lang ja --out data/sv2/live/cards.json
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
import time

TOOLS_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(TOOLS_DIR))

from memscan import (  # noqa: E402
    MEM_COMMIT,
    PROTECT_MASK,
    READABLE_PROTECT,
    iter_regions,
    open_process,
    power_guard,
    read_memory,
)

ROOT = TOOLS_DIR.parent.parent
DEFAULT_CARDS = ROOT / "data" / "cards" / "sv-cards.json"

CHUNK = 1 << 20
OVERLAP = 192  # 覆盖最长卡名的 UTF-16 字节长度


def load_cards(path: pathlib.Path, lang: str) -> list[dict]:
    cards = json.loads(path.read_text(encoding="utf-8-sig"))
    if isinstance(cards, dict):
        for key in ("cards", "data", "items"):
            if key in cards and isinstance(cards[key], list):
                cards = cards[key]
                break
    return cards


def build_patterns(cards: list[dict], lang: str, starter_only: bool) -> list[tuple[bytes, tuple]]:
    """构造 (UTF-16LE 字节, 元信息) 列表。用朴素 find：单模式 memmem 足够快。"""
    patterns: list[tuple[bytes, tuple]] = []
    seen: set[bytes] = set()
    for card in cards:
        if starter_only and not card.get("starterCard"):
            continue
        cid = card.get("id")
        keys = []
        if lang in ("zh", "both") and card.get("name"):
            keys.append(("zh", card["name"]))
        if lang in ("ja", "both") and card.get("nameJa"):
            keys.append(("ja", card["nameJa"]))
        for which, text in keys:
            if len(text) < 2:
                continue  # 单字卡名会海量误命中，跳过
            raw = text.encode("utf-16-le")
            if raw in seen:
                continue
            seen.add(raw)
            patterns.append((raw, (cid, card.get("name") or "", which, text)))
    return patterns


def scan(
    handle: int,
    patterns: list[tuple[bytes, tuple]],
    *,
    max_region_mb: int,
    min_region_kb: int,
    addr_min: int = 0,
    addr_max: int = 0,
):
    hits: dict[int, dict] = {}
    scanned_mb = 0.0
    regions_used = 0

    for base, size, state, protect in iter_regions(handle):
        if state != MEM_COMMIT:
            continue
        if (protect & PROTECT_MASK) not in READABLE_PROTECT:
            continue
        if power_guard(protect):
            continue
        if size / 1024 / 1024 > max_region_mb:
            continue
        if size / 1024 < min_region_kb:
            continue
        if addr_min and base + size <= addr_min:
            continue
        if addr_max and base >= addr_max:
            continue
        regions_used += 1

        offset = 0
        while offset < size:
            take = min(CHUNK, size - offset)
            data = read_memory(handle, base + offset, take)
            if data:
                scanned_mb += len(data) / 1024 / 1024
                for raw, (cid, name, which, text) in patterns:
                    start = 0
                    while True:
                        idx = data.find(raw, start)
                        if idx < 0:
                            break
                        rec = hits.setdefault(
                            cid,
                            {"id": cid, "name": name, "which": which, "text": text, "addrs": []},
                        )
                        if len(rec["addrs"]) < 8:
                            rec["addrs"].append(base + offset + idx)
                        rec["count"] = rec.get("count", 0) + 1
                        start = idx + 1
            offset += take

    return hits, scanned_mb, regions_used


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="扫描影之诗2 客户端内存中的卡牌名")
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--cards", default=str(DEFAULT_CARDS))
    ap.add_argument("--lang", choices=("zh", "ja", "both"), default="both")
    ap.add_argument("--max-region-mb", type=int, default=2048)
    ap.add_argument("--min-region-kb", type=int, default=4)
    ap.add_argument("--out", default=None, help="把结果写成 JSON")
    ap.add_argument("--top", type=int, default=30, help="终端里展示前 N 条")
    ap.add_argument("--starter-only", action="store_true", help="只扫基础牌组的卡（starterCard）")
    ap.add_argument("--addr-min", default=None, help="只扫起始地址 >= 该值的区域，如 0x7FF884AE0000")
    ap.add_argument("--addr-max", default=None, help="只扫起始地址 < 该值的区域")
    args = ap.parse_args(argv)

    cards_path = pathlib.Path(args.cards)
    if not cards_path.is_file():
        print(f"[!] 卡表不存在: {cards_path}", file=sys.stderr)
        return 2

    cards = load_cards(cards_path, args.lang)
    print(f"[*] 卡表载入 {len(cards)} 张（{cards_path.name}）")

    patterns = build_patterns(cards, args.lang, args.starter_only)
    n_patterns = len(patterns)
    print(f"[*] 扫描模式数 {n_patterns}（lang={args.lang}, starter_only={args.starter_only}）")

    handle = open_process(args.pid)
    print(f"[*] 已附加 pid={args.pid}（只读句柄）")
    t0 = time.time()
    try:
        hits, scanned_mb, regions = scan(
            handle,
            patterns,
            max_region_mb=args.max_region_mb,
            min_region_kb=args.min_region_kb,
            addr_min=int(args.addr_min, 16) if args.addr_min else 0,
            addr_max=int(args.addr_max, 16) if args.addr_max else 0,
        )
    finally:
        import ctypes

        ctypes.windll.kernel32.CloseHandle(handle)
    elapsed = time.time() - t0

    total = sum(r.get("count", 0) for r in hits.values())
    print(
        f"\n[*] 扫描 {scanned_mb:.1f} MB / {regions} 区域，耗时 {elapsed:.1f}s\n"
        f"[*] 命中卡牌 {len(hits)} / {len(cards)} 张，命中点 {total} 处"
    )

    if not hits:
        print("\n[!] 一张都没命中 —— 可能还没进入对局，或卡名不在托管堆")
        return 0

    ordered = sorted(hits.values(), key=lambda r: -r.get("count", 0))
    print(f"\n=== 命中次数最多的 {min(args.top, len(ordered))} 张 ===")
    for rec in ordered[: args.top]:
        addr = " ".join(f"0x{a:012X}" for a in rec["addrs"][:3])
        print(f"  {rec['count']:>5}x  [{rec['id']}] {rec['name']}  ({rec['which']})  {addr}")

    # 判据：命中数接近卡表总数 => 全量卡牌表常驻内存；远小于 => 只有对局相关卡
    ratio = len(hits) / max(len(cards), 1)
    print(f"\n[*] 命中率 {ratio:.1%}")
    if ratio > 0.85:
        print("[*] 判读: 全量卡牌表常驻内存（卡名扫描无法区分场上/牌库）")
    else:
        print("[*] 判读: 只有部分卡名在内存，命中集更接近「对局中实际出现的卡」")

    if args.out:
        out_path = pathlib.Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "pid": args.pid,
            "scanned_mb": round(scanned_mb, 1),
            "elapsed_s": round(elapsed, 1),
            "cards_total": len(cards),
            "hit_cards": len(hits),
            "hit_points": total,
            "cards": [
                {
                    "id": r["id"],
                    "name": r["name"],
                    "which": r["which"],
                    "text": r["text"],
                    "count": r.get("count", 0),
                    "addrs": [f"0x{a:012X}" for a in r["addrs"]],
                }
                for r in ordered
            ],
        }
        out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[*] 已写出 {out_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
