# -*- coding: utf-8 -*-
"""
SVWB 画面帧 -> GameState 高速分块视觉解析器（原分辨率局部裁剪 RapidOCR + 像素特征融合）。

相比整图缩放 OCR 的核心升级：
1. 仅对 8 个紧凑信息 ROI 原分辨率裁剪识别（告别大片棋盘花纹扫图），单帧解析耗时从 5.6s 降至 ~0.5s；
2. PP / 血量 / 手牌牌库墓地数字保持 2K 原分辨率 + 亮白前景增强，彻底消除斜体 `0 /0` 误认成 `6`；
3. 手牌带 (`my_hand_strip`) 同时兼容「右下收起态 (y≈0.88)」与「底部展开态 (y≈0.81)」，无需展开也能认出全手牌；
4. 我方主战者红盾自动根据红色像素占比在 `my_hp`（收起态）与 `my_hp_exp`（展开态）之间择优读取。
"""

from __future__ import annotations

import json
import math
import os
import re
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image, ImageDraw
from rapidocr_onnxruntime import RapidOCR

from card_matcher import CardMatcher
from window_capture import compute_all_rois, compute_emblem_slots, crop_roi

try:
    from art_matcher import ArtMatchResult, CardArtMatcher, _sobel_edge_u8, extract_board_art_crop
except Exception:
    ArtMatchResult = None
    CardArtMatcher = None
    _sobel_edge_u8 = None
    extract_board_art_crop = None


def _box_center(box_pts: List[List[float]]) -> Tuple[float, float]:
    xs = [p[0] for p in box_pts]
    ys = [p[1] for p in box_pts]
    return (sum(xs) / len(xs), sum(ys) / len(ys))


def _extract_ints(s: str) -> List[int]:
    return [int(x) for x in re.findall(r"\d+", s or "")]


def _norm_emblem_text(s: str) -> str:
    s = re.sub(r"^纹章\s*[：:·\-]?\s*", "", str(s or "").strip())
    s = re.sub(r"[\s·•・\-\_\(\)（）「」『』【】\[\]：:，,。.!！?？]+", "", s)
    return s


class EmblemMatcher:
    """读取 data/emblems.json，按 OCR 文本模糊匹配纹章名并反查 grantCardId 与倒计数。"""

    def __init__(self, emblems_json_path: str | Path):
        self.entries: List[Dict[str, Any]] = []
        p = Path(emblems_json_path)
        if not p.exists():
            return
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            items = raw.get("emblems") if isinstance(raw, dict) else []
            if isinstance(items, dict):
                items = list(items.values())
            for e in (items or []):
                if not isinstance(e, dict) or not e.get("name"):
                    continue
                grants = e.get("grants") or []
                gid = None
                for g in grants:
                    if isinstance(g, dict) and g.get("cardId") is not None:
                        gid = int(g["cardId"])
                        break
                self.entries.append({
                    "name": str(e["name"]),
                    "norm": _norm_emblem_text(str(e["name"])),
                    "grantCardId": gid,
                    "countdown": e.get("countdown"),
                })
        except Exception:
            self.entries = []

    def match(self, raw_text: str) -> Tuple[Optional[Dict[str, Any]], float]:
        q = _norm_emblem_text(raw_text)
        if not q or len(q) < 2 or not self.entries:
            return None, 0.0
        best_e: Optional[Dict[str, Any]] = None
        best_sc = 0.0
        for e in self.entries:
            en = e["norm"]
            if not en:
                continue
            if q == en:
                return e, 1.0
            if len(en) >= 3 and en in q:
                sc = 0.94
            elif len(q) >= 3 and q in en:
                sc = 0.86 * (len(q) / len(en)) + 0.10
            else:
                sc = SequenceMatcher(None, q, en).ratio()
            if sc > best_sc:
                best_sc = sc
                best_e = e
        return (best_e, best_sc) if best_sc >= 0.58 else (None, best_sc)


