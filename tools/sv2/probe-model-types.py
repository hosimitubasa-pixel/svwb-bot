""".NET 程序集类型/字段勘探：解密热更 bytes 的头部并用 dnfile 列出卡牌相关的表结构。

国服客户端只把 PE 头前 10 字节做了 XOR 0x5A 混淆，其余字节是明文 PE。

用法：
    python tools/sv2/probe-model-types.py [--assembly Model.bytes] [--filter Card]
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

HOTFIX = Path(
    r"D:\Shadowverse\MuMu模拟器x影之诗高清版_Data\StreamingAssets\Hotfix\Release"
)
HEADER_KEY = 0x5A
HEADER_LEN = 10


def load_assembly(path: Path) -> bytes:
    raw = path.read_bytes()
    head = bytes(b ^ HEADER_KEY for b in raw[:HEADER_LEN])
    if head[:2] != b"MZ":
        raise SystemExit(f"{path.name}: header is not XOR 0x{HEADER_KEY:02X} masked MZ")
    return head + raw[HEADER_LEN:]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--assembly", default="Model.bytes")
    parser.add_argument("--filter", default="Card")
    parser.add_argument("--limit", type=int, default=80)
    args = parser.parse_args()

    path = HOTFIX / args.assembly
    if not path.is_file():
        print(f"missing: {path}")
        return 1

    import dnfile

    patched = load_assembly(path)
    pe = dnfile.dnPE(data=patched)
    net = pe.net
    if net is None or net.mdtables is None:
        print("no .NET metadata found")
        return 1

    typedefs = net.mdtables.TypeDef.rows
    print(f"=== {args.assembly}: {len(typedefs)} TypeDefs ===")

    needle = args.filter.lower()
    matches = [
        row
        for row in typedefs
        if needle in (str(row.TypeName) or "").lower()
        or needle in (str(row.TypeNamespace) or "").lower()
    ]
    print(f"matching '{args.filter}': {len(matches)}")

    field_rows = net.mdtables.Field.rows if net.mdtables.Field else []
    for row in matches[: args.limit]:
        namespace = str(row.TypeNamespace or "")
        name = str(row.TypeName or "")
        print(f"\n  {namespace}.{name}")
        fields = getattr(row, "FieldList", None)
        if fields is None:
            continue
        rendered = []
        for index_entry in fields:
            if index_entry is None:
                continue
            rid = getattr(index_entry, "row_index", None)
            if rid is None:
                rendered.append(str(getattr(index_entry, "Name", index_entry)))
                continue
            if not field_rows:
                continue
            entry = field_rows[rid]
            row_obj = getattr(entry, "row", entry)
            rendered.append(str(getattr(row_obj, "Name", row_obj)))
        if rendered:
            print(f"    fields({len(rendered)}): {', '.join(rendered[:30])}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
