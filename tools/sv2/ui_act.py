"""把「可执行」条目翻译成点击序列。

坐标全部来自 ui_layout.json（实机验证过），本模块只负责「按屏幕坐标做动作」，
不含任何决策逻辑，也不读写游戏内存。

几条踩过的硬约束，改动前务必读一遍：

* 光标移动必须走 MOUSEEVENTF_ABSOLUTE。SetCursorPos 不产生输入事件，Unity
  走 Raw Input 完全看不到；而 mouse_event 的相对位移会被指针加速放大约 1.75 倍，
  目标点会被送出窗口外。这两条都已在 click_exec.move_to 里修好。
* 抢前台不是每次都成功，失败时操作会打空。所以每个动作后都要靠读状态复核，
  不能假设点过就一定生效。
* 手牌手势（实机确认）：
    - 出牌 = **右键**点折叠态手牌卡面，不需要先左键展开。
    - 左键点卡 = 打开详情面板，**不是**选中。
    - 一切非出牌操作（融合/进化/超进化/启动/加速）= 左键点卡 → 点面板按钮。
    - 详情面板粘的是最后一次【左键点击】的卡，hover 空白清不掉它。任何拖拽、
      启动、进化之前都要先左键点一次空白，否则面板会截走第一次按下事件。
* 手牌槽位随张数和内容变化，每次出牌前都要重新实测（measure_hand），
  第 N 张的可点区是 [圆心N, 圆心N+1)，点区间中点最稳。
* 带【入场曲】选目标或【模式】的牌，右键后会停在选择态，必须补一次左键
  （选目标随从 / 选模式行），否则后面所有点击都会被吞掉。
* 「启动」按钮的 y 随卡牌文本行数变化，而且被 hover 的卡在右半屏时面板会
  渲染到右上角（按钮 x 从 443 变成 2092），两种形态都要覆盖。
"""

from __future__ import annotations

import sys
from pathlib import Path

# 嵌入式 python 的 ._pth 会让解释器不再自动加入脚本目录，这里显式补上。
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import json
import ctypes
import ctypes.wintypes as wintypes
import time
from pathlib import Path

import click_exec as ce

LAYOUT_PATH = Path(__file__).with_name("ui_layout.json")

# ------------------------------------------------------- 相对坐标 → 屏幕坐标
#
# ui_layout.json 里的坐标全部【相对窗口左上角】。load_layout() 负责加上当前
# 窗口原点，必要时按窗口尺寸等比缩放，调用方拿到的仍然是屏幕绝对坐标 ——
# 所以所有 *_xs / play_card / attack 等下游函数一行都不用改。
#
# 哪些键是坐标、哪些是偏移量、哪些只是说明文字，靠下面几张白名单区分。
# 新增坐标字段时必须登记，否则会被原样跳过（表现为点了旧位置）。
_X_KEYS = frozenset({"x", "x0", "center_x", "right_x"})
_Y_KEYS = frozenset({"y", "row_y", "row_y_alt"})
_PT_KEYS = frozenset({"xy", "clear_panel_point", "enemy_xy", "own_xy", "evolve", "super_evolve"})
_XS_KEYS = frozenset({"xs", "centers_x_1", "centers_x_3"})
_YS_KEYS = frozenset({"options_y"})
_PTS_KEYS = frozenset({"xy_observed"})
_YRANGE_KEYS = frozenset({"row_y_range"})
_MAPX_KEYS = frozenset({"centers_x", "by_count"})  # dict: 张数 -> 中心 x
_STEP_KEYS = frozenset({"step"})                   # 偏移量：只乘比例，不加原点


def find_game_hwnd() -> int:
    """按窗口标题找游戏窗口（MuMu 影之诗）。找不到返回 0。"""
    user32 = ctypes.windll.user32
    hits: list[int] = []
    proc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def _cb(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        n = user32.GetWindowTextLengthW(hwnd)
        if n <= 0:
            return True
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        title = buf.value
        if "影之诗" not in title and "shadowverse" not in title.lower():
            return True
        r = wintypes.RECT()
        user32.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(r))
        if r.right - r.left >= 800 and r.bottom - r.top >= 600:
            hits.append(int(hwnd))
        return True

    user32.EnumWindows(proc(_cb), 0)
    return hits[0] if hits else 0


def window_rect(hwnd: int = 0) -> tuple[int, int, int, int]:
    """返回 (left, top, width, height)。hwnd 为 0 时自动找。找不到抛 RuntimeError。"""
    h = hwnd or find_game_hwnd()
    if not h:
        raise RuntimeError("找不到游戏窗口，无法把相对坐标换算成屏幕坐标")
    r = wintypes.RECT()
    if not ctypes.windll.user32.GetWindowRect(wintypes.HWND(h), ctypes.byref(r)):
        raise RuntimeError(f"GetWindowRect 失败 hwnd={h:#x}")
    return int(r.left), int(r.top), int(r.right - r.left), int(r.bottom - r.top)


