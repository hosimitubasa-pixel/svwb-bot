"""整回合搜索：枚举所有合法操作，模拟到回合结束，按场面评估挑最优打法。

和 damage_plan.py 的区别：那边只算「几张伤害牌怎么排」，这边连随从铺场、
攻击互换、进化、打脸一起模拟，最后看的是**回合结束时的场面**，不是单纯伤害。

规则假设（有错请直接指出，这些是我按影之诗常识定的，没有逐条实测）：
  - 普通进化 +2/+2 消耗 1 EP；超进化 +3/+3 消耗 1 SEP
  - **每回合只能主动进化一次**，进化与超进化共用这一次机会
  - 当回合入场的随从不能攻击，但自带疾驰/突进的入场当回合即可攻击
    （疾驰能打脸，突进只能打随从）
  - 进化/超进化给的是「突进」：当回合入场的随从进化后能立刻攻击随从，
    但**已经在场、本来就能打脸的随从，进化后依然能打脸**
  - 敌方有守护(guard)时，随从攻击只能指向守护
  - 必杀(killer)命中的随从直接死亡
  - 虹吸(drain)按造成的伤害回复自身生命（过量也回，受最大生命限制）
  - 攻击是同时结算：两边互相扣血
  - 带疾驰(storm)的随从任何时候都能打脸
  - **0 攻随从同样可以攻击**（打不出伤害，但仍能触发攻击相关效果）
  - 卡牌写明「可以攻击2次/3次」的随从，本回合能攻击多次，
    不受「一个随从每回合只能攻击一次」的限制
  - **只有主动进化才触发**该卡的效果：
    「进化时」普通进化与超进化都触发，「超进化时」只有超进化触发
不模拟：亡语、护符计时、土之印增减、抽牌、对方回合。

搜索策略：beam search。全排列会爆炸（15 个候选 × 深度 5 ≈ 76 万），
每层保留得分最高的若干状态，同时全程记住出现过的最优状态——
因为「打到一半就停手」本身也是合法选择。
"""

from __future__ import annotations

import re
import sys
from dataclasses import dataclass, replace
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import effects as E  # noqa: E402

EVOLVE_ATK, EVOLVE_LIFE = 2, 2
SUPER_ATK, SUPER_LIFE = 3, 3
EVOLVES_PER_TURN = 1   # 每回合只能主动进化一次，进化与超进化共用

# 主动进化时触发哪些追加效果标签：
#   「进化时」效果 —— 普通进化、超进化都触发
#   「超进化时」效果 —— 只有超进化触发
_EVO_TRIGGERS = {"evolve": ("ev",), "super_evolve": ("ev", "sev")}

# 场面评估权重。决策优先级（用户定的）：斩杀 > 清场 > 留场打脸；优势交换，尽量留场面。
WEIGHTS = {
    "lethal": 1e9,             # 立刻斩杀，最高优先
    "two_turn_lethal": 3000.0,  # 两回合内确定性斩杀，仅次于立刻斩杀
    "danger": 2500.0,          # 下回合会被反斩的惩罚（安全条件不满足就不许抢脸）
    "opp_life": -100.0,        # 敌方每点生命
    "me_life": 55.0,           # 我方每点生命
    "board_atk": 22.0,         # 我方随从攻击力合计（留场价值，权重高=优先留场面）
    "opp_board_atk": -20.0,    # 敌方随从攻击力合计（威胁）
    # 留场随从与手牌的存在价值：一只随从能挡刀、能换牌、下回合继续输出；
    # 一张手牌是后续回合的资源。原来 8/4 太低——「多留 1 只随从 + 多留 1 张手牌」
    # 只值 12 分（占总分 0.3%），不同思路的线路分差会被噪声淹没。
    "board_count": 40.0,       # 我方随从数量
    "hand": 25.0,              # 手牌数量
    "pp_left": 0.2,            # 剩余费用
    # 进化点：用户明确要求「需要进化才能解场、或进化能推进任务时不要省」。
    # 原来 150/220 的机会成本会让搜索宁可放着一只大怪不解也不肯进化；
    # 降到 80/120 后，解场收益（opp_board_atk + danger）通常就足够覆盖这个成本了。
    "ep": 80.0,
    "sep": 120.0,
    "opp_hand_dmg": 2.0,       # 敌方每张手牌估算的直接伤害，用来判断他下回合能不能斩我
    # 沉溺的实验体任务：每进战场 1 个记 1 格，满 5 格后新进场的实验体变 5/5（+3/+3）。
    # 不计这项会把「召 2 个实验体」的心醉研究者/赛菲当成 4 费 1/1、7 费 4/4 的废牌。
    "experiment_level": 70.0,
    # 手牌里「还能打出几个实验体」的持有价值。跟任务无关的单卡（琪可、钢铁的小憩）
    # 拿不到这部分分，于是融合素材会自然落到它们身上，而不是心醉研究者 / 人性的爱。
    "hand_exp_potential": 40.0,
    # 手牌单卡的兑现价值。缺了这两项，琪可（0 实验体）、钢铁的小憩（0）、
    # 恩爱的大地（0）在评分上完全等价，融合素材就会随手挑一个 —— 有可能把
    # 唯一的疾驰斩杀件当柴烧。有了它们：恩爱(疾驰 60) > 钢铁(抽牌 30) > 琪可(0)，
    # 融合素材自然落到琪可身上。
    "hand_storm": 60.0,
    "hand_draw": 30.0,
    # 场上的「质」：atk 只反映输出，血量/守护/必杀/吸血/潜伏反映生存与功能。
    # 原来 evaluate 只用了 u.atk，U 里读出来的 guard/killer/drain/sneak/life 全被丢掉，
    # 于是 3/1 和 3/3 同分、1/1 必杀和 1/1 白板同分、对面一个守护也挡不住
    # 「两回合斩杀」的误判。这几项补的是「这个随从还能活多久、能干什么」。
    "board_life": 8.0,         # 我方随从当前生命合计（存活率）
    "opp_board_life": -4.0,    # 敌方随从生命合计（墙的厚度，越厚越难清）
    "guard": 70.0,             # 我方守护：等价于生命，替脸挡刀
    "opp_guard": -110.0,       # 敌方守护：直接挡住我的斩杀线，最该优先解
    "killer": 55.0,            # 必杀：能换掉任意大怪，是解场万能牌
    "opp_killer": -55.0,
    "drain": 35.0,             # 吸血：站场的同时回血，双向价值
    "opp_drain": -45.0,
    "sneak": 45.0,             # 潜伏：对面打不到，留场最稳
}


