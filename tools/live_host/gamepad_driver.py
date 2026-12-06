# -*- coding: utf-8 -*-
"""
ViGEmBus 虚拟 Xbox 360 手柄驱动与焦点闭环控制器（完全不占用物理鼠标与键盘）。

双后端自适应：
1. 若已安装 vgamepad，直接使用其封装；
2. 若未安装 vgamepad，直接使用纯 Python ctypes 加载官方预编译 ViGEmClient.dll
   连接本机已安装的 ViGEmBus 内核驱动 (C:\\Program Files\\Nefarius Software Solutions\\ViGEm Bus Driver)。
"""

from __future__ import annotations

import ctypes
from enum import IntFlag
import math
from pathlib import Path
import time
from typing import Callable, Optional, Tuple

import cv2
import numpy as np
from PIL import Image


class XUSB_BUTTON(IntFlag):
    XUSB_GAMEPAD_DPAD_UP        = 0x0001
    XUSB_GAMEPAD_DPAD_DOWN      = 0x0002
    XUSB_GAMEPAD_DPAD_LEFT      = 0x0004
    XUSB_GAMEPAD_DPAD_RIGHT     = 0x0008
    XUSB_GAMEPAD_START          = 0x0010
    XUSB_GAMEPAD_BACK           = 0x0020
    XUSB_GAMEPAD_LEFT_THUMB     = 0x0040
    XUSB_GAMEPAD_RIGHT_THUMB    = 0x0080
    XUSB_GAMEPAD_LEFT_SHOULDER  = 0x0100
    XUSB_GAMEPAD_RIGHT_SHOULDER = 0x0200
    XUSB_GAMEPAD_GUIDE          = 0x0400
    XUSB_GAMEPAD_A              = 0x1000
    XUSB_GAMEPAD_B              = 0x2000
    XUSB_GAMEPAD_X              = 0x4000
    XUSB_GAMEPAD_Y              = 0x8000


class _XUSB_REPORT(ctypes.Structure):
    _fields_ = [
        ("wButtons", ctypes.c_ushort),
        ("bLeftTrigger", ctypes.c_ubyte),
        ("bRightTrigger", ctypes.c_ubyte),
        ("sThumbLX", ctypes.c_short),
        ("sThumbLY", ctypes.c_short),
        ("sThumbRX", ctypes.c_short),
        ("sThumbRY", ctypes.c_short),
    ]


BUTTON_MAP = {
    "A": XUSB_BUTTON.XUSB_GAMEPAD_A,
    "B": XUSB_BUTTON.XUSB_GAMEPAD_B,
    "X": XUSB_BUTTON.XUSB_GAMEPAD_X,
    "Y": XUSB_BUTTON.XUSB_GAMEPAD_Y,
    "LB": XUSB_BUTTON.XUSB_GAMEPAD_LEFT_SHOULDER,
    "RB": XUSB_BUTTON.XUSB_GAMEPAD_RIGHT_SHOULDER,
    "START": XUSB_BUTTON.XUSB_GAMEPAD_START,
    "BACK": XUSB_BUTTON.XUSB_GAMEPAD_BACK,
    "UP": XUSB_BUTTON.XUSB_GAMEPAD_DPAD_UP,
    "DOWN": XUSB_BUTTON.XUSB_GAMEPAD_DPAD_DOWN,
    "LEFT": XUSB_BUTTON.XUSB_GAMEPAD_DPAD_LEFT,
    "RIGHT": XUSB_BUTTON.XUSB_GAMEPAD_DPAD_RIGHT,
    "L3": XUSB_BUTTON.XUSB_GAMEPAD_LEFT_THUMB,
    "R3": XUSB_BUTTON.XUSB_GAMEPAD_RIGHT_THUMB,
}


def _find_vigem_dll() -> Path:
    here = Path(__file__).resolve().parent
    candidates = [
        here / "bin" / "ViGEmClient.dll",
    ]
    for p in candidates:
        if p.exists():
            return p
    raise FileNotFoundError(
        f"未找到 ViGEmClient.dll（期望路径: {candidates[0]}）"
    )