def _translate(node, key, sx: float, sy: float, ox: int, oy: int):
    tx = lambda v: int(round(float(v) * sx)) + ox
    ty = lambda v: int(round(float(v) * sy)) + oy
    if isinstance(node, dict):
        if key in _MAPX_KEYS:
            return {k: tx(v) for k, v in node.items()}
        return {k: _translate(v, k, sx, sy, ox, oy) for k, v in node.items()}
    if isinstance(node, list):
        if key in _PTS_KEYS:  # 点列表 [[x,y], ...]
            return [[tx(p[0]), ty(p[1])] for p in node]
        if key in _PT_KEYS:  # 单点 [x, y]
            return [tx(node[0]), ty(node[1])] if len(node) >= 2 else list(node)
        if key in _XS_KEYS:
            return [tx(v) for v in node]
        if key in _YS_KEYS or key in _YRANGE_KEYS:
            return [ty(v) for v in node]
        return list(node)
    if isinstance(node, bool):
        return node
    if isinstance(node, (int, float)):
        if key in _X_KEYS:
            return tx(node)
        if key in _Y_KEYS:
            return ty(node)
        if key in _STEP_KEYS:
            return int(round(float(node) * sx))
    return node


def load_layout(
    path: Path | None = None,
    win_rect: tuple[int, int, int, int] | None = None,
    hwnd: int = 0,
    _warned: list[bool] | None = None,
) -> dict:
    """读布局并把窗口相对坐标换算成屏幕绝对坐标。

    win_rect 传 (left, top, width, height)；不传就用 hwnd，再不传就自动找游戏窗口。
    都失败时退回标定当天的原点，并在 stderr 告警 —— 窗口挪过的话点击会打偏。
    """
    p = path or LAYOUT_PATH
    lay = json.loads(p.read_text(encoding="utf-8-sig"))
    if lay.get("coord_space") != "window":
        return lay  # 旧格式（绝对屏幕坐标），原样返回
    ref = lay.get("ref_window") or {}
    ref_w = float(ref.get("width") or 0)
    ref_h = float(ref.get("height") or 0)

    if win_rect is None:
        try:
            win_rect = window_rect(hwnd)
        except Exception as exc:  # noqa: BLE001
            cal = lay.get("calibrated_on") or {}
            ltrb = cal.get("window_rect_LTRB") or [0, 0]
            win_rect = (int(ltrb[0]), int(ltrb[1]), int(ref_w), int(ref_h))
            if not (_warned and _warned[0]):
                print(
                    f"[warn] 没拿到游戏窗口矩形（{exc}），退回标定当天的原点 "
                    f"{win_rect[:2]}；窗口被移动过的话点击会打偏",
                    file=sys.stderr,
                )
                if _warned is not None:
                    _warned[0] = True

    left, top, w, h = win_rect
    sx = (float(w) / ref_w) if ref_w > 0 else 1.0
    sy = (float(h) / ref_h) if ref_h > 0 else 1.0
    out = _translate(lay, "", sx, sy, left, top)
    out["_resolved"] = {
        "window_rect": [int(left), int(top), int(w), int(h)],
        "scale": [round(sx, 4), round(sy, 4)],
    }
    return out


# ---------------------------------------------------------------- 手牌


def collapsed_xs(count: int, layout: dict | None = None) -> list[int]:
    lay = layout or load_layout()
    c = lay["hand"]["collapsed"]
    return [int(c["x0"]) + i * int(c["step"]) for i in range(count)]


def hand_xs(count: int, layout: dict | None = None, mode: str = "expanded") -> list[int]:
    """展开态第 i 张牌的屏幕 x：从右端 1621 往左每张退 217。

    5 张实测跨度 870=4*217.5，4 张 652=3*217.3，右端 1627/1615（中位 1621），
    公式反推误差 4-7 px，卡片宽约 140 px，余量足够。2/3/6/7 张只有外推没有实测。
    """
    lay = layout or load_layout()
    if mode == "collapsed":
        return collapsed_xs(count, lay)
    e = lay["hand"]["expanded"]
    right = int(e["right_x"])
    step = int(e["step"])
    return [right - (count - 1 - i) * step for i in range(count)]