@dataclass(frozen=True)
class U:
    """场上一个单位。护符等非随从 is_follower=False，不参与攻击。"""

    uid: int
    card_id: int
    name: str
    atk: int
    life: int
    max_life: int
    is_follower: bool = True
    can_attack: bool = True
    used: bool = False
    guard: bool = False
    drain: bool = False
    killer: bool = False
    sneak: bool = False
    evolved: bool = False
    earth_sigil: bool = False
    storm: bool = False
    """自带疾驰。进化/超进化给的是突进（只能打随从），只有本就有疾驰的才能打脸。"""
    attacks: int = 0
    """本回合已经攻击的次数。"""
    max_attacks: int = 1
    """本回合允许的攻击次数。多数随从 1 次；卡牌效果可让某些随从攻击多次。"""

    @property
    def can_strike(self) -> bool:
        """本回合还能不能再攻击：入场锁(used)已解除，且攻击次数没用完。"""
        return self.is_follower and not self.used and self.attacks < self.max_attacks


@dataclass(frozen=True)
class Side:
    life: int
    max_life: int
    field: tuple[U, ...]
    hand: tuple[dict, ...]
    pp: int
    ep: int
    sep: int
    evolves_used: int = 0
    """本回合已经进行的进化/超进化次数。每回合最多 1 次（进化+超进化共用）。"""
    evo_ok: frozenset[int] | None = None
    """游戏授予的合法进化目标 uid。None = 不限制（离线手工构造的局面）。

    SEP 有数不等于本回合能用（超进化解禁有回合门槛），所以以游戏给的
    legal 为准；否则规划会假设一个点不出来的动作，后续伤害推算全错。
    """
    sev_ok: frozenset[int] | None = None
    """同上，超进化目标 uid。None = 不限制。"""
    experiments: int = 0
    """本局自己已经进入战场的『沉溺的实验体』张数，用来判定它的 +3/+3 任务。"""
    fusion_ok: frozenset[int] | None = None
    """游戏报告的「可融合」手牌 uid（legal.fusion）。None = 按卡牌文本自己判断。"""
    fused: frozenset[int] = frozenset()
    """本回合已经融合过的**主体**手牌 uid。每张卡一回合只能融合一次，融过就不能再融。"""


@dataclass(frozen=True)
class G:
    me: Side
    opp: Side


# ---------------------------------------------------------------- 构造

def _to_unit(f: dict) -> U:
    return U(
        uid=int(f.get("unique_id") or 0),
        card_id=int(f.get("card_id") or 0),
        name=str(f.get("name") or "?"),
        atk=int(f.get("atk") or 0),
        life=int(f.get("life") or 0),
        max_life=int(f.get("max_life") or f.get("life") or 0),
        is_follower=int(f.get("card_type") or 0) != 2,
        guard=bool(f.get("has_guard")),
        drain=bool(f.get("has_drain")),
        killer=bool(f.get("has_killer")),
        sneak=bool(f.get("has_sneak")),
        evolved=int(f.get("evolve_state") or 0) > 0,
        earth_sigil=bool(f.get("is_earth_sigil")),
        storm=is_storm(f.get("card_id")),
        max_attacks=attack_times(f.get("card_id"), int(f.get("evolve_state") or 0) > 0),
    )


def _norm_hand(c: dict) -> dict:
    """补全手牌的 card_type。缺了会让随从在 apply 里静默不入场，故必须兜底。

    卡库查不到时按法术(4)处理：宁可不出随从，也不要凭空造出一个场上单位。
    """
    d = dict(c)
    if "card_type" not in d:
        try:
            d["card_type"] = int((E.load_cards().get(int(d.get("card_id") or 0)) or {}).get("typeId") or 4)
        except (TypeError, ValueError, OSError):
            d["card_type"] = 4
    return d


def _to_side(p: dict, mine: bool) -> Side:
    field = []
    for f in p.get("field") or []:
        u = _to_unit(f)
        # 场上已存在的随从默认本回合还能攻击一次；入场当回合的由 apply 置 used=True
        field.append(replace(u, used=not u.can_attack))
    return Side(
        life=int(p.get("life") or 0),
        max_life=int(p.get("max_life") or p.get("life") or 20),
        field=tuple(field),
        hand=tuple(_norm_hand(c) for c in (p.get("hand") or [])),
        pp=int(p.get("pp") or 0),
        ep=int(p.get("ep") or 0),
        sep=int(p.get("sep") or 0),
        evolves_used=0,
        # 本局自己已入场的『沉溺的实验体』总数。内存里读不到（cemetery 只是个 int），
        # 必须由上层跨回合累计后塞进 state；不填就当 0。
        experiments=int(p.get("experiments") or 0) if mine else 0,
    )


def from_state(st: dict) -> G:
    me, opp = st["players"][0], st["players"][1]
    lg = st.get("legal") or {}

    def uids(key: str) -> frozenset[int] | None:
        v = lg.get(key)
        if v is None:
            return None
        try:
            return frozenset(int(x) for x in v)
        except (TypeError, ValueError):
            return None

    return G(
        me=replace(
            _to_side(me, True),
            evo_ok=uids("evolve"),
            sev_ok=uids("super_evolve"),
            fusion_ok=uids("fusion"),
        ),
        opp=_to_side(opp, False),
    )


# ---------------------------------------------------------------- 合法操作

