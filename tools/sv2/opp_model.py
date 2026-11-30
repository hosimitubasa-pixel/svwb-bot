"""对手模型：从「对手打出过哪些牌」反推两件事。

1. X —— 对手当前的手牌增幅次数。**不是简单数法术**。
   施放法术只给手牌 +1（基础），但大量随从/护符的入场曲、进化时、谢幕曲、
   攻击时、交战时、回合结束时也会「使自己的所有手牌发动 N 次魔力增幅」，
   这部分完全由卡牌文本决定，见 _boost_table.py。

   所以
       X_floor = 打出的法术张数 + Σ(确定触发的额外增幅)
       X_ceil  = X_floor + Σ(条件已满足的额外增幅)

   只有「打出来了」是已知的，所以入场曲算确定；进化/谢幕/攻击/交战这类
   取决于后续操作，进 pending 单独列出，由调用方按已知信息采纳。

2. 卡组 —— 用打出的牌做贝叶斯更新（算法见 docs/deck-inference.md）。
   职业能直接从卡牌库的 cls 字段反推，不需要外部输入。

两件事共用同一份 played_cards，所以放在一个模块里。
"""
from __future__ import annotations

import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import opp_threat as OT
from _boost_table import DYNAMIC, build_table

ALL_CLASSES = ["精灵", "皇家", "巫师", "龙", "梦魇", "主教", "复仇者"]
NEUTRAL = "中立"

SIGNATURE_BONUS = 3.0      # 特征卡硬判定加分
SOFTMAX_T = 1.0
CONFIDENCE_FLOOR = 0.35    # 低于这个置信度视为「猜不出来」
MISSING_PRESENCE = 0.05    # 卡组库里没收录这张牌时给的极小先验，不是 0

TRIGGER_ZH = {
    "entry": "入场曲", "evolve": "进化时", "super_evolve": "超进化时",
    "lastwords": "谢幕曲", "attack": "攻击时", "clash": "交战时",
    "turn_end": "回合结束时", "none": "卡牌效果",
}

_BOOST = build_table()
_DB: dict[str, dict] = {}


def _db() -> dict[str, dict]:
    if not _DB:
        from _boost_table import load_cards
        for c in load_cards():
            _DB[str(c["id"])] = c
    return _DB


def card_name(card_id) -> str:
    c = _db().get(str(card_id)) or {}
    return c.get("name") or str(card_id)


# ---------------------------------------------------------------- X 估算

def estimate_x(played_ids, since: int = 0) -> dict:
    """从打出的牌估算对手手牌增幅次数 X。

    since 用来处理时序：X 是「恩爱的大地在手里期间」发生的增幅次数，
    而它可能很晚才被抽到。since=0 表示假设它全程在手 —— 这是**上界**，
    也是威胁评估该用的值（最坏情况下对手攒得出斩杀）。
    想收紧就传 since=k，只统计第 k 张牌之后的增幅。
    """
    db = _db()
    seq = list(played_ids)[since:]
    spells: list[str] = []
    confirmed = 0
    pending: list[dict] = []

    for raw in seq:
        cid = str(raw)
        c = db.get(cid) or {}
        if c.get("type") == "spell":
            spells.append(cid)
        for trig, n, kind in _BOOST.get(cid, []):
            if trig in ("none", "entry"):
                if n == DYNAMIC:      # 回合结束时 X=攻击力 之类，无法静态确定
                    pending.append({
                        "id": cid, "name": card_name(cid), "trigger": trig,
                        "trigger_zh": TRIGGER_ZH.get(trig, trig),
                        "n": DYNAMIC, "kind": kind,
                    })
                else:
                    confirmed += n
                continue
            pending.append({
                "id": cid, "name": card_name(cid), "trigger": trig,
                "trigger_zh": TRIGGER_ZH.get(trig, trig),
                "n": n, "kind": kind,
            })

    x_floor = len(spells) + confirmed
    x_ceil = x_floor + sum(p["n"] for p in pending if p["n"] > 0)
    return {
        "x_floor": x_floor,
        "x_ceil": x_ceil,
        "spells": len(spells),
        "spell_bonus": confirmed,
        "pending": pending,
        "played_n": len(played_ids),
        "counted_n": len(seq),
        "since": since,
    }


