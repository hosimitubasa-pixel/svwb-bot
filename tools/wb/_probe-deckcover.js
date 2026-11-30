// 探针：按卡组热度加权的效果覆盖率，并列出最该补的未覆盖卡。只读。
import { readFileSync, readdirSync } from 'node:fs';

const cards = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const byName = new Map(cards.map((c) => [c.name, c]));
const idx = JSON.parse(readFileSync('data/decks/_index.json', 'utf8'));

// 名字 → { weight张数, decks:[archetype], covered }
const seen = new Map();
let totalW = 0;
let coveredW = 0;

for (const meta of idx) {
  const f = `data/decks/${meta.file}`;
  let deck;
  try {
    deck = JSON.parse(readFileSync(f, 'utf8'));
  } catch {
    continue;
  }
  const w = meta.prior ?? 0;
  for (const c of deck.cards ?? []) {
    const n = Number(c.count) || 1;
    const weight = w * n;
    totalW += weight;
    const card = byName.get(c.name);
    const covered = Boolean(card?.effects);
    if (covered) coveredW += weight;
    const rec = seen.get(c.name) ?? { weight: 0, covered, decks: new Set(), card };
    rec.weight += weight;
    rec.decks.add(`${meta.class}/${meta.archetype}`);
    seen.set(c.name, rec);
  }
}

console.log(`卡组 ${idx.length} 套，按 prior×张数加权`);
console.log(`效果覆盖率（加权）: ${((coveredW / totalW) * 100).toFixed(1)}%`);
const distinct = [...seen.values()];
console.log(`出现过的不同卡名 ${distinct.length}，其中有 effects ${distinct.filter((r) => r.covered).length}`);

const missing = distinct.filter((r) => !r.covered).sort((a, b) => b.weight - a.weight);
console.log(`\n--- 未覆盖、按权重降序 Top 30 ---`);
for (const r of missing.slice(0, 30)) {
  const c = r.card;
  const txt = String(c?.text ?? '').replace(/\n/g, ' ').slice(0, 46);
  console.log(
    `${r.weight.toFixed(3).padStart(6)}  ${(c?.class ?? '?').padEnd(3)} ${String(c?.cost ?? '?').padStart(2)}费 `
      + `${c?.type ?? '?'} ${r.card?.name ?? '?'} | ${txt}`,
  );
}
