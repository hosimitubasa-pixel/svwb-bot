"""验证「游戏内坐标 = 发送坐标 / scale」假设：只移动鼠标，不点击。"""
import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce
from PIL import ImageGrab

HWND = 0x2B3044E
WIN_LEFT, WIN_TOP = 31, 36
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]

# 假设游戏把窗口像素按 (1.837, 1.749) 缩放成自己的输入坐标。
SX_SCALE, SY_SCALE = 1.837, 1.749

# 目标：窗口相对坐标（换牌界面「决定」按钮中心）
TARGETS = [("决定按钮", 1199, 356), ("左侧空白", 400, 400)]

ce.set_target(HWND)
ce.ensure_foreground(HWND)
time.sleep(0.4)

for name, rx, ry in TARGETS:
    sx = WIN_LEFT + int(round(rx / SX_SCALE))
    sy = WIN_TOP + int(round(ry / SY_SCALE))
    print(f"{name}: 窗口内({rx},{ry}) -> 发送屏幕({sx},{sy})")
    ce.move_to(sx, sy, steps=10)
    time.sleep(0.5)
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
    out = rf"E:\dswork\cardbot\tools\sv2\_cal_{rx}_{ry}.png"
    ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True).save(out)
    print(f"  已存 {out}")