def legal_moves(g: G) -> list[dict]:
    """候选操作，字段对齐 log_battle.build_actions。"""
    me, opp = g.me, g.opp
    mv: list[dict] = []

    for c in me.hand:
        cost = int(c.get("cost") or 0)
        if cost <= me.pp:
            mv.append({
                "type": "play_card",
                "card_uid": c.get("unique_id"),
                "card_id": c.get("card_id"),
                "name": c.get("name"),
                "cost": cost,
            })

    # 融合：不把手牌打出去，只花 PP 触发【融合】段的效果（赛菲 = 2 费召 1 个实验体）。
    # 素材必须逐个枚举：融掉「召 2 个实验体的心醉」和融掉「不产实验体的琪可」是
    # 两件完全不同的事，前者少 80 分任务潜在收益 + 一个打不出去的随从。
    for c in me.hand:
        uid = c.get("unique_id")
        if me.fusion_ok is not None and uid not in me.fusion_ok:
            continue
        if uid in me.fused:
            continue  # 同一张卡一回合只能融合一次
        fc = fusion_cost(c)
        if fc is None or fc > me.pp or not fusion_specs(c):
            continue
        for mat in me.hand:
            mid = mat.get("unique_id")
            if mid is None or mid == uid:
                continue  # 不能拿自己当素材
            mv.append({
                "type": "fusion",
                "card_uid": uid,
                "card_id": c.get("card_id"),
                "name": c.get("name"),
                "cost": fc,
                "material_uid": mid,
                "material_name": mat.get("name"),
            })

    guards = [u for u in opp.field if u.is_follower and u.guard]
    for u in me.field:
        if not u.can_strike:  # 0 攻随从同样可以攻击，只是打不出伤害
            continue
        if guards:
            for t in guards:
                mv.append({"type": "attack_card", "attacker_uid": u.uid,
                           "attacker_name": u.name, "target_uid": t.uid, "target_name": t.name})
        else:
            for t in opp.field:
                if t.is_follower:
                    mv.append({"type": "attack_card", "attacker_uid": u.uid,
                               "attacker_name": u.name, "target_uid": t.uid, "target_name": t.name})
            # 突进（含进化/超进化给的）只能打随从，只有自带疾驰才能打脸
            if (not u.sneak) or u.storm:
                mv.append({"type": "attack_leader", "attacker_uid": u.uid,
                           "attacker_name": u.name})

    cands = [u for u in me.field if u.is_follower and not u.evolved]
    # 每回合只能主动进化一次，进化与超进化共用这一次机会
    if me.evolves_used < EVOLVES_PER_TURN:
        if me.ep > 0:
            for u in cands:
                if me.evo_ok is not None and u.uid not in me.evo_ok:
                    continue
                mv.append({"type": "evolve", "card_uid": u.uid})
        if me.sep > 0:
            for u in cands:
                if me.sev_ok is not None and u.uid not in me.sev_ok:
                    continue
                mv.append({"type": "super_evolve", "card_uid": u.uid})

    return mv


# ---------------------------------------------------------------- 结算

def _pick_target(units: tuple[U, ...], dmg: int) -> int | None:
    """自动选目标：能杀死的里面挑攻击力最高的（威胁最大），否则挑攻击力最高的。"""
    alive = [u for u in units if u.is_follower]
    if not alive:
        return None
    killable = [u for u in alive if u.life <= dmg]
    pool = killable or alive
    return max(pool, key=lambda u: (u.atk, u.life)).uid


def _damage_units(units: tuple[U, ...], uid: int | None, dmg: int, killer: bool = False) -> tuple[U, ...]:
    out = []
    for u in units:
        if uid is not None and u.uid == uid and dmg > 0:
            u = replace(u, life=0 if killer else u.life - dmg)
        out.append(u)
    return tuple(u for u in out if u.life > 0)


def _damage_all(units: tuple[U, ...], dmg: int) -> tuple[U, ...]:
    return tuple(replace(u, life=u.life - dmg) for u in units if u.life - dmg > 0)


def _apply_fx(g: G, fx_list, card: dict) -> G:
    """把一串 DamageEffect 结算到局面上。法术、入场曲、进化时效果共用同一套结算。"""
    opp_life = g.opp.life
    opp_field = g.opp.field
    me_life = g.me.life
    gained = 0
    # 土之印数用于解析 X=土之印数 这类效果
    me_state = {"field": [{"is_earth_sigil": True} for u in g.me.field if u.earth_sigil]}
    for fx in fx_list:
        dmg = E.resolve_amount(fx, card, me_state)
        if dmg <= 0:
            continue
        t = fx.target
        if t == "enemy_single":
            opp_field = _damage_units(opp_field, _pick_target(opp_field, dmg), dmg)
        elif t == "enemy_random":
            for u in [x for x in opp_field if x.is_follower][: max(1, fx.count)]:
                opp_field = _damage_units(opp_field, u.uid, dmg)
        elif t == "enemy_all":
            opp_field = _damage_all(opp_field, dmg)
        elif t == "enemy_leader":
            opp_life -= dmg
        elif t == "enemy_all_and_leader":
            opp_field = _damage_all(opp_field, dmg)
            opp_life -= dmg
        elif t == "enemy_random_and_leader":
            for u in [x for x in opp_field if x.is_follower][: max(1, fx.count)]:
                opp_field = _damage_units(opp_field, u.uid, dmg)
            opp_life -= dmg
        elif t == "all_followers":
            opp_field = _damage_all(opp_field, dmg)
        elif t == "self_leader":
            me_life -= dmg
    return replace(
        g,
        me=replace(g.me, life=me_life + gained),
        opp=replace(g.opp, life=opp_life, field=opp_field),
    )


# ---------------------------------------------------------------- 召唤

_EXPERIMENT_ID = 10931110
"""沉溺的实验体。"""
_EXPERIMENT_TASK = 5
"""进入战场时，若本局自己已入场的**其他**实验体 >= 5 张，则本卡 +3/+3。"""

_SUMMON_RE = re.compile(r"召唤([0-9]+)个[『「]([^』」]{1,24})[』」]")
_SUMMON_BASE = 900000
"""召唤出来的随从用这个起点以后的 uid，和游戏 uid（小整数）不冲突。"""
_NAME_IDX: dict[str, dict] | None = None
_CARDS: dict[int, dict] | None = None


def _cards() -> dict[int, dict]:
    global _CARDS
    if _CARDS is None:
        _CARDS = E.load_cards()
    return _CARDS


def _db(card: dict) -> dict:
    """手牌/场面 dict 是内存读出来的，只有 card_id 和身材、**没有文本**。

    任何要读卡牌文字的逻辑都得用 card_id 回查 DB，否则拿到的永远是空串。
    """
    return _cards().get(int(card.get("card_id") or 0)) or {}


def _name_index() -> dict[str, dict]:
    """卡名 → 卡牌数据。召唤文本只给卡名，得靠它换回 card_id 和身材。"""
    global _NAME_IDX
    if _NAME_IDX is None:
        idx: dict[str, dict] = {}
        for c in _cards().values():
            n = str(c.get("name") or "").strip()
            if n:
                idx.setdefault(n, c)
        _NAME_IDX = idx
    return _NAME_IDX


def _section(text: str | None, tag: str) -> str:
    """取【tag】段落：从该标签起到下一个「不同名」标签前为止。

    赛菲的文本是「【融合】卡牌\\n与本卡牌【融合】时…」，同名标签会重复出现，
    所以终止条件用「下一个标签且名字不同」，否则会把整段截成「卡牌\\n与本卡牌」。
    """
    if not text:
        return ""
    pat = re.compile(
        r"【" + re.escape(tag) + r"】(.*?)(?=【(?!" + re.escape(tag) + r")|\Z)", re.S
    )
    m = pat.search(text)
    return m.group(1) if m else ""


def _parse_summons(text: str | None) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    idx = _name_index()
    for n, name in _SUMMON_RE.findall(text or ""):
        c = idx.get(name.strip())
        if c:
            out.append((int(c["id"]), int(n)))
    return out