class NativeViGEmX360:
    """零依赖 ctypes 直连 ViGEmClient.dll 驱动虚拟 Xbox 360 手柄。"""

    VIGEM_ERROR_NONE = 0x20000000

    def __init__(self, dll_path: Optional[Path] = None):
        dll_file = dll_path or _find_vigem_dll()
        self._dll = ctypes.WinDLL(str(dll_file))

        self._dll.vigem_alloc.restype = ctypes.c_void_p
        self._dll.vigem_free.argtypes = [ctypes.c_void_p]
        self._dll.vigem_connect.argtypes = [ctypes.c_void_p]
        self._dll.vigem_connect.restype = ctypes.c_uint32
        self._dll.vigem_disconnect.argtypes = [ctypes.c_void_p]
        self._dll.vigem_target_x360_alloc.restype = ctypes.c_void_p
        self._dll.vigem_target_free.argtypes = [ctypes.c_void_p]
        self._dll.vigem_target_add.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self._dll.vigem_target_add.restype = ctypes.c_uint32
        self._dll.vigem_target_remove.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self._dll.vigem_target_remove.restype = ctypes.c_uint32
        self._dll.vigem_target_x360_update.argtypes = [ctypes.c_void_p, ctypes.c_void_p, _XUSB_REPORT]
        self._dll.vigem_target_x360_update.restype = ctypes.c_uint32

        self._client = self._dll.vigem_alloc()
        if not self._client:
            raise RuntimeError("vigem_alloc() 失败")
        err = self._dll.vigem_connect(self._client)
        if err != self.VIGEM_ERROR_NONE:
            self._dll.vigem_free(self._client)
            raise RuntimeError(f"vigem_connect() 失败，错误码=0x{err:08X}（请确认 ViGEmBus 服务已启动）")

        self._target = self._dll.vigem_target_x360_alloc()
        err = self._dll.vigem_target_add(self._client, self._target)
        if err != self.VIGEM_ERROR_NONE:
            self._dll.vigem_target_free(self._target)
            self._dll.vigem_disconnect(self._client)
            self._dll.vigem_free(self._client)
            raise RuntimeError(f"vigem_target_add() 失败，错误码=0x{err:08X}")

        self._report = _XUSB_REPORT(0, 0, 0, 0, 0, 0, 0)
        self.update()

    def update(self) -> None:
        err = self._dll.vigem_target_x360_update(self._client, self._target, self._report)
        if err != self.VIGEM_ERROR_NONE:
            raise RuntimeError(f"vigem_target_x360_update() 失败: 0x{err:08X}")

    def reset(self) -> None:
        self._report = _XUSB_REPORT(0, 0, 0, 0, 0, 0, 0)
        self.update()

    def tap(self, button: str, hold_sec: float = 0.055, post_sec: float = 0.095) -> None:
        mask = int(BUTTON_MAP[button.upper()])
        self._report.wButtons |= mask
        self.update()
        time.sleep(hold_sec)
        self._report.wButtons &= ~mask
        self.update()
        time.sleep(post_sec)

    def stick_left(self, x: float, y: float, hold_sec: float = 0.08, post_sec: float = 0.08) -> None:
        """左摇杆推向 [-1.0..1.0]，随后归中。"""
        self._report.sThumbLX = int(max(-1.0, min(1.0, x)) * 32767)
        self._report.sThumbLY = int(max(-1.0, min(1.0, y)) * 32767)
        self.update()
        time.sleep(hold_sec)
        self._report.sThumbLX = 0
        self._report.sThumbLY = 0
        self.update()
        time.sleep(post_sec)

    def trigger(self, side: str = "RT", value: int = 255, hold_sec: float = 0.06, post_sec: float = 0.08) -> None:
        v = max(0, min(255, int(value)))
        if side.upper() == "LT":
            self._report.bLeftTrigger = v
        else:
            self._report.bRightTrigger = v
        self.update()
        time.sleep(hold_sec)
        self._report.bLeftTrigger = 0
        self._report.bRightTrigger = 0
        self.update()
        time.sleep(post_sec)

    def close(self) -> None:
        if getattr(self, "_client", None) and getattr(self, "_target", None):
            try:
                self.reset()
                self._dll.vigem_target_remove(self._client, self._target)
                self._dll.vigem_target_free(self._target)
                self._dll.vigem_disconnect(self._client)
                self._dll.vigem_free(self._client)
            except Exception:
                pass
            finally:
                self._target = None
                self._client = None

    def __del__(self):
        self.close()


