"""对手手牌威胁概率：从可见信息推测对手手里握着多少伤害。

核心是超几何分布。对手牌库剩 N 张、手里 h 张，在「牌序均匀随机」的前提下，
手牌等价于从 N+h 张的池子里不放回地抽 h 张。于是

    P(手牌里至少有 1 张目标牌) = 1 - C(N+h-K, h) / C(N+h, h)

K 是池子里还剩的目标牌张数 = 卡组投入数 - 已看到的张数（打出来的 / 场面上的 / 墓地里的）。

为什么用 N+h 而不是只用 N：我们不知道手牌是从牌库哪些位置抽的。除了「已看到的部分」，
剩余 N 张牌库 + h 张手牌在信息上是完全对称的，把它们当成一个池子才是无偏的。
用 N 当池子会系统性低估——那等于假设手牌全来自牌库之外。

K 不能直接用 avgCount：`avgCount` 是「整套卡组的均值」，已经把「这套卡组不带这张牌」
的 0 摊进去平均了。要对「带了这张牌」的条件分布做超几何，得先除回 presence：

    条件投入数 = avgCount / presence

然后整体概率再乘回 presence（这套卡组带的概率）。
对应到实现就是 p_in_hand() 里的 presence * hypergeom(...)。

一个已经验证过的例子：恩爱的大地·坦忒拉&拉缇卡（6 费 5/5 疾驰）。
增幅 X>=20 时入场曲给 1 张『宏大的回归』（1 费，使 1 个随从一回合攻击 2 次），
配合超进化 +3/+3 变成 8/8，攻击 2 次 = 16 点，合计 7 费。
"""
from __future__ import annotations

import glob
import json
import math
import os

DECKS_DIR = r"E:\dswork\cardbot\data\decks"

LOVE_EARTH = "10834110"    # 恩爱的大地·坦忒拉&拉缇卡 6费 5/5 疾驰
GRAND_RETURN = "90034350"  # 宏大的回归 1费 使 1 个随从 1 回合攻击 2 次
SOU_SOU = "90034340"       # 苍奏之四 1费 对敌方全体随从打 5

X_GRAND_RETURN = 20  # 增幅到这个数才给『宏大的回归』
X_SOU_SOU = 10       # 增幅到这个数才给『苍奏之四』


def hypergeom_at_least_one(pool: int, hits: int, draws: int) -> float:
    """从 pool 张里抽 draws 张，至少命中 1 张 hits 的概率。"""
    if pool <= 0 or draws <= 0 or hits <= 0:
        return 0.0
    if hits >= pool:
        return 1.0
    if draws > pool:
        draws = pool
    if pool - hits < draws:
        return 1.0
    miss = math.comb(pool - hits, draws) / math.comb(pool, draws)
    return 1.0 - miss


def expected_hits(pool: int, hits: int, draws: int) -> float:
    """期望命中张数（超几何均值）。"""
    if pool <= 0:
        return 0.0
    return hits * draws / pool


def load_decks(hero_class: str = "巫师") -> list[dict]:
    out = []
    pat = os.path.join(DECKS_DIR, f"svwb-{hero_class}-*.json")
    for f in sorted(glob.glob(pat)):
        with open(f, encoding="utf-8") as fh:
            d = json.load(fh)
        d["_file"] = os.path.basename(f)
        out.append(d)
    return out


def card_of(deck: dict, card_id: str) -> dict | None:
    for c in deck.get("cards", []):
        if str(c.get("id")) == card_id:
            return c
    return None


def conditional_copies(entry: dict | None) -> float:
    """「如果这套卡组带这张牌，会带几张」——由 avgCount/presence 还原。"""
    if not entry:
        return 0.0
    presence = entry.get("presence") or 0.0
    if presence <= 0:
        return 0.0
    return (entry.get("avgCount") or 0.0) / presence


