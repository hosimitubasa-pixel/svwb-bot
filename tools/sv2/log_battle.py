r"""只读对战日志固化：轮询 BattleModel，状态变化即落一行 JSONL。

用法：
    python log_battle.py --pid 11600 --out ..\..\logs\battle.jsonl
    python log_battle.py --pid 11600 --model-addr 0x1E2EB8038C0 --interval 0.15 --minutes 30

设计要点：
  * 只读。全过程只用 ReadProcessMemory + il2cpp 元数据，不写内存、不注入。
  * BattleRootMpo 每次服务器响应都会重建，所以每轮都重走指针链，不缓存。
  * 变化检测基于「游戏可见状态」签名，不含时间戳，避免每轮都误判为新状态。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import read_battle_state as R  # noqa: E402

CACHE = Path(__file__).with_name("_battle_model_addr.json")


def signature(st: dict) -> str:
    """只包含游戏可见状态的签名（排除 ts / 地址），用于变化检测。"""
    seg: list[str] = [str(int(st["is_ally_turn"])), str(int(st["is_turn_ended"]))]
    for p in st["players"]:
        seg.append(f"{p['unique_id']}|{p['life']}|{p['pp']}|{p['deck_count']}|{p['cemetery']}")
        seg.append("h:" + ",".join(f"{c['unique_id']}:{c['card_id']}:{c['cost']}" for c in p["hand"]))
        seg.append("f:" + ",".join(f"{c['unique_id']}:{c['atk']}:{c['life']}" for c in p["field"]))
    return "#".join(seg)


def build_actions(st: dict) -> list[dict]:
    """把 BattleRootMpo 的合法行动集翻成 A1..An 中文候选。"""
    lg = st.get("legal") or {}
    players = st["players"]
    me = players[0] if players else {"hand": [], "field": []}
    opp = players[1] if len(players) > 1 else {"hand": [], "field": []}

    hand = {c["unique_id"]: c for c in me["hand"]}
    myfield = {c["unique_id"]: c for c in me["field"]}
    oppfield = {c["unique_id"]: c for c in opp["field"]}
    opplead = opp.get("unique_id")

    def label(uid: int) -> str:
        for src in (hand, myfield, oppfield):
            c = src.get(uid)
            if c and c["card_id"]:
                return c["name"] or str(c["card_id"])
        return f"uid{uid}"

    def body(c: dict) -> str:
        if not c:
            return ""
        atk, life = c.get("atk", 0), c.get("life", 0)
        return f" {atk}/{life}" if (atk or life) else ""

    acts: list[dict] = []

    # CanModeSkillCards / CanFusionCards 只表示「这张卡带模式/可融合」，
    # 不表示当前付得起费用。它们必须与 play_cards 求交才能当动作，否则会产出非法选项。
    mode_cards = set(lg.get("mode_skill") or [])
    fusion_cards = set(lg.get("fusion") or [])

    for uid in lg.get("accelerate_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "accelerate_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost','?')}费{body(c)}) 加速打出"})
    for uid in lg.get("enhance_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "enhance_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost','?')}费{body(c)}) 强化打出"})
    for uid in lg.get("crystal_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "crystal_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost','?')}费{body(c)}) 结晶打出"})
    for uid in lg.get("play_cards") or []:
        c = hand.get(uid) or {}
        extra = " 选模式" if uid in mode_cards else ""
        acts.append({"type": "play_card", "card_uid": uid,
                     "has_mode": uid in mode_cards, "can_fusion": uid in fusion_cards,
                     "text": f"{label(uid)}({c.get('cost','?')}费{body(c)}) 打出{extra}"})
    for uid in lg.get("fusion") or []:
        # 融合不是「打出」：花融合点 PP、不消耗这张手牌，只结算【融合】段的效果。
        c = hand.get(uid) or {}
        acts.append({"type": "fusion", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost','?')}费{body(c)}) 融合"})
    for uid in lg.get("activation_field") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "activate", "card_uid": uid,
                     "text": f"[场面] {label(uid)}({c.get('atk',0)}/{c.get('life',0)}) 启动"})
    for uid in lg.get("mode_skill") or []:
        # 只有同时可打出/可启动时，模式选择才是当前可执行的动作
        if uid in hand and uid not in (lg.get("play_cards") or []):
            continue
        c = hand.get(uid) or myfield.get(uid) or {}
        if not c:
            continue
        pos = "手牌" if uid in hand else "场面"
        acts.append({"type": "mode_skill", "card_uid": uid,
                     "text": f"[{pos}] {label(uid)}{body(c)} 选择模式"})
    for uid in lg.get("evolve") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "evolve", "card_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk',0)}/{c.get('life',0)} 进化"})
    for uid in lg.get("super_evolve") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "super_evolve", "card_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk',0)}/{c.get('life',0)} 超进化"})

    targets = lg.get("attack_targets") or {}
    for atk_uid, tgts in targets.items():
        c = myfield.get(atk_uid) or {}
        for t in tgts:
            tc = oppfield.get(t) or {}
            hurt = ""
            if tc:
                hurt = f" → 其剩 {max(0, tc.get('life', 0) - c.get('atk', 0))} 血"
            acts.append({"type": "attack_card", "attacker_uid": atk_uid, "target_uid": t,
                         "text": f"[场面] {label(atk_uid)} {c.get('atk',0)}/{c.get('life',0)} 攻击 {label(t)}{hurt}"})
    for uid in lg.get("attack_leader") or []:
        c = myfield.get(uid) or {}
        lead_dmg = c.get("atk", 0)
        rest = ""
        if isinstance(opplead, int):
            rest = f" → 其剩 {max(0, opp.get('life', 0) - lead_dmg)} 血"
        acts.append({"type": "attack_leader", "attacker_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk',0)}/{c.get('life',0)} 攻击主战者{rest}"})

    acts.append({"type": "end_turn", "text": "结束回合"})
    for i, a in enumerate(acts, 1):
        a["id"] = f"A{i}"
    return acts


def fmt_snapshot(st: dict) -> str:
    lg = st.get("legal") or {}
    lines = [f"=== T{st['turn_no']} {'我方' if st['is_ally_turn'] else '对方'}回合 ==="]
    for p in st["players"]:
        who = "我方" if p["idx"] == 0 else "对方"
        side = "先手" if p["is_first_side"] else "后手"
        lines.append(
            f"[{who}] {side} | 血 {p['life']}/{p['max_life']} | PP {p['pp']}/{p['max_pp']} | "
            f"EP {p['ep']}/{p['max_ep']} SEP {p['sep']}/{p['max_sep']} | "
            f"手 {len(p['hand'])} 库 {p['deck_count']} 墓 {p['cemetery']} 激励 {p['rally']}"
        )
        if p["hand"]:
            shown = [c for c in p["hand"] if c["card_id"]]
            hidden = len(p["hand"]) - len(shown)
            parts = [
                f"{c['name'] or c['card_id']}({c['cost']}费"
                + (f" {c['atk']}/{c['life']}" if (c["atk"] or c["life"]) else "")
                + ")"
                for c in shown
            ]
            if hidden:
                parts.append(f"(未知)×{hidden}")
            lines.append(f"  手牌: " + " ".join(parts))
        if p["field"]:
            parts = []
            for i, c in enumerate(p["field"], 1):
                tag = []
                for key, word in (
                    ("has_guard", "守护"), ("has_drain", "虹吸"), ("has_killer", "毁灭"),
                    ("has_sneak", "潜行"), ("has_last_word", "谢幕曲"), ("is_earth_sigil", "土印"),
                ):
                    if c.get(key):
                        tag.append(word)
                if c["countdown"]:
                    tag.append(f"吟唱{c['countdown']}")
                if c["stack"]:
                    tag.append(f"蓄积{c['stack']}")
                suffix = ("(" + ",".join(tag) + ")") if tag else ""
                parts.append(f"[{i}] {c['atk']}/{c['life']} {c['name'] or c['card_id']}{suffix}")
            lines.append(f"  场面: " + " ".join(parts))
    return "\n".join(lines)


def load_model(mem: R.Mem, explicit: str | None) -> int:
    if explicit:
        return int(explicit, 0)
    try:
        raw = CACHE.read_text(encoding="utf-8-sig")
        addr = int(json.loads(raw)["addr"], 0)
        if addr and 0x1E000000000 <= addr < 0x1F000000000:
            return addr
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] 缓存地址不可用: {exc}", file=sys.stderr)
    found = R.discover_model(mem)
    if not found:
        raise RuntimeError("无法定位 BattleModel，请用 --model-addr 显式指定")
    CACHE.write_text(json.dumps({"addr": hex(found)}), encoding="utf-8")
    return found


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, default=11600)
    ap.add_argument("--model-addr", default=None)
    ap.add_argument("--out", default=None)
    ap.add_argument("--interval", type=float, default=0.2)
    ap.add_argument("--minutes", type=float, default=0.0, help="0 = 一直跑")
    ap.add_argument("--max-records", type=int, default=0, help="0 = 不限")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args()

    out = Path(args.out) if args.out else Path(__file__).with_name("battle.jsonl")
    out.parent.mkdir(parents=True, exist_ok=True)

    names = R.load_card_names()
    print(f"[info] 卡名库 {len(names)} 条", file=sys.stderr)

    mem = R.Mem(args.pid)
    model = 0
    last_sig = None
    seq = 0
    deadline = time.time() + args.minutes * 60 if args.minutes > 0 else 0.0

    fh = out.open("a", encoding="utf-8")
    try:
        while True:
            if deadline and time.time() > deadline:
                print("[info] 到达运行时限", file=sys.stderr)
                break
            try:
                if not model:
                    model = load_model(mem, args.model_addr)
                    print(f"[info] BattleModel = {R.hx(model)}", file=sys.stderr)
                st = R.read_state(mem, model, names)
            except Exception as exc:  # noqa: BLE001
                print(f"[warn] 读取失败（可能处于换局/加载中）: {exc}", file=sys.stderr)
                model = 0
                time.sleep(max(args.interval, 0.5))
                continue

            sig = signature(st)
            if sig != last_sig:
                last_sig = sig
                seq += 1
                turn_no = max((p["turn"] for p in st["players"]), default=0)
                st["turn_no"] = turn_no
                actions = build_actions(st) if (st["is_ally_turn"] and not st["is_turn_ended"]) else []
                rec = {
                    "seq": seq,
                    "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "turn": turn_no,
                    "side": "me" if st["is_ally_turn"] else "opp",
                    "decision_point": bool(actions),
                    "rendered": fmt_snapshot(st),
                    "candidates": actions,
                    "state": st,
                }
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
                fh.flush()
                if not args.quiet:
                    print(f"--- #{seq} T{turn_no} {'我方' if st['is_ally_turn'] else '对方'} "
                          f"候选{len(actions)} ---", file=sys.stderr)
                    print(rec["rendered"], file=sys.stderr)
                    for a in actions:
                        print(f"  {a['id']}  {a['text']}", file=sys.stderr)
                if args.max_records and seq >= args.max_records:
                    print(f"[info] 达到记录上限 {args.max_records}", file=sys.stderr)
                    break
            time.sleep(args.interval)
    except KeyboardInterrupt:
        print("\n[info] 中断", file=sys.stderr)
    finally:
        fh.close()
        mem.close()
    print(f"[info] 共写入 {seq} 条 -> {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
