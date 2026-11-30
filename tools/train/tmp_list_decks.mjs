import { loadDecks } from '../../src/knowledge/decks.js';
const lib = loadDecks();
lib.decks.forEach((d, i) => {
  const n = (d.cards ?? d.list ?? []).length;
  console.log(`${String(i).padStart(3)}  ${String(d.name ?? d.id).padEnd(34)} ${String(d.variant ?? '').padEnd(22)} ${n}张`);
});
