"""下载并解压 frida-server（Android x86_64），供 MuMu 模拟器内使用。

版本必须与本机 Python frida 客户端一致，否则连接会被拒绝。
默认从 data/sv2-frida-version.txt 读版本，可用 --version 覆盖。

用法：
    python tools/sv2/fetch-frida-server.py
    python tools/sv2/fetch-frida-server.py --version 17.24.1
"""

from __future__ import annotations

import argparse
import lzma
import pathlib
import sys
import urllib.request

ROOT = pathlib.Path(r"E:\dswork\cardbot")
VERSION_FILE = ROOT / "data" / "sv2-frida-version.txt"
OUT_DIR = ROOT / ".tools" / "frida"
OUT_BIN = OUT_DIR / "frida-server"


def latest_from_file() -> str:
    if VERSION_FILE.is_file():
        text = VERSION_FILE.read_text(encoding="utf-8").strip()
        if text:
            return text
    raise SystemExit(f"缺少版本文件：{VERSION_FILE}，请用 --version 指定")


def download(url: str, dest: pathlib.Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "sv2-probe"})
    with urllib.request.urlopen(req, timeout=60) as resp, dest.open("wb") as fh:
        total = 0
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            fh.write(chunk)
            total += len(chunk)
            if total % (10 << 20) < (1 << 20):
                print(f"  已下载 {total / 1024 / 1024:.1f} MB", flush=True)
    print(f"  下载完成 {total / 1024 / 1024:.1f} MB -> {dest}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", default="")
    args = parser.parse_args()

    version = args.version or latest_from_file()
    name = f"frida-server-{version}-android-x86_64"
    url = f"https://github.com/frida/frida/releases/download/{version}/{name}.xz"
    print(f"目标版本: {version}")
    print(f"下载地址: {url}")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    archive = OUT_DIR / f"{name}.xz"
    if not archive.is_file():
        download(url, archive)
    else:
        print(f"  已存在归档 {archive}，跳过下载")

    if OUT_BIN.is_file():
        OUT_BIN.unlink()
    print("  解压中…", flush=True)
    with lzma.open(archive, "rb") as src, OUT_BIN.open("wb") as dst:
        while True:
            chunk = src.read(1 << 20)
            if not chunk:
                break
            dst.write(chunk)

    size_mb = OUT_BIN.stat().st_size / 1024 / 1024
    head = OUT_BIN.read_bytes()[:4]
    ok = head == b"\x7fELF"
    print(f"  解压完成 {size_mb:.1f} MB, ELF 头={head!r} -> {OUT_BIN}")
    print("结果:", "PASS 可用于 push" if ok else "FAIL 不是 ELF")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
