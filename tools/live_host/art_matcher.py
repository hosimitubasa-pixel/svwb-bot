# -*- coding: utf-8 -*-
"""
SVWB 卡图视觉识别与点击学习缓存模块。

设计目标：
1. 基于官网全量卡图（经典 / 进化 / 异画联动 / starter）离线构建轻量化联合特征索引（art_index.npz）：
   - SIFT 局部特征（抗场上随从半身特写裁剪、拱门遮罩、光环与进化箭头局部遮挡）；
   - 多尺度 BGR + Sobel 边缘模板特征（护符与无遮挡卡面极速高精度匹配）；
   - Lab + 分区 HSV + 梯度粗筛向量（秒级筛选 Top-K 候选）。
2. 匹配顺序：
   - 优先查询实机点击学习缓存（data/cards/art/learned_cache/），对同局/历史遇到过的未命中卡面实现下一帧秒命中；
   - 未命中缓存时查询官方全量卡图索引；
   - 仍未命中或置信度不足时返回 None，由上层触发左键/悬停查详情并调用 learn_from_click() 落盘学习。
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np

try:
    import torch
    _HAS_TORCH = True
except Exception:
    torch = None
    _HAS_TORCH = False


@dataclass
class ArtMatchResult:
    card_id: str
    base_name: str
    style_name: str
    is_evo: bool
    score: float
    margin: float
    source: str  # "learned_cache" | "official_art"
    matched_hash: str


def _sobel_edge_u8(bgr: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
    mag = cv2.magnitude(gx, gy)
    mx = float(mag.max())
    if mx > 1e-6:
        mag = np.clip((mag / mx) * 255.0, 0.0, 255.0)
    return mag.astype(np.uint8)


def _extract_coarse_vec(bgr: np.ndarray) -> np.ndarray:
    """提取 24x24 Lab + 2x2 分区 HSV 直方图 + 24x24 梯度向量，并做 L2 归一化。"""
    small = cv2.resize(bgr, (24, 24), interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB).astype(np.float32).reshape(-1)
    lab = (lab - lab.mean()) / (lab.std() + 1e-6)

    hsv = cv2.cvtColor(cv2.resize(bgr, (48, 48), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2HSV)
    hist_parts: List[np.ndarray] = []
    for gy in (0, 24):
        for gx in (0, 24):
            patch = hsv[gy:gy + 24, gx:gx + 24]
            h_hist = cv2.calcHist([patch], [0, 1], None, [8, 3], [0, 180, 0, 256]).reshape(-1)
            h_hist = h_hist / (float(h_hist.sum()) + 1e-6)
            hist_parts.append(h_hist.astype(np.float32))
    hsv_vec = np.concatenate(hist_parts)

    edge = _sobel_edge_u8(small).astype(np.float32).reshape(-1)
    edge = (edge - edge.mean()) / (edge.std() + 1e-6)

    vec = np.concatenate([lab * 0.45, hsv_vec * 6.0, edge * 0.35]).astype(np.float32)
    norm = float(np.linalg.norm(vec)) + 1e-8
    return (vec / norm).astype(np.float32)


def _ncc_64_pair(bgr_a: np.ndarray, edge_a: np.ndarray, bgr_b: np.ndarray, edge_b: np.ndarray) -> float:
    """64x64 BGR 3通道 + Sobel 边缘融合归一化互相关。"""
    ch_scores: List[float] = []
    for c in range(3):
        a = bgr_a[:, :, c].astype(np.float32)
        b = bgr_b[:, :, c].astype(np.float32)
        a_n = a - a.mean()
        b_n = b - b.mean()
        denom = float(np.sqrt((a_n * a_n).sum() * (b_n * b_n).sum()))
        if denom < 1e-6:
            ch_scores.append(0.0)
        else:
            ch_scores.append(float((a_n * b_n).sum() / denom))
    bgr_ncc = sum(ch_scores) / 3.0

    ea = edge_a.astype(np.float32)
    eb = edge_b.astype(np.float32)
    ea_n = ea - ea.mean()
    eb_n = eb - eb.mean()
    e_denom = float(np.sqrt((ea_n * ea_n).sum() * (eb_n * eb_n).sum()))
    edge_ncc = float((ea_n * eb_n).sum() / e_denom) if e_denom >= 1e-6 else 0.0
    return 0.70 * bgr_ncc + 0.30 * edge_ncc


def extract_board_art_crop(
    img_rgb: np.ndarray,
    cx: float,
    cy: float,
    vh: int,
    kind: str = "follower",
) -> Optional[np.ndarray]:
    """
    从实机画面中裁切场上随从/护符的无遮挡核心立绘区域（返回 RGB ndarray）。
    - follower: 裁切拱门内芯立绘，避开外圈绿/黄光环、底部攻血盾与中间能力徽章；
    - amulet:   裁切护符中心插画区，避开右下角数字与金色外框。
    """
    if img_rgb is None or img_rgb.size == 0 or vh <= 0:
        return None
    ih, iw = img_rgb.shape[:2]
    if kind == "amulet":
        x0 = max(0, int(round(cx - 0.048 * vh)))
        x1 = min(iw, int(round(cx + 0.048 * vh)))
        y0 = max(0, int(round(cy - 0.072 * vh)))
        y1 = min(ih, int(round(cy + 0.032 * vh)))
    else:
        x0 = max(0, int(round(cx - 0.036 * vh)))
        x1 = min(iw, int(round(cx + 0.036 * vh)))
        y0 = max(0, int(round(cy - 0.082 * vh)))
        y1 = min(ih, int(round(cy - 0.005 * vh)))
    if (x1 - x0) < 16 or (y1 - y0) < 16:
        return None
    crop = img_rgb[y0:y1, x0:x1]
    return crop.copy() if crop.size > 0 else None


def extract_hand_art_crop(
    img_rgb: np.ndarray,
    cx: float,
    cy: float,
    vh: int,
    expanded: bool = True,
) -> Optional[np.ndarray]:
    """裁切手牌可见立绘区域（返回 RGB ndarray），避开顶部绿底费用/卡名与底部攻血。"""
    if img_rgb is None or img_rgb.size == 0 or vh <= 0:
        return None
    ih, iw = img_rgb.shape[:2]
    if expanded:
        x0 = max(0, int(round(cx - 0.046 * vh)))
        x1 = min(iw, int(round(cx + 0.046 * vh)))
        y0 = max(0, int(round(cy - 0.036 * vh)))
        y1 = min(ih, int(round(cy + 0.056 * vh)))
    else:
        x0 = max(0, int(round(cx - 0.036 * vh)))
        x1 = min(iw, int(round(cx + 0.036 * vh)))
        y0 = max(0, int(round(cy - 0.025 * vh)))
        y1 = min(ih, int(round(cy + 0.040 * vh)))
    if (x1 - x0) < 16 or (y1 - y0) < 16:
        return None
    crop = img_rgb[y0:y1, x0:x1]
    return crop.copy() if crop.size > 0 else None


class CardArtMatcher:
    """官方卡图特征索引 + 实机点击学习缓存双层视觉检索器。"""

    def __init__(
        self,
        manifest_path: str | Path,
        index_path: Optional[str | Path] = None,
        learned_cache_dir: Optional[str | Path] = None,
    ):
        self.manifest_path = Path(manifest_path)
        self.art_root = self.manifest_path.parent
        self.index_path = Path(index_path) if index_path else (self.art_root / "art_index.npz")
        self.learned_cache_dir = Path(learned_cache_dir) if learned_cache_dir else (self.art_root / "learned_cache")
        self.learned_index_path = self.learned_cache_dir / "index.json"

        self.sift = cv2.SIFT_create(nfeatures=160)
        self.metas: List[Dict[str, Any]] = []
        self.card_ids: np.ndarray = np.empty(0, dtype=object)
        self.types: np.ndarray = np.empty(0, dtype=object)
        self.is_evos: np.ndarray = np.empty(0, dtype=bool)
        self.refs_bgr: np.ndarray = np.empty((0, 96, 96, 3), dtype=np.uint8)
        self.refs_edge: np.ndarray = np.empty((0, 96, 96), dtype=np.uint8)
        self.coarse_feats: np.ndarray = np.empty((0, 1), dtype=np.float32)

        self.sift_des: np.ndarray = np.empty((0, 128), dtype=np.float32)
        self.sift_owner: np.ndarray = np.empty(0, dtype=np.int32)
        self._sift_des_torch_by_kind: Dict[str, Tuple[Any, np.ndarray]] = {}
        self._type_indices: Dict[str, np.ndarray] = {}

        self.learned_entries: List[Dict[str, Any]] = []
        self._cls_by_cid: Dict[str, str] = self._load_card_classes()
        self._load_or_build_index()
        self._load_learned_cache()

    def _load_card_classes(self) -> Dict[str, str]:
        out: Dict[str, str] = {}
        cards_json = self.art_root.parent / "sv-cards.json"
        if not cards_json.exists():
            return out
        try:
            raw = json.loads(cards_json.read_text(encoding="utf-8"))
            items = list(raw.values()) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
            for it in items:
                if isinstance(it, dict) and it.get("id") is not None and it.get("cls"):
                    out[str(it["id"])] = str(it["cls"])
        except Exception:
            pass
        return out

    def _compute_manifest_sig(self, manifest: Dict[str, Any]) -> str:
        raw_sig = f"{manifest.get('generatedAt','')}|{manifest.get('totalImages',0)}|{manifest.get('downloadedCount',0)}|v2_sift160"
        return hashlib.sha1(raw_sig.encode("utf-8")).hexdigest()[:16]

    def _load_or_build_index(self) -> None:
        if not self.manifest_path.exists():
            return
        manifest = json.loads(self.manifest_path.read_text(encoding="utf-8"))
        items = manifest.get("items") or []
        if not items:
            return
        sig = self._compute_manifest_sig(manifest)

        if self.index_path.exists():
            try:
                data = np.load(self.index_path, allow_pickle=False)
                saved_sig = str(data["manifest_sig"].item()) if "manifest_sig" in data else ""
                if saved_sig == sig and int(data["refs_bgr"].shape[0]) == len(items):
                    self.refs_bgr = data["refs_bgr"]
                    self.refs_edge = data["refs_edge"]
                    self.coarse_feats = data["coarse_feats"].astype(np.float32)
                    self.sift_des = data["sift_des"].astype(np.float32)
                    self.sift_owner = data["sift_owner"].astype(np.int32)
                    self.card_ids = data["card_ids"]
                    self.types = data["types"]
                    self.is_evos = data["is_evos"].astype(bool)
                    hashes = data["hashes"]
                    style_names = data["style_names"]
                    base_names = data["base_names"]
                    self.metas = [
                        {
                            "cardId": str(self.card_ids[i]),
                            "type": str(self.types[i]),
                            "isEvo": bool(self.is_evos[i]),
                            "hash": str(hashes[i]),
                            "styleName": str(style_names[i]),
                            "baseName": str(base_names[i]),
                        }
                        for i in range(len(self.card_ids))
                    ]
                    self._prepare_runtime_views()
                    return
            except Exception:
                pass

        self._build_and_save_index(items, sig)

    def _build_and_save_index(self, items: List[Dict[str, Any]], sig: str) -> None:
        refs_bgr_list: List[np.ndarray] = []
        refs_edge_list: List[np.ndarray] = []
        coarse_list: List[np.ndarray] = []
        des_chunks: List[np.ndarray] = []
        owner_chunks: List[np.ndarray] = []
        metas: List[Dict[str, Any]] = []

        for it in items:
            rel_path = str(it.get("path") or "")
            img_path = self.art_root / rel_path
            if not img_path.exists():
                continue
            bgr = cv2.imread(str(img_path))
            if bgr is None or bgr.size == 0:
                continue
            rh, rw = bgr.shape[:2]
            # 裁切 530x687 官方卡图中心纯插画区（避开顶栏名称费用与底栏攻血框架）
            art_ncc = bgr[int(rh * 0.14):int(rh * 0.78), int(rw * 0.08):int(rw * 0.92)]
            art_sift = bgr[int(rh * 0.12):int(rh * 0.82), int(rw * 0.06):int(rw * 0.94)]

            b96 = cv2.resize(art_ncc, (96, 96), interpolation=cv2.INTER_AREA)
            e96 = _sobel_edge_u8(b96)
            cvec = _extract_coarse_vec(b96)

            idx = len(metas)
            art_210 = cv2.resize(art_sift, (210, 224), interpolation=cv2.INTER_AREA)
            _kp, des = self.sift.detectAndCompute(cv2.cvtColor(art_210, cv2.COLOR_BGR2GRAY), None)
            if des is not None and len(des) > 0:
                norms = np.linalg.norm(des, axis=1, keepdims=True) + 1e-8
                des_n = (des / norms).astype(np.float16)
                des_chunks.append(des_n)
                owner_chunks.append(np.full(len(des_n), idx, dtype=np.int32))

            refs_bgr_list.append(b96)
            refs_edge_list.append(e96)
            coarse_list.append(cvec)
            metas.append({
                "cardId": str(it.get("cardId") or ""),
                "type": str(it.get("type") or "follower"),
                "isEvo": bool(it.get("isEvo", False)),
                "hash": str(it.get("hash") or ""),
                "styleName": str(it.get("styleName") or it.get("baseName") or ""),
                "baseName": str(it.get("baseName") or ""),
            })

        if not metas:
            return

        self.metas = metas
        self.refs_bgr = np.stack(refs_bgr_list, axis=0).astype(np.uint8)
        self.refs_edge = np.stack(refs_edge_list, axis=0).astype(np.uint8)
        self.coarse_feats = np.stack(coarse_list, axis=0).astype(np.float32)
        sift_des_f16 = np.vstack(des_chunks).astype(np.float16) if des_chunks else np.empty((0, 128), dtype=np.float16)
        self.sift_owner = np.concatenate(owner_chunks).astype(np.int32) if owner_chunks else np.empty(0, dtype=np.int32)
        self.sift_des = sift_des_f16.astype(np.float32)

        self.card_ids = np.array([m["cardId"] for m in metas])
        self.types = np.array([m["type"] for m in metas])
        self.is_evos = np.array([m["isEvo"] for m in metas], dtype=bool)
        hashes = np.array([m["hash"] for m in metas])
        style_names = np.array([m["styleName"] for m in metas])
        base_names = np.array([m["baseName"] for m in metas])

        self.index_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_fd, tmp_name = tempfile.mkstemp(prefix="art_idx_", suffix=".npz", dir=str(self.index_path.parent))
        os.close(tmp_fd)
        try:
            np.savez(
                tmp_name,
                manifest_sig=np.array(sig),
                refs_bgr=self.refs_bgr,
                refs_edge=self.refs_edge,
                coarse_feats=self.coarse_feats.astype(np.float16),
                sift_des=sift_des_f16,
                sift_owner=self.sift_owner,
                card_ids=self.card_ids,
                types=self.types,
                is_evos=self.is_evos,
                hashes=hashes,
                style_names=style_names,
                base_names=base_names,
            )
            os.replace(tmp_name, self.index_path)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.remove(tmp_name)
                except OSError:
                    pass

        self._prepare_runtime_views()

    def _prepare_runtime_views(self) -> None:
        self._type_indices = {"all": np.arange(len(self.metas), dtype=np.int32)}
        for t in ("follower", "amulet", "spell"):
            self._type_indices[t] = np.where(self.types == t)[0].astype(np.int32)

        self._sift_des_torch_by_kind.clear()
        if len(self.sift_des) == 0:
            return
        for key in ("all", "follower", "amulet", "spell"):
            if key == "all":
                mask = np.ones(len(self.sift_owner), dtype=bool)
            else:
                valid_owners = set(self._type_indices[key].tolist())
                mask = np.array([int(o) in valid_owners for o in self.sift_owner], dtype=bool)
            sub_des = self.sift_des[mask]
            sub_owner = self.sift_owner[mask]
            t_des = torch.from_numpy(np.ascontiguousarray(sub_des)) if (_HAS_TORCH and len(sub_des) > 0) else sub_des
            self._sift_des_torch_by_kind[key] = (t_des, sub_owner)

    def _load_learned_cache(self) -> None:
        self.learned_entries = []
        if not self.learned_index_path.exists():
            return
        try:
            items = json.loads(self.learned_index_path.read_text(encoding="utf-8"))
            if not isinstance(items, list):
                return
            for entry in items:
                fpath = self.learned_cache_dir / str(entry.get("file") or "")
                if not fpath.exists():
                    continue
                bgr = cv2.imread(str(fpath))
                if bgr is None or bgr.size == 0:
                    continue
                b64 = cv2.resize(bgr, (64, 64), interpolation=cv2.INTER_AREA)
                e64 = _sobel_edge_u8(b64)
                self.learned_entries.append({
                    "cardId": str(entry.get("cardId") or ""),
                    "name": str(entry.get("name") or ""),
                    "styleName": str(entry.get("styleName") or entry.get("name") or ""),
                    "kind": str(entry.get("kind") or "follower"),
                    "evolved": bool(entry.get("evolved", False)),
                    "file": str(entry.get("file") or ""),
                    "bgr64": b64,
                    "edge64": e64,
                })
        except Exception:
            self.learned_entries = []

    def _save_learned_index(self) -> None:
        self.learned_cache_dir.mkdir(parents=True, exist_ok=True)
        serializable = [
            {
                "cardId": e["cardId"],
                "name": e["name"],
                "styleName": e["styleName"],
                "kind": e["kind"],
                "evolved": e["evolved"],
                "file": e["file"],
            }
            for e in self.learned_entries
        ]
        tmp_fd, tmp_name = tempfile.mkstemp(prefix="learned_", suffix=".json", dir=str(self.learned_cache_dir))
        os.close(tmp_fd)
        try:
            with open(tmp_name, "w", encoding="utf-8") as f:
                json.dump(serializable, f, ensure_ascii=False, indent=2)
            os.replace(tmp_name, self.learned_index_path)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.remove(tmp_name)
                except OSError:
                    pass

    def _match_learned_cache(
        self,
        crop_bgr: np.ndarray,
        kind: Optional[str],
        allowed_cls_set: Optional[set[str]] = None,
    ) -> Optional[ArtMatchResult]:
        if not self.learned_entries:
            return None
        q64 = cv2.resize(crop_bgr, (64, 64), interpolation=cv2.INTER_AREA)
        qe64 = _sobel_edge_u8(q64)

        best_by_cid: Dict[str, Tuple[float, Dict[str, Any]]] = {}
        for entry in self.learned_entries:
            if kind and entry["kind"] != kind:
                continue
            cid = entry["cardId"]
            if allowed_cls_set and self._cls_by_cid:
                c_cls = self._cls_by_cid.get(str(cid))
                if c_cls and c_cls not in allowed_cls_set:
                    continue
            sc = _ncc_64_pair(q64, qe64, entry["bgr64"], entry["edge64"])
            if cid not in best_by_cid or sc > best_by_cid[cid][0]:
                best_by_cid[cid] = (sc, entry)

        if not best_by_cid:
            return None
        ranked = sorted(best_by_cid.items(), key=lambda x: x[1][0], reverse=True)
        top1_cid, (top1_sc, top1_e) = ranked[0]
        top2_sc = ranked[1][1][0] if len(ranked) > 1 else 0.0
        margin = top1_sc - top2_sc

        if top1_sc >= 0.86 or (top1_sc >= 0.78 and margin >= 0.05):
            return ArtMatchResult(
                card_id=top1_cid,
                base_name=top1_e["name"],
                style_name=top1_e["styleName"],
                is_evo=bool(top1_e["evolved"]),
                score=float(round(top1_sc, 4)),
                margin=float(round(margin, 4)),
                source="learned_cache",
                matched_hash=top1_e["file"],
            )
        return None

    def learn_from_click(
        self,
        crop_rgb: Optional[np.ndarray],
        card_id: int | str,
        name: str,
        *,
        kind: str = "follower",
        evolved: bool = False,
        ocr_text: str = "",
        style_name: str = "",
    ) -> bool:
        """
        将点击查询后确认身份的未知卡面裁切持久化到 learned_cache。
        返回 True 表示写入了新样本，False 表示无效裁剪或与已有同卡样本重复跳过。
        """
        if crop_rgb is None or getattr(crop_rgb, "size", 0) == 0:
            return False
        h, w = crop_rgb.shape[:2]
        if h < 24 or w < 24:
            return False
        if float(crop_rgb.std()) < 12.0:
            return False

        cid = str(card_id).strip()
        if not cid or cid == "0":
            return False

        crop_bgr = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2BGR)
        b64 = cv2.resize(crop_bgr, (64, 64), interpolation=cv2.INTER_AREA)
        e64 = _sobel_edge_u8(b64)

        existing_same = [e for e in self.learned_entries if e["cardId"] == cid and e["kind"] == kind]
        for ex in existing_same:
            if _ncc_64_pair(b64, e64, ex["bgr64"], ex["edge64"]) >= 0.90:
                return False

        self.learned_cache_dir.mkdir(parents=True, exist_ok=True)
        seq = len(existing_same) + 1
        fname = f"{cid}_{kind}_{seq}.png"
        fpath = self.learned_cache_dir / fname
        while fpath.exists():
            seq += 1
            fname = f"{cid}_{kind}_{seq}.png"
            fpath = self.learned_cache_dir / fname

        tmp_fd, tmp_name = tempfile.mkstemp(prefix="crop_", suffix=".png", dir=str(self.learned_cache_dir))
        os.close(tmp_fd)
        try:
            ok = cv2.imwrite(tmp_name, crop_bgr)
            if not ok:
                return False
            os.replace(tmp_name, fpath)
        finally:
            if os.path.exists(tmp_name):
                try:
                    os.remove(tmp_name)
                except OSError:
                    pass

        resolved_style = style_name.strip() or ocr_text.strip() or name
        self.learned_entries.append({
            "cardId": cid,
            "name": name,
            "styleName": resolved_style,
            "kind": kind,
            "evolved": bool(evolved),
            "file": fname,
            "bgr64": b64,
            "edge64": e64,
        })
        self._save_learned_index()
        return True

    def _sift_vote(self, crop_bgr: np.ndarray, kind_key: str) -> Dict[int, float]:
        if kind_key not in self._sift_des_torch_by_kind:
            return {}
        des_bank, owner_bank = self._sift_des_torch_by_kind[kind_key]
        if len(owner_bank) == 0:
            return {}

        ch, cw = crop_bgr.shape[:2]
        scale_up = 160.0 / max(1, ch)
        c_big = cv2.resize(crop_bgr, (max(16, int(round(cw * scale_up))), 160), interpolation=cv2.INTER_CUBIC)
        _kp_q, des_q = self.sift.detectAndCompute(cv2.cvtColor(c_big, cv2.COLOR_BGR2GRAY), None)
        if des_q is None or len(des_q) < 3:
            return {}

        dq = des_q / (np.linalg.norm(des_q, axis=1, keepdims=True) + 1e-8)
        dq_f32 = dq.astype(np.float32)

        k = min(8, len(owner_bank))
        if _HAS_TORCH and isinstance(des_bank, torch.Tensor):
            sim = torch.from_numpy(dq_f32) @ des_bank.T
            vals_t, inds_t = torch.topk(sim, k=k, dim=1)
            vals_np = vals_t.numpy()
            inds_np = inds_t.numpy()
        else:
            sim_np = dq_f32 @ des_bank.T
            part = np.argpartition(-sim_np, kth=k - 1, axis=1)[:, :k]
            row_idx = np.arange(sim_np.shape[0])[:, None]
            part_vals = sim_np[row_idx, part]
            order = np.argsort(-part_vals, axis=1)
            vals_np = np.take_along_axis(part_vals, order, axis=1)
            inds_np = np.take_along_axis(part, order, axis=1)

        votes: Dict[int, float] = {}
        card_ids = self.card_ids
        for qi in range(vals_np.shape[0]):
            c0 = float(vals_np[qi, 0])
            if c0 < 0.72:
                continue
            o0 = int(owner_bank[inds_np[qi, 0]])
            cid0 = card_ids[o0]
            c_other = 0.0
            for j in range(1, k):
                oj = int(owner_bank[inds_np[qi, j]])
                if card_ids[oj] != cid0:
                    c_other = float(vals_np[qi, j])
                    break
            d0 = float(np.sqrt(max(1e-6, 2.0 - 2.0 * c0)))
            d1 = float(np.sqrt(max(1e-6, 2.0 - 2.0 * c_other)))
            if d0 < 0.78 * d1:
                votes[o0] = votes.get(o0, 0.0) + 1.0
        return votes

    def _multiscale_ncc(self, crop_bgr: np.ndarray, cand_indices: Sequence[int]) -> Dict[int, float]:
        if not cand_indices:
            return {}
        ch, cw = crop_bgr.shape[:2]
        aspect = ch / max(1.0, float(cw))
        scaled_queries: List[Tuple[np.ndarray, np.ndarray]] = []
        for tw in (42, 54, 66, 78):
            th = int(round(tw * aspect))
            if tw >= 94 or th >= 94 or tw < 16 or th < 16:
                continue
            q_b = cv2.resize(crop_bgr, (tw, th), interpolation=cv2.INTER_AREA)
            q_e = _sobel_edge_u8(q_b)
            scaled_queries.append((q_b, q_e))
        if not scaled_queries:
            q_b = cv2.resize(crop_bgr, (56, 56), interpolation=cv2.INTER_AREA)
            scaled_queries.append((q_b, _sobel_edge_u8(q_b)))

        scores: Dict[int, float] = {}
        for idx in cand_indices:
            rb = self.refs_bgr[idx]
            re_img = self.refs_edge[idx]
            best = 0.0
            for q_b, q_e in scaled_queries:
                res_b = cv2.matchTemplate(rb, q_b, cv2.TM_CCOEFF_NORMED)
                res_e = cv2.matchTemplate(re_img, q_e, cv2.TM_CCOEFF_NORMED)
                comb = 0.70 * res_b + 0.30 * res_e
                _, mx, _, _ = cv2.minMaxLoc(comb)
                if mx > best:
                    best = float(mx)
            scores[idx] = best
        return scores

    def match_art(
        self,
        crop_rgb: Optional[np.ndarray],
        *,
        kind: Optional[str] = None,
        prefer_deck_ids: Optional[Sequence[str]] = None,
        allowed_classes: Optional[Sequence[str]] = None,
        min_score: float = 0.56,
        min_margin: float = 0.035,
    ) -> Optional[ArtMatchResult]:
        """
        匹配裁切立绘与学习缓存/官方全卡图库。
        先查 learned_cache，再走 SIFT + 粗筛粗选 Top-64 + 多尺度 BGR/Edge NCC 精排。
        支持通过 allowed_classes 过滤跨职业误匹配。
        """
        if crop_rgb is None or getattr(crop_rgb, "size", 0) == 0:
            return None
        if crop_rgb.shape[0] < 16 or crop_rgb.shape[1] < 16:
            return None

        crop_bgr = cv2.cvtColor(crop_rgb, cv2.COLOR_RGB2BGR)
        allowed_cls_set = set(str(x) for x in allowed_classes) if allowed_classes else None

        # 1. 优先查点击学习缓存
        cached = self._match_learned_cache(crop_bgr, kind, allowed_cls_set=allowed_cls_set)
        if cached is not None:
            return cached

        if not self.metas:
            return None

        kind_key = kind if kind in ("follower", "amulet", "spell") else "all"
        raw_pool = self._type_indices.get(kind_key, self._type_indices["all"])
        if allowed_cls_set and self._cls_by_cid:
            filtered = [
                int(idx) for idx in raw_pool
                if (not self._cls_by_cid.get(str(self.card_ids[idx]))) or (self._cls_by_cid.get(str(self.card_ids[idx])) in allowed_cls_set)
            ]
            pool_indices = np.array(filtered, dtype=np.int32)
        else:
            pool_indices = raw_pool
        if len(pool_indices) == 0:
            return None

        prefer_set = set(str(x) for x in (prefer_deck_ids or []))

        # 2A. 粗筛 Top-48（颜色+纹理全局向量）
        q_coarse = _extract_coarse_vec(crop_bgr)
        pool_coarse = self.coarse_feats[pool_indices]
        coarse_sims = pool_coarse @ q_coarse
        top_k = min(48, len(pool_indices))
        top_pos = np.argpartition(-coarse_sims, kth=top_k - 1)[:top_k]
        coarse_cands = [int(pool_indices[p]) for p in top_pos]

        # 2B. SIFT 局部特征投票（对遮挡与半身放大裁切极其鲁棒）
        sift_votes = self._sift_vote(crop_bgr, kind_key)
        if allowed_cls_set and self._cls_by_cid:
            sift_votes = {
                idx: v for idx, v in sift_votes.items()
                if (not self._cls_by_cid.get(str(self.card_ids[idx]))) or (self._cls_by_cid.get(str(self.card_ids[idx])) in allowed_cls_set)
            }
        sift_top = [idx for idx, _v in sorted(sift_votes.items(), key=lambda x: x[1], reverse=True)[:24]]

        cand_set: List[int] = []
        seen_idx = set()
        for idx in sift_top + coarse_cands:
            if idx not in seen_idx:
                seen_idx.add(idx)
                cand_set.append(idx)
            if len(cand_set) >= 64:
                break

        # 2C. 多尺度 NCC 精排
        ncc_scores = self._multiscale_ncc(crop_bgr, cand_set)

        # 按 card_id 聚合最优分数（同卡经典/异画/进化不互相竞争 margin）
        by_cid: Dict[str, Tuple[float, float, float, int]] = {}
        for idx in cand_set:
            meta = self.metas[idx]
            cid = meta["cardId"]
            v_sift = float(sift_votes.get(idx, 0.0))
            v_ncc = float(ncc_scores.get(idx, 0.0))
            bonus = 0.02 if cid in prefer_set else 0.0

            # SIFT 共识得分映射（命中 >=3 个独立关键点即可快速锚定）
            sift_mapped = (0.45 + min(0.50, 0.08 * v_sift)) if v_sift >= 2.0 else (0.15 * v_sift)
            combined = max(v_ncc, 0.65 * sift_mapped + 0.35 * max(0.0, v_ncc)) + bonus

            prev = by_cid.get(cid)
            if prev is None or (combined, v_sift, v_ncc) > (prev[0], prev[1], prev[2]):
                by_cid[cid] = (combined, v_sift, v_ncc, idx)

        if not by_cid:
            return None

        ranked = sorted(by_cid.items(), key=lambda x: (x[1][0], x[1][1], x[1][2]), reverse=True)
        top1_cid, (top1_comb, top1_sift, top1_ncc, top1_idx) = ranked[0]
        if len(ranked) > 1:
            top2_comb, top2_sift, top2_ncc, _ = ranked[1][1]
        else:
            top2_comb, top2_sift, top2_ncc = 0.0, 0.0, 0.0

        margin_comb = top1_comb - top2_comb
        sift_strong = (top1_sift >= 3.0 and (top1_sift - top2_sift) >= 2.0)
        ncc_strong = (top1_ncc >= 0.72) or (top1_ncc >= min_score and (top1_ncc - top2_ncc) >= min_margin)
        comb_strong = (top1_comb >= min_score and margin_comb >= min_margin)

        if sift_strong or ncc_strong or comb_strong:
            meta = self.metas[top1_idx]
            best_score = max(top1_comb, top1_ncc)
            best_margin = max(margin_comb, top1_ncc - top2_ncc) if ncc_strong else margin_comb
            return ArtMatchResult(
                card_id=top1_cid,
                base_name=meta["baseName"],
                style_name=meta["styleName"],
                is_evo=bool(meta["isEvo"]),
                score=float(round(min(1.0, best_score), 4)),
                margin=float(round(max(0.0, best_margin), 4)),
                source="official_art",
                matched_hash=meta["hash"],
            )
        return None

    def scan_board_learned_amulets(
        self,
        img_rgb: np.ndarray,
        bx0: int,
        by0: int,
        bx1: int,
        by1: int,
        vh: int,
        *,
        existing_cxs: Sequence[float] = (),
        allowed_classes: Optional[Sequence[str]] = None,
        min_score: float = 0.62,
    ) -> List[Dict[str, Any]]:
        """
        用 learned_cache 中已学习的入场后护符实机图，直接对棋盘护符行滑窗模板匹配：
        对无法从官网扫图或被弱光/缺数字遮挡的衍生护符（如『神域的物证』『魔女的炼金炉』）实现秒级高精度定位。
        """
        if img_rgb is None or getattr(img_rgb, "size", 0) == 0 or vh <= 0:
            return []
        if not self.learned_entries or bx1 <= bx0 or by1 <= by0:
            return []

        allowed_cls_set = set(str(x) for x in allowed_classes) if allowed_classes else None
        cand_entries: List[Dict[str, Any]] = []
        for entry in self.learned_entries:
            if entry.get("kind") != "amulet":
                continue
            cid = str(entry.get("cardId") or "")
            if allowed_cls_set and self._cls_by_cid:
                c_cls = self._cls_by_cid.get(cid)
                if c_cls and c_cls not in allowed_cls_set:
                    continue
            cand_entries.append(entry)
        if not cand_entries:
            return []

        ih, _iw = img_rgb.shape[:2]
        slot_cy = by0 + (by1 - by0) * 0.50
        band_y0 = max(0, int(round(slot_cy - 0.088 * vh)))
        band_y1 = min(ih, int(round(slot_cy + 0.048 * vh)))
        if band_y1 <= band_y0:
            return []

        band_bgr = cv2.cvtColor(img_rgb[band_y0:band_y1, bx0:bx1], cv2.COLOR_RGB2BGR)
        bh, bw = band_bgr.shape[:2]
        if bw < 32 or bh < 32:
            return []

        tw = max(16.0, 0.096 * vh)
        th = max(16.0, 0.104 * vh)
        scale_x = 64.0 / tw
        scale_y = 64.0 / th
        band_w_s = int(round(bw * scale_x))
        band_h_s = int(round(bh * scale_y))
        if band_w_s < 64 or band_h_s < 64:
            return []

        interp = cv2.INTER_AREA if scale_x < 1.0 else cv2.INTER_LINEAR
        band_bgr_s = cv2.resize(band_bgr, (band_w_s, band_h_s), interpolation=interp)
        band_edge = _sobel_edge_u8(band_bgr_s)

        nms_x_s = max(16, int(round(0.095 * vh * scale_x)))
        min_gap_x = 0.095 * vh

        raw_cands: List[Dict[str, Any]] = []
        for entry in cand_entries:
            tpl_b = entry["bgr64"]
            tpl_e = entry["edge64"]
            rb = cv2.matchTemplate(band_bgr_s, tpl_b, cv2.TM_CCOEFF_NORMED)
            re_ = cv2.matchTemplate(band_edge, tpl_e, cv2.TM_CCOEFF_NORMED)
            comb = 0.70 * rb + 0.30 * re_
            work = comb.copy()
            for _ in range(3):
                _, mx, _, loc = cv2.minMaxLoc(work)
                if mx < min_score:
                    break
                cand_cx = round(bx0 + (loc[0] + 32.0) / scale_x, 1)
                raw_cands.append({
                    "cx": cand_cx,
                    "cardId": entry["cardId"],
                    "name": entry["name"],
                    "styleName": entry.get("styleName") or entry["name"],
                    "score": float(round(min(1.0, mx), 4)),
                    "matchedHash": entry["file"],
                })
                x_clear0 = max(0, loc[0] - nms_x_s)
                x_clear1 = min(work.shape[1], loc[0] + nms_x_s + 1)
                work[:, x_clear0:x_clear1] = -1.0

        if not raw_cands:
            return []

        raw_cands.sort(key=lambda d: d["score"], reverse=True)
        existing_list = [float(x) for x in existing_cxs]
        accepted: List[Dict[str, Any]] = []
        for c in raw_cands:
            cx_f = float(c["cx"])
            if any(abs(cx_f - ex) < min_gap_x for ex in existing_list):
                continue
            if any(abs(cx_f - float(ac["cx"])) < min_gap_x for ac in accepted):
                continue
            accepted.append(c)
        return accepted
