# -*- coding: utf-8 -*-
"""
Python 视觉感知 + ViGEmBus 虚拟手柄宿主进程（stdin/stdout JSON Lines 协议）。
严格遵循 docs/adapter-contract.md 第 7 节契约：
  stdin  -> {"cmd": "state"} | {"cmd": "do", "action": {...}} | {"cmd": "ping"} | {"cmd": "quit"}
  stdout <- {"type": "state", "ok": true, "data": {...}} | {"type": "do", "ok": true|false, "note": "..."}

安全保护：
- 只读键盘检测 F12 (VK_F12=0x7B)：随时按下 F12 立即中止当前自动操作并返回 ok=false(emergency_stop)。
- 所有手柄选牌/出牌操作通过左上角详情框读到的 focusedCard.cardId 做视觉闭环确认，防止掉键误操作。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time
import traceback
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image
import cv2
import numpy as np

try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

from window_capture import ScreenCapturer, bring_window_to_front, compute_all_rois, crop_roi, user32
from state_reader import SVWBStateReader
from gamepad_driver import create_gamepad, NativeViGEmX360, GamepadCursorServo
from mouse_driver import HumanMouseDriver

try:
    from art_matcher import extract_board_art_crop, extract_hand_art_crop
except Exception:
    extract_board_art_crop = None
    extract_hand_art_crop = None

# 【启动】后会自毁/消灭离场的护符 ID：离场后绝不向 activated_amulets_this_turn 写入坐标，
# 防止场上第 2 张同名护符（如双「神域的物证 90001210」）重排居中后落入原坐标容差而被误标已启动。
SELF_VANISH_ACTIVATE_IDS = frozenset({
    10001210, 10002210, 10112210, 10113210, 10152210, 10162220, 10163220, 10242210,
    10261210, 10271210, 10312210, 10322210, 10352210, 10461210, 10462210, 10463210,
    10562210, 10563210, 10761210, 10762210, 10763210, 10963210, 11003210, 90001210,
})

# 进化/超进化重放【模式】入场曲、必然弹出模式选择窗口的随从卡 ID（兜底等待用）
REPLAY_MODE_EVOLVE_IDS = frozenset({10733110})

# 超进化时选择己方随从并赋予【疾驰】的随从卡 ID（久苑 / 杰鲁 / 萝拉 / 元素支配者）
STORM_GRANT_SUPER_EVOLVE_IDS = frozenset({10134110, 10142130, 10253110, 10533110})

VK_F12 = 0x7B
AUTO_PLAY_LOGS = ROOT / "logs" / "auto_play"
EMERGENCY_FLAG_FILE = AUTO_PLAY_LOGS / "emergency_stop.flag"


def emergency_stop_pressed() -> bool:
    if EMERGENCY_FLAG_FILE.exists():
        return True
    # 同时检测最高位(当前按下 0x8000)与最低位(自上次轮询以来被按过 0x0001)，短按 F12 绝不漏检
    return bool(user32.GetAsyncKeyState(VK_F12) & 0x8001)


class LiveBridgeHost:
    def __init__(
        self,
        title_keyword: Optional[str] = None,
        hwnd: Optional[int] = None,
        dry_input: bool = False,
        prefer_deck_ids: Optional[List[str]] = None,
        backend: str = "mouse",
    ):
        self.cap = ScreenCapturer(title_keyword=title_keyword, hwnd=hwnd)
        self.reader = SVWBStateReader(ROOT / "data" / "cards" / "sv-cards.json")
        self.dry_input = dry_input
        self.backend = (backend or "mouse").lower()
        self.prefer_deck_ids = prefer_deck_ids or []
        self.gp: Optional[NativeViGEmX360] = None
        self.servo: Optional[GamepadCursorServo] = None
        self.mouse: Optional[HumanMouseDriver] = None
        if not dry_input:
            if self.backend == "gamepad":
                self.gp = create_gamepad()
                self.servo = GamepadCursorServo(self.gp)
            else:
                self.mouse = HumanMouseDriver(stop_check=emergency_stop_pressed)
        self.turn_counter = 1
        self.seen_my_first_turn: bool = False
        self.last_active = None
        self.last_parsed: Optional[Dict[str, Any]] = None
        self.last_parsed_ts: float = 0.0
        self.last_full_ocr_ts: float = 0.0
        self.last_opp_frame_luma: Optional[float] = None
        self.hand_currently_expanded: bool = False
        self.evo_btn_ratio_cache: Dict[str, Tuple[float, float]] = {}
        self.played_by_opponent: List[str] = []
        self.evolved_this_turn: bool = False
        self.acted_this_turn: bool = False
        self.just_ended_turn: bool = False
        self.attacked_sigs_this_turn: List[Tuple[float, int]] = []  # [(cx, atk)] 本回合已攻击过的己方随从
        self.activated_amulets_this_turn: List[Tuple[float, int]] = []  # [(cx, cardId)] 本回合已启动过的己方护符
        self.activated_amulet_ids_this_turn: set[int] = set()
        self.activated_tribes_this_turn: List[str] = []  # 供 core/dynamic.js activatedTribe 门控（如解谜旋律打3）
        # 场上实体身份追踪缓存（靠打牌记录 + 左键单击新卡详情栏获取真实 cardId，跨帧继承避免重复点击）
        self.board_cache: Dict[str, List[Dict[str, Any]]] = {"me": [], "opponent": []}
        self.last_board_count: Dict[str, int] = {"me": 0, "opponent": 0}
        self.board_relocate_needed: bool = False
        self.last_play_card_ts: float = 0.0
        self.evolved_unit_cid_this_turn: int = 0
        self.evolved_unit_mode_this_turn: str = ""
        self.recent_played_cards: List[Dict[str, Any]] = []
        self.expected_my_followers_min: int = 0
        self.expected_my_followers_deadline: float = 0.0
        self.expected_my_amulets_min: int = 0
        self.expected_my_amulets_deadline: float = 0.0
        self.expected_board_min_wait_until: float = 0.0
        self.inspect_fail_cooldown: Dict[str, float] = {}
        # 双方纹章区槽位身份缓存（仅全新占槽时点查 1 次，绝不因呼吸光效反复点击！）
        self.emblem_roi_prev: Dict[str, Optional[np.ndarray]] = {"me": None, "opponent": None}
        self.emblem_cache: Dict[str, Dict[int, Dict[str, Any]]] = {"me": {}, "opponent": {}}
        # 我方手牌全生命周期账本（换牌保留 -> 抽牌追加 -> 遮挡/未知槽悬停左上高清详情框补全 -> 出牌移除）
        self.known_hand: List[Dict[str, Any]] = []
        self.hand_needs_full_refresh: bool = True
        self._last_expanded_arr: Optional[np.ndarray] = None
        # 数值防瞬跳可信锚点 + 回合切换抽牌等待标记
        self.last_valid_my_hp: int = 20
        self.last_valid_op_hp: int = 20
        self.last_valid_max_pp: int = 0
        self.last_valid_my_pp: int = 0
        self.last_valid_my_ep: int = 0
        self.last_valid_my_sep: int = 0
        self.last_play_expected_min_pp: int = 0
        self.last_play_pp_deadline: float = 0.0
        self._awaiting_draw_settle: bool = False
        self._dark_blue_stall_frames: int = 0
        self._zero_hand_streak: int = 0

    def _reset_match_memory(self, keep_hand: bool = False) -> None:
        self.turn_counter = 1
        self.seen_my_first_turn = False
        self.last_active = None
        self.last_opp_frame_luma = None
        self.hand_currently_expanded = False
        self.evolved_this_turn = False
        self.acted_this_turn = False
        self.just_ended_turn = False
        self.attacked_sigs_this_turn.clear()
        self.activated_amulets_this_turn.clear()
        self.activated_amulet_ids_this_turn.clear()
        self.activated_tribes_this_turn.clear()
        self.played_by_opponent.clear()
        self.board_cache = {"me": [], "opponent": []}
        self.last_board_count = {"me": 0, "opponent": 0}
        self.board_relocate_needed = False
        self.last_play_card_ts = 0.0
        self.evolved_unit_cid_this_turn = 0
        self.evolved_unit_mode_this_turn = ""
        self.recent_played_cards.clear()
        self.expected_my_followers_min = 0
        self.expected_my_followers_deadline = 0.0
        self.expected_my_amulets_min = 0
        self.expected_my_amulets_deadline = 0.0
        self.expected_board_min_wait_until = 0.0
        self.inspect_fail_cooldown.clear()
        self.emblem_roi_prev = {"me": None, "opponent": None}
        self.emblem_cache = {"me": {}, "opponent": {}}
        self.last_valid_my_hp = 20
        self.last_valid_op_hp = 20
        self.last_valid_max_pp = 0
        self.last_valid_my_pp = 0
        self.last_valid_my_ep = 0
        self.last_valid_my_sep = 0
        self.last_play_expected_min_pp = 0
        self.last_play_pp_deadline = 0.0
        self._awaiting_draw_settle = False
        self._dark_blue_stall_frames = 0
        self._zero_hand_streak = 0
        if not keep_hand:
            self.known_hand.clear()
            self.hand_needs_full_refresh = True
        self.tracker_synced_this_frame = False
        self.tracker_cur_model = ""
        self.tracker_last_turn = 0
        self.tracker_last_seq = 0

    def _read_latest_tracker_record(self, max_age_sec: float = 180.0) -> Optional[Dict[str, Any]]:
        """读取 battle_tracker.py 产生的最新一条 JSONL 日志记录（<1ms），超时则视为离线。"""
        collect_dir = ROOT / "logs" / "collect"
        if not collect_dir.exists():
            return None
        files = sorted(collect_dir.glob("frida_battle*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not files:
            return None
        latest = files[0]
        try:
            with latest.open("rb") as fh:
                fh.seek(0, 2)
                sz = fh.tell()
                if sz <= 0:
                    return None
                fh.seek(max(0, sz - 32768))
                chunk = fh.read().decode("utf-8", errors="ignore")
            for ln in reversed(chunk.splitlines()):
                s = ln.strip()
                if not s:
                    continue
                rec = json.loads(s)
                st = rec.get("state") or {}
                ts_v = float(st.get("ts") or 0.0)
                if max_age_sec > 0 and ts_v > 0 and (time.time() - ts_v) > max_age_sec:
                    return None
                if isinstance(st.get("players"), list) and len(st["players"]) >= 2:
                    bm = str(st.get("battle_model") or "")
                    trn = int(st.get("turn_no") or 0)
                    sq = int(rec.get("seq") or 0)
                    prev_m = getattr(self, "tracker_cur_model", "")
                    prev_t = int(getattr(self, "tracker_last_turn", 0) or 0)
                    prev_s = int(getattr(self, "tracker_last_seq", 0) or 0)
                    prev_ts = float(getattr(self, "tracker_last_ts", 0.0) or 0.0)
                    # 防闪回旧帧：同一局 BattleModel 下禁止回合倒退或同回合 seq 倒退（若时间戳明显更新且 turn<=1/seq<=3 则视为新局重置）
                    is_fresh_restart = (ts_v > prev_ts + 1.0) and (trn <= 1 or sq <= 3)
                    if prev_m and bm == prev_m and trn > 0 and prev_t > 0 and not is_fresh_restart:
                        if trn < prev_t or (trn == prev_t and sq < prev_s):
                            return None
                    self.tracker_last_ts = ts_v
                    return rec
                return None
        except Exception:
            return None
        return None

    def _apply_tracker_to_parsed(self, parsed: Dict[str, Any], vw: int, vh: int) -> bool:
        """使用 battle_tracker 最新日志的精确内存状态对齐手牌、场面、PP/EP/SEP 与合法操作集。"""
        rec = self._read_latest_tracker_record(max_age_sec=180.0)
        if not rec:
            self.tracker_synced_this_frame = False
            return False
        st = rec["state"]
        players = st["players"]
        p0, p1 = players[0], players[1]
        lg = st.get("legal") or {}
        if int(p0.get("life") or 0) <= 0 and int(p1.get("life") or 0) <= 0:
            self.tracker_synced_this_frame = False
            return False

        parsed["activePlayer"] = "me" if (st.get("is_ally_turn") and not st.get("is_turn_ended")) else "opponent"
        parsed["mySeat"] = "first" if p0.get("is_first_side") else "second"
        parsed["trackerSeq"] = int(rec.get("seq") or 0)
        parsed["trackerTurn"] = int(st.get("turn_no") or 0)
        parsed["trackerLegal"] = lg
        parsed["trackerCandidates"] = rec.get("candidates") or []

        bm_now = str(st.get("battle_model") or "")
        trn_now = int(st.get("turn_no") or 0)
        sq_now = int(rec.get("seq") or 0)
        prev_trn = int(getattr(self, "tracker_last_turn", 0) or 0)
        if "is_evolved_this_turn" in p0:
            self.evolved_this_turn = bool(p0.get("is_evolved_this_turn"))
        elif trn_now > prev_trn or (bm_now and bm_now != getattr(self, "tracker_cur_model", "")):
            # 跨越回合或换局时强制重置进化标记，杜绝上回合 evolvedThisTurn 残留带入新回合
            self.evolved_this_turn = False
            self.evolved_unit_cid_this_turn = 0
            self.evolved_unit_mode_this_turn = ""
        if parsed["activePlayer"] == "me" and ((lg.get("evolve") or []) or (lg.get("super_evolve") or [])):
            # 服务端合法动作集明确允许进化/超进化时，当前绝未用过进化权
            self.evolved_this_turn = False
        self.tracker_cur_model = bm_now
        self.tracker_last_turn = trn_now
        self.tracker_last_seq = sq_now

        def _fill_player(dst: Dict[str, Any], src: Dict[str, Any], is_me: bool, vis_slots: List[Dict[str, Any]]) -> None:
            dst["health"] = int(src.get("life") or 0)
            dst["maxHealth"] = int(src.get("max_life") or 20)
            dst["resource"] = int(src.get("pp") or 0)
            dst["maxResource"] = int(src.get("max_pp") or 0)
            dst["epRemaining"] = int(src.get("ep") or 0)
            dst["sepRemaining"] = int(src.get("sep") or 0)
            dst["deckCount"] = int(src.get("deck_count") or 0)
            dst["cemeteryCount"] = int(src.get("cemetery") or 0)
            raw_hand = src.get("hand") or []
            dst["handCount"] = len(raw_hand)
            if is_me:
                slot_xs = self._expanded_hand_slot_xs(len(raw_hand), vw, vh)
                new_hand: List[Dict[str, Any]] = []
                for idx_h, hc in enumerate(raw_hand):
                    cid_s = str(hc.get("card_id") or "")
                    entry = self.reader.matcher.by_id.get(cid_s) if cid_s else None
                    cx_h = slot_xs[idx_h] if idx_h < len(slot_xs) else vw * 0.5
                    new_hand.append({
                        "cardId": cid_s,
                        "name": entry.name if entry else (hc.get("name") or cid_s),
                        "ocrText": entry.name if entry else (hc.get("name") or cid_s),
                        "confidence": 1.0,
                        "cost": int(hc.get("cost") or 0),
                        "originalCost": int(entry.cost if entry else (hc.get("cost") or 0)),
                        "type": entry.card_type if entry else ("spell" if int(hc.get("card_type") or 0) == 4 else "follower"),
                        "cls": entry.cls if entry else "巫师",
                        "attack": int(hc.get("atk") or 0),
                        "health": int(hc.get("life") or 0),
                        "tribe": list(entry.tribe) if entry else [],
                        "keywords": list(entry.keywords) if entry else [],
                        "_uid": int(hc.get("unique_id") or 0),
                        "_cx": cx_h,
                        "_cy": round(vh * 0.905, 1),
                        "_cx_hc": len(raw_hand),
                        "_verified": True,
                    })
                dst["hand"] = new_hand
                self.known_hand = [dict(c) for c in new_hand]
                self.hand_needs_full_refresh = False

            raw_field = src.get("field") or []
            total_f = len(raw_field)
            step_x = 0.215 * vh
            cy_side = vh * (0.555 if is_me else 0.320)
            evolve_set = set(lg.get("evolve") or [])
            super_set = set(lg.get("super_evolve") or [])
            act_set = set(lg.get("activation_field") or [])
            act_ex_set = set(lg.get("activation_with_ex_pp") or [])
            atk_leader_set = set(lg.get("attack_leader") or [])
            atk_targets = lg.get("attack_targets") or {}
            attacked_set = set(lg.get("attacked") or [])
            new_slots: List[Dict[str, Any]] = []
            parsed_items: List[Dict[str, Any]] = []
            for fi, fc in enumerate(raw_field):
                uid_f = int(fc.get("unique_id") or 0)
                cid_f = int(fc.get("card_id") or 0)
                entry_f = self.reader.matcher.by_id.get(str(cid_f)) if cid_f > 0 else None
                ctype_num = int(fc.get("card_type") or 0)
                is_amulet = bool(
                    (entry_f and entry_f.card_type == "amulet")
                    or bool(fc.get("is_earth_sigil"))
                    or ctype_num in (2, 3)
                )
                kind_f = "amulet" if is_amulet else "follower"
                formula_cx = vw * 0.5 + (fi - (total_f - 1) * 0.5) * step_x
                parsed_items.append({
                    "fi": fi,
                    "fc": fc,
                    "uid_f": uid_f,
                    "cid_f": cid_f,
                    "entry_f": entry_f,
                    "is_amulet": is_amulet,
                    "kind_f": kind_f,
                    "formula_cx": formula_cx,
                    "cx_use": formula_cx,
                    "cy_use": cy_side,
                })

            # 屏幕视觉顺序(左->右)可能与内存 FieldCards 数组顺序不同：优先按 cardId + 攻血/蓄积 1对1 绑定真实屏幕坐标
            used_vis: set[int] = set()
            for it in parsed_items:
                fc = it["fc"]
                best_vi = -1
                best_key: Tuple[int, float] = (0, -9999.0)
                for vi, vs in enumerate(vis_slots):
                    if vi in used_vis or vs.get("kind") != it["kind_f"] or vs.get("_cx") is None:
                        continue
                    score_v = 0
                    vcid = int(vs.get("cardId") or 0)
                    if it["cid_f"] > 0 and vcid == it["cid_f"]:
                        score_v += 100
                    if not it["is_amulet"]:
                        vatk = int(vs.get("attack") if vs.get("attack") is not None else -1)
                        vhp = int(vs.get("health") if vs.get("health") is not None else -1)
                        fatk = int(fc.get("atk") or 0)
                        fhp = int(fc.get("life") or 0)
                        if vatk == fatk and vhp == fhp:
                            score_v += 50
                        elif vatk == fatk or vhp == fhp:
                            score_v += 15
                    else:
                        if int(vs.get("stack") or 1) == max(1, int(fc.get("stack") or 1)):
                            score_v += 20
                    if score_v >= 15:
                        dist_pen = -abs(float(vs["_cx"]) - it["formula_cx"]) / max(1.0, vh)
                        cand_key = (score_v, dist_pen)
                        if cand_key > best_key:
                            best_key = cand_key
                            best_vi = vi
                if best_vi >= 0:
                    used_vis.add(best_vi)
                    it["cx_use"] = float(vis_slots[best_vi]["_cx"])
                    it["cy_use"] = float(vis_slots[best_vi].get("_cy") or cy_side)
                    it["matched_vis"] = True

            for it in parsed_items:
                if it.get("matched_vis"):
                    continue
                for vi, vs in enumerate(vis_slots):
                    if vi in used_vis or vs.get("kind") != it["kind_f"] or vs.get("_cx") is None:
                        continue
                    if abs(float(vs["_cx"]) - it["formula_cx"]) <= 0.065 * vh:
                        used_vis.add(vi)
                        it["cx_use"] = float(vs["_cx"])
                        it["cy_use"] = float(vs.get("_cy") or cy_side)
                        break

            for it in parsed_items:
                fc = it["fc"]
                uid_f = it["uid_f"]
                cid_f = it["cid_f"]
                entry_f = it["entry_f"]
                is_amulet = it["is_amulet"]
                kind_f = it["kind_f"]
                cx_use = it["cx_use"]
                cy_use = it["cy_use"]
                kws: List[str] = list(entry_f.keywords) if entry_f else []
                for flag_k, kw_nm in (
                    ("has_guard", "守护"), ("has_drain", "虹吸"), ("has_killer", "毁灭"),
                    ("has_sneak", "潜行"), ("has_last_word", "谢幕曲"), ("is_earth_sigil", "土之印"),
                ):
                    if fc.get(flag_k) and kw_nm not in kws:
                        kws.append(kw_nm)
                evo_st = int(fc.get("evolve_state") or 0)
                can_atk = (uid_f in atk_leader_set) or bool(atk_targets.get(str(uid_f)))
                slot_obj = {
                    "uid": uid_f,
                    "kind": kind_f,
                    "cardId": cid_f,
                    "name": entry_f.name if entry_f else (fc.get("name") or f"卡#{cid_f}"),
                    "attack": int(fc.get("atk") or 0),
                    "health": int(fc.get("life") or 0),
                    "maxHealth": int(fc.get("max_life") or fc.get("life") or 0),
                    "stack": max(1, int(fc.get("stack") or 1)),
                    "countdown": int(fc.get("countdown") or 0),
                    "evolved": evo_st >= 1,
                    "superEvolved": evo_st >= 2,
                    "evolvedThisTurnUnit": False,
                    "keywords": kws,
                    "canActivate": (uid_f in act_set) or (uid_f in act_ex_set),
                    "hasActivatedThisTurn": is_me and is_amulet and (uid_f not in act_set) and (uid_f not in act_ex_set),
                    "canAttack": can_atk,
                    "canAttackLeader": (uid_f in atk_leader_set),
                    "hasAttackedThisTurn": (uid_f in attacked_set),
                    "canEvolve": (uid_f in evolve_set),
                    "canSuperEvolve": (uid_f in super_set),
                    "trackerLegal": True,
                    "bornTurn": max(1, self.turn_counter - 1) if (uid_f in atk_leader_set) else self.turn_counter,
                    "verifiedAmulet": is_amulet,
                    "needsInspect": False,
                    "missedFrames": 0,
                    "cx": round(cx_use, 1),
                    "cy": round(cy_use, 1),
                    "_cx": round(cx_use, 1),
                    "_cy": round(cy_use, 1),
                }
                new_slots.append(slot_obj)
            dst["boardSlots"] = new_slots
            side_key = "me" if is_me else "opponent"
            self.board_cache[side_key] = [dict(x) for x in new_slots]

        _fill_player(parsed["me"], p0, True, (parsed["me"] or {}).get("boardSlots") or [])
        _fill_player(parsed["opponent"], p1, False, (parsed["opponent"] or {}).get("boardSlots") or [])

        # 对齐双方纹章 (Crests + ExtraCrests)
        for side_key, p_src in (("me", p0), ("opponent", p1)):
            raw_crests = list(p_src.get("crests") or []) + list(p_src.get("extra_crests") or [])
            new_embs: Dict[int, Dict[str, Any]] = {}
            for cidx, cr in enumerate(raw_crests):
                cr_cid = int(cr.get("card_id") or 0)
                base_cid = (cr_cid // 10) * 10
                entry_cr = self.reader.matcher.by_id.get(str(cr_cid)) or self.reader.matcher.by_id.get(str(base_cid))
                grant_cid = int(entry_cr.card_id) if entry_cr else (base_cid if base_cid > 0 else cr_cid)
                cr_name = entry_cr.name if entry_cr else (cr.get("name") or f"纹章#{cr_cid}")
                cd_val = int(cr.get("countdown") or 0)
                rio = int(cr.get("run_in_order_count") if cr.get("run_in_order_count") is not None else -1)
                new_embs[cidx] = {
                    "slot": cidx,
                    "uid": int(cr.get("unique_id") or 0),
                    "name": cr_name,
                    "cardId": cr_cid,
                    "grantCardId": grant_cid,
                    "countdown": cd_val if cd_val > 0 else None,
                    "unfired": list(range(rio)) if rio > 0 else [],
                }
            self.emblem_cache[side_key] = new_embs

        if "extra_pp" in p0 or "extra_pp_state" in p0:
            ex_state = int(p0.get("extra_pp_state") or 0)
            ex_val = int(p0.get("extra_pp") or 0)
            ex_used = (
                bool(p0.get("is_used_extra_pp_this_turn"))
                or (ex_state > 0)
                or (int(p0.get("pp") or 0) > int(p0.get("max_pp") or 0))
            )
            ex_avail = (not ex_used) and (
                ex_val > 0
                or bool(lg.get("play_with_ex_pp") or [])
                or bool(lg.get("activation_with_ex_pp") or [])
            )
            parsed["me"]["extraPpUsedThisTurn"] = ex_used
            parsed["me"]["extraPpAvailable"] = ex_avail
        elif parsed["activePlayer"] == "me" and ((lg.get("play_with_ex_pp") or []) or (lg.get("activation_with_ex_pp") or [])):
            parsed["me"]["extraPpAvailable"] = True
            parsed["me"]["extraPpUsedThisTurn"] = False
        self.tracker_synced_this_frame = True
        return True

    @staticmethod
    def _tracker_snap_tuple(rec: Dict[str, Any]) -> Tuple[Any, ...]:
        """提取可用于动作生效判定的轻量场面快照：手牌/场上随从与护符/纹章/血量/PP/EP/墓地/已攻。"""
        st = rec.get("state") or {}
        players = st.get("players") or [{}, {}]
        p0 = players[0] if len(players) > 0 else {}
        p1 = players[1] if len(players) > 1 else {}
        lg = st.get("legal") or {}

        def _player_sig(p: Dict[str, Any]) -> Tuple[Any, ...]:
            hand_sig = tuple(int(h.get("unique_id") or 0) for h in (p.get("hand") or []))
            field_sig = tuple(
                (
                    int(f.get("unique_id") or 0),
                    int(f.get("atk") or 0),
                    int(f.get("life") or 0),
                    int(f.get("evolve_state") or 0),
                    int(f.get("stack") or 0),
                    int(f.get("countdown") or 0),
                )
                for f in (p.get("field") or [])
            )
            crest_sig = tuple(
                (
                    int(c.get("card_id") or 0),
                    int(c.get("countdown") or 0),
                    int(c.get("run_in_order_count") or 0),
                )
                for c in (list(p.get("crests") or []) + list(p.get("extra_crests") or []))
            )
            return (
                int(p.get("life") or 0),
                int(p.get("pp") or 0),
                int(p.get("ep") or 0),
                int(p.get("sep") or 0),
                int(p.get("cemetery") or 0),
                int(p.get("play_count") or 0),
                len(p.get("hand") or []),
                hand_sig,
                field_sig,
                crest_sig,
            )

        return (
            _player_sig(p0),
            _player_sig(p1),
            tuple(sorted(int(x) for x in (lg.get("attacked") or []))),
            tuple(sorted(int(x) for x in (lg.get("activation_field") or []))),
        )

    def _wait_tracker_confirm(
        self,
        rec_before: Optional[Dict[str, Any]],
        check_fn: Any,
        timeout_sec: float = 1.8,
        poll_sec: float = 0.04,
    ) -> Tuple[bool, Optional[Dict[str, Any]]]:
        """根据 battle_tracker 场面状态变化校验动作是否真正生效。"""
        if rec_before is None:
            return True, None
        deadline = time.time() + max(0.15, float(timeout_sec))
        last_rec: Optional[Dict[str, Any]] = rec_before
        while True:
            cur_rec = self._read_latest_tracker_record(max_age_sec=20.0)
            if cur_rec is not None:
                last_rec = cur_rec
                if check_fn(cur_rec):
                    return True, cur_rec
            if time.time() >= deadline:
                break
            time.sleep(poll_sec)
        return False, last_rec

    @staticmethod
    def _is_popup_action_btn_enabled(
        arr: np.ndarray,
        btn: Dict[str, Any],
        vw: int,
        vh: int,
    ) -> Tuple[bool, float, float]:
        """检测左侧详情栏操作按钮（启动/进化等）是否处于可点高亮态（金色/亮青），变灰则不可点击。"""
        cx = float(btn.get("cx", 0.0))
        cy = float(btn.get("cy", 0.0))
        x0 = max(0, int(round(cx - 0.075 * vh)))
        x1 = min(vw, int(round(cx + 0.075 * vh)))
        y0 = max(0, int(round(cy - 0.026 * vh)))
        y1 = min(vh, int(round(cy + 0.026 * vh)))
        if x1 <= x0 or y1 <= y0:
            return False, 0.0, 0.0
        crop = arr[y0:y1, x0:x1]
        if crop.size == 0:
            return False, 0.0, 0.0
        r = crop[:, :, 0].astype(np.int16)
        g = crop[:, :, 1].astype(np.int16)
        b = crop[:, :, 2].astype(np.int16)
        hsv = cv2.cvtColor(crop, cv2.COLOR_RGB2HSV)
        s = hsv[:, :, 1]
        v = hsv[:, :, 2]
        gold_m = (r > 135) & (g > 100) & ((r - b) > 38) & (s > 55)
        cyan_m = (g > 135) & (b > 135) & (s > 70) & (v > 140)
        active_ratio = float((gold_m | cyan_m).mean())
        v_mean = float(v.mean())
        return bool(active_ratio >= 0.12 and v_mean >= 110.0), active_ratio, v_mean

    @staticmethod
    def _safe_reset_point(vw: float, vh: float) -> Tuple[float, float]:
        """结束回合按钮左下方绝对空白安全复位点（1600x900 为 (1276, 603)），避开左侧详情浮窗、对战记录、满场随从、后手额外PP按钮与手牌区。"""
        return (vw - 0.36 * vh, 0.67 * vh)

    def _can_auto_input(self) -> bool:
        """返回当前后端是否具备自动交互能力（鼠键或模拟手柄）。"""
        if self.dry_input:
            return False
        if self.backend == "gamepad":
            return self.gp is not None and self.servo is not None
        return self.mouse is not None

    def _click_client_auto(
        self,
        wl: int,
        wt: int,
        cx: float,
        cy: float,
        post_sec: float = 0.22,
        tol_px: float = 26.0,
    ) -> bool:
        """统一点击原语：鼠标后端走拟人左键单击，手柄后端走视觉闭环伺服移动到位 + A 确认。"""
        if self.backend == "gamepad":
            if self.gp is None or self.servo is None:
                return False
            ok_mv, _ = self.servo.move_to(
                self._grab_rgb, cx, cy, tol_px=tol_px, max_steps=6, stop_check=emergency_stop_pressed
            )
            if not ok_mv:
                return False
            self.gp.tap("A", hold_sec=0.065, post_sec=post_sec)
            return True
        if self.mouse is not None:
            return bool(self.mouse.click_client(wl, wt, cx, cy, post_sec=post_sec))
        return False

    def _dismiss_detail_popup(self, wl: int, wt: int, vw: int, vh: int) -> None:
        """收起详情浮窗：手柄模式直接按 B，鼠键模式点击结束回合按钮左下方空白安全区。"""
        self.hand_currently_expanded = False
        if self.backend == "gamepad":
            if self.gp is not None:
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
            return
        if self.mouse is None:
            return
        rx, ry = self._safe_reset_point(vw, vh)
        self.mouse.click_client(wl, wt, rx, ry, post_sec=0.08)

    @staticmethod
    def _sanitize_stat_glitch(raw_val: int, ref_val: Optional[int], is_missing: bool = False) -> int:
        """
        修正单帧 OCR 偶发丢攻 (-1/0) 或贴边粘连出假两位数 (如 2->22, 1->21, 4->14, 1->11)。
        仅当已有可信参考值 ref_val 时纠偏，不影响真实 Buff/进化加攻。
        """
        if is_missing or raw_val < 0 or (raw_val == 0 and ref_val is not None and ref_val >= 1):
            return int(ref_val) if (ref_val is not None and ref_val >= 0) else 1
        if ref_val is not None and 1 <= ref_val <= 9 and raw_val >= 10:
            s_raw = str(raw_val)
            s_ref = str(ref_val)
            # 两位数且包含参考数字（常见 2->22, 2->12, 1->11, 1->21, 4->14, 4->24），高度疑似边框粘连
            if len(s_raw) == 2 and (s_raw[0] == s_ref or s_raw[1] == s_ref) and (raw_val - ref_val) >= 8:
                return int(ref_val)
        return int(raw_val)

    def _sync_and_inspect_board_cards(self, arr: np.ndarray, win: Any, parsed: Dict[str, Any]) -> None:
        """
        为双方场上随从/护符补齐真实 cardId、名称、关键词、进化状态与落场回合 (bornTurn)：
        1. 全局最优一对一匹配上一帧缓存（距离上限 0.13*vh < 槽间距，彻底防止漏扫 1 帧后整排错位）；
        2. 短暂漏扫的旧槽保留 1 帧宽限期，下帧原位恢复不丢身份；
        3. 我方新槽优先从最近打出的手牌记录秒配（零鼠标点击）；
        4. 对仍未知 cardId 的新卡，从右向左逐张左键单击查详情，**每查 1 张立刻关闭信息框**，绝不遮挡对方左上角卡牌！
        """
        vh, vw, _ = arr.shape
        wl, wt = win.client_left, win.client_top
        can_click = (
            self._can_auto_input()
            and parsed.get("phase") == "battle"
            and parsed.get("activePlayer") == "me"
        )
        now_ts = time.time()
        # 若当前已有详情框开着，先关闭，保证首次点击绝对不被遮挡
        if can_click and parsed.get("focusedCard") is not None:
            self._dismiss_detail_popup(wl, wt, vw, vh)

        for side in ("me", "opponent"):
            side_key = "me" if side == "me" else "opponent"
            slots = (parsed.get(side_key) or {}).get("boardSlots") or []
            prev_list = list(self.board_cache.get(side) or [])
            default_born = self.turn_counter if self.acted_this_turn else max(1, self.turn_counter - 1)

            matched_map: Dict[int, Dict[str, Any]] = {}
            used_prev = set()
            art_locked_amulet_cids = set()

            # Step 0 (优先): 本帧已由卡图识别命中 cardId（matchedBy == "art"）的槽位优先锁定并继承同卡历史状态，
            # 防止场上数量改变导致坐标整体平移时（如 ±95px），未认出的邻槽误抢或克隆它的旧缓存身份！
            for si, s in enumerate(slots):
                art_cid = int(s.get("cardId") or 0)
                if art_cid <= 0 or s.get("matchedBy") != "art":
                    continue
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                best_pi: Optional[int] = None
                best_dx = 0.16 * vh
                for pi, p in enumerate(prev_list):
                    if pi in used_prev or p.get("kind") != kind:
                        continue
                    pcid = int(p.get("cardId") or 0)
                    if pcid not in (0, art_cid):
                        continue
                    dx = abs(scx - float(p.get("cx") or 0.0))
                    if dx <= best_dx:
                        best_dx = dx
                        best_pi = pi
                same_prev = prev_list[best_pi] if best_pi is not None else None
                if best_pi is not None:
                    used_prev.add(best_pi)
                if kind == "amulet":
                    art_locked_amulet_cids.add(art_cid)
                from_recent = False
                if same_prev is None and side == "me" and self.recent_played_cards:
                    for ri, rp in enumerate(self.recent_played_cards):
                        if rp.get("type") == kind and int(rp.get("cardId") or 0) == art_cid:
                            self.recent_played_cards.pop(ri)
                            from_recent = True
                            break
                merged_kws = list(s.get("keywords") or [])
                if same_prev:
                    for kw in (same_prev.get("keywords") or []):
                        if kw not in merged_kws:
                            merged_kws.append(kw)
                matched_map[si] = {
                    "kind": kind,
                    "cx": scx,
                    "attack": int(s.get("originalAttack") or max(1, int(s.get("attack", 1)))) if kind == "follower" else 0,
                    "health": int(s.get("originalHealth") or max(1, int(s.get("health", 1)))) if kind == "follower" else 0,
                    "cardId": art_cid,
                    "name": str(s.get("name") or (same_prev or {}).get("name") or f"卡牌#{art_cid}"),
                    "keywords": merged_kws,
                    "cannotAttack": bool((same_prev or {}).get("cannotAttack", False)),
                    "evolved": bool(s.get("evolved", False)) or bool((same_prev or {}).get("evolved", False)),
                    "superEvolved": bool((same_prev or {}).get("superEvolved", False)),
                    "evolvedThisTurnUnit": bool((same_prev or {}).get("evolvedThisTurnUnit", False)),
                    "hasActivatedThisTurn": bool((same_prev or {}).get("hasActivatedThisTurn", False)),
                    "hasAttackedThisTurn": False if from_recent else bool((same_prev or {}).get("hasAttackedThisTurn", False)),
                    "playedThisTurnFromHand": from_recent or bool((same_prev or {}).get("playedThisTurnFromHand", False)),
                    "bornTurn": self.turn_counter if from_recent else int((same_prev or {}).get("bornTurn") or default_born),
                    "matchedBy": "art",
                    "artSource": str(s.get("artSource") or "official_art"),
                    "artScore": float(s.get("artScore") or 0.0),
                    "artStyleName": str(s.get("artStyleName") or ""),
                }
                if side == "opponent":
                    opp_nm = str(matched_map[si]["name"] or "")
                    if opp_nm and opp_nm not in self.played_by_opponent:
                        self.played_by_opponent.append(opp_nm)

            # Step 1: 剩余未匹配槽位全局最优一对一匹配（严控 dx <= 0.135*vh，防张冠李戴 & 防护符重克隆）
            max_dx = 0.135 * vh
            board_cnt_changed = (len(slots) != int(self.last_board_count.get(side, 0)))
            pairs: List[Tuple[float, int, int]] = []
            for si, s in enumerate(slots):
                if si in matched_map:
                    continue
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                s_atk = int(s.get("attack", -1))
                for pi, p in enumerate(prev_list):
                    if pi in used_prev:
                        continue
                    dx = abs(scx - float(p.get("cx") or 0.0))
                    is_reclassified_amulet = (
                        p.get("kind") == "amulet"
                        and kind == "follower"
                        and int(s.get("cardId") or 0) == 0
                        and (int(p.get("cardId") or 0) > 0 or bool(p.get("verifiedAmulet", False)))
                        and dx <= (0.11 * vh)
                    )
                    if p.get("kind") != kind and not is_reclassified_amulet:
                        continue
                    if dx > max_dx:
                        continue
                    if (
                        board_cnt_changed
                        and kind == "amulet"
                        and int(s.get("cardId") or 0) == 0
                        and int(p.get("cardId") or 0) in art_locked_amulet_cids
                        and not any(int(rp.get("cardId") or 0) == int(p.get("cardId") or 0) for rp in self.recent_played_cards)
                    ):
                        continue
                    if kind == "follower" and not is_reclassified_amulet:
                        p_atk = int(p.get("attack", -1))
                        p_missed = int(p.get("missedFrames") or 0)
                        if p_missed > 0 and s_atk >= 0 and p_atk >= 0 and abs(s_atk - p_atk) >= 2:
                            continue
                        if s_atk >= 0 and p_atk >= 0 and abs(s_atk - p_atk) >= 3 and not (bool(s.get("evolved")) or bool(p.get("evolved"))):
                            continue
                    cost = dx / max(1.0, vh)
                    if is_reclassified_amulet:
                        cost -= 0.02
                    elif kind == "follower":
                        if s_atk == int(p.get("attack", -2)):
                            cost -= 0.045
                        if int(s.get("health", -1)) == int(p.get("health", -2)):
                            cost -= 0.025
                        if bool(s.get("evolved", False)) == bool(p.get("evolved", False)):
                            cost -= 0.030
                        if bool(p.get("evolvedThisTurnUnit", False)) and s_atk >= int(p.get("attack", 0)):
                            cost -= 0.035
                    else:
                        if int(p.get("cardId") or 0) > 0:
                            cost -= 0.03
                    pairs.append((cost, si, pi))
            pairs.sort(key=lambda x: x[0])

            for _cost, si, pi in pairs:
                if si in matched_map or pi in used_prev:
                    continue
                matched_map[si] = prev_list[pi]
                used_prev.add(pi)

            # Step 2: 我方未匹配新槽优先匹配刚打出的手牌记录（零点击）
            if side == "me" and self.recent_played_cards:
                for si, s in enumerate(slots):
                    if si in matched_map:
                        continue
                    kind = s.get("kind", "follower")
                    scx = float(s.get("_cx") or 0.0)
                    for ri, rp in enumerate(self.recent_played_cards):
                        if rp.get("type") != kind:
                            continue
                        if (self.turn_counter - int(rp.get("turn") or self.turn_counter)) > 1:
                            continue
                        if kind == "follower":
                            s_atk = int(s.get("attack", -1))
                            if s_atk < 0 or abs(s_atk - int(rp.get("attack", 0))) <= 4:
                                matched_map[si] = {
                                    "kind": kind,
                                    "cx": scx,
                                    "attack": int(rp.get("attack") or max(1, s_atk)),
                                    "health": int(rp.get("health") or int(s.get("health", 1))),
                                    "cardId": int(rp["cardId"]),
                                    "name": rp["name"],
                                    "keywords": list(rp.get("keywords") or []),
                                    "cannotAttack": False,
                                    "evolved": False,
                                    "superEvolved": False,
                                    "evolvedThisTurnUnit": False,
                                    "hasActivatedThisTurn": False,
                                    "hasAttackedThisTurn": False,
                                    "playedThisTurnFromHand": True,
                                    "bornTurn": self.turn_counter,
                                }
                                self.recent_played_cards.pop(ri)
                                break
                        else:
                            matched_map[si] = {
                                "kind": kind,
                                "cx": scx,
                                "cardId": int(rp["cardId"]),
                                "name": rp["name"],
                                "keywords": list(rp.get("keywords") or []),
                                "cannotAttack": False,
                                "evolved": False,
                                "superEvolved": False,
                                "evolvedThisTurnUnit": False,
                                "hasActivatedThisTurn": False,
                                "hasAttackedThisTurn": False,
                                "playedThisTurnFromHand": True,
                                "bornTurn": self.turn_counter,
                            }
                            art_matcher_step2 = getattr(self.reader, "art_matcher", None)
                            if (
                                kind == "amulet"
                                and art_matcher_step2 is not None
                                and extract_board_art_crop is not None
                            ):
                                rois_s2 = compute_all_rois(vw, vh)
                                if not self.reader._detect_detail_panel_open(crop_roi(arr, rois_s2["detail_panel"])):
                                    scy_a = float(s.get("_cy") or (vh * 0.555))
                                    crop_a = extract_board_art_crop(arr, scx, scy_a, vh, kind="amulet")
                                    if crop_a is not None:
                                        art_matcher_step2.learn_from_click(
                                            crop_a,
                                            int(rp["cardId"]),
                                            str(rp.get("name") or ""),
                                            kind="amulet",
                                            evolved=False,
                                        )
                            self.recent_played_cards.pop(ri)
                            break

            # Step 2.5: 增量卡图识别（仅对 Step 1/2 后仍未知 cardId 的全新槽位执行 SIFT+NCC，已知老卡 0ms 跳过！）
            enrich_fn = getattr(self.reader, "enrich_slot_with_art", None)
            if callable(enrich_fn):
                prefer_ids_art = self.prefer_deck_ids if side == "me" else None
                for si, s in enumerate(slots):
                    prev_cid = int((matched_map.get(si) or {}).get("cardId") or 0)
                    if prev_cid > 0:
                        continue
                    kind = s.get("kind", "follower")
                    if int(s.get("cardId") or 0) <= 0:
                        enrich_fn(arr, s, side, kind, prefer_deck_ids=prefer_ids_art)
                    art_cid = int(s.get("cardId") or 0)
                    if art_cid > 0 and s.get("matchedBy") == "art":
                        scx = float(s.get("_cx") or 0.0)
                        prev_m = matched_map.get(si)
                        merged_kws = list(s.get("keywords") or [])
                        if prev_m:
                            for kw in (prev_m.get("keywords") or []):
                                if kw not in merged_kws:
                                    merged_kws.append(kw)
                        matched_map[si] = {
                            "kind": kind,
                            "cx": scx,
                            "attack": int(s.get("originalAttack") or max(1, int(s.get("attack", 1)))) if kind == "follower" else 0,
                            "health": int(s.get("originalHealth") or max(1, int(s.get("health", 1)))) if kind == "follower" else 0,
                            "cardId": art_cid,
                            "name": str(s.get("name") or f"卡牌#{art_cid}"),
                            "keywords": merged_kws,
                            "cannotAttack": bool((prev_m or {}).get("cannotAttack", False)),
                            "evolved": bool(s.get("evolved", False)) or bool((prev_m or {}).get("evolved", False)),
                            "superEvolved": bool((prev_m or {}).get("superEvolved", False)),
                            "evolvedThisTurnUnit": bool((prev_m or {}).get("evolvedThisTurnUnit", False)),
                            "hasActivatedThisTurn": bool((prev_m or {}).get("hasActivatedThisTurn", False)),
                            "hasAttackedThisTurn": bool((prev_m or {}).get("hasAttackedThisTurn", False)),
                            "playedThisTurnFromHand": bool((prev_m or {}).get("playedThisTurnFromHand", False)),
                            "bornTurn": int((prev_m or {}).get("bornTurn") or default_born),
                            "matchedBy": "art",
                            "artSource": str(s.get("artSource") or "official_art"),
                            "artScore": float(s.get("artScore") or 0.0),
                            "artStyleName": str(s.get("artStyleName") or ""),
                        }
                        if side == "opponent":
                            opp_nm = str(matched_map[si]["name"] or "")
                            if opp_nm and opp_nm not in self.played_by_opponent:
                                self.played_by_opponent.append(opp_nm)

            # Step 3: 仍未知 cardId 的新卡 -> 从右向左逐张左键单击查详情，每查完 1 张立刻关详情框，并写入学习缓存！
            # 单步最多点查 2 张新未知卡，防止动画抖动时反复点查拖慢节奏导致超时
            inspect_order = sorted(range(len(slots)), key=lambda i: float(slots[i].get("_cx") or 0.0), reverse=True)
            inspected_count = 0
            art_matcher = getattr(self.reader, "art_matcher", None)
            for si in inspect_order:
                if inspected_count >= 2:
                    break
                s = slots[si]
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                scy = float(s.get("_cy") or (vh * (0.555 if side == "me" else 0.320)))
                matched_prev = matched_map.get(si)
                cid = int((matched_prev or {}).get("cardId") or 0)
                if side == "opponent" and kind == "follower" and art_matcher is None:
                    needs_inspect_now = bool(s.get("needsInspect", False)) or bool((matched_prev or {}).get("needsInspect", False))
                    if cid == 0 and not needs_inspect_now:
                        s["isVanilla"] = True
                        s["name"] = f"白板({s.get('attack', 1)}/{s.get('health', 1)})"
                        continue
                cd_key = f"{side}:{kind}:{int(round(scx / 40.0))}"
                if cid == 0 and can_click and now_ts >= self.inspect_fail_cooldown.get(cd_key, 0.0):
                    if not emergency_stop_pressed():
                        pending_crop = (
                            extract_board_art_crop(arr, scx, scy, vh, kind=kind)
                            if (art_matcher is not None and extract_board_art_crop is not None)
                            else None
                        )
                        self._ensure_game_focus()
                        ok_clk = self._click_client_auto(wl, wt, scx, scy, post_sec=0.22)
                        if ok_clk:
                            inspected_count += 1
                            arr_det, _ = self.cap.grab()
                            # 立刻关闭信息框，确保下一张卡（尤其是对方左上角随从）绝对不被信息框挡住！
                            self._dismiss_detail_popup(wl, wt, vw, vh)
                            prefer_ids = self.prefer_deck_ids if side == "me" else None
                            det = self.reader.read_clicked_card_detail(arr_det, prefer_deck_ids=prefer_ids)
                            # 类型一致性护栏：防止误点到弹窗残留把护符认成敌方随从；但若是我方槽位被误扫成随从的护符，则就地纠偏！
                            if det and int(det.get("cardId") or 0) > 0:
                                det_type = str(det.get("type") or "")
                                reclassify_to_amulet = (side == "me" and kind == "follower" and det_type == "amulet")
                                type_ok = (det_type == kind) or (det_type not in ("follower", "amulet")) or reclassify_to_amulet
                                if type_ok:
                                    eff_kind = "amulet" if reclassify_to_amulet else kind
                                    if reclassify_to_amulet:
                                        s["kind"] = "amulet"
                                        s["stack"] = max(1, int(s.get("stack") or 1))
                                        s["canActivate"] = True
                                    cid = int(det["cardId"])
                                    if art_matcher is not None and pending_crop is not None:
                                        art_matcher.learn_from_click(
                                            pending_crop,
                                            cid,
                                            det["name"],
                                            kind=eff_kind,
                                            evolved=bool(det.get("evolved", False)),
                                            ocr_text=str(det.get("ocrText") or ""),
                                        )
                                    matched_map[si] = {
                                        "kind": eff_kind,
                                        "cx": scx,
                                        "attack": 0 if eff_kind == "amulet" else int(det.get("attack") or max(1, int(s.get("attack", 1)))),
                                        "health": 0 if eff_kind == "amulet" else int(det.get("health") or max(1, int(s.get("health", 1)))),
                                        "stack": max(1, int(s.get("stack") or 1)) if eff_kind == "amulet" else int(s.get("stack", 0)),
                                        "canActivate": True if eff_kind == "amulet" else bool(s.get("canActivate", False)),
                                        "verifiedAmulet": eff_kind == "amulet",
                                        "cardId": cid,
                                        "name": det["name"],
                                        "keywords": list(det.get("keywords") or []),
                                        "cannotAttack": bool(det.get("cannotAttack", False)),
                                        "evolved": bool(det.get("evolved", False)),
                                        "superEvolved": bool(det.get("superEvolved", False)),
                                        "evolvedThisTurnUnit": False,
                                        "hasActivatedThisTurn": False,
                                        "hasAttackedThisTurn": bool((matched_prev or {}).get("hasAttackedThisTurn", False)),
                                        "playedThisTurnFromHand": bool((matched_prev or {}).get("playedThisTurnFromHand", False)),
                                        "bornTurn": int((matched_prev or {}).get("bornTurn") or default_born),
                                        "matchedBy": "click_learned" if (art_matcher is not None and pending_crop is not None) else "click",
                                        "artSource": str(s.get("artSource") or ""),
                                        "artScore": float(s.get("artScore") or 0.0),
                                        "artStyleName": str(det.get("ocrText") or ""),
                                    }
                                    if side == "opponent":
                                        opp_nm = str(det["name"])
                                        if opp_nm and opp_nm not in self.played_by_opponent:
                                            self.played_by_opponent.append(opp_nm)
                                else:
                                    self.inspect_fail_cooldown[cd_key] = now_ts + 8.0
                            else:
                                self.inspect_fail_cooldown[cd_key] = now_ts + 8.0

            # Step 4: 合并回写 + 攻防/层数防误读护栏 + 为短暂漏扫的旧卡保留宽限期（敌方回合不消耗宽限期！）
            new_cache: List[Dict[str, Any]] = []
            carried_amulets: List[Dict[str, Any]] = []
            for si, s in enumerate(slots):
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                matched_prev = matched_map.get(si)
                if matched_prev is not None:
                    if matched_prev.get("kind") == "amulet" and kind != "amulet":
                        kind = "amulet"
                        s["kind"] = "amulet"
                        raw_st_fix = int(s.get("stack") or matched_prev.get("stack") or 1)
                        if raw_st_fix >= 10:
                            raw_st_fix = int(matched_prev.get("stack") or 1)
                        s["stack"] = max(1, raw_st_fix)
                        s["canActivate"] = bool(matched_prev.get("canActivate", True))
                    if kind == "follower":
                        ref_atk = matched_prev.get("attack")
                        ref_hp = matched_prev.get("health")
                        s["attack"] = self._sanitize_stat_glitch(
                            int(s.get("attack", -1)), ref_atk, bool(s.get("attackMissing", False))
                        )
                        s["health"] = self._sanitize_stat_glitch(int(s.get("health", 1)), ref_hp, False)
                    else:
                        ref_st = matched_prev.get("stack")
                        raw_st = int(s.get("stack", 1))
                        clean_st = self._sanitize_stat_glitch(raw_st, ref_st, False)
                        if ref_st is not None and 1 <= ref_st <= 9 and clean_st >= 10 and (clean_st - ref_st) >= 8:
                            clean_st = int(ref_st)
                        elif (ref_st is None or ref_st <= 0) and clean_st >= 10:
                            if clean_st in (11, 22, 33):
                                clean_st = clean_st // 11
                            elif 1 <= (clean_st % 10) <= 9:
                                clean_st = clean_st % 10
                        s["stack"] = clean_st
                    s["cardId"] = int(matched_prev.get("cardId") or 0)
                    s["name"] = matched_prev.get("name") or s.get("name")
                    s["evolved"] = bool(matched_prev.get("evolved", False))
                    s["superEvolved"] = bool(matched_prev.get("superEvolved", False))
                    s["evolvedThisTurnUnit"] = bool(matched_prev.get("evolvedThisTurnUnit", False))
                    s["hasActivatedThisTurn"] = bool(matched_prev.get("hasActivatedThisTurn", False))
                    s["hasAttackedThisTurn"] = bool(matched_prev.get("hasAttackedThisTurn", False))
                    s["cannotAttack"] = bool(matched_prev.get("cannotAttack", False))
                    s["playedThisTurnFromHand"] = bool(matched_prev.get("playedThisTurnFromHand", False))
                    s["bornTurn"] = int(matched_prev.get("bornTurn") or default_born)
                    s["matchedBy"] = str(s.get("matchedBy") if s.get("matchedBy") not in (None, "none") else (matched_prev.get("matchedBy") or "cache"))
                    if not s.get("artSource") and matched_prev.get("artSource"):
                        s["artSource"] = matched_prev.get("artSource")
                    if not s.get("artScore") and matched_prev.get("artScore"):
                        s["artScore"] = matched_prev.get("artScore")
                    if not s.get("artStyleName") and matched_prev.get("artStyleName"):
                        s["artStyleName"] = matched_prev.get("artStyleName")
                    merged_kws = list(s.get("keywords") or [])
                    for kw in (matched_prev.get("keywords") or []):
                        if kw not in merged_kws:
                            merged_kws.append(kw)
                    s["keywords"] = merged_kws
                else:
                    if kind == "follower" and (bool(s.get("attackMissing", False)) or int(s.get("attack", -1)) < 0):
                        s["attack"] = 1
                    elif kind == "amulet":
                        raw_st = int(s.get("stack", 1))
                        if raw_st in (11, 22, 33):
                            s["stack"] = raw_st // 11
                        elif raw_st >= 10 and 1 <= (raw_st % 10) <= 9:
                            s["stack"] = raw_st % 10
                    s["cardId"] = 0
                    s["hasAttackedThisTurn"] = False
                    s["playedThisTurnFromHand"] = False
                    s["bornTurn"] = default_born

                s["hasCenterBadge"] = bool(s.get("hasCenterBadge", False)) or bool((matched_prev or {}).get("hasCenterBadge", False))
                s["badgeKind"] = s.get("badgeKind") if s.get("badgeKind") not in (None, "none") else (matched_prev or {}).get("badgeKind", "none")
                s["hasEffectFlag"] = bool(s.get("hasEffectFlag", False)) or bool((matched_prev or {}).get("hasEffectFlag", False))
                s["needsInspect"] = bool(s.get("needsInspect", False)) or bool((matched_prev or {}).get("needsInspect", False))
                s["isVanilla"] = (
                    side == "opponent"
                    and kind == "follower"
                    and int(s.get("cardId") or 0) == 0
                    and not s["needsInspect"]
                )
                if s["isVanilla"] and not s.get("name"):
                    s["name"] = f"白板({s.get('attack', 1)}/{s.get('health', 1)})"

                new_cache.append({
                    "kind": kind,
                    "cx": scx,
                    "cy": float(s.get("_cy") or (vh * (0.555 if side == "me" else 0.320))),
                    "attack": int(s.get("attack", 0)),
                    "health": int(s.get("health", 0)),
                    "stack": int(s.get("stack", 0)),
                    "cardId": int(s.get("cardId") or 0),
                    "name": s.get("name"),
                    "keywords": list(s.get("keywords") or []),
                    "canActivate": bool(s.get("canActivate", False)),
                    "verifiedAmulet": bool((matched_prev or {}).get("verifiedAmulet", False)) or (kind == "amulet" and int(s.get("cardId") or 0) > 0),
                    "cannotAttack": bool(s.get("cannotAttack", False)),
                    "evolved": bool(s.get("evolved", False)),
                    "superEvolved": bool(s.get("superEvolved", False)),
                    "evolvedThisTurnUnit": bool(s.get("evolvedThisTurnUnit", False)),
                    "hasActivatedThisTurn": bool(s.get("hasActivatedThisTurn", False)),
                    "hasAttackedThisTurn": bool(s.get("hasAttackedThisTurn", False)),
                    "playedThisTurnFromHand": bool(s.get("playedThisTurnFromHand", False)),
                    "hasCenterBadge": bool(s.get("hasCenterBadge", False)),
                    "badgeKind": str(s.get("badgeKind") or "none"),
                    "hasEffectFlag": bool(s.get("hasEffectFlag", False)),
                    "needsInspect": bool(s.get("needsInspect", False)),
                    "isVanilla": bool(s.get("isVanilla", False)),
                    "bornTurn": int(s.get("bornTurn") or default_born),
                    "matchedBy": str(s.get("matchedBy") or "none"),
                    "artSource": str(s.get("artSource") or ""),
                    "artScore": float(s.get("artScore") or 0.0),
                    "artStyleName": str(s.get("artStyleName") or ""),
                    "missedFrames": 0,
                })

            # 未匹配到但带真实 cardId 的旧槽保留 4 帧宽限（且敌方回合动画期不递增 missedFrames，杜绝回合开始全场重查！）
            is_my_turn_now = (parsed.get("activePlayer") == "me")
            for pi, p in enumerate(prev_list):
                if pi in used_prev or int(p.get("cardId") or 0) <= 0:
                    continue
                cur_missed = int(p.get("missedFrames") or 0)
                if cur_missed < 4:
                    pcx = float(p.get("cx") or 0.0)
                    if all(abs(pcx - float(nc["cx"])) > (0.11 * vh) for nc in new_cache if nc["kind"] == p.get("kind")):
                        ghost = dict(p)
                        ghost["missedFrames"] = cur_missed + (1 if is_my_turn_now else 0)
                        new_cache.append(ghost)
                        # 我方驻场护符仅允许对首个漏扫帧 (cur_missed == 0) 回补 1 次，防止单帧动画遮挡错失启动/浪费PP
                        if side == "me" and is_my_turn_now and p.get("kind") == "amulet" and cur_missed == 0:
                            carried_amulets.append({
                                "kind": "amulet",
                                "cardId": int(p.get("cardId") or 0),
                                "name": str(p.get("name") or f"护符#{int(p.get('cardId') or 0)}"),
                                "stack": int(p.get("stack", 1)),
                                "canActivate": bool(p.get("canActivate", False)) and not bool(p.get("hasActivatedThisTurn", False)),
                                "hasActivatedThisTurn": bool(p.get("hasActivatedThisTurn", False)),
                                "keywords": list(p.get("keywords") or []),
                                "matchedBy": str(p.get("matchedBy") or "carried"),
                                "artSource": str(p.get("artSource") or ""),
                                "artScore": float(p.get("artScore") or 0.0),
                                "artStyleName": str(p.get("artStyleName") or ""),
                                "_cx": pcx,
                                "_cy": float(p.get("cy") or (vh * 0.555)),
                                "_carried": True,
                            })

            if carried_amulets:
                slots = list(slots) + carried_amulets
                slots.sort(key=lambda z: float(z.get("_cx") or 0.0))
                if isinstance(parsed.get(side_key), dict):
                    parsed[side_key]["boardSlots"] = slots

            self.board_cache[side] = new_cache
            self.last_board_count[side] = len(slots)

            # 若本回合已进化且尚未攻击过，但平移/重召后场上随从丢失了 evolvedThisTurnUnit 标记，按攻血特征精准恢复
            if (
                side == "me"
                and self.evolved_this_turn
                and not self.attacked_sigs_this_turn
                and not any(bool(s.get("evolvedThisTurnUnit", False)) for s in slots if s.get("kind") == "follower")
            ):
                f_cands = [(si, s) for si, s in enumerate(slots) if s.get("kind") == "follower"]
                if f_cands:
                    delta_evo = 3 if self.evolved_unit_mode_this_turn == "super" else 2
                    def _evo_rank(item: Tuple[int, Dict[str, Any]]) -> Tuple[int, int, int]:
                        _si, sl = item
                        cid_sl = int(sl.get("cardId") or 0)
                        atk_sl = int(sl.get("attack") or 0)
                        orig_atk = int(sl.get("originalAttack") or 0)
                        if orig_atk <= 0 and cid_sl > 0:
                            ent_e = self.reader.matcher.by_id.get(str(cid_sl))
                            if ent_e:
                                orig_atk = int(ent_e.attack or 0)
                        cid_match = 1 if (self.evolved_unit_cid_this_turn > 0 and cid_sl == self.evolved_unit_cid_this_turn) else 0
                        buff_match = 1 if (orig_atk > 0 and atk_sl >= orig_atk + delta_evo) else 0
                        vis_evo = 1 if bool(sl.get("evolved", False)) else 0
                        return (cid_match + buff_match * 2 + vis_evo * 2, atk_sl, -_si)
                    best_si, best_sl = max(f_cands, key=_evo_rank)
                    best_sl["evolved"] = True
                    best_sl["evolvedThisTurnUnit"] = True
                    if self.evolved_unit_mode_this_turn == "super":
                        best_sl["superEvolved"] = True
                    for c_it in new_cache:
                        if c_it.get("kind") == "follower" and abs(float(c_it.get("cx") or 0.0) - float(best_sl.get("_cx") or 0.0)) < 12.0:
                            c_it["evolved"] = True
                            c_it["evolvedThisTurnUnit"] = True
                            if self.evolved_unit_mode_this_turn == "super":
                                c_it["superEvolved"] = True
                            break

    def _sync_and_inspect_emblems(self, arr: np.ndarray, win: Any, parsed: Dict[str, Any]) -> None:
        """
        双方纹章区极速检测：
        - 仅在出现「全新非空纹章槽 (sidx not in cache)」时才左键点查那 1 个新槽；
        - 已入库的纹章槽（含带呼吸光效的永久纹章）绝不重复点击，彻底消除每步反复点纹章的耗时！
        - 槽位变空（倒计数归零/被破坏）自动从 cache 清除。
        """
        vh, vw, _ = arr.shape
        wl, wt = win.client_left, win.client_top
        emb_slots_all = parsed.get("emblemSlots") or {}
        can_click = (
            self._can_auto_input()
            and parsed.get("phase") == "battle"
            and parsed.get("activePlayer") == "me"
        )
        now_ts = time.time()

        for side in ("me", "opponent"):
            slot_infos = emb_slots_all.get(side) or []
            cache = self.emblem_cache[side]

            # 清理已消失的空纹章槽（仅在我方回合确认变空，避免敌方动画闪烁误删）
            occ_indices = set()
            for si in slot_infos:
                sidx = int(si["slot"])
                if si.get("occupied"):
                    occ_indices.add(sidx)
                elif sidx in cache and parsed.get("activePlayer") == "me":
                    cache.pop(sidx, None)

            if not can_click:
                continue

            # 只点查「全新出现、尚未入库」的非空纹章槽！已入库槽绝不重复点击！
            for si in slot_infos:
                sidx = int(si["slot"])
                if not si.get("occupied") or (sidx in cache):
                    continue
                cd_key = f"emblem:{side}:{sidx}"
                if now_ts < self.inspect_fail_cooldown.get(cd_key, 0.0):
                    continue
                if emergency_stop_pressed():
                    break
                self._ensure_game_focus()
                ok_clk = self._click_client_auto(wl, wt, float(si["cx"]), float(si["cy"]), post_sec=0.24)
                if ok_clk:
                    arr_e, _ = self.cap.grab()
                    self._dismiss_detail_popup(wl, wt, vw, vh)
                    edet = self.reader.read_clicked_emblem_detail(arr_e, side=side)
                    if edet and edet.get("name"):
                        cache[sidx] = {
                            "slot": sidx,
                            "name": edet["name"],
                            "cardId": edet.get("cardId"),
                            "grantCardId": edet.get("grantCardId"),
                            "countdown": edet.get("countdown"),
                            "unfired": [],
                        }
                        if side == "opponent":
                            nm_o = str(edet["name"])
                            if nm_o and nm_o not in self.played_by_opponent:
                                self.played_by_opponent.append(nm_o)
                    else:
                        self.inspect_fail_cooldown[cd_key] = now_ts + 12.0

    def _advance_ally_activate_emblems(self) -> None:
        """我方每次【启动】护符成功后，推进顺序触发型纹章（如诺茵华薇儿的审讯）的已发动步数。"""
        for sidx, emb in list(self.emblem_cache.get("me", {}).items()):
            gid = int(emb.get("grantCardId") or emb.get("cardId") or 0)
            if gid == 11033310 or str(emb.get("name") or "") == "诺茵华薇儿的审讯":
                done = list(emb.get("unfired") or [])
                nxt = next((i for i in (0, 1, 2) if i not in done), None)
                if nxt is not None:
                    done.append(nxt)
                    emb["unfired"] = done
                if len(done) >= 3:
                    # 阶段 (3) 回 1 EP 并破坏本纹章
                    self.emblem_cache["me"].pop(sidx, None)

    def _grab_rgb(self):
        arr, _win = self.cap.grab()
        return arr

    def _ensure_game_focus(self) -> bool:
        if self.cap.last_win is None:
            self.cap.grab()
        if self.cap.last_win is not None:
            return bring_window_to_front(self.cap.last_win.hwnd, wait_sec=0.28)
        return False

    def _slot_center(self, side: str, slot_index: int, total_slots: int, vw: int, vh: int, kind_filter: Optional[str] = None) -> tuple[float, float]:
        """优先使用视觉实时检测到的战场槽位真实像素坐标 (_cx, _cy)，未检出时回退对称公式。"""
        slots = (self.last_parsed or {}).get("me" if side == "me" else "opponent", {}).get("boardSlots", [])
        if kind_filter:
            filtered = [s for s in slots if s.get("kind") == kind_filter]
            if 0 <= slot_index < len(filtered):
                return (float(filtered[slot_index]["_cx"]), float(filtered[slot_index]["_cy"]))
            # 若要求 follower 但未检出，不要误回退到偏移过的 amulet 坐标，使用居中公式兜底
            n = max(1, min(5, int(total_slots)))
            idx = max(0, min(n - 1, int(slot_index)))
            step_x = 0.215 * vh
            cx = vw * 0.5 + (idx - (n - 1) * 0.5) * step_x
            cy = vh * (0.555 if side == "me" else 0.320)
            return (cx, cy)
        if 0 <= slot_index < len(slots):
            return (float(slots[slot_index]["_cx"]), float(slots[slot_index]["_cy"]))
        n = max(1, min(5, int(total_slots)))
        idx = max(0, min(n - 1, int(slot_index)))
        step_x = 0.215 * vh
        cx = vw * 0.5 + (idx - (n - 1) * 0.5) * step_x
        cy = vh * (0.555 if side == "me" else 0.320)
        return (cx, cy)

    @staticmethod
    def _expanded_hand_slot_xs(hc: int, vw: int, vh: int) -> List[float]:
        """
        经实机 1600x900 展开态手牌精确标定（6 张实测 [447.5, 599, 749.5, 901.5, 1049, 1208] -> step=0.169*vh）。
        返回展开态下 1..9 张手牌的精确水平中心坐标列表，用于对被邻牌遮挡名字的槽位定点悬停读取左上高清详情框。
        """
        n = max(1, min(9, int(hc)))
        step_map = {1: 0.191, 2: 0.191, 3: 0.191, 4: 0.191, 5: 0.184, 6: 0.169, 7: 0.148, 8: 0.130, 9: 0.118}
        step = step_map.get(n, 0.118) * vh
        center_x = vw * 0.5 + (0.030 if n <= 5 else (0.028 if n <= 7 else 0.022)) * vh
        return [round(center_x + (i - (n - 1) * 0.5) * step, 1) for i in range(n)]

    @staticmethod
    def _hand_entry_from_detail(det: Dict[str, Any], cx: float, cy: float) -> Dict[str, Any]:
        return {
            "cardId": str(det["cardId"]),
            "name": det["name"],
            "ocrText": det.get("ocrText") or det["name"],
            "confidence": float(det.get("confidence", 0.99)),
            "cost": int(det.get("cost") if det.get("cost") is not None else det.get("originalCost", 0)),
            "originalCost": int(det.get("originalCost", det.get("cost", 0))),
            "type": det.get("type") or "follower",
            "cls": det.get("cls") or "巫师",
            "attack": int(det.get("attack") or 0),
            "health": int(det.get("health") or 0),
            "tribe": list(det.get("tribe") or []),
            "keywords": list(det.get("keywords") or []),
            "_cx": round(float(cx), 1),
            "_cy": round(float(cy), 1),
            "_verified": True,
        }

    def _is_hand_expanded_pixel(self, arr: Optional[np.ndarray], vw: int, vh: int) -> bool:
        """纯像素快速校验当前手牌是否处于展开态（以我方红盾上移得分判断，耗时 < 1ms）。"""
        if arr is None or getattr(arr, "size", 0) == 0:
            return False
        rois = compute_all_rois(vw, vh)
        sc_exp = self.reader._red_shield_score(crop_roi(arr, rois["my_hp_exp"]))
        sc_norm = self.reader._red_shield_score(crop_roi(arr, rois["my_hp"]))
        return bool(sc_exp >= 0.08 and sc_exp > (sc_norm + 0.02))

    def _collapse_hand_cursor(self, wl: int, wt: int, vh: float, wait_sec: float = 0.12, vw: Optional[float] = None) -> None:
        if self.backend == "gamepad":
            if self.gp is None:
                self.hand_currently_expanded = False
                return
            arr_chk = self._grab_rgb()
            vh_c, vw_c, _ = arr_chk.shape
            if not self._is_hand_expanded_pixel(arr_chk, vw_c, vh_c):
                self.hand_currently_expanded = False
                return
            if self.servo is not None:
                rx, ry = self._safe_reset_point(vw_c, vh_c)
                self.servo.move_to(self._grab_rgb, rx, ry, tol_px=36.0, max_steps=4, stop_check=emergency_stop_pressed)
                time.sleep(0.18)
                arr_chk2 = self._grab_rgb()
                if not self._is_hand_expanded_pixel(arr_chk2, vw_c, vh_c):
                    self.hand_currently_expanded = False
                    return
            self.gp.tap("LB", hold_sec=0.07, post_sec=max(0.20, float(wait_sec)))
            arr_chk3 = self._grab_rgb()
            self.hand_currently_expanded = self._is_hand_expanded_pixel(arr_chk3, vw_c, vh_c)
            return
        if self.mouse is None:
            return
        vw_eff = float(vw) if vw is not None else float(vh) * (16.0 / 9.0)
        rx, ry = self._safe_reset_point(vw_eff, vh)
        self.mouse.move_screen(wl + rx, wt + ry, duration=0.06)
        self.hand_currently_expanded = False
        if wait_sec > 0:
            time.sleep(wait_sec)

    def _ensure_hand_expanded(self, wl: int, wt: int, vw: int, vh: int, wait_sec: float = 0.15) -> bool:
        """强制锁态展开手牌：手柄端基于真实红盾像素闭环校验展开（LB -> 光标进手牌区 -> A 复核）；鼠标移至右下锚点。"""
        if self.backend == "gamepad":
            if self.gp is None:
                return False
            arr_chk = self._grab_rgb()
            if self._is_hand_expanded_pixel(arr_chk, vw, vh):
                self.hand_currently_expanded = True
                return True
            self.gp.tap("LB", hold_sec=0.07, post_sec=max(0.24, float(wait_sec)))
            arr_chk = self._grab_rgb()
            if self._is_hand_expanded_pixel(arr_chk, vw, vh):
                self.hand_currently_expanded = True
                return True
            if self.servo is not None:
                self.servo.move_to(self._grab_rgb, vw * 0.78, vh * 0.90, tol_px=34.0, max_steps=5, stop_check=emergency_stop_pressed)
                time.sleep(0.24)
                arr_chk = self._grab_rgb()
                if self._is_hand_expanded_pixel(arr_chk, vw, vh):
                    self.hand_currently_expanded = True
                    return True
                self.gp.tap("A", hold_sec=0.06, post_sec=0.22)
                arr_chk = self._grab_rgb()
                if self._is_hand_expanded_pixel(arr_chk, vw, vh):
                    self.hand_currently_expanded = True
                    return True
            self.hand_currently_expanded = False
            return False
        if self.hand_currently_expanded:
            return True
        assert self.mouse is not None
        ax, ay = self.mouse.hand_expand_anchor(vw, vh)
        if not self.mouse.move_screen(wl + ax, wt + ay, duration=0.055, straight=True):
            return False
        time.sleep(wait_sec)
        self.hand_currently_expanded = True
        return True

    def _read_expanded_hand_fast(self, arr_e: np.ndarray) -> Dict[str, Any]:
        """按需单条裁剪识别 my_hand_expanded（若 state_reader 已提供则跳过 HUD 拼图 A），否则回退 scan_board=False。"""
        fast_fn = getattr(self.reader, "read_expanded_hand_only", None)
        if callable(fast_fn):
            return fast_fn(arr_e, prefer_deck_ids=self.prefer_deck_ids)
        return self.reader.read_frame(arr_e, prefer_deck_ids=self.prefer_deck_ids, scan_board=False)

    def _expand_hand_and_read(self, wl: int, wt: int, vw: int, vh: int) -> Dict[str, Any]:
        """
        触发「缩小 -> 放大展开」动画，待展开稳定后再仅扫描放大态手牌条。
        """
        self._ensure_game_focus()
        self.hand_currently_expanded = False
        self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.22 if self.backend == "gamepad" else 0.16)
        arr_e, _ = self.cap.grab()
        self._last_expanded_arr = arr_e
        parsed_e = self._read_expanded_hand_fast(arr_e)
        if self.backend != "gamepad" and (parsed_e.get("handLayout") != "expanded" or not (parsed_e.get("me") or {}).get("hand")):
            if self.mouse is not None:
                self.mouse.move_screen(wl + vw * 0.78, wt + vh * 0.935, duration=0.05, straight=True)
                time.sleep(0.16)
                self.hand_currently_expanded = True
                arr_e, _ = self.cap.grab()
                self._last_expanded_arr = arr_e
                parsed_e = self._read_expanded_hand_fast(arr_e)
        return parsed_e

    def _hover_inspect_hand_slot(
        self,
        wl: int,
        wt: int,
        vw: int,
        vh: int,
        slot_x: float,
    ) -> Optional[Dict[str, Any]]:
        """将光标/鼠标移至展开态某手牌槽悬停，读取左上角 100% 无遮挡高清详情框并返回手牌对象。"""
        if emergency_stop_pressed():
            return None
        self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.18)
        if self.backend == "gamepad":
            if self.gp is None or self.servo is None:
                return None
            ok_mv, _ = self.servo.move_to(
                self._grab_rgb, slot_x, vh * 0.84, tol_px=26.0, max_steps=5, stop_check=emergency_stop_pressed
            )
            if not ok_mv:
                return None
            time.sleep(0.14)
            arr_h, _ = self.cap.grab()
            det = self.reader.read_clicked_card_detail(arr_h, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
            if det and int(det.get("cardId") or 0) > 0:
                return self._hand_entry_from_detail(det, slot_x, vh * 0.81)
            return None
        assert self.mouse is not None
        hy = vh * 0.905
        if not self.mouse.move_screen(wl + slot_x, wt + hy, duration=0.045, straight=True):
            return None
        time.sleep(0.11)
        arr_h, _ = self.cap.grab()
        det = self.reader.read_clicked_card_detail(arr_h, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
        if det is None:
            self.hand_currently_expanded = False
            self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.16)
            if not self.mouse.move_screen(wl + slot_x, wt + hy, duration=0.045, straight=True):
                return None
            time.sleep(0.12)
            arr_h, _ = self.cap.grab()
            det = self.reader.read_clicked_card_detail(arr_h, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
        if det and int(det.get("cardId") or 0) > 0:
            return self._hand_entry_from_detail(det, slot_x, vh * 0.81)
        return None

    @staticmethod
    def _sort_and_dedup_hand_cards(cards: List[Dict[str, Any]], vh: int) -> List[Dict[str, Any]]:
        """按横向坐标从左到右规范排序手牌并去重极近同槽误切切片。"""
        ordered = sorted((dict(c) for c in cards), key=lambda c: float(c.get("_cx") or 0.0))
        min_sep = max(18.0, 0.03 * vh)
        deduped: List[Dict[str, Any]] = []
        for c in ordered:
            cx = float(c.get("_cx") or 0.0)
            if deduped and cx > 0.0 and float(deduped[-1].get("_cx") or 0.0) > 0.0:
                if abs(cx - float(deduped[-1].get("_cx") or 0.0)) < min_sep:
                    if float(c.get("confidence") or 0.0) > float(deduped[-1].get("confidence") or 0.0):
                        deduped[-1] = c
                    continue
            deduped.append(c)
        return deduped

    def _known_hand_is_monotonic(self) -> bool:
        """检查当前手牌账本横向坐标是否严格单调递增且未发生双牌叠写入同一槽位。"""
        if len(self.known_hand) <= 1:
            return True
        prev_cx: Optional[float] = None
        for c in self.known_hand:
            cx_v = c.get("_cx")
            if cx_v is None:
                continue
            cx = float(cx_v)
            if prev_cx is not None and (cx < prev_cx - 25.0 or abs(cx - prev_cx) < 25.0):
                return False
            prev_cx = cx
        return True

    def _sync_and_inspect_hand(self, arr: np.ndarray, win: Any, parsed: Dict[str, Any]) -> None:
        """
        手牌全生命周期追踪 + 遮挡/未知槽位精准悬停查详：
        - Layer 0: 敌方回合绝不覆盖或清空我方 known_hand（防动画帧 hc=0 误清与乱序写污）；
        - Layer 1: OCR 完整读满 handCount 且全高置信度 -> 按 _cx 排序去重后更新账本；
        - Layer 2: 账本张数 == handCount 且坐标单调有效 -> 零悬停直接继承（用 OCR 刷新实时费用）；
        - Layer 3: 新抽牌在最右侧且 OCR 高置信度命中 -> 零悬停右侧追加；
        - Layer 4: 仍有未知/遮挡槽位且我方回合有可用费用 -> 右下展开手牌，仅对缺失/低置信槽位悬停读左上高清详情框补全！
        """
        me_p = parsed.get("me") or {}
        hc = int(me_p.get("handCount") or 0)
        vh, vw, _ = arr.shape
        raw_ocr_hand: List[Dict[str, Any]] = list(me_p.get("hand") or [])
        ocr_hand = self._sort_and_dedup_hand_cards(raw_ocr_hand, vh)
        if ocr_hand != raw_ocr_hand:
            me_p["hand"] = ocr_hand

        active = parsed.get("activePlayer")
        # 敌方回合绝不改写或清空 known_hand，防止过场遮挡帧 hc=0 或乱序读法污染下一回合手牌账本
        if active != "me":
            if len(self.known_hand) > 0 and (hc == len(self.known_hand) or len(ocr_hand) < len(self.known_hand)):
                parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        if hc <= 0:
            if len(ocr_hand) == 0:
                self._zero_hand_streak += 1
                deck_cnt = int(me_p.get("deckCount") or 0)
                if deck_cnt > 0 or self._zero_hand_streak >= 2:
                    self.known_hand.clear()
            return
        self._zero_hand_streak = 0

        if not self._known_hand_is_monotonic():
            self.hand_needs_full_refresh = True

        # Layer 1: OCR 满张且全清晰（>=0.74）直接采纳并刷新账本（收起态严禁缩水覆盖已知更多手牌！）
        if (
            len(ocr_hand) == hc
            and (parsed.get("handLayout") == "expanded" or len(ocr_hand) >= len(self.known_hand))
            and all(float(c.get("confidence", 0.0)) >= 0.74 for c in ocr_hand)
        ):
            exp_hc_tag = hc if parsed.get("handLayout") == "expanded" else 0
            self.known_hand = [dict(c, _verified=True, _cx_hc=exp_hc_tag) for c in ocr_hand]
            self.hand_needs_full_refresh = False
            parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        # Layer 2: 账本张数与真实 handCount 一致 -> 直接继承已知牌，顺带用 OCR 同步动态费用（不破坏坐标顺序！）
        if len(self.known_hand) == hc and not self.hand_needs_full_refresh and all(c.get("cardId") for c in self.known_hand):
            merged = [dict(c) for c in self.known_hand]
            # 将当前帧 OCR 清晰识别到的费用按顺序同步到对应 cardId（兼容魔力增幅/手牌减费）
            used_ocr = set()
            for mi, m in enumerate(merged):
                prev_cxs = [float(merged[k].get("_cx") or 0.0) for k in range(mi) if merged[k].get("_cx") is not None]
                min_allowed_cx = max(prev_cxs) + 25.0 if prev_cxs else -1e9
                for oi, oc in enumerate(ocr_hand):
                    if oi in used_ocr:
                        continue
                    if str(oc.get("cardId")) == str(m.get("cardId")):
                        used_ocr.add(oi)
                        if oc.get("cost") is not None:
                            m["cost"] = int(oc["cost"])
                        if oc.get("_cx") is not None:
                            ocx = float(oc["_cx"])
                            # 仅在不破坏从左到右单调顺序时才更新 _cx/_cy
                            if ocx >= min_allowed_cx:
                                m["_cx"] = oc["_cx"]
                                m["_cy"] = oc["_cy"]
                        break
            self.known_hand = merged
            parsed["me"]["hand"] = merged
            return

        # Layer 3: 新回合抽牌/加牌固定落在最右侧，若 OCR 尾部高置信度读出了全部新增牌 -> 直接右侧追加（零悬停！）
        delta = hc - len(self.known_hand)
        if delta > 0 and len(self.known_hand) > 0 and not self.hand_needs_full_refresh and len(ocr_hand) >= delta:
            tail = ocr_hand[-delta:]
            if all(float(c.get("confidence", 0.0)) >= 0.78 for c in tail):
                last_known_cx = float(self.known_hand[-1].get("_cx") or 0.0)
                first_tail_cx = float(tail[0].get("_cx") or 0.0)
                dup_rightmost = (
                    delta == 1
                    and str(tail[0].get("cardId")) == str(self.known_hand[-1].get("cardId"))
                    and last_known_cx > 0.0
                    and first_tail_cx < last_known_cx + 85.0
                )
                if dup_rightmost:
                    self.hand_needs_full_refresh = True
                elif last_known_cx <= 0.0 or first_tail_cx >= last_known_cx + 45.0:
                    slot_xs_new = self._expanded_hand_slot_xs(hc, vw, vh)
                    combined = [dict(c) for c in self.known_hand] + [dict(c, _verified=True) for c in tail]
                    if len(combined) == hc:
                        for idx_c, kc in enumerate(combined):
                            kc["_cx"] = slot_xs_new[idx_c]
                            kc["_cx_hc"] = hc
                        self.known_hand = combined
                        parsed["me"]["hand"] = combined
                        return

        # 只读模式或无可用交互驱动时，不主动展开手牌
        if not self._can_auto_input():
            if len(self.known_hand) == hc and not self.hand_needs_full_refresh:
                parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        # 无可用费用且已有部分手牌时，不浪费时间展开悬停
        has_pp = int(me_p.get("resource") or 0) > 0 or bool(me_p.get("extraPpAvailable"))
        if not has_pp and len(ocr_hand) > 0:
            if len(self.known_hand) == hc and not self.hand_needs_full_refresh:
                parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        # Layer 4: 展开手牌 -> 先用展开 OCR 锚定清晰牌 -> 仅对被遮挡/未知槽位悬停读左上高清详情框！
        wl, wt = win.client_left, win.client_top
        parsed_exp = self._expand_hand_and_read(wl, wt, vw, vh)
        exp_hand: List[Dict[str, Any]] = self._sort_and_dedup_hand_cards(
            list((parsed_exp.get("me") or {}).get("hand") or []), vh
        )
        if len(exp_hand) == 0 and hc >= 1:
            time.sleep(0.45)
            parsed_exp = self._expand_hand_and_read(wl, wt, vw, vh)
            exp_hand = self._sort_and_dedup_hand_cards(
                list((parsed_exp.get("me") or {}).get("hand") or []), vh
            )

        # 如果展开态横条 OCR 已经满张且全部高置信度，直接收工！
        if len(exp_hand) == hc and all(float(c.get("confidence", 0.0)) >= 0.74 for c in exp_hand):
            self.known_hand = [dict(c, _verified=True, _cx_hc=hc) for c in exp_hand]
            self.hand_needs_full_refresh = False
            parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.14, vw=vw)
            return

        # 否则构造 hc 个展开槽位，先填充已有高置信度槽，仅对被挡住/缺失的槽逐个悬停读高清详情框！
        slot_xs = self._expanded_hand_slot_xs(hc, vw, vh)
        slots: List[Optional[Dict[str, Any]]] = [None] * hc

        # 1) 如果 known_hand 长度 <= hc 且未要求全刷新，先保留左侧已确认的旧手牌（新牌都在右边）
        if not self.hand_needs_full_refresh and 0 < len(self.known_hand) <= hc:
            for i in range(len(self.known_hand)):
                c = dict(self.known_hand[i])
                c["_cx"] = slot_xs[i]
                c["_cy"] = round(vh * 0.81, 1)
                c["_cx_hc"] = hc
                slots[i] = c

        # 2) 用展开态高置信度 OCR 命中去填充对应位置（按最近槽位匹配）
        for oc in exp_hand:
            if float(oc.get("confidence", 0.0)) < 0.78:
                continue
            ocx = float(oc.get("_cx") or 0.0)
            best_i = min(range(hc), key=lambda i: abs(slot_xs[i] - ocx))
            if abs(slot_xs[best_i] - ocx) <= (0.11 * vh):
                if slots[best_i] is None:
                    slots[best_i] = dict(oc, _verified=True, _cx_hc=hc)
                elif str(slots[best_i].get("cardId")) == str(oc.get("cardId")):
                    # 顺手同步最新动态费用和真实像素坐标
                    slots[best_i]["cost"] = int(oc.get("cost", slots[best_i].get("cost", 0)))
                    slots[best_i]["_cx"] = oc["_cx"]
                    slots[best_i]["_cy"] = oc["_cy"]
                    slots[best_i]["_cx_hc"] = hc

        # 3) 对仍为 None 的未知/被遮挡槽位：先尝试展开态卡图匹配补全，仍未命中再悬停读取左上高清详情框并写入学习缓存！
        art_matcher = getattr(self.reader, "art_matcher", None)
        exp_arr = self._last_expanded_arr if self._last_expanded_arr is not None else arr
        for i in range(hc):
            if slots[i] is not None:
                continue
            hand_crop = (
                extract_hand_art_crop(exp_arr, slot_xs[i], vh * 0.81, vh, expanded=True)
                if (art_matcher is not None and extract_hand_art_crop is not None)
                else None
            )
            if art_matcher is not None and hand_crop is not None:
                infer_cls_fn = getattr(self.reader, "_infer_allowed_classes", None)
                allowed_hand_cls = infer_cls_fn(self.prefer_deck_ids) if callable(infer_cls_fn) else None
                try:
                    art_res = art_matcher.match_art(
                        hand_crop,
                        kind=None,
                        prefer_deck_ids=self.prefer_deck_ids,
                        allowed_classes=allowed_hand_cls,
                    )
                except TypeError:
                    art_res = art_matcher.match_art(hand_crop, kind=None, prefer_deck_ids=self.prefer_deck_ids)
                if art_res is not None:
                    entry = self.reader.matcher.by_id.get(str(art_res.card_id))
                    if entry is not None:
                        slots[i] = {
                            "cardId": entry.card_id,
                            "name": entry.name,
                            "ocrText": art_res.style_name,
                            "confidence": round(float(art_res.score), 3),
                            "cost": entry.cost,
                            "originalCost": entry.cost,
                            "type": entry.card_type,
                            "cls": entry.cls,
                            "attack": entry.attack,
                            "health": entry.health,
                            "tribe": list(entry.tribe or []),
                            "keywords": list(entry.keywords or []),
                            "_cx": round(float(slot_xs[i]), 1),
                            "_cy": round(float(vh * 0.81), 1),
                            "_verified": True,
                            "matchedBy": "art",
                            "artSource": art_res.source,
                        }
                        continue
            inspected = self._hover_inspect_hand_slot(wl, wt, vw, vh, slot_xs[i])
            if inspected is not None:
                slots[i] = inspected
                if art_matcher is not None and hand_crop is not None:
                    art_matcher.learn_from_click(
                        hand_crop,
                        inspected["cardId"],
                        inspected["name"],
                        kind="hand",
                        evolved=False,
                        ocr_text=str(inspected.get("ocrText") or ""),
                    )

        # 组装最终结果并移离手牌区收起
        resolved = [c for c in slots if c is not None]
        for c in resolved:
            if not c.get("_cx_hc"):
                c["_cx_hc"] = hc
        if len(resolved) >= len(ocr_hand) and len(resolved) > 0:
            parsed["me"]["hand"] = resolved
            if len(resolved) == hc:
                self.known_hand = [dict(c) for c in resolved]
                self.hand_needs_full_refresh = False
        elif len(exp_hand) > len(ocr_hand):
            parsed["me"]["hand"] = exp_hand
        elif len(self.known_hand) == hc:
            parsed["me"]["hand"] = [dict(c) for c in self.known_hand]

        self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.12)

    def _is_opponent_turn_fast_pixel(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """
        敌方回合全程零 OCR 静默快路径（< 5ms/帧）：
        仅检测 end_turn 是否亮起（代表切回我方回合）或双方血盾是否消失（代表结算/切场），
        绝不在敌方回合动画期浪费算力扫 OCR/SIFT 或污染场面缓存！
        """
        if self.last_parsed is None:
            return False
        if self.last_parsed.get("phase") != "battle" or self.last_parsed.get("activePlayer") != "opponent":
            return False
        rois = compute_all_rois(vw, vh)
        btn_crop = crop_roi(arr, rois["end_turn"]).astype(np.float32)
        if btn_crop.size == 0:
            return False
        r, g, b = btn_crop[:, :, 0], btn_crop[:, :, 1], btn_crop[:, :, 2]
        # 我方回合结束按钮亮起（蓝色可行 / 黄色无可行动作）-> 切入我方回合，先标记等待抽牌动画落定
        blue_ratio = float(np.mean((b > r + 24.0) & (b > 115.0)))
        yellow_ratio = float(np.mean((r > 175.0) & (g > 145.0) & (b < 95.0)))
        if blue_ratio > 0.08 or yellow_ratio > 0.08:
            self._awaiting_draw_settle = True
            return False
        # 若双方血盾均消失（对局结束进入结算页或转场弹窗），退回全量 OCR 识别「对战」再开按钮
        op_sc = self.reader._red_shield_score(crop_roi(arr, rois["op_hp"]))
        my_sc = max(
            self.reader._red_shield_score(crop_roi(arr, rois["my_hp"])),
            self.reader._red_shield_score(crop_roi(arr, rois["my_hp_exp"])),
        )
        if op_sc < 0.08 and my_sc < 0.08:
            return False
        # 画面全局亮度突变（如大遮挡结算弹窗）时退回全量 OCR
        luma = float(arr[::8, ::8].mean())
        if self.last_opp_frame_luma is not None and abs(luma - self.last_opp_frame_luma) > 36.0:
            return False
        self.last_opp_frame_luma = luma
        return True

    def read_state(self) -> Dict[str, Any]:
        if not self.dry_input:
            self._ensure_game_focus()

        # 对手回合零 OCR 轻量等待快路径（< 5ms/帧）
        arr_fast, win_fast = self.cap.grab()
        vh_f, vw_f, _ = arr_fast.shape
        fast_opp_path = False
        if self._is_opponent_turn_fast_pixel(arr_fast, vw_f, vh_f):
            arr = arr_fast
            parsed = dict(self.last_parsed)
            win = win_fast
            stable = True
            fast_opp_path = True
        else:
            # 若刚从敌方回合切换回我方回合（end_turn 刚亮起），等抽牌与 PP 涨费动画完全落定后再抓帧读场面
            if self._awaiting_draw_settle:
                self._awaiting_draw_settle = False
                time.sleep(0.75)
                arr, win, stable = self.cap.grab_stable(
                    frames=2,
                    interval_sec=0.05,
                    diff_thresh=3.5,
                    timeout_sec=1.2,
                )
            else:
                arr = arr_fast
                win = win_fast
                stable = True
                # 战斗中刚执行动作后若血盾因进化/切回合动画短暂消失，等 0.45s 重抓一次再判定，避开昂贵全屏非战斗 OCR！
                if (
                    self.last_parsed is not None
                    and self.last_parsed.get("phase") == "battle"
                    and (time.time() - self.last_full_ocr_ts) < 8.0
                ):
                    rois_chk = compute_all_rois(vw_f, vh_f)
                    op_sc_chk = self.reader._red_shield_score(crop_roi(arr, rois_chk["op_hp"]))
                    my_sc_chk = max(
                        self.reader._red_shield_score(crop_roi(arr, rois_chk["my_hp"])),
                        self.reader._red_shield_score(crop_roi(arr, rois_chk["my_hp_exp"])),
                    )
                    if op_sc_chk < 0.08 and my_sc_chk < 0.08:
                        time.sleep(0.45)
                        arr, win = self.cap.grab()
            # 读场面之前先清理左上角残留卡牌详情浮窗（防止遮挡最左侧护符/随从导致漏检）
            vh_p, vw_p, _ = arr.shape
            rois_pre = compute_all_rois(vw_p, vh_p)
            op_sc_pre = self.reader._red_shield_score(crop_roi(arr, rois_pre["op_hp"]))
            my_sc_pre = max(
                self.reader._red_shield_score(crop_roi(arr, rois_pre["my_hp"])),
                self.reader._red_shield_score(crop_roi(arr, rois_pre["my_hp_exp"])),
            )
            if self._can_auto_input() and not emergency_stop_pressed():
                if (op_sc_pre >= 0.08 or my_sc_pre >= 0.08) and self.reader._detect_detail_panel_open(
                    crop_roi(arr, rois_pre["detail_panel"])
                ):
                    self._dismiss_detail_popup(win.client_left, win.client_top, vw_p, vh_p)
                    time.sleep(0.06)
                    arr, win = self.cap.grab()
                    vh_p, vw_p, _ = arr.shape
                    rois_pre = compute_all_rois(vw_p, vh_p)
                    op_sc_pre = self.reader._red_shield_score(crop_roi(arr, rois_pre["op_hp"]))
                    my_sc_pre = max(
                        self.reader._red_shield_score(crop_roi(arr, rois_pre["my_hp"])),
                        self.reader._red_shield_score(crop_roi(arr, rois_pre["my_hp_exp"])),
                    )
            rec_trk_fast = self._read_latest_tracker_record(max_age_sec=180.0)
            in_battle_shield = (op_sc_pre >= 0.08 or my_sc_pre >= 0.08)
            if rec_trk_fast is not None and in_battle_shield:
                # battle_tracker 在线且血盾在场：跳过 1.87s 重型视觉 OCR，直接走 <5ms 内存同步
                parsed = {
                    "phase": "battle",
                    "activePlayer": "me",
                    "viewport": {"width": vw_p, "height": vh_p},
                    "me": {"boardSlots": []},
                    "opponent": {"boardSlots": []},
                    "actionButton": None,
                }
            else:
                parsed = self.reader.read_frame(
                    arr,
                    prefer_deck_ids=self.prefer_deck_ids,
                    scan_board=(rec_trk_fast is None),
                    skip_art_match=True,
                )
            self.last_full_ocr_ts = time.time()
            if parsed.get("activePlayer") == "opponent":
                self.last_opp_frame_luma = float(arr[::8, ::8].mean())
            else:
                self.last_opp_frame_luma = None

        # 事件驱动落场动态轮询：仅在无 battle_tracker 时才依赖视觉轮询，避免无谓阻塞
        now_poll = time.time()
        tracker_online_now = self._read_latest_tracker_record(max_age_sec=180.0) is not None
        need_f_poll = (not tracker_online_now) and (self.expected_my_followers_min > 0 and now_poll < self.expected_my_followers_deadline)
        need_a_poll = (not tracker_online_now) and (self.expected_my_amulets_min > 0 and now_poll < self.expected_my_amulets_deadline)
        me_poll0 = parsed.get("me") or {}
        ep_blackout0 = (
            (not tracker_online_now)
            and parsed.get("phase") == "battle"
            and parsed.get("activePlayer") == "me"
            and (not self.evolved_this_turn)
            and (
                (self.last_valid_my_ep > 0 and int(me_poll0.get("epRemaining") or 0) == 0)
                or (self.last_valid_my_sep > 0 and int(me_poll0.get("sepRemaining") or 0) == 0)
            )
        )
        if parsed.get("phase") == "battle" and parsed.get("activePlayer") == "me" and (need_f_poll or need_a_poll or ep_blackout0):
            ep_dl = (now_poll + 2.2) if ep_blackout0 else 0.0
            max_dl = max(
                self.expected_my_followers_deadline if need_f_poll else 0.0,
                self.expected_my_amulets_deadline if need_a_poll else 0.0,
                ep_dl,
            )
            while time.time() < max_dl:
                if emergency_stop_pressed():
                    break
                now_loop = time.time()
                cur_me_p = parsed.get("me") or {}
                cur_me_slots = cur_me_p.get("boardSlots") or []
                cur_f_cnt = sum(1 for s in cur_me_slots if s.get("kind") == "follower")
                cur_a_cnt = sum(1 for s in cur_me_slots if s.get("kind") == "amulet")
                ep_blackout_cur = (
                    parsed.get("phase") == "battle"
                    and parsed.get("activePlayer") == "me"
                    and (not self.evolved_this_turn)
                    and (
                        (self.last_valid_my_ep > 0 and int(cur_me_p.get("epRemaining") or 0) == 0)
                        or (self.last_valid_my_sep > 0 and int(cur_me_p.get("sepRemaining") or 0) == 0)
                    )
                )
                f_ok = (not need_f_poll) or (now_loop >= self.expected_my_followers_deadline) or (cur_f_cnt >= self.expected_my_followers_min and now_loop >= self.expected_board_min_wait_until)
                a_ok = (not need_a_poll) or (now_loop >= self.expected_my_amulets_deadline) or (cur_a_cnt >= self.expected_my_amulets_min and now_loop >= self.expected_board_min_wait_until)
                ep_ok = (not ep_blackout0) or (now_loop >= ep_dl) or (not ep_blackout_cur)
                if parsed.get("phase") in ("result", "lobby"):
                    break
                if parsed.get("phase") == "battle" and parsed.get("activePlayer") == "me" and f_ok and a_ok and ep_ok:
                    break
                time.sleep(0.28)
                arr, win = self.cap.grab()
                parsed = self.reader.read_frame(
                    arr,
                    prefer_deck_ids=self.prefer_deck_ids,
                    scan_board=True,
                    skip_art_match=True,
                )
        self.expected_my_followers_min = 0
        self.expected_my_followers_deadline = 0.0
        self.expected_my_amulets_min = 0
        self.expected_my_amulets_deadline = 0.0
        self.expected_board_min_wait_until = 0.0

        phase_now = parsed.get("phase", "battle")
        if phase_now in ("result", "lobby", "mulligan"):
            # 换牌阶段保留已记下的手牌留存信息；结算/大厅彻底重置整局记忆
            # 回合切换过场横幅 (loading) 绝不清空当前对局的回合数、手牌账本与场上缓存！
            self._reset_match_memory(keep_hand=(phase_now == "mulligan"))
        elif phase_now == "battle":
            if parsed.get("activePlayer") == "me":
                self._dark_blue_stall_frames = 0
            # 选目标 / 选模式暗幕防误判敌方回合死锁：暗幕下右侧圆球字消失且呈深蓝而非敌方红球
            if (
                not fast_opp_path
                and parsed.get("activePlayer") == "opponent"
                and self._can_auto_input()
            ):
                vh_d, vw_d, _ = arr.shape
                me_pp_d = int((parsed.get("me") or {}).get("resource") or 0)
                me_max_pp_d = int((parsed.get("me") or {}).get("maxResource") or 0)
                op_max_pp_d = int((parsed.get("opponent") or {}).get("maxResource") or 0)
                is_dark_blue = self._is_end_turn_dark_blue(arr, vw_d, vh_d)
                is_no_txt_dark_blue = self._is_end_turn_no_text_dark_blue(arr, vw_d, vh_d)
                if is_dark_blue:
                    self._dark_blue_stall_frames += 1
                else:
                    self._dark_blue_stall_frames = 0
                same_turn_drop = (self.last_active == "me" and not self.just_ended_turn)
                state_proves_my_turn = is_dark_blue and (op_max_pp_d == 0) and (
                    me_pp_d > 0 or me_max_pp_d > 0 or same_turn_drop
                )
                force_target = (
                    state_proves_my_turn
                    or (is_no_txt_dark_blue and self._dark_blue_stall_frames >= 2)
                    or (self._dark_blue_stall_frames >= 3)
                )
                if is_dark_blue or same_turn_drop:
                    wl_d, wt_d = win.client_left, win.client_top
                    res_kind = self._resolve_pending_prompt_mouse(
                        arr,
                        wl_d,
                        wt_d,
                        vw_d,
                        vh_d,
                        parsed,
                        force_target=force_target,
                        prefer_cancel=True,
                    )
                    if res_kind:
                        self._dark_blue_stall_frames = 0
                        time.sleep(0.32)
                        arr, win, _ = self.cap.grab_stable(frames=2, interval_sec=0.05, timeout_sec=0.8)
                        parsed = self.reader.read_frame(
                            arr,
                            prefer_deck_ids=self.prefer_deck_ids,
                            scan_board=True,
                            skip_art_match=True,
                        )
                        phase_now = parsed.get("phase", "battle")

            # 数值防瞬跳护栏（防单帧动画遮挡导致 HP=0 / PP=0/0 / 首帧 10/10 / handCount 缩水）
            if not fast_opp_path:
                me_p = parsed.get("me") or {}
                op_p = parsed.get("opponent") or {}
                raw_my_hp = int(me_p.get("health") or 0)
                raw_op_hp = int(op_p.get("health") or 0)
                if parsed.get("activePlayer") == "me":
                    if raw_my_hp <= 0 or (self.last_active == "me" and (self.last_valid_my_hp - raw_my_hp) >= 8):
                        me_p["health"] = self.last_valid_my_hp
                    else:
                        self.last_valid_my_hp = raw_my_hp
                    if raw_op_hp <= 0:
                        op_p["health"] = self.last_valid_op_hp
                    else:
                        self.last_valid_op_hp = raw_op_hp
                raw_my_pp = int(me_p.get("resource") or 0)
                raw_max_pp = int(me_p.get("maxResource") or 0)
                pp_drop_glitch = (
                    self.last_active == "me"
                    and raw_max_pp > 0
                    and time.time() < self.last_play_pp_deadline
                    and self.last_play_expected_min_pp >= 2
                    and raw_my_pp <= max(0, self.last_play_expected_min_pp - 3)
                )
                pp_zero_glitch = (
                    raw_my_pp == 0
                    and raw_max_pp > 0
                    and time.time() < self.last_play_pp_deadline
                    and self.last_play_expected_min_pp >= 1
                ) or pp_drop_glitch
                if parsed.get("activePlayer") == "me" and (raw_max_pp <= 0 or pp_zero_glitch):
                    time.sleep(0.35)
                    arr_pp, win_pp = self.cap.grab()
                    parsed_pp = self.reader.read_frame(
                        arr_pp,
                        prefer_deck_ids=self.prefer_deck_ids,
                        scan_board=False,
                    )
                    me_pp2 = parsed_pp.get("me") or {}
                    r2_my = int(me_pp2.get("resource") or 0)
                    r2_max = int(me_pp2.get("maxResource") or 0)
                    if r2_max > 0 and (not pp_zero_glitch or r2_my >= max(1, self.last_play_expected_min_pp - 1)):
                        raw_my_pp, raw_max_pp = r2_my, r2_max
                        me_p["resource"] = r2_my
                        me_p["maxResource"] = r2_max
                        arr, win = arr_pp, win_pp
                    elif pp_zero_glitch and r2_my == 0 and raw_max_pp > 0:
                        if self.last_play_expected_min_pp >= 2 and self.last_valid_my_pp >= self.last_play_expected_min_pp:
                            # 刚打低费牌预期仍有 >=2 PP 却连续两帧读出 0（常见于特效遮挡费用数字），用预期下限保底防整回合空过
                            fallback_pp = min(raw_max_pp + 1, int(self.last_play_expected_min_pp))
                            me_p["resource"] = fallback_pp
                            raw_my_pp = fallback_pp
                        else:
                            # 确认二次仍为 0 且预期 <= 1 时才信任真的耗尽了费用
                            self.last_play_expected_min_pp = 0
                            self.last_play_pp_deadline = 0.0
                    elif raw_max_pp <= 0 and self.last_valid_max_pp > 0:
                        if self.last_active == "opponent":
                            est_max = min(10, self.last_valid_max_pp + 1)
                            me_p["maxResource"] = est_max
                            me_p["resource"] = est_max
                            raw_my_pp, raw_max_pp = est_max, est_max
                        else:
                            me_p["maxResource"] = self.last_valid_max_pp
                            me_p["resource"] = self.last_valid_my_pp
                            raw_my_pp, raw_max_pp = self.last_valid_my_pp, self.last_valid_max_pp

                est_turn = self.turn_counter + (
                    1 if (self.seen_my_first_turn and parsed.get("activePlayer") == "me" and self.last_active == "opponent") else 0
                )
                if self.last_valid_max_pp == 0 and est_turn <= 3 and raw_max_pp >= 8:
                    # 首帧前 3 回合突然读出 10/10（通常扫到敌方或特效文字），限幅到当前回合并拒绝污染锚点
                    cap_pp = max(1, min(3, int(est_turn)))
                    me_p["maxResource"] = cap_pp
                    me_p["resource"] = min(raw_my_pp, cap_pp)
                elif self.last_valid_max_pp > 0 and (
                    raw_max_pp > self.last_valid_max_pp + 2
                    or (self.last_active == "me" and raw_max_pp > self.last_valid_max_pp)
                ):
                    me_p["maxResource"] = self.last_valid_max_pp
                    if raw_my_pp > self.last_valid_max_pp + 1:
                        me_p["resource"] = min(self.last_valid_my_pp, self.last_valid_max_pp + 1)
                elif 1 <= raw_max_pp <= 10:
                    self.last_valid_max_pp = raw_max_pp
                    self.last_valid_my_pp = raw_my_pp

                hc_raw = int(me_p.get("handCount") or 0)
                deck_raw = int(me_p.get("deckCount") or 0)
                if (
                    parsed.get("activePlayer") == "me"
                    and len(self.known_hand) >= 2
                    and hc_raw < len(self.known_hand)
                    and (
                        deck_raw == 0
                        or parsed.get("handLayout") != "expanded"
                        or (len(self.known_hand) - hc_raw) >= 2
                        or (len(self.known_hand) >= 3 and hc_raw <= 1 and deck_raw <= 1)
                    )
                ):
                    me_p["handCount"] = len(self.known_hand)

                # EP/SEP 防瞬跌 0 守卫：仅在无 battle_tracker 时才走视觉 0.35s 重抓
                if parsed.get("activePlayer") == "me" and not tracker_online_now:
                    raw_my_ep = int(me_p.get("epRemaining") or 0)
                    raw_my_sep = int(me_p.get("sepRemaining") or 0)
                    if (
                        (not self.evolved_this_turn)
                        and (
                            (self.last_valid_my_ep > 0 and raw_my_ep == 0)
                            or (self.last_valid_my_sep > 0 and raw_my_sep == 0)
                        )
                    ):
                        time.sleep(0.35)
                        arr_ep, win_ep = self.cap.grab()
                        parsed_ep = self.reader.read_frame(
                            arr_ep,
                            prefer_deck_ids=self.prefer_deck_ids,
                            scan_board=True,
                            skip_art_match=True,
                        )
                        me_ep2 = parsed_ep.get("me") or {}
                        ep2 = int(me_ep2.get("epRemaining") or 0)
                        sep2 = int(me_ep2.get("sepRemaining") or 0)
                        if parsed_ep.get("phase") == "battle" and parsed_ep.get("activePlayer") == "me" and (ep2 > 0 or sep2 > 0):
                            # 保留前一步已经兜底修好的血量/PP/手牌数（若重抓帧该项意外丢失），并对仍为 0 的那一边继承锚点
                            if ep2 == 0 and self.last_valid_my_ep > 0:
                                ep2 = self.last_valid_my_ep
                                me_ep2["epRemaining"] = ep2
                            if sep2 == 0 and self.last_valid_my_sep > 0:
                                sep2 = self.last_valid_my_sep
                                me_ep2["sepRemaining"] = sep2
                            if int(me_ep2.get("health") or 0) <= 0:
                                me_ep2["health"] = int(me_p.get("health") or self.last_valid_my_hp)
                            if int(me_ep2.get("maxResource") or 0) <= 0:
                                me_ep2["maxResource"] = int(me_p.get("maxResource") or self.last_valid_max_pp)
                                me_ep2["resource"] = int(me_p.get("resource") or self.last_valid_my_pp)
                            if len(self.known_hand) >= 2 and int(me_ep2.get("handCount") or 0) < len(self.known_hand):
                                me_ep2["handCount"] = len(self.known_hand)
                            parsed = parsed_ep
                            arr, win = arr_ep, win_ep
                            me_p = me_ep2
                            self.last_valid_my_ep = ep2
                            self.last_valid_my_sep = sep2
                        else:
                            me_p["epRemaining"] = self.last_valid_my_ep
                            me_p["sepRemaining"] = self.last_valid_my_sep
                    elif raw_my_ep > 0 or raw_my_sep > 0 or self.evolved_this_turn:
                        self.last_valid_my_ep = raw_my_ep
                        self.last_valid_my_sep = raw_my_sep
            vh_trk, vw_trk, _ = arr.shape
            tracker_ok = self._apply_tracker_to_parsed(parsed, vw_trk, vh_trk)
            active = parsed["activePlayer"]
            raw_max_pp_now = int((parsed.get("me") or {}).get("maxResource") or 0)
            if active == "me":
                turn_entered = False
                if not self.seen_my_first_turn:
                    self.seen_my_first_turn = True
                    turn_entered = True
                    if 1 <= raw_max_pp_now <= 10:
                        self.turn_counter = raw_max_pp_now
                    else:
                        self.turn_counter = 1
                elif self.last_active == "opponent":
                    self.turn_counter += 1
                    turn_entered = True
                    if 1 <= raw_max_pp_now <= 10 and self.turn_counter > raw_max_pp_now + 1:
                        self.turn_counter = raw_max_pp_now
                elif 1 <= raw_max_pp_now <= 10 and self.turn_counter > raw_max_pp_now + 1:
                    self.turn_counter = raw_max_pp_now
                if turn_entered:
                    prev_hc = len(self.known_hand)
                    if 0 < prev_hc < 9 and int((parsed.get("me") or {}).get("handCount") or 0) <= prev_hc:
                        # 回合切换抽牌后若 handCount 未同步增加（十有八九漏读新牌），强制展开复核手牌槽位避免偏移误出
                        self.hand_needs_full_refresh = True
                    self.evolved_this_turn = False
                    self.evolved_unit_cid_this_turn = 0
                    self.evolved_unit_mode_this_turn = ""
                    self.acted_this_turn = False
                    self.just_ended_turn = False
                    self.last_play_expected_min_pp = 0
                    self.last_play_pp_deadline = 0.0
                    self.attacked_sigs_this_turn.clear()
                    self.activated_amulets_this_turn.clear()
                    self.activated_amulet_ids_this_turn.clear()
                    self.activated_tribes_this_turn.clear()
                    self.recent_played_cards.clear()
                    for s_k in ("me", "opponent"):
                        self.board_cache[s_k] = [
                            c for c in self.board_cache.get(s_k, [])
                            if int(c.get("missedFrames") or 0) == 0
                        ]
                    for c in self.board_cache.get("me", []):
                        c["hasActivatedThisTurn"] = False
                        c["hasAttackedThisTurn"] = False
                        c["evolvedThisTurnUnit"] = False
                        c["playedThisTurnFromHand"] = False
                    # 对带倒计数的我方纹章自动递减 1（零额外点查！）
                    for sidx, emb in list(self.emblem_cache["me"].items()):
                        if emb.get("countdown") is not None:
                            emb["countdown"] = max(0, int(emb["countdown"]) - 1)
                            if emb["countdown"] <= 0:
                                self.emblem_cache["me"].pop(sidx, None)
            elif active != "me":
                self.evolved_this_turn = False
                self.attacked_sigs_this_turn.clear()
                self.activated_amulets_this_turn.clear()
                self.activated_amulet_ids_this_turn.clear()
                self.activated_tribes_this_turn.clear()
                for c in self.board_cache.get("me", []):
                    c["hasActivatedThisTurn"] = False
                    c["hasAttackedThisTurn"] = False
                    c["evolvedThisTurnUnit"] = False
            self.last_active = active
            if not fast_opp_path:
                if not self.tracker_synced_this_frame:
                    # 1) 全生命周期手牌追踪 + 缺牌/遮挡牌自动悬停左上详情框补全真实 cardId 与实时费用
                    self._sync_and_inspect_hand(arr, win, parsed)
                    # 2) 同步/左键点查未知场上卡牌（我方+敌方真实 cardId）+ 纹章区像素差分检查（双方 emblems 真实 cardId）
                    self._sync_and_inspect_board_cards(arr, win, parsed)
                    self._sync_and_inspect_emblems(arr, win, parsed)
        self.last_parsed = parsed
        self.last_parsed_ts = time.time()
        active = parsed["activePlayer"]

        # 翻译为标准 cardbot GameState 形状（隐藏信息 opponent.hand 恒为 null）
        me_raw = parsed["me"]
        op_raw = parsed["opponent"]

        def build_units(raw_side: Dict[str, Any], side_tag: str) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
            followers: List[Dict[str, Any]] = []
            amulets: List[Dict[str, Any]] = []
            vh_now = float(parsed.get("viewport", {}).get("height") or 900)
            for idx, s in enumerate(raw_side.get("boardSlots") or []):
                if s.get("kind") == "follower":
                    kws = list(s.get("keywords") or [])
                    can_atk = bool(s.get("canAttack", False))
                    can_atk_leader = bool(s.get("canAttackLeader", can_atk))
                    atk_v = int(s.get("attack", 1))
                    hp_v = int(s.get("health", 1))
                    cid_v = int(s.get("cardId") or 0)
                    scx_v = float(s.get("_cx") or 0.0)
                    born_turn = int(s.get("bornTurn") or self.turn_counter)
                    cannot_atk = bool(s.get("cannotAttack", False))
                    g_sides = int(s.get("greenSidesHit") or 0)
                    g_ratio = float(s.get("greenGlowRatio") or 0.0)
                    is_ghost_stat = (cid_v == 0 and atk_v == 1 and hp_v >= 7)
                    if not (self.tracker_synced_this_frame and bool(s.get("trackerLegal"))):
                        # 跨回合存活保底：仅对已确认身份或非异常身材且有明显绿光的上回合驻场随从启用，绝不对空气假槽位 (1/7*, 1/12*) 强开打脸！
                        if (
                            side_tag == "me"
                            and active == "me"
                            and not cannot_atk
                            and born_turn < self.turn_counter
                            and (cid_v > 0 or (can_atk and not is_ghost_stat and g_sides >= 3 and g_ratio >= 0.085))
                        ):
                            can_atk = True
                            can_atk_leader = True
                        # 召唤失调硬规则守卫：本回合刚下场 (born_turn == turn_counter) 的我方随从，
                        # 绝不允许立绘/特效假绿光误报成“不用进化就能直接打脸”（根治戏法女巫等不进化、溢出 EP！）
                        # 若非本回合从手牌打出认领、且已确认身份或视觉检出无异常强三边全绿光，则信任视觉绿框（避免上回合站场怪首现被误杀）
                        strong_green_leader = (
                            not bool(s.get("playedThisTurnFromHand", False))
                            and not bool(s.get("evolvedThisTurnUnit", False))
                            and not is_ghost_stat
                            and g_sides >= 3
                            and g_ratio >= (0.075 if cid_v > 0 else 0.085)
                        )
                        if side_tag == "me" and active == "me" and born_turn >= self.turn_counter:
                            if strong_green_leader and not cannot_atk:
                                can_atk = True
                                can_atk_leader = True
                            else:
                                has_storm = ("疾驰" in kws)
                                has_rush = ("突进" in kws) or bool(s.get("evolvedThisTurnUnit", False))
                                if not has_storm:
                                    can_atk_leader = False
                                else:
                                    can_atk = True
                                    can_atk_leader = True
                                if has_rush and not cannot_atk:
                                    can_atk = True
                                elif not has_storm:
                                    # 刚下场且既无疾驰、又无突进、又未进化 -> 强制召唤失调，不可攻击！
                                    can_atk = False
                                    can_atk_leader = False
                    # 优先使用实例级 hasAttackedThisTurn；仅未识别且非突进/疾驰的新槽才回落全局坐标兜底（杜绝死掉的 4/2 迷人怪兽旧坐标误杀超进化新召的 4/2 突进！）
                    has_attacked = bool(s.get("hasAttackedThisTurn", False))
                    has_rush_or_storm = ("突进" in kws) or ("疾驰" in kws) or bool(s.get("evolvedThisTurnUnit", False))
                    if side_tag == "me" and not has_attacked and cid_v == 0 and not has_rush_or_storm:
                        tol_x = 0.085 * vh_now
                        if any(abs(scx_v - acx) < tol_x and atk_v == aatk for acx, aatk in self.attacked_sigs_this_turn):
                            has_attacked = True
                    if side_tag == "me" and has_attacked:
                        can_atk = False
                        can_atk_leader = False
                    if cid_v == 0 and is_ghost_stat:
                        can_atk_leader = False
                    if cannot_atk:
                        can_atk = False
                        can_atk_leader = False
                    attack_state = (
                        "can_attack_leader"
                        if can_atk_leader
                        else ("can_attack_follower_only" if can_atk else "cannot_attack")
                    )
                    grants: List[str] = []
                    if "守护" in kws:
                        grants.append("guard")
                    if "疾驰" in kws:
                        grants.append("storm")
                        grants.append("canHitLeader")
                    if "潜行" in kws or "潜伏" in kws:
                        grants.append("stealth")
                    if "屏障" in kws:
                        grants.append("barrier")
                    if "必杀" in kws or "毁灭" in kws:
                        grants.append("destroy")
                        grants.append("bane")
                    if "吸血" in kws or "虹吸" in kws:
                        grants.append("drain")
                    if "威压" in kws:
                        grants.append("intimidate")
                    if (side_tag == "me" and can_atk and not can_atk_leader) or ("突进" in kws):
                        if "rush" not in grants:
                            grants.append("rush")
                    cid_v = int(s.get("cardId") or 0)
                    followers.append({
                        "uid": f"live-{side_tag}-f-{idx}",
                        "cardId": cid_v,
                        "cardType": "follower",
                        "name": str(s.get("name") or f"随从#{idx}"),
                        "attack": atk_v,
                        "health": int(s.get("health", 1)),
                        "maxHealth": int(s.get("health", 1)),
                        "canAttack": can_atk,
                        "canAttackLeader": can_atk_leader,
                        "attackState": attack_state,
                        "hasAttackedThisTurn": has_attacked,
                        "evolved": bool(s.get("evolved", False)),
                        "superEvolved": bool(s.get("superEvolved", False)),
                        "keywords": kws,
                        "grants": grants,
                        "tempGrants": [],
                        "hasCenterBadge": bool(s.get("hasCenterBadge", False)),
                        "badgeKind": str(s.get("badgeKind") or "none"),
                        "hasEffectFlag": bool(s.get("hasEffectFlag", False)),
                        "needsInspect": bool(s.get("needsInspect", False)),
                        "isVanilla": bool(s.get("isVanilla", False)),
                        "matchedBy": str(s.get("matchedBy") or "none"),
                        "artSource": str(s.get("artSource") or ""),
                        "artScore": float(s.get("artScore") or 0.0),
                        "artStyleName": str(s.get("artStyleName") or ""),
                        "greenGlowRatio": float(s.get("greenGlowRatio") or 0.0),
                        "greenSidesHit": int(s.get("greenSidesHit") or 0),
                        "_cx": s.get("_cx"),
                        "_cy": s.get("_cy"),
                    })
                else:
                    cid_v = int(s.get("cardId") or 0)
                    scx_v = float(s.get("_cx") or 0.0)
                    has_act = bool(s.get("hasActivatedThisTurn", False))
                    if side_tag == "me" and not has_act:
                        tol_x = 0.085 * vh_now
                        if cid_v in self.activated_amulet_ids_this_turn:
                            has_act = True
                        elif any(
                            abs(scx_v - acx) < tol_x and (acid == 0 or cid_v == 0 or acid == cid_v)
                            for acx, acid in self.activated_amulets_this_turn
                        ):
                            has_act = True
                    amulets.append({
                        "uid": f"live-{side_tag}-a-{idx}",
                        "cardId": cid_v,
                        "cardType": "amulet",
                        "name": str(s.get("name") or f"护符#{idx}"),
                        "stack": int(s.get("stack", 1)),
                        "canActivate": bool(s.get("canActivate", False)) and not has_act,
                        "hasActivatedThisTurn": has_act,
                        "keywords": list(s.get("keywords") or []),
                        "grants": [],
                        "tempGrants": [],
                        "matchedBy": str(s.get("matchedBy") or "none"),
                        "artSource": str(s.get("artSource") or ""),
                        "artScore": float(s.get("artScore") or 0.0),
                        "artStyleName": str(s.get("artStyleName") or ""),
                        "_cx": s.get("_cx"),
                        "_cy": s.get("_cy"),
                    })
            return followers, amulets

        me_board, me_amulets = build_units(me_raw, "me")
        op_board, op_amulets = build_units(op_raw, "op")
        me_emblems = [dict(v) for _, v in sorted(self.emblem_cache["me"].items())]
        op_emblems = [dict(v) for _, v in sorted(self.emblem_cache["opponent"].items())]

        state = {
            "phase": parsed.get("phase", "battle"),
            "matchResult": parsed.get("matchResult"),
            "actionButton": parsed.get("actionButton"),
            "uiButtons": parsed.get("uiButtons"),
            "mulliganCards": parsed.get("mulliganCards"),
            "turn": max(self.turn_counter, me_raw["maxResource"] or 1),
            "mySeat": parsed.get("mySeat") or ("second" if me_raw["extraPpAvailable"] else "first"),
            "activePlayer": active,
            "stable": stable,
            "trackerSeq": int(parsed.get("trackerSeq") or 0),
            "trackerLegal": parsed.get("trackerLegal"),
            "trackerCandidates": parsed.get("trackerCandidates"),
            "focusedCard": parsed.get("focusedCard"),
            "playedByOpponent": list(self.played_by_opponent),
            "me": {
                "heroClass": me_raw["hand"][0].get("cls", "巫师") if me_raw["hand"] else "巫师",
                "health": me_raw["health"],
                "maxHealth": me_raw.get("maxHealth", 20),
                "resource": me_raw["resource"],
                "maxResource": me_raw["maxResource"],
                "epRemaining": me_raw["epRemaining"],
                "sepRemaining": me_raw["sepRemaining"],
                "evolvedThisTurn": bool(self.evolved_this_turn),
                "activatedTribesThisTurn": list(self.activated_tribes_this_turn),
                "hand": me_raw["hand"],
                "handCount": me_raw["handCount"],
                "deckCount": me_raw["deckCount"],
                "cemetery": {"count": me_raw["cemeteryCount"], "entries": []},
                "board": me_board,
                "amulets": me_amulets,
                "emblems": me_emblems,
                "extraPp": {
                    "available": me_raw["extraPpAvailable"],
                    "uses": 0,
                    "total": 2,
                    "usedThisTurn": bool(me_raw.get("extraPpUsedThisTurn", False)),
                },
                "counters": {},
            },
            "opponent": {
                "heroClass": "未知",
                "health": op_raw["health"],
                "maxHealth": op_raw.get("maxHealth", 20),
                "resource": op_raw["resource"],
                "maxResource": op_raw["maxResource"],
                "epRemaining": op_raw["epRemaining"],
                "sepRemaining": op_raw["sepRemaining"],
                "hand": None,
                "handCount": op_raw["handCount"],
                "deckCount": op_raw["deckCount"],
                "cemetery": {"count": op_raw["cemeteryCount"], "entries": []},
                "board": op_board,
                "amulets": op_amulets,
                "emblems": op_emblems,
            },
        }
        return state

    def _focus_hand_card(
        self,
        hand_index: int,
        expected_card_id: Optional[str] = None,
    ) -> Tuple[bool, str, Optional[Dict[str, Any]], int]:
        """
        100% 纯虚拟手柄选牌闭环（零物理鼠标键盘占用）：
        1. 先用红盾像素闭环确认手牌进入展开态；
        2. 优先用展开态 OCR 实测 _cx 定位（严禁用局部 OCR 下标误套全局 5~9 槽坐标），缺省回退 known_hand + _expanded_hand_slot_xs；
        3. 用左上角弹出的详情浮窗 read_clicked_card_detail 核验 cardId，若不一致自动探测左右邻槽补正。
        返回 (ok, note, target_card_dict, resolved_slot_index)。
        """
        assert self.gp is not None and self.servo is not None
        focused_win = self._ensure_game_focus()
        last_reason = "unknown"
        resolved_card: Optional[Dict[str, Any]] = None
        resolved_slot = hand_index

        arr_pre, win_pre = self.cap.grab()
        vh, vw, _ = arr_pre.shape
        wl, wt = win_pre.client_left, win_pre.client_top
        self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.24)

        arr0 = self._grab_rgb()
        vh, vw, _ = arr0.shape
        is_exp = self._is_hand_expanded_pixel(arr0, vw, vh)
        cur0 = self._read_expanded_hand_fast(arr0) if is_exp else self.reader.read_frame(arr0, prefer_deck_ids=self.prefer_deck_ids, scan_board=False)
        ocr_hand = self._sort_and_dedup_hand_cards(cur0.get("me", {}).get("hand", []), vh)
        hc_est = max(
            len(self.known_hand),
            int((cur0.get("me") or {}).get("handCount") or 0),
            len(ocr_hand),
            hand_index + 1,
        )
        slot_xs = self._expanded_hand_slot_xs(hc_est, vw, vh)

        def _nearest_slot(cx_val: float) -> int:
            return min(range(len(slot_xs)), key=lambda i: abs(slot_xs[i] - cx_val))

        target_card: Optional[Dict[str, Any]] = None
        target_slot: Optional[int] = None
        target_tx: Optional[float] = None

        # 1) 优先按 expected_card_id 从当前展开态 OCR 命中（直接使用实测 _cx，绝不拿局部下标索引 slot_xs）
        if expected_card_id:
            for c in ocr_hand:
                if str(c.get("cardId")) == str(expected_card_id) and c.get("_cx") is not None:
                    target_card = dict(c)
                    target_tx = float(c["_cx"])
                    target_slot = _nearest_slot(target_tx)
                    break

        # 2) 无指定 ID 且 OCR 张数完整时，按 hand_index 取 OCR 槽位
        if target_card is None and not expected_card_id and 0 <= hand_index < len(ocr_hand):
            c_at = ocr_hand[hand_index]
            target_card = dict(c_at)
            target_tx = float(c_at["_cx"]) if c_at.get("_cx") is not None else slot_xs[min(hand_index, len(slot_xs) - 1)]
            target_slot = _nearest_slot(target_tx)

        # 3) 回退已同步的 known_hand 账本 + 展开基准坐标
        if target_card is None and self.known_hand:
            if 0 <= hand_index < len(self.known_hand):
                k_at = self.known_hand[hand_index]
                if not expected_card_id or str(k_at.get("cardId")) == str(expected_card_id):
                    target_card = dict(k_at)
                    target_slot = min(hand_index, len(slot_xs) - 1)
            if target_card is None and expected_card_id:
                for ki, kc in enumerate(self.known_hand):
                    if str(kc.get("cardId")) == str(expected_card_id):
                        target_card = dict(kc)
                        target_slot = min(ki, len(slot_xs) - 1)
                        break
            if target_card is not None and target_slot is not None:
                target_tx = slot_xs[target_slot]
                tcx_raw = target_card.get("_cx")
                if tcx_raw is not None and abs(float(tcx_raw) - target_tx) <= (0.085 * vh):
                    target_tx = float(tcx_raw)

        # 4) 最后按传入 hand_index 尝试基准槽位坐标
        if target_tx is None:
            fallback_slot = max(0, min(len(slot_xs) - 1, hand_index))
            target_slot = fallback_slot
            target_tx = slot_xs[fallback_slot]
            if 0 <= hand_index < len(ocr_hand):
                target_card = dict(ocr_hand[hand_index])

        candidate_slots: List[Tuple[int, float]] = [(int(target_slot), float(target_tx))]
        for off in (-1, 1):
            ns = int(target_slot) + off
            if 0 <= ns < len(slot_xs) and all(ns != s0 for s0, _ in candidate_slots):
                candidate_slots.append((ns, float(slot_xs[ns])))

        ty = vh * 0.845
        for attempt_i, (cand_slot, tx) in enumerate(candidate_slots[:3]):
            if emergency_stop_pressed():
                last_reason = "emergency_stop_f12"
                break
            resolved_slot = cand_slot
            ok_move, cur_pos = self.servo.move_to(
                self._grab_rgb, tx, ty, tol_px=26.0, max_steps=6, stop_check=emergency_stop_pressed
            )
            if not ok_move:
                last_reason = f"servo_miss(win_fg={focused_win},cur={cur_pos},dst=({int(tx)},{int(ty)}))"
                continue

            time.sleep(0.16)
            arr_chk = self._grab_rgb()
            det = self.reader.read_clicked_card_detail(arr_chk, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
            if det and int(det.get("cardId") or 0) > 0:
                if not expected_card_id or str(det.get("cardId")) == str(expected_card_id):
                    resolved_card = self._hand_entry_from_detail(det, tx, ty)
                    return True, f"focused_ok({det.get('name')},slot={cand_slot})", resolved_card, cand_slot
                last_reason = f"detail_mismatch(slot={cand_slot},got={det.get('cardId')}:{det.get('name')},want={expected_card_id})"
                if attempt_i == 0 and not self._is_hand_expanded_pixel(arr_chk, vw, vh):
                    self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.22)
            else:
                last_reason = (
                    f"no_detail_popup(attempt={attempt_i},slot={cand_slot},"
                    f"exp={self._is_hand_expanded_pixel(arr_chk, vw, vh)},pos={cur_pos})"
                )
                if attempt_i == 0 and not self._is_hand_expanded_pixel(arr_chk, vw, vh):
                    self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.24)

        try:
            AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
            Image.fromarray(self._grab_rgb()).save(AUTO_PLAY_LOGS / "live_last_focus_fail.png")
        except Exception:
            pass
        return False, last_reason, resolved_card, resolved_slot

    def _roi_center(self, roi_box: Tuple[int, int, int, int]) -> Tuple[float, float]:
        return ((roi_box[0] + roi_box[2]) * 0.5, (roi_box[1] + roi_box[3]) * 0.5)

    @staticmethod
    def _extract_mode_indices(action: Dict[str, Any]) -> List[int]:
        """兼容单选 modeIndex 与多选 modeIndexes，返回规范化的选项下标列表。"""
        mis = action.get("modeIndexes")
        if isinstance(mis, list) and len(mis) > 0:
            return [int(x) for x in mis]
        mi = action.get("modeIndex")
        if mi is not None:
            return [int(mi)]
        return []

    def _detect_mode_popup(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """通过顶部中央提示条 ROI OCR 快速识别当前是否弹出「请选择 N 个模式。」窗口。"""
        top_box = (int(vw * 0.30), int(vh * 0.09), int(vw * 0.70), int(vh * 0.22))
        hits = self.reader._ocr_roi(arr, top_box, scale=0.85, pad=6)
        for h in hits:
            txt = str(h.get("text") or "").replace(" ", "")
            if "模式" in txt or "请选择" in txt or "請選擇" in txt:
                return True
        return False

    def _detect_target_prompt(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """检测顶部中央提示条是否为【选择目标】遮罩（严格避开左上角详情框，且我方正常亮蓝按钮时直返 False）。"""
        rois = compute_all_rois(vw, vh)
        et_raw = crop_roi(arr, rois["end_turn"])
        if et_raw.size > 0 and self.reader._detect_end_turn_my_turn(et_raw):
            return False
        top_box = (int(vw * 0.35), int(vh * 0.06), int(vw * 0.68), int(vh * 0.24))
        hits = self.reader._ocr_roi(arr, top_box, scale=0.85, pad=6)
        for h in hits:
            txt = str(h.get("text") or "").replace(" ", "")
            if "模式" in txt:
                return False
            if any(k in txt for k in ("选择", "選擇", "指定", "目标", "目標", "对象", "對象")):
                return True
        return False

    def _find_cancel_button(self, arr: np.ndarray, vw: int, vh: int) -> Optional[Tuple[float, float]]:
        """在右侧主要候选区域查找【取消】按钮坐标（单 ROI 提速）。"""
        box = (int(vw * 0.72), int(vh * 0.45), int(vw * 0.99), int(vh * 0.95))
        hits = self.reader._ocr_roi(arr, box, scale=0.85, pad=6)
        for h in hits:
            txt = str(h.get("text") or "").replace(" ", "")
            if "取消" in txt:
                return (float(h["cx"]), float(h["cy"]))
        return None

    def _is_end_turn_dark_blue(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """严格区分选目标/模式暗幕深蓝按钮与正常蓝球/红球/超进化全屏特写蓝光。"""
        rois = compute_all_rois(vw, vh)
        et_raw = crop_roi(arr, rois["end_turn"])
        if et_raw.size == 0:
            return False
        if self.reader._detect_end_turn_my_turn(et_raw):
            return False
        crop = et_raw.astype(np.float32)
        h, w, _ = crop.shape
        center = crop[int(h * 0.25):int(h * 0.75), int(w * 0.20):int(w * 0.80)]
        if center.size == 0:
            return False
        r, g, b = center[:, :, 0], center[:, :, 1], center[:, :, 2]
        yellow_ratio = float(np.mean((r > 175.0) & (g > 145.0) & (b < 95.0)))
        if yellow_ratio > 0.14:
            return False
        red_ratio = float(np.mean((r > 135.0) & ((r - b) > 45.0)))
        if red_ratio >= 0.08:
            return False
        if float(np.mean((b > 72.0) & ((b - r) > 20.0))) <= 0.25:
            return False
        r_mean = float(r.mean())
        b_mean = float(b.mean())
        b_std = float(b.std())
        op_sc = self.reader._red_shield_score(crop_roi(arr, rois["op_hp"]))
        my_sc = max(
            self.reader._red_shield_score(crop_roi(arr, rois["my_hp"])),
            self.reader._red_shield_score(crop_roi(arr, rois["my_hp_exp"])),
        )
        # 选目标暗幕存在战斗血盾；全屏模式选择遮罩虽无血盾但按钮区域为极均匀纯深蓝 (b_std<22, r_mean<50, b-r>55)
        if op_sc < 0.06 and my_sc < 0.06:
            return (b_std < 22.0) and (r_mean < 50.0) and ((b_mean - r_mean) > 55.0) and (75.0 <= b_mean <= 165.0)
        return (r_mean < 68.0) and ((b_mean - r_mean) > 38.0) and (b_mean > 68.0)

    def _is_end_turn_no_text_dark_blue(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """检测“回合结束按钮变为深蓝且中间白字消失”的选目标暗幕特征。"""
        if not self._is_end_turn_dark_blue(arr, vw, vh):
            return False
        rois = compute_all_rois(vw, vh)
        crop = crop_roi(arr, rois["end_turn"]).astype(np.float32)
        h, w, _ = crop.shape
        center = crop[int(h * 0.25):int(h * 0.75), int(w * 0.20):int(w * 0.80)]
        if center.size == 0:
            return False
        r, g, b = center[:, :, 0], center[:, :, 1], center[:, :, 2]
        white_txt = float(np.mean((r > 190.0) & (g > 190.0) & (b > 190.0)))
        return white_txt < 0.025

    def _is_prompt_cleared(self, arr: np.ndarray, vw: int, vh: int) -> bool:
        """纯像素毫秒级验证暗幕/选目标/模式弹窗是否已经退出（严禁循环内调用 OCR）。"""
        rois = compute_all_rois(vw, vh)
        et_raw = crop_roi(arr, rois["end_turn"])
        if et_raw.size == 0:
            return False
        if self.reader._detect_end_turn_my_turn(et_raw):
            return True
        if self._is_end_turn_dark_blue(arr, vw, vh):
            return False
        et = et_raw.astype(np.float32)
        h, w, _ = et.shape
        center = et[int(h * 0.25):int(h * 0.75), int(w * 0.20):int(w * 0.80)]
        if center.size > 0:
            r, g, b = center[:, :, 0], center[:, :, 1], center[:, :, 2]
            if float(np.mean((r > 175.0) & (g > 145.0) & (b < 95.0))) > 0.14:
                return True
            if float(np.mean((r > 140.0) & ((r - b) > 50.0))) > 0.18:
                return True
        # 既不是暗幕深蓝、又非暗幕提示态时，视为已退出遮罩
        return True

    def _resolve_pending_prompt_mouse(
        self,
        arr: np.ndarray,
        wl: int,
        wt: int,
        vw: int,
        vh: int,
        cur_parsed: Dict[str, Any],
        force_target: bool = False,
        prefer_cancel: bool = True,
    ) -> str:
        """发现滞留在模式弹窗或选目标遮罩时自动脱困点击，防止卡死或误判敌方回合。"""
        if self._detect_mode_popup(arr, vw, vh):
            self._select_mode_popup_mouse(wl, wt, vw, vh, [0], mode_cnt=2, wait_max_sec=0.2, tag="guard_mode")
            return "resolved_mode"
        has_target_txt = self._detect_target_prompt(arr, vw, vh)
        if not has_target_txt and not force_target:
            return ""

        try:
            AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
            Image.fromarray(arr).save(AUTO_PLAY_LOGS / "live_target_prompt_debug.png")
        except Exception:
            pass

        if prefer_cancel:
            if self.backend == "gamepad" and self.gp is not None:
                self.gp.tap("B", hold_sec=0.07, post_sec=0.24)
                arr_chk, _ = self.cap.grab()
                if self._is_prompt_cleared(arr_chk, vw, vh):
                    return "resolved_cancel_gamepad_b"
            if has_target_txt:
                cancel_pt = self._find_cancel_button(arr, vw, vh)
                if cancel_pt is not None:
                    self._click_client_auto(wl, wt, cancel_pt[0], cancel_pt[1], post_sec=0.22)
                    arr_chk, _ = self.cap.grab()
                    if self._is_prompt_cleared(arr_chk, vw, vh):
                        return "resolved_cancel_btn"
            if self.mouse is not None:
                rx, ry = self._safe_reset_point(vw, vh)
                self.mouse.right_click_client(wl, wt, rx, ry, post_sec=0.22, straight=True)
                arr_chk, _ = self.cap.grab()
                if self._is_prompt_cleared(arr_chk, vw, vh):
                    return "resolved_cancel_rclick"
                self.mouse.tap_key(0x1B, hold_sec=0.05, post_sec=0.22)
                arr_chk, _ = self.cap.grab()
                if self._is_prompt_cleared(arr_chk, vw, vh):
                    return "resolved_cancel_esc"

        op_all = list((cur_parsed.get("opponent") or {}).get("boardSlots") or [])
        me_all = list((cur_parsed.get("me") or {}).get("boardSlots") or [])
        op_slots = [s for s in op_all if s.get("kind") == "follower"]
        me_slots = [s for s in me_all if s.get("kind") == "follower"]
        me_amulets = [s for s in me_all if s.get("kind") == "amulet"]
        if not op_slots and has_target_txt:
            scan_p = self.reader.read_frame(arr, prefer_deck_ids=self.prefer_deck_ids, scan_board=True, skip_art_match=True)
            op_all = list((scan_p.get("opponent") or {}).get("boardSlots") or [])
            me_all = list((scan_p.get("me") or {}).get("boardSlots") or [])
            op_slots = [s for s in op_all if s.get("kind") == "follower"]
            me_slots = [s for s in me_all if s.get("kind") == "follower"]
            me_amulets = [s for s in me_all if s.get("kind") == "amulet"]

        cands: List[Tuple[float, float]] = []

        def _add_cand(px: float, py: float) -> None:
            if len(cands) >= 6:
                return
            for ex, ey in cands:
                if abs(px - ex) < 24.0 and abs(py - ey) < 24.0:
                    return
            cands.append((px, py))

        for s in op_slots:
            _add_cand(float(s.get("_cx") or vw * 0.5), float(s.get("_cy") or vh * 0.32))
        _add_cand(vw * 0.5, vh * 0.320)
        _add_cand(vw * 0.5, vh * 0.105)
        for s in me_slots:
            _add_cand(float(s.get("_cx") or vw * 0.5), float(s.get("_cy") or vh * 0.555))
        _add_cand(vw * 0.5, vh * 0.555)
        for a in me_amulets:
            _add_cand(float(a.get("_cx") or vw * 0.5), float(a.get("_cy") or vh * 0.555))

        for cx_t, cy_t in cands:
            if emergency_stop_pressed():
                break
            self._click_client_auto(wl, wt, cx_t, cy_t, post_sec=0.22)
            arr_chk, _ = self.cap.grab()
            if self._is_prompt_cleared(arr_chk, vw, vh):
                return "resolved_target"

        if self.backend == "gamepad" and self.gp is not None:
            self.gp.tap("B", hold_sec=0.07, post_sec=0.20)
        elif self.mouse is not None:
            rx_fb, ry_fb = self._safe_reset_point(vw, vh)
            self.mouse.right_click_client(wl, wt, rx_fb, ry_fb, post_sec=0.20, straight=True)
            self.mouse.tap_key(0x1B, hold_sec=0.05, post_sec=0.20)
        return "resolved_target_fallback"

    def _cluster_mode_options(self, arr_mode: np.ndarray, vw: int, vh: int) -> List[List[Dict[str, Any]]]:
        """对右侧垂直纵排模式选项区 OCR 并按 y 坐标聚类。"""
        mode_box = (int(vw * 0.40), int(vh * 0.24), int(vw * 0.79), int(vh * 0.78))
        m_hits = self.reader._ocr_roi(arr_mode, mode_box, scale=0.85, pad=6)
        clusters: List[List[Dict[str, Any]]] = []
        for h in sorted(m_hits, key=lambda z: z["cy"]):
            if not clusters or (h["cy"] - clusters[-1][-1]["cy"]) > (0.075 * vh):
                clusters.append([h])
            else:
                clusters[-1].append(h)
        return clusters

    def _select_mode_popup_mouse(
        self,
        wl: int,
        wt: int,
        vw: int,
        vh: int,
        mode_indices: List[int],
        mode_cnt: int = 2,
        wait_max_sec: float = 2.6,
        tag: str = "mode",
    ) -> Dict[str, Any]:
        """轮询等待【模式】弹窗出现，按 OCR 聚类坐标依次点选分支并做未消失兜底重试。"""
        deadline = time.time() + max(0.0, float(wait_max_sec))
        arr_mode, _ = self.cap.grab()
        clusters: List[List[Dict[str, Any]]] = []
        popup_seen = False
        while True:
            if self._detect_mode_popup(arr_mode, vw, vh):
                popup_seen = True
                break
            clusters = self._cluster_mode_options(arr_mode, vw, vh)
            if len(clusters) >= 2:
                popup_seen = True
                break
            if time.time() >= deadline:
                break
            time.sleep(0.25)
            arr_mode, _ = self.cap.grab()

        try:
            AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
            Image.fromarray(arr_mode).save(AUTO_PLAY_LOGS / f"live_{tag}_popup.png")
        except Exception:
            pass

        if not clusters:
            clusters = self._cluster_mode_options(arr_mode, vw, vh)
            if len(clusters) >= 2:
                popup_seen = True

        if not popup_seen:
            return {"ok": False, "popup_seen": False, "selected": [], "clusters": len(clusters)}

        def _click_indices(x_ratio: float) -> None:
            mx = vw * x_ratio
            for mi in mode_indices:
                if 0 <= mi < len(clusters):
                    my = sum(item["cy"] for item in clusters[mi]) / len(clusters[mi])
                else:
                    if mode_cnt == 2:
                        my = vh * (0.425 if mi == 0 else 0.575)
                    else:
                        my = vh * (0.35 + mi * 0.15)
                self._click_client_auto(wl, wt, mx, my, post_sec=0.38)

        _click_indices(0.59)

        # 检查弹窗是否仍存在（多选需点决定/确认按钮，或单选动画期未吃进）
        arr_chk, _ = self.cap.grab()
        if self._detect_mode_popup(arr_chk, vw, vh):
            confirm_box = (int(vw * 0.40), int(vh * 0.55), int(vw * 0.90), int(vh * 0.88))
            c_hits = self.reader._ocr_roi(arr_chk, confirm_box, scale=0.85, pad=6)
            confirm_btn = next(
                (
                    h for h in c_hits
                    if any(k in str(h.get("text") or "").replace(" ", "") for k in ("决定", "決定", "确认", "確認"))
                ),
                None,
            )
            if confirm_btn is not None:
                self._click_client_auto(wl, wt, float(confirm_btn["cx"]), float(confirm_btn["cy"]), post_sec=0.35)
            elif len(mode_indices) == 1:
                _click_indices(0.55)

        return {"ok": True, "selected": list(mode_indices), "clusters": len(clusters)}

    def _click_target_with_verify(
        self,
        wl: int,
        wt: int,
        vw: int,
        vh: int,
        zone: str,
        target_index: int,
        cur_parsed: Dict[str, Any],
        wait_before: float = 0.32,
    ) -> None:
        """统一执行【选目标】点击（鼠键/手柄通用）：严格按 kind_filter 区分随从与护符，等待暗幕就绪并校验退出选目标态。"""
        assert self._can_auto_input()
        me_slots = (cur_parsed.get("me") or {}).get("boardSlots") or []
        op_slots = (cur_parsed.get("opponent") or {}).get("boardSlots") or []
        my_f_n = max(1, sum(1 for s in me_slots if s.get("kind") == "follower"))
        my_a_n = max(1, sum(1 for s in me_slots if s.get("kind") == "amulet"))
        op_f_n = max(1, sum(1 for s in op_slots if s.get("kind") == "follower"))

        z = str(zone or "foe")
        if z == "foeLeader":
            tx, ty = vw * 0.5, vh * 0.105
        elif z in ("ally", "own"):
            tx, ty = self._slot_center("me", int(target_index), my_f_n, vw, vh, kind_filter="follower")
        elif z == "allyAmulet":
            tx, ty = self._slot_center("me", int(target_index), my_a_n, vw, vh, kind_filter="amulet")
        else:
            tx, ty = self._slot_center("op", int(target_index), op_f_n, vw, vh, kind_filter="follower")

        start_ts = time.time()
        min_wait = max(0.0, float(wait_before))
        max_dl = start_ts + max(min_wait, 0.85)
        arr_wait: Optional[np.ndarray] = None
        while time.time() < max_dl:
            if emergency_stop_pressed():
                return
            arr_wait, _ = self.cap.grab()
            elapsed = time.time() - start_ts
            if elapsed >= min_wait and (
                self._is_end_turn_dark_blue(arr_wait, vw, vh)
                or self._detect_target_prompt(arr_wait, vw, vh)
            ):
                break
            time.sleep(0.08)

        self._click_client_auto(wl, wt, tx, ty, post_sec=0.35)
        arr_after, _ = self.cap.grab()
        if self._is_end_turn_dark_blue(arr_after, vw, vh) or self._detect_target_prompt(arr_after, vw, vh):
            self._click_client_auto(wl, wt, tx, ty - 0.028 * vh, post_sec=0.35)
            arr_after2, _ = self.cap.grab()
            if self._is_end_turn_dark_blue(arr_after2, vw, vh) or self._detect_target_prompt(arr_after2, vw, vh):
                self._resolve_pending_prompt_mouse(
                    arr_after2,
                    wl,
                    wt,
                    vw,
                    vh,
                    cur_parsed,
                    force_target=True,
                    prefer_cancel=False,
                )

    def _sync_after_play_card(
        self,
        target_card: Dict[str, Any],
        actual_slot: int,
        cid: Any,
        cur_parsed: Dict[str, Any],
        keep_expanded: bool = False,
        wait_after: bool = True,
    ) -> Tuple[str, int]:
        """出牌成功后的统一状态账本/PP瞬跌守卫/随从落场预期同步。"""
        raw_ptype = str(target_card.get("type") or "").lower()
        played_type = "follower" if raw_ptype in ("follower", "minion") else raw_ptype
        played_cost = int(target_card.get("cost") or 0)
        self.acted_this_turn = True
        self.just_ended_turn = False

        base_pp = (
            self.last_play_expected_min_pp
            if (time.time() < self.last_play_pp_deadline and self.last_play_expected_min_pp > 0)
            else self.last_valid_my_pp
        )
        if base_pp > 0 and played_cost >= 0:
            self.last_play_expected_min_pp = max(0, int(base_pp) - played_cost)
            self.last_play_pp_deadline = time.time() + 5.0

        if played_type in ("follower", "amulet") and target_card.get("cardId"):
            self.recent_played_cards.append({
                "cardId": int(target_card["cardId"]),
                "name": target_card.get("name") or "",
                "type": played_type,
                "attack": int(target_card.get("attack") or 0),
                "health": int(target_card.get("health") or 0),
                "keywords": list(target_card.get("keywords") or []),
                "turn": self.turn_counter,
                "ts": time.time(),
            })
            if len(self.recent_played_cards) > 8:
                self.recent_played_cards = self.recent_played_cards[-8:]

        if self.known_hand:
            if 0 <= actual_slot < len(self.known_hand) and (not cid or str(self.known_hand[actual_slot].get("cardId")) == str(cid)):
                self.known_hand.pop(actual_slot)
            elif cid:
                for ki, kc in enumerate(self.known_hand):
                    if str(kc.get("cardId")) == str(cid):
                        self.known_hand.pop(ki)
                        break
            # 手牌张数刚发生变化，剩余手牌的旧 _cx 全部失效，防止连续出牌沿用旧张数坐标偏点邻牌
            for kc in self.known_hand:
                kc.pop("_cx", None)
                kc["_cx_hc"] = 0

        cur_slots = (cur_parsed.get("me") or {}).get("boardSlots") or []
        cur_cache_me = [c for c in self.board_cache.get("me", []) if int(c.get("missedFrames") or 0) == 0]
        cur_my_f = max(
            sum(1 for s in cur_slots if s.get("kind") == "follower"),
            sum(1 for c in cur_cache_me if c.get("kind") == "follower"),
        )
        cur_my_a = max(
            sum(1 for s in cur_slots if s.get("kind") == "amulet"),
            sum(1 for c in cur_cache_me if c.get("kind") == "amulet"),
        )
        total_slots = cur_my_f + cur_my_a
        entry_p = self.reader.matcher.by_id.get(str(cid)) if cid else None
        creates_amulet = bool(entry_p and entry_p.creates_amulet)
        summons_amulet_play = int(getattr(entry_p, "summons_amulet_on_play", 0) or 0) if entry_p else 0
        summons_play = int(getattr(entry_p, "summons_on_play", 0) or 0) if entry_p else 0
        is_earth_amulet = bool(
            played_type == "amulet"
            and (
                ("土之印" in (target_card.get("keywords") or []))
                or (entry_p and "土之印" in entry_p.keywords)
            )
        )
        if played_type == "follower":
            if total_slots < 5:
                self.expected_my_followers_min = min(5 - cur_my_a, max(self.expected_my_followers_min, cur_my_f) + 1 + summons_play)
            elif cur_my_f > 0:
                self.expected_my_followers_min = max(self.expected_my_followers_min, cur_my_f)
            if summons_play > 0:
                self.board_relocate_needed = True
            if played_cost >= 6 or str(cid) == "10734110":
                f_wait_sec = 6.5
            elif played_cost >= 4 or creates_amulet or summons_play > 0:
                f_wait_sec = 5.5
            else:
                f_wait_sec = 2.8
            self.expected_my_followers_deadline = max(
                self.expected_my_followers_deadline,
                time.time() + f_wait_sec,
            )
            if summons_amulet_play > 0 and (total_slots + 1) < 5:
                self.expected_my_amulets_min = min(5 - max(self.expected_my_followers_min, cur_my_f + 1), max(self.expected_my_amulets_min, cur_my_a) + summons_amulet_play)
                self.expected_my_amulets_deadline = max(self.expected_my_amulets_deadline, time.time() + 4.5)
                self.board_relocate_needed = True
            elif creates_amulet and (cur_my_a >= 1 or (total_slots + 1) < 5):
                self.expected_my_amulets_min = max(1, self.expected_my_amulets_min, cur_my_a)
                self.expected_my_amulets_deadline = max(self.expected_my_amulets_deadline, time.time() + 3.0)
            if wait_after and not keep_expanded:
                time.sleep(0.25)
        elif played_type == "amulet":
            if is_earth_amulet:
                self.expected_my_amulets_min = max(1, self.expected_my_amulets_min, cur_my_a)
            elif total_slots < 5:
                self.expected_my_amulets_min = min(5 - cur_my_f, max(self.expected_my_amulets_min, cur_my_a) + 1)
            elif cur_my_a > 0:
                self.expected_my_amulets_min = max(self.expected_my_amulets_min, cur_my_a)
            self.expected_my_amulets_deadline = max(self.expected_my_amulets_deadline, time.time() + 2.8)
            if summons_play > 0 and total_slots < 5:
                self.expected_my_followers_min = min(5 - cur_my_a, max(self.expected_my_followers_min, cur_my_f) + summons_play)
                self.expected_my_followers_deadline = max(self.expected_my_followers_deadline, time.time() + 4.5)
                self.board_relocate_needed = True
            if wait_after and not keep_expanded:
                time.sleep(0.20)
        elif played_type == "spell":
            if summons_play > 0 and total_slots < 5:
                self.expected_my_followers_min = min(5 - cur_my_a, max(self.expected_my_followers_min, cur_my_f) + summons_play)
                self.expected_my_followers_deadline = max(self.expected_my_followers_deadline, time.time() + 4.5)
                self.board_relocate_needed = True
            elif cur_my_f > 0:
                self.expected_my_followers_min = max(self.expected_my_followers_min, cur_my_f)
                self.expected_my_followers_deadline = max(self.expected_my_followers_deadline, time.time() + 1.4)
            if creates_amulet and (cur_my_a >= 1 or total_slots < 5):
                self.expected_my_amulets_min = max(1, self.expected_my_amulets_min, cur_my_a)
                self.expected_my_amulets_deadline = max(self.expected_my_amulets_deadline, time.time() + 3.0)
            if wait_after and not keep_expanded:
                time.sleep(0.22)
        return played_type, played_cost

    def _find_popup_action_btn(
        self,
        arr_panel: np.ndarray,
        vw: int,
        vh: int,
        kind: str,
    ) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
        """在左侧详情面板 OCR 定位「进化 / 超进化 / 启动」操作按钮。"""
        all_hits: List[Dict[str, Any]] = []
        boxes: List[Tuple[int, int, int, int]] = []
        cached_ratio = self.evo_btn_ratio_cache.get(kind)
        if cached_ratio is not None:
            ccx, ccy = cached_ratio[0] * vw, cached_ratio[1] * vh
            boxes.append((
                max(0, int(ccx - 0.11 * vw)),
                max(0, int(ccy - 0.09 * vh)),
                min(vw, int(ccx + 0.11 * vw)),
                min(vh, int(ccy + 0.09 * vh)),
            ))
        boxes.append((int(vw * 0.02), int(vh * 0.24), int(vw * 0.30), int(vh * 0.82)))

        for box in boxes:
            hits = self.reader._ocr_roi(arr_panel, box, scale=1.0, pad=8)
            all_hits.extend(hits)
            exact_cands: List[Dict[str, Any]] = []
            fuzzy_cands: List[Dict[str, Any]] = []
            for h in hits:
                t = str(h.get("text") or "").replace(" ", "")
                bad_ctx = any(ch in t for ch in ("时", "時", "已", "未", "后", "後", "前"))
                if kind == "activate":
                    if t in ("启动", "啟動", "能力启动", "发动"):
                        exact_cands.append(h)
                elif kind == "super":
                    if t in ("超进化", "超進化"):
                        exact_cands.append(h)
                    elif ("超进化" in t or "超進化" in t) and not bad_ctx and len(t) <= 4:
                        fuzzy_cands.append(h)
                else:
                    if t in ("进化", "進化"):
                        exact_cands.append(h)
                    elif ("进化" in t or "進化" in t) and "超" not in t and not bad_ctx and len(t) <= 4:
                        fuzzy_cands.append(h)
            pool = exact_cands or fuzzy_cands
            if pool:
                pool.sort(key=lambda z: float(z.get("cy", 0.0)), reverse=True)
                btn = pool[0]
                if exact_cands:
                    self.evo_btn_ratio_cache[kind] = (float(btn["cx"]) / vw, float(btn["cy"]) / vh)
                return btn, all_hits
        return None, all_hits

    def _sync_evolved_unit_cache(
        self,
        idx: int,
        mode: str,
        evo_cid: int,
        cur_parsed: Dict[str, Any],
        action: Optional[Dict[str, Any]] = None,
    ) -> None:
        """进化/超进化完成后同步己方随从攻防加成与状态标记（含指向己方赋予【疾驰】缓存同步）。"""
        self.evolved_this_turn = True
        self.evolved_unit_cid_this_turn = int(evo_cid or 0)
        self.evolved_unit_mode_this_turn = str(mode or "normal")
        self.acted_this_turn = True
        self.just_ended_turn = False
        self.attacked_sigs_this_turn.clear()
        if mode == "super":
            self.last_valid_my_sep = max(0, self.last_valid_my_sep - 1)
        else:
            self.last_valid_my_ep = max(0, self.last_valid_my_ep - 1)
        me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
        delta_stat = 3 if mode == "super" else 2
        if 0 <= idx < len(me_f_cache):
            if int(me_f_cache[idx].get("attack") or 0) > 0:
                me_f_cache[idx]["attack"] = int(me_f_cache[idx]["attack"]) + delta_stat
            if int(me_f_cache[idx].get("health") or 0) > 0:
                me_f_cache[idx]["health"] = int(me_f_cache[idx]["health"]) + delta_stat
            me_f_cache[idx]["evolved"] = True
            me_f_cache[idx]["evolvedThisTurnUnit"] = True
            if mode == "super":
                me_f_cache[idx]["superEvolved"] = True
        if isinstance(action, dict) and action.get("targetIndex") is not None:
            t_zone = str(action.get("targetZone") or "")
            grants_storm = bool(action.get("grantStorm")) or (
                mode == "super" and int(evo_cid or 0) in STORM_GRANT_SUPER_EVOLVE_IDS
            )
            if t_zone in ("own", "ally") and grants_storm:
                t_idx = int(action["targetIndex"])
                if 0 <= t_idx < len(me_f_cache):
                    t_unit = me_f_cache[t_idx]
                    kws_u = list(t_unit.get("keywords") or [])
                    if "疾驰" not in kws_u:
                        kws_u.append("疾驰")
                    t_unit["keywords"] = kws_u
                    if not bool(t_unit.get("hasAttackedThisTurn", False)):
                        t_unit["canAttack"] = True
                        t_unit["canAttackLeader"] = True
        # 进化 / 超进化动画期间随从可能被特效/黑幕遮挡，重扫最多耐心等待 10s（落地即放行）
        cur_slots_evo = (cur_parsed.get("me") or {}).get("boardSlots") or []
        cur_my_f_evo = max(
            len(me_f_cache),
            sum(1 for s in cur_slots_evo if s.get("kind") == "follower"),
        )
        cur_my_a_evo = sum(1 for s in cur_slots_evo if s.get("kind") == "amulet")
        if mode == "super":
            self.cap.grab_stable(frames=2, interval_sec=0.06, diff_thresh=4.0, timeout_sec=0.9)
        entry_e = self.reader.matcher.by_id.get(str(evo_cid)) if evo_cid else None
        if entry_e is not None:
            summons_evo = int(
                (entry_e.summons_on_super_evolve if mode == "super" else entry_e.summons_on_evolve) or 0
            )
        else:
            summons_evo = 2 if evo_cid == 10732110 else (1 if evo_cid == 10734120 else 0)
        if summons_evo > 0 and (cur_my_f_evo + cur_my_a_evo) < 5:
            exp_f_evo = min(5 - cur_my_a_evo, cur_my_f_evo + summons_evo)
            self.board_relocate_needed = True
            min_wait_evo = 3.2 if mode == "super" else 2.2
        else:
            exp_f_evo = max(1, cur_my_f_evo)
            min_wait_evo = 2.5 if mode == "super" else 1.6
        now_evo = time.time()
        self.expected_my_followers_min = max(self.expected_my_followers_min, exp_f_evo)
        self.expected_my_followers_deadline = max(self.expected_my_followers_deadline, now_evo + 10.0)
        self.expected_board_min_wait_until = max(
            self.expected_board_min_wait_until,
            now_evo + min_wait_evo,
        )

    def _reclassify_unit_as_amulet(self, arr_panel: np.ndarray, idx: int) -> None:
        """EVOLVE 打开详情命中【启动】按钮时，就地重分类为 verifiedAmulet 并读入真实 cardId，防止下一帧循环重试进化。"""
        me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
        if 0 <= idx < len(me_f_cache):
            slot = me_f_cache[idx]
            slot["kind"] = "amulet"
            slot["verifiedAmulet"] = True
            slot["canActivate"] = True
            det_a = self.reader.read_clicked_card_detail(arr_panel, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
            if det_a and int(det_a.get("cardId") or 0) > 0:
                slot["cardId"] = int(det_a["cardId"])
                slot["name"] = det_a["name"]
                slot["keywords"] = list(det_a.get("keywords") or [])
                if "土之印" in slot["keywords"] or slot["cardId"] in (10031210, 90031210):
                    slot["stack"] = max(1, int(slot.get("stack") or 1))
            else:
                slot["stack"] = max(1, int(slot.get("stack") or 1))
        self.last_parsed = None

    def _sync_activated_amulet_cache(
        self,
        idx: int,
        ax: float,
        cur_parsed: Dict[str, Any],
        action: Dict[str, Any],
    ) -> None:
        """启动护符完成后同步已启动标记、土印全局 ID、自毁移除及顺序纹章步数。"""
        me_amulets = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "amulet"]
        acid = int(me_amulets[idx].get("cardId") or 0) if 0 <= idx < len(me_amulets) else int(action.get("cardId") or 0)
        is_self_vanish = acid in SELF_VANISH_ACTIVATE_IDS
        if not is_self_vanish:
            self.activated_amulets_this_turn.append((float(ax), acid))
        act_tribes: List[str] = []
        if acid > 0:
            entry_a = self.reader.matcher.by_id.get(str(acid))
            if entry_a and entry_a.tribe:
                act_tribes.extend(entry_a.tribe)
        if not act_tribes:
            act_tribes.append("amulet")
        for tb in act_tribes:
            if tb not in self.activated_tribes_this_turn:
                self.activated_tribes_this_turn.append(tb)
        me_a_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "amulet" and int(c.get("missedFrames") or 0) == 0]
        if is_self_vanish:
            if 0 <= idx < len(me_a_cache):
                target_slot = me_a_cache[idx]
                self.board_cache["me"] = [c for c in self.board_cache.get("me", []) if c is not target_slot]
        else:
            cur_my_a = sum(1 for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "amulet")
            self.expected_my_amulets_min = max(1, cur_my_a)
            self.expected_my_amulets_deadline = time.time() + 1.6
            if 0 <= idx < len(me_a_cache):
                me_a_cache[idx]["hasActivatedThisTurn"] = True
                if acid > 0 and ("土之印" in (me_a_cache[idx].get("keywords") or []) or acid in (10031210, 90031210)):
                    self.activated_amulet_ids_this_turn.add(acid)
            elif acid in (10031210, 90031210):
                self.activated_amulet_ids_this_turn.add(acid)
        self._advance_ally_activate_emblems()

    def _refresh_board_slots_if_needed(
        self,
        arr_now: np.ndarray,
        win: Any,
        atype: str,
        action: Dict[str, Any],
    ) -> Tuple[np.ndarray, Any, Dict[str, Any]]:
        """
        当即将执行需要场上坐标的动作（启动/进化/攻击/指向目标），且此前刚发生出牌/进化/启动/攻击改变场面时，
        自动等待落场预期并重抓重扫棋盘最新中心坐标，杜绝场上数量增减平移导致偏移点错目标。
        """
        need_board = atype in ("ACTIVATE", "EVOLVE", "ATTACK") or (
            atype == "PLAY_CARD" and (action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader")
        )
        fresh_recent = (
            self.last_parsed is not None
            and (time.time() - self.last_parsed_ts) < 2.5
            and self.last_parsed.get("phase") == "battle"
        )
        if fresh_recent and (not need_board or not self.board_relocate_needed):
            return arr_now, win, self.last_parsed

        # battle_tracker 在线时直接以内存最新状态 + 公式坐标秒刷场面，跳过 1.87s 视觉扫盘与 1.6s 落场死等
        if self._read_latest_tracker_record(max_age_sec=180.0) is not None and (
            self.last_parsed is None or self.last_parsed.get("phase") == "battle"
        ):
            vh_c, vw_c, _ = arr_now.shape
            rois_c = compute_all_rois(vw_c, vh_c)
            if self.reader._detect_detail_panel_open(crop_roi(arr_now, rois_c["detail_panel"])):
                self._dismiss_detail_popup(win.client_left, win.client_top, vw_c, vh_c)
                time.sleep(0.05)
                arr_now, win = self.cap.grab()
                vh_c, vw_c, _ = arr_now.shape
            parsed_fast = {
                "phase": "battle",
                "activePlayer": "me",
                "viewport": {"width": vw_c, "height": vh_c},
                "me": {"boardSlots": []},
                "opponent": {"boardSlots": []},
            }
            if self._apply_tracker_to_parsed(parsed_fast, vw_c, vh_c):
                self.expected_my_followers_min = 0
                self.expected_my_followers_deadline = 0.0
                self.expected_my_amulets_min = 0
                self.expected_my_amulets_deadline = 0.0
                self.expected_board_min_wait_until = 0.0
                self.board_relocate_needed = False
                self.last_parsed = parsed_fast
                self.last_parsed_ts = time.time()
                return arr_now, win, parsed_fast

        # 若正值前一张随从/护符落场动画窗，短轮询等到预期数量到位再提取坐标
        now_r = time.time()
        need_f = (self.expected_my_followers_min > 0 and now_r < self.expected_my_followers_deadline)
        need_a = (self.expected_my_amulets_min > 0 and now_r < self.expected_my_amulets_deadline)
        max_dl = max(
            self.expected_my_followers_deadline if need_f else 0.0,
            self.expected_my_amulets_deadline if need_a else 0.0,
        )

        def _grab_and_scan() -> Tuple[np.ndarray, Any, Dict[str, Any]]:
            a_cur, w_cur = self.cap.grab()
            vh_c, vw_c, _ = a_cur.shape
            rois_c = compute_all_rois(vw_c, vh_c)
            if self.reader._detect_detail_panel_open(crop_roi(a_cur, rois_c["detail_panel"])):
                self._dismiss_detail_popup(w_cur.client_left, w_cur.client_top, vw_c, vh_c)
                time.sleep(0.08)
                a_cur, w_cur = self.cap.grab()
            p_cur = self.reader.read_frame(
                a_cur,
                prefer_deck_ids=self.prefer_deck_ids,
                scan_board=True,
                skip_art_match=True,
            )
            return a_cur, w_cur, p_cur

        arr_cur, win_cur, parsed_cur = _grab_and_scan()
        if need_board and (need_f or need_a) and time.time() < max_dl:
            while time.time() < max_dl:
                if emergency_stop_pressed():
                    break
                slots_me = (parsed_cur.get("me") or {}).get("boardSlots") or []
                cur_f = sum(1 for s in slots_me if s.get("kind") == "follower")
                cur_a = sum(1 for s in slots_me if s.get("kind") == "amulet")
                now_loop_r = time.time()
                f_ok = (not need_f) or (now_loop_r >= self.expected_my_followers_deadline) or (cur_f >= self.expected_my_followers_min and now_loop_r >= self.expected_board_min_wait_until)
                a_ok = (not need_a) or (now_loop_r >= self.expected_my_amulets_deadline) or (cur_a >= self.expected_my_amulets_min and now_loop_r >= self.expected_board_min_wait_until)
                if f_ok and a_ok:
                    break
                time.sleep(0.24)
                arr_cur, win_cur, parsed_cur = _grab_and_scan()

        if parsed_cur.get("phase") == "battle":
            vh_c2, vw_c2, _ = arr_cur.shape
            if not self._apply_tracker_to_parsed(parsed_cur, vw_c2, vh_c2):
                self._sync_and_inspect_board_cards(arr_cur, win_cur, parsed_cur)
        self.expected_my_followers_min = 0
        self.expected_my_followers_deadline = 0.0
        self.expected_my_amulets_min = 0
        self.expected_my_amulets_deadline = 0.0
        self.expected_board_min_wait_until = 0.0
        self.last_parsed = parsed_cur
        self.last_parsed_ts = time.time()
        self.board_relocate_needed = False
        return arr_cur, win_cur, parsed_cur

    def _do_action_mouse(self, action: Dict[str, Any]) -> Dict[str, Any]:
        """标准 Win32 SendInput 拟人鼠标后端：全覆盖出牌/模式/指向/攻击/进化/超进化/启动/额外PP/结束回合/换牌。"""
        assert self.mouse is not None
        self._ensure_game_focus()
        arr_now, win = self.cap.grab()
        atype = str(action.get("type") or "")
        arr_now, win, cur_parsed = self._refresh_board_slots_if_needed(arr_now, win, atype, action)
        wl, wt = win.client_left, win.client_top
        vh, vw, _ = arr_now.shape
        rois = compute_all_rois(vw, vh)
        my_board_n = max(1, len(cur_parsed.get("me", {}).get("boardSlots", [])))
        op_board_n = max(1, len(cur_parsed.get("opponent", {}).get("boardSlots", [])))

        if atype == "CLICK_POINT":
            cx = float(action.get("x", vw * 0.5))
            cy = float(action.get("y", vh * 0.5))
            ok = self.mouse.click_client(wl, wt, cx, cy, post_sec=0.45)
            return {"ok": ok, "note": f"mouse_click_point({int(cx)},{int(cy)}):{action.get('label', '')}"}

        if atype == "DISMISS_UI":
            # 点结束回合按钮左下方空白安全区复位任何异常弹窗或残留选中态（避开左侧卡牌详情与对战记录）
            rx, ry = self._safe_reset_point(vw, vh)
            ok = self.mouse.click_client(wl, wt, rx, ry, post_sec=0.25)
            return {"ok": ok, "note": "mouse_dismiss_ui"}

        if atype == "BATCH":
            sub_actions = list(action.get("actions") or [])
            if not sub_actions:
                return {"ok": True, "note": "mouse_batch_empty"}
            notes: List[str] = []
            for bi, sub in enumerate(sub_actions):
                if emergency_stop_pressed():
                    if self.hand_currently_expanded:
                        self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.05)
                    return {"ok": False, "note": f"emergency_stop_f12_in_batch_{bi}"}
                sub_copy = dict(sub)
                next_is_play = (bi + 1 < len(sub_actions) and str(sub_actions[bi + 1].get("type") or "") == "PLAY_CARD")
                if str(sub_copy.get("type") or "") == "PLAY_CARD":
                    sub_copy["_keepExpanded"] = next_is_play
                res_sub = self._do_action_mouse(sub_copy)
                notes.append(str(res_sub.get("note") or ""))
                if not res_sub.get("ok"):
                    if self.hand_currently_expanded:
                        self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.08)
                    return {"ok": False, "note": f"batch_stopped_at_{bi}:{' -> '.join(notes)}"}
            if self.hand_currently_expanded:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10)
            return {"ok": True, "note": f"mouse_batch({len(sub_actions)}):{' -> '.join(notes)}"}

        if atype == "END_TURN":
            # SVWB 键位设置：Space 结束回合；若按键被动画吞掉且结束回合按钮仍亮着，再左键点击按钮兜底
            ok = self.mouse.tap_key(0x20, hold_sec=0.06, post_sec=0.25)
            note_et = "mouse_end_turn_key_space"
            if ok:
                arr_et, _ = self.cap.grab()
                if self.reader._detect_end_turn_my_turn(crop_roi(arr_et, rois["end_turn"])):
                    ex, ey = self._roi_center(rois["end_turn"])
                    ok = self.mouse.click_client(wl, wt, ex, ey, post_sec=0.22)
                    note_et = "mouse_end_turn_click_fallback"
            self.hand_currently_expanded = False
            self.last_parsed = None
            self.board_relocate_needed = False
            self.last_play_expected_min_pp = 0
            self.last_play_pp_deadline = 0.0
            self.evolved_this_turn = False
            self.evolved_unit_cid_this_turn = 0
            self.evolved_unit_mode_this_turn = ""
            if ok:
                self.just_ended_turn = True
            return {"ok": ok, "note": note_et}

        if atype == "USE_EXTRA_PP":
            # SVWB 键盘快捷键 F 使用额外能量点，若按键被动画吞掉则自动左键点击 extra_pp 按钮兜底并校验熄灭
            ok_key = self.mouse.tap_key(ord("F"), hold_sec=0.06, post_sec=0.32)
            note_ex = "mouse_extra_pp_key_f"
            if not ok_key:
                return {"ok": False, "note": "mouse_extra_pp_aborted"}
            ex_roi = rois["extra_pp"]
            arr_ex, _ = self.cap.grab()
            still_avail = self.reader._detect_extra_pp_available(crop_roi(arr_ex, ex_roi))
            if still_avail:
                ecx, ecy = self._roi_center(ex_roi)
                self.mouse.click_client(wl, wt, ecx, ecy, post_sec=0.22)
                arr_ex2, _ = self.cap.grab()
                still_avail = self.reader._detect_extra_pp_available(crop_roi(arr_ex2, ex_roi))
                if still_avail:
                    self.mouse.click_client(wl, wt, ecx, ecy, post_sec=0.30)
                    arr_ex3, _ = self.cap.grab()
                    still_avail = self.reader._detect_extra_pp_available(crop_roi(arr_ex3, ex_roi))
                note_ex = "mouse_extra_pp_click_fallback"
            if not still_avail:
                self.just_ended_turn = False
                self.acted_this_turn = True
                if self.last_parsed is not None and isinstance(self.last_parsed.get("me"), dict):
                    self.last_parsed["me"]["resource"] = int(self.last_parsed["me"].get("resource") or 0) + 1
                    self.last_parsed["me"]["extraPpUsedThisTurn"] = True
                    self.last_parsed["me"]["extraPpAvailable"] = False
                return {"ok": True, "note": note_ex}
            return {"ok": False, "note": f"{note_ex}_still_available"}

        if atype == "MULLIGAN":
            # 实机确认 SVWB 换牌：将想要交换的卡牌向上拖动至上方交换框 (y≈0.24*vh)，再点右侧「决定」(y≈0.50*vh)
            replace_indices = [int(i) for i in (action.get("replaceIndices") or [])]
            mcards = cur_parsed.get("mulliganCards") or []
            for ri in replace_indices:
                if 0 <= ri < len(mcards) and mcards[ri].get("_cx") is not None:
                    tx, ty = float(mcards[ri]["_cx"]), float(mcards[ri]["_cy"]) + 0.08 * vh
                else:
                    tx = vw * 0.24 + ri * 0.15 * vw
                    ty = vh * 0.68
                self.mouse.drag_client(
                    wl, wt, tx, ty, tx, vh * 0.24,
                    move_dur=0.12, drag_dur=0.26, pre_drag_hold=0.06, post_sec=0.25,
                )
            # 换牌「决定」按钮位于右侧 (vw - 0.18*vh, vh * 0.502)
            cx = vw - 0.18 * vh
            cy = vh * 0.502
            ok = self.mouse.click_client(wl, wt, cx, cy, post_sec=0.50)
            if ok:
                # 登记换牌后确定保留的牌，若替换了任意牌则标记需在首回合自动补查换回来的新牌
                rep_set = set(replace_indices)
                kept = [dict(c, _verified=True) for idx_m, c in enumerate(mcards) if idx_m not in rep_set and c.get("cardId")]
                self.known_hand = kept if not rep_set else []
                self.hand_needs_full_refresh = bool(rep_set)
            return {"ok": ok, "note": f"mouse_mulligan_drag_replace_{replace_indices}"}

        if atype == "MULLIGAN_CONFIRM":
            cx, cy = self._roi_center(rois["end_turn"])
            ok = self.mouse.click_client(wl, wt, cx, cy, post_sec=0.45)
            return {"ok": ok, "note": "mouse_mulligan_confirm"}

        if atype == "PLAY_CARD":
            hi = int(action.get("handIndex", 0))
            cid = action.get("cardId")
            keep_expanded = bool(action.get("_keepExpanded", False))
            hc_est = (
                len(self.known_hand)
                if self.known_hand
                else max(int((cur_parsed.get("me") or {}).get("handCount") or 0), hi + 1)
            )
            slot_xs = self._expanded_hand_slot_xs(hc_est, vw, vh)

            # 若场上随从详情框残留开启，先点击左背景安全区关闭，避免遮挡识别或误导逻辑
            if self.reader._detect_detail_panel_open(crop_roi(arr_now, rois["detail_panel"])):
                self._dismiss_detail_popup(wl, wt, vw, vh)

            # 第一段（锁态）：强制重置展开状态并移动到右下中安全唤醒锚点等待动画稳定，杜绝虚高状态漂移
            # 若距离上一张 PLAY_CARD 不足 1.2s（连续出牌），多等 0.28s 让手牌缩排滑到位再按 cardId 核准坐标
            is_rapid_chain_play = (time.time() - self.last_play_card_ts) < 1.2
            if is_rapid_chain_play:
                time.sleep(0.28)
            self.hand_currently_expanded = False
            self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.22 if is_rapid_chain_play else 0.16)

            target_card: Optional[Dict[str, Any]] = None
            target_slot: Optional[int] = None

            # 快路径：直接复用 self.known_hand 账本的槽位索引与展开态标准坐标（零全屏 OCR！）
            if self.known_hand:
                if 0 <= hi < len(self.known_hand):
                    cand = self.known_hand[hi]
                    if not cid or str(cand.get("cardId")) == str(cid):
                        target_card = dict(cand)
                        target_slot = hi
                if target_card is None and cid:
                    for ki, cand in enumerate(self.known_hand):
                        if str(cand.get("cardId")) == str(cid):
                            target_card = dict(cand)
                            target_slot = ki
                            break

            hx: Optional[float] = None
            hy: float = vh * 0.905
            if target_card is not None and target_slot is not None and 0 <= target_slot < len(slot_xs):
                hx = slot_xs[target_slot]
                tcx_v = target_card.get("_cx")
                tcx_hc = int(target_card.get("_cx_hc") or 0)
                if tcx_v is not None and tcx_hc == hc_est:
                    tcx_f = float(tcx_v)
                    if (0.18 * vw) <= tcx_f <= (0.86 * vw) and abs(tcx_f - hx) <= (0.03 * vh):
                        hx = tcx_f
            else:
                # 账本未命中时，仅对展开态手牌单条做轻量识别（不跑 HUD OCR）
                arr_e, _ = self.cap.grab()
                parsed_e = self._read_expanded_hand_fast(arr_e)
                exp_hand = (parsed_e.get("me") or {}).get("hand") or []
                hc_now = int((parsed_e.get("me") or {}).get("handCount") or 0)
                # 轻量手牌识别可能漏读若干张（遮挡/动画），只在「读到的张数更多」时才修正槽位基准，
                # 绝不允许被偏小的读数带偏整排槽位坐标。
                if hc_now > hc_est:
                    hc_est = hc_now
                    slot_xs = self._expanded_hand_slot_xs(hc_est, vw, vh)

                for oc in exp_hand:
                    if cid and str(oc.get("cardId")) == str(cid) and oc.get("_cx") is not None:
                        target_card = dict(oc)
                        best_i = min(range(len(slot_xs)), key=lambda i: abs(slot_xs[i] - float(oc["_cx"])))
                        hx = slot_xs[best_i]
                        target_slot = best_i
                        break

                if target_card is None or hx is None:
                    probe_order: List[int] = []
                    if 0 <= hi < len(slot_xs):
                        probe_order.append(hi)
                    for off in (-1, 1, -2, 2):
                        ni = hi + off
                        if 0 <= ni < len(slot_xs) and ni not in probe_order:
                            probe_order.append(ni)
                    for pi in probe_order:
                        det_card = self._hover_inspect_hand_slot(wl, wt, vw, vh, slot_xs[pi])
                        if det_card and (not cid or str(det_card.get("cardId")) == str(cid)):
                            target_card = det_card
                            hx = slot_xs[pi]
                            target_slot = pi
                            break

            if target_card is None or hx is None:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10)
                return {"ok": False, "note": f"mouse_hand_not_found_expanded(hi={hi},cid={cid},hc={hc_est})"}

            # 第二段（纯像素展开校验 + 多点唤醒闭环 + 展开态轻量坐标核准）：确认进入展开态再移至展开槽中心
            arr_exp_chk, _ = self.cap.grab()
            is_exp = self._is_hand_expanded_pixel(arr_exp_chk, vw, vh)
            if not is_exp:
                for ex_rx, ex_ry in ((0.78, 0.935), (0.72, 0.915), (0.84, 0.920)):
                    self.mouse.move_screen(wl + vw * ex_rx, wt + vh * ex_ry, duration=0.05, straight=True)
                    time.sleep(0.22)
                    arr_exp_chk, _ = self.cap.grab()
                    is_exp = self._is_hand_expanded_pixel(arr_exp_chk, vw, vh)
                    if is_exp:
                        break
                self.hand_currently_expanded = is_exp

            actual_slot = target_slot if target_slot is not None else min(range(len(slot_xs)), key=lambda i: abs(slot_xs[i] - hx))
            if target_card is not None and target_card.get("_verified") and 0 <= actual_slot < len(slot_xs):
                # 内存/悬停已精确校验槽位时，直接锁定标准槽位中心，禁止 OCR 漂移坐标覆盖（防点到右邻牌）
                hx = float(slot_xs[actual_slot])
                if hc_est >= 7 and actual_slot < hc_est - 1:
                    # 7~9 张手牌右牌压左牌，略微左偏避开右邻牌边缘遮挡区
                    hx -= 0.012 * vh
            elif cid:
                parsed_e2 = self._read_expanded_hand_fast(arr_exp_chk)
                exp_hand2 = (parsed_e2.get("me") or {}).get("hand") or []
                for oc in exp_hand2:
                    if str(oc.get("cardId")) == str(cid) and oc.get("_cx") is not None:
                        hx = float(oc["_cx"])
                        target_card = dict(oc)
                        actual_slot = min(range(len(slot_xs)), key=lambda i: abs(slot_xs[i] - hx))
                        break

            if not self.mouse.move_screen(wl + hx, wt + hy, duration=0.055, straight=True):
                return {"ok": False, "note": "mouse_move_to_expanded_card_aborted"}
            time.sleep(0.05 if cid else 0.035)

            rec_play_before = self._read_latest_tracker_record(max_age_sec=180.0)
            ok_play = self.mouse.right_click_client(
                wl, wt, hx, hy, post_sec=0.10 if rec_play_before is not None else 0.22, straight=True
            )
            if not ok_play:
                return {"ok": False, "note": "mouse_right_click_aborted"}

            # 模式选择 (modeIndex / modeIndexes)：统一等待弹出后按 OCR 聚类点击垂直纵排选项
            play_mode_indices = self._extract_mode_indices(action)
            if play_mode_indices:
                time.sleep(0.25)
                mres_play = self._select_mode_popup_mouse(
                    wl,
                    wt,
                    vw,
                    vh,
                    play_mode_indices,
                    mode_cnt=int(action.get("modeCount", 2)),
                    wait_max_sec=1.6,
                    tag="play_mode",
                )
                if not mres_play.get("ok"):
                    self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10)
                    self.hand_needs_full_refresh = True
                    return {"ok": False, "note": f"mouse_play_mode_popup_missing(hi={hi},cid={cid})"}

            # 指向目标 (targetIndex / targetZone)：左键单击敌方/己方随从或主战者
            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                self._click_target_with_verify(
                    wl,
                    wt,
                    vw,
                    vh,
                    str(action.get("targetZone") or "foe"),
                    int(action.get("targetIndex", 0) or 0),
                    cur_parsed,
                    wait_before=0.32,
                )

            # 若出牌动作未带目标但实机意外弹出选目标提示或严格暗幕深蓝无字，立即自动脱困，避免后续卡死
            if action.get("targetIndex") is None and action.get("targetZone") is None:
                arr_after_play, _ = self.cap.grab()
                need_force = self._is_end_turn_dark_blue(arr_after_play, vw, vh)
                if need_force or self._detect_mode_popup(arr_after_play, vw, vh):
                    self._resolve_pending_prompt_mouse(
                        arr_after_play,
                        wl,
                        wt,
                        vw,
                        vh,
                        cur_parsed,
                        force_target=need_force,
                        prefer_cancel=True,
                    )

            # 若 battle_tracker 在线，优先以场面快照变化 / 手牌 uid 消失校验出牌是否真正成功
            if rec_play_before is not None:
                p0_b = (rec_play_before["state"]["players"] or [{}])[0]
                pp_trk_b = int(p0_b.get("pp") or 0)
                uid_trk_b = int(target_card.get("_uid") or 0)
                snap_play_b = self._tracker_snap_tuple(rec_play_before)

                def _chk_play_ok(r_cur: Dict[str, Any]) -> bool:
                    p0_c = (r_cur["state"]["players"] or [{}])[0]
                    uid_gone = (
                        not any(int(h.get("unique_id") or 0) == uid_trk_b for h in (p0_c.get("hand") or []))
                        if uid_trk_b > 0
                        else False
                    )
                    snap_changed = self._tracker_snap_tuple(r_cur) != snap_play_b
                    if uid_trk_b > 0:
                        return uid_gone and (snap_changed or int(r_cur.get("seq") or 0) > int(rec_play_before.get("seq") or 0))
                    return snap_changed

                ok_trk_play, rec_play_after = self._wait_tracker_confirm(rec_play_before, _chk_play_ok, timeout_sec=1.3)
                if not ok_trk_play and not play_mode_indices and action.get("targetIndex") is None and action.get("targetZone") is None:
                    # 兜底：若右键出牌未生效（如手牌刚展开/动画吞点），再尝试一次确保展开后左键拖至场地中央
                    arr_retry_chk, _ = self.cap.grab()
                    if not self._is_hand_expanded_pixel(arr_retry_chk, vw, vh):
                        self.mouse.move_screen(wl + vw * 0.78, wt + vh * 0.935, duration=0.05, straight=True)
                        time.sleep(0.18)
                    self.mouse.drag_client(
                        wl, wt, hx, hy, vw * 0.50, vh * 0.48,
                        move_dur=0.06, drag_dur=0.18, pre_drag_hold=0.05, post_sec=0.12,
                    )
                    ok_trk_play, rec_play_after = self._wait_tracker_confirm(rec_play_before, _chk_play_ok, timeout_sec=1.3)
                if not ok_trk_play:
                    try:
                        arr_fail, _ = self.cap.grab()
                        Image.fromarray(arr_fail).save(AUTO_PLAY_LOGS / "play_fail_debug.png")
                    except Exception:
                        pass
                    self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.06)
                    self.hand_needs_full_refresh = True
                    pp_trk_a = int(((rec_play_after or {}).get("state", {}).get("players") or [{}])[0].get("pp") or pp_trk_b)
                    return {
                        "ok": False,
                        "note": f"tracker_play_not_confirmed(hi={hi},cid={cid},pp={pp_trk_b}->{pp_trk_a},exp={int(is_exp)},hx={hx:.1f})",
                    }

            # 登记刚打出的我方随从/护符供下一帧零点击直接认领真实 cardId 与落场动画/PP守卫
            played_type, played_cost = self._sync_after_play_card(
                target_card=target_card,
                actual_slot=actual_slot,
                cid=cid,
                cur_parsed=cur_parsed,
                keep_expanded=keep_expanded,
                wait_after=False,
            )

            # 出牌后按需收起手牌；tracker 已确认落盘时大幅缩短固定死等
            if keep_expanded:
                time.sleep(0.03 if rec_play_before is not None else 0.08)
            elif rec_play_before is not None:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.05)
            else:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.08)
                if played_type == "follower":
                    time.sleep(0.25)
                elif played_type == "spell":
                    time.sleep(0.22)
                elif played_type == "amulet":
                    time.sleep(0.20)
            self.board_relocate_needed = True
            self.last_play_card_ts = time.time()
            return {"ok": True, "note": f"mouse_rclick_play_hand_{hi}_{target_card.get('name')}"}

        if atype == "ATTACK":
            # 实机确认：左键单击己方随从会打开详情面板（用于点击进化/超进化），攻击使用左键平滑拖拽！
            idx = int(action.get("attackerIndex", 0))
            tgt_kind = str(action.get("targetKind") or "LEADER")
            tgt_idx = int(action.get("targetIndex", 0))
            sx, sy = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="follower")
            if tgt_kind == "LEADER":
                tx, ty = vw * 0.5, vh * 0.105
            else:
                tx, ty = self._slot_center("op", tgt_idx, op_board_n, vw, vh, kind_filter="follower")

            rec_atk_before = self._read_latest_tracker_record(max_age_sec=180.0)
            patch_r = max(36, int(0.085 * vh))

            def _crop_center(img_a: np.ndarray, cx_p: float, cy_p: float) -> np.ndarray:
                x0 = max(0, int(cx_p - patch_r))
                x1 = min(vw, int(cx_p + patch_r))
                y0 = max(0, int(cy_p - patch_r))
                y1 = min(vh, int(cy_p + patch_r))
                return img_a[y0:y1, x0:x1].astype(np.float32)

            src_before = None
            tgt_before = None
            if rec_atk_before is None:
                arr_before, _ = self.cap.grab()
                src_before = _crop_center(arr_before, sx, sy)
                tgt_before = _crop_center(arr_before, tx, ty)

            ok = self.mouse.drag_client(
                wl, wt, sx, sy, tx, ty,
                move_dur=0.09, drag_dur=0.18, pre_drag_hold=0.05,
                post_sec=0.12 if rec_atk_before is not None else 0.55,
            )
            if ok:
                self.just_ended_turn = False
                self.acted_this_turn = True
                self.board_relocate_needed = True
                if rec_atk_before is not None:
                    snap_atk_b = self._tracker_snap_tuple(rec_atk_before)
                    ok_trk_atk, _ = self._wait_tracker_confirm(
                        rec_atk_before,
                        lambda r: self._tracker_snap_tuple(r) != snap_atk_b,
                        timeout_sec=1.2,
                    )
                    if not ok_trk_atk:
                        if tgt_kind == "UNIT":
                            op_f_cache = [c for c in self.board_cache.get("opponent", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
                            if 0 <= tgt_idx < len(op_f_cache):
                                kws_o = list(op_f_cache[tgt_idx].get("keywords") or [])
                                if "潜行" not in kws_o:
                                    kws_o.append("潜行")
                                op_f_cache[tgt_idx]["keywords"] = kws_o
                        return {
                            "ok": False,
                            "note": f"tracker_attack_not_confirmed({idx}->{tgt_kind}:{tgt_idx})",
                        }
                else:
                    arr_after, _ = self.cap.grab()
                    src_after = _crop_center(arr_after, sx, sy)
                    tgt_after = _crop_center(arr_after, tx, ty)
                    mad_src = float(np.abs(src_after - src_before).mean()) if src_before is not None and src_before.shape == src_after.shape and src_before.size > 0 else 99.0
                    mad_tgt = float(np.abs(tgt_after - tgt_before).mean()) if tgt_before is not None and tgt_before.shape == tgt_after.shape and tgt_before.size > 0 else 99.0

                    # 若攻击敌方随从后双方区域均几乎无变化 -> 目标为潜行/不可攻击，绝不浪费攻击机会并立即标为潜行！
                    if tgt_kind == "UNIT" and mad_src < 4.2 and mad_tgt < 4.2:
                        op_f_cache = [c for c in self.board_cache.get("opponent", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
                        if 0 <= tgt_idx < len(op_f_cache):
                            kws_o = list(op_f_cache[tgt_idx].get("keywords") or [])
                            if "潜行" not in kws_o:
                                kws_o.append("潜行")
                            op_f_cache[tgt_idx]["keywords"] = kws_o
                        return {
                            "ok": False,
                            "note": f"mouse_drag_attack_blocked_mark_stealth_op_{tgt_idx}(mad={mad_src:.1f}/{mad_tgt:.1f})",
                        }

                me_followers = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "follower"]
                if 0 <= idx < len(me_followers):
                    self.attacked_sigs_this_turn.append((float(me_followers[idx].get("_cx") or sx), int(me_followers[idx].get("attack", 1))))
                me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
                if 0 <= idx < len(me_f_cache):
                    me_f_cache[idx]["hasAttackedThisTurn"] = True
            return {"ok": ok, "note": f"mouse_drag_attack_{idx}_to_{tgt_kind}"}

        if atype == "EVOLVE":
            # 实机确认：左键单击己方随从 -> 左上详情面板内出现「进化」与「超进化」按钮 -> OCR 精确查找并左键点击
            idx = int(action.get("attackerIndex", 0))
            mode = str(action.get("mode") or "normal").lower()
            tx, ty = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="follower")
            ok = self.mouse.click_client(wl, wt, tx, ty, post_sec=0.45)
            if not ok:
                return {"ok": False, "note": f"mouse_click_evolve_card_aborted_slot_{idx}"}

            arr_evo, _ = self.cap.grab()
            try:
                AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
                Image.fromarray(arr_evo).save(AUTO_PLAY_LOGS / "live_evolve_popup.png")
            except Exception:
                pass

            def find_evo_btn(hits: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
                # 1) 精确按钮文字匹配（避免误点技能描述里的【进化时】/【超进化时】）
                exact_cands: List[Dict[str, Any]] = []
                fuzzy_cands: List[Dict[str, Any]] = []
                for h in hits:
                    t = str(h.get("text") or "").replace(" ", "")
                    if mode == "super":
                        if t in ("超进化", "超進化"):
                            exact_cands.append(h)
                        elif ("超进化" in t or "超進化" in t) and "时" not in t and "時" not in t:
                            fuzzy_cands.append(h)
                    else:
                        if t in ("进化", "進化"):
                            exact_cands.append(h)
                        elif ("进化" in t or "進化" in t) and "超" not in t and "时" not in t and "時" not in t:
                            fuzzy_cands.append(h)
                pool = exact_cands or fuzzy_cands
                if not pool:
                    return None
                # 按钮位于详情面板下方，若有多处命中优先取最靠下的按钮
                pool.sort(key=lambda z: float(z.get("cy", 0.0)), reverse=True)
                return pool[0]

            # 1) 紧致 ROI 直扫左侧详情面板（去掉全屏兜底，避免整屏 OCR 空转）；命中后缓存按钮相对坐标
            all_hits: List[Dict[str, Any]] = []
            btn = None
            boxes: List[Tuple[int, int, int, int]] = []
            cached_ratio = self.evo_btn_ratio_cache.get(mode)
            if cached_ratio is not None:
                ccx, ccy = cached_ratio[0] * vw, cached_ratio[1] * vh
                boxes.append((
                    max(0, int(ccx - 0.11 * vw)),
                    max(0, int(ccy - 0.09 * vh)),
                    min(vw, int(ccx + 0.11 * vw)),
                    min(vh, int(ccy + 0.09 * vh)),
                ))
            boxes.append((int(vw * 0.02), int(vh * 0.24), int(vw * 0.30), int(vh * 0.82)))
            for box in boxes:
                hits = self.reader._ocr_roi(arr_evo, box, scale=1.0, pad=8)
                all_hits.extend(hits)
                btn = find_evo_btn(hits)
                if btn is not None:
                    self.evo_btn_ratio_cache[mode] = (float(btn["cx"]) / vw, float(btn["cy"]) / vh)
                    break

            if btn is None and len(all_hits) == 0:
                # 若点空（极可能是缓存里排在前面的幽灵随从槽），立刻现场重扫真实随从并淘汰幽灵自愈重试 1 次
                fresh_p = self.reader.read_frame(arr_evo, prefer_deck_ids=self.prefer_deck_ids, scan_board=True, skip_art_match=True)
                fresh_f = [s for s in ((fresh_p.get("me") or {}).get("boardSlots") or []) if s.get("kind") == "follower"]
                if fresh_f:
                    self.board_cache["me"] = [
                        c for c in self.board_cache.get("me", [])
                        if c.get("kind") != "follower" or any(abs(float(c.get("cx") or 0.0) - float(fs.get("_cx") or 0.0)) <= (0.11 * vh) for fs in fresh_f)
                    ]
                    use_idx = min(idx, len(fresh_f) - 1)
                    nx = float(fresh_f[use_idx].get("_cx") or tx)
                    ny = float(fresh_f[use_idx].get("_cy") or ty)
                    if abs(nx - tx) > 8.0 or abs(ny - ty) > 8.0:
                        if self.mouse.click_client(wl, wt, nx, ny, post_sec=0.40):
                            arr_evo, _ = self.cap.grab()
                            for box in boxes:
                                hits2 = self.reader._ocr_roi(arr_evo, box, scale=1.0, pad=8)
                                all_hits.extend(hits2)
                                btn = find_evo_btn(hits2)
                                if btn is not None:
                                    self.evo_btn_ratio_cache[mode] = (float(btn["cx"]) / vw, float(btn["cy"]) / vh)
                                    break

            if btn is None:
                has_activate_btn = any(
                    str(h.get("text") or "").replace(" ", "") in ("启动", "啟動", "能力启动", "发动")
                    for h in all_hits
                )
                if has_activate_btn:
                    self._reclassify_unit_as_amulet(arr_evo, idx)
                    self._dismiss_detail_popup(wl, wt, vw, vh)
                    return {
                        "ok": False,
                        "note": f"evolve_target_is_amulet_reclassified(mode={mode},slot={idx})",
                    }
                seen = [f"{h.get('text')}@({int(h.get('cx', 0))},{int(h.get('cy', 0))})" for h in all_hits[:12]]
                self._dismiss_detail_popup(wl, wt, vw, vh)
                locked_super = mode == "super" and any("再过" in str(h.get("text") or "") for h in all_hits)
                if locked_super:
                    if my_seat_cur := str(cur_parsed.get("mySeat") or "first"):
                        min_super = 6 if my_seat_cur == "second" else 7
                        if self.turn_counter >= min_super:
                            self.turn_counter = max(1, min_super - 1)
                note_suffix = "_super_evolve_locked" if locked_super else ""
                return {
                    "ok": False,
                    "note": f"evolve_btn_not_found{note_suffix}(mode={mode},slot={idx},seen={seen})",
                }

            # 点击进化/超进化按钮后以 battle_tracker 场面/EP/SEP/纹章变化校验，大幅缩短固定死等
            rec_evo_before = self._read_latest_tracker_record(max_age_sec=180.0)
            evo_wait = 0.40 if rec_evo_before is not None else (3.0 if mode == "super" else 2.1)
            ok_btn = self.mouse.click_client(wl, wt, float(btn["cx"]), float(btn["cy"]), post_sec=evo_wait)
            if not ok_btn:
                return {"ok": False, "note": f"mouse_click_evolve_btn_aborted(mode={mode},slot={idx})"}
            if rec_evo_before is not None:
                snap_evo_b = self._tracker_snap_tuple(rec_evo_before)
                ok_trk_evo, _ = self._wait_tracker_confirm(
                    rec_evo_before,
                    lambda r: self._tracker_snap_tuple(r) != snap_evo_b,
                    timeout_sec=2.6 if mode == "super" else 1.8,
                )
                if ok_trk_evo:
                    time.sleep(0.35 if mode == "super" else 0.22)

            me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
            me_f_parsed = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "follower"]
            evo_cid = 0
            if 0 <= idx < len(me_f_cache):
                evo_cid = int(me_f_cache[idx].get("cardId") or 0)
            if evo_cid == 0 and 0 <= idx < len(me_f_parsed):
                evo_cid = int(me_f_parsed[idx].get("cardId") or 0)

            # 进化重放【模式】（如甜美存在 10733110）：点选指定模式，缺省时防卡死兜底检测弹窗
            evo_mode_indices = self._extract_mode_indices(action)
            evo_mode_note = ""
            if evo_mode_indices:
                mres = self._select_mode_popup_mouse(
                    wl,
                    wt,
                    vw,
                    vh,
                    evo_mode_indices,
                    mode_cnt=int(action.get("modeCount", 2)),
                    wait_max_sec=2.6,
                    tag="evolve_mode",
                )
                evo_mode_note = f"_mode{mres.get('selected')}"
            else:
                fb_deadline = time.time() + (1.2 if evo_cid in REPLAY_MODE_EVOLVE_IDS else 0.0)
                while True:
                    arr_fb, _ = self.cap.grab()
                    if self._detect_mode_popup(arr_fb, vw, vh):
                        mres = self._select_mode_popup_mouse(
                            wl,
                            wt,
                            vw,
                            vh,
                            [0],
                            mode_cnt=int(action.get("modeCount", 2)),
                            wait_max_sec=0.2,
                            tag="evolve_mode_fallback",
                        )
                        evo_mode_note = f"_modefb{mres.get('selected')}"
                        break
                    if time.time() >= fb_deadline:
                        break
                    time.sleep(0.25)

            # 兼容进化时带指向目标（例如进化打伤敌方随从）
            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                self._click_target_with_verify(
                    wl,
                    wt,
                    vw,
                    vh,
                    str(action.get("targetZone") or "foe"),
                    int(action.get("targetIndex", 0) or 0),
                    cur_parsed,
                    wait_before=0.42,
                )
            else:
                arr_after_evo, _ = self.cap.grab()
                need_force_e = self._is_end_turn_dark_blue(arr_after_evo, vw, vh)
                if need_force_e or self._detect_mode_popup(arr_after_evo, vw, vh):
                    self._resolve_pending_prompt_mouse(
                        arr_after_evo,
                        wl,
                        wt,
                        vw,
                        vh,
                        cur_parsed,
                        force_target=need_force_e,
                        prefer_cancel=False,
                    )

            self._sync_evolved_unit_cache(idx, mode, evo_cid, cur_parsed, action=action)
            self.board_relocate_needed = True
            return {
                "ok": True,
                "note": f"mouse_click_{mode}_evolve_slot_{idx}{evo_mode_note}_btn_{btn.get('text')}@({int(btn['cx'])},{int(btn['cy'])})",
            }

        if atype == "ACTIVATE":
            # 键位设置：护符直接单击右键启动；先闭合残留的左侧详情窗避免误挡目标，并做 PP/画面生效闭环校验与自动重试
            idx = int(action.get("amuletIndex", 0))
            if self.reader._detect_detail_panel_open(crop_roi(arr_now, rois["detail_panel"])):
                self._dismiss_detail_popup(wl, wt, vw, vh)
                arr_now, _ = self.cap.grab()
            ax, ay = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="amulet")
            me_amulets_now = [s for s in ((cur_parsed.get("me") or {}).get("boardSlots") or []) if s.get("kind") == "amulet"]
            act_cid = int(me_amulets_now[idx].get("cardId") or 0) if 0 <= idx < len(me_amulets_now) else int(action.get("cardId") or 0)
            hc_before = int((cur_parsed.get("me") or {}).get("handCount") or len(self.known_hand) or 0)
            pp_before = int((cur_parsed.get("me") or {}).get("resource") or 0)
            act_r = max(24, int(0.070 * vh))

            def _crop_act_patch(img_a: np.ndarray, cx_p: float, cy_p: float) -> np.ndarray:
                x0 = max(0, int(cx_p - act_r))
                x1 = min(vw, int(cx_p + act_r))
                y0 = max(0, int(cy_p - act_r))
                y1 = min(vh, int(cy_p + act_r))
                return img_a[y0:y1, x0:x1].astype(np.float32)

            def _verify_activate_effect(img_chk: np.ndarray, mad_val: float) -> Tuple[bool, int, int]:
                pp_chk = pp_before
                hc_chk = hc_before
                if act_cid in SELF_VANISH_ACTIVATE_IDS or act_cid == 10031210:
                    p_chk = self.reader.read_frame(
                        img_chk,
                        prefer_deck_ids=self.prefer_deck_ids,
                        scan_board=False,
                    )
                    me_chk = p_chk.get("me") or {}
                    pp_chk = int(me_chk.get("resource") or pp_before)
                    hc_chk = int(me_chk.get("handCount") or hc_before)
                    if act_cid in SELF_VANISH_ACTIVATE_IDS:
                        return (hc_chk > hc_before), pp_chk, hc_chk
                    return (pp_chk < pp_before or hc_chk > hc_before), pp_chk, hc_chk
                if mad_val < 3.5:
                    pp_chk, _, _ = self.reader._parse_pp_roi(img_chk, rois["my_pp"], rois["my_pp_num"])
                    return (pp_before > 0 and pp_chk < pp_before), pp_chk, hc_chk
                return True, pp_chk, hc_chk

            rec_act_before = self._read_latest_tracker_record(max_age_sec=180.0)
            if rec_act_before is not None:
                snap_act_b = self._tracker_snap_tuple(rec_act_before)
                ok_act = self.mouse.right_click_client(wl, wt, ax, ay, post_sec=0.08)
                note_act = f"mouse_rclick_activate_amulet_{idx}"
                if ok_act:
                    self.acted_this_turn = True
                    self.just_ended_turn = False
                    self.board_relocate_needed = True
                    if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                        self._click_target_with_verify(
                            wl,
                            wt,
                            vw,
                            vh,
                            str(action.get("targetZone") or "foe"),
                            int(action.get("targetIndex", 0) or 0),
                            cur_parsed,
                            wait_before=0.22,
                        )
                    ok_trk_act, rec_act_after = self._wait_tracker_confirm(
                        rec_act_before,
                        lambda r: self._tracker_snap_tuple(r) != snap_act_b,
                        timeout_sec=0.65,
                    )
                    if not ok_trk_act:
                        ok_act = self.mouse.right_click_client(wl, wt, ax, ay, post_sec=0.10)
                        note_act = f"mouse_rclick_activate_amulet_{idx}_retry"
                        if ok_act:
                            ok_trk_act, rec_act_after = self._wait_tracker_confirm(
                                rec_act_before,
                                lambda r: self._tracker_snap_tuple(r) != snap_act_b,
                                timeout_sec=0.90,
                            )
                    if not ok_trk_act:
                        p0_ab = (rec_act_before["state"]["players"] or [{}])[0]
                        pp_ab = int(p0_ab.get("pp") or 0)
                        pp_aa = int(((rec_act_after or {}).get("state", {}).get("players") or [{}])[0].get("pp") or pp_ab)
                        return {
                            "ok": False,
                            "note": f"tracker_activate_not_confirmed(idx={idx},cid={act_cid},pp={pp_ab}->{pp_aa})",
                        }
                    self._sync_activated_amulet_cache(idx, ax, cur_parsed, action)
                return {"ok": ok_act, "note": note_act}

            patch_before = _crop_act_patch(arr_now, ax, ay)
            ok_act = self.mouse.right_click_client(wl, wt, ax, ay, post_sec=0.45)
            note_act = f"mouse_rclick_activate_amulet_{idx}"

            if ok_act:
                arr_after_act, _ = self.cap.grab()
                patch_after = _crop_act_patch(arr_after_act, ax, ay)
                mad_act = (
                    float(np.abs(patch_after - patch_before).mean())
                    if patch_before.shape == patch_after.shape and patch_before.size > 0
                    else 99.0
                )
                eff_ok, pp_after, hc_after = _verify_activate_effect(arr_after_act, mad_act)
                if not eff_ok:
                    # 护符右键可能被前一张落场动画吞掉 -> 短等并重新右键重试 1 次
                    time.sleep(0.28)
                    arr_retry, _ = self.cap.grab()
                    patch_before2 = _crop_act_patch(arr_retry, ax, ay)
                    ok_act = self.mouse.right_click_client(wl, wt, ax, ay, post_sec=0.45)
                    note_act = f"mouse_rclick_activate_amulet_{idx}_retry"
                    if ok_act:
                        arr_after_act2, _ = self.cap.grab()
                        patch_after2 = _crop_act_patch(arr_after_act2, ax, ay)
                        mad_act2 = (
                            float(np.abs(patch_after2 - patch_before2).mean())
                            if patch_before2.shape == patch_after2.shape and patch_before2.size > 0
                            else 99.0
                        )
                        eff_ok2, pp_after2, hc_after2 = _verify_activate_effect(arr_after_act2, mad_act2)
                        if not eff_ok2:
                            # 两次均无抽牌/扣费效果 -> 标记该护符本回合已不可再点，防止无限循环重试
                            me_a_cache_f = [c for c in self.board_cache.get("me", []) if c.get("kind") == "amulet" and int(c.get("missedFrames") or 0) == 0]
                            if 0 <= idx < len(me_a_cache_f):
                                me_a_cache_f[idx]["hasActivatedThisTurn"] = True
                            return {
                                "ok": False,
                                "note": f"mouse_rclick_activate_amulet_{idx}_no_effect(cid={act_cid},mad={mad_act2:.1f},pp={pp_before}->{pp_after2},hc={hc_before}->{hc_after2})",
                            }

            if ok_act:
                self.acted_this_turn = True
                self.just_ended_turn = False
                self.board_relocate_needed = True
                # 若启动带指向目标（例如启动对对手 1 个随从造成伤害），补点目标
                if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                    self._click_target_with_verify(
                        wl,
                        wt,
                        vw,
                        vh,
                        str(action.get("targetZone") or "foe"),
                        int(action.get("targetIndex", 0) or 0),
                        cur_parsed,
                        wait_before=0.30,
                    )
                self._sync_activated_amulet_cache(idx, ax, cur_parsed, action)
                if rec_act_before is not None:
                    p0_ab = (rec_act_before["state"]["players"] or [{}])[0]
                    pp_ab = int(p0_ab.get("pp") or 0)
                    hc_ab = len(p0_ab.get("hand") or [])
                    cem_ab = int(p0_ab.get("cemetery") or 0)
                    act_uid_b = int(me_amulets_now[idx].get("uid") or 0) if 0 <= idx < len(me_amulets_now) else 0
                    stack_ab = int(me_amulets_now[idx].get("stack") or 0) if 0 <= idx < len(me_amulets_now) else 0

                    def _chk_act_ok(r_cur: Dict[str, Any]) -> bool:
                        p0_c = (r_cur["state"]["players"] or [{}])[0]
                        lg_c = r_cur["state"].get("legal") or {}
                        act_legal_c = set(lg_c.get("activation_field") or []) | set(lg_c.get("activation_with_ex_pp") or [])
                        field_c = p0_c.get("field") or []
                        if act_uid_b > 0:
                            cur_ent = next((f for f in field_c if int(f.get("unique_id") or 0) == act_uid_b), None)
                            if cur_ent is None:
                                return True
                            if act_uid_b not in act_legal_c:
                                return True
                            if int(cur_ent.get("stack") or 0) != stack_ab:
                                return True
                        if len(p0_c.get("hand") or []) > hc_ab or int(p0_c.get("cemetery") or 0) > cem_ab:
                            return True
                        return int(p0_c.get("pp") or 0) < pp_ab

                    ok_trk_act, rec_act_after = self._wait_tracker_confirm(rec_act_before, _chk_act_ok, timeout_sec=1.5)
                    if not ok_trk_act:
                        pp_aa = int(((rec_act_after or {}).get("state", {}).get("players") or [{}])[0].get("pp") or pp_ab)
                        return {
                            "ok": False,
                            "note": f"tracker_activate_not_confirmed(idx={idx},cid={act_cid},pp={pp_ab}->{pp_aa})",
                        }
            return {"ok": ok_act, "note": note_act}

        return {"ok": False, "note": f"unsupported_action_{atype}"}

    def _do_action_gamepad(self, action: Dict[str, Any]) -> Dict[str, Any]:
        """纯 ViGEmBus 模拟 Xbox 360 手柄后端：闭环蓝宝石光标 + 点击-点击交互 + 全状态同步。"""
        assert self.gp is not None and self.servo is not None
        self._ensure_game_focus()
        arr_now, win = self.cap.grab()
        wl, wt = win.client_left, win.client_top
        vh, vw, _ = arr_now.shape
        rois = compute_all_rois(vw, vh)

        if self.last_parsed is not None and (time.time() - self.last_parsed_ts) < 2.5 and self.last_parsed.get("phase") == "battle":
            cur_parsed = self.last_parsed
        else:
            cur_parsed = self.reader.read_frame(arr_now, prefer_deck_ids=self.prefer_deck_ids, scan_board=True)
            self.last_parsed = cur_parsed
            self.last_parsed_ts = time.time()
        my_board_n = max(1, len(cur_parsed.get("me", {}).get("boardSlots", [])))
        op_board_n = max(1, len(cur_parsed.get("opponent", {}).get("boardSlots", [])))
        atype = str(action.get("type") or "")

        if atype == "CLICK_POINT":
            cx = float(action.get("x", vw * 0.5))
            cy = float(action.get("y", vh * 0.5))
            ok = self._click_client_auto(wl, wt, cx, cy, post_sec=0.35, tol_px=28.0)
            return {"ok": ok, "note": f"gamepad_click_point({int(cx)},{int(cy)}):{action.get('label', '')}"}

        if atype == "DISMISS_UI":
            self.hand_currently_expanded = False
            self.gp.tap("B", hold_sec=0.07, post_sec=0.25)
            return {"ok": True, "note": "gamepad_dismiss_ui"}

        if atype == "BATCH":
            sub_actions = list(action.get("actions") or [])
            if not sub_actions:
                return {"ok": True, "note": "gamepad_batch_empty"}
            notes: List[str] = []
            for bi, sub in enumerate(sub_actions):
                if emergency_stop_pressed():
                    self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.08, vw=vw)
                    return {"ok": False, "note": f"emergency_stop_f12_in_batch_{bi}"}
                sub_copy = dict(sub)
                next_is_play = (bi + 1 < len(sub_actions) and str(sub_actions[bi + 1].get("type") or "") == "PLAY_CARD")
                if str(sub_copy.get("type") or "") == "PLAY_CARD":
                    sub_copy["_keepExpanded"] = next_is_play
                res_sub = self._do_action_gamepad(sub_copy)
                notes.append(str(res_sub.get("note") or ""))
                if not res_sub.get("ok"):
                    self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.08, vw=vw)
                    return {"ok": False, "note": f"batch_stopped_at_{bi}:{' -> '.join(notes)}"}
            self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10, vw=vw)
            return {"ok": True, "note": f"gamepad_batch({len(sub_actions)}):{' -> '.join(notes)}"}

        if atype == "END_TURN":
            self.gp.tap("B", hold_sec=0.06, post_sec=0.08)
            self.gp.trigger("RT", value=255, hold_sec=0.40, post_sec=0.30)
            arr_et, _ = self.cap.grab()
            et_roi = rois["end_turn"]
            still_my_turn = self.reader._detect_end_turn_my_turn(crop_roi(arr_et, et_roi))
            end_note = "gamepad_end_turn_rt"
            if still_my_turn:
                ex, ey = self._roi_center(et_roi)
                self._click_client_auto(wl, wt, ex, ey, post_sec=0.35, tol_px=28.0)
                arr_et2, _ = self.cap.grab()
                still_my_turn = self.reader._detect_end_turn_my_turn(crop_roi(arr_et2, et_roi))
                end_note = "gamepad_end_turn_click_a"
            if not still_my_turn:
                self.hand_currently_expanded = False
                self.last_parsed = None
                self.last_play_expected_min_pp = 0
                self.last_play_pp_deadline = 0.0
                self.just_ended_turn = True
                return {"ok": True, "note": end_note}
            return {"ok": False, "note": "gamepad_end_turn_still_my_turn"}

        if atype == "MULLIGAN":
            replace_indices = [int(i) for i in (action.get("replaceIndices") or [])]
            arr_m, _ = self.cap.grab()
            vh_m, vw_m, _ = arr_m.shape
            parsed_m = self.reader.read_frame(arr_m, prefer_deck_ids=self.prefer_deck_ids)
            mcards = parsed_m.get("mulliganCards") or []
            for ri in replace_indices:
                if 0 <= ri < len(mcards) and mcards[ri].get("_cx") is not None:
                    tx = float(mcards[ri]["_cx"])
                    ty = float(mcards[ri]["_cy"]) - 0.04 * vh_m
                else:
                    tx = vw_m * 0.5 + (ri - 1.5) * 0.255 * vh_m
                    ty = vh_m * 0.52
                self._click_client_auto(wl, wt, tx, ty, post_sec=0.22, tol_px=28.0)
            self.gp.trigger("RT", value=255, hold_sec=0.35, post_sec=0.35)
            arr_m_chk, _ = self.cap.grab()
            m_hits = self.reader._ocr_roi(arr_m_chk, rois["mulligan_hint"], scale=0.85, pad=6)
            mull_note = f"gamepad_mulligan_replace_{replace_indices}_rt"
            if any(k in "".join(h.get("text") or "" for h in m_hits) for k in ("交换", "交換", "拖动", "拖動")):
                self._click_client_auto(wl, wt, vw_m - 0.18 * vh_m, vh_m * 0.502, post_sec=0.45, tol_px=28.0)
                mull_note = f"gamepad_mulligan_replace_{replace_indices}_click_a"
            rep_set = set(replace_indices)
            kept = [dict(c, _verified=True) for idx_m, c in enumerate(mcards) if idx_m not in rep_set and c.get("cardId")]
            self.known_hand = kept if not rep_set else []
            self.hand_needs_full_refresh = bool(rep_set)
            return {"ok": True, "note": mull_note}

        if atype == "MULLIGAN_CONFIRM":
            self.gp.trigger("RT", value=255, hold_sec=0.35, post_sec=0.35)
            arr_m_chk, _ = self.cap.grab()
            m_hits = self.reader._ocr_roi(arr_m_chk, rois["mulligan_hint"], scale=0.85, pad=6)
            if any(k in "".join(h.get("text") or "" for h in m_hits) for k in ("交换", "交換", "拖动", "拖動")):
                self._click_client_auto(wl, wt, vw - 0.18 * vh, vh * 0.502, post_sec=0.45, tol_px=28.0)
                return {"ok": True, "note": "gamepad_mulligan_confirm_click_a"}
            return {"ok": True, "note": "gamepad_mulligan_confirm_rt"}

        if atype == "USE_EXTRA_PP":
            self.gp.tap("B", hold_sec=0.06, post_sec=0.08)
            self.gp.tap("Y", hold_sec=0.07, post_sec=0.28)
            ex_roi = rois["extra_pp"]
            arr_ex, _ = self.cap.grab()
            still_avail = self.reader._detect_extra_pp_available(crop_roi(arr_ex, ex_roi))
            if still_avail:
                ecx, ecy = self._roi_center(ex_roi)
                self._click_client_auto(wl, wt, ecx, ecy, post_sec=0.26)
                arr_ex2, _ = self.cap.grab()
                still_avail = self.reader._detect_extra_pp_available(crop_roi(arr_ex2, ex_roi))
            if not still_avail:
                self.just_ended_turn = False
                self.acted_this_turn = True
                if self.last_parsed is not None and isinstance(self.last_parsed.get("me"), dict):
                    self.last_parsed["me"]["resource"] = int(self.last_parsed["me"].get("resource") or 0) + 1
                    self.last_parsed["me"]["extraPpUsedThisTurn"] = True
                    self.last_parsed["me"]["extraPpAvailable"] = False
                return {"ok": True, "note": "gamepad_extra_pp_y"}
            return {"ok": False, "note": "gamepad_extra_pp_still_available"}

        if atype == "PLAY_CARD":
            hi = int(action.get("handIndex", 0))
            cid = action.get("cardId")
            keep_expanded = bool(action.get("_keepExpanded", False))
            if self.reader._detect_detail_panel_open(crop_roi(arr_now, rois["detail_panel"])):
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)

            ok_focus, focus_note, target_card, actual_slot = self._focus_hand_card(
                hi, expected_card_id=str(cid) if cid else None
            )
            if not ok_focus or target_card is None:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10, vw=vw)
                return {"ok": False, "note": f"focus_failed_hand_{hi}:{focus_note}"}

            # 官方手柄快捷键：打出选中手牌 = X
            self.gp.tap("X", hold_sec=0.07, post_sec=0.26)

            play_mode_indices = self._extract_mode_indices(action)
            if play_mode_indices:
                time.sleep(0.24)
                self._select_mode_popup_mouse(
                    wl, wt, vw, vh,
                    play_mode_indices,
                    mode_cnt=int(action.get("modeCount", 2)),
                    wait_max_sec=1.6,
                    tag="play_mode",
                )

            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                self._click_target_with_verify(
                    wl, wt, vw, vh,
                    str(action.get("targetZone") or "foe"),
                    int(action.get("targetIndex", 0) or 0),
                    cur_parsed,
                    wait_before=0.30,
                )

            played_type, _played_cost = self._sync_after_play_card(
                target_card=target_card,
                actual_slot=actual_slot,
                cid=cid,
                cur_parsed=cur_parsed,
                keep_expanded=keep_expanded,
                wait_after=False,
            )

            if keep_expanded:
                time.sleep(0.08)
            else:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10, vw=vw)
                if played_type == "follower":
                    time.sleep(0.25)
                elif played_type == "spell":
                    time.sleep(0.22)
                elif played_type == "amulet":
                    time.sleep(0.20)

            if action.get("targetIndex") is None and action.get("targetZone") is None:
                arr_after_play, _ = self.cap.grab()
                need_force = self._is_end_turn_dark_blue(arr_after_play, vw, vh)
                if need_force or self._detect_mode_popup(arr_after_play, vw, vh):
                    self._resolve_pending_prompt_mouse(
                        arr_after_play, wl, wt, vw, vh, cur_parsed,
                        force_target=need_force, prefer_cancel=True,
                    )
            return {"ok": True, "note": f"gamepad_play_hand_{actual_slot}_{target_card.get('name')}"}

        if atype == "ATTACK":
            self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.16, vw=vw)
            idx = int(action.get("attackerIndex", 0))
            tgt_kind = str(action.get("targetKind") or "LEADER")
            tgt_idx = int(action.get("targetIndex", 0))
            sx, sy = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="follower")
            if tgt_kind == "LEADER":
                tx, ty = vw * 0.5, vh * 0.105
            else:
                tx, ty = self._slot_center("op", tgt_idx, op_board_n, vw, vh, kind_filter="follower")

            arr_before, _ = self.cap.grab()
            patch_r = max(36, int(0.085 * vh))

            def _crop_gp(img_a: np.ndarray, cx_p: float, cy_p: float) -> np.ndarray:
                x0 = max(0, int(cx_p - patch_r))
                x1 = min(vw, int(cx_p + patch_r))
                y0 = max(0, int(cy_p - patch_r))
                y1 = min(vh, int(cy_p + patch_r))
                return img_a[y0:y1, x0:x1].astype(np.float32)

            src_before = _crop_gp(arr_before, sx, sy)
            tgt_before = _crop_gp(arr_before, tx, ty)

            ok_sel = self._click_client_auto(wl, wt, sx, sy, post_sec=0.18, tol_px=26.0)
            if not ok_sel:
                return {"ok": False, "note": f"gamepad_attack_select_failed_slot_{idx}"}
            ok_hit = self._click_client_auto(wl, wt, tx, ty, post_sec=0.45, tol_px=28.0)
            if not ok_hit:
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                return {"ok": False, "note": f"gamepad_attack_target_failed_{tgt_kind}_{tgt_idx}"}

            self.just_ended_turn = False
            self.acted_this_turn = True
            arr_after, _ = self.cap.grab()
            src_after = _crop_gp(arr_after, sx, sy)
            tgt_after = _crop_gp(arr_after, tx, ty)
            mad_src = float(np.abs(src_after - src_before).mean()) if src_before.shape == src_after.shape and src_before.size > 0 else 99.0
            mad_tgt = float(np.abs(tgt_after - tgt_before).mean()) if tgt_before.shape == tgt_after.shape and tgt_before.size > 0 else 99.0

            if tgt_kind == "UNIT" and mad_src < 4.2 and mad_tgt < 4.2:
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                op_f_cache = [c for c in self.board_cache.get("opponent", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
                if 0 <= tgt_idx < len(op_f_cache):
                    kws_o = list(op_f_cache[tgt_idx].get("keywords") or [])
                    if "潜行" not in kws_o:
                        kws_o.append("潜行")
                    op_f_cache[tgt_idx]["keywords"] = kws_o
                return {"ok": False, "note": f"gamepad_attack_blocked_mark_stealth_op_{tgt_idx}(mad={mad_src:.1f}/{mad_tgt:.1f})"}

            me_followers = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "follower"]
            if 0 <= idx < len(me_followers):
                self.attacked_sigs_this_turn.append((float(me_followers[idx].get("_cx") or sx), int(me_followers[idx].get("attack", 1))))
            me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
            if 0 <= idx < len(me_f_cache):
                me_f_cache[idx]["hasAttackedThisTurn"] = True
            return {"ok": True, "note": f"gamepad_attack_{idx}_to_{tgt_kind}"}

        if atype == "EVOLVE":
            self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.16, vw=vw)
            idx = int(action.get("attackerIndex", 0))
            mode = str(action.get("mode") or "normal").lower()
            sx, sy = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="follower")
            if not self._click_client_auto(wl, wt, sx, sy, post_sec=0.42, tol_px=26.0):
                return {"ok": False, "note": f"gamepad_evolve_select_failed_slot_{idx}"}

            arr_evo, _ = self.cap.grab()
            btn, all_hits = self._find_popup_action_btn(arr_evo, vw, vh, mode)
            if btn is None and len(all_hits) == 0:
                fresh_p = self.reader.read_frame(arr_evo, prefer_deck_ids=self.prefer_deck_ids, scan_board=True, skip_art_match=True)
                fresh_f = [s for s in ((fresh_p.get("me") or {}).get("boardSlots") or []) if s.get("kind") == "follower"]
                if fresh_f:
                    self.board_cache["me"] = [
                        c for c in self.board_cache.get("me", [])
                        if c.get("kind") != "follower" or any(abs(float(c.get("cx") or 0.0) - float(fs.get("_cx") or 0.0)) <= (0.11 * vh) for fs in fresh_f)
                    ]
                    use_idx = min(idx, len(fresh_f) - 1)
                    nx = float(fresh_f[use_idx].get("_cx") or sx)
                    ny = float(fresh_f[use_idx].get("_cy") or sy)
                    if (abs(nx - sx) > 8.0 or abs(ny - sy) > 8.0) and self._click_client_auto(wl, wt, nx, ny, post_sec=0.40, tol_px=26.0):
                        arr_evo, _ = self.cap.grab()
                        btn, hits2 = self._find_popup_action_btn(arr_evo, vw, vh, mode)
                        all_hits.extend(hits2)

            if btn is None:
                has_activate_btn = any(
                    str(h.get("text") or "").replace(" ", "") in ("启动", "啟動", "能力启动", "发动")
                    for h in all_hits
                )
                if has_activate_btn:
                    self._reclassify_unit_as_amulet(arr_evo, idx)
                    self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                    return {"ok": False, "note": f"evolve_target_is_amulet_reclassified(mode={mode},slot={idx})"}
                seen = [f"{h.get('text')}@({int(h.get('cx', 0))},{int(h.get('cy', 0))})" for h in all_hits[:12]]
                locked_super = mode == "super" and any("再过" in str(h.get("text") or "") for h in all_hits)
                if locked_super:
                    if my_seat_cur := str(cur_parsed.get("mySeat") or "first"):
                        min_super = 6 if my_seat_cur == "second" else 7
                        if self.turn_counter >= min_super:
                            self.turn_counter = max(1, min_super - 1)
                note_suffix = "_super_evolve_locked" if locked_super else ""
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                return {"ok": False, "note": f"gamepad_evolve_btn_not_found{note_suffix}(mode={mode},slot={idx},seen={seen})"}

            btn_ok, evo_ratio, evo_v = self._is_popup_action_btn_enabled(arr_evo, btn, vw, vh)
            if not btn_ok:
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                return {"ok": False, "note": f"gamepad_evolve_btn_disabled(mode={mode},slot={idx},ratio={evo_ratio:.3f},v={evo_v:.1f})"}

            evo_wait = 3.0 if mode == "super" else 2.1
            if not self._click_client_auto(wl, wt, float(btn["cx"]), float(btn["cy"]), post_sec=evo_wait, tol_px=24.0):
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                return {"ok": False, "note": f"gamepad_evolve_btn_click_aborted(mode={mode},slot={idx})"}

            me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
            me_f_parsed = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "follower"]
            evo_cid = int(me_f_cache[idx].get("cardId") or 0) if 0 <= idx < len(me_f_cache) else 0
            if evo_cid == 0 and 0 <= idx < len(me_f_parsed):
                evo_cid = int(me_f_parsed[idx].get("cardId") or 0)

            evo_mode_indices = self._extract_mode_indices(action)
            evo_mode_note = ""
            if evo_mode_indices:
                mres = self._select_mode_popup_mouse(
                    wl, wt, vw, vh, evo_mode_indices,
                    mode_cnt=int(action.get("modeCount", 2)),
                    wait_max_sec=2.6,
                    tag="evolve_mode",
                )
                evo_mode_note = f"_mode{mres.get('selected')}"
            else:
                fb_deadline = time.time() + (1.2 if evo_cid in REPLAY_MODE_EVOLVE_IDS else 0.0)
                while True:
                    arr_fb, _ = self.cap.grab()
                    if self._detect_mode_popup(arr_fb, vw, vh):
                        mres = self._select_mode_popup_mouse(
                            wl, wt, vw, vh, [0],
                            mode_cnt=int(action.get("modeCount", 2)),
                            wait_max_sec=0.2,
                            tag="evolve_mode_fallback",
                        )
                        evo_mode_note = f"_modefb{mres.get('selected')}"
                        break
                    if time.time() >= fb_deadline:
                        break
                    time.sleep(0.25)

            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                self._click_target_with_verify(
                    wl, wt, vw, vh,
                    str(action.get("targetZone") or "foe"),
                    int(action.get("targetIndex", 0) or 0),
                    cur_parsed,
                    wait_before=0.42,
                )
            else:
                arr_after_evo, _ = self.cap.grab()
                need_force_e = self._is_end_turn_dark_blue(arr_after_evo, vw, vh)
                if need_force_e or self._detect_mode_popup(arr_after_evo, vw, vh):
                    self._resolve_pending_prompt_mouse(
                        arr_after_evo, wl, wt, vw, vh, cur_parsed,
                        force_target=need_force_e, prefer_cancel=False,
                    )

            self._sync_evolved_unit_cache(idx, mode, evo_cid, cur_parsed, action=action)
            return {
                "ok": True,
                "note": f"gamepad_{mode}_evolve_slot_{idx}{evo_mode_note}_btn_{btn.get('text')}@({int(btn['cx'])},{int(btn['cy'])})",
            }

        if atype == "ACTIVATE":
            self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.16, vw=vw)
            idx = int(action.get("amuletIndex", 0))
            ax, ay = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="amulet")
            if not self._click_client_auto(wl, wt, ax, ay, post_sec=0.38, tol_px=26.0):
                return {"ok": False, "note": f"gamepad_activate_select_failed_{idx}"}

            arr_act, _ = self.cap.grab()
            act_btn, _hits = self._find_popup_action_btn(arr_act, vw, vh, "activate")
            note_act = ""
            if act_btn is not None:
                btn_enabled, act_ratio, act_v = self._is_popup_action_btn_enabled(arr_act, act_btn, vw, vh)
                if not btn_enabled:
                    me_amulets = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "amulet"]
                    acid = int(me_amulets[idx].get("cardId") or 0) if 0 <= idx < len(me_amulets) else int(action.get("cardId") or 0)
                    if acid not in SELF_VANISH_ACTIVATE_IDS:
                        self.activated_amulets_this_turn.append((float(ax), acid))
                        me_a_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "amulet" and int(c.get("missedFrames") or 0) == 0]
                        if 0 <= idx < len(me_a_cache):
                            me_a_cache[idx]["hasActivatedThisTurn"] = True
                        if acid > 0:
                            self.activated_amulet_ids_this_turn.add(acid)
                    self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                    return {"ok": False, "note": f"activate_btn_disabled_gray(slot={idx},ratio={act_ratio:.3f},v={act_v:.1f})"}
                ok_act = self._click_client_auto(wl, wt, float(act_btn["cx"]), float(act_btn["cy"]), post_sec=0.52, tol_px=24.0)
                note_act = f"gamepad_activate_amulet_{idx}_btn_{act_btn.get('text')}@({int(act_btn['cx'])},{int(act_btn['cy'])})"
            else:
                self.gp.tap("B", hold_sec=0.06, post_sec=0.14)
                ok_mv, _ = self.servo.move_to(self._grab_rgb, ax, ay, tol_px=26.0, max_steps=5, stop_check=emergency_stop_pressed)
                if ok_mv:
                    self.gp.tap("X", hold_sec=0.07, post_sec=0.45)
                ok_act = bool(ok_mv)
                note_act = f"gamepad_x_activate_amulet_{idx}"

            if ok_act:
                self.acted_this_turn = True
                self.just_ended_turn = False
                self.board_relocate_needed = True
                if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                    self._click_target_with_verify(
                        wl, wt, vw, vh,
                        str(action.get("targetZone") or "foe"),
                        int(action.get("targetIndex", 0) or 0),
                        cur_parsed,
                        wait_before=0.30,
                    )
                self._sync_activated_amulet_cache(idx, ax, cur_parsed, action)
            return {"ok": ok_act, "note": note_act}

        return {"ok": False, "note": f"unsupported_action_{atype}"}

    def do_action(self, action: Dict[str, Any]) -> Dict[str, Any]:
        if emergency_stop_pressed():
            return {"ok": False, "note": "emergency_stop_f12"}
        if self.dry_input:
            return {"ok": True, "note": "dry_input_hud_only"}
        if self.backend != "gamepad" and self.mouse is not None:
            return self._do_action_mouse(action)
        if self.gp is None or self.servo is None:
            return {"ok": False, "note": "no_input_driver"}
        return self._do_action_gamepad(action)

    def close(self) -> None:
        if self.gp is not None:
            self.gp.close()
            self.gp = None


def main() -> None:
    ap = argparse.ArgumentParser(description="SVWB JSON Lines Live Bridge Host (Vision + ViGEm)")
    ap.add_argument("--title", type=str, default=None)
    ap.add_argument("--hwnd", type=int, default=None)
    ap.add_argument("--dry-input", action="store_true", help="参谋 HUD 只读模式（不发任何输入）")
    ap.add_argument("--backend", type=str, default="mouse", choices=["mouse", "gamepad"], help="输入后端: mouse (拟人鼠标，默认) | gamepad (纯虚拟手柄)")
    ap.add_argument("--prefer-deck-ids", type=str, default="", help="逗号分隔的我方卡组 cardId 列表，提升 OCR 卡名匹配精度")
    args = ap.parse_args()

    prefer_ids = [x.strip() for x in (args.prefer_deck_ids or "").split(",") if x.strip()]
    host = LiveBridgeHost(title_keyword=args.title, hwnd=args.hwnd, dry_input=args.dry_input, prefer_deck_ids=prefer_ids, backend=args.backend)
    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                cmd = req.get("cmd")
                if cmd == "ping":
                    resp = {"type": "ping", "ok": True}
                elif cmd == "state":
                    resp = {"type": "state", "ok": True, "data": host.read_state()}
                elif cmd == "do":
                    r = host.do_action(req.get("action") or {})
                    resp = {"type": "do", **r}
                elif cmd == "quit":
                    sys.stdout.write(json.dumps({"type": "quit", "ok": True}) + "\n")
                    sys.stdout.flush()
                    break
                else:
                    resp = {"type": "error", "ok": False, "note": f"unknown_cmd:{cmd}"}
            except Exception as exc:
                tb = traceback.extract_tb(exc.__traceback__)
                loc = f" ({Path(tb[-1].filename).name}:{tb[-1].lineno})" if tb else ""
                resp = {"type": "error", "ok": False, "note": f"{exc}{loc}"}
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    finally:
        host.close()


if __name__ == "__main__":
    main()
