// 列出巫师各费用的卡牌名，用于核对截图构筑
import fs from 'node:fs';

const j = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(j) ? j : (j.cards || []);
const wiz = arr.filter(c => c.cls === '巫师');
const byCost = new Map();
for (const c of wiz) {
  const k = c.cost;
  if (!byCost.has(k)) byCost.set(k, []);
  byCost.get(k).push(c);
}
const lines = [];
for (const k of [...byCost.keys()].sort((a, b) => a - b)) {
  if (![1, 2, 3, 4, 8, 10].includes(k)) continue;
  lines.push(`== cost ${k} ==`);
  for (const c of byCost.get(k)) {
    lines.push(`${c.id}\t${c.type}\ttoken=${c.isToken ? 1 : 0}\t${c.name}\t${(c.text || '').replace(/\s+/g, ' ')}`);
  }
}
fs.writeFileSync('logs/tmp_wiz_by_cost.txt', lines.join('\n'), 'utf8');
console.log('wiz total', wiz.length, 'lines', lines.length);
