// 探针：统计「召唤N个『X』」后面跟着的身材修正子句形态，判断能否内联。
// 只读，不改任何数据。
import { readFileSync } from 'node:fs';

const cards = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const list = Array.isArray(cards) ? cards : cards.cards;
const byName = new Map();
for (const c of list) byName.set(c.name, c);

const forms = new Map();
let total = 0;
let withStat = 0;
const samples = [];

for (const c of list) {
  const text = String(c.text ?? '').replace(/\n/g, '\n');
  if (!text.includes('召唤')) continue;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    if (!/召唤\d+个/.test(sent)) continue;
    total += 1;
    // 取召唤片段之后的余下部分
    const tail = sent.slice(sent.search(/召唤\d+个/));
    if (/[+-]\d+\/[+-]\d+/.test(tail)) {
      withStat += 1;
      // 归一化：把具体数字换成 N，看形态种类
      const norm = tail
        .replace(/[+-]\d+\/[+-]\d+/g, '+N/+N')
        .replace(/『[^』]+』/g, '『X』')
        .replace(/\d+/g, 'N');
      forms.set(norm, (forms.get(norm) ?? 0) + 1);
      if (samples.length < 12) samples.push(`${c.name}: ${sent}`);
    }
  }
}

console.log(`召唤句 ${total} 处，其中含身材修正 ${withStat} 处`);
console.log('\n--- 形态 ---');
for (const [f, n] of [...forms.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`${String(n).padStart(3)}  ${f}`);
}
console.log('\n--- 样例 ---');
for (const s of samples) console.log(s);

