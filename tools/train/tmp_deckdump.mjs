// 打印 deck 130 每一张牌的实际 effects（引擎视角），用于判断改卡组该动谁。
import { readFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';

const lib = loadDecks();
const deck = lib.decks[130];
const j = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = j.cards ?? j;
const byJa = new Map();
for (const c of arr) byJa.set(String(c.nameJa), c);

console.log(`deck ${deck.name ?? 130}  total=${deck.totalCards}`);
let total = 0;
for (const e of deck.cards) {
  const c = byJa.get(String(e.nameJa));
  total += e.count;
  if (!c) { console.log(`  ?? ${e.nameJa} x${e.count}  (卡池查不到)`); continue; }
  const eff = c.effects && Object.keys(c.effects).length ? JSON.stringify(c.effects) : '-';
  console.log(`\n[${c.id}] ${c.nameJa} x${e.count}  ${c.cost}费 ${c.atk}/${c.life} ${c.type} rot=${c.rotation}`);
  console.log(`  text: ${String(c.text ?? '').replace(/\n+/g, ' ').slice(0, 140)}`);
  console.log(`  eff : ${eff.slice(0, 420)}`);
}
console.log(`\n合计 ${total} 张 / ${deck.cards.length} 种`);
