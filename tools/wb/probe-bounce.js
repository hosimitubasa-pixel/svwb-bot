import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

// 「回到手牌 / 返回牌组」在官方中文里有好几种说法，先看真实用词再决定正则。
const BUCKETS = [
  ['手牌', /手牌/],
  ['牌组', /(?:牌组|卡组)/],
];

for (const [label, re] of BUCKETS) {
  const seen = new Map();
  for (const c of cards) {
    const text = c.text ?? '';
    if (!re.test(text)) continue;
    for (const sent of text.split(/[。\n]/)) {
      const s = sent.trim();
      if (!s || !re.test(s)) continue;
      if (!/返回|回到|置于|加入/.test(s)) continue;
      if (!isOnPlayClause(c, s, text, text.indexOf(s))) continue;
      if (!seen.has(c.name)) seen.set(c.name, s);
    }
  }
  console.log(`\n=== ${label}移动：${seen.size} 张 ===`);
  let i = 0;
  for (const [name, s] of seen) {
    if (i++ >= 14) break;
    console.log(`  ${name} :: ${s.slice(0, 76)}`);
  }
}
