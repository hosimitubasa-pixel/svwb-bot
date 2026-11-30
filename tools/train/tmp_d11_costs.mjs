// 列 deck11 的（名称 / 费 / 张数 / cardId），用来设计开局换牌的保留策略。
//   node tools/train/tmp_d11_costs.mjs
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';

const IDX = Number(process.argv[2] ?? 11);
const lib = loadDecks();
const cards = loadCards();
const deck = lib.decks[IDX];

const byNameJa = new Map();
for (const c of cards.cards) {
  const k = String(c?.nameJa ?? '');
  if (k && !byNameJa.has(k)) byNameJa.set(k, c);
}
const byName = new Map();
for (const c of cards.cards) {
  const k = String(c?.name ?? '');
  if (k && !byName.has(k)) byName.set(k, c);
}

const rows = [];
for (const e of deck.cards) {
  const c = byNameJa.get(String(e.nameJa ?? '')) ?? byName.get(String(e.name ?? ''));
  rows.push({
    nameJa: e.nameJa,
    name: e.name,
    cost: Number(e.cost ?? c?.cost ?? 0),
    count: Number(e.count ?? 0),
    id: Number(c?.id ?? c?.cardId ?? 0) || null,
  });
}
rows.sort((a, b) => a.cost - b.cost || b.count - a.count);
console.log(`deck#${IDX} ${deck.name ?? ''} / ${deck.nameJa ?? ''}  共 ${rows.reduce((s, r) => s + r.count, 0)} 张`);
for (const r of rows) {
  console.log(`${String(r.cost).padStart(2)}费 x${String(r.count).padEnd(2)} ${String(r.id ?? '-').padStart(9)}  ${r.nameJa ?? ''}  (${r.name ?? ''})`);
}
const byCost = new Map();
for (const r of rows) byCost.set(r.cost, (byCost.get(r.cost) ?? 0) + r.count);
console.log('\n费用分布：', [...byCost.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}费:${v}`).join('  '));
