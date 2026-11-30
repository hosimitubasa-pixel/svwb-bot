"""统计 data.unity3d 里的对象类型与疑似卡牌数据（只读）。

用法：
    python tools/sv2/probe-unity3d.py [--limit N]

输出：
  1. bundle 内部文件名列表
  2. 对象类型计数
  3. TextAsset 名字 + 大小（卡牌主数据常见形态）
  4. MonoBehaviour 的脚本类名分布（ScriptableObject 常见形态）
"""

from __future__ import annotations

import argparse
import sys
from collections import Counter
from pathlib import Path

DATA_UNITY3D = Path(
    r"D:\Shadowverse\MuMu模拟器x影之诗高清版_Data\data.unity3d"
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=60)
    parser.add_argument("--path", default=str(DATA_UNITY3D))
    args = parser.parse_args()

    path = Path(args.path)
    if not path.is_file():
        print(f"missing: {path}")
        return 1

    import UnityPy

    print(f"loading {path.name} ({path.stat().st_size / 1024 / 1024:.1f} MB) ...")
    env = UnityPy.load(str(path))

    files = getattr(env, "files", {})
    print(f"\n=== internal files: {len(files)} ===")
    for name in list(files)[: args.limit]:
        print(f"  {name}")

    types: Counter[str] = Counter()
    text_assets: list[tuple[str, int]] = []
    mono_scripts: Counter[str] = Counter()
    total = 0

    for obj in env.objects:
        total += 1
        name = obj.type.name
        types[name] += 1
        if name == "TextAsset":
            try:
                data = obj.read()
                script = getattr(data, "m_Script", b"") or b""
                if isinstance(script, str):
                    script = script.encode("utf-8", "ignore")
                text_assets.append((getattr(data, "m_Name", "?"), len(script)))
            except Exception as exc:  # noqa: BLE001 - 探测脚本，容错优先
                text_assets.append((f"<error {exc}>", 0))
        elif name == "MonoScript":
            try:
                data = obj.read()
                mono_scripts[f"{getattr(data, 'm_ClassName', '?')}"] += 1
            except Exception:  # noqa: BLE001
                pass

    print(f"\n=== objects: {total} ===")
    for name, count in types.most_common(30):
        print(f"  {name:24} {count}")

    print(f"\n=== TextAsset: {len(text_assets)} ===")
    for name, size in sorted(text_assets, key=lambda item: -item[1])[: args.limit]:
        print(f"  {size:>10}  {name}")

    print(f"\n=== MonoScript: {len(mono_scripts)} ===")
    for name, count in mono_scripts.most_common(args.limit):
        print(f"  {count:>6}  {name}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
