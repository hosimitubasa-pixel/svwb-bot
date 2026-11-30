import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
from PIL import ImageGrab

HWND = 0x2B3044E
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]

import click_exec as ce

print("前台切换:", ce.ensure_foreground(HWND))
time.sleep(0.6)

r = wintypes.RECT()
u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
print(f"rect=({r.left},{r.top},{r.right},{r.bottom}) {r.right-r.left}x{r.bottom-r.top}")

img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True)
print("截图尺寸:", img.size)
img.save(r"E:\dswork\cardbot\tools\sv2\_mull.png")
print("已存 _mull.png")
