"""UI 锚点标定：算出「第 i 张手牌 / 结束回合按钮」在屏幕上的坐标。

设计取舍：
    颜色检测（找绿色费用圆）在实战里不可靠 —— 左侧牌桌的绿色装饰会通过连通域
    和费用圆串成一条，抓出来的 bbox 被拉宽到几百像素。但实测它的**质心 x**
    仍然稳定（间隔 250~251px），所以这里只把颜色检测当作交叉校验，真正的
    锚点用「手牌居中排列」的几何公式：

        cx(i) = center_x + (i - (n-1)/2) * step

    所有量都以窗口宽高为基准存成相对值，换分辨率不用重标。

坐标语义（来自 grab_window.window_rect）：
    rect = (left, top, width, height)，且截图尺寸 == (width, height)。
    因此  屏幕坐标 = (rect.left + 截图x, rect.top + 截图y)

用法：
    python calibrate_ui.py --pid 11600 --annotate out.png
    python calibrate_ui.py --pid 11600 --hand-count 5 --json-layout
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import grab_window as G  # noqa: E402

# 以 2498x1343 的窗口截图实测标定，存成相对值
HAND = {
    "center_x_rel": 1164.0 / 2498.0,   # 手牌排布中心
    "step_x_rel": 251.0 / 2498.0,      # 相邻手牌中心间距
    "card_y_rel": 1200.0 / 1343.0,     # 点卡面中段
}
END_TURN = {
    "cx_rel": 2282.0 / 2498.0,
    "cy_rel": 568.0 / 1343.0,
}


def hsv_of(img: Image.Image):
    a = np.asarray(img.convert("HSV"), dtype=np.uint8)
    return a[:, :, 0], a[:, :, 1], a[:, :, 2]


def mask_range(h, s, v, h_lo, h_hi, s_lo, v_lo):
    if h_lo <= h_hi:
        hm = (h >= h_lo) & (h <= h_hi)
    else:
        hm = (h >= h_lo) | (h <= h_hi)
    return hm & (s >= s_lo) & (v >= v_lo)


def hand_slots(n: int, w: int, h: int) -> list[tuple[float, float]]:
    """返回 n 张手牌各自的截图坐标（从左到右）。"""
    cx0 = HAND["center_x_rel"] * w
    step = HAND["step_x_rel"] * w
    cy = HAND["card_y_rel"] * h
    return [(cx0 + (i - (n - 1) / 2.0) * step, cy) for i in range(n)]


def end_turn_point(w: int, h: int) -> tuple[float, float]:
    return END_TURN["cx_rel"] * w, END_TURN["cy_rel"] * h


def to_screen(pt: tuple[float, float], rect: list[int]) -> tuple[int, int]:
    """截图坐标 -> 屏幕坐标。"""
    return int(round(rect[0] + pt[0])), int(round(rect[1] + pt[1]))


def detect_cost_circles(img: Image.Image) -> list[dict]:
    """交叉校验用：返回绿色费用圆的近似质心（可能被噪声拉宽，只看 cx）。"""
    W, H = img.size
    h, s, v = hsv_of(img)
    y0, y1 = int(H * 0.74), H
    x0, x1 = int(W * 0.18), int(W * 0.80)
    m = mask_range(h[y0:y1, x0:x1], s[y0:y1, x0:x1], v[y0:y1, x0:x1], 58, 80, 120, 150)
    # 腐蚀掉零星噪点
    r = 2
    for dy in range(-r, r + 1):
        for dx in range(-r, r + 1):
            if dy or dx:
                m &= np.roll(np.roll(m, dy, axis=0), dx, axis=1)
    cols = m.sum(axis=0)
    if not cols.any():
        return []
    # 列投影找峰：间隔小于 step/2 的峰归并
    thresh = max(3, int(cols.max() * 0.25))
    runs: list[list[int]] = []
    cur: list[int] = []
    gap = 0
    for x, c in enumerate(cols):
        if c >= thresh:
            cur.append(x)
            gap = 0
        else:
            if cur:
                gap += 1
                if gap > int(W * 0.02):
                    runs.append(cur)
                    cur = []
                    gap = 0
    if cur:
        runs.append(cur)
    return [{"cx": x0 + sum(r_) / len(r_), "width": len(r_)} for r_ in runs]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, default=11600)
    ap.add_argument("--hwnd", default=None)
    ap.add_argument("--hand-count", type=int, default=None,
                    help="手牌张数；不给则尝试从实时状态读取")
    ap.add_argument("--annotate", default=None)
    ap.add_argument("--json-layout", action="store_true", help="打印完整布局 JSON")
    ap.add_argument("--out", default=str(Path(__file__).with_name("ui_layout.json")))
    args = ap.parse_args()

    wins = G.list_windows(args.pid)
    if not wins:
        print(f"[error] pid {args.pid} 没有窗口", file=sys.stderr)
        return 1
    if args.hwnd:
        target = next((w for w in wins if w["hwnd"].lower() == args.hwnd.lower()), None)
        if target is None:
            print(f"[error] 找不到 hwnd {args.hwnd}", file=sys.stderr)
            return 1
    else:
        vis = [w for w in wins if w["visible"] and not w["minimized"]]
        target = max(vis or wins, key=lambda w: w["rect"][2] * w["rect"][3])
    hwnd = int(target["hwnd"], 0)
    rect = target["rect"]

    shot = str(Path(__file__).with_name("_calib_shot.png"))
    size, extrema = G.capture(hwnd, shot, 1.0)
    img = Image.open(shot).convert("RGB")
    W, H = img.size
    print(f"[info] hwnd={hex(hwnd)} rect={rect} 截图={size} luma={extrema}")

    # 手牌张数
    n = args.hand_count
    state_hand = None
    if n is None:
        try:
            import read_battle_state as R
            with R.LiveReader(args.pid) as rd:
                st = rd.state()
            if st and st.get("players"):
                state_hand = len(st["players"][0]["hand"])
                n = state_hand
                print(f"[info] 从实时状态读到手牌 {n} 张: "
                      + " ".join(c["name"] for c in st["players"][0]["hand"]))
        except Exception as e:  # noqa: BLE001
            print(f"[warn] 读实时状态失败({e})，退化为按截图像素判断")
    if n is None:
        n = 5
        print(f"[warn] 手牌张数未知，暂按 {n} 张")

    slots = hand_slots(n, W, H)
    endpt = end_turn_point(W, H)

    print(f"\n=== 手牌槽位 (截图坐标 / 屏幕坐标) n={n} ===")
    for i, (x, y) in enumerate(slots, 1):
        sx, sy = to_screen((x, y), rect)
        print(f"  H{i}: 截图({x:.0f},{y:.0f})  ->  屏幕({sx},{sy})")
    ex, ey = to_screen(endpt, rect)
    print(f"  结束回合: 截图({endpt[0]:.0f},{endpt[1]:.0f})  ->  屏幕({ex},{ey})")

    # 交叉校验
    det = detect_cost_circles(img)
    print(f"\n=== 交叉校验（绿色费用圆列投影，仅供参考）===")
    print(f"  检出 {len(det)} 段" + (f"，预期 {n} 段" if n else ""))
    for d in det:
        sx, _ = to_screen((d["cx"], 0), rect)
        print(f"    cx={d['cx']:.0f} (屏幕 x={sx}) 宽={d['width']}px")

    if args.annotate:
        from PIL import ImageDraw
        d = ImageDraw.Draw(img)
        for i, (x, y) in enumerate(slots, 1):
            d.ellipse([x - 9, y - 9, x + 9, y + 9], outline=(255, 0, 0), width=4)
            d.text((x - 4, y - 26), f"H{i}", fill=(255, 0, 0))
            d.line([x - 22, y, x + 22, y], fill=(255, 0, 0), width=2)
            d.line([x, y - 22, x, y + 22], fill=(255, 0, 0), width=2)
        d.ellipse([endpt[0] - 12, endpt[1] - 12, endpt[0] + 12, endpt[1] + 12],
                  outline=(0, 255, 0), width=4)
        d.text((endpt[0] - 20, endpt[1] - 34), "END", fill=(0, 255, 0))
        for dd in det:
            d.line([dd["cx"], H * 0.90, dd["cx"], H * 0.97], fill=(0, 200, 255), width=2)
        img.resize((img.width // 2, img.height // 2)).save(args.annotate)
        print(f"\n[info] 标注图 -> {args.annotate}")

    layout = {
        "hwnd": hex(hwnd),
        "window_rect": rect,
        "client": target["client"],
        "image_size": [W, H],
        "screen_offset": [rect[0], rect[1]],
        "hand": HAND,
        "end_turn": END_TURN,
        "detected_cost_circles": det,
        "state_hand_count": state_hand,
    }
    Path(args.out).write_text(json.dumps(layout, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[info] 已写入 {args.out}")
    if args.json_layout:
        print(json.dumps(layout, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
