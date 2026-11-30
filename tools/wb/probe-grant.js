// 「获得关键词」的句式普查。
//
// 关键词（守护/疾驰/突进…）直接改合法动作集合：疾驰让新上的随从当回合就能打脸，
// 守护让对手的进攻路线被改写。这是 scoreAction 能看见的变化，所以优先级高于抽卡。
// 先把「谁能获得、获得什么、怎么获得」量清楚。

import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

const GRANT = /获得[【〖]([^】〗]+)[】〗]/g;
const keywords = new Map(); // 关键词 → 出现卡数
const onPlay = [];

for (const card of cards) {
  const text = card.text ?? '';
  const found = [...text.matchAll(GRANT)];
  if (!found.length) continue;

  let isPlay = false;
  let pos = 0;
  for (const sent of text.split(/[。\n]/)) {
    const at = text.indexOf(sent, pos);
    if (at >= 0) pos = at + sent.length;
    if (!GRANT.test(sent)) continue;
    if (isOnPlayClause(card, sent, text, at)) isPlay = true;
  }
  if (!isPlay) continue;

  onPlay.push(card);
  for (const m of new Set(found.map((x) => x[1]))) {
    keywords.set(m, (keywords.get(m) ?? 0) + 1);
  }
}

console.log(`\n含「获得【X】」且判为入场曲：${onPlay.length} 张`);
console.log('\n=== 被授予的关键词分布 ===');
for (const [k, n] of [...keywords].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(3)}  ${k}`);

console.log('\n=== 逐卡的授予句 ===');
for (const card of onPlay) {
  const sents = (card.text ?? '').split(/[。\n]/).filter((s) => /获得[【〖]/.test(s));
  console.log(`  ${card.cls} ${card.cost}费 ${card.name}`);
  for (const s of sents) console.log(`      ${s.slice(0, 80)}`);
}
