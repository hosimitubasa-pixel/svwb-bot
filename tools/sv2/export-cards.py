"""Export the Shadowverse: Worlds Beyond card pool from client masterdata.

Reads ``mastermemory.bytes`` (extracted from the installed client's
``data.unity3d``) and writes a normalized JSON card pool.

The installed masterdata is a packaged snapshot. Cross-checking against the
official wiki showed that a meaningful share of cost/attack/life values predate
later balance patches, so every record carries ``stat_source`` to make that
provenance explicit instead of implying live-server truth.
"""

from __future__ import annotations

import argparse
import io
import json
import re
from pathlib import Path

import lz4.block
import msgpack

CLASS_NAMES = {
    0: "neutral",
    1: "elf",
    2: "royal",
    3: "witch",
    4: "dragon",
    5: "nightmare",
    6: "bishop",
    7: "nemesis",
}

TYPE_NAMES = {
    1: "follower",
    2: "spell",
    3: "amulet",
    4: "accel",
    5: "crest",
    6: "crest_variant",
}

RARITY_NAMES = {
    1: "bronze",
    2: "silver",
    3: "gold",
    4: "legendary",
}


def decompress_block(data: bytes):
    """Decode one MasterMemory table block (MessagePack-CSharp LZ4 ExtType 99)."""
    unpacker = msgpack.Unpacker(
        io.BytesIO(data), raw=True, strict_map_key=False, max_buffer_size=0
    )
    declared_size = next(unpacker)
    consumed = unpacker.tell()
    plain = lz4.block.decompress(data[consumed:], uncompressed_size=declared_size)
    reader = msgpack.Unpacker(
        io.BytesIO(plain), raw=True, strict_map_key=False, max_buffer_size=0
    )
    return next(iter(reader))


def decode_block(block):
    """Decode one container block, which may be compressed or stored plain.

    MasterMemory only LZ4-compresses tables above a size threshold, so 13 of the
    97 tables in this file arrive as a bare MessagePack array. Assuming every
    block is an ``ExtType`` raises ``AttributeError`` on those and silently
    drops them if the failure is caught upstream.
    """
    if isinstance(block, msgpack.ExtType):
        return decompress_block(block.data)
    return block


def load_tables(path: Path) -> dict[str, list]:
    """Return every table in a MasterMemory container keyed by table name."""
    objects = list(
        msgpack.Unpacker(
            io.BytesIO(path.read_bytes()),
            raw=True,
            strict_map_key=False,
            max_buffer_size=0,
        )
    )
    header = objects[0]
    order = [key.decode() if isinstance(key, bytes) else key for key in header]
    return {
        name: decode_block(objects[index + 1]) for index, name in enumerate(order)
    }


def strip_markup(text: str) -> str:
    """Remove ``<rub>`` furigana wrappers so names compare against wiki titles."""
    if not text:
        return ""
    cleaned = re.sub(r'<rub="[^"]*">', "", text).replace("</rub>", "")
    return cleaned.strip()


