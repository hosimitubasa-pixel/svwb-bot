// 核对 deck63 里所有「护符」来源的卡面原文与 effects，尤其是：护符是否会自行消失。
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { effectsOf } from '../../src/core/effects.js';

const lib = await loadCards();
const decks = loadDecks();
const d = decks.decks[63];

const ids = new Set();
for (const c of d.cards ?? []) ids.add(String(c.id ?? c.cardId));
// 土之印 / 证物的 token
for (const t of ['90031210', '90001210', '11012210']) ids.add(t);

console.log('=== deck63 卡表 ===');
const all = lib.cards ?? [];
const byId = new Map();
for (const c of all) byId.set(String(c.id), c);
for (const id of ids) {
  const c = byId.get(String(id));
  if (!c) { console.log(`${id}  <卡库里没有>`); continue; }
  const e = effectsOf(c) ?? {};
  const mark = c.type === 'amulet' ? ' ◆护符' : '';
  console.log(`\n${id}  ${c.name}  [${c.type}${mark}] cost=${c.cost} atk=${c.atk} life=${c.life}`);
  console.log(`   卡面: ${c.text}`);
  const keys = Object.keys(e).filter((k) => e[k] != null && !(Array.isArray(e[k]) && !e[k].length));
  if (keys.length) {
    console.log(`   effects: ${keys.map((k) => `${k}=${JSON.stringify(e[k])}`).join(' | ')}`);
  }
  console.log(`   card.keywords = ${JSON.stringify(c.keywords ?? null)}   card.tribe = ${JSON.stringify(c.tribe ?? null)}`);
}
