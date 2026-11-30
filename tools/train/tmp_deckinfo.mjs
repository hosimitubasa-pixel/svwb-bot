// 一次性只读探针：把卡组 142 的每种牌打出来（费用/身材/关键字/效果骨架），
// 用于核对「不乱交 1 费（妖精/天枪/发芽）」到底涉及哪些牌、妖精 token 从哪来。
// 注意：deck JSON 的 cards[] 只有 name / count，没有 cardId ⇒ 必须按 name 匹配卡表。
import { readFile } from 'node:fs/promises';
import { loadCards } from '../../src/knowledge/cards.js';

const res = await loadCards();
const cards = Array.isArray(res) ? res : (res?.cards ?? []);
const byName = new Map();
const byId = new Map();
for (const c of cards) {
  if (c?.name != null) byName.set(String(c.name), c);
  byId.set(String(c?.id ?? c?.cardId ?? ''), c);
}

const deckRaw = await readFile(new URL('../../data/decks/svwb-龟-连击妖-10.json', import.meta.url), 'utf8');
const deck = JSON.parse(deckRaw);

const refIds = new Set();
const walk = (o) => {
  if (o == null || typeof o !== 'object') return;
  if (Array.isArray(o)) { o.forEach(walk); return; }
  for (const [k, v] of Object.entries(o)) {
    if (k === 'cardId' && v != null) refIds.add(String(v));
    else walk(v);
  }
};

const rows = [];
for (const e of deck.cards ?? []) {
  const c = byName.get(String(e.name)) ?? null;
  if (!c) { rows.push({ name: e.name, count: e.count, missing: true }); continue; }
  const eff = c.effects ?? {};
  walk(eff);
  const gates = [];
  const collect = (o) => {
    if (o == null || typeof o !== 'object') return;
    if (Array.isArray(o)) { o.forEach(collect); return; }
    if (o.gate) gates.push(o.gate);
    for (const v of Object.values(o)) collect(v);
  };
  collect(eff);
  rows.push({
    id: String(c.id ?? c.cardId ?? ''),
    count: e.count,
    name: c.name,
    cost: c.cost ?? null,
    atk: c.atk ?? c.attack ?? null,
    type: c.type,
    keywords: c.keywords ?? [],
    effKeys: Object.keys(eff),
    gates: gates.length ? gates : undefined,
  });
}

for (const r of rows) console.log(JSON.stringify(r));
console.log('---- 卡组内卡面引用的外部 cardId（token / 派生牌候选） ----');
for (const t of [...refIds].sort()) {
  const c = byId.get(t) ?? null;
  const inDeck = (deck.cards ?? []).some((e) => byName.get(String(e.name)) && String(byName.get(String(e.name)).id) === t);
  console.log(`${t} inDeck=${inDeck} ${c ? `${c.name} cost=${c.cost} atk=${c.atk ?? c.attack} kw=${JSON.stringify(c.keywords ?? [])} effKeys=${JSON.stringify(Object.keys(c.effects ?? {}))}` : '(卡表无此 id)'}`);
}
console.error(`[deck] ${rows.length} 种 / 总 ${(deck.cards ?? []).reduce((s, e) => s + (Number(e.count) || 0), 0)} 张`);
