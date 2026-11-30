import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce

u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
u32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]


def cur():
    p = wintypes.POINT()
    u32.GetCursorPos(ctypes.byref(p))
    return (p.x, p.y)


print("初始光标:", cur())

# DPI 感知状态
try:
    aware = ctypes.WinDLL("shcore").GetProcessDpiAwareness(None, ctypes.byref(ctypes.c_int()))
except Exception as exc:
    aware = f"n/a {exc}"
print("DPI awareness:", aware)

# 屏幕物理尺寸
print(f"屏幕 {u32.GetSystemMetrics(0)}x{u32.GetSystemMetrics(1)}")

target = (1000, 700)
print(f"\n-> ce.move_to{target}")
ce.move_to(*target)
time.sleep(0.35)
got = cur()
print(f"   实际光标 {got}   偏差 {(got[0]-target[0], got[1]-target[1])}")

print(f"\n-> 直接 SetCursorPos{target}")
u32.SetCursorPos(*target)
time.sleep(0.25)
got2 = cur()
print(f"   实际光标 {got2}   偏差 {(got2[0]-target[0], got2[1]-target[1])}")
