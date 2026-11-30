"""验证 UI 关键字展示层：引擎归一关键字是否被还原成卡面用词。

背景：引擎内部一律使用归一关键字（``AbilityKeyword`` 的 value，如 ``吸血``），
而卡面印的是别名（``虹吸``）。模拟器 UI 直接显示归一值，会让界面术语与卡牌
文本对不上——用户看到卡面写【虹吸】，界面上却是【吸血】，读起来像「没显示」。

本探针逐层断言，任何一层不达标就报错退出：

L1 别名表：``虹吸`` 归一成 ``吸血``，且 ``吸血`` 属于运行时单位关键字
L2 卡面词层：希姆的 ``definition.keywords`` 里确实是 ``虹吸``（不是 ``吸血``）
L3 归一层：``Unit.effective_keywords`` 里是 ``吸血``（引擎视角）
L4 展示层：``display_keywords`` 输出 ``虹吸``，并且排在触发标记之前
L5 全库层：所有带别名的关键字都还原成卡面词，无遗漏、无重复

运行：
    $env:PYTHONIOENCODING='utf-8'
    & E:\\dswork\\cardbot\\.tools\\python\\python.exe probe-display-keywords.py
"""

from __future__ import annotations

from pathlib import Path
import sys

SRC = Path(__file__).resolve().parents[2] / "data" / "cards" / "raw" / "swb-rl" / "src"
sys.path.insert(0, str(SRC))

from swb.db.repository import CardRepository  # noqa: E402
from swb.engine.abilities import (  # noqa: E402
    ABILITY_NAME_MAP,
    RUNTIME_UNIT_KEYWORDS,
    normalize_keyword_name,
)
from swb.engine.state import Unit  # noqa: E402
from swb.simulator.card_text import display_keywords  # noqa: E402

DB = SRC / "data" / "cards.sqlite3"
HIM = 10634110  # 魔恋的爱慕·希姆：卡面【虹吸】，是本缺陷的原始报告卡

failures: list[str] = []


def check(label: str, condition: bool, detail: str = "") -> None:
    mark = "PASS" if condition else "FAIL"
    print(f"[{mark}] {label}{f' — {detail}' if detail else ''}")
    if not condition:
        failures.append(label)


print(f"db  = {DB}")
print(f"src = {SRC}")

# ---------------------------------------------------------------- L1 别名表
print("\n== L1 别名表 ==")
check("虹吸 归一到 吸血", normalize_keyword_name("虹吸") == "吸血")
check("吸血 是运行时单位关键字", "吸血" in RUNTIME_UNIT_KEYWORDS)
check("毁灭 归一到 必杀", normalize_keyword_name("毁灭") == "必杀")
check("吸血 自身归一不变", normalize_keyword_name("吸血") == "吸血")

repository = CardRepository(DB)

# -------------------------------------------------------------- L2 卡面词层
print("\n== L2 卡面词层 ==")
him = repository.get(HIM)
check("希姆卡面关键字含 虹吸", "虹吸" in him.keywords, f"{sorted(him.keywords)}")
check("希姆卡面关键字不含 吸血", "吸血" not in him.keywords)

# ---------------------------------------------------------------- L3 归一层
print("\n== L3 归一层（引擎视角）==")
unit = Unit.summon(him, entity_id=1)
check("effective_keywords 用 吸血", "吸血" in unit.effective_keywords)
check("has_keyword(吸血) 为真", unit.has_keyword("吸血"))
check("has_keyword(虹吸) 也为真", unit.has_keyword("虹吸"))

# ---------------------------------------------------------------- L4 展示层
print("\n== L4 展示层（UI 视角）==")
shown = display_keywords(unit.effective_keywords, him.keywords)
check("展示值含 虹吸", "虹吸" in shown, f"{shown}")
check("展示值不含 吸血", "吸血" not in shown)
check(
    "展示值首位是战斗关键字 虹吸",
    bool(shown) and shown[0] == "虹吸",
    f"首位={shown[0] if shown else None}",
)

# ---------------------------------------------------------------- L5 全库层
print("\n== L5 全库层 ==")
alias_owners: dict[str, int] = {}
for card_id in repository.card_ids():
    definition = repository.get(card_id)
    aliased = {
        word
        for word in definition.keywords
        if normalize_keyword_name(word) != word
    }
    if not aliased:
        continue
    restored = display_keywords(
        (normalize_keyword_name(word) for word in definition.keywords),
        definition.keywords,
    )
    for word in aliased:
        alias_owners.setdefault(word, 0)
        alias_owners[word] += 1
    lost = aliased - set(restored)
    if lost:
        check(f"卡 {card_id} 的别名被还原", False, f"丢失 {sorted(lost)}")
        break
else:
    check("所有别名关键字都还原成卡面词", True, f"{len(alias_owners)} 种别名")

check(
    "含别名关键字但未登记的卡面词",
    all(word in ABILITY_NAME_MAP for word in alias_owners),
    f"{sorted(alias_owners)}",
)

# ------------------------------------------------------------ L6 同值多词
# 幻彩弓手·丘比丹的卡面同时印了「奥义」和「解放奥义」，两者归一后同值。
# 展示必须两个都留，且结果不能取决于输入顺序（dict/set 迭代顺序曾导致
# 先到先得，同一张卡两次刷新显示不同的词）。
print("\n== L6 归一后同值的多个卡面词 ==")
kubidan = repository.get(10413110)
shown = display_keywords(
    (normalize_keyword_name(word) for word in kubidan.keywords),
    kubidan.keywords,
)
check("奥义 与 解放奥义 同时保留", {"奥义", "解放奥义"} <= set(shown), f"{shown}")
forward = display_keywords({"奥义"}, ["奥义", "解放奥义"])
backward = display_keywords({"奥义"}, ["解放奥义", "奥义"])
check(
    "归一后同值的词不受输入顺序影响",
    forward == backward,
    f"{forward} / {backward}",
)

print("\n== 汇总 ==")
print(f"别名种类与命中卡数：{ {word: alias_owners[word] for word in sorted(alias_owners)} }")
if failures:
    print(f"FAILED {len(failures)}: {failures}")
    raise SystemExit(1)
print("全部通过")
