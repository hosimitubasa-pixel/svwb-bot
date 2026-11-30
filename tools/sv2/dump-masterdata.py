"""解析国服影之诗2 客户端内置的 MasterMemory 数据库（mastermemory.bytes）。

格式实测（2024+ 版本，MasterMemory + MessagePack-CSharp）：
    messagepack stream:
        [0] map<str, [int offset, int length]>   -- 97 张表的索引
        [1..97] ExtType(code=99)                -- 每张表的独立 msgpack 数据块，顺序与索引一致

用法：
    python tools/sv2/dump-masterdata.py --list
    python tools/sv2/dump-masterdata.py --table CardMaster --show 2
    python tools/sv2/dump-masterdata.py --table CardMaster --json out.json
"""

from __future__ import annotations

import argparse
import io
import json
import sys
from pathlib import Path
from typing import Any

DEFAULT_SRC = Path(
    r"E:\dswork\cardbot\data\cards\raw\sv2\textassets\mastermemory.bytes"
)


def decompress_block(data: bytes) -> bytes:
    """MasterMemory 的每张表都是 MessagePack-CSharp 的 LZ4 块：
    [msgpack int32 未压缩长度][raw LZ4 block]。"""
    import lz4.block
    import msgpack

    unpacker = msgpack.Unpacker(
        io.BytesIO(data), raw=True, strict_map_key=False, max_buffer_size=0
    )
    declared = next(unpacker)
    consumed = unpacker.tell()
    return lz4.block.decompress(data[consumed:], uncompressed_size=declared)


def unpack_all(data: bytes) -> list[Any] | None:
    """解出块内所有 msgpack 对象；不是合法 msgpack 时返回 None。"""
    import msgpack

    try:
        return [
            obj
            for obj in msgpack.Unpacker(
                io.BytesIO(data), raw=True, strict_map_key=False, max_buffer_size=0
            )
        ]
    except Exception:  # noqa: BLE001 - 探测脚本，坏块跳过
        return None


def decode_key(key: Any) -> str:
    return key.decode("utf-8", "replace") if isinstance(key, bytes) else str(key)


def load_tables(path: Path) -> dict[str, list[Any]]:
    import msgpack

    stream = unpack_all(path.read_bytes())
    if not stream:
        raise SystemExit("failed to unpack the masterdata container")
    header = stream[0]
    if not isinstance(header, dict):
        raise SystemExit("unexpected container: first object is not a map")

    tables: dict[str, list[Any]] = {}
    broken: list[str] = []
    for index, (key, _span) in enumerate(header.items()):
        name = decode_key(key)
        block = stream[index + 1]
        payload = block.data if isinstance(block, msgpack.ExtType) else block
        decoded: list[Any] | None
        if isinstance(payload, (bytes, bytearray)) and getattr(block, "code", None) == 99:
            try:
                decoded = unpack_all(decompress_block(bytes(payload)))
            except Exception:  # noqa: BLE001
                decoded = None
        elif isinstance(payload, (bytes, bytearray)):
            decoded = unpack_all(bytes(payload))
        else:
            decoded = [payload]
        if decoded is None:
            broken.append(f"{name}(code={getattr(block, 'code', '-')})")
            tables[name] = []
        else:
            tables[name] = decoded
    if broken:
        print(f"[skip] undecodable tables: {', '.join(broken)}", file=sys.stderr)
    return tables


def to_jsonable(value: Any) -> Any:
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8")
        except UnicodeDecodeError:
            return {"__hex__": value.hex()}
    if isinstance(value, dict):
        return {decode_key(k): to_jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [to_jsonable(v) for v in value]
    return value


def summarize(tables: dict[str, list[Any]]) -> None:
    print(f"tables: {len(tables)}\n")
    print(f"{'table':38} {'parts':>6}  shape")
    for name, parts in tables.items():
        shape = " | ".join(
            f"{type(part).__name__}[{len(part)}]" if hasattr(part, "__len__")
            else type(part).__name__
            for part in parts[:3]
        )
        print(f"{name:38} {len(parts):>6}  {shape}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--src", default=str(DEFAULT_SRC))
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--table", default=None)
    parser.add_argument("--show", type=int, default=0, help="打印前 N 条记录")
    parser.add_argument("--json", default=None, help="导出该表到 JSON 文件")
    parser.add_argument("--records", action="store_true", help="导出记录数组而非原始 parts")
    args = parser.parse_args()

    src = Path(args.src)
    if not src.is_file():
        print(f"missing: {src}")
        return 1

    tables = load_tables(src)

    if args.table is None:
        summarize(tables)
        return 0

    if args.table not in tables:
        print(f"table not found: {args.table}")
        print("available:", ", ".join(tables))
        return 1

    parts = tables[args.table]
    print(f"{args.table}: {len(parts)} parts")
    for index, part in enumerate(parts):
        size = len(part) if hasattr(part, "__len__") else 0
        print(f"  part[{index}] {type(part).__name__} len={size}")

    if args.show:
        target = parts[-1] if isinstance(parts[-1], list) else parts[0]
        for index, record in enumerate(target[: args.show]):
            print(f"\n  [{index}] {to_jsonable(record)!r}"[:1200])

    if args.json:
        payload: Any
        if args.records and parts and isinstance(parts[-1], list):
            payload = to_jsonable(parts[-1])
        else:
            payload = to_jsonable(parts)
        out = Path(args.json)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(
            json.dumps(payload, ensure_ascii=False, indent=1), encoding="utf-8"
        )
        print(f"\nwrote {out} ({out.stat().st_size} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
