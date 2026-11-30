"""用费用圆内的白色数字定位手牌，输出每张卡的可点击屏幕坐标。

费用数字是纯白，不会像卡片顶部青绿发光条那样连片，是最稳的特征。
用法: _detect_hand.py [--band y0 y1] [--merge 20] [--thr 0.2]
"""
from __future__ import annotations

import ctypes
import sys
from ctypes import wintypes
from pathlib import Path

import numpy as np
from PIL import ImageGrab

sys.path.insert(0, str(Path(__file__).resolve().parent))
import ui_act as ua  # noqa: E402


def grab(hwnd: int) -> tuple[np.ndarray, tuple[int, int]]:
    u32 = ctypes.WinDLL("user32", use_last_error=True)
    u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    r = wintypes.RECT()
    u32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r))
    img = ImageGrab.grab(bbox=(r.left, r.top, r.right, r.bottom), all_screens=True).convert("RGB")
    return np.asarray(img), (r.left, r.top)


def main() -> int:
    y0, y1, merge, thr_frac = 1155, 1210, 22, 0.20
    argv = sys.argv[1:]
    for i, a in enumerate(argv):
        if a == "--band":
            y0, y1 = int(argv[i + 1]), int(argv[i + 2])
        elif a == "--merge":
            merge = int(argv[i + 1])
        elif a == "--thr":
            thr_frac = float(argv[i + 1])

    hwnd = ua.find_game_hwnd()
    arr, (left, top) = grab(hwnd)
    h, w, _ = arr.shape

    R = arr[:, :, 0].astype(np.int16)
    G = arr[:, :, 1].astype(np.int16)
    B = arr[:, :, 2].astype(np.int16)
    # 纯白数字
    white = (R > 215) & (G > 215) & (B > 215)
    band = white[y0:y1, :]
    colsum = band.sum(axis=0)

    thr = max(4, int(colsum.max() * thr_frac))
    on = colsum > thr
    raw = []
    s = None
    for x, v in enumerate(on):
        if v and s is None:
            s = x
        elif not v and s is not None:
            if x - s >= 4:
                raw.append((s, x - 1))
            s = None
    if s is not None:
        raw.append((s, len(on) - 1))

    merged: list[list[int]] = []
    for a, b in raw:
        if merged and a - merged[-1][1] <= merge:
            merged[-1][1] = b
        else:
            merged.append([a, b])

    print(f"窗口 {w}x{h} 带 y={y0}..{y1} 白段 {len(raw)} -> 合并 {len(merged)} (阈值 {thr})")
    xs, ys = [], []
    for a, b in merged:
        cx = (a + b) // 2
        sub = band[:, a:b + 1]
        rows = np.where(sub.any(axis=1))[0]
        cy = y0 + int(rows.mean()) if len(rows) else (y0 + y1) // 2
        xs.append(cx)
        ys.append(cy)
        print(f"   x {a:4d}-{b:4d} 宽 {b-a+1:3d} 中心 {cx:4d} y≈{cy}  屏幕({cx+left},{cy+top})")

    if len(xs) >= 2:
        gaps = [xs[i + 1] - xs[i] for i in range(len(xs) - 1)]
        print(f"间距 {gaps}")

    # 出牌点击点：费用圆下方卡面中部
    print(f"\n出牌点击点（屏幕，第 i 张 = 第 i 个）:")
    for i, (x, y) in enumerate(zip(xs, ys), 1):
        print(f"   #{i} ({x + left},{y + 30 + top})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
