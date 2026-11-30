// 破坏类效果的句式普查。
//
// 官方中文用两段式：「选择对手的战场上的1个随从，破坏该随从」。
// 本脚本只统计形态与可解析率，不改任何数据。
// 只有能落到「谁 / 几个」的句子才值得写进 effects；带门槛、带 X 的宁可漏。

import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

const DESTROY = /(破坏|消灭)/;

/** 可无歧义结算的形态。null = 认得是破坏但无法精确建模。 */
export function classifyDestroy(sent) {
  // 否定句先排掉：「不会被能力破坏」不是破坏效果。
  if (/不会|无法|不能/.test(sent)) return null;

  const m = sent.match(/选择(对手|自己)的战场上的(\d+)个随从，破坏(?:该随从|这些随从)/);
  if (m) {
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { to: m[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen', count: n };
  }

  const r = sent.match(/破坏(对手|自己)的战场上的随机(\d+)个随从/);
  if (r) {
    const n = Number(r[2]);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { to: r[1] === '对手' ? 'enemyFollowerRandom' : 'selfFollowerRandom', count: n };
  }
  return null;
}

const hits = [];
const onPlayCards = [];
const missed = [];

for (const card of cards) {
  const text = card.text ?? '';
  if (!DESTROY.test(text)) continue;

  let isPlay = false;
  let pos = 0;
  for (const sent of text.split(/[。\n]/)) {
    const at = text.indexOf(sent, pos);
    pos = Math.max(pos, at + sent.length);
    if (!DESTROY.test(sent)) continue;
    if (isOnPlayClause(card, sent, text, at)) isPlay = true;
  }
  if (!isPlay) continue;
  onPlayCards.push(card);

  let got = null;
  for (const sent of text.split(/[。\n]/)) {
    if (!DESTROY.test(sent)) continue;
    const c = classifyDestroy(sent);
    if (c) got = { sent, ...c };
  }
  if (got) hits.push({ card, ...got });
  else missed.push(card);
}

console.log(`\n含破坏/消灭且判为入场曲：${onPlayCards.length} 张`);
console.log(`可无歧义提取：${hits.length} 张（${((hits.length / Math.max(1, onPlayCards.length)) * 100).toFixed(1)}%）`);

const byTo = new Map();
for (const h of hits) byTo.set(h.to, (byTo.get(h.to) ?? 0) + 1);
console.log('\n--- 目标形态分布 ---');
for (const [k, v] of [...byTo].sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);

console.log('\n--- 命中样例 ---');
for (const h of hits.slice(0, 8)) console.log(`  ${h.card.cls} ${h.card.cost}费 ${h.card.name} → ${h.to}×${h.count}`);

console.log(`\n--- 未命中 ${missed.length} 张的破坏句 ---`);
const seen = new Set();
let shown = 0;
for (const card of missed) {
  for (const sent of (card.text ?? '').split(/[。\n]/)) {
    if (!DESTROY.test(sent)) continue;
    if (seen.has(sent)) continue;
    seen.add(sent);
    console.log(`  ${sent.slice(0, 70)}`);
    shown += 1;
    break;
  }
  if (shown >= 14) break;
}