def hand_y(count: int | None = None, layout: dict | None = None, mode: str = "expanded") -> int:
    lay = layout or load_layout()
    hand = lay["hand"]
    if mode == "collapsed":
        return int(hand["collapsed"]["row_y"])
    return int(hand["expanded"]["y"])


def hover_blank(layout: dict | None = None) -> None:
    """把鼠标移到空白处。注意：明细面板粘的是最后一次【左键点击】的卡，
    hover 空白清不掉它，要清面板得用 clear_detail_panel。"""
    ce.move_to(1600, 600)
    time.sleep(0.15)


def clear_detail_panel(layout: dict | None = None) -> None:
    """左键点一下空白，把粘住的详情面板清掉。

    不能点我方战场格子 —— 那上面可能正好有随从，会弹出它自己的面板。
    """
    lay = layout or load_layout()
    x, y = lay["attack"]["clear_panel_point"]
    ce.click_at(int(x), int(y), button="left", settle=0.5)


def expand_hand(idx: int = 0, count: int | None = None, layout: dict | None = None) -> None:
    """左键点常态手牌，把手牌展开。

    这一下只是展开，不代表选中了 idx 那张 —— 展开后光标位置会重新映射到别的卡。
    点最左那张最安全：展开后它离新布局最近，不容易触发别的 UI。
    """
    lay = layout or load_layout()
    if count is None:
        raise ValueError("expand_hand 需要手牌张数 count")
    xs = hand_xs(count, lay, mode="collapsed")
    if not 0 <= idx < len(xs):
        raise ValueError(f"手牌下标越界: {idx} / {len(xs)}")
    ce.click_at(xs[idx], hand_y(count, lay, mode="collapsed"), button="left", settle=0.9)


def select_expanded(idx: int, count: int, layout: dict | None = None) -> None:
    """右键点展开态的第 idx 张 —— 这才是真正出牌的那一下。"""
    lay = layout or load_layout()
    xs = hand_xs(count, lay, mode="expanded")
    if not 0 <= idx < len(xs):
        raise ValueError(f"手牌下标越界: {idx} / {len(xs)}")
    ce.click_at(xs[idx], hand_y(count, lay, mode="expanded"), button="right", settle=1.4)


HAND_SHOT = Path(__file__).with_name("_hand.png")
# 出牌可点 y 相对费用圆中心的偏移。实测费用圆中心 1086、出牌点在 1240 附近。
HAND_CLICK_DY = 120


def measure_hand(hwnd: int = 0, shot: Path | None = None) -> dict:
    """抓图实测手牌槽位，返回屏幕绝对坐标。

    手牌是折叠排布，第 N 张的可点区是 [圆心N, 圆心N+1)，点中点最稳。
    张数和窗口布局都会变，所以每次都实测，不查标定表。
    """
    import _handslots as hs
    import grab_window as gw

    h = hwnd or find_game_hwnd()
    if not h:
        return {"ok": False, "reason": "找不到游戏窗口", "count": 0}
    left, top, w, hh = window_rect(h)
    out = Path(shot or HAND_SHOT)
    gw.capture(h, str(out), scale=1.0)
    r = hs.detect(str(out))
    if not r.get("ok"):
        return {"ok": False, "reason": r.get("reason"), "count": 0}

    sw, sh = r["size"]
    sx = (w / sw) if sw else 1.0
    sy = (hh / sh) if sh else 1.0
    return {
        "ok": True,
        "count": r["count"],
        "circles": [int(round(left + x * sx)) for x in r["circles"]],
        "click_xs": [int(round(left + x * sx)) for x in r["click_xs"]],
        "band_center_y": int(round(top + r["band_center_y"] * sy)),
        "click_y": int(round(top + (r["band_center_y"] + HAND_CLICK_DY) * sy)),
        "size": r["size"],
        "window_rect": [left, top, w, hh],
    }


def play_card(
    idx: int,
    count: int | None = None,
    layout: dict | None = None,
    hwnd: int = 0,
    settle: float = 1.4,
) -> tuple[int, int]:
    """出牌：右键点折叠态手牌卡面，返回实际点击的屏幕坐标。

    实机确认的手势：手牌折叠态下**右键**卡牌即出牌，不需要先左键展开。
    带【入场曲】选择目标或【模式】的牌，右键后会停在选择态，需要调用方
    再补一次左键（选目标/选模式），否则后续所有点击都会被吞掉。
    """
    m = measure_hand(hwnd)
    if not m["ok"]:
        raise RuntimeError(f"手牌测量失败: {m.get('reason')}")
    xs = m["click_xs"]
    if not 0 <= idx < len(xs):
        raise ValueError(f"手牌下标越界: {idx} / {len(xs)}（实测 {m['count']} 张）")
    xy = (xs[idx], m["click_y"])
    ce.click_at(xy[0], xy[1], button="right", settle=settle)
    return xy


