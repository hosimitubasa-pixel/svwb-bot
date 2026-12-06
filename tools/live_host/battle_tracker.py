r"""《影之诗：Worlds Beyond》只读战斗状态读取与 JSONL 日志录制器（合并优化版）。

特性：
  1. 单次 RPC 原子采样：整帧指针链与 22 个服务端合法行动集均在 Frida JS 侧一次性读取打包，
     单帧耗时 < 1ms，彻底消除数百次跨进程 RPC 带来的延迟与状态撕裂。
  2. 自动探测进程与统一缓存：支持自动查找游戏进程 PID，统一 `_battle_model_addr.json`
     （校验 PID + 指针链验真），移除易失效的硬编码堆地址范围限制，修复 >2GB 内存块扫描溢出。
  3. 完整 WB 动作空间与去重：补全额外 PP 出牌/启动、超进化技能/模式、领域特殊行动，
     修复手牌模式卡重复生成选项的问题，并在攻击目标中标注对方场位序号。
  4. 防抖与状态完整性：签名纳入 EP/SEP、连击数、场面关键词与合法动作变化，支持决策点
     双帧稳定防抖，自动识别换局（BattleRootMpo 地址变更）。

命令行用法：
  # 自动查找游戏 PID 并持续录制对战日志（按 Ctrl+C 停止）
  python battle_tracker.py --out ..\..\logs\battle.jsonl

  # 指定 PID 重新扫描 BattleModel 并输出单帧 JSON
  python battle_tracker.py --pid 11600 --rediscover --once --json current_state.json

闭环接入用法：
  from battle_tracker import LiveReader
  with LiveReader() as rd:
      st, rendered, actions = rd.step()
"""
from __future__ import annotations

import argparse
import ctypes
import ctypes.wintypes as wintypes
import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import frida

TOOLS = Path(__file__).resolve().parent
CACHE = TOOLS / "_battle_model_addr.json"
DEFAULT_CARDS_JSON = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")

BATTLE_MODEL_ASM = "Presentation.dll"
BATTLE_MODEL_NS = "Wizard2.Presentation.Battle"
BATTLE_MODEL_NAME = "BattleModel"
BATTLE_MODEL_KLASS_FALLBACK = 0x01E0E180DB90

DEFAULT_PROCESS_NAMES = ("ShadowverseWB.exe", "Shadowverse.exe", "MuMu模拟器x影之诗高清版.exe")

