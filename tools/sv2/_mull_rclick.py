import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce
from PIL import ImageGrab

HWND = 0x2B3044E
WIN_LEFT, WIN_TOP = 31, 36  # 窗口左上角屏幕坐标
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]


def shot(name):
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
    img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True)
    img.save(rf"E:\dswork\cardbot\tools\sv2\{name}")


# 第 4 张（3费 玛纳利亚宝杖·玛奇）窗口相对坐标 -> 屏幕坐标
rx, ry = 863, 524
sx, sy = WIN_LEFT + rx, WIN_TOP + ry
print(f"右键点击第4张 相对({rx},{ry}) 屏幕({sx},{sy})")

print("前台:", ce.ensure_foreground(HWND))
time.sleep(0.5)
ce.click_at(sx, sy, button="right", settle=1.0)
time.sleep(0.8)
shot("_mull2.png")
print("已存 _mull2.png")
