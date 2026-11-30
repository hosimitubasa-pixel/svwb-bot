// 「消失 / 返回手牌 / 返回牌组」的句式普查。
//
// 消失是硬解：不看血量、不吃「不会被伤害破坏」，而且不触发谢幕曲。
// 对「清场第二」的策略来说，它的决策价值远高于张数占比。

import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

const VERBS = [
  ['消失', /消失/],
  ['返回手牌', /返回(?:到)?(?:其)?持有者?的?手牌|加入对手的手牌/],
  ['返回牌组', /置于(?:牌组|卡组)(?:的)?(?:最)?(?:上|下)/],
];

for (const [label, re] of VERBS) {
  const hits = [];
  for (const card of cards) {
    const text = card.text ?? '';
    if (!re.test(text)) continue;
    let offset = 0;
    for (const rawSent of text.split(/[。\n]/)) {
      const sent = rawSent.trim();
      const at = sent ? text.indexOf(sent, offset) : -1;
      if (at >= 0) offset = at + sent.length;
      if (!sent || at < 0) continue;
      if (!re.test(sent)) continue;
      if (!isOnPlayClause(card, sent, text, at)) continue;
      hits.push({ card, sent });
    }
  }

  console.log(`\n=== ${label}：${new Set(hits.map((h) => h.card.name)).size} 张 ===`);
  for (const { card, sent } of hits.slice(0, 18)) {
    console.log(`  ${card.cls} ${card.cost}费 ${card.name} :: ${sent.slice(0, 78)}`);
  }
}