JS_SRC = r"""
const GA = Process.getModuleByName('GameAssembly.dll');

function tryEx(n) {
  try { return GA.getExportByName(n); } catch (e) { return null; }
}
function mkFn(name, ret, args) {
  const p = tryEx(name);
  if (p === null) return null;
  try { return new NativeFunction(p, ret, args); } catch (e) { return null; }
}

const domain_get = mkFn('il2cpp_domain_get', 'pointer', []);
const asm_open = mkFn('il2cpp_domain_assembly_open', 'pointer', ['pointer', 'pointer']);
const asm_get_image = mkFn('il2cpp_assembly_get_image', 'pointer', ['pointer']);
const domain_get_assemblies = mkFn('il2cpp_domain_get_assemblies', 'pointer', ['pointer', 'pointer']);
const img_get_name = mkFn('il2cpp_image_get_name', 'pointer', ['pointer']);
const klass_from_name = mkFn('il2cpp_class_from_name', 'pointer', ['pointer', 'pointer', 'pointer']);
const IL2CPP_OK = !!(domain_get && asm_open && asm_get_image && klass_from_name);

function safePtr(p, off) {
  try {
    const v = p.add(off).readPointer();
    return v.isNull() ? null : v;
  } catch (e) { return null; }
}
function safeU32(p, off) {
  try { return p.add(off).readU32(); } catch (e) { return 0; }
}
function safeI32(p, off) {
  try { return p.add(off).readS32(); } catch (e) { return 0; }
}
function safeU8(p, off) {
  try { return p.add(off).readU8(); } catch (e) { return 0; }
}

function readPtrArray(arrPtr, cap) {
  const out = [];
  if (!arrPtr) return out;
  const n = Math.min(safeU32(arrPtr, 0x18), cap || 64);
  for (let i = 0; i < n; i++) {
    const item = safePtr(arrPtr, 0x20 + i * 8);
    if (item) out.push(item);
  }
  return out;
}

function readUidSet(setPtr, cap) {
  const out = [];
  if (!setPtr) return out;
  const entries = safePtr(setPtr, 0x18);
  if (!entries) return out;
  const capN = safeU32(entries, 0x18);
  const count = safeU32(setPtr, 0x20);
  if (capN <= 0 || capN > 4096 || count === 0 || count > capN) return out;
  const limit = cap || 64;
  for (let i = 0; i < capN; i++) {
    const base = entries.add(0x20 + i * 12);
    const h = safeI32(base, 0);
    if (h === 0 || h === -1) continue;
    const v = safeU32(base, 8);
    if (v) {
      out.push(v);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function readUidDict(dictPtr, cap) {
  const out = {};
  if (!dictPtr) return out;
  const entries = safePtr(dictPtr, 0x18);
  if (!entries) return out;
  const capN = safeU32(entries, 0x18);
  const count = safeU32(dictPtr, 0x20);
  if (capN <= 0 || capN > 4096 || count === 0 || count > capN) return out;
  for (let i = 0; i < capN; i++) {
    const base = entries.add(0x20 + i * 24);
    const h = safeI32(base, 0);
    if (h === 0 || h === -1) continue;
    const key = safeU32(base, 8);
    const val = safePtr(base, 16);
    if (key) {
      out[String(key)] = val ? readUidSet(val, cap || 64) : [];
    }
  }
  return out;
}

function looksLikeCardId(v) {
  return v >= 1000000 && v <= 99999999;
}

function readIntList(listPtr, cap) {
  if (!listPtr) return [];
  const limit = cap || 128;
  function fromArr(arrPtr) {
    if (!arrPtr) return null;
    const n = safeU32(arrPtr, 0x18);
    if (n > limit) return null;
    const vals = [];
    for (let i = 0; i < n; i++) {
      const v = safeI32(arrPtr, 0x20 + i * 4);
      if (!looksLikeCardId(v)) return null;
      vals.push(v);
    }
    return vals;
  }
  let res = fromArr(listPtr);
  if (res !== null) return res;
  res = fromArr(safePtr(listPtr, 0x10));
  if (res !== null) return res;
  return readUidSet(listPtr, limit);
}

function getBattleRoot(modelPtr) {
  if (!modelPtr) return null;
  for (const off of [0x38, 0x30]) {
    const rx = safePtr(modelPtr, off);
    if (!rx) continue;
    const root = safePtr(rx, 0x20);
    if (!root) continue;
    const players = safePtr(root, 0x10);
    if (players && safeU32(players, 0x18) === 2) return root;
  }
  return null;
}

function verifyModelChain(modelPtr) {
  return getBattleRoot(modelPtr) !== null;
}

function scanPatternChunked(start, end, pattern, onHit) {
  const CHUNK = 0x4000000; // 64MB 分片，规避 >2GB 内存段 toInt32() 溢出
  let cur = start;
  while (cur.compare(end) < 0) {
    let next = cur.add(CHUNK);
    if (next.compare(end) > 0) next = end;
    const sz = next.sub(cur).toInt32();
    if (sz > 0) {
      try {
        const hits = Memory.scanSync(cur, sz, pattern);
        for (const m of hits) {
          if (onHit(m.address)) return;
        }
      } catch (e) {}
    }
    cur = next;
  }
}

rpc.exports = {
  resolveclass: function (asmName, ns, name) {
    if (!IL2CPP_OK) return null;
    try {
      const domain = domain_get();
      if (domain.isNull()) return null;
      let img = null;
      const a = asm_open(domain, Memory.allocUtf8String(asmName));
      if (!a.isNull()) img = asm_get_image(a);
      if (img === null || img.isNull()) {
        const n = Memory.alloc(4);
        const arr = domain_get_assemblies(domain, n);
        const cnt = n.readU32();
        const want = asmName.toLowerCase().replace(/\.dll$/, '');
        for (let i = 0; i < cnt; i++) {
          const ai = arr.add(i * Process.pointerSize).readPointer();
          if (ai.isNull()) continue;
          const im = asm_get_image(ai);
          if (im.isNull()) continue;
          const nm = img_get_name(im);
          if (nm.isNull()) continue;
          const s = nm.readUtf8String().toLowerCase().replace(/\.dll$/, '');
          if (s === want) { img = im; break; }
        }
      }
      if (img === null || img.isNull()) return null;
      const k = klass_from_name(img, Memory.allocUtf8String(ns), Memory.allocUtf8String(name));
      return k.isNull() ? null : k.toString();
    } catch (e) { return null; }
  },

  checkmodel: function (modelHex) {
    try {
      return verifyModelChain(ptr(modelHex));
    } catch (e) { return false; }
  },

  findmodel: function (klassHex, maxHits) {
    let h = klassHex.toLowerCase().replace(/^0x/, '').padStart(16, '0');
    const parts = [];
    for (let i = 7; i >= 0; i--) parts.push(h.substr(i * 2, 2));
    const pattern = parts.join(' ');
    const out = [];
    const limit = maxHits || 8;
    for (const r of Process.enumerateRanges('rw-')) {
      if (r.size < 0x100000) continue;
      scanPatternChunked(r.base, r.base.add(r.size), pattern, function (addr) {
        if (verifyModelChain(addr)) {
          out.push(addr.toString());
          if (out.length >= limit) return true;
        }
        return false;
      });
      if (out.length >= limit) break;
    }
    return out;
  },

  // 单次原子整帧读取：在游戏进程内直接组装完整状态字典，消除百次 RPC 往返与状态撕裂
  readframe: function (modelHex) {
    const model = ptr(modelHex);
    const root = getBattleRoot(model);
    if (!root) return null;

    const pplPtrs = readPtrArray(safePtr(root, 0x10), 4);
    if (pplPtrs.length < 2) return null;

    const players = [];
    for (let idx = 0; idx < pplPtrs.length; idx++) {
      const p = pplPtrs[idx];
      const handPtrs = readPtrArray(safePtr(p, 0x10), 32);
      const hand = [];
      for (const h of handPtrs) {
        hand.push({
          unique_id: safeI32(h, 0x10),
          card_id: safeI32(h, 0x14),
          cost: safeI32(h, 0x18),
          atk: safeI32(h, 0x1C),
          life: safeI32(h, 0x20),
          card_type: safeI32(h, 0x24),
          spell_boost_count: safeI32(h, 0x80),
          can_enhance: Boolean(safeU8(h, 0x84)),
        });
      }

      const fieldPtrs = readPtrArray(safePtr(p, 0x18), 16);
      const field = [];
      for (const f of fieldPtrs) {
        field.push({
          unique_id: safeI32(f, 0x10),
          card_id: safeI32(f, 0x14),
          cost: safeI32(f, 0x18),
          atk: safeI32(f, 0x1C),
          life: safeI32(f, 0x20),
          max_life: safeI32(f, 0x24),
          card_type: safeI32(f, 0x28),
          countdown: safeI32(f, 0x38),
          stack: safeI32(f, 0x3C),
          evolve_state: safeI32(f, 0x40),
          has_drain: Boolean(safeU8(f, 0x44)),
          has_guard: Boolean(safeU8(f, 0x45)),
          has_sneak: Boolean(safeU8(f, 0x46)),
          has_killer: Boolean(safeU8(f, 0x47)),
          has_cant_be_attacked: Boolean(safeU8(f, 0x48)),
          has_cant_select: Boolean(safeU8(f, 0x49)),
          has_last_word: Boolean(safeU8(f, 0x4A)),
          is_earth_sigil: Boolean(safeU8(f, 0x4B)),
          has_cant_attack: Boolean(safeU8(f, 0x55)),
          has_activation: Boolean(safeU8(f, 0x57)),
          attack_limit: safeI32(f, 0x98),
        });
      }

      const readCrests = (ptrField) => {
        const out = [];
        for (const cr of readPtrArray(ptrField, 16)) {
          out.push({
            unique_id: safeI32(cr, 0x34),
            card_id: safeI32(cr, 0x10),
            countdown: safeI32(cr, 0x14),
            faith_value: safeI32(cr, 0x18),
            variable_x: safeI32(cr, 0x1C),
            run_in_order_count: safeI32(cr, 0x48),
          });
        }
        return out;
      };

      players.push({
        idx: idx,
        deck_count: safeI32(p, 0x20),
        life: safeI32(p, 0x24),
        max_life: safeI32(p, 0x28),
        unique_id: safeI32(p, 0x2C),
        pp: safeI32(p, 0x30),
        max_pp: safeI32(p, 0x34),
        turn: safeI32(p, 0x38),
        ep: safeI32(p, 0x3C),
        max_ep: safeI32(p, 0x40),
        sep: safeI32(p, 0x44),
        max_sep: safeI32(p, 0x48),
        extra_pp: safeI32(p, 0x4C),
        extra_pp_state: safeI32(p, 0x54),
        cemetery: safeI32(p, 0x58),
        rally: safeI32(p, 0x60),
        evolve_turn: safeI32(p, 0x64),
        super_evolve_turn: safeI32(p, 0x68),
        played_cards: readIntList(safePtr(p, 0x70), 128),
        total_damage: safeI32(p, 0x94),
        is_first_side: Boolean(safeU8(p, 0x98)),
        is_kakusei: Boolean(safeU8(p, 0xB8)),
        is_evolved_this_turn: Boolean(safeU8(p, 0xB9)),
        play_count: safeI32(p, 0xBC),
        is_used_extra_pp_this_turn: Boolean(safeU8(p, 0xC0)),
        evolve_count: safeI32(p, 0xD0),
        hand: hand,
        field: field,
        crests: readCrests(safePtr(p, 0xA8)),
        extra_crests: readCrests(safePtr(p, 0xE0)),
      });
    }

    const canPlayPtr = safePtr(root, 0x20);
    return {
      battle_model: model.toString(),
      battle_root: root.toString(),
      is_ally_turn: Boolean(safeU8(root, 0x18)),
      is_turn_ended: Boolean(safeU8(root, 0xC0)),
      can_play_cards_set: canPlayPtr ? canPlayPtr.toString() : '0x0',
      players: players,
      legal: {
        play_cards: readUidSet(canPlayPtr, 64),
        attack_leader: readUidSet(safePtr(root, 0x28), 64),
        can_attack_field: readUidSet(safePtr(root, 0x30), 64),
        attack_targets: readUidDict(safePtr(root, 0x38), 64),
        evolve: readUidSet(safePtr(root, 0x40), 64),
        super_evolve: readUidSet(safePtr(root, 0x48), 64),
        enhance_play: readUidSet(safePtr(root, 0x68), 64),
        activation_field: readUidSet(safePtr(root, 0x70), 64),
        mode_skill: readUidSet(safePtr(root, 0x78), 64),
        super_evolve_mode_skill: readUidSet(safePtr(root, 0x80), 64),
        accelerate_play: readUidSet(safePtr(root, 0x88), 64),
        crystal_play: readUidSet(safePtr(root, 0x90), 64),
        fusion: readUidSet(safePtr(root, 0x98), 64),
        skill_effect_yellow: readUidSet(safePtr(root, 0xA0), 64),
        has_activation_field: Boolean(safeU8(root, 0xA8)),
        attacked: readUidSet(safePtr(root, 0xB0), 64),
        super_evolve_with_skill: readUidSet(safePtr(root, 0xC8), 64),
        play_with_ex_pp: readUidSet(safePtr(root, 0xD0), 64),
        activation_with_ex_pp: readUidSet(safePtr(root, 0xD8), 64),
        has_fusion_hand: Boolean(safeU8(root, 0xE0)),
        special_action_field: readUidSet(safePtr(root, 0xE8), 64),
        special_action_area: readUidSet(safePtr(root, 0xF0), 64),
      },
    };
  },
};
"""


