#!/usr/bin/env python3
"""影之诗2（安卓版）Frida 驱动 —— 全程只读，不修改任何游戏数据。

职责：定位目标进程 -> attach -> 加载 JS 探针 -> 回传输出。

设计约定：
  * 不做 spawn（spawn 会改变游戏的启动方式，可能触发风控，也偏离「用户自己打一局」）。
  * 只 attach 到已经存在的进程。
  * 进程查找走 frida 的设备枚举，不额外调 adb shell，避免管道捕获问题。

用法（游戏运行中）：
  python tools/sv2/android-probe.py --pkg com.netease.yzs.hd
  python tools/sv2/android-probe.py --pkg com.netease.yzs.hd --pid 12345
  python tools/sv2/android-probe.py --pkg com.netease.yzs.hd --list
"""

from __future__ import annotations

import argparse
import pathlib
import sys
import time

TOOLS_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_SCRIPT = TOOLS_DIR / "probe-il2cpp.js"


def get_device(timeout: int = 10):
    import frida

    errors = []
    for maker in ("get_usb_device", "get_remote_device", "get_local_device"):
        fn = getattr(frida, maker, None)
        if fn is None:
            continue
        try:
            dev = fn(timeout=timeout) if maker != "get_local_device" else fn()
            return dev, maker
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{maker}: {exc}")
    raise RuntimeError("无法连接 frida 设备:\n  " + "\n  ".join(errors))


def list_candidates(device, pkg: str) -> list:
    """列出与该包名相关的进程/应用。"""
    hits = []
    try:
        for p in device.enumerate_processes():
            if pkg in p.name or p.name == pkg:
                hits.append(("process", p.pid, p.name))
    except Exception as exc:  # noqa: BLE001
        print(f"[!] 枚举进程失败: {exc}", file=sys.stderr)
    try:
        for a in device.enumerate_applications():
            ident = getattr(a, "identifier", "") or ""
            name = getattr(a, "name", "") or ""
            if pkg in ident or pkg in name:
                hits.append(("application", getattr(a, "pid", 0), f"{name} ({ident})"))
    except Exception as exc:  # noqa: BLE001
        print(f"[!] 枚举应用失败: {exc}", file=sys.stderr)
    return hits


def resolve_pid(device, pkg: str, explicit: int | None) -> tuple[int, str]:
    if explicit:
        return explicit, f"显式指定 pid={explicit}"

    hits = list_candidates(device, pkg)
    running = [h for h in hits if h[0] == "process" and h[1]]
    if not running:
        apps = [h for h in hits if h[0] == "application"]
        if apps:
            raise SystemExit(
                f"游戏已安装但未在运行：{apps[0][2]}\n"
                f"请先在模拟器里启动游戏并进入对局，然后再运行本脚本。"
            )
        raise SystemExit(f"找不到包 {pkg} 的进程；请确认游戏已启动。")

    running.sort(key=lambda h: -h[1])
    return running[0][1], f"自动定位 {running[0][2]} pid={running[0][1]}"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="影之诗2 安卓版 Frida 只读探针驱动")
    ap.add_argument("--pkg", default="com.netease.yzs.hd", help="目标包名")
    ap.add_argument("--pid", type=int, default=None, help="直接指定 pid，跳过查找")
    ap.add_argument("--script", default=str(DEFAULT_SCRIPT), help="要加载的 JS 探针")
    ap.add_argument("--list", action="store_true", help="只列出相关进程/应用后退出")
    ap.add_argument("--timeout", type=int, default=25, help="等待 JS 输出的秒数")
    args = ap.parse_args(argv)

    try:
        import frida
    except ImportError:
        print("[!] 未安装 frida Python 包", file=sys.stderr)
        return 2

    device, how = get_device()
    print(f"[*] 设备: {device}  (via {how})")

    if args.list:
        hits = list_candidates(device, args.pkg)
        if not hits:
            print(f"[*] 没有与 {args.pkg} 相关的进程/应用")
        for kind, pid, name in hits:
            print(f"  {kind:12s} pid={pid:<8} {name}")
        return 0

    pid, why = resolve_pid(device, args.pkg, args.pid)
    print(f"[*] 目标: {why}")

    script_path = pathlib.Path(args.script)
    if not script_path.is_file():
        print(f"[!] 脚本不存在: {script_path}", file=sys.stderr)
        return 2
    source = script_path.read_text(encoding="utf-8")

    session = device.attach(pid)
    print(f"[*] attach 成功")

    done = {"v": False}

    def on_message(message, data):
        mtype = message.get("type")
        if mtype == "log":
            print(message.get("payload", ""))
            if "探针结束" in str(message.get("payload", "")):
                done["v"] = True
        elif mtype == "send":
            print(message.get("payload", ""))
        elif mtype == "error":
            print("[!] JS 错误:\n" + str(message.get("stack") or message))
            done["v"] = True

    script = session.create_script(source, runtime="v8")
    script.on("message", on_message)
    script.load()
    print("[*] 探针已注入（只读）\n")

    deadline = time.time() + args.timeout
    while time.time() < deadline and not done["v"]:
        time.sleep(0.2)

    try:
        session.detach()
        print("[*] 已断开")
    except Exception:  # noqa: BLE001
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