def love_earth_gate(x: int) -> dict:
    """X 是否够触发恩爱的大地的两个入场曲。"""
    return {
        "x": x,
        "grand_return": x >= OT.X_GRAND_RETURN,   # X>=20 给『宏大的回归』
        "sou_sou": x >= OT.X_SOU_SOU,             # X>=10 给『苍奏之四』
        "to_grand_return": max(0, OT.X_GRAND_RETURN - x),
        "to_sou_sou": max(0, OT.X_SOU_SOU - x),
    }


# ---------------------------------------------------------------- 职业 / 卡组

def guess_class(played_ids) -> tuple[str | None, dict]:
    """从打出的牌反推对手职业：非中立牌里出现最多的职业。"""
    db = _db()
    tally: dict[str, int] = {}
    for raw in played_ids:
        cls = (db.get(str(raw)) or {}).get("cls")
        if not cls or cls == NEUTRAL:
            continue
        tally[cls] = tally.get(cls, 0) + 1
    if not tally:
        return None, tally
    return max(tally.items(), key=lambda kv: kv[1])[0], tally


def all_decks(hero_class: str | None = None) -> list[dict]:
    if hero_class:
        return OT.load_decks(hero_class)
    out = []
    for cls in ALL_CLASSES:
        out.extend(OT.load_decks(cls))
    return out


def _presence(deck: dict, name: str) -> float:
    for c in deck.get("cards", []):
        if str(c.get("name")) == name:
            return c.get("presence") or 0.0
    return 0.0


def infer_decks(played_ids, hero_class: str | None = None, top: int = 3) -> dict:
    """用打出的牌做贝叶斯卡组推断。"""
    names = [card_name(x) for x in played_ids]
    if not names:
        return {"candidates": [], "unknown": True, "top": None,
                "hero_class": hero_class, "reason": "对手还没出牌"}

    if hero_class is None:
        hero_class, tally = guess_class(played_ids)
    else:
        tally = {}

    decks = all_decks(hero_class)
    if not decks:
        return {"candidates": [], "unknown": True, "top": None,
                "hero_class": hero_class, "reason": "卡组库里没有这个职业"}

    # 职业内 IDF：同一张牌在本职业里越常见，区分度越低
    total = len(decks)
    idf = {}
    for nm in set(names):
        containing = sum(_presence(d, nm) for d in decks)
        idf[nm] = math.log(total / max(1e-9, containing)) if containing > 0 else math.log(total)

    scored = []
    for d in decks:
        score = math.log(d.get("prior") or 1.0 / total)
        evidence = []
        sig_list = d.get("signature") or []
        for nm in names:
            if nm in sig_list:
                score += SIGNATURE_BONUS
                evidence.append(f"{nm}(特征卡)")
                continue
            w = idf[nm]
            pres = _presence(d, nm) or MISSING_PRESENCE
            score += w * math.log(pres)
            if w >= 0.8:
                evidence.append(f"{nm}(w={w:.1f})")
        scored.append({"deck": d, "score": score, "evidence": evidence})

    max_s = max(s["score"] for s in scored)
    exps = [math.exp((s["score"] - max_s) * SOFTMAX_T) for s in scored]
    denom = sum(exps) or 1.0
    cands = [
        {
            "deck_id": s["deck"].get("id"),
            "name": s["deck"].get("name"),
            "file": s["deck"].get("_file"),
            "archetype": s["deck"].get("archetype"),
            "confidence": e / denom,
            "evidence": s["evidence"],
            "score": s["score"],
            "_deck": s["deck"],
        }
        for s, e in zip(scored, exps)
    ]
    cands.sort(key=lambda c: -c["confidence"])
    best = cands[0]
    return {
        "candidates": cands[:top],
        "top": best,
        "hero_class": hero_class,
        "class_tally": tally,
        "unknown": best["confidence"] < CONFIDENCE_FLOOR,
        "reason": "" if best["confidence"] >= CONFIDENCE_FLOOR else "置信度不足",
    }


# ---------------------------------------------------------------- 一站式

def seen_copies(played_ids, card_id=OT.LOVE_EARTH) -> int:
    """这张牌已经看到几张（只算打出来的，场面/墓地由调用方另加）。"""
    cid = str(card_id)
    return sum(1 for x in played_ids if str(x) == cid)


