"""逐项比对「本地实现」与「GitHub 上游原文」，判定缺陷归属。

每个检查点只打印上游相关片段，不做长篇 diff：
  C1 drain 过量伤害：上游是否把回复量截断到剩余生命
  C2 卡面关键字层：上游是否有把归一化词还原成卡面写法的通道
  C3 checkpoint 版本校验：上游是否要求 rulebook_sha256 严格相等
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

UPSTREAM = Path(r"E:\dswork\cardbot\data\upstream")
LOCAL_ROOT = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")


def window(lines: list[str], pattern: str, before: int = 0, after: int = 0, limit: int = 6):
    """打印匹配行及其上下文窗口，最多 limit 个匹配点。"""
    hits = 0
    for index, line in enumerate(lines):
        if re.search(pattern, line):
            hits += 1
            if hits > limit:
                print(f"      ...（共 {sum(1 for l in lines if re.search(pattern, l))} 处匹配，已截断）")
                return hits
            start = max(0, index - before)
            stop = min(len(lines), index + after + 1)
            print(f"      L{index + 1}:")
            for offset in range(start, stop):
                print(f"        {lines[offset].rstrip()}")
    return hits


def read(path: Path) -> list[str]:
    return path.read_text(encoding="utf-8", errors="replace").splitlines()


def section_drain() -> None:
    print("[C1] drain 过量伤害 —— 上游 resolution.py 的回复量算法")
    upstream = UPSTREAM / "swb__engine__resolution.py"
    local = LOCAL_ROOT / "swb" / "engine" / "resolution.py"
    up_lines, lo_lines = read(upstream), read(local)
    print(f"   上游行数={len(up_lines)}  本地行数={len(lo_lines)}")

    print("   -- 上游：heal_amount / 虹吸/吸血 相关行 --")
    window(up_lines, r"heal_amount|虹吸|吸血", before=1, after=1, limit=8)

    print("   -- 本地：同一批行 --")
    window(lo_lines, r"heal_amount|虹吸|吸血", before=1, after=1, limit=8)


def section_keyword_layer() -> None:
    print("\n[C2] 卡面关键字层 —— 上游是否有 display_keywords")
    print(f"   上游 swb/simulator/card_text.py 存在: {(UPSTREAM / 'swb__simulator__card_text.py').exists()}")
    local_card_text = LOCAL_ROOT / "swb" / "simulator" / "card_text.py"
    print(f"   本地 swb/simulator/card_text.py 存在: {local_card_text.exists()}")

    for label, path in (
        ("上游", UPSTREAM / "swb__simulator__service.py"),
        ("本地", LOCAL_ROOT / "swb" / "simulator" / "service.py"),
    ):
        lines = read(path)
        print(f"   -- {label} service.py 中 keywords 序列化 --")
        hits = window(lines, r"display_keywords|\"keywords\"", before=1, after=1, limit=4)
        if hits == 0:
            print("      (无匹配)")


def section_version_policy() -> None:
    print("\n[C3] checkpoint 版本校验 —— 上游 versioning.py::assert_compatible")
    up_lines = read(UPSTREAM / "swb__rl__versioning.py")
    lo_lines = read(LOCAL_ROOT / "swb" / "rl" / "versioning.py")

    def dump(lines: list[str], label: str) -> None:
        for index, line in enumerate(lines):
            if "def assert_compatible" in line:
                print(f"   -- {label} L{index + 1} --")
                for offset in range(index, min(len(lines), index + 26)):
                    text = lines[offset].rstrip()
                    if offset > index and text.startswith("    def "):
                        break
                    print(f"      {text}")
                return
        print(f"   -- {label}: 未找到 assert_compatible")

    dump(up_lines, "上游")
    dump(lo_lines, "本地")

    print("   -- 上游 ppo.py 是否逐字段严格比对 experiment_versions --")
    window(read(UPSTREAM / "swb__rl__ppo.py"), r"experiment_versions do not match|INFERENCE_ONLY", before=3, after=3, limit=3)


def main() -> int:
    section_drain()
    section_keyword_layer()
    section_version_policy()
    return 0


if __name__ == "__main__":
    sys.exit(main())
