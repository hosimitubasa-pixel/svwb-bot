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

KEYEVENTF_KEYUP = 0x0002
VK_SPACE = 0x20


def press(vk, hold=0.09):
    u32.keybd_event(vk, 0, 0, 0)
    time.sleep(hold)
    u32.keybd_event(vk, 0, KEYEVENTF_KEYUP, 0)


def shot(name):
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
    p = rf"E:\dswork\cardbot\tools\sv2\{name}"
    ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True).save(p)
    print(f"  已存 {name}")


ce.set_target(HWND)
print("前台:", ce.ensure_foreground(HWND))
time.sleep(0.5)

print("发送 Space ...")
press(VK_SPACE)
time.sleep(2.2)
shot("_after_space.png")