def summon_specs(card: dict) -> list[tuple[int, int]]:
    """入场曲（或无标签正文）里的「召唤N个『卡名』」→ [(card_id, count)]。

    刻意剔掉【融合】段：那段只在融合时触发，混进入场曲会多算一倍召唤。
    """
    text = E.clean_text(_db(card).get("text"))
    if not text:
        return []
    seg = _section(text, "融合")
    if seg:
        text = text.replace(seg, "", 1)
    return _parse_summons(text)


_ADD_HAND_RE = re.compile(r"将([0-9]+)张[『「]([^』」]{1,24})[』」]加入(?:自己的)?手牌")


def add_hand_specs(card: dict) -> list[tuple[int, int]]:
    """「将N张『卡名』加入手牌」→ [(card_id, count)]。

    琪可（2 张魔弹）、波比（1 张魔弹）、人性的爱（1 张实验体）都靠这条。
    刻意只认「加入自己的手牌」或「加入手牌」——给对手塞牌的写法带「对手」，不匹配。
    """
    out: list[tuple[int, int]] = []
    idx = _name_index()
    for n, name in _ADD_HAND_RE.findall(E.clean_text(_db(card).get("text")) or ""):
        c = idx.get(name.strip())
        if c:
            out.append((int(c["id"]), int(n)))
    return out


def fusion_specs(card: dict) -> list[tuple[int, int]]:
    """【融合】段里的召唤。赛菲是「消耗2点能量点，召唤1个实验体」。"""
    return _parse_summons(_section(E.clean_text(_db(card).get("text")), "融合"))


_FUSION_COST_RE = re.compile(r"消耗自己([0-9]+)点能量点")


def fusion_cost(card: dict) -> int | None:
    """融合要花的 PP。文本里没写就是 None —— 这类融合不花费用，本模型不处理。"""
    m = _FUSION_COST_RE.search(_section(E.clean_text(_db(card).get("text")), "融合"))
    return int(m.group(1)) if m else None


def _exp_output(card: dict) -> int:
    """这张牌「打出去」能产生几个沉溺的实验体，等于推进几格任务。

    琪可、钢铁的小憩、恩爱的大地返回 0 —— 它们跟这套牌的任务无关，
    持有价值和融合素材价值都该低于心醉研究者（召 2 个）/ 人性的爱（召 1 个 + 回手 1 个）。
    """
    try:
        cid = int(card.get("card_id") or 0)
    except (TypeError, ValueError):
        return 0
    if cid == _EXPERIMENT_ID:
        return 1
    try:
        return sum(int(n) for scid, n in summon_specs(card) if int(scid) == _EXPERIMENT_ID)
    except Exception:
        return 0


def _hand_card_value(card: dict) -> float:
    """一张手牌「还握着」值多少分。融合素材的比较全靠这个函数。

    顺序：实验体任务产出 > 疾驰（唯一能直接打脸的兑现方式）> 抽牌 > 其余。
    琪可这种跟任务无关、也不疾驰不抽牌的纯身材单卡垫底，正是该喂掉的那张。
    """
    W = WEIGHTS
    v = _exp_output(card) * W["hand_exp_potential"]
    try:
        text = E.clean_text(_db(card).get("text") or "")
    except Exception:
        text = ""
    if "疾驰" in text:
        v += W["hand_storm"]
    if "抽" in text:
        v += W["hand_draw"]
    return v


FIELD_LIMIT = 5  # 影之诗单侧场面上限，超过则召唤失败


def _summon(g: G, card_id: int, count: int) -> G:
    """往我方场上召唤 count 个 card_id。

    实验体的 +3/+3 是「进入战场时」判定的，所以先按当前计数决定身材再累加：
    第 1~5 个是 2/2，第 6 个起是 5/5。带突进的入场当回合就能打随从（打不了脸）。
    """
    c = _cards().get(card_id) or {}
    text = E.clean_text(c.get("text")) or ""
    base_atk = int(c.get("atk") or 0)
    base_life = int(c.get("life") or 0)
    sneak = "突进" in text
    storm = "疾驰" in text

    field = list(g.me.field)
    n = g.me.experiments
    # uid 必须由当前局面决定，不能用全局递增计数器：否则同一个计划重放两次
    # 会得到不同 uid，步骤对不上（搜索里的状态去重也会被撑爆）。
    seq = max(
        [u.uid - _SUMMON_BASE for u in g.me.field if u.uid >= _SUMMON_BASE], default=0
    )
    for _ in range(count):
        if len(field) >= FIELD_LIMIT:
            break
        atk, life = base_atk, base_life
        if card_id == _EXPERIMENT_ID and n >= _EXPERIMENT_TASK:
            atk += 3
            life += 3
        seq += 1
        field.append(
            U(
                uid=_SUMMON_BASE + seq,
                card_id=card_id,
                name=str(c.get("name") or "?"),
                atk=atk,
                life=life,
                max_life=life,
                used=not (sneak or storm),
                guard="守护" in text,
                drain="虹吸" in text,
                killer="必杀" in text,
                sneak=sneak,
                storm=storm,
            )
        )
        if card_id == _EXPERIMENT_ID:
            n += 1
    return replace(g, me=replace(g.me, field=tuple(field), experiments=n))


_HAND_LIMIT = 9  # 影之诗手牌上限


def _add_to_hand(g: G, card_id: int, count: int) -> G:
    """把 count 张 card_id 加入我方手牌，超出上限 9 的部分丢弃。

    新牌的 unique_id 用负数递减：真实手牌是正整数，负数保证不会撞号 ——
    撞号会让 _key 把两张不同的牌认成一张，去重直接吞掉分支。
    """
    hand = list(g.me.hand)
    info = _cards().get(int(card_id)) or {}
    for _ in range(int(count)):
        if len(hand) >= _HAND_LIMIT:
            break
        uid = min([0] + [int(c.get("unique_id") or 0) for c in hand]) - 1
        hand.append({
            "unique_id": uid,
            "card_id": int(card_id),
            "card_type": int(info.get("typeId") or 4),
            "cost": int(info.get("cost") or 0),
            "name": info.get("name"),
        })
    return replace(g, me=replace(g.me, hand=tuple(hand)))


def _resolve_card(g: G, card: dict) -> G:
    """结算一张刚打出的牌的伤害效果（入场曲或法术）。"""
    return _apply_fx(g, E.effects_of(card.get("card_id") or 0), card)


