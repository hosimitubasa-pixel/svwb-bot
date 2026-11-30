"""探针：用真实卡数据核实「虹吸」别名归一与吸血回血是否真的生效。

分三层验证，任一层失败都会让吸血在 UI 里看起来"没生效"：
  L1 别名注册：ABILITY_NAME_MAP 是否认识 '虹吸'
  L2 单位层：用真实 CardDefinition 召唤，has_keyword('吸血') 是否为 True
  L3 结算层：攻击主战者 / 攻击随从 / 效果伤害打随从，主战者血量是否回升
"""

from __future__ import annotations

import sys
from pathlib import Path

SRC = Path(__file__).resolve().parents[2] / "data" / "cards" / "raw" / "swb-rl" / "src"
sys.path.insert(0, str(SRC))

from swb.db.repository import CardDefinition, CardRepository  # noqa: E402
from swb.engine.abilities import ABILITY_NAME_MAP, normalize_keyword_name  # noqa: E402
from swb.engine.commands import Attack  # noqa: E402
from swb.engine.resolution import DamageType, GameEngine  # noqa: E402
from swb.engine.state import Unit  # noqa: E402

BAT = 90051120  # 蝙蝠：keywords 只有 {'虹吸'}


def card(cid: int, **kw) -> CardDefinition:
    defaults = dict(
        card_id=cid, card_set_id=10000, class_id=1, class_name="elf",
        name=f"c{cid}", cost=1, card_type="随从", attack=1, life=1,
        keywords=frozenset(), support_level="basic", is_collectible=True,
    )
    defaults.update(kw)
    return CardDefinition(**defaults)


def mkengine() -> GameEngine:
    eng = GameEngine(
        [card(i) for i in range(100, 140)],
        [card(i) for i in range(200, 240)],
        class_a=1, class_b=1, seed=1,
    )
    eng.reset(seed=1)
    return eng


def main() -> int:
    failures: list[str] = []

    print("[L1] 别名注册")
    print(f"    ABILITY_NAME_MAP.get('虹吸')      = {ABILITY_NAME_MAP.get('虹吸')!r}")
    print(f"    normalize_keyword_name('虹吸')    = {normalize_keyword_name('虹吸')!r}")
    print(f"    normalize_keyword_name('吸血')    = {normalize_keyword_name('吸血')!r}")
    if normalize_keyword_name("虹吸") != "吸血":
        failures.append("L1 虹吸未归一成吸血")

    repo = CardRepository(SRC / "data" / "cards.sqlite3")
    definition = repo.get(BAT)
    print(f"\n[L2] 真实卡 {BAT} {definition.name}  keywords={sorted(definition.keywords)}")
    print(f"    ability_keywords={sorted(k.value for k in definition.ability_keywords)}")

    eng = mkengine()
    unit = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    print(f"    original_keywords = {sorted(unit.original_keywords)}")
    print(f"    effective_keywords= {sorted(unit.effective_keywords)}")
    print(f"    has_keyword('吸血') = {unit.has_keyword('吸血')}")
    print(f"    has_keyword('虹吸') = {unit.has_keyword('虹吸')}")
    if not unit.has_keyword("吸血"):
        failures.append("L2 真实卡 has_keyword('吸血') 为 False")

    print("\n[L3] 结算层回血")
    # 3a 攻击主战者
    eng = mkengine()
    d = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    d.can_attack = True
    eng.players[0].health = 15
    eng.players[0].board = [d]
    eng.apply(Attack(0, d.entity_id, None))
    print(f"    3a 攻击主战者: 15 -> {eng.players[0].health}（期望 16，攻击力 {d.attack}）")
    if eng.players[0].health != 15 + d.attack:
        failures.append("L3a 攻击主战者未回血")

    # 3b 攻击随从
    eng = mkengine()
    d = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    v = Unit.summon(card(901, attack=1, life=5), entity_id=eng.state.allocate_entity_id())
    d.can_attack = True
    eng.players[0].health = 15
    eng.players[0].board = [d]
    eng.players[1].board = [v]
    eng.apply(Attack(0, d.entity_id, v.entity_id))
    print(f"    3b 攻击随从:   15 -> {eng.players[0].health}（期望 16）")
    if eng.players[0].health != 16:
        failures.append("L3b 攻击随从未回血")

    # 3c 效果伤害（source 是该随从，打到对方随从）
    eng = mkengine()
    d = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    v = Unit.summon(card(902, attack=1, life=9), entity_id=eng.state.allocate_entity_id())
    eng.players[0].health = 15
    eng.players[0].board = [d]
    eng.players[1].board = [v]
    eng.apply_damage(d, v, 3, DamageType.EFFECT, 0, attacker=d)
    print(f"    3c 效果伤害打随从: 15 -> {eng.players[0].health}（期望 18）")
    if eng.players[0].health != 18:
        failures.append("L3c 效果伤害打随从未回血")

    # 3d 效果伤害打主战者
    eng = mkengine()
    d = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    eng.players[0].health = 15
    eng.players[0].board = [d]
    eng.apply_damage(d, None, 3, DamageType.EFFECT, 0, attacker=d)
    print(f"    3d 效果伤害打主战者: 15 -> {eng.players[0].health}（期望 18）")
    if eng.players[0].health != 18:
        failures.append("L3d 效果伤害打主战者未回血")

    # 3e 过量伤害：7 点效果伤害打到 2 血随从，「过量也算」应回 7 点
    eng = mkengine()
    d = Unit.summon(definition, entity_id=eng.state.allocate_entity_id())
    v = Unit.summon(card(903, attack=1, life=2), entity_id=eng.state.allocate_entity_id())
    eng.players[0].health = 10
    eng.players[0].board = [d]
    eng.players[1].board = [v]
    eng.apply_damage(d, v, 7, DamageType.EFFECT, 0, attacker=d)
    print(f"    3e 过量伤害打随从: 10 -> {eng.players[0].health}（期望 17，7 点全额）")
    if eng.players[0].health != 17:
        failures.append("L3e 过量伤害未全额计入虹吸")

    print("\n=== 结果 ===")
    if failures:
        for item in failures:
            print(f"  FAIL {item}")
        return 1
    print("  PASS 三层全部生效")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
