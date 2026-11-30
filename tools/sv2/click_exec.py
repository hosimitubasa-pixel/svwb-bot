"""向游戏窗口发送鼠标/键盘输入（用户已授权模拟点击执行操作）。

安全约定：
    * 只发输入，绝不写游戏内存。
    * 每次点击前后可选截图，便于事后核对。
    * 有 --dry-run 模式，只打印将要点哪里、不真的点。

坐标一律用**屏幕坐标**。截图坐标 -> 屏幕坐标请用 calibrate_ui.to_screen。

用法：
    # 悬停验证：不动手点击，靠游戏自己的悬浮提示确认坐标对不对
    python click_exec.py --pid 11600 --hwnd 0x1a803d6 --hover 944,1236 --shot hover.png

    # 真点击
    python click_exec.py --pid 11600 --click 2313,604

    # 只看会做什么
    python click_exec.py --pid 11600 --click 2313,604 --dry-run
"""
from __future__ import annotations

import argparse
import ctypes
import sys
import time
from ctypes import wintypes
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import grab_window as G  # noqa: E402

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
SW_RESTORE = 9


def _screen_size() -> tuple[int, int]:
    return (int(user32.GetSystemMetrics(0)), int(user32.GetSystemMetrics(1)))


def foreground_hwnd() -> int:
    return int(user32.GetForegroundWindow() or 0)


def ensure_foreground(hwnd: int) -> bool:
    """把游戏窗口切到前台。

    Windows 有前台锁定：非前台进程直接调 SetForegroundWindow 常常静默失败。
    标准绕法是把当前线程的输入队列挂到"当前前台窗口的线程"上再调，成功后再摘掉。
    """
    if foreground_hwnd() == hwnd:
        return True
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, SW_RESTORE)
        time.sleep(0.25)

    cur_tid = kernel32.GetCurrentThreadId()
    attached: list[int] = []
    for target in (hwnd, foreground_hwnd()):
        if not target:
            continue
        tid = user32.GetWindowThreadProcessId(target, None)
        if tid and tid != cur_tid and tid not in attached:
            if user32.AttachThreadInput(cur_tid, tid, True):
                attached.append(tid)
    try:
        user32.BringWindowToTop(hwnd)
        user32.SetForegroundWindow(hwnd)
        user32.SetFocus(hwnd)
    finally:
        for tid in attached:
            user32.AttachThreadInput(cur_tid, tid, False)

    time.sleep(0.2)
    return foreground_hwnd() == hwnd


# mouse_event 是全局输入注入：游戏不在前台时，点击会落到**当前前台窗口**上。
# 实测踩过：窗口被浏览器挡着时点「结束回合」完全无效，回合没结束，
# 而点击实际打在了浏览器上。所以每次点击/拖拽前都强制置前。
_TARGET: dict[str, int] = {"hwnd": 0}


def set_target(hwnd: int) -> None:
    """显式指定目标窗口；不设则自动按游戏 pid 查找。"""
    _TARGET["hwnd"] = int(hwnd or 0)


def _target_hwnd() -> int:
    if _TARGET["hwnd"]:
        return _TARGET["hwnd"]
    try:
        from ui_act import find_game_hwnd  # 延迟导入，绕开 ui_act <-> click_exec 循环

        h = int(find_game_hwnd() or 0)
    except Exception:  # noqa: BLE001
        return 0
    if h:
        _TARGET["hwnd"] = h
    return h


def ensure_front() -> None:
    """点击/拖拽前把游戏窗口切到前台。已在前面时是空操作。"""
    h = _target_hwnd()
    if h and foreground_hwnd() != h:
        ensure_foreground(h)


