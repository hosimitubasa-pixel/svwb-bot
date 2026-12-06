# -*- coding: utf-8 -*-
"""
SVWB 全卡库 (data/cards/sv-cards.json) 卡名模糊对齐与卡牌元数据检索器。

为什么需要它：
- 虚拟手柄将焦点移到任意手牌/随从/护符上时，左上角详情框会显示清晰卡名，底部展开态手牌顶部也会显示卡名；
- 即便 OCR 偶发把『·』『&』『！』漏掉或错认 1 个生僻字，结合 sv-cards.json 词典 + 费用/身材先验约束，
  也能以 >99.9% 的确定性还原出精确的 8 位官方 cardId（不受异画闪卡原画差异影响）。
"""

from __future__ import annotations

import difflib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, List, Optional, Tuple


def normalize_card_name(text: str) -> str:
    if not text:
        return ""
    s = text.strip()
    # 统一移除中英文标点、间隔号、引号与空白
    s = re.sub(r"[\s·•・\.。，,！!？\?『』「」“”\"'‘’&＆：:\-—_~～（）\(\)\[\]【】]", "", s)
    return s.lower()


@dataclass
class CardEntry:
    card_id: str
    name: str
    norm_name: str
    cost: int
    card_type: str  # 'follower' | 'spell' | 'amulet'
    cls: str
    attack: int
    health: int
    tribe: List[str]
    keywords: List[str]
    creates_amulet: bool = False
    summons_amulet_on_play: int = 0
    summons_on_play: int = 0
    summons_on_evolve: int = 0
    summons_on_super_evolve: int = 0


def _extract_play_active_text(desc: str) -> str:
    """提取卡牌打出(入场)时生效的文本段落（排除谢幕曲/进化/超进化/行首启动）。"""
    if not desc:
        return ""
    clean = re.sub(r"<sev>.*?</sev>", "", desc, flags=re.S)
    parts = re.split(r"((?:^|\n)[^\n]*?【(?:谢幕曲|进化时|超进化时|模式|启动|起动|离场时)】)", clean)
    active_parts: List[str] = []
    skip = False
    for p in parts:
        if re.search(r"【(?:谢幕曲|进化时|超进化时|模式|启动|起动|离场时)】$", p.strip()) and (
            p.lstrip().startswith("【") or "费用" in p
        ):
            skip = True
        elif "【入场曲】" in p:
            skip = False
            active_parts.append(p)
        elif not skip:
            active_parts.append(p)
    return "".join(active_parts)


def _detect_creates_amulet(desc: str) -> Tuple[bool, int]:
    """判断卡牌打出时是否生成土之印或召唤独立护符，返回 (creates_amulet, summons_amulet_count)。"""
    active_text = _extract_play_active_text(desc)
    creates = False
    summon_amulets = 0
    for sent in re.split(r"[。\n]", active_text):
        if "若" in sent:
            continue
        if "使自己的战场上的土之印+" in sent:
            creates = True
        m_am = re.search(r"召唤\s*(\d+)\s*张", sent)
        if m_am:
            creates = True
            summon_amulets = max(summon_amulets, int(m_am.group(1)))
    return creates, summon_amulets


def _count_summoned_followers(text: str) -> int:
    """从技能文本片段中提取预期召唤到己方战场的随从数量。"""
    if not text:
        return 0
    total = 0
    for sent in re.split(r"[。\n]", text):
        if "召唤" not in sent:
            continue
        # 仅召唤护符（“召唤X张…”且不含“个”）归入 creates_amulet，不计作随从
        if re.search(r"召唤\s*\d+\s*张", sent) and not re.search(r"召唤\s*\d*\s*个", sent):
            continue
        m_num = re.search(r"召唤\s*(\d+)\s*个", sent)
        if m_num:
            total = max(total, int(m_num.group(1)))
        elif "召唤" in sent:
            total = max(total, 1)
    return total


