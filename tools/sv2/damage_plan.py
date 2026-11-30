"""出牌序列的伤害推演：给定手牌与双方场面，枚举出牌顺序，评估清场/斩杀。

用途：回答「这几张牌怎么出最划算」。枚举所有费用允许的出牌顺序，
每一步按 effects.py 解析出的效果结算伤害，最后按
「斩杀 > 杀掉几只 > 打脸多少 > 少漏血 > 少花费用」打分排序。

关键建模（不建就全错）：【魔力增幅】是「使用法术时，手牌中带魔力增幅的牌 +1」。
所以同一张暴风破，在打出 AOE 之前用和之后用，伤害差 1 点 —— 顺序会改变结果。

不做完整规则引擎：召唤、增益、亡语、护符、土之印的增减都不模拟，
只把伤害和费用算准。
"""

from __future__ import annotations

import sys
from dataclasses import dataclass, replace
from pathlib import Path

_HERE = Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

import effects as E  # noqa: E402

MAX_NODES = 200_000
SPELL_TYPE = 4


@dataclass(frozen=True)
class Unit:
    uid: int
    name: str
    atk: int
    life: int


@dataclass(frozen=True)
class PlayState:
    pp: int
    opp_life: int
    opp_units: tuple[Unit, ...]
    hand: tuple[dict, ...]  # 未打出的手牌，已含实时 spell_boost_count


@dataclass
class Result:
    score: float
    seq: list[str]
    cost: int
    killed: int
    leader_damage: int
    leftover_life: int
    lethal: bool
    detail: list[str]


# ---------------------------------------------------------------- 增幅联动

_boost_cache: dict[int, bool] = {}


def is_boost_card(card_id: int) -> bool:
    """这张牌自己带【魔力增幅时】。"""
    cid = int(card_id)
    if cid not in _boost_cache:
        c = E.load_cards().get(cid) or {}
        text = E.clean_text(c.get("rawSkillText") or c.get("text"))
        _boost_cache[cid] = "魔力增幅" in text
    return _boost_cache[cid]


def feeds_boost(card: dict) -> bool:
    """打出这张牌会不会给手牌里的增幅牌 +1（法术，或自己就是增幅牌）。"""
    return card.get("card_type") == SPELL_TYPE or is_boost_card(card.get("card_id") or 0)


# ---------------------------------------------------------------- 结算

def _hit(units: tuple[Unit, ...], uid: int, dmg: int) -> tuple[Unit, ...]:
    out = []
    for u in units:
        if u.uid == uid and dmg > 0:
            out.append(replace(u, life=u.life - dmg))
        else:
            out.append(u)
    return tuple(u for u in out if u.life > 0)


def _hit_all(units: tuple[Unit, ...], dmg: int) -> tuple[Unit, ...]:
    return tuple(replace(u, life=u.life - dmg) for u in units if u.life - dmg > 0)


def cast(st: PlayState, card: dict, me_state: dict, target_uid: int | None) -> PlayState:
    """打出一张牌，结算它的全部伤害效果。"""
    pp = st.pp - int(card.get("cost") or 0)
    opp_life = st.opp_life
    units = st.opp_units
    hand = [dict(c) for c in st.hand]

    for fx in E.effects_of(card.get("card_id") or 0):
        dmg = E.resolve_amount(fx, card, me_state)
        if dmg <= 0:
            continue
        t = fx.target
        if t == "enemy_single":
            # 选中目标先吃，多余数量顺延（影之诗的「N个」是依次分配）
            picks = [target_uid] + [u.uid for u in units if u.uid != target_uid]
            for uid in picks[: max(1, fx.count)]:
                units = _hit(units, uid, dmg)
        elif t == "enemy_random":
            for u in units[: max(1, fx.count)]:
                units = _hit(units, u.uid, dmg)
        elif t == "enemy_all":
            units = _hit_all(units, dmg)
        elif t == "enemy_leader":
            opp_life -= dmg
        elif t == "enemy_all_and_leader":
            units = _hit_all(units, dmg)
            opp_life -= dmg
        elif t == "enemy_random_and_leader":
            for u in units[: max(1, fx.count)]:
                units = _hit(units, u.uid, dmg)
            opp_life -= dmg
        elif t == "all_followers":
            units = _hit_all(units, dmg)

    # 打出之后才轮到剩下手牌吃增幅
    if feeds_boost(card):
        for c in hand:
            if is_boost_card(c.get("card_id") or 0):
                c["spell_boost_count"] = int(c.get("spell_boost_count") or 0) + 1

    return PlayState(pp=pp, opp_life=opp_life, opp_units=units, hand=tuple(hand))


# ---------------------------------------------------------------- 搜索

def _score(st: PlayState, opp0: PlayState, cost: int) -> tuple[float, int, int, int, bool]:
    killed = len(opp0.opp_units) - len(st.opp_units)
    leader_dmg = max(0, opp0.opp_life - st.opp_life)
    leftover = sum(u.life for u in st.opp_units)
    lethal = st.opp_life <= 0
    s = 0.0
    if lethal:
        s += 1e6
    s += killed * 100
    s += leader_dmg * 10
    s -= leftover * 2
    s -= cost * 0.1
    return s, killed, leader_dmg, leftover, lethal


