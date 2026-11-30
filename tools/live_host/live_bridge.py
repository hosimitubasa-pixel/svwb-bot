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
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image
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
        self.last_active = None
        self.last_parsed: Optional[Dict[str, Any]] = None
        self.last_parsed_ts: float = 0.0
        self.last_full_ocr_ts: float = 0.0
        self.last_opp_frame_luma: Optional[float] = None
        self.hand_currently_expanded: bool = False
        self.evo_btn_ratio_cache: Dict[str, Tuple[float, float]] = {}
        self.played_by_opponent: List[str] = []
        self.evolved_this_turn: bool = False
        self.attacked_sigs_this_turn: List[Tuple[float, int]] = []  # [(cx, atk)] 本回合已攻击过的己方随从
        self.activated_amulets_this_turn: List[Tuple[float, int]] = []  # [(cx, cardId)] 本回合已启动过的己方护符
        self.activated_amulet_ids_this_turn: set[int] = set()
        self.activated_tribes_this_turn: List[str] = []  # 供 core/dynamic.js activatedTribe 门控（如解谜旋律打3）
        # 场上实体身份追踪缓存（靠打牌记录 + 左键单击新卡详情栏获取真实 cardId，跨帧继承避免重复点击）
        self.board_cache: Dict[str, List[Dict[str, Any]]] = {"me": [], "opponent": []}
        self.recent_played_cards: List[Dict[str, Any]] = []
        self.expected_my_followers_min: int = 0
        self.expected_my_followers_deadline: float = 0.0
        self.inspect_fail_cooldown: Dict[str, float] = {}
        # 双方纹章区槽位身份缓存（仅全新占槽时点查 1 次，绝不因呼吸光效反复点击！）
        self.emblem_roi_prev: Dict[str, Optional[np.ndarray]] = {"me": None, "opponent": None}
        self.emblem_cache: Dict[str, Dict[int, Dict[str, Any]]] = {"me": {}, "opponent": {}}
        # 我方手牌全生命周期账本（换牌保留 -> 抽牌追加 -> 遮挡/未知槽悬停左上高清详情框补全 -> 出牌移除）
        self.known_hand: List[Dict[str, Any]] = []
        self.hand_needs_full_refresh: bool = True

    def _reset_match_memory(self, keep_hand: bool = False) -> None:
        self.turn_counter = 1
        self.last_active = None
        self.last_opp_frame_luma = None
        self.hand_currently_expanded = False
        self.evolved_this_turn = False
        self.attacked_sigs_this_turn.clear()
        self.activated_amulets_this_turn.clear()
        self.activated_amulet_ids_this_turn.clear()
        self.activated_tribes_this_turn.clear()
        self.played_by_opponent.clear()
        self.board_cache = {"me": [], "opponent": []}
        self.recent_played_cards.clear()
        self.expected_my_followers_min = 0
        self.expected_my_followers_deadline = 0.0
        self.inspect_fail_cooldown.clear()
        self.emblem_roi_prev = {"me": None, "opponent": None}
        self.emblem_cache = {"me": {}, "opponent": {}}
        if not keep_hand:
            self.known_hand.clear()
            self.hand_needs_full_refresh = True

    def _dismiss_detail_popup(self, wl: int, wt: int, vw: int, vh: int) -> None:
        """点击左侧纯背景安全区 (0.25*vh, 0.58*vh) 收起详情浮窗（避开左侧对战记录按钮、左下纹章与战场槽位）。"""
        if self.mouse is None:
            return
        self.hand_currently_expanded = False
        self.mouse.click_client(wl, wt, 0.25 * vh, 0.58 * vh, post_sec=0.08)

    @staticmethod
    def _sanitize_stat_glitch(raw_val: int, ref_val: Optional[int], is_missing: bool = False) -> int:
        """
        修正单帧 OCR 偶发丢攻 (-1/0) 或贴边粘连出假两位数 (如 2->22, 1->21, 4->14, 1->11)。
        仅当已有可信参考值 ref_val 时纠偏，不影响真实 Buff/进化加攻。
        """
        if is_missing or raw_val < 0:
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
            not self.dry_input
            and self.backend != "gamepad"
            and self.mouse is not None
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

            # Step 1: 全局最优一对一匹配（严控 dx <= 0.135*vh，杜绝跨槽抢占邻居身份）
            max_dx = 0.135 * vh
            pairs: List[Tuple[float, int, int]] = []
            for si, s in enumerate(slots):
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                for pi, p in enumerate(prev_list):
                    if p.get("kind") != kind:
                        continue
                    dx = abs(scx - float(p.get("cx") or 0.0))
                    if dx > max_dx:
                        continue
                    cost = dx / max(1.0, vh)
                    if kind == "follower":
                        if int(s.get("attack", -1)) == int(p.get("attack", -2)):
                            cost -= 0.045
                        if int(s.get("health", -1)) == int(p.get("health", -2)):
                            cost -= 0.025
                    else:
                        if int(p.get("cardId") or 0) > 0:
                            cost -= 0.03
                    pairs.append((cost, si, pi))
            pairs.sort(key=lambda x: x[0])

            matched_map: Dict[int, Dict[str, Any]] = {}
            used_prev = set()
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
                                "bornTurn": self.turn_counter,
                            }
                            self.recent_played_cards.pop(ri)
                            break

            # Step 3: 仍未知 cardId 的新卡 -> 从右向左逐张左键单击查详情，每查完 1 张立刻关详情框！
            # 单步最多点查 2 张新未知卡，防止动画抖动时反复点查拖慢节奏导致超时
            inspect_order = sorted(range(len(slots)), key=lambda i: float(slots[i].get("_cx") or 0.0), reverse=True)
            inspected_count = 0
            for si in inspect_order:
                if inspected_count >= 2:
                    break
                s = slots[si]
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                scy = float(s.get("_cy") or (vh * (0.555 if side == "me" else 0.320)))
                matched_prev = matched_map.get(si)
                cid = int((matched_prev or {}).get("cardId") or 0)
                cd_key = f"{side}:{kind}:{int(round(scx / 40.0))}"
                if cid == 0 and can_click and now_ts >= self.inspect_fail_cooldown.get(cd_key, 0.0):
                    if not emergency_stop_pressed():
                        self._ensure_game_focus()
                        ok_clk = self.mouse.click_client(wl, wt, scx, scy, post_sec=0.20)
                        if ok_clk:
                            inspected_count += 1
                            arr_det, _ = self.cap.grab()
                            # 立刻关闭信息框，确保下一张卡（尤其是对方左上角随从）绝对不被信息框挡住！
                            self._dismiss_detail_popup(wl, wt, vw, vh)
                            prefer_ids = self.prefer_deck_ids if side == "me" else None
                            det = self.reader.read_clicked_card_detail(arr_det, prefer_deck_ids=prefer_ids)
                            # 类型一致性护栏：防止误点到弹窗残留把护符认成敌方随从
                            if det and int(det.get("cardId") or 0) > 0:
                                det_type = str(det.get("type") or "")
                                type_ok = (det_type == kind) or (det_type not in ("follower", "amulet"))
                                if type_ok:
                                    cid = int(det["cardId"])
                                    matched_map[si] = {
                                        "kind": kind,
                                        "cx": scx,
                                        "attack": int(det.get("attack") or max(1, int(s.get("attack", 1)))),
                                        "health": int(det.get("health") or max(1, int(s.get("health", 1)))),
                                        "cardId": cid,
                                        "name": det["name"],
                                        "keywords": list(det.get("keywords") or []),
                                        "cannotAttack": bool(det.get("cannotAttack", False)),
                                        "evolved": bool(det.get("evolved", False)),
                                        "superEvolved": bool(det.get("superEvolved", False)),
                                        "evolvedThisTurnUnit": False,
                                        "hasActivatedThisTurn": False,
                                        "bornTurn": int((matched_prev or {}).get("bornTurn") or self.turn_counter),
                                    }
                                    if side == "opponent":
                                        opp_nm = str(det["name"])
                                        if opp_nm and opp_nm not in self.played_by_opponent:
                                            self.played_by_opponent.append(opp_nm)
                                else:
                                    self.inspect_fail_cooldown[cd_key] = now_ts + 8.0
                            else:
                                self.inspect_fail_cooldown[cd_key] = now_ts + 8.0

            # Step 4: 合并回写 + 攻防防误读护栏 + 为短暂漏扫的旧卡保留宽限期（敌方回合不消耗宽限期！）
            new_cache: List[Dict[str, Any]] = []
            for si, s in enumerate(slots):
                kind = s.get("kind", "follower")
                scx = float(s.get("_cx") or 0.0)
                matched_prev = matched_map.get(si)
                if matched_prev is not None:
                    if kind == "follower":
                        ref_atk = matched_prev.get("attack")
                        ref_hp = matched_prev.get("health")
                        s["attack"] = self._sanitize_stat_glitch(
                            int(s.get("attack", -1)), ref_atk, bool(s.get("attackMissing", False))
                        )
                        s["health"] = self._sanitize_stat_glitch(int(s.get("health", 1)), ref_hp, False)
                    s["cardId"] = int(matched_prev.get("cardId") or 0)
                    s["name"] = matched_prev.get("name") or s.get("name")
                    s["evolved"] = bool(matched_prev.get("evolved", False))
                    s["superEvolved"] = bool(matched_prev.get("superEvolved", False))
                    s["evolvedThisTurnUnit"] = bool(matched_prev.get("evolvedThisTurnUnit", False))
                    s["hasActivatedThisTurn"] = bool(matched_prev.get("hasActivatedThisTurn", False))
                    s["cannotAttack"] = bool(matched_prev.get("cannotAttack", False))
                    s["bornTurn"] = int(matched_prev.get("bornTurn") or self.turn_counter)
                    merged_kws = list(s.get("keywords") or [])
                    for kw in (matched_prev.get("keywords") or []):
                        if kw not in merged_kws:
                            merged_kws.append(kw)
                    s["keywords"] = merged_kws
                else:
                    if kind == "follower" and (bool(s.get("attackMissing", False)) or int(s.get("attack", -1)) < 0):
                        s["attack"] = 1
                    s["cardId"] = 0
                    s["bornTurn"] = self.turn_counter

                new_cache.append({
                    "kind": kind,
                    "cx": scx,
                    "attack": int(s.get("attack", 0)),
                    "health": int(s.get("health", 0)),
                    "stack": int(s.get("stack", 0)),
                    "cardId": int(s.get("cardId") or 0),
                    "name": s.get("name"),
                    "keywords": list(s.get("keywords") or []),
                    "cannotAttack": bool(s.get("cannotAttack", False)),
                    "evolved": bool(s.get("evolved", False)),
                    "superEvolved": bool(s.get("superEvolved", False)),
                    "evolvedThisTurnUnit": bool(s.get("evolvedThisTurnUnit", False)),
                    "hasActivatedThisTurn": bool(s.get("hasActivatedThisTurn", False)),
                    "bornTurn": int(s.get("bornTurn") or self.turn_counter),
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

            self.board_cache[side] = new_cache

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
            not self.dry_input
            and self.backend != "gamepad"
            and self.mouse is not None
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
                ok_clk = self.mouse.click_client(wl, wt, float(si["cx"]), float(si["cy"]), post_sec=0.22)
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
                        }
                        if side == "opponent":
                            nm_o = str(edet["name"])
                            if nm_o and nm_o not in self.played_by_opponent:
                                self.played_by_opponent.append(nm_o)
                    else:
                        self.inspect_fail_cooldown[cd_key] = now_ts + 12.0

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
        经实机 1600x900 展开态手牌精确标定（4 张实测 cx=571,739,913,1087 -> step=0.191*vh, center=vw*0.5+0.030*vh）。
        返回展开态下 1..9 张手牌的精确水平中心坐标列表，用于对被邻牌遮挡名字的槽位定点悬停读取左上高清详情框。
        """
        n = max(1, min(9, int(hc)))
        step_map = {1: 0.191, 2: 0.191, 3: 0.191, 4: 0.191, 5: 0.184, 6: 0.165, 7: 0.146, 8: 0.130, 9: 0.118}
        step = step_map.get(n, 0.118) * vh
        center_x = vw * 0.5 + (0.030 if n <= 5 else 0.022) * vh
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

    def _collapse_hand_cursor(self, wl: int, wt: int, vh: float, wait_sec: float = 0.12) -> None:
        if self.mouse is None:
            return
        self.mouse.move_screen(wl + 0.25 * vh, wt + 0.58 * vh, duration=0.06)
        self.hand_currently_expanded = False
        if wait_sec > 0:
            time.sleep(wait_sec)

    def _ensure_hand_expanded(self, wl: int, wt: int, vw: int, vh: int, wait_sec: float = 0.15) -> bool:
        """强制锁态展开手牌：先移动至右下中安全唤醒锚点并等待展开动画稳定，防止移动途中自动放大造成错位。"""
        assert self.mouse is not None
        if self.hand_currently_expanded:
            return True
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
        先将鼠标移至右下中安全唤醒锚点触发「缩小 -> 放大展开」动画，待展开稳定后再仅扫描放大态手牌条。
        """
        assert self.mouse is not None
        self._ensure_game_focus()
        self.hand_currently_expanded = False
        self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.16)
        arr_e, _ = self.cap.grab()
        parsed_e = self._read_expanded_hand_fast(arr_e)
        if parsed_e.get("handLayout") != "expanded" or not (parsed_e.get("me") or {}).get("hand"):
            self.mouse.move_screen(wl + vw * 0.78, wt + vh * 0.935, duration=0.05, straight=True)
            time.sleep(0.16)
            self.hand_currently_expanded = True
            arr_e, _ = self.cap.grab()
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
        """将鼠标沿贴底直线滑到展开态某手牌槽悬停 0.11s，读取左上角 100% 无遮挡高清详情框并返回手牌对象。"""
        assert self.mouse is not None
        if emergency_stop_pressed():
            return None
        self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.15)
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

    def _sync_and_inspect_hand(self, arr: np.ndarray, win: Any, parsed: Dict[str, Any]) -> None:
        """
        手牌全生命周期追踪 + 遮挡/未知槽位精准悬停查详：
        - Layer 1: OCR 完整读满 handCount 且全高置信度 -> 零悬停直接更新账本；
        - Layer 2: 账本张数 == handCount 且全部已知 -> 零悬停直接继承（用 OCR 刷新实时费用），彻底消灭读成 (无) 剩 PP 空过；
        - Layer 3: 新抽牌在最右侧且 OCR 高置信度命中 -> 零悬停右侧追加；
        - Layer 4: 仍有未知/遮挡槽位且我方回合有可用费用 -> 右下展开手牌，仅对缺失/低置信槽位悬停 0.17s 读左上高清详情框补全！
        """
        me_p = parsed.get("me") or {}
        hc = int(me_p.get("handCount") or 0)
        ocr_hand: List[Dict[str, Any]] = list(me_p.get("hand") or [])
        if hc <= 0:
            if len(ocr_hand) == 0:
                self.known_hand.clear()
            return

        active = parsed.get("activePlayer")
        # Layer 1: OCR 满张且全清晰（>=0.74）直接采纳并刷新账本
        if len(ocr_hand) == hc and all(float(c.get("confidence", 0.0)) >= 0.74 for c in ocr_hand):
            self.known_hand = [dict(c, _verified=True) for c in ocr_hand]
            self.hand_needs_full_refresh = False
            return

        # Layer 2: 账本张数与真实 handCount 一致 -> 直接继承已知牌，顺带用 OCR 同步动态费用（零悬停！）
        if len(self.known_hand) == hc and not self.hand_needs_full_refresh and all(c.get("cardId") for c in self.known_hand):
            merged = [dict(c) for c in self.known_hand]
            # 将当前帧 OCR 清晰识别到的费用同步到对应 cardId（兼容魔力增幅/手牌减费）
            used_ocr = set()
            for m in merged:
                for oi, oc in enumerate(ocr_hand):
                    if oi in used_ocr:
                        continue
                    if str(oc.get("cardId")) == str(m.get("cardId")):
                        used_ocr.add(oi)
                        if oc.get("cost") is not None:
                            m["cost"] = int(oc["cost"])
                        if oc.get("_cx") is not None:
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
                # 确保尾部不是重复读到原有最右那张卡（除非是同名牌，需坐标足够靠右）
                combined = [dict(c) for c in self.known_hand] + [dict(c, _verified=True) for c in tail]
                if len(combined) == hc:
                    self.known_hand = combined
                    parsed["me"]["hand"] = combined
                    return

        # 非我方回合或只读模式，不移动鼠标
        if (
            active != "me"
            or self.dry_input
            or self.backend == "gamepad"
            or self.mouse is None
        ):
            if len(self.known_hand) == hc:
                parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        # 无可用费用且已有部分手牌时，不浪费时间展开悬停
        has_pp = int(me_p.get("resource") or 0) > 0 or bool(me_p.get("extraPpAvailable"))
        if not has_pp and len(ocr_hand) > 0:
            if len(self.known_hand) == hc:
                parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            return

        # Layer 4: 右下展开手牌 -> 先用展开 OCR 锚定清晰牌 -> 仅对被遮挡/未知槽位悬停读左上高清详情框！
        vh, vw, _ = arr.shape
        wl, wt = win.client_left, win.client_top
        parsed_exp = self._expand_hand_and_read(wl, wt, vw, vh)
        exp_hand: List[Dict[str, Any]] = list((parsed_exp.get("me") or {}).get("hand") or [])
        if len(exp_hand) == 0 and hc >= 1:
            time.sleep(0.45)
            parsed_exp = self._expand_hand_and_read(wl, wt, vw, vh)
            exp_hand = list((parsed_exp.get("me") or {}).get("hand") or [])

        # 如果展开态横条 OCR 已经满张且全部高置信度，直接收工！
        if len(exp_hand) == hc and all(float(c.get("confidence", 0.0)) >= 0.74 for c in exp_hand):
            self.known_hand = [dict(c, _verified=True) for c in exp_hand]
            self.hand_needs_full_refresh = False
            parsed["me"]["hand"] = [dict(c) for c in self.known_hand]
            self.mouse.move_screen(wl + 0.25 * vh, wt + 0.58 * vh, duration=0.08)
            time.sleep(0.16)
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
                slots[i] = c

        # 2) 用展开态高置信度 OCR 命中去填充对应位置（按最近槽位匹配）
        for oc in exp_hand:
            if float(oc.get("confidence", 0.0)) < 0.78:
                continue
            ocx = float(oc.get("_cx") or 0.0)
            best_i = min(range(hc), key=lambda i: abs(slot_xs[i] - ocx))
            if abs(slot_xs[best_i] - ocx) <= (0.11 * vh):
                if slots[best_i] is None:
                    slots[best_i] = dict(oc, _verified=True)
                elif str(slots[best_i].get("cardId")) == str(oc.get("cardId")):
                    # 顺手同步最新动态费用和真实像素坐标
                    slots[best_i]["cost"] = int(oc.get("cost", slots[best_i].get("cost", 0)))
                    slots[best_i]["_cx"] = oc["_cx"]
                    slots[best_i]["_cy"] = oc["_cy"]

        # 3) 仅对仍为 None 的未知/被遮挡槽位，悬停 0.17s 读取左上角 100% 无遮挡大详情框！
        for i in range(hc):
            if slots[i] is not None:
                continue
            inspected = self._hover_inspect_hand_slot(wl, wt, vw, vh, slot_xs[i])
            if inspected is not None:
                slots[i] = inspected

        # 组装最终结果并移离手牌区收起
        resolved = [c for c in slots if c is not None]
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
        零 OCR 纯像素快速检测：当战斗中且处于对手回合、end_turn 非蓝/黄亮起且画面无全局跳变时跳过全量 OCR。
        """
        if self.last_parsed is None:
            return False
        if self.last_parsed.get("phase") != "battle" or self.last_parsed.get("activePlayer") != "opponent":
            return False
        if (time.time() - self.last_full_ocr_ts) >= 2.8:
            return False
        rois = compute_all_rois(vw, vh)
        btn_crop = crop_roi(arr, rois["end_turn"]).astype(np.float32)
        if btn_crop.size == 0:
            return False
        r, g, b = btn_crop[:, :, 0], btn_crop[:, :, 1], btn_crop[:, :, 2]
        # 我方回合结束按钮亮起（蓝色可行 / 黄色无可行动作）
        blue_ratio = float(np.mean((b > r + 24.0) & (b > 115.0)))
        yellow_ratio = float(np.mean((r > 175.0) & (g > 145.0) & (b < 95.0)))
        if blue_ratio > 0.08 or yellow_ratio > 0.08:
            return False
        # 画面全局亮度突变（结算/转场弹窗）时退回全量 OCR
        luma = float(arr[::8, ::8].mean())
        if self.last_opp_frame_luma is not None and abs(luma - self.last_opp_frame_luma) > 28.0:
            return False
        self.last_opp_frame_luma = luma
        return True

    def read_state(self) -> Dict[str, Any]:
        if not self.dry_input:
            self._ensure_game_focus()

        # 对手回合零 OCR 轻量等待快路径（< 20ms/帧）
        arr_fast, win_fast = self.cap.grab()
        vh_f, vw_f, _ = arr_fast.shape
        if self._is_opponent_turn_fast_pixel(arr_fast, vw_f, vh_f):
            parsed = dict(self.last_parsed)
            win = win_fast
            stable = True
        else:
            # 宽松稳态门控（最多等 0.40s，避免动态棋盘背景拖满超时）
            arr, win, stable = self.cap.grab_stable(
                frames=2,
                interval_sec=0.04,
                diff_thresh=5.5,
                timeout_sec=0.40,
            )
            parsed = self.reader.read_frame(arr, prefer_deck_ids=self.prefer_deck_ids, scan_board=True)
            self.last_full_ocr_ts = time.time()
            if parsed.get("activePlayer") == "opponent":
                self.last_opp_frame_luma = float(arr[::8, ::8].mean())
            else:
                self.last_opp_frame_luma = None

        # 事件驱动落场动态轮询：刚打出随从（如诺茵华薇儿长入场曲+召唤物证）时，
        # 只要我方随从数量尚未达到预期且未超时，每 0.35s 快速重检一次，落地瞬间立刻放行！
        # 普通随从 0.5s 秒过，长动画随从最多自动等 2.8s，绝不抢跑漏进化也不白等！
        if (
            parsed.get("phase") == "battle"
            and parsed.get("activePlayer") == "me"
            and self.expected_my_followers_min > 0
            and time.time() < self.expected_my_followers_deadline
        ):
            while time.time() < self.expected_my_followers_deadline:
                if emergency_stop_pressed():
                    break
                cur_f_cnt = sum(1 for s in ((parsed.get("me") or {}).get("boardSlots") or []) if s.get("kind") == "follower")
                if cur_f_cnt >= self.expected_my_followers_min:
                    break
                time.sleep(0.35)
                arr, win, stable = self.cap.grab_stable(frames=2, interval_sec=0.06, timeout_sec=1.2)
                parsed = self.reader.read_frame(arr, prefer_deck_ids=self.prefer_deck_ids, scan_board=True)
            self.expected_my_followers_min = 0
            self.expected_my_followers_deadline = 0.0

        phase_now = parsed.get("phase", "battle")
        if phase_now != "battle":
            # 换牌阶段保留已记下的手牌留存信息；结算/大厅彻底重置整局记忆
            self._reset_match_memory(keep_hand=(phase_now == "mulligan"))
        else:
            active = parsed["activePlayer"]
            if active == "me" and self.last_active == "opponent":
                self.turn_counter += 1
                self.evolved_this_turn = False
                self.attacked_sigs_this_turn.clear()
                self.activated_amulets_this_turn.clear()
                self.activated_amulet_ids_this_turn.clear()
                self.activated_tribes_this_turn.clear()
                self.recent_played_cards.clear()
                for c in self.board_cache.get("me", []):
                    c["hasActivatedThisTurn"] = False
                    c["evolvedThisTurnUnit"] = False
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
                    c["evolvedThisTurnUnit"] = False
            self.last_active = active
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
                    scx_v = float(s.get("_cx") or 0.0)
                    born_turn = int(s.get("bornTurn") or self.turn_counter)
                    cannot_atk = bool(s.get("cannotAttack", False))
                    # 跨回合存活保底：上回合已站场的我方随从，进入新回合且未被标为不能攻击时，必然可攻击主战者与随从
                    if side_tag == "me" and active == "me" and not cannot_atk and born_turn < self.turn_counter:
                        can_atk = True
                        can_atk_leader = True
                    # 召唤失调硬规则守卫：本回合刚下场 (born_turn == turn_counter) 的我方随从，
                    # 绝不允许立绘/特效假绿光误报成“不用进化就能直接打脸”（根治戏法女巫等不进化、溢出 EP！）
                    if side_tag == "me" and active == "me" and born_turn >= self.turn_counter:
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
                    # 若该己方随从本回合已攻击过（如超进化随从常驻紫金框触发假黄光），强制关闭 canAttack
                    has_attacked = False
                    if side_tag == "me":
                        tol_x = 0.085 * vh_now
                        if any(abs(scx_v - acx) < tol_x and atk_v == aatk for acx, aatk in self.attacked_sigs_this_turn):
                            can_atk = False
                            can_atk_leader = False
                            has_attacked = True
                    if cannot_atk:
                        can_atk = False
                        can_atk_leader = False
                    grants: List[str] = []
                    if "守护" in kws:
                        grants.append("guard")
                    if "疾驰" in kws:
                        grants.append("storm")
                    if "潜行" in kws or "潜伏" in kws:
                        grants.append("stealth")
                    if "屏障" in kws:
                        grants.append("barrier")
                    if "必杀" in kws:
                        grants.append("bane")
                    if "吸血" in kws:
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
                        "name": str(s.get("name") or f"随从#{idx}"),
                        "attack": atk_v,
                        "health": int(s.get("health", 1)),
                        "maxHealth": int(s.get("health", 1)),
                        "canAttack": can_atk,
                        "canAttackLeader": can_atk_leader,
                        "hasAttackedThisTurn": has_attacked,
                        "evolved": bool(s.get("evolved", False)),
                        "superEvolved": bool(s.get("superEvolved", False)),
                        "keywords": kws,
                        "grants": grants,
                        "tempGrants": [],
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
                        "name": str(s.get("name") or f"护符#{idx}"),
                        "stack": int(s.get("stack", 1)),
                        "canActivate": bool(s.get("canActivate", False)) and not has_act,
                        "hasActivatedThisTurn": has_act,
                        "keywords": list(s.get("keywords") or []),
                        "grants": [],
                        "tempGrants": [],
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

    def _focus_hand_card(self, hand_index: int, expected_card_id: Optional[str] = None) -> Tuple[bool, str]:
        """
        100% 纯虚拟手柄选牌闭环（零物理鼠标键盘占用）：
        1. 稳定前置游戏窗口（确保游戏接收 XInput）；
        2. 最多两轮定位（处理手牌从收起态自动弹成展开态引起的坐标跃迁）：
           - 读手牌精确坐标 (_cx, _cy)
           - 用左摇杆伺服将游戏内蓝宝石光标移动至该卡牌中心 (_cx, _cy + 0.055*H)
        3. 用左上角弹出的详情浮窗 focusedCard 闭环核验 cardId，若失败输出精确子原因并保存现场图！
        """
        assert self.gp is not None and self.servo is not None
        focused_win = self._ensure_game_focus()
        last_reason = "unknown"

        for attempt in range(2):
            arr0 = self._grab_rgb()
            cur0 = self.reader.read_frame(arr0, prefer_deck_ids=self.prefer_deck_ids)
            vh, vw, _ = arr0.shape
            hand = cur0.get("me", {}).get("hand", [])

            target_card = None
            if 0 <= hand_index < len(hand):
                c_at = hand[hand_index]
                if not expected_card_id or str(c_at.get("cardId")) == str(expected_card_id):
                    target_card = c_at
            if target_card is None and expected_card_id:
                for c in hand:
                    if str(c.get("cardId")) == str(expected_card_id):
                        target_card = c
                        break
            if target_card is None:
                last_reason = f"card_not_in_hand(attempt={attempt},layout={cur0.get('handLayout')},hand_n={len(hand)},want={expected_card_id})"
                # 若尚未展开，按一次 LB 展开后再试
                if attempt == 0 and cur0.get("handLayout") != "expanded":
                    self.gp.tap("LB", hold_sec=0.07, post_sec=0.30)
                    continue
                break

            tx = float(target_card.get("_cx", vw * 0.5))
            ty = float(target_card.get("_cy", vh * 0.84)) + 0.055 * vh
            ok_move, cur_pos = self.servo.move_to(
                self._grab_rgb, tx, ty, tol_px=28.0, max_steps=6, stop_check=emergency_stop_pressed
            )
            if not ok_move:
                last_reason = f"servo_miss(win_fg={focused_win},cur={cur_pos},dst=({int(tx)},{int(ty)}))"
                # 若光标从未出现，按一次 LB 唤出再试
                if cur_pos is None and attempt == 0:
                    self.gp.tap("LB", hold_sec=0.07, post_sec=0.28)
                    continue
                break

            time.sleep(0.18)
            arr_chk = self._grab_rgb()
            chk = self.reader.read_frame(arr_chk, prefer_deck_ids=self.prefer_deck_ids)
            fc = chk.get("focusedCard")
            if fc:
                if not expected_card_id or str(fc.get("cardId")) == str(expected_card_id):
                    return True, f"focused_ok({fc.get('name')})"
                last_reason = f"detail_mismatch(got={fc.get('cardId')}:{fc.get('name')},want={expected_card_id})"
            else:
                # 可能刚把光标悬停到收起态手牌后，手牌刚好自动弹开变成了展开态 -> 进入第 2 轮用新坐标落位！
                last_reason = f"no_detail_popup(attempt={attempt},layout_before={cur0.get('handLayout')},layout_after={chk.get('handLayout')},pos={cur_pos})"
                if attempt == 0:
                    continue

        try:
            AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
            Image.fromarray(self._grab_rgb()).save(AUTO_PLAY_LOGS / "live_last_focus_fail.png")
        except Exception:
            pass
        return False, last_reason

    def _roi_center(self, roi_box: Tuple[int, int, int, int]) -> Tuple[float, float]:
        return ((roi_box[0] + roi_box[2]) * 0.5, (roi_box[1] + roi_box[3]) * 0.5)

    def _do_action_mouse(self, action: Dict[str, Any]) -> Dict[str, Any]:
        """标准 Win32 SendInput 拟人鼠标后端：全覆盖出牌/模式/指向/攻击/进化/超进化/启动/额外PP/结束回合/换牌。"""
        assert self.mouse is not None
        self._ensure_game_focus()
        arr_now, win = self.cap.grab()
        wl, wt = win.client_left, win.client_top
        vh, vw, _ = arr_now.shape
        rois = compute_all_rois(vw, vh)

        # 若距上次 read_state 不超过 2.5s，直接复用最新解析坐标，省去动作前冗余整帧 OCR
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
            ok = self.mouse.click_client(wl, wt, cx, cy, post_sec=0.45)
            return {"ok": ok, "note": f"mouse_click_point({int(cx)},{int(cy)}):{action.get('label', '')}"}

        if atype == "DISMISS_UI":
            # 点左侧纯背景安全区复位任何异常弹窗或残留选中态（避开对战记录按钮）
            ok = self.mouse.click_client(wl, wt, 0.25 * vh, 0.58 * vh, post_sec=0.25)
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
            ex, ey = self._roi_center(rois["end_turn"])
            ok = self.mouse.click_client(wl, wt, ex, ey, post_sec=0.22)
            self.hand_currently_expanded = False
            self.last_parsed = None
            return {"ok": ok, "note": "mouse_end_turn"}

        if atype == "USE_EXTRA_PP":
            # SVWB 键盘快捷键 F 直接使用额外能量点（避免单点按钮仅触发 +1 预览），跳过无意义重展开手牌
            ok = self.mouse.tap_key(ord("F"), hold_sec=0.05, post_sec=0.18)
            if ok and self.last_parsed is not None and isinstance(self.last_parsed.get("me"), dict):
                self.last_parsed["me"]["resource"] = int(self.last_parsed["me"].get("resource") or 0) + 1
                self.last_parsed["me"]["extraPpUsedThisTurn"] = True
            return {"ok": ok, "note": "mouse_extra_pp_key_f"}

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

            # 第一段（锁态）：无论之前是否展开，先移动到右下中安全唤醒锚点并等动画完全稳定，杜绝移动途中放大错位！
            self._ensure_hand_expanded(wl, wt, vw, vh, wait_sec=0.15)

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
                            break

            if target_card is None or hx is None:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.10)
                return {"ok": False, "note": f"mouse_hand_not_found_expanded(hi={hi},cid={cid},hc={hc_est})"}

            # 第二段（展开态直线落位）：沿手牌触发带贴底直线移至展开槽中心（straight=True 绝不拱出热区缩回）
            if not self.mouse.move_screen(wl + hx, wt + hy, duration=0.055, straight=True):
                return {"ok": False, "note": "mouse_move_to_expanded_card_aborted"}
            need_recheck = bool(cid) and not target_card.get("_verified") and float(target_card.get("confidence", 0.0)) < 0.78
            time.sleep(0.09 if need_recheck else 0.035)
            if need_recheck:
                arr_chk, _ = self.cap.grab()
                det_chk = self.reader.read_clicked_card_detail(arr_chk, prefer_deck_ids=self.prefer_deck_ids, read_body=False)
                if det_chk and str(det_chk.get("cardId")) != str(cid):
                    cur_i = min(range(len(slot_xs)), key=lambda i: abs(slot_xs[i] - hx))
                    for off in (-1, 1, -2, 2):
                        ni = cur_i + off
                        if 0 <= ni < len(slot_xs):
                            dc2 = self._hover_inspect_hand_slot(wl, wt, vw, vh, slot_xs[ni])
                            if dc2 and str(dc2.get("cardId")) == str(cid):
                                target_card = dc2
                                hx = slot_xs[ni]
                                break

            ok_play = self.mouse.right_click_client(wl, wt, hx, hy, post_sec=0.22, straight=True)
            if not ok_play:
                return {"ok": False, "note": "mouse_right_click_aborted"}

            # 模式选择 (modeIndex)：实机确认 SVWB 模式条位于屏幕中右区域「垂直纵排」
            if action.get("modeIndex") is not None:
                time.sleep(0.45)
                arr_mode, _ = self.cap.grab()
                try:
                    AUTO_PLAY_LOGS.mkdir(parents=True, exist_ok=True)
                    Image.fromarray(arr_mode).save(AUTO_PLAY_LOGS / "mode_popup.png")
                except Exception:
                    pass
                mi = int(action["modeIndex"])
                mode_cnt = int(action.get("modeCount", 3))
                # 先用 OCR 在右侧模式列表框按 y 坐标聚类纵排选项，失败则按实测精确纵排公式点击
                mode_box = (int(vw * 0.40), int(vh * 0.24), int(vw * 0.79), int(vh * 0.78))
                m_hits = self.reader._ocr_roi(arr_mode, mode_box, scale=0.85, pad=6)
                clusters: List[List[Dict[str, Any]]] = []
                for h in sorted(m_hits, key=lambda z: z["cy"]):
                    if not clusters or (h["cy"] - clusters[-1][-1]["cy"]) > (0.075 * vh):
                        clusters.append([h])
                    else:
                        clusters[-1].append(h)
                if 0 <= mi < len(clusters):
                    mx = vw * 0.59
                    my = sum(item["cy"] for item in clusters[mi]) / len(clusters[mi])
                else:
                    mx = vw * 0.59
                    if mode_cnt == 2:
                        my = vh * (0.425 if mi == 0 else 0.575)
                    else:
                        my = vh * (0.35 + mi * 0.15)
                self.mouse.click_client(wl, wt, mx, my, post_sec=0.35)

            # 指向目标 (targetIndex / targetZone)：左键单击敌方/己方随从或主战者
            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                time.sleep(0.25)
                zone = str(action.get("targetZone") or "foe")
                if zone == "foeLeader":
                    tx, ty = vw * 0.5, vh * 0.105
                elif zone == "ally":
                    tx, ty = self._slot_center("me", int(action.get("targetIndex", 0)), my_board_n, vw, vh)
                else:
                    tx, ty = self._slot_center("op", int(action.get("targetIndex", 0)), op_board_n, vw, vh)
                self.mouse.click_client(wl, wt, tx, ty, post_sec=0.35)

            # 登记刚打出的我方随从/护符供下一帧零点击直接认领真实 cardId 与落场动画守护
            played_type = str(target_card.get("type") or "")
            played_cost = int(target_card.get("cost") or 0)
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

            # 从我方手牌账本移除刚打出的卡牌，保持下一帧账本与真实手牌严丝合缝
            if self.known_hand:
                if 0 <= hi < len(self.known_hand) and (not cid or str(self.known_hand[hi].get("cardId")) == str(cid)):
                    self.known_hand.pop(hi)
                elif cid:
                    for ki, kc in enumerate(self.known_hand):
                        if str(kc.get("cardId")) == str(cid):
                            self.known_hand.pop(ki)
                            break

            # 出牌后按需收起手牌（BATCH 连打时保持展开态，零重复展开开销），并用事件驱动轮询替代死等
            if keep_expanded:
                time.sleep(0.08)
            else:
                self._collapse_hand_cursor(wl, wt, vh, wait_sec=0.08)
            if played_type == "follower":
                cur_my_f = sum(1 for s in ((cur_parsed.get("me") or {}).get("boardSlots") or []) if s.get("kind") == "follower")
                self.expected_my_followers_min = cur_my_f + 1
                self.expected_my_followers_deadline = time.time() + (3.0 if played_cost >= 4 else 2.0)
                if not keep_expanded:
                    time.sleep(0.32)
            elif played_type == "amulet":
                if not keep_expanded:
                    time.sleep(0.26)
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

            # 攻击前抓局部小框用于攻击生效闭环校验（防潜行/不可指定目标白白浪费我方随从攻击权）
            arr_before, _ = self.cap.grab()
            patch_r = max(36, int(0.085 * vh))
            def _crop_center(img_a: np.ndarray, cx_p: float, cy_p: float) -> np.ndarray:
                x0 = max(0, int(cx_p - patch_r))
                x1 = min(vw, int(cx_p + patch_r))
                y0 = max(0, int(cy_p - patch_r))
                y1 = min(vh, int(cy_p + patch_r))
                return img_a[y0:y1, x0:x1].astype(np.float32)

            src_before = _crop_center(arr_before, sx, sy)
            tgt_before = _crop_center(arr_before, tx, ty)

            ok = self.mouse.drag_client(
                wl, wt, sx, sy, tx, ty,
                move_dur=0.14, drag_dur=0.26, pre_drag_hold=0.08, post_sec=0.60,
            )
            if ok:
                arr_after, _ = self.cap.grab()
                src_after = _crop_center(arr_after, sx, sy)
                tgt_after = _crop_center(arr_after, tx, ty)
                mad_src = float(np.abs(src_after - src_before).mean()) if src_before.shape == src_after.shape and src_before.size > 0 else 99.0
                mad_tgt = float(np.abs(tgt_after - tgt_before).mean()) if tgt_before.shape == tgt_after.shape and tgt_before.size > 0 else 99.0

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
                Image.fromarray(arr_evo).save(AUTO_PLAY_LOGS / "evolve_popup.png")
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

            if btn is None:
                seen = [f"{h.get('text')}@({int(h.get('cx', 0))},{int(h.get('cy', 0))})" for h in all_hits[:12]]
                return {
                    "ok": False,
                    "note": f"evolve_btn_not_found(mode={mode},slot={idx},seen={seen})",
                }

            # 点击进化/超进化按钮后等待演出动画结束（普通进化 ~2.1s，超进化 ~3.0s），避免吞掉后续攻击
            evo_wait = 3.0 if mode == "super" else 2.1
            ok_btn = self.mouse.click_client(wl, wt, float(btn["cx"]), float(btn["cy"]), post_sec=evo_wait)
            if not ok_btn:
                return {"ok": False, "note": f"mouse_click_evolve_btn_aborted(mode={mode},slot={idx})"}

            # 兼容进化时带指向目标（例如进化打伤敌方随从）
            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                time.sleep(0.45)
                zone = str(action.get("targetZone") or "foe")
                if zone == "foeLeader":
                    ttx, tty = vw * 0.5, vh * 0.105
                elif zone == "ally":
                    ttx, tty = self._slot_center("me", int(action.get("targetIndex", 0)), my_board_n, vw, vh)
                else:
                    ttx, tty = self._slot_center("op", int(action.get("targetIndex", 0)), op_board_n, vw, vh)
                self.mouse.click_client(wl, wt, ttx, tty, post_sec=0.35)

            self.evolved_this_turn = True
            # 同步标记该槽位缓存为已进化/已超进化（消除超进化打脸 1 伤 Shadow Diff + 保底进化突进可攻）
            me_f_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "follower" and int(c.get("missedFrames") or 0) == 0]
            if 0 <= idx < len(me_f_cache):
                me_f_cache[idx]["evolved"] = True
                me_f_cache[idx]["evolvedThisTurnUnit"] = True
                if mode == "super":
                    me_f_cache[idx]["superEvolved"] = True
            return {
                "ok": True,
                "note": f"mouse_click_{mode}_evolve_slot_{idx}_btn_{btn.get('text')}@({int(btn['cx'])},{int(btn['cy'])})",
            }

        if atype == "ACTIVATE":
            # 与进化一致：优先左键单击护符打开左侧详情栏找「启动」按钮点击；若未弹出单独按钮则自动兜底右键单击护符启动！
            idx = int(action.get("amuletIndex", 0))
            ax, ay = self._slot_center("me", idx, my_board_n, vw, vh, kind_filter="amulet")
            ok_sel = self.mouse.click_client(wl, wt, ax, ay, post_sec=0.38)
            if not ok_sel:
                return {"ok": False, "note": f"mouse_click_activate_amulet_aborted_{idx}"}

            arr_act, _ = self.cap.grab()
            hits_act: List[Dict[str, Any]] = []
            cached_act = self.evo_btn_ratio_cache.get("activate")
            act_boxes: List[Tuple[int, int, int, int]] = []
            if cached_act is not None:
                acx, acy = cached_act[0] * vw, cached_act[1] * vh
                act_boxes.append((
                    max(0, int(acx - 0.11 * vw)),
                    max(0, int(acy - 0.09 * vh)),
                    min(vw, int(acx + 0.11 * vw)),
                    min(vh, int(acy + 0.09 * vh)),
                ))
            act_boxes.append((int(vw * 0.02), int(vh * 0.24), int(vw * 0.30), int(vh * 0.82)))
            act_btn = None
            for abox in act_boxes:
                hits = self.reader._ocr_roi(arr_act, abox, scale=1.0, pad=8)
                hits_act.extend(hits)
                btn_cands = [
                    h for h in hits
                    if str(h.get("text") or "").replace(" ", "") in ("启动", "啟動", "能力启动", "发动")
                ]
                if btn_cands:
                    btn_cands.sort(key=lambda z: float(z.get("cy", 0.0)), reverse=True)
                    act_btn = btn_cands[0]
                    self.evo_btn_ratio_cache["activate"] = (float(act_btn["cx"]) / vw, float(act_btn["cy"]) / vh)
                    break

            note_act = ""
            if act_btn is not None:
                ok_act = self.mouse.click_client(wl, wt, float(act_btn["cx"]), float(act_btn["cy"]), post_sec=0.55)
                note_act = f"mouse_click_activate_amulet_{idx}_btn_{act_btn.get('text')}@({int(act_btn['cx'])},{int(act_btn['cy'])})"
            else:
                self._dismiss_detail_popup(wl, wt, vw, vh)
                ok_act = self.mouse.right_click_client(wl, wt, ax, ay, post_sec=0.45)
                note_act = f"mouse_rclick_activate_amulet_{idx}"

            if ok_act:
                # 若启动带指向目标（例如启动对对手 1 个随从造成伤害），补点目标
                if action.get("targetIndex") is not None:
                    time.sleep(0.30)
                    zone = str(action.get("targetZone") or "foe")
                    if zone == "own" or zone == "ally":
                        ttx, tty = self._slot_center("me", int(action.get("targetIndex", 0)), my_board_n, vw, vh, kind_filter="follower")
                    else:
                        ttx, tty = self._slot_center("op", int(action.get("targetIndex", 0)), op_board_n, vw, vh, kind_filter="follower")
                    self.mouse.click_client(wl, wt, ttx, tty, post_sec=0.35)
                me_amulets = [s for s in (cur_parsed.get("me", {}).get("boardSlots") or []) if s.get("kind") == "amulet"]
                acid = int(me_amulets[idx].get("cardId") or 0) if 0 <= idx < len(me_amulets) else int(action.get("cardId") or 0)
                self.activated_amulets_this_turn.append((float(ax), acid))
                # 记录本回合已启动的护符类型/种族，供 core/dynamic.js activatedTribe 门控（如解谜旋律触发打3）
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
                # 同步标记缓存槽本回合已启动（即使出随从导致护符平移也绝不重按！）
                me_a_cache = [c for c in self.board_cache.get("me", []) if c.get("kind") == "amulet" and int(c.get("missedFrames") or 0) == 0]
                if 0 <= idx < len(me_a_cache):
                    me_a_cache[idx]["hasActivatedThisTurn"] = True
                    # 土之印叠层合体护符场上唯一，按 cardId 全局记已启动
                    if acid > 0 and ("土之印" in (me_a_cache[idx].get("keywords") or []) or acid == 10031210):
                        self.activated_amulet_ids_this_turn.add(acid)
                elif acid == 10031210:
                    self.activated_amulet_ids_this_turn.add(acid)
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

        self._ensure_game_focus()
        atype = str(action.get("type") or "")
        if atype == "CLICK_POINT":
            arr_cp = self._grab_rgb()
            vh_c, vw_c, _ = arr_cp.shape
            cx = float(action.get("x", vw_c * 0.5))
            cy = float(action.get("y", vh_c * 0.5))
            ok = self.servo.move_to(self._grab_rgb, cx, cy, tol_px=28.0, stop_check=emergency_stop_pressed)[0]
            if ok:
                self.gp.tap("A", hold_sec=0.07, post_sec=0.35)
            return {"ok": ok, "note": f"gamepad_click_point({int(cx)},{int(cy)}):{action.get('label', '')}"}

        if atype == "DISMISS_UI":
            self.gp.tap("B", hold_sec=0.07, post_sec=0.25)
            return {"ok": True, "note": "gamepad_dismiss_ui"}

        if atype == "END_TURN":
            # 官方设置实锤：结束回合 = RT
            self.gp.tap("B", post_sec=0.06)
            self.gp.trigger("RT", value=255, hold_sec=0.09, post_sec=0.25)
            return {"ok": True, "note": "gamepad_end_turn_rt"}

        if atype == "MULLIGAN":
            # 起手换牌：按 replaceIndices 移动蓝宝石光标到对应手牌按 A 标为交换，最后 RT 确认
            replace_indices = [int(i) for i in (action.get("replaceIndices") or [])]
            arr_m = self._grab_rgb()
            vh_m, vw_m, _ = arr_m.shape
            parsed_m = self.reader.read_frame(arr_m, prefer_deck_ids=self.prefer_deck_ids)
            mcards = parsed_m.get("mulliganCards") or []
            for ri in replace_indices:
                if 0 <= ri < len(mcards) and mcards[ri].get("_cx") is not None:
                    tx = float(mcards[ri]["_cx"])
                    ty = float(mcards[ri]["_cy"]) - 0.04 * vh_m
                else:
                    # 4 张起手牌水平对称兜底坐标
                    tx = vw_m * 0.5 + (ri - 1.5) * 0.255 * vh_m
                    ty = vh_m * 0.52
                self.servo.move_to(self._grab_rgb, tx, ty, tol_px=28.0, stop_check=emergency_stop_pressed)
                self.gp.tap("A", hold_sec=0.07, post_sec=0.22)
            self.gp.trigger("RT", value=255, hold_sec=0.09, post_sec=0.35)
            return {"ok": True, "note": f"gamepad_mulligan_replace_{replace_indices}_rt"}

        if atype == "MULLIGAN_CONFIRM":
            # 实机实锤：换牌确认 = RT
            self.gp.trigger("RT", value=255, hold_sec=0.09, post_sec=0.30)
            return {"ok": True, "note": "gamepad_mulligan_confirm_rt"}

        if atype == "USE_EXTRA_PP":
            # 官方设置实锤：额外能量点 = Y
            self.gp.tap("B", post_sec=0.06)
            self.gp.tap("Y", hold_sec=0.07, post_sec=0.25)
            return {"ok": True, "note": "gamepad_extra_pp_y"}

        arr_now = self._grab_rgb()
        vh, vw, _ = arr_now.shape
        my_board_n = max(1, len((self.last_parsed or {}).get("me", {}).get("boardSlots", [])))
        op_board_n = max(1, len((self.last_parsed or {}).get("opponent", {}).get("boardSlots", [])))

        if atype == "PLAY_CARD":
            hi = int(action.get("handIndex", 0))
            cid = action.get("cardId")
            ok_focus, focus_note = self._focus_hand_card(hi, expected_card_id=str(cid) if cid else None)
            if not ok_focus:
                return {"ok": False, "note": f"focus_failed_hand_{hi}:{focus_note}"}
            # 官方设置实锤：使用卡牌/进化/启动 = X
            self.gp.tap("X", hold_sec=0.07, post_sec=0.26)
            # 若有模式选择 (modeIndex)：移动光标到对应模式选项并 A 单击确认
            if action.get("modeIndex") is not None:
                time.sleep(0.28)
                mi = int(action["modeIndex"])
                mx = vw * 0.5
                my = vh * (0.41 + mi * 0.14)
                self.servo.move_to(self._grab_rgb, mx, my, tol_px=28.0, stop_check=emergency_stop_pressed)
                self.gp.tap("A", hold_sec=0.07, post_sec=0.25)
            # 若有指定目标 (targetIndex / targetZone)：左摇杆移动光标到目标并 A 单击确认
            if action.get("targetIndex") is not None or action.get("targetZone") == "foeLeader":
                time.sleep(0.22)
                zone = str(action.get("targetZone") or "foe")
                if zone == "foeLeader":
                    tx, ty = vw * 0.5, vh * 0.105
                elif zone == "ally":
                    tx, ty = self._slot_center("me", int(action.get("targetIndex", 0)), my_board_n, vw, vh)
                else:
                    tx, ty = self._slot_center("op", int(action.get("targetIndex", 0)), op_board_n, vw, vh)
                self.servo.move_to(self._grab_rgb, tx, ty, tol_px=28.0, stop_check=emergency_stop_pressed)
                self.gp.tap("A", hold_sec=0.07, post_sec=0.28)
            return {"ok": True, "note": f"gamepad_play_hand_{hi}_x"}

        if atype in ("ATTACK", "EVOLVE", "ACTIVATE"):
            # 若手牌处于展开态，先按 LB 收起手牌露出完整己方战场
            if self.last_parsed and self.last_parsed.get("handLayout") == "expanded":
                self.gp.tap("LB", hold_sec=0.07, post_sec=0.22)
            idx = int(action.get("attackerIndex", action.get("amuletIndex", 0)))
            sx, sy = self._slot_center("me", idx, my_board_n, vw, vh)
            ok_mv, _ = self.servo.move_to(self._grab_rgb, sx, sy, tol_px=28.0, stop_check=emergency_stop_pressed)
            if not ok_mv:
                return {"ok": False, "note": f"cursor_move_failed_{atype.lower()}"}
            if atype in ("EVOLVE", "ACTIVATE"):
                # 官方设置实锤：使用卡牌/进化/启动 = X
                self.gp.tap("X", hold_sec=0.07, post_sec=0.35)
            elif atype == "ATTACK":
                # 官方设置实锤：选择 = 拖动・单击 -> 两次 A 单击即可完成攻击！
                self.gp.tap("A", hold_sec=0.07, post_sec=0.18)
                if action.get("targetKind") == "LEADER":
                    tx, ty = vw * 0.5, vh * 0.105
                else:
                    tx, ty = self._slot_center("op", int(action.get("targetIndex", 0)), op_board_n, vw, vh)
                self.servo.move_to(self._grab_rgb, tx, ty, tol_px=28.0, stop_check=emergency_stop_pressed)
                self.gp.tap("A", hold_sec=0.07, post_sec=0.30)
            return {"ok": True, "note": f"gamepad_{atype.lower()}_servo"}

        return {"ok": False, "note": f"unsupported_action_{atype}"}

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
                resp = {"type": "error", "ok": False, "note": str(exc)}
            sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
            sys.stdout.flush()
    finally:
        host.close()


if __name__ == "__main__":
    main()
