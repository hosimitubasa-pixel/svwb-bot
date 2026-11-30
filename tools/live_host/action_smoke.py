# -*- coding: utf-8 -*-
r"""
SVWB 全操作逐项实机验收工具（100% 纯 ViGEmBus 虚拟手柄，不占用物理鼠标键盘）。

用于单人练习/AI 对战中逐条跑通并验证全部 8 类原子操作：
  1. focus      : 移动虚拟光标至指定手牌并核验左上详情框
  2. play       : 打出无目标卡牌（自动核验 X 是否直接消耗 PP，必要时测 A->X 并报告）
  3. play-target: 打出指向目标卡牌（敌方随从 / 敌方主战者 / 己方随从）
  4. play-mode  : 打出模式选择卡牌（如传承的意志）
  5. attack     : 己方随从单击选中 -> 攻击敌方随从或敌方主战者
  6. evolve     : 己方随从普通进化 / 超进化
  7. activate   : 启动己方护符（如土之印 / 大游戏世界）
  8. extra-pp   : 按 Y 使用后手额外能量点
  9. end-turn   : 按 RT 结束回合
 10. mulligan   : 起手换牌选择 + RT 确认

示例：
  E:\dswork\cardbot\.tools\python\python.exe tools\live_host\action_smoke.py --step play --hand 3
  E:\dswork\cardbot\.tools\python\python.exe tools\live_host\action_smoke.py --step end-turn
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import time

from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))

from live_bridge import LiveBridgeHost  # noqa: E402

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass


def main() -> None:
    ap = argparse.ArgumentParser(description="SVWB 全动作逐项实机验收 CLI")
    ap.add_argument(
        "--step",
        required=True,
        choices=["state", "focus", "play", "play-target", "play-mode", "attack", "evolve", "activate", "extra-pp", "end-turn", "mulligan"],
    )
    ap.add_argument("--hand", type=int, default=0, help="手牌下标 (0-based)")
    ap.add_argument("--slot", type=int, default=0, help="己方随从/护符下标 (0-based)")
    ap.add_argument("--zone", type=str, default="foe", choices=["foe", "foeLeader", "ally"])
    ap.add_argument("--target-slot", type=int, default=0, help="目标随从下标 (0-based)")
    ap.add_argument("--target-kind", type=str, default="LEADER", choices=["LEADER", "FOLLOWER"])
    ap.add_argument("--mode", type=int, default=0, help="模式选择下标 (0-based)")
    ap.add_argument("--evo-mode", type=str, default="normal", choices=["normal", "super"])
    ap.add_argument("--replace", type=str, default="", help="换牌下标列表，如 0,2")
    ap.add_argument("--backend", type=str, default="mouse", choices=["mouse", "gamepad"], help="输入后端（默认 mouse 拟人鼠标）")
    ap.add_argument("--title", type=str, default=None)
    args = ap.parse_args()

    host = LiveBridgeHost(title_keyword=args.title, dry_input=(args.step == "state"), backend=args.backend)
    logs_dir = ROOT / "logs" / "auto_play"
    logs_dir.mkdir(parents=True, exist_ok=True)
    try:
        host._ensure_game_focus()
        before_arr = host._grab_rgb()
        Image.fromarray(before_arr).save(logs_dir / "action_before.png")
        st_before = host.read_state()
        print("[BEFORE]", json.dumps({
            "phase": st_before.get("phase"),
            "active": st_before.get("activePlayer"),
            "mePP": f"{st_before['me']['resource']}/{st_before['me']['maxResource']}",
            "meHP": st_before["me"]["health"],
            "opHP": st_before["opponent"]["health"],
            "hand": [(i, c.get("cost"), c.get("name"), c.get("cardId")) for i, c in enumerate(st_before["me"]["hand"])],
            "meBoard": st_before["me"]["board"],
            "meAmulets": st_before["me"]["amulets"],
            "opBoard": st_before["opponent"]["board"],
        }, ensure_ascii=False))

        if args.step == "state":
            return

        if args.step == "focus":
            hand = st_before["me"]["hand"]
            cid = str(hand[args.hand]["cardId"]) if 0 <= args.hand < len(hand) else None
            ok, note = host._focus_hand_card(args.hand, expected_card_id=cid)
            res = {"ok": ok, "note": note}
        elif args.step == "play":
            hand = st_before["me"]["hand"]
            cid = str(hand[args.hand]["cardId"]) if 0 <= args.hand < len(hand) else None
            res = host.do_action({"type": "PLAY_CARD", "handIndex": args.hand, "cardId": cid})
            if args.backend == "gamepad" and host.gp is not None:
                time.sleep(0.55)
                st_mid = host.read_state()
                if (
                    res.get("ok")
                    and st_mid["me"]["resource"] == st_before["me"]["resource"]
                    and st_mid["me"]["handCount"] == st_before["me"]["handCount"]
                ):
                    print("[PROBE] 单按 X 未消耗 PP，自动测试 A(单击选中) -> X(使用)...")
                    host.gp.tap("A", hold_sec=0.07, post_sec=0.22)
                    host.gp.tap("X", hold_sec=0.07, post_sec=0.35)
                    res["note"] = f"{res.get('note')}+fallback_a_then_x"
        elif args.step == "play-target":
            hand = st_before["me"]["hand"]
            cid = str(hand[args.hand]["cardId"]) if 0 <= args.hand < len(hand) else None
            res = host.do_action({
                "type": "PLAY_CARD",
                "handIndex": args.hand,
                "cardId": cid,
                "targetZone": args.zone,
                "targetIndex": args.target_slot if args.zone != "foeLeader" else None,
            })
        elif args.step == "play-mode":
            hand = st_before["me"]["hand"]
            cid = str(hand[args.hand]["cardId"]) if 0 <= args.hand < len(hand) else None
            res = host.do_action({"type": "PLAY_CARD", "handIndex": args.hand, "cardId": cid, "modeIndex": args.mode})
        elif args.step == "attack":
            res = host.do_action({
                "type": "ATTACK",
                "attackerIndex": args.slot,
                "targetKind": args.target_kind,
                "targetIndex": args.target_slot if args.target_kind == "FOLLOWER" else None,
            })
        elif args.step == "evolve":
            res = host.do_action({"type": "EVOLVE", "attackerIndex": args.slot, "mode": args.evo_mode})
        elif args.step == "activate":
            res = host.do_action({"type": "ACTIVATE", "amuletIndex": args.slot})
        elif args.step == "extra-pp":
            res = host.do_action({"type": "USE_EXTRA_PP"})
        elif args.step == "end-turn":
            res = host.do_action({"type": "END_TURN"})
        elif args.step == "mulligan":
            rep = [int(x) for x in args.replace.split(",") if x.strip() != ""]
            res = host.do_action({"type": "MULLIGAN", "replaceIndices": rep})
        else:
            res = {"ok": False, "note": "unknown_step"}

        time.sleep(0.55)
        after_arr = host._grab_rgb()
        Image.fromarray(after_arr).save(logs_dir / "action_after.png")
        st_after = host.read_state()
        print("[ACTION_RESULT]", json.dumps(res, ensure_ascii=False))
        print("[AFTER]", json.dumps({
            "phase": st_after.get("phase"),
            "active": st_after.get("activePlayer"),
            "mePP": f"{st_after['me']['resource']}/{st_after['me']['maxResource']}",
            "meHP": st_after["me"]["health"],
            "opHP": st_after["opponent"]["health"],
            "hand": [(i, c.get("cost"), c.get("name"), c.get("cardId")) for i, c in enumerate(st_after["me"]["hand"])],
            "meBoard": st_after["me"]["board"],
            "meAmulets": st_after["me"]["amulets"],
            "opBoard": st_after["opponent"]["board"],
        }, ensure_ascii=False))
        print("[SAVED] logs/auto_play/action_before.png & logs/auto_play/action_after.png")
    finally:
        host.close()


if __name__ == "__main__":
    main()