def p_in_hand(decks: list[dict], deck_n: int, hand_n: int,
              card_id: str = LOVE_EARTH, seen: int = 0) -> tuple[float, list]:
    """对手手牌里至少有 1 张 card_id 的概率，按卡组先验加权。

    seen = 已经看到的这张牌的张数（打出来的 + 场面上的 + 墓地里的）。
    """
    pool = deck_n + hand_n
    rows = []
    total_w = 0.0
    acc = 0.0
    for d in decks:
        w = d.get("prior") or 0.0
        if w <= 0:
            w = 1.0  # 缺 prior 时等权兜底
        e = card_of(d, card_id)
        presence = (e.get("presence") or 0.0) if e else 0.0
        copies = max(0, conditional_copies(e) - seen)
        p_k = hypergeom_at_least_one(pool, int(round(copies)), hand_n)
        p = presence * p_k
        rows.append((d, presence, copies, p_k, p))
        total_w += w
        acc += w * p
    return (acc / total_w if total_w else 0.0), rows


def love_earth_damage(x: int, has_sep: bool, pp: int) -> tuple[int, int, bool, str]:
    """恩爱的大地这一套能打出多少伤害。

    返回 (伤害, 需要费用, 是否够费, 说明)。
    注意『宏大的回归』是入场曲直接给到手里，不需要额外摸牌，但要 1 费打出来。
    """
    atk = 5 + (3 if has_sep else 0)
    if x >= X_GRAND_RETURN:
        dmg, cost = atk * 2, 7
        note = f"{atk}/{atk} 疾驰 × 2 次攻击（宏大的回归）"
    else:
        dmg, cost = atk, 6
        note = f"{atk}/{atk} 疾驰 × 1 次攻击"
    if x >= X_SOU_SOU:
        note += " + 苍奏之四(全場打5)"
    return dmg, cost, pp >= cost, note


def main():
    decks = load_decks("巫师")
    print(f"巫师卡组 {len(decks)} 套\n")

    print("一、恩爱的大地在各巫师卡组里的条件投入")
    print(f"{'文件':<20}{'卡组名':<26}{'presence':>9}{'avgCount':>10}{'条件张数':>10}")
    for d in decks:
        e = card_of(d, LOVE_EARTH)
        pres = (e.get("presence") or 0.0) if e else 0.0
        avg = (e.get("avgCount") or 0.0) if e else 0.0
        cond = conditional_copies(e)
        print(f"{d['_file']:<20}{str(d.get('name'))[:24]:<26}"
              f"{pres:>9.3f}{avg:>10.2f}{cond:>10.2f}")

    print("\n二、上手率（对手牌库 N 张、手牌 h 张，未见过恩爱大地）")
    hdr = "  N\\h " + "".join(f"{h:>8}" for h in (3, 4, 5, 6, 7))
    print(hdr)
    for n in (30, 28, 25, 22, 18, 15, 12, 8):
        line = f"  {n:>3} "
        for h in (3, 4, 5, 6, 7):
            p, _ = p_in_hand(decks, n, h)
            line += f"{p*100:>7.1f}%"
        print(line)

    print("\n三、已看到 1 张（对手打出过恩爱大地）后的上手率")
    print(hdr)
    for n in (30, 25, 18, 12, 8):
        line = f"  {n:>3} "
        for h in (3, 4, 5, 6, 7):
            p, _ = p_in_hand(decks, n, h, seen=1)
            line += f"{p*100:>7.1f}%"
        print(line)

    print("\n四、对应伤害线（恩爱的大地）")
    print(f"{'增幅X':>6}{'超进化':>7}{'伤害':>7}{'费用':>7}{'说明'}")
    for x in (0, 10, 19, 20, 25):
        for sep in (False, True):
            dmg, cost, ok, note = love_earth_damage(x, sep, pp=10)
            print(f"{x:>6}{'有' if sep else '无':>7}{dmg:>7}{cost:>7}  {note}")


if __name__ == "__main__":
    main()
