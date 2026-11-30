// 打印某卡组的展开牌表（按费用排序），用于报告引用。
// 用法: node tools/train/tmp_deck_print.mjs <benchIndex>
// 注意：loadDecks().decks[i].cards 的元素自带 name/cost，不需要再查 cards 库。
import { loadDecks } from '../../src/knowledge/decks.js';

const idx = Number(process.argv[2] ?? 11);
const { decks } = loadDecks();
const deck = decks[idx];
if (!deck) { console.log(`no deck at ${idx}`); process.exit(1); }

const rows = (deck.cards || []).map((c) => ({
  cost: Number(c.cost ?? 99),
  name: c.nameJa || c.name || '?',
  cls: c.cls ?? '-',
  n: Number(c.count ?? 1),
}));
rows.sort((a, b) => a.cost - b.cost || String(a.name).localeCompare(String(b.name), 'ja'));

const total = rows.reduce((s, r) => s + r.n, 0);
const avg = rows.reduce((s, r) => s + r.cost * r.n, 0) / (total || 1);
console.log(`# ${deck.name}  (bench index ${idx})  ${rows.length} 种 / ${total} 张  均费 ${avg.toFixed(2)}`);
for (const r of rows) console.log(`${r.cost}\t${r.n}x\t${r.name}\t${r.cls}`);