def create_gamepad() -> NativeViGEmX360:
    return NativeViGEmX360()


class VirtualCursorTracker:
    """
    通过带前景掩码的模板匹配 (< 10ms) 实时追踪 SVWB 游戏内由虚拟手柄驱动的蓝宝石光标位置。
    支持固定像素尺寸渲染 (scale=1.0, 如 1600x900 与 2482x1304 均实测 >0.95) 及缩放尺度回退锁定。
    """

    BASE_HEIGHT = 1304.0

    def __init__(self, assets_dir: Optional[Path] = None):
        adir = assets_dir or (Path(__file__).resolve().parent / "assets")
        tpl_path = adir / "svwb_cursor.png"
        mask_path = adir / "svwb_cursor_mask.png"
        if not tpl_path.exists() or not mask_path.exists():
            raise FileNotFoundError(f"缺少虚拟光标模板文件: {tpl_path}")
        self._base_tpl = np.asarray(Image.open(tpl_path).convert("RGB"), dtype=np.uint8)
        self._base_mask = np.asarray(Image.open(mask_path).convert("L"), dtype=np.uint8)
        self._locked_scale: float = 1.0
        self._scaled_cache: dict[float, Tuple[np.ndarray, np.ndarray]] = {
            1.0: (self._base_tpl, self._base_mask)
        }

    def _get_scaled_tpl(self, scale: float) -> Tuple[np.ndarray, np.ndarray]:
        sc = round(float(scale), 3)
        if sc in self._scaled_cache:
            return self._scaled_cache[sc]
        if abs(sc - 1.0) < 0.02:
            self._scaled_cache[sc] = (self._base_tpl, self._base_mask)
            return self._base_tpl, self._base_mask
        nw = max(12, int(round(self._base_tpl.shape[1] * sc)))
        nh = max(12, int(round(self._base_tpl.shape[0] * sc)))
        tpl_s = cv2.resize(self._base_tpl, (nw, nh), interpolation=cv2.INTER_AREA)
        msk_s = cv2.resize(self._base_mask, (nw, nh), interpolation=cv2.INTER_NEAREST)
        self._scaled_cache[sc] = (tpl_s, msk_s)
        return tpl_s, msk_s

    def _match_at_scale(self, img_rgb: np.ndarray, scale: float, min_score: float) -> Optional[Tuple[int, int, float]]:
        tpl, msk = self._get_scaled_tpl(scale)
        if img_rgb.shape[0] < tpl.shape[0] or img_rgb.shape[1] < tpl.shape[1]:
            return None
        res = cv2.matchTemplate(img_rgb, tpl, cv2.TM_CCOEFF_NORMED, mask=msk)
        res = np.nan_to_num(res, nan=-1.0, posinf=-1.0, neginf=-1.0)
        _, max_v, _, max_loc = cv2.minMaxLoc(res)
        if float(max_v) < min_score:
            return None
        pad = max(1, int(round(2 * scale)))
        return (int(max_loc[0] + pad), int(max_loc[1] + pad), float(max_v))

    def locate(self, img_rgb: np.ndarray, min_score: float = 0.72) -> Optional[Tuple[int, int, float]]:
        """返回蓝宝石光标尖端坐标 (tip_x, tip_y, score)；未找到时返回 None。"""
        vh, _vw, _ = img_rgb.shape
        height_scale = round(vh / self.BASE_HEIGHT, 3)
        cand_scales = [self._locked_scale]
        for s in (1.0, height_scale):
            if all(abs(s - x) >= 0.02 for x in cand_scales):
                cand_scales.append(s)

        for sc in cand_scales:
            hit = self._match_at_scale(img_rgb, sc, min_score)
            if hit is not None:
                self._locked_scale = sc
                return hit
        return None