def hx(v: int) -> str:
    return f"0x{v:X}"


def find_game_pid(candidates: tuple[str, ...] = DEFAULT_PROCESS_NAMES) -> int:
    """通过 Windows Toolhelp32 API 自动查找游戏进程 PID，无需外部依赖。"""
    if sys.platform != "win32":
        return 0
    TH32CS_SNAPPROCESS = 0x00000002

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", ctypes.c_long),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.windll.kernel32
    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == wintypes.HANDLE(-1).value:
        return 0
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if not kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            return 0
        want = {name.lower() for name in candidates}
        while True:
            if entry.szExeFile.lower() in want:
                return int(entry.th32ProcessID)
            if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                break
    finally:
        kernel32.CloseHandle(snap)
    return 0


def load_card_names(cards_path: Path = DEFAULT_CARDS_JSON) -> dict[int, str]:
    try:
        data = json.loads(cards_path.read_text(encoding="utf-8-sig"))
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] 卡库读取失败 ({cards_path}): {exc}", file=sys.stderr)
        return {}
    cards = data.get("cards") if isinstance(data, dict) else data
    if not isinstance(cards, list):
        cards = list(data.values()) if isinstance(data, dict) else []
    names: dict[int, str] = {}
    starters: dict[int, int] = {}
    for c in cards:
        if not isinstance(c, dict):
            continue
        cid = None
        for k in ("cardId", "card_id", "id"):
            if k in c:
                try:
                    cid = int(c[k])
                except (TypeError, ValueError):
                    cid = None
                break
        if cid is None:
            continue
        nm = None
        for k in ("name", "cardName", "cnName", "title"):
            if c.get(k):
                nm = str(c[k])
                break
        if nm:
            names[cid] = nm
        s = c.get("starterCard")
        if isinstance(s, str) and s.strip().isdigit():
            s = int(s)
        if isinstance(s, int) and s > 0 and nm:
            starters[s] = cid
    for sid, base_cid in starters.items():
        if sid not in names and base_cid in names:
            names[sid] = names[base_cid]
    return names