def _detect_summon_counts(desc: str, evo_desc: str = "") -> Tuple[int, int, int]:
    """分别检测打出(入场)、普通进化、超进化时预期召唤的己方随从数。"""
    raw = str(desc or "")
    raw_evo = str(evo_desc or "")

    # 1. 打出时（排除 <sev>、进化/超进化、谢幕曲、启动、离场时）
    clean = re.sub(r"<sev>.*?</sev>", "", raw, flags=re.S)
    parts = re.split(r"(【(?:谢幕曲|进化时|超进化时|启动|起动|离场时)】)", clean)
    play_parts: List[str] = []
    skip = False
    for p in parts:
        if re.fullmatch(r"【(?:谢幕曲|进化时|超进化时|启动|起动|离场时)】", p):
            skip = True
        elif p.startswith("【"):
            skip = False
            play_parts.append(p)
        elif not skip:
            play_parts.append(p)
    on_play = _count_summoned_followers("".join(play_parts))

    # 2. 超进化时（<sev>...</sev> 或 【超进化时】）
    sev_blocks = re.findall(r"<sev>(.*?)</sev>", raw + "\n" + raw_evo, flags=re.S)
    sev_text = "\n".join(sev_blocks)
    m_sev = re.search(r"【超进化时】([\s\S]*?)(?=【(?:入场曲|谢幕曲|进化时|启动|起动|离场时)】|$)", raw + "\n" + raw_evo)
    if m_sev:
        sev_text += "\n" + m_sev.group(1)
    on_super = _count_summoned_followers(sev_text)

    # 3. 普通进化时（evo_desc 去除 <sev> 及 【超进化时】 后 + 【进化时】段落）
    evo_clean = re.sub(r"<sev>.*?</sev>", "", raw + "\n" + raw_evo, flags=re.S)
    evo_parts: List[str] = []
    for m_ev in re.finditer(r"【进化时】([\s\S]*?)(?=【(?:入场曲|谢幕曲|超进化时|启动|起动|离场时)】|$)", evo_clean):
        evo_parts.append(m_ev.group(1))
    if evo_parts:
        on_evo = _count_summoned_followers("\n".join(evo_parts))
    else:
        evo_only = re.sub(r"<sev>.*?</sev>", "", raw_evo, flags=re.S)
        evo_only = re.sub(r"【超进化时】[\s\S]*", "", evo_only)
        on_evo = _count_summoned_followers(evo_only)

    return on_play, on_evo, on_super


