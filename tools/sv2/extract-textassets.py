"""把 data.unity3d 里的目标 TextAsset 导出成独立文件（只读源，写 cardbot 数据目录）。

用法：
    python tools/sv2/extract-textassets.py [--out DIR] [--all]

默认只导出与卡牌/战斗数据相关的若干个 TextAsset。
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

DATA_UNITY3D = Path(
    r"D:\Shadowverse\MuMu模拟器x影之诗高清版_Data\data.unity3d"
)
DEFAULT_OUT = Path(r"E:\dswork\cardbot\data\cards\raw\sv2\textassets")

WANTED = {
    "mastermemory",
    "cardtext",
    "battletext",
    "EffectBattleData",
    "Chs",
    "Cht",
    "Jpn",
    "Eng",
    "Kor",
    "loadtext",
    "sceneData",
}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(DEFAULT_OUT))
    parser.add_argument("--path", default=str(DATA_UNITY3D))
    parser.add_argument("--all", action="store_true")
    args = parser.parse_args()

    src = Path(args.path)
    if not src.is_file():
        print(f"missing: {src}")
        return 1
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    import UnityPy

    print(f"loading {src.name} ({src.stat().st_size / 1024 / 1024:.1f} MB) ...")
    env = UnityPy.load(str(src))

    written = 0
    for obj in env.objects:
        if obj.type.name != "TextAsset":
            continue
        try:
            data = obj.read()
        except Exception as exc:  # noqa: BLE001 - 探测脚本
            print(f"  read error: {exc}")
            continue
        name = getattr(data, "m_Name", "") or "unnamed"
        if not args.all and name not in WANTED:
            continue
        script = getattr(data, "m_Script", b"") or b""
        if isinstance(script, str):
            payload = script.encode("utf-8", "surrogateescape")
        else:
            payload = bytes(script)
        target = out / f"{name}.bytes"
        target.write_bytes(payload)
        written += 1
        print(f"  {len(payload):>10}  {target.name}")

    print(f"\nwrote {written} files to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