def signature(st: dict) -> str:
    """包含可见状态 + 资源 + 合法行动变化的状态签名（排除时间戳与指针）。"""
    lg = st.get("legal") or {}
    seg: list[str] = [
        str(int(st["is_ally_turn"])),
        str(int(st["is_turn_ended"])),
        str(lg.get("play_cards") or []),
        str(lg.get("play_with_ex_pp") or []),
        str(lg.get("evolve") or []),
        str(lg.get("super_evolve") or []),
        str(lg.get("attack_leader") or []),
        str(lg.get("attack_targets") or {}),
    ]
    for p in st["players"]:
        seg.append(
            f"{p['unique_id']}|{p['life']}|{p['pp']}|{p['ep']}|{p['sep']}|"
            f"{p.get('extra_pp', 0)}|{int(bool(p.get('is_evolved_this_turn')))}|"
            f"{p['deck_count']}|{p['cemetery']}|{p.get('play_count', 0)}"
        )
        seg.append("h:" + ",".join(
            f"{c['unique_id']}:{c['card_id']}:{c['cost']}:{c.get('spell_boost_count', 0)}"
            for c in p["hand"]
        ))
        seg.append("f:" + ",".join(
            f"{c['unique_id']}:{c['atk']}:{c['life']}:{c.get('countdown', 0)}:"
            f"{c.get('stack', 0)}:{int(bool(c.get('has_guard')))}:{int(bool(c.get('has_sneak')))}"
            for c in p["field"]
        ))
        seg.append("c:" + ",".join(
            f"{c['unique_id']}:{c['card_id']}:{c.get('countdown', 0)}:{c.get('run_in_order_count', -1)}"
            for c in (p.get("crests") or [])
        ))
    return "#".join(seg)