def assess(played_ids, *, deck_n: int = 25, hand_n: int = 5,
           extra_seen: int = 0, hero_class: str | None = None) -> dict:
    """把 X、卡组、恩爱上手率一次算完。"""
    x = estimate_x(played_ids)
    inf = infer_decks(played_ids, hero_class)
    seen = seen_copies(played_ids) + extra_seen
    decks = all_decks(inf.get("hero_class"))
    p, rows = OT.p_in_hand(decks, deck_n, hand_n, OT.LOVE_EARTH, seen=seen)
    return {
        "played": [str(x_) for x_ in played_ids],
        "x": x,
        "gate": love_earth_gate(x["x_floor"]),
        "inference": inf,
        "love_earth_p": p,
        "seen": seen,
        "pool": deck_n + hand_n,
        "rows": rows,
    }


# ---------------------------------------------------------------- 培养够的概率
#
# 这是这套模型里最关键、也最容易被漏掉的一环：
# 一张 X≥20 的牌就算抽到了，如果第 8 回合才入手，它也永远刷不到 20。
# 所以「对手能用它打死我」= P(卡组带) x P(抽到) x P(抽得够早能刷够)。

DECK_SIZE = 40
OPENING_FIRST = 3      # 先手起手 3 张
OPENING_SECOND = 4     # 后手起手 4 张


def draw_index(turn: int, first: bool = True) -> int:
    """到第 turn 回合结束为止，累计抽到的张数。起手 3 张也算抽到。"""
    base = OPENING_FIRST if first else OPENING_SECOND
    return base + max(0, turn)


def drawn_now(deck_count: int, first: bool = True) -> int:
    """已经从牌组里抽走的张数 = 40 - 当前牌库。起手那几张本来就是抽的。"""
    return max(0, DECK_SIZE - deck_count)


def p_ready(need: int, rate: float, play_turn: int, drawn: int, copies: float,
            *, first: bool = True) -> float:
    """P(这张牌已经在手里 且 成长次数已经够 need)。

    need      还要成长几次才达标；0 表示不需要培养，上手即用
    rate      每回合成长几次
    play_turn 打算打出它的回合（对手下回合 = 当前回合+1）
    drawn     目前已经从牌组抽走多少张
    copies    牌组里这张牌的期望张数
    """
    if copies <= 0:
        return 0.0
    if need <= 0:
        u_max = drawn
    else:
        if rate <= 0:
            return 0.0
        turns_needed = math.ceil(need / rate)
        start_turn = play_turn - turns_needed
        if start_turn < 1:
            return 0.0          # 就算第 1 回合就在手里也刷不够
        u_max = min(draw_index(start_turn, first), drawn)
    if u_max <= 0:
        return 0.0
    return OT.hypergeom_at_least_one(DECK_SIZE, max(1, int(round(copies))), u_max)


_PAT_X = re.compile(r"若X为(\d+)或以上")
_PAT_X_BARE = re.compile(r"若为(\d+)或以上")
_PAT_COUNT = re.compile(r"张数为(\d+)张或以上")
_PAT_FACE = re.compile(r"对对手的主战者造成(\d+)点伤害")


def gate_of(card: dict) -> tuple[str, int]:
    """这张牌的成长门槛。返回 (种类, 次数)；不需要培养返回 ("", 0)。"""
    t = "\n".join(x for x in (card.get("text"), card.get("evoText"),
                              card.get("superEvoText")) if x)
    needs = []
    for m in _PAT_X.finditer(t):
        needs.append(("增幅", int(m.group(1))))
    for m in _PAT_X_BARE.finditer(t):
        needs.append(("增幅", int(m.group(1))))
    for m in _PAT_COUNT.finditer(t):
        needs.append(("张数", int(m.group(1))))
    if not needs:
        return "", 0
    return min(needs, key=lambda kn: kn[1])


def damage_of(card: dict) -> int:
    """粗算这张牌一个回合能打到我方主战者多少血。"""
    t = "\n".join(x for x in (card.get("text"), card.get("evoText"),
                              card.get("superEvoText")) if x)
    face = sum(int(m.group(1)) for m in _PAT_FACE.finditer(t))
    kws = " ".join(card.get("keywords") or [])
    storm = "疾驰" in kws or "疾驰" in t or "storm" in kws.lower()
    atk = card.get("atk") or 0
    if storm:
        face = max(face, atk)
    elif atk > 0 and card.get("type") == "minion":
        face = max(face, atk)     # 普通随从没有守护挡着也能打脸
    return face


