"""勘探 sv2Warchess 热更程序集的战斗类型结构。

只读。输出类型全名 + 字段名 + 方法名，用于判定：
1. 是否存在可外部访问的战斗状态根对象（单例 / 静态字段）；
2. BattleLog 是数据类型还是 UI 视图；
3. 手牌 / 血量 / 费用 等状态字段落在哪个类。

用法：
    python tools/sv2/probe-warchess-types.py --filter Battle --limit 40
    python tools/sv2/probe-warchess-types.py --exact BattleLog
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
    raise SystemExit(f"未找到 {name}，已查: " + ", ".join(str(d) for d in CANDIDATE_DIRS))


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
    parser.add_argument("--filter", default="Battle")
    parser.add_argument("--exact", default=None, help="只详细展开这个类型名")
    parser.add_argument("--limit", type=int, default=40)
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

    print(f"=== {path.name} ===")
    print(f"TypeDef {len(typedefs)} / Field {len(field_rows)} / MethodDef {len(method_rows)}")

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

    if args.exact:
        targets = [row for row in typedefs if str(row.TypeName or "") == args.exact]
        print(f"\n精确匹配 '{args.exact}': {len(targets)} 个")
    else:
        needle = args.filter.lower()
        targets = [
            row for row in typedefs
            if needle in str(row.TypeName or "").lower() or needle in str(row.TypeNamespace or "").lower()
        ]
        print(f"\n匹配 '{args.filter}': {len(targets)} 个（显示前 {args.limit}）")

    for row in targets[: args.limit]:
        namespace = str(row.TypeNamespace or "")
        name = str(row.TypeName or "")
        fields = fields_of(row)
        methods = methods_of(row)
        print(f"\n  {namespace}.{name}")
        if fields:
            print(f"    字段({len(fields)}): {', '.join(fields[:34])}")
        if methods:
            shown = ", ".join(methods[:18])
            more = f" ... (+{len(methods) - 18})" if len(methods) > 18 else ""
            print(f"    方法({len(methods)}): {shown}{more}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
