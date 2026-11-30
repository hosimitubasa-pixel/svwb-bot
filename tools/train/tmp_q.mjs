import { loadDecks } from "../../src/knowledge/decks.js";
import fs from "node:fs";
const cards = JSON.parse(fs.readFileSync(new URL("../../data/cards/sv-cards.json", import.meta.url), "utf8"));
const byJa = new Map(cards.map(c => [c.nameJa, c]));
const byName = new Map(cards.map(c => [c.name, c]));
const L = loadDecks();
const d = L.decks[11];
console.log("decks", L.decks.length, "| idx11", d.id, d.name, "| total", d.cards.reduce((s, c) => s + c.count, 0));
console.log("avgCost", (d.cards.reduce((s, c) => s + c.cost * c.count, 0) / 40).toFixed(3), "declared", d.avgCost);
let bad = 0;
for (const c of d.cards) {
  const card = byJa.get(c.nameJa) ?? byName.get(c.name);
  if (!card) { console.log("MISS", c.nameJa); bad++; continue; }
  if (card.cost !== c.cost || card.cls !== c.cls || c.count > card.deckLimit) {
    console.log("MISMATCH", c.nameJa, JSON.stringify({ dbCost: card.cost, myCost: c.cost, dbCls: card.cls, myCls: c.cls, deckLimit: card.deckLimit, count: c.count }));
    bad++;
  }
}
console.log("bad", bad);
const curve = {};
for (const c of d.cards) curve[c.cost] = (curve[c.cost] ?? 0) + c.count;
console.log("curve", JSON.stringify(curve), "| declared", JSON.stringify(d.costCurve));