def move_to(x: int, y: int, steps: int = 6) -> None:
    """移动光标到 (x,y)，走绝对坐标。

    两个坑都在这一个函数里踩过：
    * SetCursorPos 只挪光标、不产生输入事件，Unity 走 Raw Input 完全看不到；
    * mouse_event 的**相对**位移会被 Windows 指针加速放大（实测约 1.75 倍），
      目标点会被送出窗口外。

    所以用 MOUSEEVENTF_ABSOLUTE：它按全屏归一化坐标定位，不受加速影响，
    同时又是真实输入事件。分几步走，让游戏有机会刷新 hover。
    """
    sw, sh = _screen_size()
    maxv = 65535

    def _abs(px: int, py: int) -> tuple[int, int]:
        vx = int(round(px * maxv / max(1, sw - 1)))
        vy = int(round(py * maxv / max(1, sh - 1)))
        return max(0, min(maxv, vx)), max(0, min(maxv, vy))

    pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    if pt.x == int(x) and pt.y == int(y):
        vx, vy = _abs(int(x), int(y))
        user32.mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, vx, vy, 0, 0)
        time.sleep(0.02)
        return

    for i in range(1, max(1, steps) + 1):
        px = pt.x + (int(x) - pt.x) * i // steps
        py = pt.y + (int(y) - pt.y) * i // steps
        vx, vy = _abs(px, py)
        user32.mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, vx, vy, 0, 0)
        time.sleep(0.012)
    # 收尾：确保最后一步精确落在目标上
    vx, vy = _abs(int(x), int(y))
    user32.mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, vx, vy, 0, 0)


def click_at(x: int, y: int, button: str = "left", hold: float = 0.06,
             settle: float = 0.20) -> None:
    """在 (x,y) 单击。

    Unity 处理 WM_MOUSEMOVE 有延迟：实测只等 50ms 就按下鼠标时，点击会落在
    **上一个**光标位置上（表现为点「启动」按钮却把面板关掉了）。所以这里先移动、
    等一会儿、再移动一次确认，然后才按键。
    """
    ensure_front()
    down = MOUSEEVENTF_LEFTDOWN if button == "left" else MOUSEEVENTF_RIGHTDOWN
    up = MOUSEEVENTF_LEFTUP if button == "left" else MOUSEEVENTF_RIGHTUP
    move_to(x, y)
    time.sleep(settle)
    move_to(x, y)
    time.sleep(0.08)
    user32.mouse_event(down, 0, 0, 0, 0)
    time.sleep(hold)
    user32.mouse_event(up, 0, 0, 0, 0)


def drag(from_xy: tuple[int, int], to_xy: tuple[int, int], steps: int = 12,
         hold: float = 0.12) -> None:
    """按下 - 分步移动 - 松开。影之诗的攻击/出牌常常是拖拽。"""
    ensure_front()
    move_to(*from_xy)
    time.sleep(0.06)
    user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    time.sleep(hold)
    x0, y0 = from_xy
    x1, y1 = to_xy
    for i in range(1, steps + 1):
        move_to(int(x0 + (x1 - x0) * i / steps), int(y0 + (y1 - y0) * i / steps))
        time.sleep(0.015)
    time.sleep(0.08)
    user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)


def key_tap(vk: int, hold: float = 0.08) -> None:
    """发送一次按键。

    实测 keybd_event(vk, 0, ...) 把扫描码传 0 时 Unity 收不到按键（Space
    结束回合无效），所以先用 MapVirtualKeyW 取真实扫描码再发送。
    """
    scan = user32.MapVirtualKeyW(vk, 0)
    user32.keybd_event(vk, scan, 0, 0)
    time.sleep(hold)
    user32.keybd_event(vk, scan, 0x0002, 0)  # KEYEVENTF_KEYUP


def point_in_rect(x: int, y: int, rect: list[int]) -> bool:
    left, top, w, h = rect
    return left <= x < left + w and top <= y < top + h