def card_detail_action(
    card_xy: tuple[int, int],
    button_xy: tuple[int, int],
    settle: float = 1.4,
) -> None:
    """非出牌操作：左键点卡打开详情面板 → 点面板里的按钮。

    融合、进化、超进化、启动、加速等一切「不是把牌打出去」的操作都走这里。
    注意左键点卡只是**打开详情面板**，并不等于选中，所以后面一定要跟按钮点击。
    """
    ce.click_at(int(card_xy[0]), int(card_xy[1]), button="left", settle=1.0)
    time.sleep(0.5)
    ce.click_at(int(button_xy[0]), int(button_xy[1]), button="left", settle=settle)


# ---------------------------------------------------------------- 战斗


def attack(src: tuple[int, int], dst: tuple[int, int], layout: dict | None = None) -> None:
    """我方随从攻击：清面板 → 左键从我方卡拖到目标。

    不清面板必定打空（面板截走按下事件）。目标点要落在敌卡内部，
    落在边缘会被静默忽略而不报错。
    """
    lay = layout or load_layout()
    clear_detail_panel(lay)
    hover_blank(lay)
    ce.drag(src, dst, steps=14, hold=0.12)


def click_board(x: int, y: int) -> None:
    """点战场上的具体一点：随从落地、攻击目标、主战者头像都走这里。"""
    ce.click_at(x, y, button="left", settle=1.2)


# ---------------------------------------------------------------- 场上技能


def activate_field(
    x: int,
    y: int,
    button_y: int | None = None,
    target: tuple[int, int] | None = None,
    side: str = "left",
    layout: dict | None = None,
) -> None:
    """启动我方场上带【启动】的卡。

    button_y 必须实测：按钮 y 随该卡文本行数变化（大地之魔片 494、炼金炉 563）。
    side="right" 时面板渲染在右上角，按钮固定 (2092,567)，此时 button_y 被忽略。
    target 非空时，点完按钮还要再左键点一次目标。
    """
    lay = layout or load_layout()
    clear_detail_panel(lay)
    hover_blank(lay)
    ce.move_to(x, y)
    time.sleep(2.0)

    if side == "right":
        bx, by = lay["activate_button"]["right_panel"]["xy"]
    else:
        bx = lay["activate_button"]["left_panel"]["x"]
        if button_y is None:
            raise ValueError("左panel 需要实测 button_y")
        by = button_y

    ce.click_at(int(bx), int(by), button="left", settle=1.2)

    if target is not None:
        ce.click_at(int(target[0]), int(target[1]), button="left", settle=1.4)


def evolve(
    x: int,
    y: int,
    super_evolve: bool = False,
    layout: dict | None = None,
    button_xy: tuple[int, int] | None = None,
) -> None:
    """进化/超进化：左键点场上卡打开详情面板 → 点「进化」/「超进化」按钮。

    实机确认：先点卡牌，再点面板里的按钮。按钮坐标随卡牌文本行数浮动，
    所以 button_xy 允许调用方覆盖；不传就用 ui_layout 的标定值。
    """
    lay = layout or load_layout()
    if button_xy is None:
        b = lay["evolve_button"]["super_evolve" if super_evolve else "evolve"]
        button_xy = (b[0], b[1])
    card_detail_action((x, y), button_xy)


def click_mode(option: int, layout: dict | None = None) -> None:
    """模式选择框的第 option 项（1 起）。点在框外只会关掉对话框。"""
    lay = layout or load_layout()
    ms = lay["mode_select"]
    ys = ms["options_y"]
    if not 1 <= option <= len(ys):
        raise ValueError(f"模式序号越界: {option}")
    ce.click_at(int(ms["x"]), int(ys[option - 1]), button="left", settle=1.2)


def end_turn(layout: dict | None = None, confirm: bool = True) -> None:
    """长按结束回合，必要时点确认框。

    成功后游戏播放「超进化解禁」全屏动画，按钮变红显示「对手回合」。
    按钮 y 在 640/700 之间浮动过，打空时换另一个再试。
    """
    lay = layout or load_layout()
    ex, ey = lay["end_turn"]["xy"]
    hold = float(lay["end_turn"].get("hold_seconds", 1.2))
    ce.click_at(int(ex), int(ey), button="left", hold=hold, settle=1.2)
    if confirm and "confirm_end" in lay:
        cx, cy = lay["confirm_end"]["xy"]
        # 只有弹了确认框才需要点；弹窗不在时这一下是空点，安全
        ce.click_at(int(cx), int(cy), button="left", settle=1.0)
