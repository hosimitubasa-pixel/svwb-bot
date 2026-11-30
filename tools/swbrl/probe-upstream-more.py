"""补充取证：上游是否已有 inference-only 版本策略、drain 是否有测试、规则文件差异量。"""

from __future__ import annotations

import difflib
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO = "jacklee12312/SWB-RL"
BRANCH = "main"
OUT = Path(r"E:\dswork\cardbot\data\upstream")
LOCAL_ROOT = Path(r"E:\dswork\cardbot\data\cards\raw\swb-rl\src")
EXTRA = (
    "tests/test_keywords.py",
    "tests/test_card_text_display.py",
    "data/rules/batch_basic_real_cards.json",
)


def fetch(relative: str) -> bytes | None:
    url = f"https://raw.githubusercontent.com/{REPO}/{BRANCH}/{relative}"
    try:
        with urllib.request.urlopen(
            urllib.request.Request(url, headers={"User-Agent": "dsh-probe"}), timeout=40
        ) as response:
            return response.read()
    except urllib.error.HTTPError as error:
        print(f"   {relative}: HTTP {error.code}")
        return None


def main() -> int:
    print("[Q1] 上游 swb/simulator/service.py 是否已有 inference-only 策略")
    service = (OUT / "swb__simulator__service.py").read_text(encoding="utf-8", errors="replace")
    for pattern in ("inference_only_mismatches", "rulebook_sha256", "training_pool_sha256"):
        hits = service.count(pattern)
        print(f"   {pattern}: {hits} 次")
    match = re.search(r".{400}rulebook_sha256.{600}", service, re.S)
    if match:
        print("   -- 上下文片段 --")
        for line in match.group(0).splitlines():
            if line.strip():
                print(f"      {line.rstrip()}")
    else:
        print("   上游 service.py 完全不提及 rulebook_sha256 —— 说明该宽松策略是本地新增。")

    print("\n[Q2] 上游是否已有 drain 相关测试")
    for relative in EXTRA[:2]:
        body = fetch(relative)
        name = relative.replace("/", "__")
        if body is None:
            print(f"   {relative}: 上游不存在")
            continue
        (OUT / name).write_bytes(body)
        text = body.decode("utf-8", "replace")
        drain_hits = len(re.findall(r"Drain|drain|吸血|虹吸", text))
        print(f"   {relative}: {len(text.splitlines())} 行，drain/吸血 相关 {drain_hits} 处")

    print("\n[Q3] data/rules/batch_basic_real_cards.json 本地 vs 上游差异")
    body = fetch(EXTRA[2])
    if body is not None:
        upstream_text = body.decode("utf-8", "replace")
        local_text = (LOCAL_ROOT / "data" / "rules" / "batch_basic_real_cards.json").read_text(
            encoding="utf-8"
        )
        up_lines = upstream_text.splitlines()
        lo_lines = local_text.splitlines()
        diff = list(difflib.unified_diff(up_lines, lo_lines, "upstream", "local", n=0, lineterm=""))
        changed = [line for line in diff if line.startswith(("+", "-")) and not line.startswith(("+++", "---"))]
        print(f"   上游 {len(up_lines)} 行 / 本地 {len(lo_lines)} 行，差异行 {len(changed)}")
        for line in changed[:20]:
            print(f"      {line[:160]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
