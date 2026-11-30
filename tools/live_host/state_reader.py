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
    def __init__(self, cards_json_path: str | Path, emblems_json_path: Optional[str | Path] = None):
        self.matcher = CardMatcher(cards_json_path)
        if emblems_json_path is None:
            emblems_json_path = Path(cards_json_path).resolve().parent.parent / "emblems.json"
        self.emblem_matcher = EmblemMatcher(emblems_json_path)
        # 游戏 UI 全部正立，关闭方向分类器 (use_cls=False)；
        # det_limit_type="max" + side_len=960：小图不再被强制放大到 736，检测耗时可降一半以上。
        n_threads = min(8, os.cpu_count() or 4)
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

    def _ocr_single_number(self, crop_rgb: np.ndarray, max_val: int = 40) -> Optional[int]:
        """对单个红盾血量或小数字框做原图+亮白二值化增强补读。"""
        if crop_rgb.size == 0:
            return None
        h, w, _ = crop_rgb.shape
        scale = 2.0 if max(h, w) < 90 else 1.2
        big = cv2.resize(crop_rgb, (int(w * scale), int(h * scale)), interpolation=cv2.INTER_CUBIC)
        padded = cv2.copyMakeBorder(big, 16, 16, 16, 16, cv2.BORDER_CONSTANT, value=(20, 20, 20))
        digit = getattr(self, "digit_ocr", self.ocr)
        res, _ = digit(padded)
        if res:
            for _b, txt, _sc in res:
                for n in _extract_ints(txt):
                    if 0 <= n <= max_val:
                        return n
        gray = cv2.cvtColor(padded, cv2.COLOR_RGB2GRAY)
        _, bw = cv2.threshold(gray, 175, 255, cv2.THRESH_BINARY)
        res2, _ = digit(cv2.cvtColor(bw, cv2.COLOR_GRAY2RGB))
        if res2:
            for _b, txt, _sc in res2:
                for n in _extract_ints(txt):
                    if 0 <= n <= max_val:
                        return n
        return None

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
                if 10 <= v <= 99 and v % 10 >= v // 10:
                    return v // 10, v % 10, hits

        nums = _extract_ints(joined)
        if len(nums) >= 2:
            return min(10, nums[0]), min(10, nums[1]), hits
        if len(nums) == 1:
            v = nums[0]
            if v == 1010:
                return 10, 10, hits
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
            ("my_counts", rois["my_counts"], 1.1),
        ]
        grouped = self._ocr_batch_rois(img_rgb, specs)
        hand_cards = self._parse_hand_strip_cards(
            img_rgb, grouped.get("my_hand_strip") or [], prefer_deck_ids, None
        )
        hand_cnt = 0
        raw_nums = _extract_ints(" ".join(x["text"] for x in (grouped.get("my_counts") or [])))
        # 手牌/牌库/墓地 三个数字常被 OCR 连读（如 '431' => 4 / 31），先按 read_frame 同款规则拆开
        nums: List[int] = []
        for n in raw_nums:
            if len(nums) == 0 and 100 <= n <= 1245:
                if n >= 1000 and (n // 100) <= 12 and (n % 100) <= 45:
                    nums.extend([n // 100, n % 100])
                    continue
                if 100 <= n <= 945 and (n // 100) <= 9 and (n % 100) <= 45:
                    nums.extend([n // 100, n % 100])
                    continue
            if n <= 99:
                nums.append(n)
        for n in nums:
            if 1 <= n <= 12:
                hand_cnt = n
                break
        if hand_cnt <= 0:
            hand_cnt = len(hand_cards)
        return {"handLayout": "expanded", "me": {"hand": hand_cards, "handCount": hand_cnt}}

    def read_frame(
        self,
        img_rgb: np.ndarray,
        prefer_deck_ids: Optional[List[str]] = None,
        save_debug_path: Optional[str | Path] = None,
        scan_board: bool = False,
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

            # 按从最接近开局到外层推进的优先级查找可点击按钮
            # 实机确认：练习对战结算页的“再来一局”按钮文字为精确的「对战」，而「确认」是旁边的查看牌组按钮！
            exact_priority = ("对战", "再次挑战", "再来一战", "再来一局", "再次对战", "再战", "开始对战", "对战开始")
            btn_priority = (
                "再次挑战", "再来一战", "再来一局", "再次对战", "再战", "重新挑战",
                "开始对战", "对战开始", "练习对战", "单人练习", "开始",
                "下一步", "继续", "关闭", "跳过", "确定", "好的", "OK", "决定", "返回", "确认",
            )
            action_btn: Optional[Dict[str, Any]] = None
            for ekw in exact_priority:
                hit = next((x for x in ui_hits if x["text"].strip() == ekw), None)
                if hit is not None:
                    action_btn = {"text": hit["text"], "cx": round(hit["cx"], 1), "cy": round(hit["cy"], 1)}
                    break
            if action_btn is None:
                for kw in btn_priority:
                    # 避免结算页误点「使用牌组/电脑牌组」旁边的「确认」按钮，且真实按钮文字长度均不超过 10 字
                    if kw == "确认" and "使用牌组" in joined_ui:
                        continue
                    hit = next(
                        (
                            x for x in ui_hits
                            if len(x["text"].strip()) <= 10
                            and (kw in x["text"] or kw == x["text"].upper())
                        ),
                        None,
                    )
                    if hit is not None:
                        action_btn = {"text": hit["text"], "cx": round(hit["cx"], 1), "cy": round(hit["cy"], 1)}
                        break

            match_result: Optional[str] = None
            if any(k in joined_up for k in ("YOU WIN", "VICTORY", "WIN")) or "胜利" in joined_ui:
                match_result = "win"
            elif any(k in joined_up for k in ("YOU LOSE", "DEFEAT", "LOSE")) or "败北" in joined_ui or "失败" in joined_ui:
                match_result = "loss"
            elif "DRAW" in joined_up or "平局" in joined_ui:
                match_result = "draw"

            is_result_screen = (
                match_result is not None
                or any(k in joined_ui for k in ("对战结果", "再次挑战", "再来一战", "再来一局", "再战", "获得奖励", "任务达成"))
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
            ("my_counts", rois["my_counts"], 1.1),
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
        my_strip_box = None
        op_strip_box = None
        if scan_board:
            mbx0, mby0, mbx1, mby1 = rois["my_board"]
            obx0, oby0, obx1, oby1 = rois["op_board"]
            my_strip_box = (mbx0, mby0 + int((mby1 - mby0) * 0.62), mbx1, mby1)
            op_strip_box = (obx0, oby0 + int((oby1 - oby0) * 0.62), obx1, oby1)
            strip_specs.append(("my_board_strip", my_strip_box, 1.0))
            strip_specs.append(("op_board_strip", op_strip_box, 1.0))

        grouped_strips = self._ocr_batch_rois(img_rgb, strip_specs)
        grouped.update(grouped_strips)
        grouped["bottom_hints"] = []
        for v in grouped.values():
            all_items.extend(v)

        def parse_pp_from_hits(
            hits: List[Dict[str, Any]],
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
                        if 10 <= v <= 99 and v % 10 >= v // 10:
                            return v // 10, v % 10, False
            nums = _extract_ints(joined)
            if len(nums) >= 2:
                return min(10, nums[0]), min(10, nums[1]), False
            if len(nums) == 1:
                v = nums[0]
                return (10, 10, False) if v == 1010 else (min(10, v), min(10, v), False)
            return 0, 0, False

        my_pp, my_max_pp, my_extra_pp_active = parse_pp_from_hits(grouped["my_pp"], rois["my_pp_num"], allow_fallback=True)
        op_pp, op_max_pp, _ = parse_pp_from_hits(grouped["op_pp"], rois["op_pp_num"], allow_fallback=False)
        if my_extra_pp_active:
            extra_pp_avail = False

        # 3. 解析左下我方计数 & 右上敌方计数（零额外单格 ONNX 重扫，提速 2~3 秒！）
        def parse_counts_row(row_hits: List[Dict[str, Any]], sub_keys: Tuple[str, str, str]) -> Tuple[int, int, int]:
            vals: List[int] = []
            caps = (12, 45, 99)
            raw_nums = _extract_ints(" ".join(x["text"] for x in row_hits))
            # 处理左下角手牌+牌库数字连读（如 '431鱼5' -> [4, 31, 5]，'1028鱼5' -> [10, 28, 5]）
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

        my_hand_cnt, my_deck_cnt, my_cem_cnt = parse_counts_row(grouped["my_counts"], ("my_hand_cnt", "my_deck_cnt", "my_cem_cnt"))
        op_hand_cnt, op_deck_cnt, op_cem_cnt = parse_counts_row(grouped["op_counts"], ("op_hand_cnt", "op_deck_cnt", "op_cem_cnt"))

        # 4. 双方主战者血量与进化球（拼图未读出时才兜底一次）
        def pick_hp(hits: List[Dict[str, Any]], roi_key: str) -> int:
            for h in hits:
                ns = [n for n in _extract_ints(h["text"]) if 0 <= n <= 30]
                if ns:
                    return ns[0]
            v = self._ocr_single_number(crop_roi(img_rgb, rois[roi_key]), max_val=30)
            return v if v is not None else 20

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

        # 8. 可选战场随从/护符结构化扫描（识别攻/血、土之印层数、绿/黄可操作光晕及精确槽位中心 _cx, _cy）
        my_board_nums: List[Dict[str, Any]] = []
        op_board_nums: List[Dict[str, Any]] = []
        my_board_slots: List[Dict[str, Any]] = []
        op_board_slots: List[Dict[str, Any]] = []
        if scan_board:
            def parse_board_side(roi_key: str, side: str, strip_key: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
                bx0, by0, bx1, by1 = rois[roi_key]
                # 直接复用拼图 B 已经识别好的战场下半条文本结果，0 额外 ONNX 调用！
                bh = grouped.get(strip_key) or []
                nums_list: List[Dict[str, Any]] = []
                for it in bh:
                    ns = [n for n in _extract_ints(it["text"]) if 0 <= n <= 30]
                    if not ns:
                        continue
                    val_i = ns[0]
                    cx_i = float(it["cx"])
                    cy_i = float(it["cy"])
                    pts_i = it["pts"]
                    tx0 = max(0, int(min(p[0] for p in pts_i)))
                    tx1 = min(vw, int(max(p[0] for p in pts_i)))
                    ty0 = max(0, int(min(p[1] for p in pts_i)))
                    ty1 = min(vh, int(max(p[1] for p in pts_i)))
                    # 若攻击力数字紧贴右侧词条图标或左侧守护绿金框被连读成两位数（如 '14','22','12','11'），
                    # 按左右半区蓝盾底色剔除非盾侧假数字
                    raw_digits = re.findall(r"\d+", str(it["text"]))
                    if raw_digits and len(raw_digits[0]) == 2 and (tx1 - tx0) >= int(0.026 * vh):
                        tmid = (tx0 + tx1) // 2
                        l_patch = img_rgb[ty0:ty1, tx0:tmid]
                        r_patch = img_rgb[ty0:ty1, tmid:tx1]
                        if l_patch.size > 0 and r_patch.size > 0:
                            lb = float(((l_patch[:, :, 2].astype(np.float32) > 105) & ((l_patch[:, :, 2].astype(np.float32) - l_patch[:, :, 0].astype(np.float32)) > 30)).mean())
                            rb = float(((r_patch[:, :, 2].astype(np.float32) > 105) & ((r_patch[:, :, 2].astype(np.float32) - r_patch[:, :, 0].astype(np.float32)) > 30)).mean())
                            if lb > 0.14 and rb < 0.14:
                                val_i = int(raw_digits[0][0])
                                cx_i = (tx0 + tmid) * 0.5
                            elif rb > 0.14 and lb < 0.14 and raw_digits[0][0] == "1":
                                val_i = int(raw_digits[0][1])
                                cx_i = (tmid + tx1) * 0.5
                    # 采样数字周围小框底色，区分：蓝色攻击盾 (atk)、红色血量盾 (hp)、其他/护符数字 (other)
                    pad_r = max(14, int(0.022 * vh))
                    px0, px1 = max(0, int(cx_i - pad_r)), min(vw, int(cx_i + pad_r))
                    py0, py1 = max(0, int(cy_i - pad_r)), min(vh, int(cy_i + pad_r))
                    patch = img_rgb[py0:py1, px0:px1]
                    badge = "other"
                    if patch.size > 0:
                        pr = patch[:, :, 0].astype(np.float32)
                        pg = patch[:, :, 1].astype(np.float32)
                        pb = patch[:, :, 2].astype(np.float32)
                        blue_sc = float(((pb > 110) & ((pb - pr) > 35)).mean())
                        red_sc = float(((pr > 115) & ((pr - pb) > 40) & ((pr - pg) > 35)).mean())
                        if blue_sc > 0.14 and blue_sc >= red_sc:
                            badge = "atk"
                        elif red_sc > 0.14 and red_sc > blue_sc:
                            badge = "hp"
                    nums_list.append({
                        "val": val_i,
                        "cx": round(cx_i, 1),
                        "cy": round(cy_i, 1),
                        "badge": badge,
                    })
                nums_list.sort(key=lambda z: z["cx"])

                # 优先按「左蓝盾 atk + 右红盾 hp」配对（可自动跳过中间词条图标或立绘噪点）
                slots: List[Dict[str, Any]] = []
                used = [False] * len(nums_list)
                slot_cy = round(by0 + (by1 - by0) * 0.50, 1)
                for i, cur in enumerate(nums_list):
                    if used[i]:
                        continue
                    best_j: Optional[int] = None
                    for j in range(i + 1, len(nums_list)):
                        if used[j]:
                            continue
                        nxt = nums_list[j]
                        dx = nxt["cx"] - cur["cx"]
                        dy = abs(nxt["cy"] - cur["cy"])
                        if dx > (0.175 * vh):
                            break
                        if (0.065 * vh) <= dx <= (0.175 * vh) and dy <= (0.048 * vh):
                            # 优先匹配 (atk, hp)，否则若无明确冲突也可回退配对
                            if cur["badge"] == "atk" and nxt["badge"] == "hp":
                                best_j = j
                                break
                            if best_j is None and cur["badge"] != "hp" and nxt["badge"] != "atk":
                                best_j = j
                    if best_j is not None:
                        nxt = nums_list[best_j]
                        used[i] = True
                        used[best_j] = True
                        # 标记夹在 atk 和 hp 之间的立绘噪点为已消耗，避免变成假护符
                        for mid_k in range(i + 1, best_j):
                            if nums_list[mid_k]["badge"] == "other":
                                used[mid_k] = True
                        scx = round((cur["cx"] + nxt["cx"]) * 0.5, 1)
                        sx0 = max(0, int(scx - 0.098 * vh))
                        sx1 = min(vw, int(scx + 0.098 * vh))
                        crop_u = img_rgb[by0:by1, sx0:sx1]
                        can_atk = False
                        can_atk_leader = False
                        has_ward = False
                        if crop_u.size > 0:
                            g = crop_u[:, :, 1].astype(np.float32)
                            r = crop_u[:, :, 0].astype(np.float32)
                            b = crop_u[:, :, 2].astype(np.float32)
                            if side == "me":
                                # 采样随从外缘环带（左/右/上边缘），放宽半宽覆盖 16:9 细绿光描边，避免立绘误报同时消除漏检
                                uh, uw = crop_u.shape[:2]
                                bx_m = max(6, int(uw * 0.20))
                                by_m = max(6, int(uh * 0.16))
                                border_mask = np.zeros((uh, uw), dtype=bool)
                                border_mask[:by_m, :] = True
                                border_mask[:, :bx_m] = True
                                border_mask[:, -bx_m:] = True
                                bg = g[border_mask]
                                br = r[border_mask]
                                bb = b[border_mask]
                                green_glow = float(((bg > 180) & ((bg - br) > 45) & ((bg - bb) > 25)).mean()) > 0.018
                                yellow_glow = float(((br > 205) & (bg > 180) & (bb < 150) & ((br - bb) > 75)).mean()) > 0.024
                                can_atk_leader = green_glow
                                can_atk = green_glow or yellow_glow
                            else:
                                # 敌方守护（嘲讽）识别：卡面上半/外缘存在明亮黄绿色六边形护盾光晕
                                uh = crop_u.shape[0]
                                upper_u = crop_u[: int(uh * 0.72), :]
                                if upper_u.size > 0:
                                    ur = upper_u[:, :, 0].astype(np.float32)
                                    ug = upper_u[:, :, 1].astype(np.float32)
                                    ub = upper_u[:, :, 2].astype(np.float32)
                                    ward_mask = (ug > 180) & (ur > 130) & (ub < 155) & ((ug - ub) > 45)
                                    has_ward = float(ward_mask.mean()) > 0.055
                        slots.append({
                            "kind": "follower",
                            "attack": cur["val"],
                            "health": nxt["val"],
                            "canAttack": can_atk,
                            "canAttackLeader": can_atk_leader,
                            "keywords": ["守护"] if has_ward else [],
                            "_cx": scx,
                            "_cy": slot_cy,
                        })
                    else:
                        used[i] = True
                        # 孤立红盾 hp -> 先验证左侧 est_atk_x 处是否真实存在蓝色攻击盾（区分 0 攻随从 vs 橙红数字护符）
                        if cur["badge"] == "hp":
                            est_atk_x = cur["cx"] - 0.115 * vh
                            scx = round(cur["cx"] - 0.058 * vh, 1)
                            # 若与已检出随从中心重叠（如棕色谢幕曲图标误判为红盾），跳过避免生成重影槽
                            if any(abs(scx - float(ex.get("_cx") or -9999)) < (0.095 * vh) for ex in slots):
                                continue
                            ap = max(14, int(0.022 * vh))
                            ax0, ax1 = max(0, int(est_atk_x - ap)), min(vw, int(est_atk_x + ap))
                            ay0, ay1 = max(0, int(cur["cy"] - ap)), min(vh, int(cur["cy"] + ap))
                            atk_patch = img_rgb[ay0:ay1, ax0:ax1]
                            has_left_blue_shield = False
                            if atk_patch.size > 0:
                                ar = atk_patch[:, :, 0].astype(np.float32)
                                ab = atk_patch[:, :, 2].astype(np.float32)
                                has_left_blue_shield = float(((ab > 105) & ((ab - ar) > 32)).mean()) > 0.12
                            if has_left_blue_shield:
                                atk_v = self._ocr_single_number(atk_patch, max_val=20)
                                sx0 = max(0, int(scx - 0.098 * vh))
                                sx1 = min(vw, int(scx + 0.098 * vh))
                                crop_u = img_rgb[by0:by1, sx0:sx1]
                                can_atk = False
                                can_atk_leader = False
                                has_ward = False
                                if crop_u.size > 0:
                                    g = crop_u[:, :, 1].astype(np.float32)
                                    r = crop_u[:, :, 0].astype(np.float32)
                                    b = crop_u[:, :, 2].astype(np.float32)
                                    if side == "me":
                                        uh, uw = crop_u.shape[:2]
                                        bx_m = max(6, int(uw * 0.20))
                                        by_m = max(6, int(uh * 0.16))
                                        border_mask = np.zeros((uh, uw), dtype=bool)
                                        border_mask[:by_m, :] = True
                                        border_mask[:, :bx_m] = True
                                        border_mask[:, -bx_m:] = True
                                        bg = g[border_mask]
                                        br = r[border_mask]
                                        bb = b[border_mask]
                                        green_glow = float(((bg > 180) & ((bg - br) > 45) & ((bg - bb) > 25)).mean()) > 0.018
                                        yellow_glow = float(((br > 205) & (bg > 180) & (bb < 150) & ((br - bb) > 75)).mean()) > 0.024
                                        can_atk_leader = green_glow
                                        can_atk = green_glow or yellow_glow
                                    else:
                                        uh = crop_u.shape[0]
                                        upper_u = crop_u[: int(uh * 0.72), :]
                                        if upper_u.size > 0:
                                            ur = upper_u[:, :, 0].astype(np.float32)
                                            ug = upper_u[:, :, 1].astype(np.float32)
                                            ub = upper_u[:, :, 2].astype(np.float32)
                                            ward_mask = (ug > 180) & (ur > 130) & (ub < 155) & ((ug - ub) > 45)
                                            has_ward = float(ward_mask.mean()) > 0.055
                                slots.append({
                                    "kind": "follower",
                                    "attack": atk_v if atk_v is not None else -1,
                                    "attackMissing": atk_v is None,
                                    "health": cur["val"],
                                    "canAttack": can_atk,
                                    "canAttackLeader": can_atk_leader,
                                    "keywords": ["守护"] if has_ward else [],
                                    "_cx": scx,
                                    "_cy": slot_cy,
                                })
                                continue
                        # 单个右下角数字（非孤立蓝攻盾噪点）-> 护符（土之印 stack 或 吟唱 countdown）
                        if cur["badge"] == "atk":
                            continue
                        scx = round(cur["cx"] - 0.045 * vh, 1)
                        sx0 = max(0, int(scx - 0.08 * vh))
                        sx1 = min(vw, int(scx + 0.08 * vh))
                        crop_a = img_rgb[by0:by1, sx0:sx1]
                        can_act = False
                        if crop_a.size > 0:
                            r = crop_a[:, :, 0].astype(np.float32)
                            g = crop_a[:, :, 1].astype(np.float32)
                            b = crop_a[:, :, 2].astype(np.float32)
                            can_act = float(((r > 215) & (g > 170) & (b < 85)).mean()) > 0.03
                        slots.append({
                            "kind": "amulet",
                            "stack": cur["val"],
                            "canActivate": can_act if side == "me" else False,
                            "_cx": scx,
                            "_cy": slot_cy,
                        })
                return nums_list, slots

            my_board_nums, my_board_slots = parse_board_side("my_board", "me", "my_board_strip")
            op_board_nums, op_board_slots = parse_board_side("op_board", "op", "op_board_strip")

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
                "handCount": my_hand_cnt if my_hand_cnt > 0 else len(hand_cards),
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
