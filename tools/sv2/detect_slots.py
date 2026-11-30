"""从截图里程序化定位手牌 / 场上的卡槽，取代人工估坐标。

为什么必须程序化：实测同一手牌张数下，展开态 x 会因为「光标悬停的卡放大会推挤
邻卡」而漂移十几到几十像素，缓存旧值会点错牌（曾经因此把「密友」当成「久苑」
打出）。所以每次出牌前都要重新截图、重新检测。

做法：展开态手牌是一排紧邻的圆角矩形，卡与卡之间有一条明显更暗的缝隙。
对底部手牌带逐列求平均亮度，缝隙处会形成局部极小值，极小值之间的区段就是
一张卡。这比模板匹配稳，也不依赖具体卡面。

所有输入是 grab_window 产出的【半尺寸】截图（1249x671），输出同时给
shot 坐标和屏幕坐标，屏幕坐标 = shot * 2 + (31, 36)。
"""

from __future__ import annotations

import sys
from pathlib import Path

try:
    from PIL import Image
except ImportError:  # pragma: no cover
    print("[fatal] 需要 Pillow", file=sys.stderr)
    raise SystemExit(2)

WIN_X, WIN_Y = 31, 36
SHOT_TO_SCREEN = 2.0

# 手牌带在 shot 坐标下的纵向范围（显示图 y 430-575 → shot y 492-658）
HAND_BAND = (492, 655)
# 只在画面右侧找手牌，左侧是详情面板，会污染亮度剖面
HAND_X_RANGE = (240, 1230)

# 我方 / 敌方场面在 shot 坐标下的纵向带
OWN_BAND = (400, 470)
ENEMY_BAND = (170, 260)


def _gray_rows(im: Image.Image) -> tuple[int, int, list[list[int]]]:
    w, h = im.size
    px = im.convert("L").load()
    rows = [[px[x, y] for x in range(w)] for y in range(h)]
    return w, h, rows


def column_profile(im: Image.Image, band: tuple[int, int], xr: tuple[int, int]) -> list[float]:
    """逐列平均亮度。"""
    w, h, rows = _gray_rows(im)
    y0, y1 = max(0, band[0]), min(h, band[1])
    x0, x1 = max(0, xr[0]), min(w, xr[1])
    prof: list[float] = []
    for x in range(x0, x1):
        s = 0
        n = 0
        for y in range(y0, y1):
            s += rows[y][x]
            n += 1
        prof.append(s / n if n else 0.0)
    return prof


def find_gaps(prof: list[float], x0: int, min_drop: float, min_width: int) -> list[tuple[int, int]]:
    """在亮度剖面里找「凹陷」区段（卡与卡之间的缝）。返回 (起点x, 终点x) 列表。"""
    if not prof:
        return []
    avg = sum(prof) / len(prof)
    thr = avg - min_drop
    gaps: list[tuple[int, int]] = []
    start = None
    for i, v in enumerate(prof):
        if v < thr:
            if start is None:
                start = i
        else:
            if start is not None:
                if i - start >= min_width:
                    gaps.append((x0 + start, x0 + i - 1))
                start = None
    if start is not None and len(prof) - start >= min_width:
        gaps.append((x0 + start, x0 + len(prof) - 1))
    return gaps


def slots_from_gaps(gaps: list[tuple[int, int]], x_lo: int, x_hi: int) -> list[tuple[int, int]]:
    """把缝隙之间的区段当成卡槽。"""
    slots: list[tuple[int, int]] = []
    cursor = x_lo
    for g0, g1 in gaps:
        if g0 - cursor > 20:
            slots.append((cursor, g0 - 1))
        cursor = g1 + 1
    if x_hi - cursor > 20:
        slots.append((cursor, x_hi - 1))
    return slots


def to_screen(x_shot: float, y_shot: float) -> tuple[int, int]:
    return (int(round(x_shot * SHOT_TO_SCREEN + WIN_X)),
            int(round(y_shot * SHOT_TO_SCREEN + WIN_Y)))


def detect_hand(path: Path, min_drop: float = 6.0, min_width: int = 2) -> list[dict]:
    im = Image.open(path)
    prof = column_profile(im, HAND_BAND, HAND_X_RANGE)
    x0 = HAND_X_RANGE[0]
    gaps = find_gaps(prof, x0, min_drop, min_width)
    slots = slots_from_gaps(gaps, x0, min(HAND_X_RANGE[1], im.size[0]))
    out = []
    ymid = (HAND_BAND[0] + HAND_BAND[1]) // 2
    for s0, s1 in slots:
        cx = (s0 + s1) / 2
        sx, sy = to_screen(cx, ymid)
        out.append({"shot_left": s0, "shot_right": s1, "shot_w": s1 - s0 + 1,
                    "shot_cx": round(cx, 1), "screen": [sx, sy]})
    return out


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: detect_slots.py <shot.png> [hand|own|enemy]")
        return 2
    path = Path(sys.argv[1])
    what = sys.argv[2] if len(sys.argv) > 2 else "hand"
    band = {"hand": HAND_BAND, "own": OWN_BAND, "enemy": ENEMY_BAND}[what]
    im = Image.open(path)
    prof = column_profile(im, band, HAND_X_RANGE)
    x0 = HAND_X_RANGE[0]
    gaps = find_gaps(prof, x0, 6.0, 2)
    slots = slots_from_gaps(gaps, x0, min(HAND_X_RANGE[1], im.size[0]))
    print(f"{path.name} band={band} 平均亮度={sum(prof)/len(prof):.1f} 缝隙={len(gaps)} 卡槽={len(slots)}")
    ymid = (band[0] + band[1]) // 2
    for i, (s0, s1) in enumerate(slots, 1):
        cx = (s0 + s1) / 2
        sx, sy = to_screen(cx, ymid)
        print(f"  #{i} shot x={s0}..{s1} (w={s1-s0+1}) 中心 {cx:.0f} -> 屏幕 ({sx},{sy})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
