"""临时：把鼠标停到指定屏幕点，等布局稳定后截图，检测绿色费用圆的 y 分布。
用法: _probe2.py <screen_x> <screen_y>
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
BANDS = [(650, 960), (1000, 1185), (1186, 1330)]


def main() -> int:
    hx, hy = int(sys.argv[1]), int(sys.argv[2])
    hwnd = ua.find_game_hwnd()
    ce.set_target(hwnd)
    ce.move_to(hx, hy)
    time.sleep(1.1)
    gw.capture(hwnd, str(SHOT), scale=1.0)
    im = np.asarray(Image.open(SHOT).convert("RGB")).astype(int)
    R, G, B = im[..., 0], im[..., 1], im[..., 2]
    print(f"[hover] screen=({hx},{hy}) shot={im.shape}")
    for y0, y1 in BANDS:
        m = (G[y0:y1] > 135) & (G[y0:y1] - R[y0:y1] > 45) & (G[y0:y1] - B[y0:y1] > 45)
        cols = m.sum(axis=0)
        xs = [x for x in range(300, min(2498, len(cols))) if cols[x] >= 4]
        clusters: list[list[int]] = []
        for x in xs:
            if clusters and x - clusters[-1][-1] <= 10:
                clusters[-1].append(x)
            else:
                clusters.append([x])
        pts = []
        for c in clusters:
            if c[-1] - c[0] + 1 < 30:
                continue
            cx = (c[0] + c[-1]) // 2
            sub = m[:, c[0]: c[-1] + 1]
            rows = np.where(sub.sum(axis=1) > 0)[0]
            cy = y0 + int(rows.mean()) if len(rows) else 0
            pts.append((cx, cy))
        print(f"[band {y0}-{y1}] {len(pts)}")
        for cx, cy in pts:
            print(f"    ({cx},{cy})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
