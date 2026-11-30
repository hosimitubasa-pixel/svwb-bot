// 探针：【模式】卡的文本形态与分支结构。
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const all = Array.isArray(raw) ? raw : raw.cards;

const hits = all.filter((c) => /【模式】|<ridx=/.test(String(c.text ?? '')));
console.log(`【模式】卡 ${hits.length} 张\n`);

let withRidx = 0;
let withOut = 0;
for (const c of hits) {
  const t = String(c.text ?? '');
  const hasR = /<ridx=/.test(t);
  if (hasR) withRidx += 1; else withOut += 1;
  console.log(`--- ${c.name} (${c.cost}费 ${c.type}) ${hasR ? '' : '【无ridx】'} 现有effects=${c.effects ? '有' : '无'}`);
  console.log('    ' + t.replace(/\n/g, ' ⏎ ').slice(0, 320));
}
console.log(`\n带 <ridx=> 分支 ${withRidx} 张，不带 ${withOut} 张`);
