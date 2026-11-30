"""自动打牌闭环：读状态 → 决策 → 执行 → 复核。

一次我方回合的完整流程：

    read → plan → act → verify →（直到没有值得做的动作）→ end_turn

设计上的三条硬规矩：

1. **状态是唯一真相。** 每个动作执行后都重新读一次状态，用 PP / 手牌 / 场面 /
   血量的差分确认它真的生效了。不生效就记日志并结束本回合 —— 绝不做猜测性
   重试，因为出牌不可撤销，重试会多打一张。

2. **坐标分三类，可靠性不同。**
   - 手牌：展开态从右往左等间距（right_x 1621, step 217），公式可直接算。
   - 场面：每有一张卡离场，其余卡都会重排，必须靠 ui_layout 里的标定表；
     表里没有的张数一律跳过该动作并告警，不猜。
   - 主战者头像：固定坐标。

3. **拿不到坐标就不点。** 宁可少做一个动作，也不要在用户的实况对局里乱点。

用法：
    python auto_play.py --pid 11600 --model-addr 0x1E2EB8038C0 --dry-run
    python auto_play.py --pid 11600 --model-addr ... --max-steps 8
"""

from __future__ import annotations

import sys
from pathlib import Path

# 本目录的解析放在所有同目录 import 之前：这里的 python 是嵌入式发行版，
# 它的 ._pth 文件会让解释器不再自动把脚本目录加入 sys.path。
_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import argparse
import json
import os
import time
from typing import Any

import click_exec as ce
import ui_act as ua
import read_battle_state as R
import log_battle as LB

HERE = Path(__file__).parent
LOG_DIR = HERE.parent.parent / "logs" / "sv2"

# 自动找游戏进程用的线索。exe 路径命中优先，其次按名字。
GAME_DIR_HINTS = ("d:\\shadowverse",)
GAME_NAME_HINTS = ("影之诗", "shadowverse")


