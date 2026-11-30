"""临时：检测双方场地上卡牌的 x 位置（红/蓝徽章连通域）。用完即删。"""
from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image

SHOT = Path(__file__).resolve().parent / "_shot.png"
BANDS = {"enemy": (430, 620), "own": (700, 900)}
XR = (300, 2200)
CELL, NEED = 14, 0.5


def clusters_of(mask: np.ndarray) -> list[tuple[int, int, int]]:
    """按列聚类，返回 (x0, x1, 像素数)。"""
    cols = mask.sum(axis=0)
    out: list[list[int]] = []
    for x in range(XR[0], min(XR[1], len(cols))):
        if cols[x] >= 3:
            if out and x - out[-1][-1] <= 6:
                out[-1].append(x)
            else:
                out.append([x])
    return [(c[0], c[-1], int(cols[c[0]:c[-1] + 1].sum())) for c in out
            if c[-1] - c[0] >= 8]


def main() -> int:
    im = np.asarray(Image.open(SHOT).convert("RGB")).astype(int)
    R, G, B = im[..., 0], im[..., 1], im[..., 2]
    blue = (B > 110) & (B - R > 55) & (B - G > 25)
    red = (R > 130) & (R - G > 60) & (R - B > 50)
    for name, (y0, y1) in BANDS.items():
        print(f"== {name} y {y0}-{y1}")
        for label, m in (("blue", blue), ("red", red)):
            sub = m[y0:y1]
            for x0, x1, n in clusters_of(sub):
                rows = np.where(sub[:, x0:x1 + 1].sum(axis=1) > 0)[0]
                cy = y0 + int(rows.mean()) if len(rows) else 0
                print(f"   {label}: x {x0}..{x1} w={x1 - x0 + 1} "
                      f"中心=({(x0 + x1) // 2},{cy}) px={n}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
