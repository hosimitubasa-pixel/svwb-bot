"""在截图里自动定位手牌槽位。

眼估坐标一直是这套工具的失误来源（缩放系数算错就全错），所以这里改成
从像素里找卡片：

* 手牌卡片顶部有一条明显的亮边，卡片之间是较暗的缝隙；
* 沿手牌带扫一行亮度，取「亮段」作为卡片，段中心就是槽位中心。

输出的坐标一律是 **屏幕坐标**（含窗口偏移），可以直接喂给 click_exec。

用法::

    python find_hand_slots.py --shot logs/sv2/hand5e.png --count 5
    python find_hand_slots.py --shot ... --count 6 --json
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import grab_window as G  # noqa: E402

# 手牌卡片的纵向占位（相对截图高度）。用整条带做平均投影，
# 这样卡面上的花纹/文字不会把自己切成好几段。
BAND_Y0_REL = 0.805
BAND_Y1_REL = 0.912
# 手牌带左右范围（相对截图宽度）。左下角「显示增幅数」和右侧能量点面板要排除。
BAND_X0_REL = 0.20
BAND_X1_REL = 0.94


def _column_profile(
    im: Image.Image, y0: int, y1: int, x0: int, x1: int
) -> list[int]:
    """每列的纵向平均亮度：卡片列亮、缝隙列暗。"""
    rgb = im.convert("RGB")
    px = rgb.load()
    ys = range(y0, y1)
    n = max(1, len(list(ys)))
    out = []
    for x in range(x0, x1):
        acc = 0
        for y in ys:
            r, g, b = px[x, y]
            acc += (r * 299 + g * 587 + b * 114) // 1000
        out.append(acc // n)
    return out


def find_segments(
    vals: list[int], threshold: int, min_len: int
) -> list[tuple[int, int]]:
    """把亮度序列切成连续「亮段」[(start, end), ...]，按出现顺序。"""
    segs: list[tuple[int, int]] = []
    start = None
    for i, v in enumerate(vals):
        if v >= threshold:
            if start is None:
                start = i
        else:
            if start is not None and i - start >= min_len:
                segs.append((start, i - 1))
            start = None
    if start is not None and len(vals) - start >= min_len:
        segs.append((start, len(vals) - 1))
    return segs


def pick_n(
    segs: list[tuple[int, int]], n: int
) -> list[tuple[int, int]]:
    """从亮段里挑出最像 n 张手牌的 n 段：宽度接近、等间距。"""
    if n <= 0 or not segs:
        return []
    if len(segs) <= n:
        return segs
    best = None
    best_score = None
    for i in range(0, len(segs) - n + 1):
        window = segs[i : i + n]
        widths = [e - s + 1 for s, e in window]
        mean_w = sum(widths) / len(widths)
        if mean_w <= 0:
            continue
        # 宽度越一致越好
        spread = sum(abs(w - mean_w) for w in widths) / len(widths) / mean_w
        centers = [(s + e) / 2 for s, e in window]
        gaps = [centers[k + 1] - centers[k] for k in range(len(centers) - 1)]
        gap_spread = 0.0
        if gaps:
            mg = sum(gaps) / len(gaps)
            if mg > 0:
                gap_spread = sum(abs(g - mg) for g in gaps) / len(gaps) / mg
        score = spread + gap_spread
        if best_score is None or score < best_score:
            best_score, best = score, window
    return best or []


def locate(
    shot: Path,
    count: int,
    hwnd: int | None = None,
) -> dict:
    im = Image.open(shot)
    w, h = im.size
    y0 = int(h * BAND_Y0_REL)
    y1 = int(h * BAND_Y1_REL)
    y = (y0 + y1) // 2
    x0 = int(w * BAND_X0_REL)
    x1 = int(w * BAND_X1_REL)
    vals = _column_profile(im, y0, y1, x0, x1)

    # 自适应阈值：手牌带里亮的是卡面，暗的是缝
    lo, hi = min(vals), max(vals)
    threshold = lo + (hi - lo) * 0.55
    min_len = max(6, int(w * 0.012))
    segs = find_segments(vals, threshold, min_len)
    chosen = pick_n(segs, count)

    win = G.window_rect(hwnd) if hwnd else None
    ox, oy = (win[0], win[1]) if win else (0, 0)
    # 截图可能是窗口的缩放版（PrintWindow 常见 1/2），按实际比例换算屏幕坐标
    scale = (win[2] / w) if win else 1.0
    if win and abs((win[3] / h) - scale) > 0.01:
        print(f"[warn] 截图与窗口纵横比不一致 "
              f"(x{win[2]/w:.3f} vs y{win[3]/h:.3f})", file=sys.stderr)

    slots = []
    for s, e in chosen:
        cx = x0 + (s + e) // 2
        slots.append(
            {
                "shot_x": cx,
                "shot_y": y,
                "screen_x": int(cx * scale) + ox,
                "screen_y": int(y * scale) + oy,
                "width_px": int((e - s + 1) * scale),
            }
        )

    return {
        "shot": str(shot),
        "image_size": [w, h],
        "scale_to_window": round(scale, 4),
        "scan_y": y,
        "window_rect": list(win) if win else None,
        "screen_offset": [ox, oy],
        "threshold": round(threshold, 1),
        "segments_found": len(segs),
        "requested": count,
        "slots": slots,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--shot", required=True, type=Path)
    ap.add_argument("--count", type=int, required=True, help="期望的手牌张数")
    ap.add_argument("--hwnd", type=lambda s: int(s, 0), default=None,
                    help="套用窗口偏移，输出屏幕坐标")
    ap.add_argument("--band-y", type=float, default=None, help="覆盖手牌带 y 比例")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    if args.band_y is not None:
        globals()["BAND_Y_REL"] = args.band_y

    res = locate(args.shot, args.count, args.hwnd)
    if args.json:
        print(json.dumps(res, ensure_ascii=False, indent=2))
    else:
        print(f"图 {res['image_size']} 扫描行 y={res['scan_y']} "
              f"阈值={res['threshold']} 找到 {res['segments_found']} 段")
        for i, s in enumerate(res["slots"]):
            print(f"  #{i}  截图({s['shot_x']},{s['shot_y']}) "
                  f"屏幕({s['screen_x']},{s['screen_y']}) 宽{s['width_px']}")
        if len(res["slots"]) != args.count:
            print(f"[warn] 期望 {args.count} 张，实际定位 {len(res['slots'])} 个",
                  file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
