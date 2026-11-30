import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce
from PIL import ImageGrab

HWND = 0x2B3044E
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]


def shot(name):
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
    ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True).save(
        rf"E:\dswork\cardbot\tools\sv2\{name}")
    print(f"  已存 {name}")


ce.set_target(HWND)
print("前台:", ce.ensure_foreground(HWND))
time.sleep(0.5)

print("key_tap(VK_SPACE) 带真实扫描码 ...")
ce.key_tap(0x20)
time.sleep(2.5)
shot("_after_space2.png")
