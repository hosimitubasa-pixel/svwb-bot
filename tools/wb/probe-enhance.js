// 调研【爆能强化_N】的真实句式，为提取规则定锚点。
//
// 目的：在写正则之前先看清 54 张卡到底怎么写的。凭想象写正则是本项目已经踩过的坑
// （见 extract-effects.js 头部的提取纪律）。
//
// 用法：node tools/wb/probe-enhance.js --n 20

import fs from 'node:fs';

const argv = process.argv.slice(2);
const N = Number(argv.includes('--n') ? argv[argv.indexOf('--n') + 1] : 20);

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;
const list = cards.filter((c) => /【爆能强化_\d+】/.test(c.text ?? ''));

console.log(`含【爆能强化_N】的卡：${list.length} 张`);

// 句式归类：爆能强化后面跟的是伤害 / 身材 / 召唤 / 抽牌 / 其他
const shape = { 伤害: 0, 身材: 0, 召唤: 0, 抽牌: 0, 其他: 0 };
for (const c of list) {
  const t = c.text ?? '';
  const i = t.search(/【爆能强化_\d+】/);
  const tail = t.slice(i);
  if (/造成\d+点伤害/.test(tail)) shape.伤害 += 1;
  else if (/\+X|\+\d+\/\+\d+/.test(tail)) shape.身材 += 1;
  else if (/召唤/.test(tail)) shape.召唤 += 1;
  else if (/抽取|加入手牌/.test(tail)) shape.抽牌 += 1;
  else shape.其他 += 1;
}
console.log('\n--- 爆能强化段的主要动作（粗分）---');
for (const [k, v] of Object.entries(shape)) console.log(`  ${String(v).padStart(3)}  ${k}`);

console.log(`\n--- 前 ${N} 张原文 ---`);
for (const c of list.slice(0, N)) {
  const kv = (c.keywordValues ?? []).filter((x) => /爆能/.test(x)).join(',');
  console.log(`\n--- ${c.name} | ${c.cls} | ${c.type} ${c.cost}费 ${c.atk ?? '-'}/${c.life ?? '-'} | kv=${kv}`);
  console.log((c.text ?? '').replace(/\n/g, ' ⏎ '));
}
