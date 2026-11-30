"""判定战斗状态类的归属：原生 AOT (global-metadata 内) 还是 HybridCLR 热更。

只读，不写任何文件。

判定依据：
- global-metadata.dat 明文（魔数 AF1BB1FA）→ 其中的类型名/字符串以 UTF-8 明文存放，
  命中即说明该类型是 AOT 类型，字段偏移可由 Il2CppDumper 直接给出。
- 未命中则说明它只存在于 HybridCLR 热更程序集，字段偏移需按解释器布局另算。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(r"D:\Shadowverse")
META = ROOT / "MuMu模拟器x影之诗高清版_Data" / "il2cpp_data" / "Metadata" / "global-metadata.dat"
GAMEASSEMBLY = ROOT / "GameAssembly.dll"

CANDIDATES = (
    # 对战场景 / 视图
    "Sv2Warchess",
    "WarchessBattle",
    "WarchessBattleScene",
    "WarchessBattleView",
    "WarchessBattleCardBase",
    "WarChessBattlePlayerInfo",
    "BattleSceneInfo",
    "BattleViewUserData",
    # 状态容器候选
    "BattleState",
    "BattleInfo",
    "BattlePlayer",
    "BattleCard",
    "GameState",
    "MatchState",
    # 一代/二代通用引擎名
    "Wizard.View",
    "SceneManager",
)


def scan(path: Path, needles: tuple[str, ...]) -> dict[str, int]:
    data = path.read_bytes()
    out: dict[str, int] = {}
    for needle in needles:
        raw = needle.encode("utf-8")
        hits = []
        start = 0
        while True:
            idx = data.find(raw, start)
            if idx < 0:
                break
            hits.append(idx)
            start = idx + 1
            if len(hits) >= 4:
                break
        out[needle] = hits
    return out


def main() -> int:
    if not META.exists():
        print(f"缺失 {META}")
        return 1

    print("=" * 72)
    print("global-metadata.dat 中搜索（命中 = 原生 AOT 类型）")
    print("=" * 72)
    for needle, hits in scan(META, CANDIDATES).items():
        marks = ", ".join(f"0x{h:08X}" for h in hits) if hits else "-"
        print(f"  {'HIT ' if hits else 'MISS'} {needle:<28} {len(hits)}  {marks}")

    print()
    print("=" * 72)
    print("GameAssembly.dll 中搜索（原生代码引用 / 字面量）")
    print("=" * 72)
    for needle, hits in scan(GAMEASSEMBLY, CANDIDATES).items():
        marks = ", ".join(f"0x{h:08X}" for h in hits) if hits else "-"
        print(f"  {'HIT ' if hits else 'MISS'} {needle:<28} {len(hits)}  {marks}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
