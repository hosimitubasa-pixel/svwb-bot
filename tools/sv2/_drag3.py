"""临时：慢速拖拽（更长按住 + 目标处停顿），用于影之诗攻击。用完即删。
用法: _drag3.py sx sy tx ty
"""
from __future__ import annotations

import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce  # noqa: E402
import ui_act as ua  # noqa: E402

user32 = ctypes.WinDLL("user32", use_last_error=True)
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004


def abs_move(x: int, y: int) -> None:
    sw = user32.GetSystemMetrics(0)
    sh = user32.GetSystemMetrics(1)
    vx = int(round(x * 65535 / max(1, sw - 1)))
    vy = int(round(y * 65535 / max(1, sh - 1)))
    user32.mouse_event(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, vx, vy, 0, 0)


def main() -> int:
    if len(sys.argv) < 5:
        print("usage: _drag3.py sx sy tx ty")
        return 2
    sx, sy, tx, ty = (int(v) for v in sys.argv[1:5])
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)
    ce.ensure_foreground(hwnd)
    time.sleep(0.4)

    ce.move_to(sx, sy, steps=10)
    time.sleep(0.30)
    ce.move_to(sx, sy, steps=3)
    time.sleep(0.30)

    user32.mouse_event(MOUSEEVENTF_LEFTDOWN, 0, 0, 0, 0)
    time.sleep(0.40)
    # 按下后原地小抖一下，让 Unity 确认进入拖拽态
    abs_move(sx + 6, sy + 4)
    time.sleep(0.12)
    abs_move(sx, sy)
    time.sleep(0.20)

    steps = 26
    for i in range(1, steps + 1):
        abs_move(int(sx + (tx - sx) * i / steps), int(sy + (ty - sy) * i / steps))
        time.sleep(0.030)
    time.sleep(0.15)
    abs_move(tx, ty)
    time.sleep(0.45)
    user32.mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, 0)
    print(f"[drag] ({sx},{sy}) -> ({tx},{ty}) slow")
    time.sleep(2.8)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
