import ctypes
import sys
from ctypes import wintypes

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
from PIL import Image, ImageGrab

HWND = 0x2B3044E
u32 = ctypes.WinDLL("user32", use_last_error=True)
u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
r = wintypes.RECT()
u32.GetWindowRect(wintypes.HWND(HWND), ctypes.byref(r))
print(f"rect={r.left},{r.top},{r.right},{r.bottom}")

img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True)
img.save(r"E:\dswork\cardbot\tools\sv2\_now.png")
print(f"整图 {img.size}")

# 裁手牌区：窗口内底部 55%~100% 高、右侧 25%~100% 宽
w, h = img.size
crop = img.crop((int(w * 0.25), int(h * 0.70), w, h))
crop.save(r"E:\dswork\cardbot\tools\sv2\_now_hand.png")
print(f"手牌裁剪区 {crop.size}  (原图偏移 x={int(w*0.25)}, y={int(h*0.70)})")
