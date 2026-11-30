"""一次解析热更程序集，按多关键词给出类型索引，并可展开指定类型的完整字段/方法。

只读。用于判定 Sv2Warchess 模块承载的玩法（卡牌对战 vs 战棋），
以及定位实时状态的根对象。

用法：
    python tools/sv2/probe-hotfix-index.py --grep PlayPoint,Evolve,Hand,Deck
    python tools/sv2/probe-hotfix-index.py --expand Sv2WarchessBattleView
    python tools/sv2/probe-hotfix-index.py --grep PlayPoint --assembly View.bytes
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

CANDIDATE_DIRS = (
    Path.home() / "AppData" / "LocalLow" / "netease" / "MuMu模拟器x影之诗高清版" / "Hotfix" / "Windows" / "Release",
    Path(r"D:\Shadowverse\MuMu模拟器x影之诗高清版_Data\StreamingAssets\Hotfix\Release"),
)
HEADER_KEY = 0x5A
HEADER_LEN = 10


def find_assembly(name: str) -> Path:
    for directory in CANDIDATE_DIRS:
        path = directory / name
        if path.is_file():
            return path
    raise SystemExit(f"未找到 {name}")


def load_assembly(path: Path) -> bytes:
    raw = path.read_bytes()
    head = bytes(b ^ HEADER_KEY for b in raw[:HEADER_LEN])
    if head[:2] != b"MZ":
        raise SystemExit(f"{path.name}: 头部不是 XOR 0x5A 掩码的 MZ")
    return head + raw[HEADER_LEN:]


def row_name(entry) -> str:
    if entry is None:
        return "?"
    obj = getattr(entry, "row", entry)
    return str(getattr(obj, "Name", obj))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--assembly", default="sv2Warchess.bytes")
    parser.add_argument("--grep", default="", help="逗号分隔的类型名关键词，任一命中即列出")
    parser.add_argument("--expand", default="", help="逗号分隔的类型短名，展开完整字段与方法")
    parser.add_argument("--limit", type=int, default=120)
    args = parser.parse_args()

    import dnfile

    path = find_assembly(args.assembly)
    pe = dnfile.dnPE(data=load_assembly(path))
    net = pe.net
    if net is None or net.mdtables is None:
        print("无 .NET 元数据")
        return 1

    tables = net.mdtables
    typedefs = tables.TypeDef.rows
    field_rows = tables.Field.rows if tables.Field else []
    method_rows = tables.MethodDef.rows if tables.MethodDef else []

    def fields_of(row) -> list[str]:
        out = []
        for entry in (getattr(row, "FieldList", None) or []):
            rid = getattr(entry, "row_index", None)
            if rid is None or not field_rows or rid >= len(field_rows):
                continue
            out.append(row_name(field_rows[rid]))
        return out

    def methods_of(row) -> list[str]:
        out = []
        for entry in (getattr(row, "MethodList", None) or []):
            rid = getattr(entry, "row_index", None)
            if rid is None or not method_rows or rid >= len(method_rows):
                continue
            out.append(row_name(method_rows[rid]))
        return out

    print(f"=== {path.name}: TypeDef {len(typedefs)} / Field {len(field_rows)} / MethodDef {len(method_rows)} ===")

    if args.grep:
        needles = [n.strip().lower() for n in args.grep.split(",") if n.strip()]
        hits = []
        for row in typedefs:
            blob = f"{row.TypeNamespace or ''}.{row.TypeName or ''}".lower()
            if any(n in blob for n in needles):
                hits.append(row)
        print(f"\n关键词 {needles} 命中 {len(hits)} 个类型（显示前 {args.limit}）")
        for row in hits[: args.limit]:
            namespace = str(row.TypeNamespace or "")
            name = str(row.TypeName or "")
            fields = fields_of(row)
            print(f"  {namespace}.{name}  (字段 {len(fields)}, 方法 {len(methods_of(row))})")
            if fields:
                print(f"      {', '.join(fields[:20])}")
        return 0

    if args.expand:
        names = {n.strip() for n in args.expand.split(",") if n.strip()}
        targets = [row for row in typedefs if str(row.TypeName or "") in names]
        print(f"\n展开 {sorted(names)}: 命中 {len(targets)} 个")
        for row in targets:
            namespace = str(row.TypeNamespace or "")
            name = str(row.TypeName or "")
            fields = fields_of(row)
            methods = methods_of(row)
            print(f"\n### {namespace}.{name}")
            print(f"  字段({len(fields)}): {', '.join(fields)}")
            if methods:
                print(f"  方法({len(methods)}): {', '.join(methods)}")
        return 0

    print("需要 --grep 或 --expand")
    return 0


if __name__ == "__main__":
    sys.exit(main())
