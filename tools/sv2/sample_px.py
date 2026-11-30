"""采样截图像素颜色（HSV + RGB），用于确定 UI 元素的颜色阈值。

用法：
    python sample_px.py --img shot.png --points "570,1140;600,1150"
    python sample_px.py --img shot.png --grid 20 10        # 均匀网格总览
    python sample_px.py --img shot.png --rect 540,1100,640,1180   # 区域统计
"""
from __future__ import annotations

import argparse
import sys
from collections import Counter

import numpy as np
from PIL import Image


def rgb_hsv(px: tuple[int, int, int]) -> tuple[int, int, int]:
    r, g, b = [c / 255.0 for c in px]
    mx, mn = max(r, g, b), min(r, g, b)
    d = mx - mn
    if d == 0:
        hh = 0.0
    elif mx == r:
        hh = (60 * ((g - b) / d)) % 360
    elif mx == g:
        hh = 60 * ((b - r) / d) + 120
    else:
        hh = 60 * ((r - g) / d) + 240
    ss = 0.0 if mx == 0 else d / mx
    return int(hh / 360 * 255), int(ss * 255), int(mx * 255)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--img", required=True)
    ap.add_argument("--points", default=None)
    ap.add_argument("--grid", nargs=2, type=int, default=None)
    ap.add_argument("--rect", default=None, help="x0,y0,x1,y1")
    ap.add_argument("--patch", type=int, default=1, help="附近取 patch x patch 平均")
    args = ap.parse_args()

    img = Image.open(args.img).convert("RGB")
    a = np.asarray(img, dtype=np.uint8)
    print(f"image size = {img.size}")

    if args.points:
        for item in args.points.split(";"):
            item = item.strip()
            if not item:
                continue
            x, y = [int(t) for t in item.split(",")]
            p = args.patch
            x0, y0 = max(0, x - p), max(0, y - p)
            x1, y1 = min(a.shape[1], x + p + 1), min(a.shape[0], y + p + 1)
            block = a[y0:y1, x0:x1].reshape(-1, 3)
            mean = tuple(int(v) for v in block.mean(axis=0))
            print(f"({x},{y}) RGB={mean} HSV={rgb_hsv(mean)}")
        return 0

    if args.rect:
        x0, y0, x1, y1 = [int(t) for t in args.rect.split(",")]
        block = a[y0:y1, x0:x1].reshape(-1, 3)
        print(f"rect {x0},{y0},{x1},{y1} n={len(block)}")
        mean = tuple(int(v) for v in block.mean(axis=0))
        print(f"  mean RGB={mean} HSV={rgb_hsv(mean)}")
        q = Counter(map(tuple, (block // 32 * 32).tolist()))
        for color, cnt in q.most_common(8):
            print(f"  {color} x{cnt}  HSV={rgb_hsv(color)}")
        return 0

    if args.grid:
        gx, gy = args.grid
        for j in range(gy):
            y = int((j + 0.5) * a.shape[0] / gy)
            row = []
            for i in range(gx):
                x = int((i + 0.5) * a.shape[1] / gx)
                px = tuple(int(v) for v in a[y, x])
                row.append(f"({x},{y}){px}")
            print(" ".join(row))
        return 0

    print("需要 --points / --grid / --rect 之一", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