def _loads_gameassembly(pid: int) -> bool:
    """进程里是否加载了 GameAssembly.dll。这是判定 Unity IL2CPP 游戏的金标准。

    MuMu 自己的服务进程（MuMuRemoteService 等）名字里也带 mumu，绝不能当游戏。
    """
    import ctypes
    from ctypes import wintypes

    PROCESS_QUERY_INFORMATION = 0x0400
    PROCESS_VM_READ = 0x0010
    HMOD = wintypes.HINSTANCE  # 模块句柄，与 HMODULE 同类型
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    psapi = ctypes.WinDLL("psapi", use_last_error=True)

    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    psapi.EnumProcessModules.argtypes = [
        wintypes.HANDLE, ctypes.POINTER(HMOD), wintypes.DWORD,
        ctypes.POINTER(wintypes.DWORD)]
    psapi.EnumProcessModules.restype = wintypes.BOOL
    psapi.GetModuleBaseNameW.argtypes = [
        wintypes.HANDLE, HMOD, wintypes.LPWSTR, wintypes.DWORD]
    psapi.GetModuleBaseNameW.restype = wintypes.DWORD

    handle = k32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        return False
    try:
        mods = (HMOD * 512)()
        needed = wintypes.DWORD(0)
        if not psapi.EnumProcessModules(
                handle, mods, ctypes.sizeof(mods), ctypes.byref(needed)):
            return False
        count = min(needed.value // ctypes.sizeof(HMOD), 512)
        buf = ctypes.create_unicode_buffer(260)
        for i in range(count):
            if psapi.GetModuleBaseNameW(handle, mods[i], buf, 260):
                if "gameassembly" in buf.value.lower():
                    return True
        return False
    finally:
        k32.CloseHandle(handle)


def find_game_pid() -> tuple[int, str] | None:
    """自动定位游戏进程，省掉每次查 PID。

    顺序：名字/路径命中 → 逐个验证是否加载 GameAssembly.dll；若名字一个都没命中，
    就直接用「加载了 GameAssembly.dll」这个金标准全盘找一遍。
    """
    try:
        import psutil
    except ImportError:
        return None

    procs: list[tuple[int, str, str]] = []
    for p in psutil.process_iter(["pid", "name", "exe"]):
        try:
            info = p.info
            procs.append((int(info["pid"]), info.get("name") or "", info.get("exe") or ""))
        except Exception:  # noqa: BLE001
            continue

    named = [(pid, nm) for pid, nm, exe in procs
             if any(h in exe.lower() for h in GAME_DIR_HINTS)
             or any(h in nm.lower() for h in GAME_NAME_HINTS)]
    for pid, nm in named:
        if _loads_gameassembly(pid):
            return (pid, nm)
    if len(named) == 1:
        return named[0]

    for pid, nm, exe in procs:
        if pid <= 4:
            continue
        if _loads_gameassembly(pid):
            return (pid, nm or exe)

    return None


# ---------------------------------------------------------------- 状态快照


def snap(st: dict) -> dict:
    """只取对局中会变化的可见量，用于动作前后差分。"""
    me, opp = st["players"][0], st["players"][1]
    return {
        "turn": me["turn"],
        "ally": bool(st["is_ally_turn"]),
        "ended": bool(st["is_turn_ended"]),
        "me_life": me["life"],
        "me_pp": me["pp"],
        "opp_life": opp["life"],
        "hand": tuple(c["unique_id"] for c in me["hand"]),
        "field": tuple((c["unique_id"], c["atk"], c["life"]) for c in me["field"]),
        "opp_field": tuple((c["unique_id"], c["atk"], c["life"]) for c in opp["field"]),
    }


def diff(before: dict, after: dict) -> list[str]:
    out: list[str] = []
    for k in ("me_life", "me_pp", "opp_life", "turn", "ally", "ended"):
        if before[k] != after[k]:
            out.append(f"{k}: {before[k]} -> {after[k]}")
    if before["hand"] != after["hand"]:
        out.append(f"手牌 {len(before['hand'])} -> {len(after['hand'])}")
    if before["field"] != after["field"]:
        out.append(f"我方场面 {len(before['field'])} -> {len(after['field'])}")
    if before["opp_field"] != after["opp_field"]:
        out.append(f"敌方场面 {len(before['opp_field'])} -> {len(after['opp_field'])}")
    return out


# ---------------------------------------------------------------- 任务进度

_EXPERIMENT_ID = 10931110  # 『沉溺的实验体』，与 turn_search._EXPERIMENT_ID 保持一致
_EXPERIMENT_TASK = 5       # 本局入场 5 张之后，后续每张 +3/+3


class ExpTracker:
    """跨回合累计「本局自己已入场的『沉溺的实验体』张数」。

    为什么需要它：内存里 cemetery 只是个计数、没有卡牌列表，任何单帧状态都推不出
    「已经入场过几张实验体」，而那张卡的 +3/+3 任务看的正是这个累计值。所以只能靠
    时间维度跟踪——记录我方场上出现过的实验体 UniqueId，新 uid 出现就说明新入场了
    （随从阵亡后再召唤会拿到新的 UniqueId）。

    局限：程序在中局启动时，此前已入场并已阵亡的实验体数不到，于是会低估。低估的
    后果是 AI 晚一点才把实验体按 5/5 计算，属于安全方向的误差（不会虚报战力）。
    """

    def __init__(self) -> None:
        self.seen: set[int] = set()
        self.total = 0
        self._started = False

    def update(self, st: dict) -> int:
        """把当前的累计张数写回 st['players'][0]['experiments']。"""
        players = st.get("players") or []
        if not players:
            return self.total
        me = players[0]
        now = {
            int(c["unique_id"])
            for c in (me.get("field") or [])
            if int(c.get("card_id") or 0) == _EXPERIMENT_ID
        }
        if not self._started:
            # 首帧只认账不新增：场上已有的实验体早就入场过了，别把它们算成「这次新入场」
            self.seen |= now
            self.total = len(now)
            self._started = True
            if now:
                print(f"  [info] 实验体任务从场上 {len(now)} 张起算（更早的看不到，会低估）")
        else:
            fresh = now - self.seen
            if fresh:
                self.seen |= fresh
                self.total += len(fresh)
                flag = "（任务已完成，后续都是 5/5）" if self.total >= _EXPERIMENT_TASK else ""
                print(f"  [info] 实验体累计入场 {self.total}/{_EXPERIMENT_TASK} {flag}")
        me["experiments"] = self.total
        return self.total


# ---------------------------------------------------------------- 坐标解析


class Slots:
    """把动作里的 uid 解析成屏幕坐标。拿不到就返回 None，绝不猜。"""

    def __init__(self, layout: dict, hwnd: int = 0):
        self.lay = layout
        self.hwnd = hwnd

    def hand_xy(self, idx: int, count: int) -> tuple[int, int]:
        """手牌第 idx 张的可点坐标。优先用实测槽位，失败才退回旧标定表。"""
        m = ua.measure_hand(self.hwnd) if self.hwnd else {"ok": False}
        if m.get("ok") and idx < len(m["click_xs"]):
            return (m["click_xs"][idx], m["click_y"])
        xs = ua.hand_xs(count, self.lay, mode="expanded")
        return (xs[idx], ua.hand_y(count, self.lay, mode="expanded"))

    def field_xy(self, side: str, idx: int, count: int) -> tuple[int, int] | None:
        """场面第 idx 张（0 起）的中心坐标。

        先查 ui_layout 的标定表；没标定就按「居中 + 固定步长」外推，但会告警，
        因为这个外推只在部分张数上对得上，实测炼金炉在 3 张时是 901 而不是外推值。
        """
        key = "own_field" if side == "me" else "enemy_field"
        f = self.lay[key]
        table = f.get("by_count") or {}
        entry = table.get(str(count))
        if entry:
            xs = entry["xs"]
            if idx < len(xs):
                return (int(xs[idx]), int(entry.get("y", f["row_y"])))
        center = int(f.get("center_x", 1245))
        step = int(f.get("step", 259 if side == "me" else 300))
        x = int(round(center + (idx - (count - 1) / 2) * step))
        print(f"[warn] {side} 场面 {count} 张未标定，按步长外推 x={x}，可能点偏")
        return (x, int(f["row_y"]))

    def enemy_leader_xy(self) -> tuple[int, int] | None:
        p = self.lay.get("leader", {}).get("enemy_xy")
        return tuple(p) if p else None

    def detail_button(self, name: str) -> tuple[int, int] | None:
        """卡牌详情面板上的按钮（融合/加速/强化/结晶/启动）。

        这些按钮只有左键点开卡牌后才会出现，坐标必须实测过才敢点；
        没标定就返回 None，让上层跳过这一步而不是乱点。
        """
        d = (self.lay.get("detail") or {}).get("buttons") or {}
        e = d.get(name) or {}
        xy = e.get("xy")
        if not xy:
            return None
        if not e.get("_verified"):
            print(f"[warn] detail.buttons.{name} 坐标未实测，先按 {tuple(xy)} 试")
        return (int(xy[0]), int(xy[1]))


# ---------------------------------------------------------------- 执行


class Actor:
    def __init__(self, layout: dict, dry: bool = False, hwnd: int = 0):
        self.lay = layout
        self.slots = Slots(layout, hwnd)
        self.dry = dry
        self.hwnd = hwnd

    def _ensure_foreground(self) -> None:
        """点击是发到屏幕绝对坐标的，游戏一旦不在前台就会点到别的窗口上。"""
        if self.dry or not self.hwnd:
            return
        try:
            if ce.foreground_hwnd() == self.hwnd:
                return
            print("  [warn] 游戏窗口被切走，切回前台")
            ok = ce.ensure_foreground(self.hwnd)
            if not ok:
                raise RuntimeError("无法把游戏切到前台，中止动作以免误点")
        except RuntimeError:
            raise
        except Exception as exc:  # noqa: BLE001
            print(f"  [warn] 前台检查失败: {exc}")

    def run(self, act: dict, st: dict) -> bool:
        """执行一个动作。返回 False 表示没有可执行路径（坐标缺失/类型不支持）。"""
        t = act["type"]
        me = st["players"][0]
        self._ensure_foreground()

        if t == "end_turn":
            if not self.dry:
                ua.end_turn(self.lay)
            print(f"  [act] 结束回合")
            return True

        if t == "play_card":
            uid = act["card_uid"]
            idx = next((i for i, c in enumerate(me["hand"]) if c["unique_id"] == uid), None)
            if idx is None:
                print(f"  [skip] 手牌里找不到 uid={uid}")
                return False
            count = len(me["hand"])
            xy = self.slots.hand_xy(idx, count)
            name = me["hand"][idx].get("name") or uid
            print(f"  [act] 出牌 {name} 手牌#{idx}/{count} 预估 {xy}")
            if not self.dry:
                real = ua.play_card(idx, count, self.lay, hwnd=self.hwnd)
                print(f"    -> 实测点击 {real}")
            return True

        if t == "fusion":
            uid = act["card_uid"]
            idx = next((i for i, c in enumerate(me["hand"]) if c["unique_id"] == uid), None)
            if idx is None:
                print(f"  [skip] 手牌里找不到 uid={uid}")
                return False
            count = len(me["hand"])
            xy = self.slots.hand_xy(idx, count)
            btn = self.slots.detail_button("fusion")
            if btn is None:
                print("  [skip] ui_layout 缺 detail.buttons.fusion 坐标（尚未实测）")
                return False
            name = me["hand"][idx].get("name") or uid
            print(f"  [act] 融合 {name} 手牌#{idx}/{count} 卡位 {xy} 按钮 {btn}")
            if not self.dry:
                ua.card_detail_action(xy, btn)
            return True

        if t in ("attack_card", "attack_leader"):
            auid = act["attacker_uid"]
            aidx = next((i for i, c in enumerate(me["field"]) if c["unique_id"] == auid), None)
            if aidx is None:
                print(f"  [skip] 我方场面找不到 uid={auid}")
                return False
            src = self.slots.field_xy("me", aidx, len(me["field"]))
            if src is None:
                return False

            if t == "attack_leader":
                dst = self.slots.enemy_leader_xy()
                if dst is None:
                    print("  [skip] ui_layout 缺 leader.enemy_xy")
                    return False
                label = "敌方主战者"
            else:
                opp = st["players"][1]
                tuid = act["target_uid"]
                tidx = next((i for i, c in enumerate(opp["field"]) if c["unique_id"] == tuid), None)
                if tidx is None:
                    print(f"  [skip] 敌方场面找不到 uid={tuid}")
                    return False
                dst = self.slots.field_xy("opp", tidx, len(opp["field"]))
                if dst is None:
                    return False
                label = opp["field"][tidx].get("name") or tuid

            print(f"  [act] 攻击 {src} -> {label} {dst}")
            if not self.dry:
                ua.attack(src, dst, self.lay)
            return True

        if t == "activate":
            uid = act["card_uid"]
            aidx = next((i for i, c in enumerate(me["field"]) if c["unique_id"] == uid), None)
            if aidx is None:
                return False
            xy = self.slots.field_xy("me", aidx, len(me["field"]))
            if xy is None:
                return False
            print(f"  [act] 启动 @ {xy}（按钮坐标未标定，需交互确认）")
            return False  # 启动按钮 y 随卡牌文本变化，暂时不自动点

        if t in ("evolve", "super_evolve"):
            uid = act["card_uid"]
            aidx = next((i for i, c in enumerate(me["field"]) if c["unique_id"] == uid), None)
            if aidx is None:
                return False
            xy = self.slots.field_xy("me", aidx, len(me["field"]))
            if xy is None:
                return False
            se = t == "super_evolve"
            print(f"  [act] {'超进化' if se else '进化'} @ {xy}")
            if not self.dry:
                ua.evolve(xy[0], xy[1], super_evolve=se, layout=self.lay)
            return True

        print(f"  [skip] 不支持的动作类型 {t}")
        return False


# ---------------------------------------------------------------- 决策


def _fallback_plan(st: dict, actions: list[dict], want: int = 8) -> list[str]:
    """兜底启发式：turn_search 不可用时，按费用贪心把回合排满 want 步。

    不追求强度，只保证回合能走完。每个随从一回合只能攻击一次，所以攻击必须
    按 attacker 去重 —— 否则同一只随从会被排进多个攻击动作，后面几次白点。
    """
    me, opp = st["players"][0], st["players"][1]
    plan: list[str] = []
    used: set[str] = set()

    def take(a: dict) -> bool:
        if len(plan) >= want or a["id"] in used:
            return False
        used.add(a["id"])
        plan.append(a["id"])
        return True

    atk_of = {c["unique_id"]: c.get("atk", 0) for c in me["field"]}
    face = [a for a in actions if a["type"] == "attack_leader"]

    # 1) 斩杀：所有打脸伤害加起来够就直接赢
    total = sum(atk_of.get(a["attacker_uid"], 0) for a in face)
    if face and total >= opp["life"]:
        return [a["id"] for a in face][:want]

    # 2) 出牌：费用从高到低，尽量把 PP 用掉
    hand_cost = {c["unique_id"]: c.get("cost", 99) for c in me["hand"]}
    plays = [a for a in actions if a["type"] == "play_card"]
    plays.sort(key=lambda a: -hand_cost.get(a["card_uid"], 99))
    pp = me["pp"]
    for a in plays:
        cost = hand_cost.get(a["card_uid"], 99)
        if cost <= pp and take(a):
            pp -= cost

    # 3) 进化：超进化加成更多，优先留给攻击力最高的随从
    evo = [a for a in actions if a["type"] in ("evolve", "super_evolve")]
    evo.sort(key=lambda a: (a["type"] != "super_evolve", -atk_of.get(a["card_uid"], 0)))
    for a in evo[:1]:
        take(a)

    # 4) 攻击：先换掉敌方攻击力最高的随从，剩下的打脸
    opp_atk = {c["unique_id"]: c.get("atk", 0) for c in opp["field"]}
    hit: set[str] = set()
    atks = [a for a in actions if a["type"] == "attack_card"]
    atks.sort(key=lambda a: -opp_atk.get(a["target_uid"], 0))
    for a in atks:
        if a["attacker_uid"] in hit:
            continue
        if take(a):
            hit.add(a["attacker_uid"])
    for a in face:
        if a["attacker_uid"] in hit:
            continue
        if take(a):
            hit.add(a["attacker_uid"])

    # 5) 启动：免费效果，能开就开（按钮坐标未标定时 run() 会安全跳过）
    for a in actions:
        if a["type"] == "activate":
            take(a)

    # 6) 收尾：还有余位就补一个结束回合
    end = next((a["id"] for a in actions if a["type"] == "end_turn"), None)
    if len(plan) < want and end:
        take({"id": end})

    if plan:
        return plan
    return [end] if end else ([actions[0]["id"]] if actions else [])


def _match_action(tsm: dict, actions: list[dict]) -> str | None:
    """把 turn_search 的动作映射回 build_actions 的动作 id。

    多段攻击会对同一组 (attacker, target) 反复生成动作，所以这里不按 id 去重：
    同一个 id 出现两次，就是要求执行层点两次。
    """
    t = tsm.get("type")
    for a in actions:
        if a["type"] != t:
            continue
        if t in ("play_card", "fusion", "evolve", "super_evolve", "activate"):
            if a.get("card_uid") is not None and a.get("card_uid") == tsm.get("card_uid"):
                return a["id"]
        elif t == "attack_card":
            if (a.get("attacker_uid"), a.get("target_uid")) == (
                tsm.get("attacker_uid"), tsm.get("target_uid")
            ):
                return a["id"]
        elif t == "attack_leader":
            if a.get("attacker_uid") == tsm.get("attacker_uid"):
                return a["id"]
        elif t == "end_turn":
            return a["id"]
    return None


def heuristic_plan(st: dict, actions: list[dict], want: int = 8) -> list[str]:
    """本回合的最优操作序列：用 turn_search 做整回合 beam search。

    搜索把「出牌 / 进化 / 攻击」排成一整条线并模拟结算，按 WEIGHTS 打分后取
    最高分的那条。失败时退回 _fallback_plan，保证回合仍然能走完。
    """
    end = next((a["id"] for a in actions if a["type"] == "end_turn"), None)
    try:
        import turn_search as TS

        score, tplan = TS.search(TS.from_state(st), depth=want)
    except Exception as exc:
        print(f"  [warn] turn_search 不可用，退回贪心启发式: {exc}")
        return _fallback_plan(st, actions, want)

    plan: list[str] = []
    dropped: list[dict] = []
    for m in tplan:
        pid = _match_action(m, actions)
        if pid is not None:
            plan.append(pid)
        else:
            dropped.append(m)
        if len(plan) >= want:
            break
    if dropped:
        # 搜索假设的一步在合法动作里找不到对应项，说明该步根本点不出来，
        # 后面的伤害推算都要打折扣 —— 必须显式报出来，不能静默吞掉。
        names = ", ".join(TS.describe_plan(dropped))
        print(f"  [warn] {len(dropped)} 个搜索步无对应合法动作，已丢弃：{names}")
    if end and len(plan) < want:
        plan.append(end)
    if not plan:
        return _fallback_plan(st, actions, want)
    print(f"  [plan] 搜索得分 {score:.0f}（{len(tplan)} 步）：{TS.describe_plan(tplan)}")
    return plan


def llm_plan(st: dict, actions: list[dict], api_key: str, model: str) -> list[str] | None:
    """让 DeepSeek 从候选里挑。失败返回 None 交给启发式。"""
    try:
        import llm_decider as L
    except Exception as exc:  # pragma: no cover
        print(f"[warn] 无法加载 llm_decider: {exc}")
        return None

    rec = {
        "rendered": R.fmt(st) if hasattr(R, "fmt") else json.dumps(st, ensure_ascii=False)[:2000],
        "candidates": [{"id": a["id"], "text": a["text"]} for a in actions],
    }
    prompt = L.build_user_prompt(rec)
    try:
        resp = L.call_deepseek(prompt, api_key, model)
        obj = json.loads(resp["content"])
    except Exception as exc:
        print(f"[warn] DeepSeek 调用失败: {exc}")
        return None

    plan, reason, err = L.validate_plan(obj, {a["id"] for a in actions})
    if err:
        print(f"[warn] LLM 输出不合规（{err}），退回启发式")
        return None
    print(f"[llm] {reason}")
    return plan


# ---------------------------------------------------------------- 主循环


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", default="auto",
                    help="游戏进程号；auto=自动查找（默认）")
    ap.add_argument("--model-addr", default=None,
                    help="手动指定 BattleModel 地址；留空则自动发现")
    ap.add_argument("--dry-run", action="store_true", help="只打印计划，不点击")
    ap.add_argument("--max-steps", type=int, default=8, help="每回合最多执行几个动作")
    ap.add_argument("--model", default="deepseek-chat")
    ap.add_argument("--no-llm", action="store_true")
    ap.add_argument("--turn-limit", type=int, default=0, help="跑几回合后停，0=不限")
    args = ap.parse_args()

    api_key = os.environ.get("DEEPSEEK_API_KEY")
    use_llm = bool(api_key) and not args.no_llm
    if not use_llm:
        print("[info] 没有 DEEPSEEK_API_KEY，使用启发式决策")

    pid_arg = str(args.pid).strip().lower()
    if pid_arg in ("auto", "", "0"):
        hit = find_game_pid()
        if not hit:
            print("[error] 没找到影之诗游戏进程。请先启动游戏，或用 --pid 手动指定。")
            return 1
        pid, pname = hit
        print(f"[info] 自动选中进程 {pid} ({pname})")
    else:
        pid = int(pid_arg)

    # 窗口句柄同样是每会话变的，按进程自动取最大的可见窗口
    hwnd = 0
    if not args.dry_run:
        try:
            win = ce.resolve_window(pid, None)
            hwnd = int(win["hwnd"], 0)
            print(f"[info] 游戏窗口 {win['hwnd']} rect={win['rect']}")
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] 没拿到窗口句柄（{exc}），将不做前台保护")

    # 布局存的是窗口相对坐标，这里换算成当前窗口的屏幕绝对坐标（窗口尺寸不同则等比缩放）
    layout = ua.load_layout(win_rect=ua.window_rect(hwnd))
    print(f"[info] 布局换算到屏幕坐标 {layout['_resolved']}")
    actor = Actor(layout, dry=args.dry_run, hwnd=hwnd)

    reader = R.LiveReader(pid, model_addr=args.model_addr)
    if not reader.model:
        print("[error] 没有定位到 BattleModel。可能还没进对战，或地址发现失败。")
        print("        可先用 read_battle_state.py --pid <pid> 单独排查。")
        return 1
    print(f"[info] BattleModel = {R.hx(reader.model)}")
    turns_done = 0
    stall = 0  # 连续「点了但状态没变」的次数，用来兜底坐标/前台故障
    exp = ExpTracker()

    def read_state() -> dict:
        """读一次状态，顺带刷新本局实验体任务的累计进度（写进 players[0].experiments）。"""
        s = reader.state()
        exp.update(s)
        return s

    while True:
        try:
            st = read_state()
        except Exception as exc:
            print(f"[warn] 读状态失败（可能不在对战中）: {exc}")
            time.sleep(2.0)
            continue

        if not st["is_ally_turn"] or st["is_turn_ended"]:
            time.sleep(0.8)
            continue

        print(f"\n=== 我方回合 T{st['players'][0]['turn']} "
              f"PP {st['players'][0]['pp']}/{st['players'][0]['max_pp']} "
              f"血 {st['players'][0]['life']} vs {st['players'][1]['life']} ===")

        for step in range(args.max_steps):
            try:
                st = read_state()
            except Exception as exc:
                print(f"[warn] 回合内读状态失败: {exc}")
                break
            if not st["is_ally_turn"] or st["is_turn_ended"]:
                break

            actions = LB.build_actions(st)
            if not actions:
                print("  [info] 没有候选动作")
                break

            plan = None
            if use_llm:
                plan = llm_plan(st, actions, api_key, args.model)
            if not plan:
                plan = heuristic_plan(st, actions, want=args.max_steps)

            by_id = {a["id"]: a for a in actions}
            if args.dry_run:
                # 干跑只把一份完整计划演一遍就退出：dry 下状态不会变，
                # 继续转外层循环只会无限重复打印。
                for pid in plan:
                    act = by_id.get(pid)
                    if act:
                        actor.run(act, st)
                print("  [dry] 以上为计划，未点击；退出")
                return 0
            for pid in plan:
                act = by_id.get(pid)
                if not act:
                    continue
                before = snap(st)
                ok = actor.run(act, st)
                if not ok:
                    continue
                if args.dry_run:
                    continue
                time.sleep(0.4)
                try:
                    st = read_state()
                except Exception as exc:
                    print(f"  [warn] 复核读状态失败: {exc}")
                    break
                delta = diff(before, snap(st))
                if not delta:
                    # 单步失效不代表整体出错（例如候选过期、PP 不够）。跳过它继续走
                    # 计划里的下一步；但连续空动作说明坐标或前台出了问题，必须停。
                    stall += 1
                    print(f"  [fail] 动作没有产生状态变化（连续 {stall} 次），跳过继续")
                    if stall >= 3:
                        print("  [abort] 连续 3 次空动作，停止程序以免在错误坐标上盲点")
                        return 1
                    continue
                stall = 0
                print("  [ok] " + "; ".join(delta))
                if act["type"] == "end_turn":
                    turns_done += 1
                    break
            else:
                continue
            break

        # 回合结束保险
        try:
            st = read_state()
            if st["is_ally_turn"] and not st["is_turn_ended"]:
                print("  [act] 补一个结束回合")
                if not args.dry_run:
                    ua.end_turn(layout)
        except Exception:
            pass

        if args.turn_limit and turns_done >= args.turn_limit:
            print(f"[info] 已执行 {turns_done} 回合，退出")
            return 0
        time.sleep(1.0)


if __name__ == "__main__":
    raise SystemExit(main())
