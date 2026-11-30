# -*- coding: utf-8 -*-
"""手牌槽位检测（全宽自适应）。

用法：
    python _handslots.py                  # 抓图并打印槽位
    python _handslots.py --shot x.png     # 分析已有截图
    python _handslots.py --json           # 输出 JSON

原理：
    手牌每张卡左上角有一个圆形费用数字。该圆是「亮绿偏黄」，
    而卡牌可出时的高亮边框是「青色」（G 高但 R 很低）。
    用 R 通道把两者分开，再在全宽范围按列扫描找圆。

关键教训（2026-10 实测）：
    费用圆的 y 带随窗口布局变化，**不能硬编码**。
    曾把 BAND 写死成 1160~1205，实际窗口重开后是 1057~1115，
    偏了 90px，导致检测长期只抓到噪声碎片。
    因此这里按行能量自动定位 y 带。
"""
import json
import sys

import numpy as np
from PIL import Image

SHOT = r'E:\dswork\cardbot\tools\sv2\_shot.png'
HWND = 0x1c008e4

# 费用圆颜色：亮绿偏黄。R 必须够高，否则会吃进青色高亮边框。
COST_R_MIN = 95
COST_G_MIN = 150
COST_GB_DIFF = 55
COST_GR_DIFF = 20

# 行带判定：该行费用绿像素数超过此值才算候选行
ROW_MIN_PX = 60
# 列的圆判定
COL_MIN_PX = 6
# 圆的宽度下限，用于滤掉相邻高亮边框产生的碎片（实测碎片宽 14~20）
CIRCLE_MIN_W = 40


def cost_mask(a):
    R, G, B = a[:, :, 0], a[:, :, 1], a[:, :, 2]
    return ((G > COST_G_MIN) & (G - B > COST_GB_DIFF)
            & (R > COST_R_MIN) & (G - R > COST_GR_DIFF))


def find_band(mask):
    """按行能量找费用圆所在的 y 带，返回 (y0, y1)。"""
    rows = mask.sum(axis=1)
    cand = [(y, int(rows[y])) for y in range(len(rows)) if rows[y] >= ROW_MIN_PX]
    if not cand:
        return None
    bands = []
    for y, c in cand:
        if bands and y - bands[-1][1] <= 4:
            bands[-1][1] = y
            bands[-1][2] += c
        else:
            bands.append([y, y, c])
    best = max(bands, key=lambda b: b[2])
    return best[0], best[1]


def find_circles(mask, y0, y1):
    """在给定 y 带内按列扫描，返回费用圆中心 x 列表（升序）。"""
    band = mask[y0:y1 + 1, :]
    cols = band.sum(axis=0)
    runs = []
    inr = False
    start = 0
    for x, v in enumerate(cols):
        if v >= COL_MIN_PX and not inr:
            start, inr = x, True
        elif v < COL_MIN_PX and inr:
            if x - start >= CIRCLE_MIN_W:
                runs.append((start, x - 1))
            inr = False
    if inr and len(cols) - start >= CIRCLE_MIN_W:
        runs.append((start, len(cols) - 1))
    return [(s + e) // 2 for s, e in runs]


def detect(shot_path=SHOT):
    im = Image.open(shot_path).convert('RGB')
    a = np.asarray(im).astype(int)
    mask = cost_mask(a)
    band = find_band(mask)
    if band is None:
        return {'ok': False, 'reason': 'no cost-green rows found', 'size': im.size}
    y0, y1 = band
    xs = find_circles(mask, y0, y1)
    if not xs:
        return {'ok': False, 'reason': 'no circles in band',
                'band': [y0, y1], 'size': im.size}
    # 相邻圆心间距的中位数，用于推出最后一个圆右侧的可点边界
    gaps = [xs[i + 1] - xs[i] for i in range(len(xs) - 1)]
    step = int(np.median(gaps)) if gaps else 220
    # 折叠手牌的可点区规则：第 N 张卡占 [圆心N, 圆心N+1)
    # 点中点最稳（左卡压右卡，点在两圆之间属于左侧那张）
    click_xs = []
    for i, x in enumerate(xs):
        right = xs[i + 1] if i + 1 < len(xs) else x + step
        click_xs.append((x + right) // 2)
    return {
        'ok': True,
        'size': im.size,
        'band_y': [y0, y1],
        'band_center_y': (y0 + y1) // 2,
        'count': len(xs),
        'circles': xs,
        'step': step,
        'click_xs': click_xs,
    }


def main():
    shot = SHOT
    as_json = False
    argv = sys.argv[1:]
    i = 0
    while i < len(argv):
        if argv[i] == '--shot' and i + 1 < len(argv):
            shot = argv[i + 1]
            i += 2
        elif argv[i] == '--json':
            as_json = True
            i += 1
        else:
            i += 1

    if shot == SHOT:
        sys.path.insert(0, r'E:\dswork\cardbot\tools\sv2')
        import grab_window as gw
        gw.capture(HWND, shot, scale=1.0)

    r = detect(shot)
    if as_json:
        print(json.dumps(r, ensure_ascii=False))
        return
    if not r['ok']:
        print('检测失败:', r.get('reason'), r)
        return
    print('窗口尺寸 %s  费用圆 y 带 %s (中心 %s)' % (
        r['size'], r['band_y'], r['band_center_y']))
    print('手牌 %d 张，间距 %d' % (r['count'], r['step']))
    for i, (c, k) in enumerate(zip(r['circles'], r['click_xs']), 1):
        print('  #%d 圆心=%d  可点=%d' % (i, c, k))


if __name__ == '__main__':
    main()