_NAME2ID: dict[str, str] | None = None


def _name2id() -> dict[str, str]:
    global _NAME2ID
    if _NAME2ID is None:
        _NAME2ID = {}
        for cid, c in _db().items():
            nm = c.get("name")
            if nm and nm not in _NAME2ID:
                _NAME2ID[nm] = cid
    return _NAME2ID


def _copies_of(deck: dict, card_id: str) -> tuple[float, float]:
    """(这套卡带它的概率, 带了的话平均带几张)。"""
    for c in deck.get("cards", []):
        if str(c.get("id")) == str(card_id):
            pres = c.get("presence") or 0.0
            avg = c.get("avgCount") or 0.0
            return pres, (avg / pres if pres > 0 else 0.0)
    return 0.0, 0.0


def key_cards(deck: dict) -> list[str]:
    """这套卡组的 key 卡：招牌卡 + 所有带成长门槛的卡。"""
    out: list[str] = []
    seen: set[str] = set()
    n2i = _name2id()
    for nm in deck.get("signature") or []:
        cid = n2i.get(nm)
        if cid and cid not in seen:
            seen.add(cid)
            out.append(cid)
    for c in deck.get("cards", []):
        cid = str(c.get("id"))
        if cid in seen or cid not in _db():
            continue
        _, need = gate_of(_db()[cid])
        if need > 0:
            seen.add(cid)
            out.append(cid)
    return out


def key_threats(played_ids, *, cur_turn: int, deck_count: int, first: bool = True,
                hero_class: str | None = None, top: int = 3,
                rate: float | None = None, play_turn: int | None = None,
                max_cost: int | None = None) -> dict:
    """逐张 key 卡算「对手下回合能用它打出多少伤害」的期望。"""
    inf = infer_decks(played_ids, hero_class, top=top)
    x = estimate_x(played_ids)
    if rate is None:
        rate = x["x_floor"] / max(1, cur_turn)
    if play_turn is None:
        play_turn = cur_turn + 1
    drawn = drawn_now(deck_count, first)

    rows: list[dict] = []
    for cand in inf["candidates"]:
        deck = cand["_deck"]
        conf = cand["confidence"]
        for cid in key_cards(deck):
            card = _db().get(cid) or {}
            kind, need = gate_of(card)
            dmg = damage_of(card)
            pres, cond = _copies_of(deck, cid)
            if pres <= 0:
                continue
            if max_cost is not None and (card.get("cost") or 0) > max_cost:
                continue          # 费用不够，下回合根本打不出来
            seen_n = sum(1 for p in played_ids if str(p) == str(cid))
            left = max(0.0, cond - seen_n)     # 已经打掉的张数不再留在手里
            if left <= 0:
                continue
            p = p_ready(need, rate, play_turn, drawn, left, first=first)
            rows.append({
                "id": cid,
                "name": card.get("name") or cid,
                "deck": cand["name"],
                "conf": conf,
                "cost": card.get("cost"),
                "kind": kind,
                "need": need,
                "damage": dmg,
                "presence": pres,
                "copies": cond,
                "p_ready": p,
                "p_joint": conf * pres * p,
                "expected": conf * pres * p * dmg,
            })
    rows.sort(key=lambda r: -r["expected"])
    total = sum(r["expected"] for r in rows)
    return {
        "rows": rows,
        "total_expected": total,
        "rate": rate,
        "drawn": drawn,
        "cur_turn": cur_turn,
        "play_turn": play_turn,
        "inference": inf,
        "x": x,
    }


def render_threats(t: dict) -> str:
    out = [f"对手第 {t['cur_turn']} 回合，已抽 {t['drawn']} 张，"
           f"估算增幅速率 {t['rate']:.2f} 次/回合",
           f"下回合(第 {t['play_turn']} 回合)可用的 key 卡威胁：",
           f"{'卡牌':<24}{'挡位':>6}{'伤害':>5}{'带':>6}{'在手':>7}{'合计':>7}{'期望':>7}"]
    for r in t["rows"][:10]:
        if r["expected"] < 0.01:
            continue
        gate = f"{r['kind']}{r['need']}" if r["need"] else "—"
        out.append(f"{r['name'][:22]:<24}{gate:>6}{r['damage']:>5}"
                   f"{r['presence']*100:>5.0f}%{r['p_ready']*100:>6.1f}%"
                   f"{r['p_joint']*100:>6.1f}%{r['expected']:>7.2f}")
    out.append(f"合计期望伤害 {t['total_expected']:.2f}")
    return "\n".join(out)