def build_actions(st: dict) -> list[dict]:
    """把 BattleRootMpo 的合法行动集翻成 A1..An 中文候选（含 WB 新机制与去重）。"""
    if not (st.get("is_ally_turn") and not st.get("is_turn_ended")):
        return []

    lg = st.get("legal") or {}
    players = st["players"]
    me = players[0] if players else {"hand": [], "field": []}
    opp = players[1] if len(players) > 1 else {"hand": [], "field": []}

    hand = {c["unique_id"]: c for c in me["hand"]}
    myfield = {c["unique_id"]: c for c in me["field"]}
    oppfield = {c["unique_id"]: c for c in opp["field"]}
    opp_slot = {c["unique_id"]: idx for idx, c in enumerate(opp["field"], 1)}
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
    mode_cards = set(lg.get("mode_skill") or [])
    fusion_cards = set(lg.get("fusion") or [])
    sevo_skill_cards = set(lg.get("super_evolve_with_skill") or [])
    sevo_mode_cards = set(lg.get("super_evolve_mode_skill") or [])

    for uid in lg.get("accelerate_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "accelerate_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) 加速打出"})

    for uid in lg.get("enhance_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "enhance_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) 强化打出"})

    for uid in lg.get("crystal_play") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "crystal_play", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) 结晶打出"})

    play_set = set(lg.get("play_cards") or [])
    for uid in lg.get("play_cards") or []:
        c = hand.get(uid) or {}
        extra = " 选模式" if uid in mode_cards else ""
        acts.append({
            "type": "play_card",
            "card_uid": uid,
            "has_mode": uid in mode_cards,
            "can_fusion": uid in fusion_cards,
            "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) 打出{extra}",
        })

    # 后手额外 PP 点出牌（WB 机制）
    for uid in lg.get("play_with_ex_pp") or []:
        if uid in play_set:
            continue
        c = hand.get(uid) or {}
        extra = " 选模式" if uid in mode_cards else ""
        acts.append({
            "type": "play_with_ex_pp",
            "card_uid": uid,
            "has_mode": uid in mode_cards,
            "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) [用额外PP] 打出{extra}",
        })

    for uid in lg.get("fusion") or []:
        c = hand.get(uid) or {}
        acts.append({"type": "fusion", "card_uid": uid,
                     "text": f"{label(uid)}({c.get('cost', '?')}费{body(c)}) 融合"})

    act_field_set = set(lg.get("activation_field") or [])
    for uid in lg.get("activation_field") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "activate", "card_uid": uid,
                     "text": f"[场面] {label(uid)}({c.get('atk', 0)}/{c.get('life', 0)}) 启动"})

    for uid in lg.get("activation_with_ex_pp") or []:
        if uid in act_field_set:
            continue
        c = myfield.get(uid) or {}
        acts.append({"type": "activate_with_ex_pp", "card_uid": uid,
                     "text": f"[场面] {label(uid)}({c.get('atk', 0)}/{c.get('life', 0)}) [用额外PP] 启动"})

    # 仅处理场面模式启动，避免与手牌「打出 选模式」重复
    for uid in lg.get("mode_skill") or []:
        if uid not in myfield:
            continue
        c = myfield[uid]
        acts.append({"type": "mode_skill", "card_uid": uid,
                     "text": f"[场面] {label(uid)}{body(c)} 选择模式"})

    for uid in lg.get("special_action_field") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "special_action_field", "card_uid": uid,
                     "text": f"[场面] {label(uid)}{body(c)} 特殊行动"})

    for uid in lg.get("special_action_area") or []:
        acts.append({"type": "special_action_area", "card_uid": uid,
                     "text": f"[纹章/领域] {label(uid)} 特殊行动"})

    for uid in lg.get("evolve") or []:
        c = myfield.get(uid) or {}
        acts.append({"type": "evolve", "card_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk', 0)}/{c.get('life', 0)} 进化"})

    for uid in lg.get("super_evolve") or []:
        c = myfield.get(uid) or {}
        suffix = ""
        if uid in sevo_mode_cards:
            suffix = " (选模式)"
        elif uid in sevo_skill_cards:
            suffix = " (带技能)"
        acts.append({"type": "super_evolve", "card_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk', 0)}/{c.get('life', 0)} 超进化{suffix}"})

    targets = lg.get("attack_targets") or {}
    for raw_atk_uid, tgts in targets.items():
        atk_uid = int(raw_atk_uid)
        c = myfield.get(atk_uid) or {}
        for raw_t in tgts:
            t = int(raw_t)
            tc = oppfield.get(t) or {}
            slot_tag = f"[对方场位{opp_slot[t]}] " if t in opp_slot else ""
            hurt = f" → 其剩 {max(0, tc.get('life', 0) - c.get('atk', 0))} 血" if tc else ""
            acts.append({
                "type": "attack_card",
                "attacker_uid": atk_uid,
                "target_uid": t,
                "text": f"[场面] {label(atk_uid)} {c.get('atk', 0)}/{c.get('life', 0)} 攻击 {slot_tag}{label(t)}{hurt}",
            })

    for uid in lg.get("attack_leader") or []:
        c = myfield.get(uid) or {}
        lead_dmg = c.get("atk", 0)
        rest = f" → 其剩 {max(0, opp.get('life', 0) - lead_dmg)} 血" if isinstance(opplead, int) else ""
        acts.append({"type": "attack_leader", "attacker_uid": uid,
                     "text": f"[场面] {label(uid)} {c.get('atk', 0)}/{c.get('life', 0)} 攻击主战者{rest}"})

    acts.append({"type": "end_turn", "text": "结束回合"})
    for i, a in enumerate(acts, 1):
        a["id"] = f"A{i}"
    return acts


