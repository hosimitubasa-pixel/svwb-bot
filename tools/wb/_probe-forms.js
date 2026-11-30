// 探针：几个待补形态的规模与可内联性。只读。
import { readFileSync } from 'node:fs';

const cards = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const byName = new Map(cards.map((c) => [c.name, c]));

const stat = (label, re, exts) => {
  const hits = [];
  for (const c of cards) {
    const text = String(c.text ?? '');
    for (const m of text.matchAll(re)) hits.push({ name: c.name, m, text });
  }
  console.log(`${label}: ${hits.length} 处 / ${new Set(hits.map((h) => h.name)).size} 张`);
  if (exts) exts(hits.slice(0, 6));
  return hits;
};

// 1. 将 N 张『X』加入手牌
const add = stat('将N张『X』加入手牌', /将(\d+)张[『「]([^』」]+)[』」]加入手牌/g, (s) => {
  for (const h of s) console.log(`   ${h.name} → ${h.m[2]}`);
});
let ok = 0;
let bad = [];
for (const h of add) {
  const t = byName.get(h.m[2].trim());
  if (t && ['minion', 'spell', 'amulet'].includes(t.type)) ok += 1;
  else bad.push(`${h.name}→${h.m[2]}`);
}
console.log(`   可内联 ${ok} 处，失败 ${new Set(bad).size} 个名字`);
console.log(`   失败样例: ${[...new Set(bad)].slice(0, 8).join(' | ')}`);

// 2. 「本随从进入战场时」作为入场曲等价句式
stat('本随从进入战场时', /本随从进入战场时/g, (s) => {
  for (const h of s) console.log(`   ${h.name}: ${h.text.replace(/\n/g, ' ').slice(0, 50)}`);
});

// 3. 无效果文本的裸关键词卡（不该计入缺口）
const bare = cards.filter(
  (c) =>
    !c.effects
    && /^\s*(【[^】]+】\s*)+$/.test(String(c.text ?? '').replace(/<[^>]+>/g, '').trim()),
);
console.log(`\n纯关键词卡（无能力文本）: ${bare.length} 张`);

// 4. 完全不带文本的卡
const empty = cards.filter((c) => !String(c.text ?? '').trim());
console.log(`无文本卡: ${empty.length} 张`);
