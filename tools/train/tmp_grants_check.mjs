/**
 * 校验 unitGrantsFor：细剑(10712110) 的【疾驰】是【入场曲】【连击_3】条件授予，
 * 连击 0 时必须**不在**无条件 grants 里（否则出牌当回合就能打脸）。
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { unitGrantsFor } from '../../src/core/dynamic.js';

const rs = await loadRuleset();
const lib = loadCards();
const cards = lib.cards ?? lib;
const pick = (cid) => cards.find((c) => (c.cardId ?? c.id) === cid);
const card = pick('10712110');

console.log('卡名        :', card?.name, '/ cost', card?.cost);
console.log('keywords    :', JSON.stringify(card?.keywords));
console.log('onPlay.grant:', JSON.stringify(card?.effects?.onPlay?.grant));
console.log('grantsOf 疾驰:', JSON.stringify(rs.grantsOf?.('疾驰')));

const mk = (combo) => ({ counters: { combo }, hand: [], board: [], handCount: 0, deckCount: 20 });
for (const n of [0, 1, 2, 3, 4]) {
  const g = unitGrantsFor(card, rs, mk(n));
  console.log(`combo=${n} ->`, JSON.stringify(g), g.includes('rush') ? '【可当回合攻击】' : '(召唤失调)');
}
console.log('无 player  ->', JSON.stringify(unitGrantsFor(card, rs)));

// 对照：艾克夏丝(11001110) 的【突进】是无条件的，任何连击数下都该有 rush。
const ek = pick('11001110');
console.log('\n对照', ek?.name, JSON.stringify(ek?.keywords));
for (const n of [0, 3]) {
  console.log(`combo=${n} ->`, JSON.stringify(unitGrantsFor(ek, rs, mk(n))));
}
