"""从卡牌效果文本解析「伤害类」效果，供出牌决策计算。

官方卡库没有结构化数值（keywords/keywordValues 全空），只能解析中文。
好在写法高度集中：275/904 张带伤害的牌里，7 类目标描述覆盖绝大多数。

本模块只回答三个问题：
  1. 这张牌能造成多少伤害？（含 X 的实时求值：增幅次数 / 土之印数）
  2. 打在谁身上？（敌方单体 / 敌方全部 / 双方 / 主战者 …）
  3. 要不要我选目标？（决定 UI 上会不会弹选择界面）

不做完整规则引擎——召唤、增益、亡语、弃牌都不归它管。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

_HERE = Path(__file__).resolve().parent
CARDS_PATH = _HERE.parents[1] / "data" / "cards" / "sv-cards.json"

# ---------------------------------------------------------------- 目标域

TARGET_LABELS = {
    "enemy_single": "敌方随从（需选目标）",
    "enemy_random": "敌方随从（随机）",
    "enemy_all": "敌方全部随从",
    "enemy_all_and_leader": "敌方全部随从＋主战者",
    "enemy_random_and_leader": "敌方随机随从＋主战者",
    "enemy_leader": "敌方主战者",
    "self_leader": "我方主战者（自伤）",
    "all_followers": "双方所有随从",
    "other_followers_all": "除自己外所有随从",
    "combat_opponent": "交战对手",
    "unknown": "未识别",
}

# 需要玩家在 UI 上点目标的类型
NEEDS_TARGET = frozenset({"enemy_single"})


@dataclass(frozen=True)
class DamageEffect:
    """一条伤害效果。amount 为 int 表示固定值，"X" 表示需按 x_source 实时求值。"""

    target: str
    amount: int | str
    count: int = 1
    x_base: int = 0
    x_source: str | None = None

    @property
    def needs_target(self) -> bool:
        return self.target in NEEDS_TARGET

    @property
    def label(self) -> str:
        return TARGET_LABELS.get(self.target, self.target)


# ---------------------------------------------------------------- 解析

# 一句里抓「对/选择 <目标> [,对其] 造成 <N|X> 点伤害」
_DMG_RE = re.compile(
    r"(?:对|选择)([^，,。；\n]{0,40}?)(?:，对其|，使其|，然后)?(?:造成|给予)(\d+|X)点伤害"
)
_TAG_RE = re.compile(r"<[^>]+>")
# <ev> 进化时、<sev> 超进化时：两者都不是「普通打出」时触发的，必须一起剥掉
_EV_RE = re.compile(r"<(ev|sev)>(.*?)</\1>", re.S)
_COUNT_RE = re.compile(r"(\d+)个")


def clean_text(text: str | None, strip_ev: bool = True) -> str:
    """去掉标签。

    strip_ev=True 时连 <ev>／<sev>（进化、超进化后的追加效果）一起去掉——普通打出
    不触发它们，留着会被当成第二份伤害重复结算。
    """
    t = text or ""
    if strip_ev:
        t = _EV_RE.sub("", t)
    return _TAG_RE.sub("", t)


def evo_text(text: str | None, kind: str = "ev") -> str:
    """只取进化(kind="ev")或超进化(kind="sev")的追加效果。"""
    return _TAG_RE.sub("", " ".join(c for tag, c in _EV_RE.findall(text or "") if tag == kind))


def _classify(seg: str) -> str:
    """把目标短语归一成枚举。判断顺序有讲究：越具体的越先判。"""
    s = seg.strip()
    if "随机" in s:
        return "enemy_random_and_leader" if "和对手的主战者" in s else "enemy_random"
    if "其他所有随从" in s:
        return "other_followers_all"
    if "所有随从和对手的主战者" in s:
        return "enemy_all_and_leader"
    if "对手的战场上的所有随从" in s:
        return "enemy_all"
    if "战场上的所有随从" in s:
        return "all_followers"
    if s.startswith("对手的战场上的"):
        return "enemy_single"
    if s.startswith("对手的主战者"):
        return "enemy_leader"
    if s.startswith("自己的主战者"):
        return "self_leader"
    if "交战对手" in s:
        return "combat_opponent"
    return "unknown"


def _x_spec(text: str) -> tuple[int, str | None]:
    """解析 X 的构成：起始值 + 来源（增幅次数 / 土之印数）。"""
    base = 0
    m = re.search(r"X起始为(\d+)", text)
    if m:
        base = int(m.group(1))
    if "魔力增幅" in text and re.search(r"X\s*\+\s*1", text):
        return base, "spellboost"
    if re.search(r"X为自己的战场上的土之印数", text):
        return base, "earth_sigil"
    if re.search(r"X为.{0,20}土之印数", text):
        return base, "earth_sigil"
    return base, None


def parse_damage(text: str | None) -> list[DamageEffect]:
    """从一遍效果文本里抽出所有伤害效果。"""
    raw = clean_text(text)
    if not raw:
        return []
    x_base, x_source = _x_spec(raw)
    out: list[DamageEffect] = []
    for m in _DMG_RE.finditer(raw):
        seg, amount = m.group(1), m.group(2)
        cnt_m = _COUNT_RE.search(seg)
        count = int(cnt_m.group(1)) if cnt_m else 1
        amt: int | str = int(amount) if amount.isdigit() else "X"
        out.append(
            DamageEffect(
                target=_classify(seg),
                amount=amt,
                count=count,
                x_base=x_base,
                x_source=x_source if amt == "X" else None,
            )
        )
    return out


# ---------------------------------------------------------------- 卡库

_cards_cache: dict[int, dict] | None = None


def load_cards(path: str | Path | None = None) -> dict[int, dict]:
    global _cards_cache
    if _cards_cache is not None and path is None:
        return _cards_cache
    p = Path(path) if path else CARDS_PATH
    data = json.loads(p.read_text(encoding="utf-8"))
    if isinstance(data, dict):
        data = data.get("cards") or list(data.values())
    cards = {}
    for c in data:
        if isinstance(c, dict) and "id" in c:
            try:
                cards[int(c["id"])] = c
            except (TypeError, ValueError):
                continue
    if path is None:
        _cards_cache = cards
    return cards


def effects_of(card_id: int, cards: dict[int, dict] | None = None) -> list[DamageEffect]:
    cs = cards if cards is not None else load_cards()
    c = cs.get(int(card_id))
    if not c:
        return []
    return parse_damage(c.get("rawSkillText") or c.get("text"))


def evo_effects_of(
    card_id: int, kind: str = "ev", cards: dict[int, dict] | None = None
) -> list[DamageEffect]:
    """卡牌「进化时」(kind="ev") 或「超进化时」(kind="sev") 触发的效果。

    这些效果只在**主动**进化该随从时结算，普通打出不触发。
    """
    cs = cards if cards is not None else load_cards()
    c = cs.get(int(card_id))
    if not c:
        return []
    return parse_damage(evo_text(c.get("rawSkillText") or c.get("text"), kind))


# ---------------------------------------------------------------- 实时求值


def count_earth_sigil(me_state: dict | None) -> int:
    """我方战场上的土之印数量。注意 stack 是「蓄积」，不是土之印数。"""
    if not me_state:
        return 0
    return sum(1 for f in me_state.get("field") or [] if f.get("is_earth_sigil"))


def resolve_amount(
    fx: DamageEffect,
    hand_card: dict | None = None,
    me_state: dict | None = None,
) -> int:
    """把 X 换算成这个局面下的实际伤害。"""
    if isinstance(fx.amount, int):
        return fx.amount
    if fx.x_source == "spellboost":
        return fx.x_base + int((hand_card or {}).get("spell_boost_count") or 0)
    if fx.x_source == "earth_sigil":
        return fx.x_base + count_earth_sigil(me_state)
    return fx.x_base


def describe(
    card_id: int,
    hand_card: dict | None = None,
    me_state: dict | None = None,
    cards: dict[int, dict] | None = None,
) -> str:
    fxes = effects_of(card_id, cards)
    if not fxes:
        return "无伤害效果"
    parts = []
    for fx in fxes:
        dmg = resolve_amount(fx, hand_card, me_state)
        n = "全部" if fx.count > 1 and "all" in fx.target else f"{fx.count}个"
        parts.append(f"{fx.label}{n} {dmg} 点")
    return "；".join(parts)


if __name__ == "__main__":
    import sys

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    cards = load_cards()
    print(f"卡库 {len(cards)} 张")

    # 用玩家给的例子做基准：暴风破（X 起始 2 + 每增幅 +1）
    print("\n--- 暴风破 ---")
    for cid, c in cards.items():
        if c.get("name") != "暴风破":
            continue
        for sb in (0, 1, 3):
            print(f"  增幅{sb}次 →", describe(cid, {"spell_boost_count": sb}))
        print("  原始文本:", repr(clean_text(c.get("rawSkillText"))))
        print("  解析结果:", effects_of(cid))
        break

    print("\n--- 诺诺（X=土之印数）---")
    for cid, c in cards.items():
        if c.get("name") != "黎明炼金术师·诺诺":
            continue
        for n_sigil in (0, 1, 3):
            me = {"field": [{"is_earth_sigil": True} for _ in range(n_sigil)]}
            print(f"  土之印{n_sigil}个 →", describe(cid, None, me))
        break

    print("\n--- 随机/抽牌类 ---")
    for cid, c in cards.items():
        if c.get("name") == "有所成长了！":
            print("  有所成长了！→", describe(cid))
            break

    # 覆盖率：带伤害的牌里有多少被认成 unknown
    total = unknown = 0
    for cid, c in cards.items():
        fxes = effects_of(cid, cards)
        for fx in fxes:
            total += 1
            if fx.target == "unknown":
                unknown += 1
    print(f"\n伤害效果共 {total} 条，未识别目标 {unknown} 条 ({unknown / max(total, 1):.1%})")