def resolve_window(pid: int, hwnd_arg: str | None) -> dict:
    wins = G.list_windows(pid)
    if not wins:
        raise RuntimeError(f"pid {pid} 没有窗口")
    if hwnd_arg:
        w = next((w for w in wins if w["hwnd"].lower() == hwnd_arg.lower()), None)
        if w is None:
            raise RuntimeError(f"找不到 hwnd {hwnd_arg}")
        return w
    vis = [w for w in wins if w["visible"] and not w["minimized"]]
    return max(vis or wins, key=lambda w: w["rect"][2] * w["rect"][3])


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, default=11600)
    ap.add_argument("--hwnd", default=None)
    ap.add_argument("--hover", default=None, help="x,y  仅移动光标")
    ap.add_argument("--click", default=None, help="x,y  左键单击")
    ap.add_argument("--rclick", default=None, help="x,y  右键单击")
    ap.add_argument("--drag", default=None, help="x0,y0,x1,y1  拖拽")
    ap.add_argument("--key", default=None, help="单键名，如 space / esc / enter")
    ap.add_argument("--shot", default=None, help="执行后截图到该路径")
    ap.add_argument("--settle", type=float, default=0.45, help="操作后等待秒数再截图")
    ap.add_argument("--no-foreground", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--times", type=int, default=1)
    ap.add_argument("--hold", type=float, default=None,
                    help="鼠标按下持续时间(秒)；『结束回合』按钮有长按进度环，需 1.0 左右")
    args = ap.parse_args()

    win = resolve_window(args.pid, args.hwnd)
    hwnd = int(win["hwnd"], 0)
    rect = win["rect"]
    print(f"[info] 窗口 {win['hwnd']} rect={rect} 前台={hex(foreground_hwnd())}")

    if not args.no_foreground and not args.dry_run:
        ok = ensure_foreground(hwnd)
        print(f"[info] 切前台 -> {'成功' if ok else '失败'} (前台={hex(foreground_hwnd())})")
        if not ok:
            print("[warn] 窗口不是前台，游戏可能收不到点击", file=sys.stderr)

    VK = {"space": 0x20, "esc": 0x1B, "enter": 0x0D, "tab": 0x09}

    for n in range(args.times):
        if n:
            time.sleep(0.2)
        if args.hover:
            x, y = [int(t) for t in args.hover.split(",")]
            if not point_in_rect(x, y, rect):
                print(f"[error] ({x},{y}) 不在窗口内", file=sys.stderr)
                return 2
            print(f"[act] hover ({x},{y})" + (" [dry]" if args.dry_run else ""))
            if not args.dry_run:
                move_to(x, y)
        elif args.click:
            x, y = [int(t) for t in args.click.split(",")]
            if not point_in_rect(x, y, rect):
                print(f"[error] ({x},{y}) 不在窗口内", file=sys.stderr)
                return 2
            print(f"[act] click ({x},{y})" + (" [dry]" if args.dry_run else ""))
            if not args.dry_run:
                kw = {} if args.hold is None else {"hold": args.hold}
                click_at(x, y, **kw)
        elif args.rclick:
            x, y = [int(t) for t in args.rclick.split(",")]
            print(f"[act] rclick ({x},{y})" + (" [dry]" if args.dry_run else ""))
            if not args.dry_run:
                click_at(x, y, button="right")
        elif args.drag:
            x0, y0, x1, y1 = [int(t) for t in args.drag.split(",")]
            print(f"[act] drag ({x0},{y0})->({x1},{y1})" + (" [dry]" if args.dry_run else ""))
            if not args.dry_run:
                drag((x0, y0), (x1, y1))
        elif args.key:
            vk = VK.get(args.key.lower())
            if vk is None:
                print(f"[error] 未知按键 {args.key}", file=sys.stderr)
                return 2
            print(f"[act] key {args.key}" + (" [dry]" if args.dry_run else ""))
            if not args.dry_run:
                key_tap(vk)
        else:
            print("[error] 需要 --hover / --click / --rclick / --drag / --key", file=sys.stderr)
            return 2

    if args.shot and not args.dry_run:
        time.sleep(args.settle)
        size, extrema = G.capture(hwnd, args.shot, 0.5)
        print(f"[info] 截图 -> {args.shot} size={size} luma={extrema}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