def apply(g: G, m: dict) -> G | None:
    """执行一个操作，返回新状态（不可能则 None）。"""
    kind = m.get("type")

    if kind == "play_card":
        uid = m.get("card_uid")
        idx = next((i for i, c in enumerate(g.me.hand) if c.get("unique_id") == uid), None)
        if idx is None:
            return None
        card = g.me.hand[idx]
        cost = int(card.get("cost") or 0)
        if cost > g.me.pp:
            return None
        hand = list(g.me.hand)
        hand.pop(idx)
        ng = G(me=replace(g.me, pp=g.me.pp - cost, hand=tuple(hand)), opp=g.opp)
        ng = _resolve_card(ng, card)
        # 入场曲召唤（乌涅、赛菲这类）。effects.py 只管伤害，召唤得单独结算。
        for scid, scnt in summon_specs(card):
            ng = _summon(ng, scid, scnt)
        # 入场曲「将N张『X』加入手牌」：人性的大爱给 1 张实验体，琪可给 2 张魔弹。
        # 漏掉这条，手牌数和后续任务资源全偏低，比不上一张只花 2 费的融合。
        for hcid, hcnt in add_hand_specs(card):
            ng = _add_to_hand(ng, hcid, hcnt)
        # 打出后给手牌里的增幅牌 +1
        if card.get("card_type") == 4 or _is_boost(card.get("card_id")):
            boosted = []
            for c in ng.me.hand:
                if _is_boost(c.get("card_id")):
                    c = dict(c)
                    c["spell_boost_count"] = int(c.get("spell_boost_count") or 0) + 1
                boosted.append(c)
            ng = replace(ng, me=replace(ng.me, hand=tuple(boosted)))
        # 随从/护符入场；当回合不能攻击，除非自带疾驰（可打脸）或突进（只能打随从）
        if int(card.get("card_type") or 0) in (1, 2):
            cid = int(card.get("card_id") or 0)
            st, ru = is_storm(cid), is_rush(cid)
            nu = U(
                uid=int(card.get("unique_id") or 0),
                card_id=cid,
                name=str(card.get("name") or "?"),
                atk=int(card.get("atk") or 0),
                life=int(card.get("life") or 0),
                max_life=int(card.get("life") or 0),
                is_follower=int(card.get("card_type") or 0) == 1,
                used=not (st or ru),
                sneak=ru,
                storm=st,
                earth_sigil=bool(card.get("is_earth_sigil")),
                max_attacks=attack_times(cid),
            )
            if len(ng.me.field) < FIELD_LIMIT:
                ng = replace(ng, me=replace(ng.me, field=tuple(list(ng.me.field) + [nu])))
        return ng

    if kind == "fusion":
        uid = m.get("card_uid")
        mat_uid = m.get("material_uid")
        idx = next((i for i, c in enumerate(g.me.hand) if c.get("unique_id") == uid), None)
        if idx is None:
            return None
        if uid in g.me.fused:
            return None  # 同一张卡一回合只能融合一次
        card = g.me.hand[idx]
        fc = fusion_cost(card)
        if fc is None or fc > g.me.pp:
            return None
        specs = fusion_specs(card)
        if not specs:
            return None
        # 融合消耗素材：素材离手，手牌 -1。漏掉这步融合就等于「白嫖」——
        # 手牌数虚高，搜索会无脑反复融合。
        hand = g.me.hand
        if mat_uid is not None:
            midx = next(
                (i for i, c in enumerate(hand) if c.get("unique_id") == mat_uid), None
            )
            if midx is None or midx == idx:
                return None
            hand = hand[:midx] + hand[midx + 1:]
        ng = replace(
            g,
            me=replace(
                g.me,
                pp=g.me.pp - fc,
                hand=hand,
                fused=g.me.fused | frozenset({uid}),
            ),
        )
        for scid, scnt in specs:
            ng = _summon(ng, scid, scnt)
        return ng

    if kind == "attack_card":
        a = next((u for u in g.me.field if u.uid == m.get("attacker_uid")), None)
        d = next((u for u in g.opp.field if u.uid == m.get("target_uid")), None)
        if not a or not d or not a.can_strike or not d.is_follower:
            return None
        guards = [u for u in g.opp.field if u.is_follower and u.guard]
        if guards and not d.guard:
            return None
        opp_field = _damage_units(g.opp.field, d.uid, a.atk, killer=a.killer)
        me_field = _damage_units(g.me.field, a.uid, d.atk, killer=d.killer)
        me_life = g.me.life
        if a.drain:
            me_life = min(g.me.max_life, me_life + a.atk)  # 虹吸按造成的伤害回，过量也算
        me_field = tuple(
            replace(u, attacks=u.attacks + 1) if u.uid == a.uid else u for u in me_field
        )
        return replace(g, me=replace(g.me, field=me_field, life=me_life),
                       opp=replace(g.opp, field=opp_field))

    if kind == "attack_leader":
        a = next((u for u in g.me.field if u.uid == m.get("attacker_uid")), None)
        if not a or not a.can_strike:
            return None
        if any(u.is_follower and u.guard for u in g.opp.field):
            return None
        me_life = g.me.life
        if a.drain:
            me_life = min(g.me.max_life, me_life + a.atk)
        me_field = tuple(
            replace(u, attacks=u.attacks + 1) if u.uid == a.uid else u for u in g.me.field
        )
        return replace(g, me=replace(g.me, field=me_field, life=me_life),
                       opp=replace(g.opp, life=g.opp.life - a.atk))

    if kind in ("evolve", "super_evolve"):
        uid = m.get("card_uid")
        u = next((x for x in g.me.field if x.uid == uid), None)
        if not u or not u.is_follower or u.evolved:
            return None
        if g.me.evolves_used >= EVOLVES_PER_TURN:
            return None
        if kind == "evolve":
            if g.me.ep <= 0:
                return None
            da, dl = EVOLVE_ATK, EVOLVE_LIFE
            me = replace(g.me, ep=g.me.ep - 1, evolves_used=g.me.evolves_used + 1)
        else:
            if g.me.sep <= 0:
                return None
            da, dl = SUPER_ATK, SUPER_LIFE
            me = replace(g.me, sep=g.me.sep - 1, evolves_used=g.me.evolves_used + 1)
        nu = replace(u, atk=u.atk + da, life=u.life + dl, max_life=u.max_life + dl,
                     evolved=True, max_attacks=attack_times(u.card_id, evolved=True))
        if u.used and not u.storm:
            # 当回合入场的随从进化后获得突进：能立刻攻击随从，但仍打不了脸。
            # 已经在场、本来就能打脸的随从不受影响，进化后照常打脸。
            nu = replace(nu, used=False, sneak=True)
        field = tuple(nu if x.uid == uid else x for x in me.field)
        ng = replace(g, me=replace(me, field=field))
        # 主动进化才触发卡牌的「进化时」/「超进化时」效果
        src = {"card_id": u.card_id, "atk": nu.atk, "life": nu.life}
        for tag in _EVO_TRIGGERS[kind]:
            ng = _apply_fx(ng, E.evo_effects_of(u.card_id, tag), src)
        return ng

    return None


