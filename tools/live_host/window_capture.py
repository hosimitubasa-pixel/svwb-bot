# -*- coding: utf-8 -*-
"""
高分屏 (2K/4K + Windows 125%/150%/200% DPI 缩放) 自适应抓屏与 Unity 三锚点 ROI 引擎。

核心设计：
1. 入口即启用 Per-Monitor DPI Awareness V2，保证 GetClientRect / ClientToScreen / mss
   全部工作在真实物理像素坐标系，彻底消除高分屏缩放导致的截屏裁偏或模糊。
2. SVWB PC 客户端采用 Unity Canvas Scaler (Match Height)：
   - 左侧 UI（详情浮窗、我方牌数/墓地、纹章）锚定左边缘 (left)
   - 右侧 UI（敌方牌数、PP 面板、结束回合球、额外能量点）锚定右边缘 (right)
   - 中轴 UI（主战者血量、EP/SEP 球、双方战场随从槽、底部手牌栏）锚定水平中心 (center)
   所有偏移与尺寸均以客户区高度 H 为单位，兼容 16:9 / 16:10 / 21:9 任意窗口比例。
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import time
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

import numpy as np
from PIL import Image

# 必须在任何窗口/屏幕 API 调用前开启 Per-Monitor DPI Aware V2
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    try:
        ctypes.windll.user32.SetProcessDPIAware()
    except Exception:
        pass

user32 = ctypes.windll.user32

WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
user32.EnumWindows.argtypes = [WNDENUMPROC, wintypes.LPARAM]
user32.EnumWindows.restype = wintypes.BOOL
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindowVisible.restype = wintypes.BOOL
user32.IsIconic.argtypes = [wintypes.HWND]
user32.IsIconic.restype = wintypes.BOOL
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextLengthW.restype = ctypes.c_int
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.restype = ctypes.c_int
user32.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetClientRect.restype = wintypes.BOOL
user32.ClientToScreen.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
user32.ClientToScreen.restype = wintypes.BOOL
user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
user32.GetAsyncKeyState.restype = ctypes.c_short
user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wintypes.HWND
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowThreadProcessId.restype = wintypes.DWORD
user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
user32.AttachThreadInput.restype = wintypes.BOOL
user32.BringWindowToTop.argtypes = [wintypes.HWND]
user32.BringWindowToTop.restype = wintypes.BOOL
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.ShowWindow.restype = wintypes.BOOL
user32.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT]
user32.SetWindowPos.restype = wintypes.BOOL
kernel32 = ctypes.windll.kernel32
kernel32.GetCurrentThreadId.argtypes = []
kernel32.GetCurrentThreadId.restype = wintypes.DWORD

DEFAULT_WINDOW_KEYWORDS = (
    "影之诗",
    "超凡世界",
    "worlds beyond",
    "worldsbeyond",
    "シャドウバース",
    "mumu",
    "shadowverse",
)

EXCLUDE_KEYWORDS = (
    "visual studio",
    "antigravity",
    "cardbot",
    "training",
    "powershell",
    "cmd.exe",
    "chrome",
    "edge",
    "firefox",
    "explorer",
)


@dataclass
class WindowInfo:
    hwnd: int
    title: str
    client_left: int
    client_top: int
    client_width: int
    client_height: int

    @property
    def aspect(self) -> float:
        return self.client_width / max(1, self.client_height)


def _get_window_text(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    if length <= 0:
        return ""
    buf = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buf, length + 1)
    return buf.value or ""


def _get_client_screen_rect(hwnd: int) -> Optional[Tuple[int, int, int, int]]:
    rect = wintypes.RECT()
    if not user32.GetClientRect(hwnd, ctypes.byref(rect)):
        return None
    w = rect.right - rect.left
    h = rect.bottom - rect.top
    if w <= 200 or h <= 200:
        return None
    pt = wintypes.POINT(0, 0)
    if not user32.ClientToScreen(hwnd, ctypes.byref(pt)):
        return None
    return (pt.x, pt.y, w, h)


def list_visible_windows(min_width: int = 640, min_height: int = 360, include_minimized: bool = False) -> List[WindowInfo]:
    results: List[WindowInfo] = []

    @WNDENUMPROC
    def enum_proc(hwnd, _lparam):
        if not user32.IsWindowVisible(hwnd):
            return True
        is_min = bool(user32.IsIconic(hwnd))
        if is_min and not include_minimized:
            return True
        title = _get_window_text(hwnd).strip()
        if not title:
            return True
        if is_min:
            results.append(WindowInfo(hwnd=int(hwnd), title=title, client_left=0, client_top=0, client_width=0, client_height=0))
            return True
        crect = _get_client_screen_rect(hwnd)
        if not crect:
            return True
        left, top, w, h = crect
        if w >= min_width and h >= min_height:
            results.append(WindowInfo(hwnd=int(hwnd), title=title, client_left=left, client_top=top, client_width=w, client_height=h))
        return True

    user32.EnumWindows(enum_proc, 0)
    return results


def _match_svwb_window(wins: List[WindowInfo], title_keyword: Optional[str] = None, hwnd: Optional[int] = None) -> Optional[WindowInfo]:
    if hwnd is not None:
        for w in wins:
            if w.hwnd == hwnd:
                return w
        return None

    if title_keyword:
        kw = title_keyword.lower()
        for w in wins:
            if kw in w.title.lower():
                return w
        return None

    for kw in DEFAULT_WINDOW_KEYWORDS:
        for w in wins:
            tl = w.title.lower()
            if any(ex in tl for ex in EXCLUDE_KEYWORDS):
                continue
            if kw in tl:
                return w
    return None


def find_svwb_window(title_keyword: Optional[str] = None, hwnd: Optional[int] = None) -> Optional[WindowInfo]:
    wins = list_visible_windows(include_minimized=False)
    hit = _match_svwb_window(wins, title_keyword=title_keyword, hwnd=hwnd)
    if hit is not None:
        return hit

    # 若游戏窗口当前被最小化，尝试查找并恢复后再读取真实客户区尺寸
    all_wins = list_visible_windows(include_minimized=True)
    min_hit = _match_svwb_window(all_wins, title_keyword=title_keyword, hwnd=hwnd)
    if min_hit is not None:
        bring_window_to_front(min_hit.hwnd, wait_sec=0.35)
        wins2 = list_visible_windows(include_minimized=False)
        return _match_svwb_window(wins2, title_keyword=title_keyword, hwnd=min_hit.hwnd)
    return None


def bring_window_to_front(hwnd: int, wait_sec: float = 0.25) -> bool:
    """使用标准 Win32 SetWindowPos + AttachThreadInput 将游戏窗口稳定前置并获得焦点。"""
    SW_RESTORE = 9
    HWND_TOPMOST = wintypes.HWND(-1)
    HWND_NOTOPMOST = wintypes.HWND(-2)
    SWP_NOMOVE = 0x0002
    SWP_NOSIZE = 0x0001
    SWP_SHOWWINDOW = 0x0040
    try:
        if user32.GetForegroundWindow() == hwnd:
            return True
        if user32.IsIconic(hwnd):
            user32.ShowWindow(hwnd, SW_RESTORE)
        # 临时置顶再恢复常规层级，保证窗口不被其他窗口遮挡（mss 抓屏不抓错窗）
        user32.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
        user32.SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
        fg = user32.GetForegroundWindow()
        cur_tid = kernel32.GetCurrentThreadId()
        fg_tid = user32.GetWindowThreadProcessId(fg, None) if fg else 0
        tgt_tid = user32.GetWindowThreadProcessId(hwnd, None)
        attached_fg = False
        attached_tgt = False
        try:
            if fg_tid and fg_tid != cur_tid:
                attached_fg = bool(user32.AttachThreadInput(cur_tid, fg_tid, True))
            if tgt_tid and tgt_tid != cur_tid:
                attached_tgt = bool(user32.AttachThreadInput(cur_tid, tgt_tid, True))
            user32.BringWindowToTop(hwnd)
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached_tgt:
                user32.AttachThreadInput(cur_tid, tgt_tid, False)
            if attached_fg:
                user32.AttachThreadInput(cur_tid, fg_tid, False)
        if wait_sec > 0:
            time.sleep(wait_sec)
        return user32.GetForegroundWindow() == hwnd
    except Exception:
        return False


def strip_window_chrome_if_static(img_rgb: np.ndarray) -> Tuple[np.ndarray, int]:
    """离线加载含窗口标题栏的整窗截图时，自动剥离顶部纯白/浅色标题栏，对齐纯客户区视口。"""
    h, w, _ = img_rgb.shape
    mid_x = w // 2
    ty = 0
    if h > 100 and img_rgb[2:25, mid_x].mean() > 242:
        for y in range(2, min(80, h)):
            if img_rgb[y, mid_x].mean() < 220:
                ty = y
                break
    if ty > 0:
        return img_rgb[ty:, :, :], ty
    return img_rgb, 0


def anchor_box(vw: int, vh: int, anchor: str, x0: float, y0: float, x1: float, y1: float) -> Tuple[int, int, int, int]:
    """
    将 Unity 三锚点归一化坐标转换为像素矩形 (left, top, right, bottom)。
    x0, x1 以视口高度 vh 为单位；y0, y1 为 [0..1] * vh。
    """
    if anchor == "left":
        px0, px1 = int(round(x0 * vh)), int(round(x1 * vh))
    elif anchor == "right":
        px0, px1 = int(round(vw - x1 * vh)), int(round(vw - x0 * vh))
    elif anchor == "center":
        cx = vw * 0.5
        px0, px1 = int(round(cx + x0 * vh)), int(round(cx + x1 * vh))
    else:
        raise ValueError(f"Unknown anchor: {anchor}")
    py0, py1 = int(round(y0 * vh)), int(round(y1 * vh))
    return (
        max(0, min(vw - 1, px0)),
        max(0, min(vh - 1, py0)),
        max(1, min(vw, px1)),
        max(1, min(vh, py1)),
    )


def compute_all_rois(vw: int, vh: int) -> Dict[str, Tuple[int, int, int, int]]:
    """返回经 2K 实机画面（收起态 + 展开态双模式）标定验证的全部核心 UI 区域像素框。"""
    return {
        # 左上卡牌详情浮窗（手柄焦点移上去即弹出高清无遮挡大卡面）
        "detail_panel":   anchor_box(vw, vh, "left", 0.025, 0.028, 0.605, 0.335),
        "detail_cost":    anchor_box(vw, vh, "left", 0.036, 0.038, 0.105, 0.112),
        "detail_name":    anchor_box(vw, vh, "left", 0.102, 0.042, 0.575, 0.110),
        "detail_stats":   anchor_box(vw, vh, "left", 0.455, 0.112, 0.598, 0.175),
        # 左下与右上：手牌数 / 牌库数 / 墓地数（左下 3 格严格避开左侧小图标，仅保留纯数字区）
        "my_counts":      anchor_box(vw, vh, "left",  0.035, 0.922, 0.312, 0.974),
        "my_hand_cnt":    anchor_box(vw, vh, "left",  0.082, 0.924, 0.128, 0.969),
        "my_deck_cnt":    anchor_box(vw, vh, "left",  0.160, 0.924, 0.218, 0.969),
        "my_cem_cnt":     anchor_box(vw, vh, "left",  0.249, 0.924, 0.310, 0.969),
        # 敌方右上角：第一行是手牌 + 牌库，第二行是「墓场 × N」
        "op_counts":      anchor_box(vw, vh, "right", 0.025, 0.038, 0.305, 0.148),
        "op_hand_cnt":    anchor_box(vw, vh, "right", 0.130, 0.040, 0.212, 0.092),
        "op_deck_cnt":    anchor_box(vw, vh, "right", 0.032, 0.040, 0.118, 0.092),
        "op_cem_cnt":     anchor_box(vw, vh, "right", 0.035, 0.094, 0.295, 0.145),
        # 双方纹章 5 槽位总监测区（左下我方 5 圆 / 右上敌方 5 圆，供帧间像素差分触发点查）
        "my_emblems":     anchor_box(vw, vh, "left",  0.015, 0.675, 0.318, 0.855),
        "op_emblems":     anchor_box(vw, vh, "right", 0.305, 0.015, 0.605, 0.195),
        # 右侧：敌方 PP、结束回合球、我方 PP、后手额外能量点+1
        "op_pp":          anchor_box(vw, vh, "right", 0.035, 0.245, 0.295, 0.320),
        "op_pp_num":      anchor_box(vw, vh, "right", 0.042, 0.250, 0.185, 0.315),
        "end_turn":       anchor_box(vw, vh, "right", 0.040, 0.340, 0.285, 0.560),
        "my_pp":          anchor_box(vw, vh, "right", 0.035, 0.570, 0.295, 0.635),
        "my_pp_num":      anchor_box(vw, vh, "right", 0.042, 0.574, 0.185, 0.632),
        "extra_pp":       anchor_box(vw, vh, "right", 0.040, 0.680, 0.305, 0.765),
        # 中轴：双方主战者血量（我方区分收起态与展开态两处红盾）与 EP/SEP 进化球
        "op_hp":          anchor_box(vw, vh, "center", 0.115, 0.035, 0.205, 0.135),
        "op_ep":          anchor_box(vw, vh, "center",-0.160, 0.105,-0.065, 0.195),
        "op_sep":         anchor_box(vw, vh, "center", 0.075, 0.105, 0.175, 0.195),
        "my_hp":          anchor_box(vw, vh, "center", 0.145, 0.750, 0.230, 0.842),
        "my_hp_exp":      anchor_box(vw, vh, "center", 0.155, 0.680, 0.245, 0.768),
        "my_ep":          anchor_box(vw, vh, "center",-0.165, 0.665,-0.070, 0.765),
        "my_sep":         anchor_box(vw, vh, "center", 0.055, 0.665, 0.155, 0.765),
        # 双方战场与手牌带（分别精准裁剪收起态 65px 细条与展开态 65px 细条，原分辨率提速 10x）
        "op_board":          anchor_box(vw, vh, "center",-0.560, 0.205, 0.560, 0.435),
        "my_board":          anchor_box(vw, vh, "center",-0.560, 0.440, 0.560, 0.675),
        "my_hand_collapsed": anchor_box(vw, vh, "center", 0.140, 0.848, 0.915, 0.912),
        # 扩宽展开态手牌 ROI 至 1~9 张全宽 (-0.84..+0.84*vh) 及微弹起纵宽 (0.742..0.868*vh)，避免边缘与弹起卡名被截断
        "my_hand_expanded":  anchor_box(vw, vh, "center",-0.840, 0.742, 0.840, 0.868),
        "my_hand_strip":     anchor_box(vw, vh, "center",-0.520, 0.770, 0.920, 0.915),
        "my_hand_exp":       anchor_box(vw, vh, "center",-0.520, 0.760, 0.920, 0.995),
        # 换牌阶段提示文字区（实测「请将想要交换的卡牌拖动至上方框内」位于 y≈0.50*vh，「先手/后手」位于右下）
        "mulligan_hint":  anchor_box(vw, vh, "center",-0.480, 0.440, 0.480, 0.560),
        "mulligan_cards": anchor_box(vw, vh, "center",-0.680, 0.540, 0.680, 0.680),
        # 左下角快捷键提示栏（自动检测当前是键鼠 Space 还是手柄 RT 模式）
        "bottom_hints":   anchor_box(vw, vh, "left",  0.020, 0.968, 0.460, 1.000),
    }


def compute_emblem_slots(vw: int, vh: int) -> Dict[str, List[Tuple[float, float, float]]]:
    """
    返回双方 5 个纹章圆形槽位的客户区中心与半径 [(cx, cy, r), ...]。
    经 1600x900 实机画面 (logs/auto_play/evolve_popup.png & logs/auto_play/mode_popup.png) 标定，全部按 vh 归一化兼容任意宽高比。
    - 我方（左下角 left 锚点）：下排 3 槽 + 上排 2 槽
    - 敌方（右上角 right 锚点）：上排 3 槽 + 下排 2 槽
    """
    r = 0.036 * vh
    me_slots = [
        (0.068 * vh, 0.805 * vh, r),
        (0.165 * vh, 0.805 * vh, r),
        (0.262 * vh, 0.805 * vh, r),
        (0.116 * vh, 0.725 * vh, r),
        (0.214 * vh, 0.725 * vh, r),
    ]
    op_slots = [
        (vw - 0.550 * vh, 0.065 * vh, r),
        (vw - 0.453 * vh, 0.065 * vh, r),
        (vw - 0.356 * vh, 0.065 * vh, r),
        (vw - 0.502 * vh, 0.145 * vh, r),
        (vw - 0.404 * vh, 0.145 * vh, r),
    ]
    return {"me": me_slots, "opponent": op_slots}


def crop_roi(img: np.ndarray, box: Tuple[int, int, int, int]) -> np.ndarray:
    x0, y0, x1, y1 = box
    return img[y0:y1, x0:x1]


class ScreenCapturer:
    """支持实时窗口客户区高速抓屏 (mss) 与静态截图回放。"""

    def __init__(self, title_keyword: Optional[str] = None, hwnd: Optional[int] = None):
        import mss
        self._sct = mss.mss()
        self.title_keyword = title_keyword
        self.hwnd = hwnd
        self.last_win: Optional[WindowInfo] = None

    def grab(self) -> Tuple[np.ndarray, WindowInfo]:
        win = find_svwb_window(self.title_keyword, self.hwnd)
        if win is None:
            raise RuntimeError("未找到运行中的 SVWB 游戏窗口，请确认游戏已打开且未最小化（可用 --list-windows 查看所有可见窗口）")
        self.last_win = win
        mon = {
            "left": win.client_left,
            "top": win.client_top,
            "width": win.client_width,
            "height": win.client_height,
        }
        raw = self._sct.grab(mon)
        # mss 返回 BGRA -> 转 RGB
        arr = np.asarray(raw, dtype=np.uint8)[:, :, :3][:, :, ::-1].copy()
        # 若窗口内部含嵌套顶栏（如模拟器窗口），自动剥离
        arr, stripped_y = strip_window_chrome_if_static(arr)
        if stripped_y > 0:
            win = WindowInfo(
                hwnd=win.hwnd,
                title=win.title,
                client_left=win.client_left,
                client_top=win.client_top + stripped_y,
                client_width=arr.shape[1],
                client_height=arr.shape[0],
            )
        return arr, win

    def grab_stable(
        self,
        frames: int = 3,
        interval_sec: float = 0.08,
        diff_thresh: float = 3.5,
        timeout_sec: float = 6.0,
    ) -> Tuple[np.ndarray, WindowInfo, bool]:
        """稳态门控：连续 frames 帧关键区域平均像素差 < diff_thresh 才返回，防止动画中截到残影。"""
        deadline = time.perf_counter() + timeout_sec
        prev_small: Optional[np.ndarray] = None
        stable_cnt = 0
        last_arr, last_win = self.grab()
        while time.perf_counter() < deadline:
            # 缩小到 320x180 计算战场+手牌差分，单次 < 0.2ms
            small = Image.fromarray(last_arr).resize((320, 180), Image.Resampling.BILINEAR)
            cur = np.asarray(small, dtype=np.float32)
            if prev_small is not None:
                diff = float(np.abs(cur - prev_small).mean())
                if diff <= diff_thresh:
                    stable_cnt += 1
                    if stable_cnt >= frames - 1:
                        return last_arr, last_win, True
                else:
                    stable_cnt = 0
            prev_small = cur
            time.sleep(interval_sec)
            last_arr, last_win = self.grab()
        return last_arr, last_win, False
