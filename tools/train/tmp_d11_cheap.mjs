// 列 deck11 里 cost <= N 的牌（含身材与文本关键词），用来判断「连击填充弹」到底是哪些牌。
// deck 文件里的 cards[] 只有 name/nameJa/cost/count，没有 id；身材要去卡表按 nameJa 查。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';

const MAXC = Number(process.argv[2] ?? 1);
const lib = loadDecks();
const deck = lib.decks[11];
const cards = loadCards();
const byName = new Map();
for (const c of cards.cards) {
  const k = c.nameJa ?? c.name;
  if (k && !byName.has(k)) byName.set(k, c);
}

const rows = (deck.cards ?? []).map((e) => {
  const c = byName.get(e.nameJa) ?? byName.get(e.name) ?? null;
  return {
    name: e.nameJa ?? e.name,
    n: Number(e.count ?? 1) || 1,
    cost: Number(e.cost),
    atk: c?.atk ?? null,
    life: c?.life ?? null,
    kw: (c?.keywords ?? []).join('/'),
    text: String(c?.text ?? '').replace(/\n/g, ' '),
    found: !!c,
  };
});
rows.sort((a, b) => a.cost - b.cost);

const tot40 = rows.reduce((s, r) => s + r.n, 0);
console.log(`deck11 "${deck.name}" 共 ${tot40} 张；卡表命中 ${rows.filter((r) => r.found).length}/${rows.length} 种`);
console.log('');
console.log(`=== cost <= ${MAXC}（填充弹候选）===`);
let tot = 0;
for (const r of rows) {
  if (!(r.cost <= MAXC)) continue;
  tot += r.n;
  console.log(`  ${r.n}x [${r.cost}费] ${r.name} ${r.atk ?? '-'}/${r.life ?? '-'}${r.kw ? ` kw=${r.kw}` : ''}${r.text ? ` | ${r.text.slice(0, 80)}` : ''}`);
}
console.log(`  小计 ${tot} 张`);
console.log('');
console.log('=== 全部牌 ===');
for (const r of rows) {
  console.log(`  ${r.n}x [${r.cost}费] ${r.name} ${r.atk ?? '-'}/${r.life ?? '-'}${r.kw ? ` kw=${r.kw}` : ''}`);
}