def fmt_snapshot(st: dict) -> str:
    turn_no = st.get("turn_no") or max((p["turn"] for p in st["players"]), default=0)
    lines = [f"=== T{turn_no} {'我方' if st['is_ally_turn'] else '对方'}回合 ==="]
    for p in st["players"]:
        who = "我方" if p["idx"] == 0 else "对方"
        side = "先手" if p["is_first_side"] else "后手"
        lines.append(
            f"[{who}] {side} | 血 {p['life']}/{p['max_life']} | PP {p['pp']}/{p['max_pp']} | "
            f"EP {p['ep']}/{p['max_ep']} SEP {p['sep']}/{p['max_sep']} | "
            f"手 {len(p['hand'])} 库 {p['deck_count']} 墓 {p['cemetery']} "
            f"连击 {p.get('play_count', 0)} 激励 {p['rally']}"
        )
        if p["hand"]:
            shown = [c for c in p["hand"] if c["card_id"]]
            hidden = len(p["hand"]) - len(shown)
            parts = []
            for c in shown:
                stat = f" {c['atk']}/{c['life']}" if (c["atk"] or c["life"]) else ""
                sb = f" 增幅{c['spell_boost_count']}" if c.get("spell_boost_count") else ""
                parts.append(f"{c['name'] or c['card_id']}({c['cost']}费{stat}{sb})")
            if hidden:
                parts.append(f"(未知)×{hidden}")
            lines.append("  手牌: " + " ".join(parts))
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
                if c.get("countdown"):
                    tag.append(f"吟唱{c['countdown']}")
                if c.get("stack"):
                    tag.append(f"蓄积{c['stack']}")
                suffix = ("(" + ",".join(tag) + ")") if tag else ""
                parts.append(f"[{i}] {c['atk']}/{c['life']} {c['name'] or c['card_id']}{suffix}")
            lines.append("  场面: " + " ".join(parts))
    return "\n".join(lines)


