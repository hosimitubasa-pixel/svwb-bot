"""本地检索已导出的 klass 名字表（不 attach 进程）。

用法:
    python probe_klass_grep.py --pattern "Follower|Minion"
    python probe_klass_grep.py --pattern "^Wizard2\\.View\\.Battle"
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--table", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "klass_names.json"))
    ap.add_argument("--pattern", required=True)
    ap.add_argument("--limit", type=int, default=200)
    args = ap.parse_args()

    with open(args.table, encoding="utf-8") as f:
        mapping = json.load(f)

    rx = re.compile(args.pattern)
    hits = [(int(k), v) for k, v in mapping.items() if rx.search(v)]
    hits.sort(key=lambda x: x[1])
    print(f"匹配 {len(hits)} 个类")
    for k, v in hits[: args.limit]:
        print(f"  0x{k:012X}  {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
