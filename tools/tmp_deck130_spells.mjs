import { loadDecks } from '../src/knowledge/decks.js';
import { readFileSync } from 'node:fs';
const { decks } = await loadDecks();
console.log('decks:', decks.length);
const d = decks[130];
console.log('deck130 name:', d.name ?? d.archetype, 'cards:', (d.cards ?? []).length);
const all = JSON.parse(readFileSync(new URL('../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const list = Array.isArray(all) ? all : all.cards;
const byJa = new Map();
for (const c of list) byJa.set(String(c.nameJa ?? ''), c);
for (const c of d.cards ?? []) {
  const hit = byJa.get(String(c.nameJa ?? '')) ?? list.find((x) => String(x.name) === String(c.name));
  if (!hit) { console.log(`?? ${c.name} / ${c.nameJa}`); continue; }
  const isSpell = hit.type === 'spell';
  if (isSpell || Number(hit.cost) === 3) {
    console.log(`${hit.cardId} ${hit.name} cost=${hit.cost} ${hit.type} x${c.count ?? 1}`);
    console.log(`    ${JSON.stringify(hit.effects)}`);
  }
}