def _is_boost(card_id) -> bool:
    if not card_id:
        return False
    c = E.load_cards().get(int(card_id)) or {}
    return "魔力增幅" in E.clean_text(c.get("rawSkillText") or c.get("text"))


_kw_cache: dict[tuple[int, str], bool] = {}


def _has_kw(card_id, kw: str) -> bool:
    """卡牌本身是否带某个关键词。优先信 keywords 字段，缺失时才退回技能文本搜索
    （文本搜索会把「给予其他随从疾驰」这类描述误判成自己带疾驰）。"""
    if not card_id:
        return False
    key = (int(card_id), kw)
    if key in _kw_cache:
        return _kw_cache[key]
    c = E.load_cards().get(int(card_id)) or {}
    kws = [str(k).strip() for k in (c.get("keywords") or [])]
    if kw in kws:
        hit = True
    elif kws:
        hit = False          # 有 keywords 字段就以它为准
    else:
        blob = E.clean_text(c.get("rawSkillText") or "") + str(c.get("text") or "")
        hit = kw in blob
    _kw_cache[key] = hit
    return hit


_storm_cache: dict[int, bool] = {}


def is_storm(card_id) -> bool:
    """卡牌本身是否自带疾驰（能攻击主战者）。进化/超进化只给突进。"""
    if not card_id:
        return False
    cid = int(card_id)
    if cid not in _storm_cache:
        _storm_cache[cid] = _has_kw(cid, "疾驰")
    return _storm_cache[cid]


_rush_cache: dict[int, bool] = {}


def is_rush(card_id) -> bool:
    """卡牌本身是否自带突进（入场当回合可攻击随从，不能打脸）。"""
    if not card_id:
        return False
    cid = int(card_id)
    if cid not in _rush_cache:
        _rush_cache[cid] = _has_kw(cid, "突进")
    return _rush_cache[cid]


_TIMES_RE = re.compile(r"可以攻击\s*([2-9]|两|二|三|四)\s*次")
_CN_NUM = {"两": 2, "二": 2, "三": 3, "四": 4}
_times_cache: dict[tuple[int, bool], int] = {}


def attack_times(card_id, evolved: bool = False) -> int:
    """本回合可攻击次数。默认 1；卡牌写「可以攻击2次/3次」的多段攻击随从更高。"""
    if not card_id:
        return 1
    key = (int(card_id), evolved)
    if key in _times_cache:
        return _times_cache[key]
    c = E.load_cards().get(int(card_id)) or {}
    raw = c.get("rawSkillText") or c.get("text") or ""
    blob = E.clean_text(raw) + str(c.get("text") or "")
    n = 1
    for m in _TIMES_RE.finditer(blob):
        n = max(n, _CN_NUM.get(m.group(1)) or int(m.group(1)))
    if evolved:  # 进化后才获得多段攻击的，进化时重算
        for kind in ("ev", "sev"):
            for m in _TIMES_RE.finditer(E.evo_text(raw, kind)):
                n = max(n, _CN_NUM.get(m.group(1)) or int(m.group(1)))
    _times_cache[key] = n
    return n


# ---------------------------------------------------------------- 评估

_FACE_TARGETS = frozenset({"enemy_leader", "enemy_all_and_leader", "enemy_random_and_leader"})

BOARD_MAX = 5
"""战场随从上限（ruleset board.max=5）。手牌疾驰随从要落地才有输出，位置不够就得排队。"""


def hand_face_damage(hand, pp: int, free_slots: int = BOARD_MAX) -> int:
    """手牌里能立刻打到主战者的伤害合计（按当前 PP 贪心取，先便宜的）。

    两个来源：
      1. 法术/入场曲直接打脸——越墙，与场面无关；
      2. 自带疾驰的随从——打出当回合就能攻击主战者，伤害就是它的攻击力。

    原来只算第 1 类，于是手牌里的疾驰斩杀件被整段漏掉：7 费 6/6 疾驰面对 6 血
    的对手，face_reach 会算成 0，「这回合就能斩」的线路连进搜索的机会都没有。

    free_slots 是场上空位：疾驰随从要落地才有输出，位置不够的那部分不算，
    否则「手上 5 个疾驰」会被当成能一口气全落地。
    """
    picks: list[tuple[int, int, bool]] = []
    for c in hand:
        cid = int(c.get("card_id") or 0)
        total = 0
        for fx in E.effects_of(cid):
            if fx.target in _FACE_TARGETS:
                total += E.resolve_amount(fx, c, {"field": []})
        storm = is_storm(cid)
        if storm:
            total += int(c.get("atk") or 0)
        if total > 0:
            picks.append((int(c.get("cost") or 0), total, storm))
    out, left, slots = 0, pp, free_slots
    for cost, d, storm in sorted(picks):
        if cost > left:
            continue
        if storm:
            if slots <= 0:
                continue
            slots -= 1
        left -= cost
        out += d
    return out


def face_reach(g: G) -> int:
    """两回合内预计能打到脸的伤害：留场随从连打两回合 + 手牌直伤。

    突进随从（含进化/超进化给的）打不了脸，不计入。
    敌方有守护随从时，随从伤害得先撞掉守护才摸得到脸——不扣这一块，
    two_turn_lethal 就会在对面站着墙时假触发，规划出「下回合能斩」的幻觉线路。
    法术直伤可以越墙，所以只从随从伤害里扣。
    """
    me_f = [u for u in g.me.field if u.is_follower and ((not u.sneak) or u.storm)]
    # 可以攻击多次的随从（「1回合可以攻击3次」）两回合的输出是 atk×次数，
    # 只按 1 次算会把多段攻击的斩杀件估成普通随从。
    atk_dmg = sum(u.atk * max(1, u.max_attacks) for u in me_f) * 2
    guard_hp = sum(u.life for u in g.opp.field if u.is_follower and u.guard)
    free_slots = max(0, BOARD_MAX - len(g.me.field))
    return max(0, atk_dmg - guard_hp) + hand_face_damage(g.me.hand, g.me.pp, free_slots)


