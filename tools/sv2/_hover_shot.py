"""把鼠标移到指定屏幕坐标，截图看 hover 反馈，判断命中哪张手牌。用法: _hover_shot.py <x> <y> [输出名]"""
from __future__ import annotations

import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import click_exec as ce  # noqa: E402
import ui_act as ua  # noqa: E402
from PIL import ImageGrab  # noqa: E402


def main() -> int:
    x, y = int(sys.argv[1]), int(sys.argv[2])
    tag = sys.argv[3] if len(sys.argv) > 3 else "hover"
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)
    ce.ensure_foreground(hwnd)
    print(f"-- 移动鼠标到 ({x},{y})")
    ce.move_to(x, y, steps=8)
    time.sleep(0.9)
    import ctypes
    from ctypes import wintypes

    u32 = ctypes.WinDLL("user32", use_last_error=True)
    u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r))
    pt = wintypes.POINT()
    u32.GetCursorPos(ctypes.byref(pt))
    print(f"   系统光标实际位置 = ({pt.x},{pt.y})  窗口 rect=({r.left},{r.top})")
    print(f"   窗口内相对 = ({pt.x - r.left},{pt.y - r.top})")

    img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True)
    out = Path(__file__).with_name(f"_{tag}.png")
    img.save(out)
    print(f"   截图 {out.name} {img.size}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
