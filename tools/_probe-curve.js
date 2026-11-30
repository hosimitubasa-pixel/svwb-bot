// 验证官方 manaCurve 是否在 8 费截断。
import fs from 'node:fs';
import { loadCards } from '../src/knowledge/cards.js';

const lib = loadCards();
const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));

const keyMax = new Map();
let over8 = 0;
let truncatedMatch = 0;
let truncatedTotal = 0;

for (const d of raw.decks) {
  const keys = Object.keys(d.manaCurve ?? {}).map(Number);
  const mx = Math.max(...keys, 0);
  keyMax.set(mx, (keyMax.get(mx) ?? 0) + 1);
  if (mx > 8) over8++;

  // 本地算出的「>=8 费」张数 是否等于官方 key=8 的张数
  let local8plus = 0;
  for (const [id, n] of Object.entries(d.deckCardNum)) {
    const c = lib.byId(id);
    if (c && c.cost >= 8) local8plus += n;
  }
  truncatedTotal++;
  if (local8plus === (d.manaCurve?.[8] ?? 0)) truncatedMatch++;
}

console.log('官方 manaCurve 最大 key 的分布：');
for (const [k, v] of [...keyMax].sort((a, b) => a[0] - b[0])) {
  console.log(`  max=${k}: ${v} 套`);
}
console.log(`\n存在 >8 的 key 的卡组：${over8} 套`);
console.log(`官方 key=8 张数 == 本地「>=8 费」张数 的卡组：${truncatedMatch}/${truncatedTotal}`);

// 本地卡表的费用分布（确认 9/10 费卡真实存在）
const dist = {};
for (const c of lib.cards) dist[c.cost] = (dist[c.cost] ?? 0) + 1;
console.log('\n本地卡表费用分布：');
console.log('  ' + Object.entries(dist).sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}费:${v}`).join('  '));