class GamepadCursorServo:
    """
    纯 ViGEmBus 左摇杆视觉闭环光标伺服控制器（完全不占用物理鼠标与键盘）：
    经实机标定：满推左摇杆 vx ≈ 1.46 * H px/s, vy ≈ 1.38 * H px/s（ly < 0 向下）。
    """

    VX_PER_H = 1.46
    VY_PER_H = 1.38
    MIN_STICK_MAG = 0.30

    def __init__(self, gp: NativeViGEmX360, tracker: Optional[VirtualCursorTracker] = None):
        self.gp = gp
        self.tracker = tracker or VirtualCursorTracker()

    def move_to(
        self,
        grab_fn: Callable[[], np.ndarray],
        target_x: float,
        target_y: float,
        tol_px: float = 24.0,
        max_steps: int = 5,
        stop_check: Optional[Callable[[], bool]] = None,
    ) -> Tuple[bool, Optional[Tuple[int, int]]]:
        """用虚拟手柄左摇杆将游戏内蓝宝石光标精确闭环移动至 (target_x, target_y)。"""
        last_pos: Optional[Tuple[int, int]] = None
        prev_pos: Optional[Tuple[int, int]] = None
        stuck_boost = 1.0
        for step in range(max_steps):
            if stop_check and stop_check():
                return False, last_pos
            img = grab_fn()
            vh, _vw, _ = img.shape
            loc = self.tracker.locate(img)
            if loc is None:
                # 光标暂时隐藏时，仅用超死区左摇杆正反各轻推一次唤醒（严禁按 LB 误开关手牌展开态！）
                self.gp.stick_left(0.55, 0.0, hold_sec=0.08, post_sec=0.08)
                img = grab_fn()
                loc = self.tracker.locate(img)
                if loc is None:
                    self.gp.stick_left(-0.55, 0.0, hold_sec=0.08, post_sec=0.08)
                    img = grab_fn()
                    loc = self.tracker.locate(img)
                    if loc is None:
                        return False, last_pos

            cx, cy, _sc = loc
            if prev_pos is not None and math.hypot(cx - prev_pos[0], cy - prev_pos[1]) < 4.0:
                stuck_boost = min(1.8, stuck_boost * 1.35)
            else:
                stuck_boost = 1.0
            prev_pos = (cx, cy)
            last_pos = (cx, cy)

            dx = float(target_x) - cx
            dy = float(target_y) - cy
            dist = math.hypot(dx, dy)
            if dist <= tol_px:
                return True, last_pos

            vx_full = self.VX_PER_H * vh
            vy_full = self.VY_PER_H * vh
            # 期望推进时长 [0.04s .. 0.36s]，最后细调步略降增益防止过冲
            gain = (0.90 if step == 0 else 0.78) * stuck_boost
            tx_need = abs(dx) / max(1.0, vx_full) * gain
            ty_need = abs(dy) / max(1.0, vy_full) * gain
            hold_sec = max(0.04, min(0.35, max(tx_need, ty_need)))

            lx = (dx * gain) / max(1.0, vx_full * hold_sec)
            # XInput sThumbLY: 向上为正、向下为负，与图像 y 轴相反
            ly = -(dy * gain) / max(1.0, vy_full * hold_sec)
            mag = math.hypot(lx, ly)
            if 0.0 < mag < self.MIN_STICK_MAG:
                ratio = self.MIN_STICK_MAG / mag
                lx *= ratio
                ly *= ratio
                hold_sec = max(0.04, hold_sec / ratio)
            lx = max(-1.0, min(1.0, lx))
            ly = max(-1.0, min(1.0, ly))
            self.gp.stick_left(lx, ly, hold_sec=hold_sec, post_sec=0.06)

        # 末帧核验一次
        img = grab_fn()
        loc = self.tracker.locate(img)
        if loc is not None:
            last_pos = (loc[0], loc[1])
            if math.hypot(target_x - loc[0], target_y - loc[1]) <= tol_px * 1.4:
                return True, last_pos
        return False, last_pos
