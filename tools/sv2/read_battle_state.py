"""影之诗2（Worlds Beyond）实时战斗状态读取器 —— 只读。

链路（全部 ReadProcessMemory，不写、不注入、不 hook）：
  BattleModel +0x30 -> R3.ReactiveProperty<BattleRootMpo> +0x20 -> BattleRootMpo
  BattleRootMpo +0x10 -> BattleStatePlayerMpo[2]
    +0x10 HandCards  -> BattleHandCardMpo[]
    +0x18 FieldCards -> BattleFieldCardMpo[]

用法：
  python read_battle_state.py --pid 11600                 # 用缓存的 BattleModel 地址
  python read_battle_state.py --pid 11600 --rediscover    # 重新扫描 BattleModel
  python read_battle_state.py --pid 11600 --json out.json
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import frida

TOOLS = Path(__file__).resolve().parent
CACHE = TOOLS / "_battle_model_addr.json"
CARDS_JSON = Path(r"E:\dswork\cardbot\data\cards\sv-cards.json")

BATTLE_MODEL_ASM = "Presentation.dll"
BATTLE_MODEL_NS = "Wizard2.Presentation.Battle"
BATTLE_MODEL_NAME = "BattleModel"

# 上一次会话观测到的类指针。现在仅作为「按名解析失败」时的兜底，正常路径不走这里。
BATTLE_MODEL_KLASS = 0x01E0E180DB90

# BattleModel 字段
OFF_MODEL_ROOT = 0x30          # R3.ReactiveProperty<BattleRootMpo>
OFF_RXPROP_VALUE = 0x20        # ReactiveProperty.currentValue

# BattleRootMpo 字段
OFF_ROOT_PLAYERS = 0x10
OFF_ROOT_IS_ALLY_TURN = 0x18
OFF_ROOT_IS_TURN_ENDED = 0xC0
OFF_ROOT_CAN_PLAY = 0x20

# BattleStatePlayerMpo 字段
P = {
    "hand": 0x10, "field": 0x18,
    "deck_count": 0x20, "life": 0x24, "max_life": 0x28,
    "unique_id": 0x2C, "pp": 0x30, "max_pp": 0x34, "turn": 0x38,
    "ep": 0x3C, "max_ep": 0x40, "sep": 0x44, "max_sep": 0x48,
    "cemetery": 0x58, "rally": 0x60,
    "evolve_turn": 0x64, "super_evolve_turn": 0x68,
    "total_damage": 0x94, "is_first_side": 0x98,
    "is_kakusei": 0xB8, "play_count": 0xBC, "evolve_count": 0xD0,
    # 本局打出过的卡牌 ID 列表。X（增幅次数）和卡组推断的数据源。
    # 偏移待实局验证：读出非空且元素都是合法卡 ID 才算通过。
    "played_cards": 0x70,
}

# BattleHandCardMpo
H = {
    "unique_id": 0x10, "card_id": 0x14, "cost": 0x18, "atk": 0x1C,
    "life": 0x20, "card_type": 0x24,
    # SpellBoostCount / CanEnhance 相邻，0x84 已被 can_enhance 验证过，
    # 所以 0x80 就是增幅次数。0x30 那里不是幅度，别再用。
    "spell_boost": 0x80, "can_enhance": 0x84,
}

# BattleFieldCardMpo
F = {
    "unique_id": 0x10, "card_id": 0x14, "cost": 0x18, "atk": 0x1C,
    "life": 0x20, "max_life": 0x24, "card_type": 0x28,
    "countdown": 0x38, "stack": 0x3C, "evolve_state": 0x40,
    "has_drain": 0x44, "has_guard": 0x45, "has_sneak": 0x46,
    "has_killer": 0x47, "has_cant_be_attacked": 0x48,
    "has_cant_select": 0x49, "has_last_word": 0x4A,
    "is_earth_sigil": 0x4B, "has_activation": 0x57,
    "has_cant_attack": 0x55, "attack_limit": 0x98,
}

JS_SRC = r"""
const GA = Process.getModuleByName('GameAssembly.dll');

// il2cpp 的按名查找入口。这里只用非侵入的元数据查询，不碰任何游戏数据。
// 注意：必须逐个 try，任何一个导出缺失都不能让整个脚本挂掉，否则连 readbytes 都没了。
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