def evaluate(g: G) -> float:
    W = WEIGHTS
    if g.opp.life <= 0:
        return W["lethal"]
    if g.me.life <= 0:
        return -W["lethal"]
    me_f = [u for u in g.me.field if u.is_follower]
    op_f = [u for u in g.opp.field if u.is_follower]
    s = (
        g.opp.life * W["opp_life"]
        + g.me.life * W["me_life"]
        + sum(u.atk for u in me_f) * W["board_atk"]
        + sum(u.atk for u in op_f) * W["opp_board_atk"]
        + len(me_f) * W["board_count"]
        # 质：血量与功能属性。atk 相同但 3/1 和 3/3 的存活率完全不同。
        + sum(u.life for u in me_f) * W["board_life"]
        + sum(u.life for u in op_f) * W["opp_board_life"]
        + sum(1 for u in me_f if u.guard) * W["guard"]
        + sum(1 for u in op_f if u.guard) * W["opp_guard"]
        + sum(1 for u in me_f if u.killer) * W["killer"]
        + sum(1 for u in op_f if u.killer) * W["opp_killer"]
        + sum(1 for u in me_f if u.drain) * W["drain"]
        + sum(1 for u in op_f if u.drain) * W["opp_drain"]
        + sum(1 for u in me_f if u.sneak) * W["sneak"]
        + len(g.me.hand) * W["hand"]
        # 手牌质量：任务产出 / 疾驰 / 抽牌。融合素材该牺牲谁，全靠这项区分。
        + sum(_hand_card_value(c) for c in g.me.hand)
        + g.me.pp * W["pp_left"]
        + g.me.ep * W["ep"]
        + g.me.sep * W["sep"]
        # 已完成的任务格数只算到 5：超过 5 之后的收益已经体现在实验体的 +3/+3 身材上
        # （走 board_atk），再计一次会导致"无脑堆实验体"。
        + min(g.me.experiments, _EXPERIMENT_TASK) * W["experiment_level"]
    )
    opp_atk_sum = sum(u.atk for u in op_f)
    # 手牌威胁按「手牌数 + 1」估：对手下回合开局还要抽一张，漏掉这张会把他的
    # 斩杀线整整低估一张牌——正好卡在临界点上时就会放着自己 6 血继续抢脸。
    opp_reach = opp_atk_sum + (len(g.opp.hand) + 1) * W["opp_hand_dmg"]
    # 两回合斩杀只有在「他这回合打不死我」时才成立——否则我抢脸抢到斩杀线，
    # 但他先手把我斩了，这个 +3000 就是纯幻觉。
    if g.opp.life <= face_reach(g) and g.me.life > opp_reach:
        s += W["two_turn_lethal"]
    # 清场压力：敌方场攻占我生命的比例，越接近斩杀越该先解场。
    # 只判「够不够斩我」太钝——16 血面对 12 攻的 10/10 大怪时几乎无惩罚，
    # 结果会去铺自己的场而放任大怪，下回合就被打死。
    if opp_atk_sum > 0 and g.me.life > 0:
        ratio = min(1.0, opp_atk_sum / g.me.life)
        s -= W["danger"] * ratio
    return s


def _key(g: G) -> tuple:
    return (
        g.me.pp, g.me.life, g.me.ep, g.me.sep, g.me.evolves_used,
        tuple(
            (u.uid, u.atk, u.life, u.used, u.evolved, u.attacks, u.max_attacks)
            for u in g.me.field
        ),
        tuple((u.uid, u.atk, u.life) for u in g.opp.field),
        g.opp.life,
        tuple(sorted(int(c.get("unique_id") or 0) for c in g.me.hand)),
        # experiments 决定后续实验体是否 +3/+3，必须进去重键，否则任务进度不同的
        # 两个局面会被合并，最优线会被误删。
        g.me.experiments,
        # 已融合过的主体手牌。它决定「还能不能继续融」，不进键的话
        # 「赛菲已融过」和「赛菲还没融」会被认成同一局面。
        g.me.fused,
    )


# ---------------------------------------------------------------- 搜索

def search(g: G, beam: int = 48, depth: int = 12, verbose: bool = False) -> tuple[float, list[dict]]:
    """beam search 找最优操作序列。返回 (得分, 操作列表)。"""
    best_score = evaluate(g)
    best_plan: list[dict] = []
    frontier: list[tuple[G, list[dict]]] = [(g, [])]
    seen = {_key(g)}

    for d in range(depth):
        cands: list[tuple[float, G, list[dict]]] = []
        for st, plan in frontier:
            for m in legal_moves(st):
                ng = apply(st, m)
                if ng is None:
                    continue
                k = _key(ng)
                if k in seen:
                    continue
                sc = evaluate(ng)
                cands.append((sc, ng, plan + [m]))
        if not cands:
            break
        cands.sort(key=lambda x: -x[0])
        frontier = []
        for sc, ng, plan in cands:
            k = _key(ng)
            if k in seen:
                continue
            seen.add(k)
            frontier.append((ng, plan))
            if sc > best_score:
                best_score, best_plan = sc, plan
            if len(frontier) >= beam:
                break
        if verbose:
            print(f"  深度{d + 1}: 候选 {len(cands)}，前沿 {len(frontier)}，当前最优 {best_score:.0f}")

    return best_score, best_plan