def build_pool(tables: dict[str, list], set_filter: set[int] | None) -> dict:
    """Assemble the pool from BaseCardMaster, using CardMaster as an index.

    ``BaseCardMaster`` holds one row per *printed* card and already carries the
    evolved stat line in its own columns. ``CardMaster`` is a lookup table whose
    extra rows are the evolved forms (id + 1, pointing back via column 1) and
    which supplies card-set membership. Driving the export from CardMaster
    therefore loses every evolved row to a missing base match while making
    ``is_evolution`` look uniformly false.
    """
    base_cards = {row[0]: row for row in tables["BaseCardMaster"]}
    card_index: dict[int, list] = {}
    evolvable: set[int] = set()
    for row in tables["CardMaster"]:
        card_index[row[0]] = row
        if row[4] == 1 and row[1] != row[0]:
            evolvable.add(row[1])
    labels = {
        key.decode() if isinstance(key, bytes) else key: value.decode()
        if isinstance(value, bytes)
        else value
        for key, value in tables["MasterTextLabel"]
        if key
    }

    cards = []
    for card_id, base in base_cards.items():
        index_row = card_index.get(card_id)
        if index_row is None:
            continue
        set_id = index_row[3]
        if set_filter and set_id not in set_filter:
            continue

        skill_keys = sorted(
            (key for key in labels if key.startswith(f"SD_{card_id}_")),
            key=lambda key: key.rsplit("_", 1)[-1],
        )
        flavor_keys = sorted(key for key in labels if key.startswith(f"FT_{card_id}"))

        cards.append(
            {
                "card_id": card_id,
                "name_jp": strip_markup(labels.get(f"CN_{card_id}", "")),
                "class_id": base[3],
                "class": CLASS_NAMES.get(base[3], f"unknown_{base[3]}"),
                "type_id": base[2],
                "type": TYPE_NAMES.get(base[2], f"unknown_{base[2]}"),
                "rarity_id": base[12],
                "rarity": RARITY_NAMES.get(base[12], f"unknown_{base[12]}"),
                "tribe_ids": list(base[4]) if isinstance(base[4], (list, tuple)) else [],
                "cost": base[5],
                "attack": base[6],
                "life": base[7],
                "evo_attack": base[8],
                "evo_life": base[9],
                "evolvable": card_id in evolvable,
                "card_set_id": set_id,
                "skill_texts_jp": [
                    strip_markup(labels[key]) for key in skill_keys if labels.get(key)
                ],
                "flavor_jp": [strip_markup(labels[key]) for key in flavor_keys if labels.get(key)],
                "stat_source": "client_masterdata_snapshot",
            }
        )

    cards.sort(key=lambda card: card["card_id"])
    return {
        "source": {
            "client": "Shadowverse: Worlds Beyond (NetEase PC build)",
            "package_version": "2.2.0",
            "hotfix_version": "11.9.10.29",
            "data_file": "mastermemory.bytes",
            "extracted_from": "data.unity3d TextAsset",
            "caveat": (
                "packaged snapshot; wiki cross-check shows part of the cost/attack/life "
                "values predate live balance patches, so treat stats as indicative only"
            ),
        },
        "classes": {str(key): value for key, value in CLASS_NAMES.items()},
        "types": {str(key): value for key, value in TYPE_NAMES.items()},
        "rarities": {str(key): value for key, value in RARITY_NAMES.items()},
        "counts": {
            "cards": len(cards),
            "evolvable": sum(1 for card in cards if card["evolvable"]),
        },
        "cards": cards,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    default_src = Path(__file__).resolve().parents[2] / "data" / "cards" / "raw" / "sv2"
    parser.add_argument("--src", type=Path, default=default_src)
    parser.add_argument("--out", type=Path, default=None)
    parser.add_argument(
        "--set",
        type=int,
        action="append",
        default=None,
        help="restrict to a card_set_id (repeatable)",
    )
    args = parser.parse_args()

    tables = load_tables(args.src / "textassets" / "mastermemory.bytes")
    pool = build_pool(tables, set(args.set) if args.set else None)

    out_path = args.out or (args.src.parent / "sv2-cards.json")
    out_path.write_text(
        json.dumps(pool, ensure_ascii=False, indent=1) + "\n", encoding="utf-8"
    )

    print(f"wrote {out_path}")
    print(f"cards={pool['counts']['cards']} evolvable={pool['counts']['evolvable']}")
    per_set: dict[int, int] = {}
    for card in pool["cards"]:
        per_set[card["card_set_id"]] = per_set.get(card["card_set_id"], 0) + 1
    print("sets:", dict(sorted(per_set.items())))
    with_text = sum(1 for card in pool["cards"] if card["skill_texts_jp"])
    print(f"cards_with_skill_text={with_text}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