function hexOf(addr, n) {
  try {
    const p = ptr(addr);
    const buf = p.readByteArray(n);
    if (buf === null) return null;
    const u8 = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < u8.length; i++) {
      s += u8[i].toString(16).padStart(2, '0');
    }
    return s;
  } catch (e) { return null; }
}

rpc.exports = {
  readbytes: function (addr, n) { return hexOf(addr, n); },
  // 按「程序集 + 命名空间 + 类名」查 Il2CppClass*，避免硬编码指针跨会话失效
  resolveclass: function (asmName, ns, name) {
    if (!IL2CPP_OK) return null;
    try {
      const domain = domain_get();
      if (domain.isNull()) return null;
      let img = null;
      const a = asm_open(domain, Memory.allocUtf8String(asmName));
      if (!a.isNull()) img = asm_get_image(a);
      if (img === null || img.isNull()) {
        // 回退：遍历所有程序集，按 image 名匹配（含/不含扩展名都接受）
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
  // 动态取一个可扫描的 rw- 区列表，用于不依赖固定堆地址的实例发现
  heapranges: function (minBytes) {
    const out = [];
    for (const r of Process.enumerateRanges('rw-')) {
      if (r.size >= minBytes) out.push([r.base.toString(), r.size]);
    }
    return out;
  },
  // 扫描堆区寻找 klass 指针，返回命中的对象地址（hex 字符串数组）
  //
  // needle 必须是【klass 指针值本身】的小端 8 字节。曾经这里写成
  // kp.readByteArray(8)，那是把 klass 指向的内容（Il2CppClass 的 image 字段）当模式，
  // 结果只会命中别的类结构的 +0x00，永远找不到实例。
  findklass: function (klassHex, minHex, maxHex, maxHits) {
    let h = klassHex.toLowerCase().replace(/^0x/, '');
    h = h.padStart(16, '0');
    const parts = [];
    for (let i = 7; i >= 0; i--) parts.push(h.substr(i * 2, 2));
    const pattern = parts.join(' ');
    const minB = ptr(minHex);
    const maxB = ptr(maxHex);
    const out = [];
    for (const r of Process.enumerateRanges('rw-')) {
      let start = r.base;
      let end = r.base.add(r.size);
      if (start.compare(maxB) >= 0) continue;
      if (end.compare(minB) <= 0) continue;
      if (start.compare(minB) < 0) start = minB;
      if (end.compare(maxB) > 0) end = maxB;
      const size = end.sub(start).toInt32();
      if (size <= 0) continue;
      let hits;
      try { hits = Memory.scanSync(start, size, pattern); } catch (e) { continue; }
      for (const m of hits) {
        out.push(m.address.toString());
        if (out.length >= maxHits) return out;
      }
    }
    return out;
  },
  // 找 BattleModel 实例：扫描命中后就地验链 Object→+0x30 ReactiveProperty
  // →+0x20 BattleRootMpo →+0x10 Players 数组长度==2。验证放在 JS 侧，
  // 避免每个候选都走一次 RPC（否则上百个候选能把一次对局开局拖到 20 秒以上）。
  findmodel: function (klassHex, minHex, maxHex, maxHits) {
    let h = klassHex.toLowerCase().replace(/^0x/, '');
    h = h.padStart(16, '0');
    const parts = [];
    for (let i = 7; i >= 0; i--) parts.push(h.substr(i * 2, 2));
    const pattern = parts.join(' ');
    const minB = ptr(minHex);
    const maxB = ptr(maxHex);
    const out = [];
    for (const r of Process.enumerateRanges('rw-')) {
      let start = r.base;
      let end = r.base.add(r.size);
      if (start.compare(maxB) >= 0) continue;
      if (end.compare(minB) <= 0) continue;
      if (start.compare(minB) < 0) start = minB;
      if (end.compare(maxB) > 0) end = maxB;
      const size = end.sub(start).toInt32();
      if (size <= 0) continue;
      let hits;
      try { hits = Memory.scanSync(start, size, pattern); } catch (e) { continue; }
      for (const m of hits) {
        const a = m.address;
        let ok = false;
        try {
          const rx = a.add(0x30).readPointer();
          if (!rx.isNull()) {
            const root = rx.add(0x20).readPointer();
            if (!root.isNull()) {
              const arr = root.add(0x10).readPointer();
              if (!arr.isNull() && arr.add(0x18).readU32() === 2) ok = true;
            }
          }
        } catch (e) { ok = false; }
        if (!ok) continue;
        out.push(a.toString());
        if (out.length >= maxHits) return out;
      }
    }
    return out;
  },
};
"""


def hx(v: int) -> str:
    return f"0x{v:X}"


class Mem:
    def __init__(self, pid: int):
        self.session = frida.attach(pid)
        self.script = self.session.create_script(JS_SRC)
        self.script.on("message", self._on_msg)
        self.script.load()
        self.ex = self.script.exports_sync

    @staticmethod
    def _on_msg(msg, data):
        if msg.get("type") == "error":
            print(f"[frida] {msg.get('description')}", file=sys.stderr)

    def close(self):
        try:
            self.session.detach()
        except Exception:
            pass

    def raw(self, addr: int, n: int) -> bytes | None:
        h = self.ex.readbytes(hx(addr), n)
        return bytes.fromhex(h) if h else None

    def u32(self, addr: int) -> int:
        b = self.raw(addr, 4)
        return int.from_bytes(b, "little") if b else 0

    def i32(self, addr: int) -> int:
        b = self.raw(addr, 4)
        return int.from_bytes(b, "little", signed=True) if b else 0

    def u8(self, addr: int) -> int:
        b = self.raw(addr, 1)
        return b[0] if b else 0

    def ptr(self, addr: int) -> int:
        b = self.raw(addr, 8)
        return int.from_bytes(b, "little") if b else 0

    def arr_ptrs(self, addr: int, cap: int = 64) -> list[int]:
        if not addr:
            return []
        n = self.u32(addr + 0x18)
        n = min(n, cap)
        out = []
        for i in range(n):
            p = self.ptr(addr + 0x20 + 8 * i)
            if p:
                out.append(p)
        return out

    def uidset(self, addr: int, cap: int = 64) -> list[int]:
        """HashSet<BattleCardUniqueId> 只读解码。

        布局（实测）：+0x10 _buckets / +0x18 _entries / +0x20 _count /
        +0x28 _freeList(=-1) / +0x30 _comparer
        Entry = {int hashCode; int next; int _key} 共 12 字节；空槽 hashCode 为 0 或 -1。
        """
        if not addr:
            return []
        entries = self.ptr(addr + 0x18)
        if not entries:
            return []
        cap_n = self.u32(entries + 0x18)
        count = self.u32(addr + 0x20)
        if not (0 < cap_n <= 4096) or count == 0 or count > cap_n:
            return []
        out: list[int] = []
        for i in range(cap_n):
            e = entries + 0x20 + i * 12
            h = self.i32(e)
            if h in (0, -1):
                continue
            v = self.u32(e + 8)
            if v:
                out.append(v)
        return out[:cap]

    def uidict(self, addr: int, cap: int = 64) -> dict[int, list[int]]:
        """Dictionary<BattleCardUniqueId, HashSet<BattleCardUniqueId>> 只读解码。

        实测布局：+0x10 _buckets / +0x18 _entries / +0x20 _count
        Entry = {int hashCode; int next; int key; int pad; void* value} 共 24 字节。
        """
        out: dict[int, list[int]] = {}
        if not addr:
            return out
        entries = self.ptr(addr + 0x18)
        if not entries:
            return out
        cap_n = self.u32(entries + 0x18)
        count = self.u32(addr + 0x20)
        if not (0 < cap_n <= 4096) or count == 0 or count > cap_n:
            return out
        for i in range(cap_n):
            e = entries + 0x20 + i * 24
            if self.i32(e) in (0, -1):
                continue
            key = self.u32(e + 8)
            val = self.ptr(e + 16)
            if key:
                out[key] = self.uidset(val, cap) if val else []
        return out

    def int_list(self, addr: int, cap: int = 128) -> list[int]:
        """只读解码 int 列表/集合，兼容几种 il2cpp 布局。

        A) T[]:        长度 @+0x18，元素 @+0x20（4 字节步进）
        B) List<int>:  _items @+0x10 → 解引用后按 A 读
        C) HashSet:    交给 uidset

        用「元素看起来像卡牌 ID」自校验，避免把无关键解成一堆数字。
        空列表和错误布局区分不了，此时返回 []（对调用方无害）。
        """
        if not addr:
            return []

        def from_array(base: int) -> list[int] | None:
            if not base:
                return None
            n = self.u32(base + 0x18)
            if not (0 <= n <= cap):
                return None
            vals = [self.i32(base + 0x20 + 4 * i) for i in range(n)]
            if n and not all(_looks_like_card_id(v) for v in vals):
                return None
            return vals

        vals = from_array(addr)
        if vals is not None:
            return vals
        vals = from_array(self.ptr(addr + 0x10))
        if vals is not None:
            return vals
        return self.uidset(addr, cap)


def _looks_like_card_id(v: int) -> bool:
    """影之诗卡牌 ID 是 8 位数（如 10834110 / 90034350）。用来给裸内存解码做自校验。"""
    return 1_000_000 <= v <= 99_999_999


def load_card_names() -> dict[int, str]:
    try:
        data = json.loads(CARDS_JSON.read_text(encoding="utf-8-sig"))
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] 卡库读取失败: {exc}", file=sys.stderr)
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
        # 游戏 BattleCardMpo.CardId 下发的是 starterCard(86xxxxxxxx) 变体号
        s = c.get("starterCard")
        if isinstance(s, str) and s.strip().isdigit():
            s = int(s)
        if isinstance(s, int) and s > 0 and nm:
            starters[s] = cid
    for sid, base_cid in starters.items():
        if sid not in names and base_cid in names:
            names[sid] = names[base_cid]
    return names


def resolve_battle_model_klass(mem: Mem) -> int:
    """按「程序集+命名空间+类名」查 Il2CppClass*。跨会话稳定，0 表示失败。"""
    try:
        r = mem.ex.resolveclass(BATTLE_MODEL_ASM, BATTLE_MODEL_NS, BATTLE_MODEL_NAME)
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] resolveclass 调用失败: {exc}", file=sys.stderr)
        return 0
    if not r:
        return 0
    try:
        return int(str(r), 16)
    except ValueError:
        return 0


def _looks_like_model(mem: Mem, a: int) -> bool:
    """用 BattleModel._battleRoot → ReactiveProperty → BattleRootMpo 这条链验真。"""
    rx = mem.ptr(a + OFF_MODEL_ROOT)
    if not rx:
        return False
    val = mem.ptr(rx + OFF_RXPROP_VALUE)
    if not val:
        return False
    players = mem.ptr(val + OFF_ROOT_PLAYERS)
    if not players:
        return False
    try:
        return mem.u32(players + 0x18) == 2  # Il2CppArray 长度必须是 2 个玩家
    except Exception:  # noqa: BLE001
        return False


def discover_model(mem: Mem, klass: int = 0) -> int:
    """找 BattleModel 实例，不依赖任何固定的堆地址。

    路径：按名取 class 指针 → 在大块 rw- 区里匹配「首字段 == 该 class 指针」
    的对象 → 用 BattleRootMpo 链验真。找不到返回 0。
    """
    if not klass:
        klass = resolve_battle_model_klass(mem)
    if not klass:
        print("[warn] 按名查 class 失败，回退内置指针（可能已过期）", file=sys.stderr)
        klass = BATTLE_MODEL_KLASS
    else:
        print(f"[info] BattleModel class = {hx(klass)}（按名解析）", file=sys.stderr)

    try:
        ranges = mem.ex.heapranges(1 << 20) or []
    except Exception as exc:  # noqa: BLE001
        print(f"[warn] 取 rw- 区失败: {exc}", file=sys.stderr)
        ranges = []

    for base_s, size in ranges:
        base = int(base_s, 16)
        try:
            finder = getattr(mem.ex, "findmodel", None)
            if finder is not None:
                hits = finder(hx(klass), hx(base), hx(base + int(size)), 8) or []
            else:
                hits = mem.ex.findklass(hx(klass), hx(base), hx(base + int(size)), 32) or []
        except Exception:  # noqa: BLE001
            continue
        for a_s in hits:
            a = int(a_s, 16)
            if _looks_like_model(mem, a):
                return a
    return 0


def read_state(mem: Mem, model: int, names: dict[int, str]) -> dict:
    rx = mem.ptr(model + OFF_MODEL_ROOT)
    root = mem.ptr(rx + OFF_RXPROP_VALUE) if rx else 0
    if not root:
        raise RuntimeError("BattleRootMpo 为空（可能不在对战中）")

    state: dict = {
        "ts": time.time(),
        "battle_model": hx(model),
        "battle_root": hx(root),
        "is_ally_turn": bool(mem.u8(root + OFF_ROOT_IS_ALLY_TURN)),
        "is_turn_ended": bool(mem.u8(root + OFF_ROOT_IS_TURN_ENDED)),
        "can_play_cards_set": hx(mem.ptr(root + OFF_ROOT_CAN_PLAY)),
        "players": [],
    }

    ppl = mem.arr_ptrs(mem.ptr(root + OFF_ROOT_PLAYERS))
    for idx, p in enumerate(ppl):
        pdata = {
            "idx": idx,
            "unique_id": mem.i32(p + P["unique_id"]),
            "life": mem.i32(p + P["life"]),
            "max_life": mem.i32(p + P["max_life"]),
            "pp": mem.i32(p + P["pp"]),
            "max_pp": mem.i32(p + P["max_pp"]),
            "ep": mem.i32(p + P["ep"]),
            "max_ep": mem.i32(p + P["max_ep"]),
            "sep": mem.i32(p + P["sep"]),
            "max_sep": mem.i32(p + P["max_sep"]),
            "turn": mem.i32(p + P["turn"]),
            "deck_count": mem.i32(p + P["deck_count"]),
            "cemetery": mem.i32(p + P["cemetery"]),
            "rally": mem.i32(p + P["rally"]),
            "total_damage": mem.i32(p + P["total_damage"]),
            "is_first_side": bool(mem.u8(p + P["is_first_side"])),
            "is_kakusei": bool(mem.u8(p + P["is_kakusei"])),
            "play_count": mem.i32(p + P["play_count"]),
            "evolve_count": mem.i32(p + P["evolve_count"]),
            "played_cards": mem.int_list(mem.ptr(p + P["played_cards"])),
            "hand": [],
            "field": [],
        }

        for h in mem.arr_ptrs(mem.ptr(p + P["hand"])):
            cid = mem.i32(h + H["card_id"])
            pdata["hand"].append({
                "unique_id": mem.i32(h + H["unique_id"]),
                "card_id": cid,
                "name": names.get(cid),
                "cost": mem.i32(h + H["cost"]),
                "atk": mem.i32(h + H["atk"]),
                "life": mem.i32(h + H["life"]),
                "card_type": mem.i32(h + H["card_type"]),
                "can_enhance": bool(mem.u8(h + H["can_enhance"])),
                "spell_boost_count": mem.i32(h + H["spell_boost"]),
            })

        for f in mem.arr_ptrs(mem.ptr(p + P["field"])):
            cid = mem.i32(f + F["card_id"])
            pdata["field"].append({
                "unique_id": mem.i32(f + F["unique_id"]),
                "card_id": cid,
                "name": names.get(cid),
                "cost": mem.i32(f + F["cost"]),
                "atk": mem.i32(f + F["atk"]),
                "life": mem.i32(f + F["life"]),
                "max_life": mem.i32(f + F["max_life"]),
                "card_type": mem.i32(f + F["card_type"]),
                "countdown": mem.i32(f + F["countdown"]),
                "stack": mem.i32(f + F["stack"]),
                "evolve_state": mem.i32(f + F["evolve_state"]),
                "has_drain": bool(mem.u8(f + F["has_drain"])),
                "has_guard": bool(mem.u8(f + F["has_guard"])),
                "has_sneak": bool(mem.u8(f + F["has_sneak"])),
                "has_killer": bool(mem.u8(f + F["has_killer"])),
                "has_last_word": bool(mem.u8(f + F["has_last_word"])),
                "is_earth_sigil": bool(mem.u8(f + F["is_earth_sigil"])),
                "has_activation": bool(mem.u8(f + F["has_activation"])),
                "has_cant_attack": bool(mem.u8(f + F["has_cant_attack"])),
            })

        state["players"].append(pdata)

    # 合法行动集：服务端已算好，直接解码即可，无需本地重推规则
    state["legal"] = {
        "play_cards": mem.uidset(mem.ptr(root + 0x20)),
        "attack_leader": mem.uidset(mem.ptr(root + 0x28)),
        "can_attack_field": mem.uidset(mem.ptr(root + 0x30)),
        "attack_targets": mem.uidict(mem.ptr(root + 0x38)),
        "evolve": mem.uidset(mem.ptr(root + 0x40)),
        "super_evolve": mem.uidset(mem.ptr(root + 0x48)),
        "enhance_play": mem.uidset(mem.ptr(root + 0x68)),
        "activation_field": mem.uidset(mem.ptr(root + 0x70)),
        "mode_skill": mem.uidset(mem.ptr(root + 0x78)),
        "super_evolve_mode_skill": mem.uidset(mem.ptr(root + 0x80)),
        "accelerate_play": mem.uidset(mem.ptr(root + 0x88)),
        "crystal_play": mem.uidset(mem.ptr(root + 0x90)),
        "fusion": mem.uidset(mem.ptr(root + 0x98)),
        "skill_effect_yellow": mem.uidset(mem.ptr(root + 0xA0)),
        "attacked": mem.uidset(mem.ptr(root + 0xB0)),
        "super_evolve_with_skill": mem.uidset(mem.ptr(root + 0xC8)),
        "play_with_ex_pp": mem.uidset(mem.ptr(root + 0xD0)),
        "activation_with_ex_pp": mem.uidset(mem.ptr(root + 0xD8)),
        "special_action_field": mem.uidset(mem.ptr(root + 0xE8)),
        "special_action_area": mem.uidset(mem.ptr(root + 0xF0)),
        "has_activation_field": bool(mem.u8(root + 0xA8)),
        "has_fusion_hand": bool(mem.u8(root + 0xE0)),
    }

    return state


def fmt(state: dict) -> str:
    lines = []
    ally_turn = "我方回合" if state["is_ally_turn"] else "对方回合"
    lines.append(f"=== {ally_turn} | 回合结束={state['is_turn_ended']} ===")
    for p in state["players"]:
        who = "我方" if p["idx"] == 0 else "对方"
        side = "先手" if p["is_first_side"] else "后手"
        lines.append(
            f"[{who}] 主战者 {p['life']}/{p['max_life']}  "
            f"PP {p['pp']}/{p['max_pp']}  EP {p['ep']}/{p['max_ep']}  "
            f"SEP {p['sep']}/{p['max_sep']}  牌库 {p['deck_count']}  "
            f"墓地 {p['cemetery']}  激励 {p['rally']}  ({side}, 第{p['turn']}回合)"
        )
        if p["played_cards"]:
            ids = " ".join(str(x) for x in p["played_cards"])
            lines.append(f"        已打出 {len(p['played_cards'])} 张: {ids}")
        if p["hand"]:
            shown = [c for c in p["hand"] if c["card_id"]]
            hidden = len(p["hand"]) - len(shown)
            parts = [f"{c['name'] or c['card_id']}({c['cost']})" for c in shown]
            if hidden:
                parts.append(f"(隐藏 ×{hidden})")
            lines.append(f"      手牌 {len(p['hand'])}: " + "  ".join(parts))
        if p["field"]:
            items = []
            for c in p["field"]:
                tag = []
                if c["has_guard"]:
                    tag.append("守护")
                if c["has_drain"]:
                    tag.append("虹吸")
                if c["has_killer"]:
                    tag.append("毁灭")
                if c["is_earth_sigil"]:
                    tag.append("土印")
                if c["countdown"] > 0:
                    tag.append(f"吟唱{c['countdown']}")
                if c["stack"] > 0:
                    tag.append(f"蓄积{c['stack']}")
                suffix = ("[" + "/".join(tag) + "]") if tag else ""
                items.append(f"{c['name'] or c['card_id']} {c['atk']}/{c['life']}{suffix}")
            lines.append(f"      场面 {len(p['field'])}: " + "  ".join(items))

    lg = state.get("legal") or {}
    nm: dict[int, str] = {}
    for p in state["players"]:
        for c in p["hand"] + p["field"]:
            if c["card_id"]:
                nm[c["unique_id"]] = c["name"] or str(c["card_id"])

    def lbl(uid: int) -> str:
        return nm.get(uid, f"uid{uid}")

    acts: list[str] = []
    for uid in lg.get("play_cards") or []:
        acts.append(f"出牌:{lbl(uid)}")
    for uid in lg.get("enhance_play") or []:
        acts.append(f"强化出牌:{lbl(uid)}")
    for uid in lg.get("accelerate_play") or []:
        acts.append(f"加速出牌:{lbl(uid)}")
    for uid in lg.get("activation_field") or []:
        acts.append(f"启动:{lbl(uid)}")
    for uid in lg.get("evolve") or []:
        acts.append(f"进化:{lbl(uid)}")
    for uid in lg.get("super_evolve") or []:
        acts.append(f"超进化:{lbl(uid)}")
    for uid in lg.get("mode_skill") or []:
        acts.append(f"模式技能:{lbl(uid)}")
    for uid in lg.get("fusion") or []:
        acts.append(f"融合:{lbl(uid)}")
    for atk, tgts in (lg.get("attack_targets") or {}).items():
        for t in tgts:
            acts.append(f"攻击:{lbl(atk)}→{lbl(t)}")
    for uid in lg.get("attack_leader") or []:
        acts.append(f"打脸:{lbl(uid)}")
    lines.append("      可执行: " + ("  ".join(acts) if acts else "(无)"))

    return "\n".join(lines)


class LiveReader:
    """保持一次 attach 的实时状态读取器，供闭环程序反复轮询用。

    attach 一次要向游戏注入 Frida agent，会造成 1~2 秒卡顿，所以闭环里不要
    每帧重连。用法：

        with LiveReader(pid=11600) as rd:
            st = rd.state()
    """

    def __init__(self, pid: int, model_addr: str | int | None = None,
                 rediscover: bool = False):
        self.names = load_card_names()
        self.pid = pid
        self.mem = Mem(pid)
        model = 0
        if model_addr is not None:
            model = model_addr if isinstance(model_addr, int) else int(str(model_addr), 16)
        elif not rediscover and CACHE.exists():
            try:
                cached = json.loads(CACHE.read_text(encoding="utf-8-sig"))
                # 进程号不同就说明游戏重启过，上一会话的实例地址必然失效
                if int(cached.get("pid", -1)) == pid:
                    model = int(cached["addr"], 16)
                else:
                    print("[info] 缓存的模型地址属于另一个进程，忽略并重新发现",
                          file=sys.stderr)
            except Exception as exc:  # noqa: BLE001
                print(f"[warn] 缓存地址不可用: {exc}", file=sys.stderr)
        if not model:
            model = discover_model(self.mem)
            if model:
                CACHE.write_text(json.dumps({"pid": pid, "addr": hx(model)}), encoding="utf-8")
                print(f"[info] BattleModel 实例 = {hx(model)}", file=sys.stderr)
        else:
            if not _looks_like_model(self.mem, model):
                print("[warn] 缓存的地址链验证失败，重新发现", file=sys.stderr)
                model = discover_model(self.mem)
                if model:
                    CACHE.write_text(json.dumps({"pid": pid, "addr": hx(model)}), encoding="utf-8")
        self.model = model

    def state(self) -> dict:
        return read_state(self.mem, self.model, self.names)

    def close(self) -> None:
        try:
            self.mem.close()
        except Exception:  # noqa: BLE001
            pass

    def __enter__(self) -> "LiveReader":
        return self

    def __exit__(self, *exc) -> None:
        self.close()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--rediscover", action="store_true")
    ap.add_argument("--model-addr", default=None,
                    help="直接指定 BattleModel 地址，如 0x1E2EB8038C0")
    ap.add_argument("--json", dest="json_out", default=None)
    ap.add_argument("--repeat", type=int, default=1)
    ap.add_argument("--interval", type=float, default=1.0)
    args = ap.parse_args()

    names = load_card_names()
    print(f"[info] 卡名库 {len(names)} 条", file=sys.stderr)

    model = 0
    if args.model_addr:
        model = int(args.model_addr, 16)
    elif not args.rediscover and CACHE.exists():
        try:
            model = int(json.loads(CACHE.read_text(encoding="utf-8-sig"))["addr"], 16)
        except Exception as exc:  # noqa: BLE001
            print(f"[warn] 缓存地址不可用: {exc}", file=sys.stderr)
            model = 0

    mem = Mem(args.pid)
    try:
        if not model:
            print("[info] 扫描 BattleModel 实例...", file=sys.stderr)
            t0 = time.time()
            model = discover_model(mem)
            print(f"[info] 扫描耗时 {time.time()-t0:.1f}s -> {hx(model)}", file=sys.stderr)
            if model:
                CACHE.write_text(json.dumps({"addr": hx(model)}), encoding="utf-8")

        print(f"[info] BattleModel = {hx(model)}", file=sys.stderr)
        for i in range(args.repeat):
            state = read_state(mem, model, names)
            print(fmt(state))
            if args.json_out:
                Path(args.json_out).write_text(
                    json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            if i + 1 < args.repeat:
                time.sleep(args.interval)
    finally:
        mem.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