def describe_plan(plan: list[dict]) -> str:
    if not plan:
        return "（直接结束回合）"
    parts = []
    for m in plan:
        t = m["type"]
        if t == "play_card":
            parts.append(f"打出 {m.get('name')}")
        elif t == "fusion":
            mat = m.get("material_name")
            tail = f" 素材={mat}" if mat else ""
            parts.append(f"融合 {m.get('name')}（{m.get('cost')}费）{tail}")
        elif t == "attack_card":
            atk = m.get("attacker_name") or m.get("name") or m.get("attacker_uid")
            tgt = m.get("target_name") or m.get("target_uid")
            parts.append(f"{atk} 攻随从 {tgt}")
        elif t == "attack_leader":
            parts.append(f"{m.get('attacker_name') or m.get('name') or m.get('attacker_uid')} 打脸")
        elif t == "evolve":
            parts.append(f"进化 {m.get('name') or m.get('card_uid')}")
        elif t == "super_evolve":
            parts.append(f"超进化 {m.get('name') or m.get('card_uid')}")
        else:
            parts.append(t)
    return " → ".join(parts)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    cards = E.load_cards()
    blast = next((cid for cid, c in cards.items() if c.get("name") == "暴风破"), None)
    aoe = next(
        (cid for cid, c in cards.items()
         if int(c.get("typeId") or 0) == 4
         and any(fx.target == "enemy_all" and fx.amount == 4 for fx in E.effects_of(cid))),
        None,
    )
    print(f"暴风破={blast}  AOE={aoe}({cards[aoe]['name']})")

    def mk(uid, name, atk, life, ctype=1, **kw):
        return {"unique_id": uid, "card_id": 0, "name": name, "atk": atk,
                "life": life, "max_life": life, "card_type": ctype, **kw}

    def run(title, opp_life):
        me = {
            "life": 12, "max_life": 20, "pp": 10, "ep": 2, "sep": 2,
            "field": [mk(101, "我方随从X", 3, 3), mk(102, "我方随从Y", 2, 2)],
            "hand": [
                {"unique_id": 1, "card_id": blast, "name": "暴风破", "cost": 1,
                 "atk": 0, "life": 0, "card_type": 4, "spell_boost_count": 0},
                {"unique_id": 2, "card_id": aoe, "name": cards[aoe]["name"],
                 "cost": int(cards[aoe].get("cost") or 3), "atk": 0, "life": 0,
                 "card_type": 4, "spell_boost_count": 0},
            ],
        }
        opp = {
            "life": opp_life, "max_life": opp_life, "pp": 0, "ep": 0, "sep": 0,
            "hand": [],
            "field": [
                mk(201, "敌方A", 2, 4), mk(202, "敌方B", 5, 7), mk(203, "敌方C", 3, 4),
            ],
        }
        g = from_state({"players": [me, opp]})
        sc, plan = search(g)
        final = g
        for m in plan:
            final = apply(final, m)
        print(f"\n=== {title}：敌方 {opp_life} 血 ===")
        print(f"  打法: {describe_plan(plan) or '(什么都不做)'}")
        print(f"  结局: 敌方 {final.opp.life} 血 / 敌方随从 "
              f"{[(u.name, u.atk, u.life) for u in final.opp.field if u.is_follower]}")
        print(f"        我方 {final.me.life} 血 / PP {final.me.pp} / "
              f"EP {final.me.ep} SEP {final.me.sep} / 得分 {sc:.0f}")
        return sc

    def run_rush():
        """验证疾驰/突进随从入场当回合即可攻击（bug 回归用例）。"""
        me = {
            "life": 12, "max_life": 20, "pp": 10, "ep": 0, "sep": 0,
            "field": [],
            "hand": [
                {"unique_id": 1, "card_id": 10021110, "name": "须臾剑士", "cost": 1,
                 "atk": 1, "life": 1, "card_type": 1},
                {"unique_id": 2, "card_id": 10121150, "name": "异端武士", "cost": 2,
                 "atk": 2, "life": 2, "card_type": 1},
            ],
        }
        opp = {"life": 5, "max_life": 5, "pp": 0, "ep": 0, "sep": 0, "hand": [],
               "field": [mk(201, "敌方A", 3, 3)]}
        g = from_state({"players": [me, opp]})
        # 直接断言关键词语义：入场后各自能做什么
        g1 = apply(g, {"type": "play_card", "card_uid": 1})
        print(f"  须臾剑士(疾驰)入场后: {sorted({m['type'] for m in legal_moves(g1)})}")
        g2 = apply(g, {"type": "play_card", "card_uid": 2})
        print(f"  异端武士(突进)入场后: {sorted({m['type'] for m in legal_moves(g2)})}")
        sc, plan = search(g)
        final = g
        for m in plan:
            final = apply(final, m)
        print(f"\n=== 疾驰/突进入场即攻击：敌方 5 血 ===")
        print(f"  打法: {describe_plan(plan) or '(什么都不做)'}")
        print(f"  结局: 敌方 {final.opp.life} 血 / 敌方随从 "
              f"{[(u.name, u.atk, u.life) for u in final.opp.field if u.is_follower]}"
              f" / 得分 {sc:.0f}")

    def run_multi():
        """验证：多段攻击随从可攻击多次；0 攻随从也可攻击。"""
        def mk_u(uid, cid, name, atk, life):
            return U(uid=uid, card_id=cid, name=name, atk=atk, life=life, max_life=life,
                     max_attacks=attack_times(cid))

        me = Side(life=20, max_life=20, pp=10, ep=0, sep=0, hand=(),
                  field=(mk_u(101, 10154120, "剧毒公主·美杜莎", 3, 3),
                         mk_u(102, 0, "0攻随从", 0, 3)))
        opp = Side(life=20, max_life=20, pp=0, ep=0, sep=0, hand=(),
                   field=tuple(mk_u(200 + i, 0, f"敌{i}", 1, 1) for i in range(1, 6)))
        g = G(me=me, opp=opp)
        print(f"\n=== 多段攻击 / 0 攻可攻击 ===")
        print(f"  美杜莎 max_attacks={me.field[0].max_attacks}（应 3） "
              f"0攻随从 can_strike={me.field[1].can_strike}（应 True）")
        # 连续攻击，看次数上限
        n, g2 = 0, g
        while True:
            cand = [m for m in legal_moves(g2)
                    if m["type"] == "attack_card" and m["attacker_uid"] == 101]
            if not cand:
                break
            g2 = apply(g2, cand[0])
            n += 1
            if n > 6:
                break
        print(f"  美杜莎连续攻击 {n} 次（应 3，敌方有 5 个目标所以不是目标用尽）")
        g3 = apply(g, {"type": "attack_card", "attacker_uid": 102, "target_uid": 201})
        print(f"  0攻随从攻击后 can_strike={g3.me.field[1].can_strike}（应 False）")

    def run_evo():
        """验证：主动进化触发「进化时」效果；超进化触发「超进化时」且不叠加。"""
        def mk_u(uid, cid, name, atk, life):
            return U(uid=uid, card_id=cid, name=name, atk=atk, life=life, max_life=life,
                     max_attacks=attack_times(cid), used=True)

        # 10042110 猛攻的龙战士：进化时对 1 个随从 4 伤；超进化时改为对全体随从 4 伤
        me = Side(life=20, max_life=20, pp=0, ep=1, sep=1, hand=(),
                  field=(mk_u(101, 10042110, "猛攻的龙战士", 3, 3),))
        opp = Side(life=20, max_life=20, pp=0, ep=0, sep=0, hand=(),
                   field=(mk_u(201, 0, "敌A", 1, 10), mk_u(202, 0, "敌B", 1, 10)))
        g = G(me=me, opp=opp)
        ev = apply(g, {"type": "evolve", "card_uid": 101})
        se = apply(g, {"type": "super_evolve", "card_uid": 101})
        print(f"\n=== 进化效果触发（龙战士，10 血双目标）===")
        print(f"  普通进化 → {[(u.name, u.life) for u in ev.opp.field]}  应 A=6 B=10（只触发 ev）")
        print(f"  超进化   → {[(u.name, u.life) for u in se.opp.field]}  应 A=2 B=6（ev 单点4 + sev 全体4）")

    run("能斩杀 → 砍脸优先", 10)
    run("斩不动 → 清场优先", 20)
    run_rush()
    run_multi()
    run_evo()
