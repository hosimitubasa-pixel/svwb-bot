import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce
import ui_act as ua
from PIL import ImageGrab

HWND = 0x2B3044E
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]

# 「决定」按钮：显示坐标 (983,292) × 1.2197 -> 窗口相对 (1199,356) -> 屏幕 +(31,36)
SX, SY = 1230, 392
print(f"点击「决定」屏幕({SX},{SY})")
ce.set_target(HWND)
print("前台:", ce.ensure_foreground(HWND))
time.sleep(0.5)
ce.click_at(SX, SY, button="left", settle=1.6)
time.sleep(2.0)

r = wintypes.RECT()
u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True).save(
    r"E:\dswork\cardbot\tools\sv2\_after_ok.png")
print("已存 _after_ok.png")