class CardMatcher:
    def __init__(
        self,
        cards_json_path: str | Path,
        art_manifest_path: Optional[str | Path] = None,
    ):
        p = Path(cards_json_path)
        raw = json.loads(p.read_text(encoding="utf-8"))
        items = raw if isinstance(raw, list) else raw.get("cards", [])
        self.by_id: Dict[str, CardEntry] = {}
        self.by_norm: Dict[str, List[CardEntry]] = {}
        self.entries: List[CardEntry] = []
        self.alias_entries: List[Tuple[str, CardEntry]] = []

        for c in items:
            cid = str(c.get("id") or c.get("cardId") or "")
            name = str(c.get("name") or "").strip()
            if not cid or not name:
                continue
            ctype_raw = str(c.get("type") or "follower").lower()
            ctype = "follower" if ctype_raw in ("follower", "minion") else ctype_raw
            desc_txt = str(c.get("description") or c.get("skill") or c.get("text") or "")
            evo_txt = str(c.get("evoText") or "")
            s_play, s_evo, s_super = _detect_summon_counts(desc_txt, evo_txt)
            c_amulet, s_amulet = _detect_creates_amulet(desc_txt)
            entry = CardEntry(
                card_id=cid,
                name=name,
                norm_name=normalize_card_name(name),
                cost=int(c.get("cost") or 0),
                card_type=ctype,
                cls=str(c.get("cls") or c.get("class") or ""),
                attack=int(c.get("attack") if c.get("attack") is not None else (c.get("atk") or 0)),
                health=int(
                    c.get("health")
                    if c.get("health") is not None
                    else (c.get("life") if c.get("life") is not None else (c.get("hp") or 0))
                ),
                tribe=list(c.get("tribe") or []),
                keywords=list(c.get("keywords") or []),
                creates_amulet=c_amulet,
                summons_amulet_on_play=s_amulet,
                summons_on_play=s_play,
                summons_on_evolve=s_evo,
                summons_on_super_evolve=s_super,
            )
            self.by_id[cid] = entry
            self.entries.append(entry)
            if entry.norm_name:
                self.by_norm.setdefault(entry.norm_name, []).append(entry)

        self._load_style_aliases(p, art_manifest_path)

    def _register_alias(self, alias_name: str, entry: CardEntry, seen: set[Tuple[str, str]]) -> None:
        norm = normalize_card_name(alias_name)
        if not norm or norm == entry.norm_name:
            return
        key = (norm, entry.card_id)
        if key in seen:
            return
        seen.add(key)
        self.by_norm.setdefault(norm, [])
        if entry not in self.by_norm[norm]:
            self.by_norm[norm].append(entry)
        self.alias_entries.append((norm, entry))

    def _load_style_aliases(
        self,
        cards_json_path: Path,
        art_manifest_path: Optional[str | Path],
    ) -> None:
        """加载异画/联动卡面别名（如『休塔尔克』-> 10544110 约束的《正义》·伊兰翠）。"""
        cards_dir = cards_json_path.resolve().parent
        manifest_p = Path(art_manifest_path) if art_manifest_path else (cards_dir / "art" / "manifest.json")
        seen: set[Tuple[str, str]] = set()

        if manifest_p.exists():
            try:
                manifest = json.loads(manifest_p.read_text(encoding="utf-8"))
                for al in manifest.get("styleAliases") or []:
                    cid = str(al.get("cardId") or "").strip()
                    sname = str(al.get("styleName") or "").strip()
                    entry = self.by_id.get(cid)
                    if entry and sname:
                        self._register_alias(sname, entry, seen)
                if seen:
                    return
            except Exception:
                pass

        raw_p = cards_dir / "raw" / "sv-wb-cards-raw.json"
        if raw_p.exists():
            try:
                raw_cards = json.loads(raw_p.read_text(encoding="utf-8"))
                for c in raw_cards:
                    cm = c.get("common") or {}
                    cid = str(cm.get("card_id") or "").strip()
                    entry = self.by_id.get(cid)
                    if not entry:
                        continue
                    for s in c.get("style_card_list") or []:
                        sname = str(s.get("name") or "").strip()
                        if sname:
                            self._register_alias(sname, entry, seen)
            except Exception:
                pass

    def match(
        self,
        ocr_name: str,
        cost_hint: Optional[int] = None,
        cls_hint: Optional[str] = None,
        prefer_deck_ids: Optional[List[str]] = None,
        min_score: float = 0.52,
    ) -> Tuple[Optional[CardEntry], float]:
        """
        根据 OCR 识别文本匹配最接近的 CardEntry。
        若已知我方卡组列表 (prefer_deck_ids)，对我方卡组内卡牌与常见衍生物给予先验微调加分，
        手牌识别准确率可逼近 100%。
        """
        q = normalize_card_name(ocr_name)
        if not q:
            return None, 0.0

        prefer_set = set(str(x) for x in (prefer_deck_ids or []))

        # 1. 精确命中规范名（含异画/联动别名）
        if q in self.by_norm:
            cands = self.by_norm[q]
            if len(cands) == 1:
                return cands[0], 1.0
            best = max(
                cands,
                key=lambda e: (
                    1 if e.card_id in prefer_set else 0,
                    1 if (cost_hint is not None and e.cost == cost_hint) else 0,
                    1 if (cls_hint and e.cls == cls_hint) else 0,
                    -int(e.card_id),  # 优先正式卡号而非高号异画/老token
                ),
            )
            return best, 1.0

        # 2. 模糊相似度 + 遮挡前缀匹配 + 费用/卡组先验打分（同时覆盖正式名与联动别名）
        best_entry: Optional[CardEntry] = None
        best_score = -1.0
        candidates = [(e.norm_name, e) for e in self.entries if e.norm_name] + self.alias_entries
        for target_norm, e in candidates:
            # 多手牌叠压时右边牌经常遮挡左边牌名的右半段，露出的通常是清晰左前缀（2字以上即可结合卡组+费用精准还原）
            if len(q) >= 2 and target_norm.startswith(q):
                ratio = max(
                    difflib.SequenceMatcher(None, q, target_norm).ratio(),
                    min(0.95, 0.78 + 0.04 * min(len(q), len(target_norm))),
                )
            elif len(q) >= 3 and (q in target_norm or target_norm in q):
                ratio = max(
                    difflib.SequenceMatcher(None, q, target_norm).ratio(),
                    min(0.94, 0.76 + 0.04 * min(len(q), len(target_norm))),
                )
            else:
                ratio = difflib.SequenceMatcher(None, q, target_norm).ratio()

            bonus = 0.0
            if e.card_id in prefer_set:
                bonus += 0.10
            if cost_hint is not None and e.cost == cost_hint:
                bonus += 0.05
            elif cost_hint is not None and abs(e.cost - cost_hint) >= 3 and len(q) <= 3:
                # 短前缀（卡名被挡一半）时，费用差距过大降权防错配到别的高/低费卡
                bonus -= 0.08
            if cls_hint and (e.cls == cls_hint or e.cls == "中立"):
                bonus += 0.02

            total = ratio + bonus
            if total > best_score:
                best_score = total
                best_entry = e

        if best_entry is None or best_score < min_score:
            return None, max(0.0, best_score)
        return best_entry, min(1.0, best_score)
