"""临时：用卡面上的蓝(生命)/红(攻击)徽章定位卡面（用完即删）。"""
import numpy as np
from PIL import Image

im = np.asarray(Image.open("_shot.png").convert("RGB"), dtype=np.int16)
H, W, _ = im.shape
R, G, B = im[:, :, 0], im[:, :, 1], im[:, :, 2]

blue = (B > 110) & (B - R > 55) & (B - G > 25)
red = (R > 130) & (R - G > 60) & (R - B > 50)


def blobs(mask, cell=14, need=0.5, ymin=100, ymax=1080, xmin=380, xmax=2050):
    gh, gw = H // cell, W // cell
    m = mask[: gh * cell, : gw * cell].reshape(gh, cell, gw, cell).mean(axis=(1, 3))
    ys, xs = np.where(m > need)
    hits, seen = [], set()
    for y, x in zip(ys, xs):
        if (y, x) in seen:
            continue
        cy, cx = y * cell + cell // 2, x * cell + cell // 2
        if not (ymin <= cy <= ymax and xmin <= cx <= xmax):
            continue
        # 洪水合并相邻格
        stack, comp = [(y, x)], []
        seen.add((y, x))
        while stack:
            cy0, cx0 = stack.pop()
            comp.append((cy0, cx0))
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    n = (cy0 + dy, cx0 + dx)
                    if n in seen:
                        continue
                    ny, nx = n
                    if 0 <= ny < gh and 0 <= nx < gw and m[ny, nx] > need:
                        seen.add(n)
                        stack.append(n)
        ys2 = [c[0] for c in comp]
        xs2 = [c[1] for c in comp]
        hits.append(
            (
                int((min(ys2) * cell + max(ys2) * cell + cell) // 2),
                int((min(xs2) * cell + max(xs2) * cell + cell) // 2),
                len(comp),
            )
        )
    hits.sort()
    return hits


for tag, mask in (("蓝(生命)", blue), ("红(攻击)", red)):
    print(f"--- {tag} 簇 (y, x, 格数) ---")
    for cy, cx, n in blobs(mask):
        if n >= 3:
            print(f"  y={cy:5d} x={cx:5d} 格={n}")
