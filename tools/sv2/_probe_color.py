# -*- coding: utf-8 -*-
"""全高度扫描，定位手牌费用圆所在 y 带与 x 中心。"""
import numpy as np
from PIL import Image

P = r'E:\dswork\cardbot\tools\sv2\_shot.png'
im = Image.open(P).convert('RGB')
a = np.asarray(im).astype(int)
H, W, _ = a.shape
R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]

# 费用圆：亮绿且偏黄 (R 不低)，青色高亮边框：G 高但 R 很低
cost = (G > 150) & (G - B > 55) & (R > 95) & (G - R > 20)
print('cost mask total px', cost.sum())

rows = cost.sum(axis=1)
print('\n--- rows with many cost-green px (y: count) ---')
cand = [(y, int(rows[y])) for y in range(H) if rows[y] > 60]
# 聚合成带
bands = []
for y, c in cand:
    if bands and y - bands[-1][1] <= 4:
        bands[-1][1] = y
        bands[-1][2] += c
    else:
        bands.append([y, y, c])
for b in bands:
    print(f'  y {b[0]}..{b[1]}  total={b[2]}')

print('\n--- best band detail ---')
if bands:
    best = max(bands, key=lambda b: b[2])
    y0, y1 = best[0], best[1]
    band = cost[y0:y1 + 1, :]
    cols = band.sum(axis=0)
    runs = []
    inr = False
    start = 0
    for x, v in enumerate(cols):
        if v >= 6 and not inr:
            start, inr = x, True
        elif v < 6 and inr:
            if x - start >= 14:
                runs.append((start, x - 1))
            inr = False
    if inr and len(cols) - start >= 14:
        runs.append((start, len(cols) - 1))
    print(f'band y{y0}..{y1}: {len(runs)} circles')
    for s, e in runs:
        print(f'  x {s}..{e}  w={e-s+1}  center={(s+e)//2}')
