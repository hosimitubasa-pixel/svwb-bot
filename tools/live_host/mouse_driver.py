# -*- coding: utf-8 -*-
"""
基于标准 Win32 SendInput 的拟人鼠标驱动（Per-Monitor DPI Aware 物理像素精准坐标）。

特点：
1. 全部坐标基于游戏窗口客户区 (client_left + x, client_top + y)，经 GetSystemMetrics 归一化至 [0..65535]，
   在 2K/4K 任意 Windows DPI 缩放下零像素偏移；
2. 采用二次贝塞尔曲线 + Ease-In-Out 速度曲线平滑移动与拖拽，贴近真实人工操作节奏；
3. 支持随时按 F12 立即中断当前移动/拖拽并安全释放左键。
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import math
import random
import time
from typing import Callable, Optional

user32 = ctypes.windll.user32

INPUT_MOUSE = 0
INPUT_KEYBOARD = 1
KEYEVENTF_EXTENDEDKEY = 0x0001
KEYEVENTF_KEYUP = 0x0002
KEYEVENTF_SCANCODE = 0x0008
MOUSEEVENTF_MOVE = 0x0001
MOUSEEVENTF_LEFTDOWN = 0x0002
MOUSEEVENTF_LEFTUP = 0x0004
MOUSEEVENTF_RIGHTDOWN = 0x0008
MOUSEEVENTF_RIGHTUP = 0x0010
MOUSEEVENTF_ABSOLUTE = 0x8000
MOUSEEVENTF_VIRTUALDESK = 0x4000

SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79


class _MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class _KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class _INPUT_UNION(ctypes.Union):
    _fields_ = [
        ("mi", _MOUSEINPUT),
        ("ki", _KEYBDINPUT),
    ]


class _INPUT(ctypes.Structure):
    _fields_ = [
        ("type", wintypes.DWORD),
        ("union", _INPUT_UNION),
    ]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(_INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT
user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
user32.GetCursorPos.restype = wintypes.BOOL
user32.GetSystemMetrics.argtypes = [ctypes.c_int]
user32.GetSystemMetrics.restype = ctypes.c_int
user32.MapVirtualKeyW.argtypes = [wintypes.UINT, wintypes.UINT]
user32.MapVirtualKeyW.restype = wintypes.UINT


def _to_abs_coords(screen_x: float, screen_y: float) -> tuple[int, int]:
    vx = user32.GetSystemMetrics(SM_XVIRTUALSCREEN)
    vy = user32.GetSystemMetrics(SM_YVIRTUALSCREEN)
    vw = max(1, user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
    vh = max(1, user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
    ax = int(round((screen_x - vx) * 65535.0 / max(1, vw - 1)))
    ay = int(round((screen_y - vy) * 65535.0 / max(1, vh - 1)))
    return max(0, min(65535, ax)), max(0, min(65535, ay))


def _send_mouse(flags: int, abs_x: int = 0, abs_y: int = 0) -> None:
    inp = _INPUT()
    inp.type = INPUT_MOUSE
    inp.union.mi = _MOUSEINPUT(abs_x, abs_y, 0, flags, 0, 0)
    user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(_INPUT))


def _get_cursor_pos() -> tuple[int, int]:
    pt = wintypes.POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    return int(pt.x), int(pt.y)


class HumanMouseDriver:
    """面向 SVWB 窗口客户区的拟人平滑鼠标驱动。"""

    def __init__(self, stop_check: Optional[Callable[[], bool]] = None):
        self.stop_check = stop_check

    def _aborted(self) -> bool:
        return bool(self.stop_check and self.stop_check())

    @staticmethod
    def hand_expand_anchor(vw: int, vh: int) -> tuple[float, float]:
        """右下中手牌区安全唤醒锚点（覆盖 1~9 张收起态中心底部，避开顶部牌面防误触）。"""
        return (vw * 0.68, vh * 0.945)

    def move_screen(self, tx: float, ty: float, duration: float = 0.10, straight: bool = False) -> bool:
        sx, sy = _get_cursor_pos()
        dist = math.hypot(tx - sx, ty - sy)
        if dist < 4.0:
            ax, ay = _to_abs_coords(tx, ty)
            _send_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
            return True
        steps = max(5, min(18, int(dist / 65) + 5))
        # 直线模式或极短距离禁用随机上下拱起偏移，防止在展开手牌区内移动时向上飘出热区导致手牌缩回
        if straight:
            mx = (sx + tx) * 0.5
            my = (sy + ty) * 0.5
        else:
            mx = (sx + tx) * 0.5 + random.uniform(-12, 12)
            my = (sy + ty) * 0.5 + random.uniform(-10, 10)
        dt = max(0.003, duration / steps)
        for i in range(1, steps + 1):
            if self._aborted():
                return False
            u = i / steps
            # Smoothstep ease-in-out
            t = u * u * (3.0 - 2.0 * u)
            inv = 1.0 - t
            px = inv * inv * sx + 2 * inv * t * mx + t * t * tx
            py = inv * inv * sy + 2 * inv * t * my + t * t * ty
            ax, ay = _to_abs_coords(px, py)
            _send_mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
            time.sleep(dt)
        return True

    def click_client(
        self,
        win_left: int,
        win_top: int,
        cx: float,
        cy: float,
        move_dur: float = 0.09,
        hold_sec: float = 0.045,
        post_sec: float = 0.10,
    ) -> bool:
        tx, ty = win_left + cx, win_top + cy
        if not self.move_screen(tx, ty, duration=move_dur):
            return False
        time.sleep(0.018)
        ax, ay = _to_abs_coords(tx, ty)
        _send_mouse(MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
        time.sleep(hold_sec)
        _send_mouse(MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
        time.sleep(post_sec)
        return True

    def right_click_client(
        self,
        win_left: int,
        win_top: int,
        cx: float,
        cy: float,
        post_sec: float = 0.09,
        straight: bool = False,
    ) -> bool:
        tx, ty = win_left + cx, win_top + cy
        if not self.move_screen(tx, ty, duration=0.055, straight=straight):
            return False
        ax, ay = _to_abs_coords(tx, ty)
        _send_mouse(MOUSEEVENTF_RIGHTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
        time.sleep(0.04)
        _send_mouse(MOUSEEVENTF_RIGHTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay)
        time.sleep(post_sec)
        return True

    def drag_client(
        self,
        win_left: int,
        win_top: int,
        x0: float,
        y0: float,
        x1: float,
        y1: float,
        move_dur: float = 0.09,
        drag_dur: float = 0.18,
        pre_drag_hold: float = 0.055,
        post_sec: float = 0.16,
    ) -> bool:
        sx, sy = win_left + x0, win_top + y0
        ex, ey = win_left + x1, win_top + y1
        if not self.move_screen(sx, sy, duration=move_dur):
            return False
        time.sleep(0.03)
        ax0, ay0 = _to_abs_coords(sx, sy)
        _send_mouse(MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax0, ay0)
        time.sleep(pre_drag_hold)
        try:
            ok = self.move_screen(ex, ey, duration=drag_dur)
        finally:
            ax1, ay1 = _to_abs_coords(ex, ey)
            _send_mouse(MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax1, ay1)
        if not ok:
            return False
        time.sleep(post_sec)
        return True

    def tap_key(self, vk: int, hold_sec: float = 0.08, post_sec: float = 0.30) -> bool:
        """发送标准 Win32 键盘按键（使用硬件扫描码 KEYEVENTF_SCANCODE，兼容 Unity / MuMu 模拟器）。"""
        if self._aborted():
            return False
        scan = int(user32.MapVirtualKeyW(vk, 0))
        flags_down = KEYEVENTF_SCANCODE if scan else 0
        flags_up = (KEYEVENTF_SCANCODE | KEYEVENTF_KEYUP) if scan else KEYEVENTF_KEYUP
        wvk = 0 if scan else vk
        down = _INPUT()
        down.type = INPUT_KEYBOARD
        down.union.ki = _KEYBDINPUT(wvk, scan, flags_down, 0, 0)
        user32.SendInput(1, ctypes.byref(down), ctypes.sizeof(_INPUT))
        time.sleep(hold_sec)
        up = _INPUT()
        up.type = INPUT_KEYBOARD
        up.union.ki = _KEYBDINPUT(wvk, scan, flags_up, 0, 0)
        user32.SendInput(1, ctypes.byref(up), ctypes.sizeof(_INPUT))
        time.sleep(post_sec)
        return True