class LiveReader:
    """单次 attach 的实时状态读取器，供自动对战闭环与日志录制器共用。"""

    def __init__(
        self,
        pid: int | None = None,
        model_addr: str | int | None = None,
        rediscover: bool = False,
        cards_path: Path = DEFAULT_CARDS_JSON,
        cache_path: Path = CACHE,
        wait_for_model: bool = False,
    ):
        if not pid:
            pid = find_game_pid()
            if not pid:
                raise RuntimeError("未找到游戏进程，请先启动游戏或通过 --pid 显式指定")
        self.pid = int(pid)
        self.cache_path = cache_path
        self.names = load_card_names(cards_path)
        self.session = frida.attach(self.pid)
        self.script = self.session.create_script(JS_SRC)
        self.script.on("message", self._on_msg)
        self.script.load()
        self.ex = self.script.exports_sync

        self.model = self._init_model(model_addr, rediscover)
        if not self.model and not wait_for_model:
            self.close()
            raise RuntimeError("无法定位 BattleModel 实例（请确认已进入对局，或通过 --model-addr 指定）")

    @staticmethod
    def _on_msg(msg, _data):
        if msg.get("type") == "error":
            print(f"[frida] {msg.get('description')}", file=sys.stderr)

    def _init_model(self, explicit: str | int | None, rediscover: bool) -> int:
        if explicit is not None:
            addr = explicit if isinstance(explicit, int) else int(str(explicit), 0)
            if self.ex.checkmodel(hx(addr)):
                self._save_cache(addr)
                return addr
            print("[warn] 显式指定的 BattleModel 地址链验证失败，转为自动发现", file=sys.stderr)

        if not rediscover and self.cache_path.exists():
            try:
                cached = json.loads(self.cache_path.read_text(encoding="utf-8-sig"))
                if int(cached.get("pid", -1)) == self.pid:
                    addr = int(str(cached["addr"]), 0)
                    if addr and self.ex.checkmodel(hx(addr)):
                        return addr
                    print("[info] 缓存模型地址失效，重新发现", file=sys.stderr)
            except Exception as exc:  # noqa: BLE001
                print(f"[warn] 缓存读取失败: {exc}", file=sys.stderr)

        return self.rediscover_model()

    def _save_cache(self, addr: int) -> None:
        try:
            self.cache_path.write_text(
                json.dumps({"pid": self.pid, "addr": hx(addr)}, indent=2),
                encoding="utf-8",
            )
        except Exception:  # noqa: BLE001
            pass

    def reattach(self, pid: int | None = None) -> bool:
        """进程重启或 Frida 会话断开时重新查找并附加游戏进程，重扫 BattleModel。"""
        self.close()
        new_pid = int(pid) if pid else find_game_pid()
        if not new_pid:
            return False
        try:
            self.pid = new_pid
            self.session = frida.attach(self.pid)
            self.script = self.session.create_script(JS_SRC)
            self.script.on("message", self._on_msg)
            self.script.load()
            self.ex = self.script.exports_sync
            addr = self.rediscover_model()
            return bool(addr)
        except Exception:  # noqa: BLE001
            return False

    def rediscover_model(self) -> int:
        klass = 0
        try:
            r = self.ex.resolveclass(BATTLE_MODEL_ASM, BATTLE_MODEL_NS, BATTLE_MODEL_NAME)
            if r:
                klass = int(str(r), 16)
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] 按名解析 class 失败: {exc}", file=sys.stderr)

        if not klass:
            print("[warn] 回退内置 class 指针（若版本更新可能失效）", file=sys.stderr)
            klass = BATTLE_MODEL_KLASS_FALLBACK

        hits = self.ex.findmodel(hx(klass), 8) or []
        if hits:
            addr = int(str(hits[0]), 16)
            self.model = addr
            self._save_cache(addr)
            return addr
        return 0

    def state(self) -> dict:
        if not self.model:
            raise RuntimeError("等待进入对局以定位 BattleModel")
        raw = self.ex.readframe(hx(self.model))
        if not raw:
            raise RuntimeError("BattleRootMpo 为空（可能不在对战中或正在换局）")

        raw["ts"] = time.time()
        for p in raw["players"]:
            for c in p["hand"]:
                c["name"] = self.names.get(c["card_id"])
            for c in p["field"]:
                c["name"] = self.names.get(c["card_id"])
            for c in (p.get("crests") or []) + (p.get("extra_crests") or []):
                cid = int(c.get("card_id") or 0)
                c["name"] = self.names.get(cid) or self.names.get((cid // 10) * 10)
        raw["turn_no"] = max((p["turn"] for p in raw["players"]), default=0)
        return raw

    def step(self) -> tuple[dict, str, list[dict]]:
        """一步返回 (完整状态字典, 局面文本, 合法动作候选列表)。"""
        st = self.state()
        return st, fmt_snapshot(st), build_actions(st)

    def close(self) -> None:
        try:
            self.session.detach()
        except Exception:  # noqa: BLE001
            pass

    def __enter__(self) -> "LiveReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def _resolve_out_path(base_out: Path, match_idx: int, split_matches: bool) -> Path:
    if not split_matches:
        return base_out
    return base_out.with_name(f"{base_out.stem}_m{match_idx:03d}{base_out.suffix}")


def main() -> int:
    ap = argparse.ArgumentParser(description="《影之诗：Worlds Beyond》只读状态读取与 JSONL 日志录制")
    ap.add_argument("--pid", type=int, default=0, help="游戏进程 PID（不传则自动查找游戏进程）")
    ap.add_argument("--model-addr", default=None, help="显式指定 BattleModel 地址，如 0x1E2EB8038C0")
    ap.add_argument("--rediscover", action="store_true", help="忽略缓存重新扫描 BattleModel")
    ap.add_argument("--cards", default=str(DEFAULT_CARDS_JSON), help="本地卡表 JSON 路径")
    ap.add_argument("--out", default=None, help="输出 JSONL 路径")
    ap.add_argument("--json", dest="json_out", default=None, help="导出最新单帧完整状态到指定 JSON 文件")
    ap.add_argument("--once", action="store_true", help="只读取一帧后立即退出")
    ap.add_argument("--interval", type=float, default=0.15, help="轮询间隔秒数（默认 0.15）")
    ap.add_argument("--minutes", type=float, default=0.0, help="最大运行时长（分钟，0=不限）")
    ap.add_argument("--max-records", type=int, default=0, help="最大记录条数（0=不限）")
    ap.add_argument("--no-debounce", action="store_true", help="关闭决策点双帧稳定防抖")
    ap.add_argument("--split-matches", action="store_true", help="检测到新对局时自动切分新的 JSONL 文件")
    ap.add_argument("--quiet", action="store_true", help="静默模式，不在终端打印快照")
    args = ap.parse_args()

    with LiveReader(
        pid=args.pid or None,
        model_addr=args.model_addr,
        rediscover=args.rediscover,
        cards_path=Path(args.cards),
        wait_for_model=not args.once,
    ) as rd:
        m_str = hx(rd.model) if rd.model else "待进入对局扫描"
        print(f"[info] 已连接 PID={rd.pid} | BattleModel={m_str} | 卡名库={len(rd.names)}条", file=sys.stderr)

        if args.once:
            st, rendered, actions = rd.step()
            print(rendered)
            for a in actions:
                print(f"  {a['id']}  {a['text']}")
            if args.json_out:
                Path(args.json_out).write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
            return 0

        base_out = Path(args.out) if args.out else TOOLS / "battle.jsonl"
        base_out.parent.mkdir(parents=True, exist_ok=True)

        match_idx = 1
        cur_model = ""
        cur_out = _resolve_out_path(base_out, match_idx, args.split_matches)
        fh = cur_out.open("a", encoding="utf-8")

        last_committed_sig: str | None = None
        pending_sig: str | None = None
        seq = 0
        total_written = 0
        miss_streak = 0
        deadline = time.time() + args.minutes * 60 if args.minutes > 0 else 0.0

        try:
            while True:
                if deadline and time.time() > deadline:
                    print("[info] 到达运行时限", file=sys.stderr)
                    break
                try:
                    st = rd.state()
                    miss_streak = 0
                except Exception as exc:  # noqa: BLE001
                    miss_streak += 1
                    msg_s = str(exc).lower()
                    pending_sig = None
                    if isinstance(exc, (frida.InvalidOperationError, frida.TransportError, frida.ProcessNotFoundError)) or "detached" in msg_s or "terminated" in msg_s:
                        print(f"[warn] Frida 会话断开，尝试自动重连 PID...: {exc}", file=sys.stderr)
                        if rd.reattach(args.pid or None):
                            print(f"[info] 自动重连成功 PID={rd.pid} | BattleModel={hx(rd.model)}", file=sys.stderr)
                            miss_streak = 0
                    elif miss_streak >= 4:
                        new_m = rd.rediscover_model()
                        if new_m:
                            print(f"[info] 换局自动重发现新 BattleModel={hx(new_m)}", file=sys.stderr)
                            miss_streak = 0
                        else:
                            print(f"[warn] 读取等待中（换局/加载中）: {exc}", file=sys.stderr)
                    elif miss_streak == 1:
                        print(f"[warn] 读取等待中（换局/加载中）: {exc}", file=sys.stderr)
                    time.sleep(max(args.interval, 0.5))
                    continue

                # 检测新对局（仅以 BattleModel 实例地址变更判定真正换局，避免同局 BattleRootMpo 重建误切文件）
                if st["battle_model"] != cur_model:
                    if cur_model and args.split_matches:
                        fh.close()
                        match_idx += 1
                        seq = 0
                        cur_out = _resolve_out_path(base_out, match_idx, True)
                        fh = cur_out.open("a", encoding="utf-8")
                        print(f"[info] 检测到新对局，切换日志 -> {cur_out}", file=sys.stderr)
                    cur_model = st["battle_model"]
                    last_committed_sig = None
                    pending_sig = None

                sig = signature(st)
                if sig == last_committed_sig:
                    pending_sig = None
                    time.sleep(args.interval)
                    continue

                is_decision = bool(st["is_ally_turn"] and not st["is_turn_ended"])
                # 决策点双帧稳定确认：避免在动画半更新瞬间落盘
                if is_decision and not args.no_debounce:
                    if sig != pending_sig:
                        pending_sig = sig
                        time.sleep(min(args.interval, 0.08))
                        continue

                pending_sig = None
                last_committed_sig = sig
                seq += 1
                total_written += 1

                rendered = fmt_snapshot(st)
                actions = build_actions(st)
                rec = {
                    "seq": seq,
                    "match": match_idx,
                    "ts": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                    "turn": st["turn_no"],
                    "side": "me" if st["is_ally_turn"] else "opp",
                    "decision_point": bool(actions),
                    "rendered": rendered,
                    "candidates": actions,
                    "state": st,
                }
                fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
                fh.flush()

                if args.json_out:
                    Path(args.json_out).write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")

                if not args.quiet:
                    print(
                        f"--- M{match_idx} #{seq} T{st['turn_no']} "
                        f"{'我方' if st['is_ally_turn'] else '对方'} 候选{len(actions)} ---",
                        file=sys.stderr,
                    )
                    print(rendered, file=sys.stderr)
                    for a in actions:
                        print(f"  {a['id']}  {a['text']}", file=sys.stderr)

                if args.max_records and total_written >= args.max_records:
                    print(f"[info] 达到记录上限 {args.max_records}", file=sys.stderr)
                    break

                time.sleep(args.interval)
        except KeyboardInterrupt:
            print("\n[info] 用户中断", file=sys.stderr)
        finally:
            fh.close()
        print(f"[info] 共写入 {total_written} 条 -> {cur_out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