def ready_curve(card_id, needs=(10, 20), *, rate: float, first: bool = True,
                copies: float = 2.0, turns=range(3, 11)) -> str:
    """展示「抽到」和「抽到且刷够」的差距，以及增幅速率对差距的影响。"""
    card = _db().get(str(card_id)) or {}
    out = [f"{card.get('name')}（{card.get('cost')}费）  增幅 {rate:.1f} 次/回合  "
           f"带 {copies} 张",
           f"{'回合':>4}{'抽到':>8}  " + "  ".join(f"X>={n}" for n in needs)]
    for T in turns:
        d = draw_index(T, first)
        p_draw = OT.hypergeom_at_least_one(DECK_SIZE, max(1, int(round(copies))), d)
        cells = "  ".join(
            f"{p_ready(n, rate, T, d, copies, first=first) * 100:6.1f}%" for n in needs
        )
        out.append(f"{T:>4}{p_draw * 100:7.1f}%  {cells}")
    return "\n".join(out)


def render(a: dict) -> str:
    x = a["x"]
    g = a["gate"]
    inf = a["inference"]
    out = []
    out.append(f"对手已打出 {x['played_n']} 张（法术 {x['spells']} 张）")
    out.append(f"X 下限 {x['x_floor']}  上限 {x['x_ceil']}"
               f"  = 法术 {x['spells']} + 额外 {x['spell_bonus']}")
    if x["pending"]:
        out.append("  待定增幅（含条件触发，未计入下限）：")
        for p in x["pending"]:
            n = "X" if p["n"] == DYNAMIC else p["n"]
            out.append(f"    {p['name']}  {p['trigger_zh']} +{n}")
    out.append(f"恩爱的大地门槛：宏大的回归(>=20) {g['grand_return']}"
               f" 还差 {g['to_grand_return']}；"
               f"苍奏之四(>=10) {g['sou_sou']} 还差 {g['to_sou_sou']}")
    out.append(f"推断职业 {inf.get('hero_class')}"
               + (f"（{inf['class_tally']}）" if inf.get("class_tally") else ""))
    if inf["candidates"]:
        for i, c in enumerate(inf["candidates"], 1):
            tag = " [低于置信线]" if inf["unknown"] and i == 1 else ""
            out.append(f"  {i}. {c['name']}  {c['confidence']*100:.1f}%{tag}")
            if c["evidence"]:
                out.append(f"     证据: {'; '.join(c['evidence'][:4])}")
    else:
        out.append(f"  {inf.get('reason')}")
    out.append(f"恩爱上手率 {a['love_earth_p']*100:.1f}%"
               f"（池 {a['pool']}，已见 {a['seen']} 张）")
    return "\n".join(out)


def main() -> None:
    demos = [
        ("纯法术序列", ["10831120", "10833310", "10834110", "90031310", "10531310"]),
        ("含非法术增幅（入场曲/进化时/回合结束）",
         ["10833310", "10031110", "10134120", "10431120", "10131140"]),
    ]
    for title, seq in demos:
        print(f"\n{'=' * 64}\n=== {title} ===")
        for cid in seq:
            c = _db().get(cid) or {}
            print(f"  {cid}  {c.get('name')}  {c.get('type')} {c.get('cost')}费")
        print()
        print(render(assess(seq, deck_n=25, hand_n=5)))

    print(f"\n{'=' * 64}\n=== key 卡威胁期望（第 5 回合结束，牌库剩 32 张，下回合 6 费）===")
    print(render_threats(key_threats(demos[1][1], cur_turn=5, deck_count=32,
                                     max_cost=6)))

    print(f"\n{'=' * 64}\n=== 增幅速率对「刷够」的影响（恩爱的大地）===")
    for r in (1.5, 3.0, 5.0):
        print(ready_curve(OT.LOVE_EARTH, rate=r))
        print()


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main()
