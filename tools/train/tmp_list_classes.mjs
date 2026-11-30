// List deck index -> class / name so per-class opponents can be picked.
import { loadDecks } from '../../src/knowledge/decks.js';

const { decks } = await loadDecks();
const byClass = new Map();
for (let i = 0; i < decks.length; i += 1) {
  const d = decks[i];
  if (!d) continue;
  const cls = String(d.class ?? '?');
  if (!byClass.has(cls)) byClass.set(cls, []);
  byClass.get(cls).push({ i, name: String(d.name ?? ''), avg: d.avgCost, cards: Array.isArray(d.cards) ? d.cards.length : 0 });
}
for (const [cls, list] of [...byClass.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
  console.log(`=== ${cls} (${list.length}) ===`);
  for (const d of list) console.log(`  ${String(d.i).padStart(3)}  ${d.name}  cost=${d.avg}`);
}