class SVWBStateReader:
    def __init__(
        self,
        cards_json_path: str | Path,
        emblems_json_path: Optional[str | Path] = None,
        art_manifest_path: Optional[str | Path] = None,
    ):
        cards_p = Path(cards_json_path)
        self.matcher = CardMatcher(cards_p, art_manifest_path=art_manifest_path)
        if emblems_json_path is None:
            emblems_json_path = cards_p.resolve().parent.parent / "emblems.json"
        self.emblem_matcher = EmblemMatcher(emblems_json_path)
        self.art_matcher: Optional[Any] = None
        if CardArtMatcher is not None:
            art_p = Path(art_manifest_path) if art_manifest_path else (cards_p.resolve().parent / "art" / "manifest.json")
            if art_p.exists():
                try:
                    self.art_matcher = CardArtMatcher(art_p)
                except Exception:
                    self.art_matcher = None
        self._activate_star_bgr: Optional[np.ndarray] = None
        star_p = Path(__file__).resolve().parent / "assets" / "activate_star_badge.png"
        if star_p.exists():
            try:
                self._activate_star_bgr = cv2.imread(str(star_p))
            except Exception:
                self._activate_star_bgr = None
        # 游戏 UI 全部正立，关闭方向分类器 (use_cls=False)；
        # det_limit_type="max" + side_len=960：小图不再被强制放大到 736，检测耗时可降一半以上；
        # 限制单实例 ONNX 线程 <= 4，防止与 MuMu 模拟器争抢 CPU 导致全系统卡顿。
        n_threads = min(4, max(2, (os.cpu_count() or 4) // 2))
        try:
            self.ocr = RapidOCR(
                use_cls=False,
                det_limit_type="max",
                det_limit_side_len=960,
                intra_op_num_threads=n_threads,
            )
        except TypeError:
            # 老版本 rapidocr_onnxruntime 不认 int8 线程/限制参数，退回最少参数
            self.ocr = RapidOCR(use_cls=False)
        # 数字专用轻量实例：HP/PP/费用这类已裁好的小数字框跳过检测与方向分类，
        # 单次调用从 ~120ms 降到 ~15ms。
        try:
            self.digit_ocr = RapidOCR(use_det=False, use_cls=False)
        except TypeError:
            self.digit_ocr = self.ocr
        # 战场/护符细条专用实例（min=320 防小数字被压扁漏检，与手牌宽条解耦）
        try:
            self.board_ocr = RapidOCR(
                use_cls=False,
                det_limit_type="min",
                det_limit_side_len=320,
                intra_op_num_threads=n_threads,
            )
        except TypeError:
            self.board_ocr = self.ocr

    def _ocr_batch_rois(
        self,
        img_rgb: np.ndarray,
        roi_specs: List[Tuple[str, Tuple[int, int, int, int], float]],
    ) -> Dict[str, List[Dict[str, Any]]]:
        """
        将多个小 ROI 垂直拼接到一张紧凑画布中，单次调用 RapidOCR 一次性全部识别，
        再按精确映射关系还原回原图坐标（单帧耗时从 10s 降至 < 1s，且保持原分辨率高清字形）。
        """
        gap = 18
        pad_x = 18
        strips: List[Tuple[str, Tuple[int, int, int, int], float, np.ndarray]] = []
        max_w = 64
        total_h = gap
        for name, box, scale in roi_specs:
            x0, y0, x1, y1 = box
            crop = img_rgb[y0:y1, x0:x1]
            if crop.size == 0:
                continue
            work = crop
            if abs(scale - 1.0) > 1e-3:
                nw = max(8, int(round(crop.shape[1] * scale)))
                nh = max(8, int(round(crop.shape[0] * scale)))
                interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
                work = cv2.resize(crop, (nw, nh), interpolation=interp)
            strips.append((name, box, scale, work))
            max_w = max(max_w, work.shape[1] + pad_x * 2)
            total_h += work.shape[0] + gap

        canvas = np.full((total_h, max_w, 3), 16, dtype=np.uint8)
        placements: List[Tuple[str, Tuple[int, int, int, int], float, int, int]] = []
        cur_y = gap
        for name, box, scale, work in strips:
            sh, sw, _ = work.shape
            canvas[cur_y:cur_y + sh, pad_x:pad_x + sw] = work
            placements.append((name, box, scale, cur_y, cur_y + sh))
            cur_y += sh + gap

        raw, _ = self.ocr(canvas)
        grouped: Dict[str, List[Dict[str, Any]]] = {name: [] for name, _, _ in roi_specs}
        for pts, txt, sc in (raw or []):
            cy_c = sum(p[1] for p in pts) / 4.0
            for name, (x0, y0, x1, y1), scale, py0, py1 in placements:
                if (py0 - 6) <= cy_c <= (py1 + 6):
                    orig_pts = [[(p[0] - pad_x) / scale + x0, (p[1] - py0) / scale + y0] for p in pts]
                    cx, cy = _box_center(orig_pts)
                    grouped[name].append({
                        "pts": orig_pts,
                        "cx": cx,
                        "cy": cy,
                        "text": str(txt).strip(),
                        "score": float(sc),
                    })
                    break
        for k in grouped:
            grouped[k].sort(key=lambda z: z["cx"])
        return grouped

    def _ocr_roi(
        self,
        img_rgb: np.ndarray,
        box: Tuple[int, int, int, int],
        scale: float = 1.0,
        pad: int = 0,
    ) -> List[Dict[str, Any]]:
        """对指定 ROI 裁剪并执行 OCR，返回映射回原图坐标系的文本框列表。"""
        x0, y0, x1, y1 = box
        crop = img_rgb[y0:y1, x0:x1]
        if crop.size == 0:
            return []
        work = crop
        if abs(scale - 1.0) > 1e-3:
            nw = max(8, int(round(crop.shape[1] * scale)))
            nh = max(8, int(round(crop.shape[0] * scale)))
            interp = cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA
            work = cv2.resize(crop, (nw, nh), interpolation=interp)
        if pad > 0:
            work = cv2.copyMakeBorder(work, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=(15, 18, 24))
        raw, _ = self.ocr(work)
        out: List[Dict[str, Any]] = []
        for pts, txt, sc in (raw or []):
            orig_pts = [[(p[0] - pad) / scale + x0, (p[1] - pad) / scale + y0] for p in pts]
            cx, cy = _box_center(orig_pts)
            out.append({
                "pts": orig_pts,
                "cx": cx,
                "cy": cy,
                "text": str(txt).strip(),
                "score": float(sc),
            })
        out.sort(key=lambda z: z["cx"])
        return out

    @staticmethod
    def _detect_follower_middle_badge(
        img_rgb: np.ndarray,
        atk_x: float,
        hp_x: float,
        shield_y: float,
        vh: int,
    ) -> Tuple[bool, str]:
        """
        检测随从蓝攻盾与红血盾正中间的能力图标（金色圆环 + 深炭黑底盘）：
        - effect_flag: 绿色小旗子（效果怪兽/持续或触发能力）
        - bane: 紫色（必杀）
        - last_words: 棕色（谢幕曲）
        - other_badge: 其他徽章
        - none: 无徽章（白板候选）
        """
        ih, iw = img_rgb.shape[:2]
        mx0 = (atk_x + hp_x) * 0.5
        my0 = shield_y + 0.008 * vh
        n_ang = 24
        angles = [(math.cos(2.0 * math.pi * k / n_ang), math.sin(2.0 * math.pi * k / n_ang)) for k in range(n_ang)]
        radii = (0.0235, 0.0250, 0.0265, 0.0280)

        best_gold = 0.0
        best_cx, best_cy = mx0, my0
        for dx in (-0.006, 0.0, 0.006):
            for dy in (-0.006, 0.0, 0.006):
                cx = mx0 + dx * vh
                cy = my0 + dy * vh
                hits = 0
                for ca, sa in angles:
                    ok = False
                    for rf in radii:
                        px = int(round(cx + ca * rf * vh))
                        py = int(round(cy + sa * rf * vh))
                        if 0 <= py < ih and 0 <= px < iw:
                            r = int(img_rgb[py, px, 0])
                            g = int(img_rgb[py, px, 1])
                            b = int(img_rgb[py, px, 2])
                            if r > 135 and g > 110 and b < 170 and (r - b) > 18:
                                ok = True
                                break
                    if ok:
                        hits += 1
                ratio = hits / n_ang
                if ratio > best_gold:
                    best_gold = ratio
                    best_cx, best_cy = cx, cy

        r_in = max(8, int(round(0.022 * vh)))
        x0, x1 = max(0, int(best_cx - r_in)), min(iw, int(best_cx + r_in))
        y0, y1 = max(0, int(best_cy - r_in)), min(ih, int(best_cy + r_in))
        patch = img_rgb[y0:y1, x0:x1]
        if patch.size == 0:
            return False, "none"

        ph, pw = patch.shape[:2]
        yy, xx = np.ogrid[:ph, :pw]
        dist = np.sqrt((xx - (best_cx - x0)) ** 2 + (yy - (best_cy - y0)) ** 2)
        inner = dist <= (0.020 * vh)
        inner_ring = (dist >= 0.014 * vh) & (dist <= 0.020 * vh)
        ring_cnt = int(inner_ring.sum())
        in_cnt = int(inner.sum())
        if ring_cnt <= 0 or in_cnt <= 0:
            return False, "none"

        v = cv2.cvtColor(patch, cv2.COLOR_RGB2HSV)[:, :, 2]
        dark_ring = float(((v < 80) & inner_ring).sum() / ring_cnt)
        if not (best_gold >= 0.75 and dark_ring >= 0.38):
            return False, "none"

        pr = patch[:, :, 0].astype(np.int16)
        pg = patch[:, :, 1].astype(np.int16)
        pb = patch[:, :, 2].astype(np.int16)
        green_in = float(((pg > 105) & ((pg - pr) > 25) & ((pg - pb) > 20) & inner).sum() / in_cnt)
        purple_in = float(((pr > 85) & (pb > 100) & ((pr - pg) > 20) & ((pb - pg) > 25) & inner).sum() / in_cnt)
        brown_in = float(((pr > 120) & (pg > 55) & (pb < 85) & ((pr - pb) > 50) & ((pr - pg) > 20) & inner).sum() / in_cnt)

        if green_in >= 0.12:
            return True, "effect_flag"
        if purple_in >= 0.10:
            return True, "bane"
        if brown_in >= 0.18:
            return True, "last_words"
        return True, "other_badge"

    def _ocr_single_number(self, crop_rgb: np.ndarray, max_val: int = 40) -> Optional[int]:
        """对单个红盾血量或小数字框做原图+亮白二值化+居中数字连通域紧裁补读。"""
        if crop_rgb.size == 0:
            return None
        h, w, _ = crop_rgb.shape
        scale = 2.0 if max(h, w) < 90 else 1.2
        big = cv2.resize(crop_rgb, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_CUBIC)
        padded = cv2.copyMakeBorder(big, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=(20, 20, 20))
        digit = getattr(self, "digit_ocr", self.ocr)

        def _pick_num(res: Any) -> Optional[int]:
            # use_det=False 返回 [txt, sc]（2 元组），常规检测器返回 [box, txt, sc]（3 元组）
            for item in (res or []):
                if not isinstance(item, (list, tuple)):
                    continue
                if len(item) == 2:
                    txt = str(item[0])
                elif len(item) >= 3:
                    txt = str(item[1])
                else:
                    continue
                for n in _extract_ints(txt):
                    if 0 <= n <= max_val:
                        return n
            return None

        res, _ = digit(padded)
        val = _pick_num(res)
        if val is not None:
            return val
        gray = cv2.cvtColor(padded, cv2.COLOR_RGB2GRAY)
        _, bw = cv2.threshold(gray, 175, 255, cv2.THRESH_BINARY)
        bw_rgb = cv2.cvtColor(bw, cv2.COLOR_GRAY2RGB)
        res2, _ = digit(bw_rgb)
        val = _pick_num(res2)
        if val is not None:
            return val

        # 浅白高蓝前景掩码：精确提取居中数字连通域并紧缩外框喂给 digit_ocr，剔除四周边缘与光环干扰
        cr = crop_rgb[:, :, 0].astype(np.int16)
        cg = crop_rgb[:, :, 1].astype(np.int16)
        cb = crop_rgb[:, :, 2].astype(np.int16)
        wm_tight = ((cb > 140) & (cr > 150) & (cg > 140)).astype(np.uint8) * 255
        n_lbl, _lbls, stats, _cents = cv2.connectedComponentsWithStats(wm_tight)
        min_ch = max(10, int(round(h * 0.18)))
        max_ch = max(min_ch + 4, int(round(h * 0.72)))
        max_cw = max(8, int(round(w * 0.70)))
        digit_boxes = []
        for ci in range(1, n_lbl):
            cx_i, cy_i, cw_i, ch_i, area_i = [int(v) for v in stats[ci]]
            if not (min_ch <= ch_i <= max_ch and 4 <= cw_i <= max_cw and area_i >= 30):
                continue
            mid_x = cx_i + cw_i * 0.5
            mid_y = cy_i + ch_i * 0.5
            if abs(mid_x - w * 0.5) <= w * 0.36 and (h * 0.14) <= mid_y <= (h * 0.86):
                digit_boxes.append((cx_i, cy_i, cx_i + cw_i, cy_i + ch_i))
        if digit_boxes:
            bx0 = max(0, min(b[0] for b in digit_boxes) - 7)
            by0 = max(0, min(b[1] for b in digit_boxes) - 6)
            bx1 = min(w, max(b[2] for b in digit_boxes) + 7)
            by1 = min(h, max(b[3] for b in digit_boxes) + 6)
            tight_raw = crop_rgb[by0:by1, bx0:bx1]
            if tight_raw.size > 0:
                res_t, _ = digit(tight_raw)
                val = _pick_num(res_t)
                if val is not None:
                    return val
                wm_sub = wm_tight[by0:by1, bx0:bx1]
                wm_sub_big = cv2.resize(wm_sub, (wm_sub.shape[1] * 2, wm_sub.shape[0] * 2), interpolation=cv2.INTER_CUBIC)
                inv_sub = cv2.copyMakeBorder(cv2.cvtColor(255 - wm_sub_big, cv2.COLOR_GRAY2RGB), 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=(255, 255, 255))
                val = _pick_num(digit(inv_sub)[0])
                if val is not None:
                    return val

        # 全局浅白增强兜底（反色黑字白底 & 正色白字黑底）
        wm_all = ((cr > 150) & (cg > 150) & (cb > 135)).astype(np.uint8) * 255
        wm_big = cv2.resize(wm_all, (w * 2, h * 2), interpolation=cv2.INTER_CUBIC)
        inv_rgb = cv2.copyMakeBorder(cv2.cvtColor(255 - wm_big, cv2.COLOR_GRAY2RGB), 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=(255, 255, 255))
        val = _pick_num(digit(inv_rgb)[0])
        if val is not None:
            return val
        pos_rgb = cv2.copyMakeBorder(cv2.cvtColor(wm_big, cv2.COLOR_GRAY2RGB), 20, 20, 20, 20, cv2.BORDER_CONSTANT, value=(0, 0, 0))
        val = _pick_num(digit(pos_rgb)[0])
        if val is not None:
            return val

        if digit is not self.ocr:
            res3, _ = self.ocr(padded)
            val = _pick_num(res3)
            if val is not None:
                return val
        return None

    @staticmethod
    def _has_green_pp_orbs(img_rgb: np.ndarray, pp_box: Tuple[int, int, int, int]) -> bool:
        """检测 PP 面板下半部绿色能量点圆点是否存在，防止 `0 /N` 漏分子时误判为 `N /N`。"""
        pp_crop = crop_roi(img_rgb, pp_box)
        if pp_crop.size == 0 or pp_crop.shape[0] < 8:
            return True
        bot = pp_crop[int(pp_crop.shape[0] * 0.55):, :]
        br = bot[:, :, 0].astype(np.int16)
        bg = bot[:, :, 1].astype(np.int16)
        bb = bot[:, :, 2].astype(np.int16)
        green_ratio = float(((bg > 155) & ((bg - br) > 25) & ((bg - bb) > 25)).mean())
        return green_ratio >= 0.012

    def _parse_pp_roi(self, img_rgb: np.ndarray, pp_box: Tuple[int, int, int, int], num_box: Tuple[int, int, int, int]) -> Tuple[int, int, List[Dict[str, Any]]]:
        """精准解析右侧 `能量点 X /Y`（优先原分辨率整框，未读到斜杠时用纯白字二值化补读数字框）。"""
        hits = self._ocr_roi(img_rgb, pp_box, scale=1.0, pad=8)
        joined = " ".join(x["text"] for x in hits)
        m = re.search(r"(\d+)\s*/\s*(\d+)", joined)
        if m:
            return int(m.group(1)), int(m.group(2)), hits

        # 纯白字二值化专门对付斜体 `0 /0`
        crop = crop_roi(img_rgb, num_box)
        if crop.size > 0:
            big = cv2.resize(crop, (crop.shape[1] * 2, crop.shape[0] * 2), interpolation=cv2.INTER_CUBIC)
            # 白色字体高亮度低饱和度掩码
            r = big[:, :, 0].astype(np.int16)
            g = big[:, :, 1].astype(np.int16)
            b = big[:, :, 2].astype(np.int16)
            white = ((r > 180) & (g > 180) & (b > 170)).astype(np.uint8) * 255
            padded = cv2.copyMakeBorder(cv2.cvtColor(white, cv2.COLOR_GRAY2RGB), 18, 18, 18, 18, cv2.BORDER_CONSTANT, value=(0, 0, 0))
            res2, _ = self.ocr(padded)
            j2 = " ".join(str(t) for _, t, _ in (res2 or []))
            m2 = re.search(r"(\d+)\s*/\s*(\d+)", j2)
            if m2:
                return int(m2.group(1)), int(m2.group(2)), hits
            nums2 = _extract_ints(j2)
            if len(nums2) >= 2:
                return min(10, nums2[0]), min(10, nums2[1]), hits
            if len(nums2) == 1:
                v = nums2[0]
                if v == 1010:
                    return 10, 10, hits
                if v == 0:
                    return 0, 0, hits
                m_slash = re.search(r"/\s*(\d+)", j2)
                if m_slash:
                    return 0, min(10, int(m_slash.group(1))), hits
                if 10 <= v <= 99 and v % 10 >= v // 10:
                    return v // 10, v % 10, hits
                if not self._has_green_pp_orbs(img_rgb, pp_box):
                    return 0, min(10, v), hits
                return min(10, v), min(10, v), hits

        nums = _extract_ints(joined)
        if len(nums) >= 2:
            return min(10, nums[0]), min(10, nums[1]), hits
        if len(nums) == 1:
            v = nums[0]
            if v == 1010:
                return 10, 10, hits
            m_slash = re.search(r"/\s*(\d+)", joined)
            if m_slash:
                return 0, min(10, int(m_slash.group(1))), hits
            if not self._has_green_pp_orbs(img_rgb, pp_box):
                return 0, min(10, v), hits
            return min(10, v), min(10, v), hits
        return 0, 0, hits

    @staticmethod
    def _red_shield_score(crop_rgb: np.ndarray) -> float:
        """检测红盾存在得分（R 高且 G/B 低），用于自动区分收起态/展开态的我方红盾位置。"""
        if crop_rgb.size == 0:
            return 0.0
        r = crop_rgb[:, :, 0].astype(np.float32)
        g = crop_rgb[:, :, 1].astype(np.float32)
        b = crop_rgb[:, :, 2].astype(np.float32)
        return float(((r > 130) & ((r - g) > 55) & ((r - b) > 55)).mean())

    @staticmethod
    def _detect_end_turn_my_turn(crop_rgb: np.ndarray) -> bool:
        if crop_rgb.size == 0:
            return False
        h, w, _ = crop_rgb.shape
        center = crop_rgb[int(h * 0.25):int(h * 0.75), int(w * 0.25):int(w * 0.75)]
        r = center[:, :, 0].astype(np.float32)
        b = center[:, :, 2].astype(np.float32)
        return float(((b > 165) & ((b - r) > 65)).mean()) > 0.22

    @staticmethod
    def _detect_extra_pp_available(crop_rgb: np.ndarray) -> bool:
        if crop_rgb.size == 0:
            return False
        r = crop_rgb[:, :, 0].astype(np.float32)
        g = crop_rgb[:, :, 1].astype(np.float32)
        b = crop_rgb[:, :, 2].astype(np.float32)
        return float(((r > 155) & (g > 65) & (g < 165) & (b < 60)).mean()) > 0.20

    @staticmethod
    def _detect_detail_panel_open(crop_rgb: np.ndarray) -> bool:
        """快速判断左上角是否弹出了深蓝灰半透明卡牌详情浮窗，未打开时跳过 OCR 省 80ms。"""
        if crop_rgb.size == 0:
            return False
        h, w, _ = crop_rgb.shape
        bar = crop_rgb[int(h * 0.14):int(h * 0.30), int(w * 0.20):int(w * 0.85)]
        if bar.size == 0:
            return False
        # 详情标题栏为均匀深青灰/深蓝底 + 高亮白字，方差和色彩特征稳定
        b = bar[:, :, 2].astype(np.float32)
        r = bar[:, :, 0].astype(np.float32)
        dark_blue = float(((b > r) & (r < 95) & (b < 145)).mean())
        return dark_blue > 0.45

    @staticmethod
    def _count_orb_pips(crop_rgb: np.ndarray, kind: str) -> int:
        if crop_rgb.size == 0:
            return 0
        h, w, _ = crop_rgb.shape
        # SVWB 进化球两颗菱形指示钻位于球体下半部 (y≈0.64..0.84)
        left_pip = crop_rgb[int(h * 0.64):int(h * 0.84), int(w * 0.28):int(w * 0.44)]
        right_pip = crop_rgb[int(h * 0.64):int(h * 0.84), int(w * 0.56):int(w * 0.72)]
        cnt = 0
        for pip in (left_pip, right_pip):
            if pip.size == 0:
                continue
            r = pip[:, :, 0].astype(np.float32)
            g = pip[:, :, 1].astype(np.float32)
            b = pip[:, :, 2].astype(np.float32)
            if kind == "ep":
                # 亮橙黄色菱形钻
                lit = float(((r > 180) & (g > 110) & ((r - b) > 75)).mean()) > 0.16
            else:
                # 亮蓝紫色超进化菱形钻
                lit = float(((b > 160) & (r > 110) & ((b - g) > 20)).mean()) > 0.16
            if lit:
                cnt += 1
        return cnt

    @staticmethod
    def detect_emblem_slot_occupancy(img_rgb: np.ndarray) -> Dict[str, List[Dict[str, Any]]]:
        """
        纯像素 (< 0.5ms) 检测我方/敌方各 5 个纹章圆形槽是否非空。
        空槽为暗半透明灰圆（低亮度、低色差、低方差），有纹章时圆盘内部出现高亮度彩色头像/图案。
        """
        vh, vw, _ = img_rgb.shape
        slots_map = compute_emblem_slots(vw, vh)
        out: Dict[str, List[Dict[str, Any]]] = {"me": [], "opponent": []}
        for side, slot_list in slots_map.items():
            for idx, (cx, cy, rad) in enumerate(slot_list):
                r_in = max(6, int(rad * 0.68))
                x0 = max(0, int(cx - r_in))
                x1 = min(vw, int(cx + r_in))
                y0 = max(0, int(cy - r_in))
                y1 = min(vh, int(cy + r_in))
                patch = img_rgb[y0:y1, x0:x1]
                occupied = False
                bright_ratio = 0.0
                std_v = 0.0
                if patch.size > 0:
                    pf = patch.astype(np.float32)
                    luma = 0.299 * pf[:, :, 0] + 0.587 * pf[:, :, 1] + 0.114 * pf[:, :, 2]
                    bright_ratio = float((luma > 135.0).mean())
                    std_v = float(luma.std())
                    # 实图对比：空槽 bright_ratio < 0.04 & std < 22；挂纹章后 bright_ratio > 0.15 且 std > 35
                    occupied = (bright_ratio > 0.12 and std_v > 26.0) or (bright_ratio > 0.22) or (std_v > 42.0)
                out[side].append({
                    "slot": idx,
                    "cx": round(float(cx), 1),
                    "cy": round(float(cy), 1),
                    "occupied": occupied,
                    "bright": round(bright_ratio, 3),
                    "std": round(std_v, 1),
                })
        return out

    def read_clicked_card_detail(
        self,
        img_rgb: np.ndarray,
        prefer_deck_ids: Optional[List[str]] = None,
        read_body: bool = True,
    ) -> Optional[Dict[str, Any]]:
        """
        点击场上卡牌或悬停手牌后，读取左上详情浮窗 (detail_name + detail_cost [+ 可选效果正文])，
        返回匹配后的真实 cardId、名称、实时费用、关键词以及是否已进化/超进化。
        手牌悬停传 read_body=False 仅做单次拼图 OCR，耗时 ~50ms。
        """
        vh, vw, _ = img_rgb.shape
        rois = compute_all_rois(vw, vh)
        batch = self._ocr_batch_rois(
            img_rgb,
            [
                ("detail_name", rois["detail_name"], 1.0),
                ("detail_cost", rois["detail_cost"], 1.4),
            ],
        )
        name_hits = batch.get("detail_name") or []
        if not name_hits:
            return None
        raw_name = "".join(x["text"] for x in name_hits).strip()
        cost_hits = batch.get("detail_cost") or []
        cost_nums = _extract_ints(" ".join(x["text"] for x in cost_hits))
        dcost = cost_nums[0] if cost_nums else self._ocr_single_number(crop_roi(img_rgb, rois["detail_cost"]), max_val=20)
        matched, conf = self.matcher.match(raw_name, cost_hint=dcost, prefer_deck_ids=prefer_deck_ids)
        if not matched or conf < 0.55:
            return None

        kws: List[str] = list(matched.keywords or [])
        cannot_atk = False
        super_evolved = False
        evolved = False
        if read_body:
            # 读取详情正文区，提取实时赋予的关键词（守护/疾驰/突进/潜行/屏障/无法攻击）及进化状态
            body_box = (
                max(0, int(0.020 * vh)),
                max(0, int(0.110 * vh)),
                min(vw, int(0.600 * vh)),
                min(vh, int(0.460 * vh)),
            )
            body_hits = self._ocr_roi(img_rgb, body_box, scale=1.0, pad=8)
            body_txt = " ".join(x["text"] for x in body_hits)
            for kw in ("守护", "疾驰", "突进", "潜行", "屏障", "必杀", "吸血", "威压"):
                if f"【{kw}】" in body_txt and kw not in kws:
                    kws.append(kw)
            if "潜伏" in body_txt and "潜行" not in kws:
                kws.append("潜行")
            cannot_atk = ("无法攻击" in body_txt) or ("不能攻击" in body_txt)
            super_evolved = ("超进化后" in body_txt) or ("已超进化" in body_txt)
            evolved = super_evolved or ("进化后" in body_txt) or ("已进化" in body_txt)
        return {
            "cardId": int(matched.card_id),
            "name": matched.name,
            "ocrText": raw_name,
            "confidence": round(conf, 3),
            "cost": dcost if dcost is not None else matched.cost,
            "originalCost": matched.cost,
            "type": matched.card_type,
            "cls": matched.cls,
            "attack": matched.attack,
            "health": matched.health,
            "tribe": list(matched.tribe or []),
            "keywords": kws,
            "cannotAttack": cannot_atk,
            "evolved": evolved,
            "superEvolved": super_evolved,
        }

    def read_clicked_emblem_detail(
        self,
        img_rgb: np.ndarray,
        side: str = "me",
    ) -> Optional[Dict[str, Any]]:
        """
        左键单击纹章图标后，读取弹出的纹章详情面板，匹配 data/emblems.json 得到纹章名、grantCardId 与倒计数。
        同时兼容「左上通用详情栏」与「纹章槽旁边弹出的局部浮窗」。
        """
        vh, vw, _ = img_rgb.shape
        rois = compute_all_rois(vw, vh)
        candidate_boxes = [
            rois["detail_panel"],
            (0, int(vh * 0.02), int(vw * 0.42), int(vh * 0.52)),
        ]
        if side == "opponent":
            candidate_boxes.append((int(vw * 0.42), int(vh * 0.02), int(vw * 0.92), int(vh * 0.52)))
        else:
            candidate_boxes.append((0, int(vh * 0.35), int(vw * 0.48), int(vh * 0.86)))

        for box in candidate_boxes:
            hits = self._ocr_roi(img_rgb, box, scale=1.0, pad=10)
            if not hits:
                continue
            # 按 y 从上到下排序，标题通常在最上面几行
            hits_y = sorted(hits, key=lambda z: (round(z["cy"] / 18.0), z["cx"]))
            full_txt = " ".join(x["text"] for x in hits_y)
            best_m = None
            best_conf = 0.0
            best_raw = ""
            # 既逐行匹配，也尝试匹配整段含「纹章」的标题行
            for h in hits_y[:8]:
                t = str(h["text"] or "").strip()
                if len(t) < 2:
                    continue
                m, c = self.emblem_matcher.match(t)
                if m and c > best_conf:
                    best_m, best_conf, best_raw = m, c, t
            if best_m is None:
                # 尝试用卡牌名匹配器兜底（绝大多数纹章与授予卡同名）
                for h in hits_y[:6]:
                    t = str(h["text"] or "").strip()
                    if len(t) < 2 or any(bad in t for bad in ("进化", "回合", "能量点", "显示增幅")):
                        continue
                    cm, cc = self.matcher.match(t)
                    if cm and cc >= 0.72:
                        m2, c2 = self.emblem_matcher.match(cm.name)
                        if m2:
                            best_m, best_conf, best_raw = m2, max(cc, c2), t
                            break
                        best_m = {
                            "name": cm.name,
                            "grantCardId": int(cm.card_id),
                            "countdown": None,
                        }
                        best_conf = cc
                        best_raw = t
                        break
            if best_m is not None:
                # 若详情正文里出现当前【吟唱_N】或倒计数数字，优先取实时值
                cd = best_m.get("countdown")
                m_cd = re.search(r"(?:吟唱|倒计数)[\s_：:]*(\d+)", full_txt)
                if m_cd:
                    cd = int(m_cd.group(1))
                return {
                    "name": best_m["name"],
                    "cardId": best_m.get("grantCardId"),
                    "grantCardId": best_m.get("grantCardId"),
                    "countdown": cd,
                    "ocrText": best_raw,
                    "confidence": round(best_conf, 3),
                }
        return None

    def _parse_hand_strip_cards(
        self,
        img_rgb: np.ndarray,
        hand_hits: List[Dict[str, Any]],
        prefer_deck_ids: Optional[List[str]] = None,
        focused_card: Optional[Dict[str, Any]] = None,
    ) -> List[Dict[str, Any]]:
        """把手牌带 OCR 文本块解析成结构化手牌列表（read_frame 与 read_expanded_hand_only 共用）。"""
        vh, vw = img_rgb.shape[0], img_rgb.shape[1]
        name_tokens = [
            it for it in hand_hits
            if not re.fullmatch(r"\d+", it["text"])
            and len(it["text"]) >= 2
            and not any(bad in it["text"] for bad in ("增幅", "能量", "回合", "记录"))
        ]
        num_tokens = [it for it in hand_hits if re.fullmatch(r"\d{1,3}", it["text"])]

        def _clean_cost_token(num_it: Dict[str, Any]) -> Optional[int]:
            """分离绿底费用数字与紧贴其右侧的白底魔力增幅数字（如 '05'->0, '15'->1, '60'->6）。"""
            txt = str(num_it["text"])
            val = int(txt)
            if len(txt) == 1:
                return val
            # 检查文本框右半区域是否为高亮度白色增幅圆圈，若是则右侧为增幅数，左侧为真实费用
            pts = num_it["pts"]
            x0 = max(0, int(min(p[0] for p in pts)))
            x1 = min(vw, int(max(p[0] for p in pts)))
            y0 = max(0, int(min(p[1] for p in pts)))
            y1 = min(vh, int(max(p[1] for p in pts)))
            if (x1 - x0) >= 16 and (y1 - y0) >= 8:
                mid = (x0 + x1) // 2
                left_c = img_rgb[y0:y1, x0:mid]
                right_c = img_rgb[y0:y1, mid:x1]
                if left_c.size > 0 and right_c.size > 0:
                    lg = float(((left_c[:, :, 1].astype(np.int16) - left_c[:, :, 0].astype(np.int16)) > 20).mean())
                    rw = float(((right_c[:, :, 0] > 180) & (right_c[:, :, 1] > 180) & (right_c[:, :, 2] > 175)).mean())
                    if lg > 0.15 and rw > 0.25:
                        if len(txt) >= 3 and int(txt[:2]) <= 15:
                            return int(txt[:2])
                        return int(txt[0])
            if val > 20:
                if len(txt) >= 3 and int(txt[:2]) <= 15:
                    return int(txt[:2])
                return int(txt[0])
            return val

        hand_cards: List[Dict[str, Any]] = []
        for tok in name_tokens:
            cost_val: Optional[int] = None
            best_dx = 9999.0
            for num_it in num_tokens:
                dx = tok["cx"] - num_it["cx"]
                dy = abs(tok["cy"] - num_it["cy"])
                # 卡名被邻牌挡住一半只露 2 字时，名字中心更靠近左侧绿色费用圈，故下限放宽到 0.012*vh
                if int(vh * 0.012) <= dx <= int(vh * 0.145) and dy <= int(vh * 0.044) and dx < best_dx:
                    cleaned = _clean_cost_token(num_it)
                    if cleaned is not None:
                        best_dx = dx
                        cost_val = cleaned
            matched, conf = self.matcher.match(tok["text"], cost_hint=cost_val, prefer_deck_ids=prefer_deck_ids)
            if matched and conf >= 0.56:
                # 同一张卡若被竖直切碎成两个邻近文本块，仅保留置信度更高的那一个
                if hand_cards and abs(tok["cx"] - hand_cards[-1]["_cx"]) < (0.032 * vh) and hand_cards[-1]["cardId"] == matched.card_id:
                    if conf > hand_cards[-1]["confidence"]:
                        hand_cards[-1]["confidence"] = round(conf, 3)
                        hand_cards[-1]["ocrText"] = tok["text"]
                    continue
                hand_cards.append({
                    "cardId": matched.card_id,
                    "name": matched.name,
                    "ocrText": tok["text"],
                    "confidence": round(conf, 3),
                    "cost": cost_val if cost_val is not None else matched.cost,
                    "originalCost": matched.cost,
                    "type": matched.card_type,
                    "cls": matched.cls,
                    "attack": matched.attack,
                    "health": matched.health,
                    "tribe": matched.tribe,
                    "keywords": matched.keywords,
                    "_cx": round(tok["cx"], 1),
                    "_cy": round(tok["cy"], 1),
                })

        if focused_card and hand_cards and hand_cards[-1]["cardId"] == focused_card["cardId"]:
            hand_cards[-1]["cost"] = focused_card["cost"]
        return hand_cards

    def read_expanded_hand_only(
        self,
        arr: np.ndarray,
        prefer_deck_ids: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        """
        展开态手牌专用超轻量读取：只跑「手牌带 + 手牌数」两张小拼图（约 1 次 ONNX），
        完全跳过 HUD 血量/PP/回合归属/战场扫描，单帧耗时约为 read_frame 的 1/4。
        返回结构与 read_frame 兼容的子集：{"handLayout", "me": {"hand", "handCount"}}。
        """
        empty = {"handLayout": "expanded", "me": {"hand": [], "handCount": 0}}
        if arr is None or getattr(arr, "size", 0) == 0:
            return empty
        img_rgb = arr
        vh, vw = img_rgb.shape[0], img_rgb.shape[1]
        rois = compute_all_rois(vw, vh)
        specs: List[Tuple[str, Tuple[int, int, int, int], float]] = [
            ("my_hand_strip", rois["my_hand_expanded"], 1.0),
            ("my_hand_cnt", rois["my_hand_cnt"], 1.4),
        ]
        grouped = self._ocr_batch_rois(img_rgb, specs)
        hand_cards = self._parse_hand_strip_cards(
            img_rgb, grouped.get("my_hand_strip") or [], prefer_deck_ids, None
        )
        hand_cnt = 0
        for h in (grouped.get("my_hand_cnt") or []):
            if len(re.findall(r"[\u4e00-\u9fff]", str(h.get("text") or ""))) >= 2:
                continue
            for n in _extract_ints(h["text"]):
                if 0 <= n <= 12:
                    hand_cnt = n
                    break
            if hand_cnt > 0:
                break
        if hand_cnt <= 0:
            v_h = self._ocr_single_number(crop_roi(img_rgb, rois["my_hand_cnt"]), max_val=12)
            if v_h is not None and 0 <= v_h <= 12:
                hand_cnt = v_h
        if hand_cnt <= 0:
            hand_cnt = len(hand_cards)
        return {"handLayout": "expanded", "me": {"hand": hand_cards, "handCount": hand_cnt}}

    def _apply_art_match_to_slot(self, slot: Dict[str, Any], res: Any) -> None:
        cid_int = int(res.card_id)
        entry = self.matcher.by_id.get(str(res.card_id))
        slot["cardId"] = cid_int
        slot["name"] = entry.name if entry else res.base_name
        slot["matchedBy"] = "art"
        slot["artSource"] = res.source
        slot["artScore"] = round(float(res.score), 3)
        slot["artMargin"] = round(float(res.margin), 3)
        slot["artStyleName"] = res.style_name
        if res.is_evo:
            slot["evolved"] = True
        if entry is not None:
            slot["cost"] = entry.cost
            slot["cls"] = entry.cls
            slot["tribe"] = list(entry.tribe or [])
            slot["originalAttack"] = entry.attack
            slot["originalHealth"] = entry.health
            merged_kws = list(slot.get("keywords") or [])
            for kw in (entry.keywords or []):
                if kw not in merged_kws:
                    merged_kws.append(kw)
            slot["keywords"] = merged_kws

    def _infer_allowed_classes(self, prefer_deck_ids: Optional[List[str]]) -> Optional[List[str]]:
        """从我方牌表 ID 列表推导出主职业 + 中立，过滤我方场上跨职业误识别。"""
        if not prefer_deck_ids:
            return None
        cls_counts: Dict[str, int] = {}
        for cid in prefer_deck_ids:
            entry = self.matcher.by_id.get(str(cid))
            if entry and entry.cls and entry.cls != "中立":
                cls_counts[entry.cls] = cls_counts.get(entry.cls, 0) + 1
        if not cls_counts:
            return None
        main_cls = max(cls_counts.items(), key=lambda x: x[1])[0]
        return [main_cls, "中立"]

    def enrich_slot_with_art(
        self,
        img_rgb: np.ndarray,
        slot: Dict[str, Any],
        side: str,
        kind: str,
        prefer_deck_ids: Optional[List[str]] = None,
    ) -> bool:
        """按需对单个场上槽位执行卡图匹配并补齐卡牌静态属性，返回是否命中。"""
        slot.setdefault("matchedBy", "none")
        slot.setdefault("artScore", 0.0)
        if self.art_matcher is None or extract_board_art_crop is None:
            return False
        vh = img_rgb.shape[0]
        crop_art = extract_board_art_crop(
            img_rgb,
            float(slot.get("_cx") or 0.0),
            float(slot.get("_cy") or 0.0),
            vh,
            kind=kind,
        )
        if crop_art is None:
            return False
        allowed_cls = self._infer_allowed_classes(prefer_deck_ids) if side == "me" else None
        try:
            res = self.art_matcher.match_art(
                crop_art,
                kind=kind,
                prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
                allowed_classes=allowed_cls,
            )
        except TypeError:
            res = self.art_matcher.match_art(
                crop_art,
                kind=kind,
                prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
            )
        if res is None:
            return False
        self._apply_art_match_to_slot(slot, res)
        return True

    @staticmethod
    def _clean_ui_btn(t: str) -> str:
        return re.sub(r"[\s·•・\.。，,！!？\?『』「」【】\[\]]+", "", str(t or "")).strip()

    @staticmethod
    def _is_prompt_sentence(t: str) -> bool:
        s = re.sub(r"\s+", "", str(t or "")).strip()
        if not s or len(s) > 10:
            return True
        return s.endswith(("。", "，", ",", ".", "！", "!", "？", "?"))

    @classmethod
    def _select_non_battle_action(
        cls,
        ui_hits: List[Dict[str, Any]],
        vw: int,
        vh: int,
        img_rgb: Optional[np.ndarray] = None,
    ) -> Tuple[Optional[str], bool, Optional[Dict[str, Any]]]:
        """从非战斗界面 OCR 命中的文本中甄别胜负结算与可点击推进按钮，过滤弹窗正文和底部主导航栏。"""
        joined_ui = " ".join(str(x.get("text") or "") for x in ui_hits)
        joined_up = joined_ui.upper()

        match_result: Optional[str] = None
        if any(k in joined_up for k in ("YOU WIN", "VICTORY", "WIN")) or "胜利" in joined_ui:
            match_result = "win"
        elif any(k in joined_up for k in ("YOU LOSE", "DEFEAT", "LOSE")) or "败北" in joined_ui or "失败" in joined_ui:
            match_result = "loss"
        elif "DRAW" in joined_up or "平局" in joined_ui:
            match_result = "draw"

        has_main_nav = (
            any(("单人模式" in str(x.get("text") or "") or "单人式" in str(x.get("text") or "")) for x in ui_hits)
            and any(k in joined_ui for k in ("主界面", "商店", "竞技场"))
        )

        is_battle_log = (
            ("对战记录" in joined_ui or "對戰記錄" in joined_ui)
            and any(k in joined_ui for k in ("详细信息", "詳細信息", "破坏", "破壞"))
        )
        if is_battle_log:
            return (
                None,
                False,
                {"text": "关闭对战记录", "cx": round(vw * 0.509, 1), "cy": round(vh * 0.069, 1)},
            )

        result_kws = ["对战结果", "电脑牌组", "再次挑战", "再来一战", "再来一局", "再战", "获得奖励", "任务达成"]
        if not has_main_nav:
            result_kws.append("使用牌组")
        is_result_screen = (match_result is not None) or any(k in joined_ui for k in result_kws)

        exact_priority = (
            "再开", "对战", "再次挑战", "再来一战", "再来一局", "再次对战", "再战",
            "开始对战", "对战开始", "返回标题画面", "点击开始游戏",
        )
        btn_priority = (
            "再开", "再次挑战", "再来一战", "再来一局", "再次对战", "再战", "重新挑战",
            "开始对战", "对战开始", "练习对战", "单人练习",
            "返回标题画面", "点击开始游戏", "安卓区", "安卓", "登录", "开始",
            "下一步", "继续", "关闭", "跳过", "确定", "好的", "OK", "决定", "返回", "确认",
        )
        action_btn: Optional[Dict[str, Any]] = None
        for ekw in exact_priority:
            cands = []
            for x in ui_hits:
                raw_t = str(x.get("text") or "")
                if cls._is_prompt_sentence(raw_t):
                    continue
                if cls._clean_ui_btn(raw_t) != ekw:
                    continue
                if ekw == "对战":
                    if float(x.get("cy") or 0.0) >= 0.86 * vh:
                        continue
                    if has_main_nav and not is_result_screen:
                        continue
                cands.append(x)
            if cands:
                cands.sort(key=lambda z: float(z.get("cy") or 0.0), reverse=True)
                hit = cands[0]
                action_btn = {"text": cls._clean_ui_btn(hit["text"]) or hit["text"], "cx": round(hit["cx"], 1), "cy": round(hit["cy"], 1)}
                break

        if action_btn is None and is_result_screen:
            cands_b = [
                x for x in ui_hits
                if not cls._is_prompt_sentence(str(x.get("text") or ""))
                and float(x.get("cy") or 0.0) < 0.86 * vh
                and "对战" in cls._clean_ui_btn(x["text"])
                and len(cls._clean_ui_btn(x["text"])) <= 4
                and cls._clean_ui_btn(x["text"]) not in ("对战结果", "对战记录", "对战菜单")
            ]
            if cands_b:
                cands_b.sort(key=lambda z: float(z.get("cy") or 0.0), reverse=True)
                hit_battle = cands_b[0]
                action_btn = {"text": "对战", "cx": round(hit_battle["cx"], 1), "cy": round(hit_battle["cy"], 1)}

        if action_btn is None:
            for kw in btn_priority:
                if is_result_screen and kw in ("返回", "回放", "任务", "确认"):
                    continue
                if has_main_nav and not is_result_screen and kw in ("对战", "返回", "确认"):
                    continue
                if kw == "确认" and "使用牌组" in joined_ui:
                    continue
                cands_k = [
                    x for x in ui_hits
                    if not cls._is_prompt_sentence(str(x.get("text") or ""))
                    and (kw in str(x.get("text") or "") or kw == str(x.get("text") or "").upper())
                ]
                if cands_k:
                    cands_k.sort(key=lambda z: float(z.get("cy") or 0.0), reverse=True)
                    hit = cands_k[0]
                    action_btn = {"text": hit["text"], "cx": round(hit["cx"], 1), "cy": round(hit["cy"], 1)}
                    break

        if is_result_screen and action_btn is None and img_rgb is not None and any(k in joined_ui for k in ("对战结果", "使用牌组", "电脑牌组")):
            bx0_r, by0_r = int(vw * 0.78), int(vh * 0.58)
            bx1_r, by1_r = int(vw * 0.91), int(vh * 0.81)
            orb_patch = img_rgb[by0_r:by1_r, bx0_r:bx1_r]
            if orb_patch.size > 0:
                pr = orb_patch[:, :, 0].astype(np.float32)
                pb = orb_patch[:, :, 2].astype(np.float32)
                blue_r = float(((pb > 150) & ((pb - pr) > 55)).mean())
                if blue_r >= 0.22:
                    action_btn = {
                        "text": "对战",
                        "cx": round(vw * 0.843, 1),
                        "cy": round(vh * 0.696, 1),
                    }
        return match_result, is_result_screen, action_btn

    def read_frame(
        self,
        img_rgb: np.ndarray,
        prefer_deck_ids: Optional[List[str]] = None,
        save_debug_path: Optional[str | Path] = None,
        scan_board: bool = False,
        skip_art_match: bool = False,
    ) -> Dict[str, Any]:
        vh, vw, _ = img_rgb.shape
        rois = compute_all_rois(vw, vh)
        all_items: List[Dict[str, Any]] = []

        # 0. 优先检测起手换牌 Mulligan 界面：换牌时顶部敌方红盾被交换区遮挡 (op_shield_sc 很低)，
        #    不能用 `and my_shield < 0.08`，因为第 4 张红色手牌边框可能刚好落在 my_hp ROI 内
        op_shield_sc = self._red_shield_score(crop_roi(img_rgb, rois["op_hp"]))
        my_shield_norm = self._red_shield_score(crop_roi(img_rgb, rois["my_hp"]))
        my_shield_exp = self._red_shield_score(crop_roi(img_rgb, rois["my_hp_exp"]))

        if op_shield_sc < 0.12:
            hint_hits = self._ocr_roi(img_rgb, rois["mulligan_hint"], scale=0.80)
            hint_txt = " ".join(x["text"] for x in hint_hits)
            if "交换" in hint_txt or "拖动" in hint_txt or "保留" in hint_txt or "想要交换" in hint_txt:
                card_hits = self._ocr_roi(img_rgb, rois["mulligan_cards"], scale=0.90)
                seat_hits = self._ocr_roi(img_rgb, (int(vw * 0.80), int(vh * 0.80), vw, vh), scale=0.90)
                seat_txt = " ".join(x["text"] for x in seat_hits)
                all_items.extend(hint_hits)
                all_items.extend(card_hits)
                my_seat = "second" if ("后手" in seat_txt or "后手" in hint_txt) else "first"
                mull_cards = []
                for tok in card_hits:
                    if re.fullmatch(r"\d+", tok["text"]) or len(tok["text"]) < 2:
                        continue
                    matched, conf = self.matcher.match(tok["text"], prefer_deck_ids=prefer_deck_ids)
                    if matched and conf >= 0.55:
                        mull_cards.append({
                            "cardId": matched.card_id,
                            "name": matched.name,
                            "ocrText": tok["text"],
                            "confidence": round(conf, 3),
                            "cost": matched.cost,
                            "cls": matched.cls,
                            "_cx": round(tok["cx"], 1),
                            "_cy": round(tok["cy"], 1),
                        })
                parsed_mull = {
                    "phase": "mulligan",
                    "viewport": {"width": vw, "height": vh},
                    "mySeat": my_seat,
                    "mulliganCards": mull_cards,
                    "activePlayer": "me",
                    "me": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 2, "sepRemaining": 2, "handCount": len(mull_cards), "deckCount": 36, "cemeteryCount": 0, "extraPpAvailable": my_seat == "second", "hand": mull_cards, "boardNumbers": [], "boardSlots": []},
                    "opponent": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 2, "sepRemaining": 2, "hand": None, "handCount": 4, "deckCount": 36, "cemeteryCount": 0, "boardNumbers": [], "boardSlots": []},
                }
                if save_debug_path:
                    self._save_debug_image(img_rgb, rois, all_items, parsed_mull, Path(save_debug_path))
                return parsed_mull

        if op_shield_sc < 0.08 and max(my_shield_norm, my_shield_exp) < 0.08:

            # 非战斗且非换牌界面：全屏降采样扫描识别「结算(result) / 大厅选单(lobby) / 加载匹配中(loading)」
            ui_scale = min(0.55, 1080.0 / max(1, vw))
            ui_hits = self._ocr_roi(img_rgb, (0, 0, vw, vh), scale=ui_scale, pad=0)
            all_items.extend(ui_hits)
            joined_ui = " ".join(x["text"] for x in ui_hits)
            joined_up = joined_ui.upper()

            # 等待中 / 匹配中 / 用户手动打开设置或对战菜单时不乱点
            if any(k in joined_ui for k in ("匹配中", "寻找对手", "等待对手", "连接中", "读取中", "LOADING", "声音/画面", "对战菜单")):
                return {
                    "phase": "loading",
                    "viewport": {"width": vw, "height": vh},
                    "activePlayer": "opponent",
                    "uiTexts": [x["text"] for x in ui_hits[:20]],
                    "me": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 0, "sepRemaining": 0, "handCount": 0, "deckCount": 40, "cemeteryCount": 0, "extraPpAvailable": False, "hand": [], "boardNumbers": [], "boardSlots": []},
                    "opponent": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 0, "sepRemaining": 0, "hand": None, "handCount": 0, "deckCount": 40, "cemeteryCount": 0, "boardNumbers": [], "boardSlots": []},
                }

            match_result, is_result_screen, action_btn = self._select_non_battle_action(
                ui_hits=ui_hits,
                vw=vw,
                vh=vh,
                img_rgb=img_rgb,
            )

            phase = "result" if is_result_screen else ("lobby" if action_btn is not None else "loading")
            if phase == "result" and action_btn is None:
                # 胜利/败北横幅动画未出按钮时，点击中下安全处跳过结算过场
                action_btn = {"text": "SKIP_BANNER", "cx": round(vw * 0.5, 1), "cy": round(vh * 0.85, 1)}

            parsed_ui = {
                "phase": phase,
                "matchResult": match_result,
                "actionButton": action_btn,
                "uiButtons": [{"text": x["text"], "cx": round(x["cx"], 1), "cy": round(x["cy"], 1)} for x in ui_hits[:24]],
                "viewport": {"width": vw, "height": vh},
                "activePlayer": "opponent",
                "me": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 0, "sepRemaining": 0, "handCount": 0, "deckCount": 40, "cemeteryCount": 0, "extraPpAvailable": False, "hand": [], "boardNumbers": [], "boardSlots": []},
                "opponent": {"health": 20, "maxHealth": 20, "resource": 0, "maxResource": 0, "epRemaining": 0, "sepRemaining": 0, "hand": None, "handCount": 0, "deckCount": 40, "cemeteryCount": 0, "boardNumbers": [], "boardSlots": []},
            }
            if save_debug_path:
                self._save_debug_image(img_rgb, rois, all_items, parsed_ui, Path(save_debug_path))
            return parsed_ui

        # 1. 右侧回合归属与额外 PP（纯像素，耗时 < 1ms）
        is_my_turn = self._detect_end_turn_my_turn(crop_roi(img_rgb, rois["end_turn"]))
        extra_pp_avail = self._detect_extra_pp_available(crop_roi(img_rgb, rois["extra_pp"]))
        my_hp_roi_key = "my_hp" if my_shield_norm >= my_shield_exp else "my_hp_exp"
        detail_open = self._detect_detail_panel_open(crop_roi(img_rgb, rois["detail_panel"]))

        # 2. 双拼图极速 OCR（全帧从 8~14 次 ONNX 压缩至仅 2 次，单帧提速 3~5x！）：
        #    - 拼图 A（窄 HUD 拼图，宽<=340）：PP + 双方计数 + 双方血盾 (+ 可选详情标题/费用)
        #    - 拼图 B（宽条拼图）：底部手牌带 + 可选我方/敌方战场下半条
        is_expanded = (my_hp_roi_key == "my_hp_exp")
        hud_specs: List[Tuple[str, Tuple[int, int, int, int], float]] = [
            ("my_pp", rois["my_pp"], 1.0),
            ("op_pp", rois["op_pp"], 1.0),
            ("my_hand_cnt", rois["my_hand_cnt"], 1.4),
            ("my_deck_cnt", rois["my_deck_cnt"], 1.4),
            ("my_cem_cnt", rois["my_cem_cnt"], 1.4),
            ("op_counts", rois["op_counts"], 1.15),
            ("my_hp", rois[my_hp_roi_key], 1.0),
            ("op_hp", rois["op_hp"], 1.0),
        ]
        if detail_open:
            hud_specs.append(("detail_name", rois["detail_name"], 1.0))
            hud_specs.append(("detail_cost", rois["detail_cost"], 1.35))

        grouped = self._ocr_batch_rois(img_rgb, hud_specs)

        hand_roi_key = "my_hand_expanded" if is_expanded else "my_hand_collapsed"
        strip_specs: List[Tuple[str, Tuple[int, int, int, int], float]] = [
            ("my_hand_strip", rois[hand_roi_key], 1.0),
        ]

        grouped_strips = self._ocr_batch_rois(img_rgb, strip_specs)
        grouped.update(grouped_strips)
        grouped["bottom_hints"] = []
        for v in grouped.values():
            all_items.extend(v)

        def parse_pp_from_hits(
            hits: List[Dict[str, Any]],
            pp_box: Tuple[int, int, int, int],
            num_box: Tuple[int, int, int, int],
            allow_fallback: bool = True,
        ) -> Tuple[int, int, bool]:
            joined = " ".join(x["text"] for x in hits)
            # 优先匹配后手额外能量点激活态，例如 `能量点 3+1 /6` -> (4, 6, True)
            m_plus = re.search(r"(\d+)\s*\+\s*(\d+)\s*/\s*(\d+)", joined)
            if m_plus:
                return min(11, int(m_plus.group(1)) + int(m_plus.group(2))), min(10, int(m_plus.group(3))), True
            m = re.search(r"(\d+)\s*/\s*(\d+)", joined)
            if m:
                pp_a, pp_b = int(m.group(1)), int(m.group(2))
                # 防止 4 被斜杠粘连误读成 14（SVWB 最大 PP 恒 <= 10）
                if pp_b > 10 and len(str(pp_b)) == 2:
                    pp_b = int(str(pp_b)[-1])
                return min(11, pp_a), min(10, pp_b), False
            # 仅我方 PP 缺斜杠时才触发一次白字二值化补读（敌方不白跑 ONNX）
            if allow_fallback:
                crop = crop_roi(img_rgb, num_box)
                if crop.size > 0:
                    big = cv2.resize(crop, (crop.shape[1] * 2, crop.shape[0] * 2), interpolation=cv2.INTER_CUBIC)
                    r = big[:, :, 0].astype(np.int16)
                    g = big[:, :, 1].astype(np.int16)
                    b = big[:, :, 2].astype(np.int16)
                    white = ((r > 180) & (g > 180) & (b > 170)).astype(np.uint8) * 255
                    padded = cv2.copyMakeBorder(cv2.cvtColor(white, cv2.COLOR_GRAY2RGB), 18, 18, 18, 18, cv2.BORDER_CONSTANT, value=(0, 0, 0))
                    res2, _ = self.ocr(padded)
                    j2 = " ".join(str(t) for _, t, _ in (res2 or []))
                    m2p = re.search(r"(\d+)\s*\+\s*(\d+)\s*/\s*(\d+)", j2)
                    if m2p:
                        return min(11, int(m2p.group(1)) + int(m2p.group(2))), min(10, int(m2p.group(3))), True
                    m2 = re.search(r"(\d+)\s*/\s*(\d+)", j2)
                    if m2:
                        return min(11, int(m2.group(1))), min(10, int(m2.group(2))), False
                    nums2 = _extract_ints(j2)
                    if len(nums2) >= 2:
                        return min(10, nums2[0]), min(10, nums2[1]), False
                    if len(nums2) == 1:
                        v = nums2[0]
                        if v == 1010:
                            return 10, 10, False
                        if v == 0:
                            return 0, 0, False
                        m_slash2 = re.search(r"/\s*(\d+)", j2)
                        if m_slash2:
                            return 0, min(10, int(m_slash2.group(1))), False
                        if 10 <= v <= 99 and v % 10 >= v // 10:
                            return v // 10, v % 10, False
                        if not self._has_green_pp_orbs(img_rgb, pp_box):
                            return 0, min(10, v), False
                        return min(10, v), min(10, v), False
            nums = _extract_ints(joined)
            if len(nums) >= 2:
                return min(10, nums[0]), min(10, nums[1]), False
            if len(nums) == 1:
                v = nums[0]
                if v == 1010:
                    return 10, 10, False
                m_slash = re.search(r"/\s*(\d+)", joined)
                if m_slash:
                    return 0, min(10, int(m_slash.group(1))), False
                if allow_fallback and not self._has_green_pp_orbs(img_rgb, pp_box):
                    return 0, min(10, v), False
                return min(10, v), min(10, v), False
            return 0, 0, False

        my_pp, my_max_pp, my_extra_pp_active = parse_pp_from_hits(grouped["my_pp"], rois["my_pp"], rois["my_pp_num"], allow_fallback=True)
        op_pp, op_max_pp, _ = parse_pp_from_hits(grouped["op_pp"], rois["op_pp"], rois["op_pp_num"], allow_fallback=False)
        if my_extra_pp_active:
            extra_pp_avail = False

        # 3. 解析左下我方三格独立数字（手牌/牌库/墓地严格避开左侧图标，拼图漏读再用单格 OCR 补全） & 右上敌方计数
        def parse_my_single_counts() -> Tuple[int, int, int]:
            specs_me = (("my_hand_cnt", 12), ("my_deck_cnt", 45), ("my_cem_cnt", 99))
            vals_me: List[int] = []
            for sk, cap_v in specs_me:
                hits_s = grouped.get(sk) or []
                clean_s = [
                    h for h in hits_s
                    if len(re.findall(r"[\u4e00-\u9fff]", str(h.get("text") or ""))) < 2
                ]
                has_popup_text = (len(hits_s) > len(clean_s))
                found: Optional[int] = None
                for h in clean_s:
                    ns = [n for n in _extract_ints(h["text"]) if 0 <= n <= cap_v]
                    if ns:
                        found = ns[0]
                        break
                if found is None and not has_popup_text:
                    sub_crop = crop_roi(img_rgb, rois[sk])
                    v_single = self._ocr_single_number(sub_crop, max_val=cap_v)
                    if v_single is not None:
                        found = v_single
                vals_me.append(found if found is not None else 0)
            return vals_me[0], vals_me[1], vals_me[2]

        def parse_counts_row(row_hits: List[Dict[str, Any]], sub_keys: Tuple[str, str, str]) -> Tuple[int, int, int]:
            vals: List[int] = []
            caps = (12, 45, 99)
            raw_nums = _extract_ints(" ".join(x["text"] for x in row_hits))
            expanded_nums: List[int] = []
            for n in raw_nums:
                if len(expanded_nums) == 0 and 100 <= n <= 1245:
                    if n >= 1000 and (n // 100) <= 12 and (n % 100) <= 45:
                        expanded_nums.extend([n // 100, n % 100])
                        continue
                    if 100 <= n <= 945 and (n // 100) <= 9 and (n % 100) <= 45:
                        expanded_nums.extend([n // 100, n % 100])
                        continue
                if n <= 99:
                    expanded_nums.append(n)
            all_nums = expanded_nums
            if len(all_nums) == 3 and all(all_nums[i] <= caps[i] for i in range(3)):
                return all_nums[0], all_nums[1], all_nums[2]
            for idx, (sk, cap_v) in enumerate(zip(sub_keys, caps)):
                sx0, sy0, sx1, sy1 = rois[sk]
                found: Optional[int] = None
                for h in row_hits:
                    if (sx0 - 20) <= h["cx"] <= (sx1 + 20) and (sy0 - 16) <= h["cy"] <= (sy1 + 16):
                        ns = [n for n in _extract_ints(h["text"]) if 0 <= n <= cap_v]
                        if len(ns) == 1:
                            found = ns[0]
                            break
                        if sk == "op_cem_cnt" and ns:
                            found = ns[-1]
                            break
                if found is None and len(all_nums) == 3 and all_nums[idx] <= cap_v:
                    found = all_nums[idx]
                vals.append(found if found is not None else 0)
            return vals[0], vals[1], vals[2]

        my_hand_cnt, my_deck_cnt, my_cem_cnt = parse_my_single_counts()
        op_hand_cnt, op_deck_cnt, op_cem_cnt = parse_counts_row(
            grouped["op_counts"], ("op_hand_cnt", "op_deck_cnt", "op_cem_cnt")
        )

        # 4. 双方主战者血量与进化球（拼图未读出时才兜底一次，严禁漏读硬返回 20）
        def pick_hp(hits: List[Dict[str, Any]], roi_key: str) -> int:
            for h in hits:
                ns = [n for n in _extract_ints(h["text"]) if 0 <= n <= 30]
                if ns:
                    return ns[0]
            bx0, by0, bx1, by1 = rois[roi_key]
            if roi_key == "my_hp_exp":
                bx0 = min(bx1 - 16, bx0 + int(0.004 * vw))
                by1 = min(vh, by1 + int(0.025 * vh))
            hp_crop = crop_roi(img_rgb, (bx0, by0, bx1, by1))
            v = self._ocr_single_number(hp_crop, max_val=30)
            if v is not None:
                return v
            # 按红心红色像素质心裁出内环复读，避开左方进化球与顶部背景杂斑
            if hp_crop.size > 0:
                hr = hp_crop[:, :, 0].astype(np.int16)
                hg = hp_crop[:, :, 1].astype(np.int16)
                hb = hp_crop[:, :, 2].astype(np.int16)
                red_m = (hr > 120) & ((hr - hb) > 35) & ((hr - hg) > 30)
                ry, rx = np.where(red_m)
                if len(rx) >= 20:
                    cx_r = int(rx.mean())
                    cy_r = int(ry.mean())
                    rad = max(24, int(round(0.038 * vh)))
                    tx0 = max(0, cx_r - rad)
                    tx1 = min(hp_crop.shape[1], cx_r + rad)
                    ty0 = max(0, cy_r - rad)
                    ty1 = min(hp_crop.shape[0], cy_r + rad)
                    v_heart = self._ocr_single_number(hp_crop[ty0:ty1, tx0:tx1], max_val=30)
                    if v_heart is not None:
                        return v_heart
            return 0

        my_hp = pick_hp(grouped["my_hp"], my_hp_roi_key)
        op_hp = pick_hp(grouped["op_hp"], "op_hp")

        my_ep = self._count_orb_pips(crop_roi(img_rgb, rois["my_ep"]), "ep")
        my_sep = self._count_orb_pips(crop_roi(img_rgb, rois["my_sep"]), "sep")
        op_ep = self._count_orb_pips(crop_roi(img_rgb, rois["op_ep"]), "ep")
        op_sep = self._count_orb_pips(crop_roi(img_rgb, rois["op_sep"]), "sep")

        # 5. 左上角手柄焦点详情框
        focused_card: Optional[Dict[str, Any]] = None
        if detail_open and grouped.get("detail_name"):
            raw_dname = "".join(x["text"] for x in grouped["detail_name"])
            dcost_nums = _extract_ints(" ".join(x["text"] for x in grouped.get("detail_cost", [])))
            dcost = dcost_nums[0] if dcost_nums else self._ocr_single_number(crop_roi(img_rgb, rois["detail_cost"]), max_val=20)
            matched, conf = self.matcher.match(raw_dname, cost_hint=dcost, prefer_deck_ids=prefer_deck_ids)
            if matched and conf >= 0.60:
                focused_card = {
                    "cardId": matched.card_id,
                    "name": matched.name,
                    "ocrText": raw_dname,
                    "confidence": round(conf, 3),
                    "cost": dcost if dcost is not None else matched.cost,
                    "originalCost": matched.cost,
                    "type": matched.card_type,
                    "cls": matched.cls,
                    "attack": matched.attack,
                    "health": matched.health,
                }

        # 6. 底部手牌带（同时兼容收起态右下角 y≈0.88 与展开态居中 y≈0.81）
        hand_cards = self._parse_hand_strip_cards(
            img_rgb, grouped["my_hand_strip"], prefer_deck_ids, focused_card
        )

        # 7. 左下角快捷键提示栏
        bottom_hints_text = " ".join(x["text"] for x in grouped["bottom_hints"])

        # 8. 可选战场随从/护符结构化扫描（颜色连通域定位蓝/红盾 + 中间徽章分类 + 屏蔽随从后干净护符 OCR）
        my_board_nums: List[Dict[str, Any]] = []
        op_board_nums: List[Dict[str, Any]] = []
        my_board_slots: List[Dict[str, Any]] = []
        op_board_slots: List[Dict[str, Any]] = []
        if scan_board:
            def _enrich_slot_with_art(slot: Dict[str, Any], side: str, kind: str) -> None:
                slot["matchedBy"] = "none"
                slot["artScore"] = 0.0
                if skip_art_match:
                    return
                self.enrich_slot_with_art(img_rgb, slot, side, kind, prefer_deck_ids=prefer_deck_ids)

            def inspect_follower_flags(
                by0: int, by1: int, side: str, ax: float, hx: float, ay: float, scx: float
            ) -> Tuple[bool, bool, str, float, int, float, List[str], bool, str]:
                sx0 = max(0, int(scx - 0.098 * vh))
                sx1 = min(vw, int(scx + 0.098 * vh))
                crop_u = img_rgb[by0:by1, sx0:sx1]
                can_atk = False
                can_atk_leader = False
                attack_state = "cannot_attack"
                green_ratio = 0.0
                green_sides_hit = 0
                yellow_ratio = 0.0
                has_ward = False
                if crop_u.size > 0:
                    uh, uw = crop_u.shape[:2]
                    if side == "me":
                        # 仅采样随从拱门上部及左右外环 (y <= 0.74*uh)，彻底避开底部攻血盾与绿色效果小旗子
                        y_lim = max(8, int(uh * 0.74))
                        upper_crop = crop_u[:y_lim, :]
                        if upper_crop.size > 0:
                            u_h, u_w = upper_crop.shape[:2]
                            hsv_u = cv2.cvtColor(upper_crop, cv2.COLOR_RGB2HSV)
                            h_ch = hsv_u[:, :, 0]
                            s_ch = hsv_u[:, :, 1]
                            v_ch = hsv_u[:, :, 2]
                            ur = upper_crop[:, :, 0].astype(np.int16)
                            ug = upper_crop[:, :, 1].astype(np.int16)
                            ub = upper_crop[:, :, 2].astype(np.int16)

                            top_h = max(4, int(uh * 0.16))
                            side_w = max(4, int(uw * 0.18))
                            side_y = max(top_h + 1, int(uh * 0.72))

                            top_m = np.zeros((u_h, u_w), dtype=bool)
                            top_m[:min(u_h, top_h), :] = True
                            left_m = np.zeros((u_h, u_w), dtype=bool)
                            left_m[:min(u_h, side_y), :min(u_w, side_w)] = True
                            right_m = np.zeros((u_h, u_w), dtype=bool)
                            right_m[:min(u_h, side_y), max(0, u_w - side_w):] = True
                            ring_m = top_m | left_m | right_m

                            g_px = (h_ch >= 42) & (h_ch <= 92) & (s_ch >= 95) & (v_ch >= 150) & ((ug - ur) >= 32) & ((ug - ub) >= 12)
                            y_px = (h_ch >= 16) & (h_ch <= 38) & (s_ch >= 110) & (v_ch >= 180) & ((ur - ub) >= 70) & ((ug - ub) >= 45)

                            ring_cnt = max(1, int(ring_m.sum()))
                            green_ratio = float((g_px & ring_m).sum()) / ring_cnt
                            yellow_ratio = float((y_px & ring_m).sum()) / ring_cnt

                            green_sides_hit = sum(
                                1 for sm in (top_m, left_m, right_m)
                                if (int(sm.sum()) > 0 and (float((g_px & sm).sum()) / int(sm.sum())) >= 0.012)
                            )
                            yellow_sides_hit = sum(
                                1 for sm in (top_m, left_m, right_m)
                                if (int(sm.sum()) > 0 and (float((y_px & sm).sum()) / int(sm.sum())) >= 0.015)
                            )

                            green_glow = (green_sides_hit >= 2 and green_ratio >= 0.016) or (green_ratio >= 0.048)
                            yellow_glow = (not green_glow) and ((yellow_sides_hit >= 2 and yellow_ratio >= 0.022) or (yellow_ratio >= 0.055))
                            can_atk_leader = green_glow
                            can_atk = green_glow or yellow_glow
                            if green_glow:
                                attack_state = "can_attack_leader"
                            elif yellow_glow:
                                attack_state = "can_attack_follower_only"
                    else:
                        upper_u = crop_u[: int(uh * 0.72), :]
                        if upper_u.size > 0:
                            ur = upper_u[:, :, 0].astype(np.float32)
                            ug = upper_u[:, :, 1].astype(np.float32)
                            ub = upper_u[:, :, 2].astype(np.float32)
                            ward_mask = (ug > 180) & (ur > 130) & (ub < 155) & ((ug - ub) > 45)
                            has_ward = float(ward_mask.mean()) > 0.055
                has_badge, badge_kind = self._detect_follower_middle_badge(img_rgb, ax, hx, ay, vh)
                kws: List[str] = []
                if has_ward:
                    kws.append("守护")
                if badge_kind == "bane":
                    kws.append("必杀")
                elif badge_kind == "last_words":
                    kws.append("谢幕曲")
                return (
                    can_atk,
                    can_atk_leader,
                    attack_state,
                    round(green_ratio, 4),
                    int(green_sides_hit),
                    round(yellow_ratio, 4),
                    kws,
                    has_badge,
                    badge_kind,
                )

            def extract_shield_cands(mask_u8: np.ndarray, bx0: int, sy0: int) -> List[Tuple[float, float, int]]:
                closed = cv2.morphologyEx(mask_u8, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
                num_l, _, stats, cents = cv2.connectedComponentsWithStats(closed)
                min_area = max(60, int(0.00014 * vh * vh))
                min_w = max(8, int(0.014 * vh))
                min_h = max(10, int(0.016 * vh))
                max_sz = max(48, int(0.095 * vh))
                cands: List[Tuple[float, float, int]] = []
                for i in range(1, num_l):
                    _x, _y, w, hh, area = stats[i]
                    if area < min_area or w < min_w or hh < min_h or w > max_sz or hh > max_sz:
                        continue
                    cands.append((float(bx0 + cents[i][0]), float(sy0 + cents[i][1]), int(area)))
                cands.sort(key=lambda z: z[0])
                merged: List[Tuple[float, float, int]] = []
                for c in cands:
                    if merged and abs(c[0] - merged[-1][0]) < (0.045 * vh):
                        if c[2] > merged[-1][2]:
                            merged[-1] = c
                    else:
                        merged.append(c)
                # 按面积降序验证，大而完整的真实盾牌优先占用槽位
                merged.sort(key=lambda z: z[2], reverse=True)
                return merged

            def parse_board_side(roi_key: str, side: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
                bx0, by0, bx1, by1 = rois[roi_key]
                sy0 = by0 + int((by1 - by0) * 0.62)
                strip = img_rgb[sy0:by1, bx0:bx1]
                if strip.size == 0:
                    return [], []

                hsv = cv2.cvtColor(strip, cv2.COLOR_RGB2HSV)
                s_ch = hsv[:, :, 1]
                v_ch = hsv[:, :, 2]
                r_ch = strip[:, :, 0].astype(np.int16)
                g_ch = strip[:, :, 1].astype(np.int16)
                b_ch = strip[:, :, 2].astype(np.int16)

                blue_mask = ((b_ch > 105) & ((b_ch - r_ch) > 36) & (s_ch > 65) & (v_ch > 70)).astype(np.uint8) * 255
                red_mask = ((r_ch > 120) & ((r_ch - b_ch) > 36) & ((r_ch - g_ch) > 35) & (s_ch > 75) & (v_ch > 70)).astype(np.uint8) * 255

                nums_list: List[Dict[str, Any]] = []
                slots: List[Dict[str, Any]] = []
                slot_cy = round(by0 + (by1 - by0) * 0.50, 1)
                rb = max(16, int(0.032 * vh))
                mask_strip = strip.copy()

                def _register_follower(ax: float, hx: float, ay: float, atk_v: Optional[int], hp_v: int) -> None:
                    scx = round((ax + hx) * 0.5, 1)
                    if any(abs(scx - float(ex.get("_cx") or -9999)) < (0.115 * vh) for ex in slots):
                        return
                    (
                        can_atk,
                        can_atk_leader,
                        attack_state,
                        green_ratio,
                        green_sides_hit,
                        yellow_ratio,
                        kws,
                        has_badge,
                        badge_kind,
                    ) = inspect_follower_flags(by0, by1, side, ax, hx, ay, scx)
                    has_ward = ("守护" in kws)
                    needs_inspect = bool(has_badge or has_ward)
                    slot_obj: Dict[str, Any] = {
                        "kind": "follower",
                        "attack": atk_v if atk_v is not None else -1,
                        "attackMissing": atk_v is None,
                        "health": hp_v,
                        "canAttack": can_atk,
                        "canAttackLeader": can_atk_leader,
                        "attackState": attack_state,
                        "greenGlowRatio": green_ratio,
                        "greenSidesHit": green_sides_hit,
                        "yellowGlowRatio": yellow_ratio,
                        "keywords": kws,
                        "hasCenterBadge": has_badge,
                        "badgeKind": badge_kind,
                        "hasEffectFlag": (badge_kind == "effect_flag"),
                        "needsInspect": needs_inspect,
                        "_cx": scx,
                        "_cy": slot_cy,
                    }
                    _enrich_slot_with_art(slot_obj, side, "follower")
                    slots.append(slot_obj)
                    nums_list.append({"val": atk_v if atk_v is not None else -1, "cx": round(ax, 1), "cy": round(ay, 1), "badge": "atk"})
                    nums_list.append({"val": hp_v, "cx": round(hx, 1), "cy": round(ay, 1), "badge": "hp"})
                    mx0 = max(0, int(ax - rb) - bx0)
                    mx1 = min(bx1 - bx0, int(hx + rb) - bx0)
                    mask_strip[:, mx0:mx1] = (16, 16, 16)

                def _read_alive_hp(hp_crop: np.ndarray) -> Optional[int]:
                    if hp_crop.size == 0:
                        return None
                    hp_val = self._ocr_single_number(hp_crop, max_val=30)
                    if hp_val == 0:
                        ph_h, ph_w = hp_crop.shape[:2]
                        tight = hp_crop[int(ph_h * 0.15):int(ph_h * 0.85), int(ph_w * 0.15):int(ph_w * 0.85)]
                        if tight.size > 0:
                            retry = self._ocr_single_number(tight, max_val=30)
                            if retry is not None and retry > 0:
                                hp_val = retry
                    if hp_val is None or hp_val == 0:
                        hr_c = hp_crop[:, :, 0].astype(np.int16)
                        hb_c = hp_crop[:, :, 2].astype(np.int16)
                        if float(((hr_c > 130) & ((hr_c - hb_c) > 40)).mean()) < 0.12:
                            return None
                        if hp_val == 0:
                            hp_val = 1
                    return hp_val

                # Step A: 蓝色攻击盾定位 + 右侧配对红血盾验证
                for ax, ay, _area in extract_shield_cands(blue_mask, bx0, sy0):
                    if side == "me" and ay > 0.648 * vh:
                        continue
                    hx = ax + 0.132 * vh
                    scx_cand = (ax + hx) * 0.5
                    if any(abs(scx_cand - float(ex.get("_cx") or -9999)) < (0.115 * vh) for ex in slots):
                        continue
                    hx0, hx1 = max(0, int(hx - rb)), min(vw, int(hx + rb))
                    hy0, hy1 = max(0, int(ay - rb)), min(vh, int(ay + rb))
                    hp_patch = img_rgb[hy0:hy1, hx0:hx1]
                    if hp_patch.size == 0:
                        continue
                    hr = hp_patch[:, :, 0].astype(np.int16)
                    hg = hp_patch[:, :, 1].astype(np.int16)
                    hb = hp_patch[:, :, 2].astype(np.int16)
                    red_sc = float(((hr > 115) & ((hr - hb) > 35) & ((hr - hg) > 32)).mean())
                    if red_sc < 0.14:
                        continue
                    hp_v = _read_alive_hp(hp_patch)
                    if hp_v is None:
                        continue
                    ax0, ax1 = max(0, int(ax - rb)), min(vw, int(ax + rb))
                    atk_v = self._ocr_single_number(img_rgb[hy0:hy1, ax0:ax1], max_val=30)
                    _register_follower(ax, hx, ay, atk_v, hp_v)

                # Step B: 孤立红血盾兜底（防止蓝盾被特效/0攻遮挡漏检）
                for rx, ry, _area in extract_shield_cands(red_mask, bx0, sy0):
                    if side == "me" and ry > 0.648 * vh:
                        continue
                    est_ax = rx - 0.132 * vh
                    scx_cand = (est_ax + rx) * 0.5
                    if any(abs(scx_cand - float(ex.get("_cx") or -9999)) < (0.110 * vh) for ex in slots):
                        continue
                    ax0, ax1 = max(0, int(est_ax - rb)), min(vw, int(est_ax + rb))
                    ay0, ay1 = max(0, int(ry - rb)), min(vh, int(ry + rb))
                    atk_patch = img_rgb[ay0:ay1, ax0:ax1]
                    if atk_patch.size == 0:
                        continue
                    ar = atk_patch[:, :, 0].astype(np.int16)
                    ab = atk_patch[:, :, 2].astype(np.int16)
                    if float(((ab > 105) & ((ab - ar) > 32)).mean()) <= 0.10:
                        continue
                    hx0, hx1 = max(0, int(rx - rb)), min(vw, int(rx + rb))
                    hp_v = _read_alive_hp(img_rgb[ay0:ay1, hx0:hx1])
                    if hp_v is None:
                        continue
                    atk_v = self._ocr_single_number(atk_patch, max_val=30)
                    _register_follower(est_ax, rx, ry, atk_v, hp_v)

                def _detect_amulet_can_activate(scx: float) -> bool:
                    if side != "me":
                        return False
                    sx0 = max(0, int(scx - 0.088 * vh))
                    sx1 = min(vw, int(scx + 0.088 * vh))
                    crop_a = img_rgb[by0:by1, sx0:sx1]
                    if crop_a.size == 0:
                        return False
                    uh, uw = crop_a.shape[:2]
                    top_m = np.zeros((uh, uw), dtype=bool)
                    top_m[:max(1, int(uh * 0.16)), :] = True
                    left_m = np.zeros((uh, uw), dtype=bool)
                    left_m[:max(1, int(uh * 0.80)), :max(1, int(uw * 0.20))] = True
                    right_m = np.zeros((uh, uw), dtype=bool)
                    right_m[:max(1, int(uh * 0.80)), max(0, uw - max(1, int(uw * 0.20))):] = True
                    ring_m = top_m | left_m | right_m

                    hsv = cv2.cvtColor(crop_a, cv2.COLOR_RGB2HSV)
                    h_ch = hsv[:, :, 0]
                    s_ch = hsv[:, :, 1]
                    v_ch = hsv[:, :, 2]
                    r_a = crop_a[:, :, 0].astype(np.int16)
                    g_a = crop_a[:, :, 1].astype(np.int16)
                    b_a = crop_a[:, :, 2].astype(np.int16)
                    yel = (
                        (h_ch >= 22) & (h_ch <= 42)
                        & (s_ch >= 85) & (v_ch >= 175)
                        & (r_a >= 195) & (g_a >= 180)
                        & ((r_a - b_a) >= 60) & ((g_a - b_a) >= 50)
                    )
                    ratio = float((yel & ring_m).sum()) / max(1, int(ring_m.sum()))
                    sides = sum(
                        1 for m in (top_m, left_m, right_m)
                        if (int(m.sum()) > 0 and float((yel & m).sum()) / int(m.sum()) >= 0.015)
                    )
                    return (sides >= 2 and ratio >= 0.028) or (ratio >= 0.08)

                # Step D: 屏蔽所有已检出随从后，用专用 board_ocr 识别剩余护符（土之印 stack / 吟唱 / 证据）
                # 兼容金色八芒星启动图标与右侧数字粘连（如 'J1', '*1', 'I2', '1.'）
                board_ocr_fn = getattr(self, "board_ocr", self.ocr)
                res_a, _ = board_ocr_fn(mask_strip)
                for pts, txt, _sc in (res_a or []):
                    t_raw = str(txt).strip()
                    t_clean = t_raw.rstrip(".。·•")
                    val_a: Optional[int] = None
                    is_pure_digit = bool(re.fullmatch(r"\d{1,2}", t_clean))
                    if is_pure_digit:
                        val_a = int(t_clean)
                    elif len(t_clean) <= 4 and not re.search(r"[\u4e00-\u9fff]", t_clean):
                        m_num = re.search(r"(\d{1,2})$", t_clean) or re.search(r"(\d{1,2})", t_clean)
                        if m_num:
                            val_a = int(m_num.group(1))
                    if val_a is None or not (0 <= val_a <= 30):
                        continue

                    orig_pts = [[p[0] + bx0, p[1] + sy0] for p in pts]
                    xs_p = [p[0] for p in orig_pts]
                    ys_p = [p[1] for p in orig_pts]
                    cx_a, cy_a = _box_center(orig_pts)

                    box_w = max(xs_p) - min(xs_p)
                    box_h = max(1.0, max(ys_p) - min(ys_p))
                    suspect_star_prefix = is_pure_digit and (10 <= val_a <= 19) and (box_w / box_h >= 1.08)
                    if (not is_pure_digit) or suspect_star_prefix:
                        # 星标粘连拉宽文本框（包括星标误当成 '1' 变成 '12'）时，取右半部区域复核数字并右移中心点
                        px0 = max(bx0, int(min(xs_p) + box_w * (0.44 if suspect_star_prefix else 0.42) - (2 if suspect_star_prefix else 4)))
                        px1 = min(bx1, int(max(xs_p) + 6))
                        py0 = max(sy0, int(min(ys_p) - 4))
                        py1 = min(by1, int(max(ys_p) + 4))
                        if px1 > px0 and py1 > py0:
                            recheck = self._ocr_single_number(img_rgb[py0:py1, px0:px1], max_val=30)
                            if suspect_star_prefix:
                                if recheck is not None and 1 <= recheck <= 9:
                                    val_a = recheck
                                    cx_a = (px0 + px1) * 0.5
                            else:
                                cx_a = (px0 + px1) * 0.5
                                if recheck is not None:
                                    val_a = recheck

                    # 护符数字在卡面右下角，略高于底部但靠近盾牌行
                    scx = round(cx_a - 0.045 * vh, 1)
                    if any(abs(scx - float(ex.get("_cx") or -9999)) < (0.095 * vh) for ex in slots):
                        continue
                    # 防止随从左攻盾或右血盾数字在 Step D 被误当成「护符」：
                    # 1) 检查右侧 +0.132*vh 是否有真实红血盾（防左攻数字误判）
                    # 2) 检查左侧 -0.132*vh 是否有真实蓝攻盾（防右血数字误判）
                    # 3) 检查数字自身是否坐落于红血盾内部
                    rx_est = cx_a + 0.132 * vh
                    rx0_e, rx1_e = max(0, int(rx_est - rb)), min(vw, int(rx_est + rb))
                    ry0_e, ry1_e = max(sy0, int(cy_a - rb)), min(by1, int(cy_a + rb))
                    if rx1_e > rx0_e and ry1_e > ry0_e:
                        rp_e = img_rgb[ry0_e:ry1_e, rx0_e:rx1_e]
                        hr_e = rp_e[:, :, 0].astype(np.int16)
                        hb_e = rp_e[:, :, 2].astype(np.int16)
                        if float(((hr_e > 120) & ((hr_e - hb_e) > 36)).mean()) >= 0.14:
                            continue
                    lx_est = cx_a - 0.132 * vh
                    lx0_e, lx1_e = max(0, int(lx_est - rb)), min(vw, int(lx_est + rb))
                    if lx1_e > lx0_e and ry1_e > ry0_e:
                        lp_e = img_rgb[ry0_e:ry1_e, lx0_e:lx1_e]
                        lb_e = lp_e[:, :, 2].astype(np.int16)
                        lr_e = lp_e[:, :, 0].astype(np.int16)
                        if float(((lb_e > 105) & ((lb_e - lr_e) > 36)).mean()) >= 0.12:
                            continue
                    cx0_e, cx1_e = max(0, int(cx_a - rb)), min(vw, int(cx_a + rb))
                    if cx1_e > cx0_e and ry1_e > ry0_e:
                        cp_e = img_rgb[ry0_e:ry1_e, cx0_e:cx1_e]
                        cr_e = cp_e[:, :, 0].astype(np.int16)
                        cg_e = cp_e[:, :, 1].astype(np.int16)
                        cb_e = cp_e[:, :, 2].astype(np.int16)
                        if float(((cr_e > 120) & ((cr_e - cb_e) > 36) & ((cr_e - cg_e) > 35)).mean()) >= 0.16:
                            continue
                    can_act = _detect_amulet_can_activate(scx)
                    amulet_slot: Dict[str, Any] = {
                        "kind": "amulet",
                        "stack": val_a,
                        "canActivate": can_act,
                        "_cx": scx,
                        "_cy": slot_cy,
                    }
                    _enrich_slot_with_art(amulet_slot, side, "amulet")
                    art_cid_chk = int(amulet_slot.get("cardId") or 0)
                    if art_cid_chk > 0:
                        art_entry = self.matcher.by_id.get(str(art_cid_chk))
                        if art_entry is not None and str(art_entry.card_type).lower() in ("minion", "follower"):
                            continue
                    slots.append(amulet_slot)
                    nums_list.append({"val": val_a, "cx": round(cx_a, 1), "cy": round(cy_a, 1), "badge": "other"})

                def _read_amulet_stack(cand_cx: float) -> int:
                    nx0 = max(0, int(cand_cx + 0.015 * vh))
                    nx1 = min(vw, int(cand_cx + 0.075 * vh))
                    ny0 = max(by0, int(slot_cy + 0.040 * vh))
                    ny1 = min(by1, int(slot_cy + 0.125 * vh))
                    stack_v = self._ocr_single_number(img_rgb[ny0:ny1, nx0:nx1], max_val=30) if (nx1 > nx0 and ny1 > ny0) else None
                    return int(stack_v) if stack_v is not None else 1

                def _append_detected_amulet(cand_cx: float, art_res: Any = None, stack_override: Optional[int] = None) -> None:
                    if art_res is not None:
                        art_entry_c = self.matcher.by_id.get(str(art_res.card_id))
                        if art_entry_c is not None and str(art_entry_c.card_type).lower() in ("minion", "follower"):
                            return
                    final_stack = int(stack_override) if stack_override is not None else _read_amulet_stack(cand_cx)
                    amulet_slot2: Dict[str, Any] = {
                        "kind": "amulet",
                        "stack": final_stack,
                        "canActivate": _detect_amulet_can_activate(cand_cx) if side == "me" else False,
                        "_cx": round(cand_cx, 1),
                        "_cy": slot_cy,
                        "matchedBy": "none",
                        "artScore": 0.0,
                    }
                    if art_res is not None:
                        self._apply_art_match_to_slot(amulet_slot2, art_res)
                    slots.append(amulet_slot2)
                    nums_list.append({"val": final_stack, "cx": round(cand_cx + 0.045 * vh, 1), "cy": round(slot_cy + 0.08 * vh, 1), "badge": "other"})

                # Step D3 (优先): 实机入场护符图主动滑窗直扫（优先按卡面正中心精定位，避免灵气光晕把中心拉偏）
                if self.art_matcher is not None and hasattr(self.art_matcher, "scan_board_learned_amulets"):
                    allowed_cls_d3 = self._infer_allowed_classes(prefer_deck_ids) if side == "me" else None
                    learned_hits = self.art_matcher.scan_board_learned_amulets(
                        img_rgb,
                        bx0,
                        by0,
                        bx1,
                        by1,
                        vh,
                        existing_cxs=[float(ex.get("_cx") or -9999) for ex in slots],
                        allowed_classes=allowed_cls_d3,
                        min_score=0.62,
                    )
                    for lh in learned_hits:
                        cand_cx = float(lh["cx"])
                        if any(abs(cand_cx - float(ex.get("_cx") or -9999)) < (0.095 * vh) for ex in slots):
                            continue
                        if ArtMatchResult is not None:
                            art_res_d3 = ArtMatchResult(
                                card_id=str(lh["cardId"]),
                                base_name=str(lh["name"]),
                                style_name=str(lh.get("styleName") or lh["name"]),
                                is_evo=False,
                                score=float(lh["score"]),
                                margin=0.20,
                                source="learned_amulet_scan",
                                matched_hash=str(lh.get("matchedHash") or ""),
                            )
                        else:
                            art_res_d3 = None
                        _append_detected_amulet(cand_cx, art_res=art_res_d3)

                # Step D4: 黑底金色八芒星【启动】徽章正中心定位（精对齐卡槽中心与右下角堆叠数字，新衍生护符自动触发点查学习）
                if self._activate_star_bgr is not None and _sobel_edge_u8 is not None:
                    sy_star = by0 + int((by1 - by0) * 0.58)
                    if bx1 > bx0 and by1 > sy_star:
                        star_band_bgr = cv2.cvtColor(img_rgb[sy_star:by1, bx0:bx1], cv2.COLOR_RGB2BGR)
                        tw_s = max(18, int(round(0.049 * vh)))
                        if star_band_bgr.shape[0] >= tw_s and star_band_bgr.shape[1] >= tw_s:
                            interp_s = cv2.INTER_AREA if tw_s < self._activate_star_bgr.shape[1] else cv2.INTER_LINEAR
                            star_tpl_s = cv2.resize(self._activate_star_bgr, (tw_s, tw_s), interpolation=interp_s)
                            star_edg_s = _sobel_edge_u8(star_tpl_s)
                            band_edg_s = _sobel_edge_u8(star_band_bgr)
                            rb_s = cv2.matchTemplate(star_band_bgr, star_tpl_s, cv2.TM_CCOEFF_NORMED)
                            re_s = cv2.matchTemplate(band_edg_s, star_edg_s, cv2.TM_CCOEFF_NORMED)
                            work_s = (0.65 * rb_s + 0.35 * re_s).copy()
                            nms_xs = max(18, int(round(0.095 * vh)))
                            for _ in range(5):
                                _, mx_s, _, loc_s = cv2.minMaxLoc(work_s)
                                if mx_s < 0.54:
                                    break
                                cand_cx = round(bx0 + loc_s[0] + tw_s * 0.5, 1)
                                work_s[:, max(0, loc_s[0] - nms_xs) : min(work_s.shape[1], loc_s[0] + nms_xs + 1)] = -1.0
                                if any(abs(cand_cx - float(ex.get("_cx") or -9999)) < (0.095 * vh) for ex in slots):
                                    continue
                                art_res_d4 = None
                                if self.art_matcher is not None and extract_board_art_crop is not None:
                                    crop_d4 = extract_board_art_crop(img_rgb, cand_cx, slot_cy, vh, kind="amulet")
                                    if crop_d4 is not None:
                                        allowed_cls_d4 = self._infer_allowed_classes(prefer_deck_ids) if side == "me" else None
                                        try:
                                            art_res_d4 = self.art_matcher.match_art(
                                                crop_d4,
                                                kind="amulet",
                                                prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
                                                allowed_classes=allowed_cls_d4,
                                            )
                                        except TypeError:
                                            art_res_d4 = self.art_matcher.match_art(
                                                crop_d4,
                                                kind="amulet",
                                                prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
                                            )
                                _append_detected_amulet(cand_cx, art_res=art_res_d4)

                # Step D2 (兜底): 金色【启动】亮框连通域兜底（仅补抓前几步均未命中的亮框护符）
                if self.art_matcher is not None and extract_board_art_crop is not None:
                    board_band = img_rgb[by0:by1, bx0:bx1]
                    if board_band.size > 0:
                        br = board_band[:, :, 0].astype(np.int16)
                        bg = board_band[:, :, 1].astype(np.int16)
                        bb = board_band[:, :, 2].astype(np.int16)
                        gold_col = ((br > 210) & (bg > 160) & (bb < 95) & ((br - bb) > 100)).mean(axis=0).copy()
                        for ex in slots:
                            ex_x = float(ex.get("_cx") or -9999)
                            mx0 = max(0, int(ex_x - 0.090 * vh) - bx0)
                            mx1 = min(len(gold_col), int(ex_x + 0.090 * vh) - bx0)
                            if mx1 > mx0:
                                gold_col[mx0:mx1] = 0.0
                        active_cols = np.where(gold_col >= 0.055)[0]
                        if len(active_cols) > 0:
                            segs: List[Tuple[int, int]] = []
                            s_st = int(active_cols[0])
                            s_ed = int(active_cols[0])
                            gap_tol = max(6, int(0.030 * vh))
                            for c_idx in active_cols[1:]:
                                ci = int(c_idx)
                                if ci - s_ed <= gap_tol:
                                    s_ed = ci
                                else:
                                    segs.append((s_st, s_ed))
                                    s_st, s_ed = ci, ci
                            segs.append((s_st, s_ed))
                            for seg0, seg1 in segs:
                                seg_w = seg1 - seg0
                                if seg_w < int(0.055 * vh) or seg_w > int(0.24 * vh):
                                    continue
                                cand_cx = round(bx0 + (seg0 + seg1) * 0.5, 1)
                                if any(abs(cand_cx - float(ex.get("_cx") or -9999)) < (0.095 * vh) for ex in slots):
                                    continue
                                crop_cand = extract_board_art_crop(img_rgb, cand_cx, slot_cy, vh, kind="amulet")
                                if crop_cand is None:
                                    continue
                                allowed_cls_d2 = self._infer_allowed_classes(prefer_deck_ids) if side == "me" else None
                                try:
                                    art_res = self.art_matcher.match_art(
                                        crop_cand,
                                        kind="amulet",
                                        prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
                                        allowed_classes=allowed_cls_d2,
                                    )
                                except TypeError:
                                    art_res = self.art_matcher.match_art(
                                        crop_cand,
                                        kind="amulet",
                                        prefer_deck_ids=(prefer_deck_ids if side == "me" else None),
                                    )
                                if art_res is not None:
                                    _append_detected_amulet(cand_cx, art_res=art_res)
                                elif side == "me" and _detect_amulet_can_activate(cand_cx):
                                    _append_detected_amulet(cand_cx, art_res=None)

                # 过滤护符间隙拼出的伪“左蓝右红”幽灵随从：
                # 1) 两个护符中心距 < 0.34*vh（物理槽位上只容得下该两张护符，中间绝无第三张卡）却在夹缝中检出无卡图随从；
                # 2) 或无卡图随从与已检出护符中心距重叠 (< 0.115*vh) 或缺攻近邻护符 (< 0.145*vh)
                amulet_cxs = sorted(float(a.get("_cx") or 0.0) for a in slots if a.get("kind") == "amulet")
                if amulet_cxs:
                    filtered_slots: List[Dict[str, Any]] = []
                    for s in slots:
                        if s.get("kind") == "follower" and str(s.get("matchedBy") or "none") == "none":
                            scx_f = float(s.get("_cx") or 0.0)
                            left_a = [ax_f for ax_f in amulet_cxs if ax_f < scx_f]
                            right_a = [ax_f for ax_f in amulet_cxs if ax_f > scx_f]
                            sandwiched_tight = bool(
                                left_a and right_a and (right_a[0] - left_a[-1]) < (0.34 * vh)
                            )
                            overlap_a = any(abs(scx_f - ax_f) < (0.115 * vh) for ax_f in amulet_cxs)
                            missing_atk_near = (
                                (bool(s.get("attackMissing", False)) or int(s.get("attack", -1)) < 0)
                                and any(abs(scx_f - ax_f) < (0.145 * vh) for ax_f in amulet_cxs)
                            )
                            if sandwiched_tight or overlap_a or missing_atk_near:
                                continue
                        filtered_slots.append(s)
                    slots = filtered_slots

                slots.sort(key=lambda z: float(z.get("_cx") or 0.0))
                nums_list.sort(key=lambda z: float(z.get("cx") or 0.0))
                return nums_list, slots

            my_board_nums, my_board_slots = parse_board_side("my_board", "me")
            op_board_nums, op_board_slots = parse_board_side("op_board", "op")

        emblem_slots = self.detect_emblem_slot_occupancy(img_rgb)

        parsed = {
            "phase": "battle",
            "viewport": {"width": vw, "height": vh},
            "activePlayer": "me" if is_my_turn else "opponent",
            "handLayout": "expanded" if my_hp_roi_key == "my_hp_exp" else "collapsed",
            "bottomHints": bottom_hints_text,
            "focusedCard": focused_card,
            "emblemSlots": emblem_slots,
            "me": {
                "health": my_hp,
                "maxHealth": 20,
                "resource": my_pp,
                "maxResource": my_max_pp,
                "epRemaining": my_ep,
                "sepRemaining": my_sep,
                "handCount": max(my_hand_cnt, len(hand_cards)),
                "deckCount": my_deck_cnt,
                "cemeteryCount": my_cem_cnt,
                "extraPpAvailable": extra_pp_avail,
                "extraPpUsedThisTurn": my_extra_pp_active,
                "hand": hand_cards,
                "boardNumbers": my_board_nums,
                "boardSlots": my_board_slots,
            },
            "opponent": {
                "health": op_hp,
                "maxHealth": 20,
                "resource": op_pp,
                "maxResource": op_max_pp,
                "epRemaining": op_ep,
                "sepRemaining": op_sep,
                "hand": None,  # 严格遵守 assertNoHiddenInfo 契约
                "handCount": op_hand_cnt,
                "deckCount": op_deck_cnt,
                "cemeteryCount": op_cem_cnt,
                "boardNumbers": op_board_nums,
                "boardSlots": op_board_slots,
            },
        }

        if save_debug_path:
            self._save_debug_image(img_rgb, rois, all_items, parsed, Path(save_debug_path))

        return parsed

    @staticmethod
    def _save_debug_image(
        img_rgb: np.ndarray,
        rois: Dict[str, Tuple[int, int, int, int]],
        ocr_items: List[Dict[str, Any]],
        parsed: Dict[str, Any],
        out_path: Path,
    ) -> None:
        vis = Image.fromarray(img_rgb.copy())
        dr = ImageDraw.Draw(vis)
        skip = ("_cnt", "_num", "mulligan_", "my_hand_exp")
        for name, b in rois.items():
            if any(s in name for s in skip):
                continue
            dr.rectangle(b, outline=(0, 255, 128), width=3)
        for it in ocr_items:
            pts = [(p[0], p[1]) for p in it["pts"]]
            dr.polygon(pts, outline=(255, 180, 0))
        summary = (
            f"TURN={parsed['activePlayer']} ({parsed.get('handLayout','?')}) | "
            f"ME: HP={parsed['me']['health']} PP={parsed['me']['resource']}/{parsed['me']['maxResource']} "
            f"EP={parsed['me']['epRemaining']} SEP={parsed['me']['sepRemaining']} "
            f"H/D/C={parsed['me']['handCount']}/{parsed['me']['deckCount']}/{parsed['me']['cemeteryCount']} "
            f"Hand={len(parsed['me']['hand'])} ExtraPP={parsed['me']['extraPpAvailable']} | "
            f"OP: HP={parsed['opponent']['health']} PP={parsed['opponent']['resource']}/{parsed['opponent']['maxResource']} "
            f"H/D/C={parsed['opponent']['handCount']}/{parsed['opponent']['deckCount']}/{parsed['opponent']['cemeteryCount']}"
        )
        dr.rectangle((0, 0, vis.width, 34), fill=(15, 20, 30))
        dr.text((12, 10), summary, fill=(80, 255, 160))
        out_path.parent.mkdir(parents=True, exist_ok=True)
        vis.save(out_path)
