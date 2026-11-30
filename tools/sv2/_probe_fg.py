import ctypes
import sys
import time
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce

u32 = ctypes.WinDLL("user32", use_last_error=True)
GAME = 0x2B3044E


def fg():
    h = u32.GetForegroundWindow()
    t = ctypes.create_unicode_buffer(256)
    u32.GetWindowTextW(h, t, 256)
    cls = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(h, cls, 256)
    return h, cls.value, t.value


h, cls, title = fg()
print(f'调用前 前台 hwnd=0x{h:X} [{cls}] {title[:40]}  是游戏={h == GAME}')

print("\nensure_foreground:", ce.ensure_foreground(GAME))
time.sleep(0.6)
h, cls, title = fg()
print(f'调用后 前台 hwnd=0x{h:X} [{cls}] {title[:40]}  是游戏={h == GAME}')

# 用 set_target + ensure_front 这条路再试
ce.set_target(GAME)
ce.ensure_front()
time.sleep(0.4)
h, cls, title = fg()
print(f'ensure_front 后 前台 hwnd=0x{h:X} [{cls}] {title[:40]}  是游戏={h == GAME}')

# 窗口是否可见/最小化/被遮挡
print(f"\nIsWindowVisible={u32.IsWindowVisible(GAME)}  IsIconic={u32.IsIconic(GAME)}")
print(f"顶层窗口 GetTopWindow 链前 6 个:")
cur = u32.GetTopWindow(None)
n = 0
while cur and n < 6:
    t = ctypes.create_unicode_buffer(256)
    u32.GetWindowTextW(cur, t, 256)
    c2 = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(cur, c2, 256)
    if u32.IsWindowVisible(cur):
        print(f"  0x{cur:X} [{c2.value[:24]}] {t.value[:36]}{'  <== 游戏' if cur == GAME else ''}")
        n += 1
    cur = u32.GetWindow(cur, 2)  # GW_HWNDNEXT
