// Dump raw card definitions for the cards implicated in the five reported bugs.
// Join is by Chinese `name` as printed in ana_log (log uses the zh name field).
import { readFileSync } from 'node:fs';

const cards = JSON.parse(readFileSync(new URL('../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const list = Array.isArray(cards) ? cards : (cards.cards ?? []);
const want = ['天枪深渊', '大游戏世界', '冰界鹿王', '古旧天枪', '虫风花·魅禄', '森林的奥秘', '神域的物证'];

console.log(`total cards: ${list.length}`);
for (const w of want) {
  const hit = list.filter((c) => String(c.name ?? '').includes(w) || String(c.nameJa ?? '').includes(w));
  if (!hit.length) {
    console.log(`\n### ${w}  -- NOT FOUND`);
    continue;
  }
  for (const c of hit) {
    console.log(`\n### ${w}  ->  id=${c.cardId ?? c.id}  name=${c.name} / ${c.nameJa}`);
    console.log(`    cost=${c.cost} atk=${c.attack} hp=${c.health} cls=${c.cls ?? c.class} type=${c.type} tribe=${c.tribe}`);
    const keys = Object.keys(c).filter((k) => !['cardId', 'id', 'name', 'nameJa', 'cost', 'attack', 'health', 'cls', 'class', 'type', 'tribe'].includes(k));
    for (const k of keys) {
      const v = c[k];
      console.log(`    ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
}
