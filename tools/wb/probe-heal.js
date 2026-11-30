// 「回复生命」与「抽卡」的句式普查。
//
// 回复直接改主战者血量，是 scoreAction 能看见的量，值得建模。
// 抽卡在本回合不改变场面，而搜索是单回合的——所以只提取数量喂日志，不结算。

import fs from 'node:fs';
import { isOnPlayClause } from './extract-effects.js';

const raw = JSON.parse(fs.readFileSync(new URL('../../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const cards = raw.cards ?? raw;

for (const [label, re, pick] of [
  ['回复生命', /回复\d+点生命|恢复\d+点生命|生命值回复/, /回复\d+点生命|恢复\d+点生命|生命值回复\d+/],
  ['抽卡', /抽取\d+张|抽\d+张/, /抽取?\d+张/],
]) {
  const seen = new Set();
  const lines = [];
  for (const card of cards) {
    const text = card.text ?? '';
    if (!re.test(text)) continue;
    let offset = 0;
    for (const rawSent of text.split(/[。\n]/)) {
      const sent = rawSent.trim();
      const at = sent ? text.indexOf(sent, offset) : -1;
      if (at >= 0) offset = at + sent.length;
      if (!sent || at < 0 || !pick.test(sent)) continue;
      if (!isOnPlayClause(card, sent, text, at)) continue;
      seen.add(card.name);
      if (lines.length < 16) lines.push(`  ${card.cls} ${card.cost}费 ${card.name} :: ${sent.slice(0, 74)}`);
    }
  }
  console.log(`\n=== ${label}：${seen.size} 张（打出时）===`);
  for (const l of lines) console.log(l);
}
