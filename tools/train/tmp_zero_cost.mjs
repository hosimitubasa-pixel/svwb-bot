// 查 deck11 的 0 费牌来源：妖精 token / 鹿王给的 0 费法术。
import { loadCards } from '../../src/knowledge/cards.js';

const cards = loadCards();
const all = cards.cards;

const show = (c) => `${c.id} [${c.cost}费] ${c.nameJa ?? c.name} ${c.atk ?? '-'}/${c.life ?? '-'} ${(c.keywords ?? []).join('/')} | ${String(c.text ?? '').replace(/\n/g, ' ').slice(0, 150)}${c.evoText ? ` || EVO: ${String(c.evoText).replace(/\n/g, ' ').slice(0, 120)}` : ''}`;

console.log('=== A. 卡表里所有 cost === 0 的卡 ===');
for (const c of all.filter((c) => Number(c.cost) === 0)) console.log('  ' + show(c));

console.log('');
console.log('=== B. 名字含 フェアリー / 妖精 的卡 ===');
for (const c of all.filter((c) => /フェアリー|妖精/.test(String(c.nameJa ?? c.name ?? '')))) console.log('  ' + show(c));

console.log('');
console.log('=== C. deck11 的 氷界の鹿王 与 虫風花・ミロク 全文 ===');
for (const c of all.filter((c) => /鹿王|ミロク|天槍|レイピア/.test(String(c.nameJa ?? '')))) {
  console.log('  ' + show(c));
  console.log('');
}

console.log('=== D. 文本里出现「妖精」或「0 费/費用0」的卡（前 30）===');
let n = 0;
for (const c of all) {
  const t = String(c.text ?? '') + String(c.evoText ?? '');
  if (/妖精|フェアリー/.test(t)) {
    console.log('  ' + show(c));
    if (++n >= 30) break;
  }
}
