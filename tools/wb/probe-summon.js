// 验证「召唤N个『X』」能否在构建期解析成具体身材。
//
// 设计前提：引擎不查卡库。extract-effects.js 在构建期把名字换成 atk/hp/keywords 内联进
// effects，这样 mock-game.js 和 legality.js 两个结算点都能独立工作，不依赖外部索引。
// 这要求名字能对上卡库——所以先量化命中率，再决定这条规则值不值得写。
//
// 用法：node tools/wb/probe-summon.js

import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;
const byName = new Map();
for (const c of cards) if (!byName.has(c.name)) byName.set(c.name, c);

const RE = /召唤(\d+)个[『「]([^』」]+)[』」]/g;

let occurrences = 0;
let resolved = 0;
let unresolved = 0;
const miss = new Map();
const hitsByCard = new Map();
const noMatchCards = [];

for (const c of cards) {
  const t = c.text ?? '';
  const found = [...t.matchAll(RE)];
  if (found.length === 0) {
    if (/召唤/.test(t)) noMatchCards.push(c);
    continue;
  }
  hitsByCard.set(c.name, found.length);
  for (const m of found) {
    occurrences += 1;
    const name = m[2].trim();
    const target = byName.get(name);
    if (target) {
      resolved += 1;
    } else {
      unresolved += 1;
      miss.set(name, (miss.get(name) || 0) + 1);
    }
  }
}

console.log(`卡库 ${cards.length} 张`);
console.log(`含「召唤N个『X』」写法的卡：${hitsByCard.size} 张，共 ${occurrences} 处`);
console.log(`  能按名字解析：${resolved} 处  ${((resolved / occurrences) * 100).toFixed(1)}%`);
console.log(`  解析失败：    ${unresolved} 处  ${((unresolved / occurrences) * 100).toFixed(1)}%`);

console.log('\n--- 解析失败的召唤目标（按出现次数）---');
[...miss.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 40)
  .forEach(([n, v]) => console.log(`  ${String(v).padStart(3)}  ${n}`));

console.log(`\n--- 提到「召唤」但不符合该句式的卡：${noMatchCards.length} 张（前 15）---`);
for (const c of noMatchCards.slice(0, 15)) {
  const i = (c.text ?? '').indexOf('召唤');
  console.log(`  ${c.name}: …${(c.text ?? '').slice(Math.max(0, i - 12), i + 40).replace(/\n/g, ' ⏎ ')}…`);
}
