"""从 GitHub 上游拉取 SWB-RL 原始文件，用于区分「上游自带缺陷」与「本地改动引入」。

本地这台是 GitHub 快照（无 .git），无法 git diff，只能比对 raw 内容。
输出到 data/upstream/，并只打印每个文件的抓取结果，不做判定。
"""

from __future__ import annotations

import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

REPO = "jacklee12312/SWB-RL"
BRANCHES = ("main", "master")
FILES = (
    "swb/simulator/card_text.py",
    "swb/engine/resolution.py",
    "swb/simulator/service.py",
    "swb/rl/ppo.py",
    "swb/rl/versioning.py",
)
OUT = Path(r"E:\dswork\cardbot\data\upstream")


def fetch(url: str) -> tuple[int, bytes]:
    request = urllib.request.Request(url, headers={"User-Agent": "dsh-probe"})
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, b""
    except Exception as error:  # noqa: BLE001 - 网络失败要原样报告
        return -1, str(error).encode("utf-8", "replace")


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)

    branch = None
    for candidate in BRANCHES:
        status, body = fetch(f"https://raw.githubusercontent.com/{REPO}/{candidate}/README.md")
        print(f"README@{candidate}: HTTP {status} ({len(body)} bytes)")
        if status == 200:
            branch = candidate
            break
    if branch is None:
        print("无法确定默认分支，网络或仓库不可达。")
        return 1
    print(f"默认分支 = {branch}\n")

    manifest = {"repo": REPO, "branch": branch, "files": {}}
    for relative in FILES:
        status, body = fetch(
            f"https://raw.githubusercontent.com/{REPO}/{branch}/{relative}"
        )
        record = {"status": status, "bytes": len(body)}
        if status == 200:
            target = OUT / relative.replace("/", "__")
            target.write_bytes(body)
            record["saved"] = str(target)
        elif status == 404:
            record["note"] = "上游不存在该文件"
        manifest["files"][relative] = record
        print(f"{relative}: HTTP {status} {record.get('note', '')} {len(body)} bytes")

    (OUT / "fetch-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
