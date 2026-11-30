"""临时：悬停手牌区等动画稳定后，检测展开态费用圆的真实位置。用完即删。
用法: _play3.py [hover_screen_x hover_screen_y]
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, r"E:\dswork\cardbot\tools\sv2")
import click_exec as ce  # noqa: E402
import grab_window as gw  # noqa: E402
import ui_act as ua  # noqa: E402

SHOT = Path(r"E:\dswork\cardbot\tools\sv2\_shot.png")


def circles(mask: np.ndarray, y0: int) -> list[tuple[int, int, int, int]]:
    """列簇 → 费用圆候选，返回 (cx, cy, w, h)。"""
    cols = mask.sum(axis=0)
    xs = [x for x in range(200, min(2498, len(cols))) if cols[x] >= 5]
    clusters: list[list[int]] = []
    for x in xs:
        if clusters and x - clusters[-1][-1] <= 8:
            clusters[-1].append(x)
        else:
            clusters.append([x])
    out = []
    for c in clusters:
        w = c[-1] - c[0] + 1
        if not 38 <= w <= 90:
            continue
        sub = mask[:, c[0]: c[-1] + 1]
        rows = np.where(sub.sum(axis=1) > 0)[0]
        if not len(rows):
            continue
        h = rows[-1] - rows[0] + 1
        if not 38 <= h <= 90:
            continue
        out.append(((c[0] + c[-1]) // 2, y0 + int(rows.mean()), w, h))
    return out


def main() -> int:
    hx = int(sys.argv[1]) if len(sys.argv) > 1 else 1991
    hy = int(sys.argv[2]) if len(sys.argv) > 2 else 1216
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)
    ce.move_to(hx, hy)
    time.sleep(1.2)
    gw.capture(hwnd, str(SHOT), scale=1.0)
    im = np.asarray(Image.open(SHOT).convert("RGB")).astype(int)
    R, G, B = im[..., 0], im[..., 1], im[..., 2]
    y0, y1 = 980, 1343
    m = (G[y0:y1] > 130) & (G[y0:y1] - R[y0:y1] > 40) & (G[y0:y1] - B[y0:y1] > 40)
    pts = circles(m, y0)
    pts.sort(key=lambda p: p[0])
    print(f"[hover] screen=({hx},{hy})  检测到 {len(pts)} 个费用圆候选")
    for cx, cy, w, h in pts:
        print(f"    cx={cx} cy={cy} w={w} h={h}")
    if len(pts) >= 2:
        gaps = [pts[i + 1][0] - pts[i][0] for i in range(len(pts) - 1)]
        print(f"[gaps] {gaps}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