def search(me: dict, opp: dict, topn: int = 3, max_nodes: int = MAX_NODES) -> list[Result]:
    """枚举出牌顺序，返回按得分排序的前 topn 条路线。"""
    opp_units = tuple(
        Unit(
            uid=int(f.get("unique_id") or 0),
            name=str(f.get("name") or "?"),
            atk=int(f.get("atk") or 0),
            life=int(f.get("life") or 0),
        )
        for f in (opp.get("field") or [])
        if int(f.get("card_type") or 0) != 2  # 护符不参与伤害结算
    )
    start = PlayState(
        pp=int(me.get("pp") or 0),
        opp_life=int(opp.get("life") or 0),
        opp_units=opp_units,
        hand=tuple(dict(c) for c in (me.get("hand") or [])),
    )

    found: list[Result] = []
    nodes = 0

    def walk(st: PlayState, seq: list[str], detail: list[str], cost: int) -> None:
        nonlocal nodes
        nodes += 1
        if nodes > max_nodes:
            return
        s, killed, leader_dmg, leftover, lethal = _score(st, start, cost)
        found.append(
            Result(
                score=s,
                seq=list(seq),
                cost=cost,
                killed=killed,
                leader_damage=leader_dmg,
                leftover_life=leftover,
                lethal=lethal,
                detail=list(detail),
            )
        )
        for i, card in enumerate(st.hand):
            c = int(card.get("cost") or 0)
            if c > st.pp:
                continue
            fxes = E.effects_of(card.get("card_id") or 0)
            if any(fx.needs_target for fx in fxes):
                targets: list[int | None] = [u.uid for u in st.opp_units] or [None]
            else:
                targets = [None]
            for tgt in targets:
                # 必须从 cast 返回的手牌里移除打出的那张，否则增幅 +1 会丢
                ns = cast(st, card, me, tgt)
                rest = list(ns.hand)
                rest.pop(i)
                ns = PlayState(ns.pp, ns.opp_life, ns.opp_units, tuple(rest))
                tname = next((u.name for u in st.opp_units if u.uid == tgt), None)
                tag = f"{card.get('name')}" + (f"→{tname}" if tname else "")
                walk(ns, seq + [card.get("name") or "?"], detail + [tag], cost + c)

    walk(start, [], [], 0)
    found.sort(key=lambda r: r.score, reverse=True)
    uniq: list[Result] = []
    seen: set[tuple[str, ...]] = set()
    for r in found:
        key = tuple(r.seq)
        if key in seen:
            continue
        seen.add(key)
        uniq.append(r)
        if len(uniq) >= topn:
            break
    return uniq


def format_result(r: Result, opp_units0: int) -> str:
    head = "斩杀" if r.lethal else f"清 {r.killed}/{opp_units0} 只"
    return (
        f"{head}  路线: {' + '.join(r.seq) if r.seq else '（不出牌）'}\n"
        f"    剩余敌方随从总血 {r.leftover_life}  打脸 {r.leader_damage}  花费 {r.cost}"
    )


# ---------------------------------------------------------------- 演示

def _demo() -> None:
    cards = E.load_cards()

    def by_name(name: str, pred=lambda cid: True) -> int | None:
        for cid, c in cards.items():
            if c.get("name") == name and pred(cid):
                return cid
        return None

    blast = by_name("暴风破")
    # 要一张「普通打出就是 AOE 打 4」的法术；随从的 AOE 往往在进化时才触发
    aoe = next(
        (
            cid
            for cid, c in cards.items()
            if int(c.get("typeId") or 0) == SPELL_TYPE
            and any(fx.target == "enemy_all" and fx.amount == 4 for fx in E.effects_of(cid))
        ),
        None,
    )
    if not blast or not aoe:
        print("找不到演示用的牌")
        return

    print(f"暴风破 = {blast}({cards[blast]['name']})  AOE = {aoe}({cards[aoe]['name']})")
    print("局面：敌方随从 4 / 7 / 4 血，我方有暴风破 + 这张 AOE，PP 充足\n")

    me = {
        "pp": 10,
        "field": [],
        "hand": [
            {"unique_id": 1, "card_id": blast, "name": "暴风破", "cost": 1,
             "card_type": 4, "spell_boost_count": 0},
            {"unique_id": 2, "card_id": aoe, "name": cards[aoe]["name"],
             "cost": int(cards[aoe].get("cost") or 4), "card_type": 4,
             "spell_boost_count": 0},
        ],
    }
    opp = {
        "life": 20,
        "field": [
            {"unique_id": 11, "name": "随从A", "atk": 2, "life": 4, "card_type": 1},
            {"unique_id": 12, "name": "随从B", "atk": 5, "life": 7, "card_type": 1},
            {"unique_id": 13, "name": "随从C", "atk": 3, "life": 4, "card_type": 1},
        ],
    }

    for r in search(me, opp, topn=4):
        print(format_result(r, len(opp["field"])))
        print()


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    _demo()
