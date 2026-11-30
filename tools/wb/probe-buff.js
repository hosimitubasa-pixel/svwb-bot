// 属性增减（+X/+Y、-X/-Y）的句式普查。
//
// buff 类效果直接改场面身材，是「优先优势交换」那条策略的燃料：
// 一个 +1/+1 可能把「换了就亏」的交易变成「换了还赚」。但它的目标形态比
// 伤害更杂（本随从 / 指定随从 / 全体 / 手牌 / 主战者），先把句式量清楚。

import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

// 「+1/+1」「-2/-0」这类最基础的身材增减
const STAT = /[+＋]\d+\/[+＋]\d+|[－-]\d+\/[－-]\d+/;

const onPlay = [];
for (const card of cards) {
  const text = card.text ?? '';
  if (!STAT.test(text)) continue;
  let isPlay = false;
  let pos = 0;
  for (const sent of text.split(/[。\n]/)) {
    const at = text.indexOf(sent, pos);
    pos = Math.max(pos, at + sent.length);
    if (!STAT.test(sent)) continue;
    if (isOnPlayClause(card, sent, text, at)) isPlay = true;
  }
  if (isPlay) onPlay.push(card);
}

console.log(`\n含身材增减且判为入场曲：${onPlay.length} 张\n`);
console.log('=== 逐卡的身材增减句 ===');
for (const card of onPlay) {
  const sents = (card.text ?? '').split(/[。\n]/).filter((s) => STAT.test(s));
  console.log(`  ${card.cls} ${card.cost}费 ${card.name}`);
  for (const s of sents) console.log(`      ${s.slice(0, 78)}`);
}
