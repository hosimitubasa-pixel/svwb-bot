// 探针：验证「将 N 张『X』加入手牌」在浅模拟里真的落地。只读状态，自己造 fixture。
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockState } from '../src/adapter/mock.js';
import { applyActionLocally } from '../src/core/legality.js';
import { effectsFor } from '../src/core/effects.js';

const cards = await loadCards();
const ruleset = await loadRuleset('svwb');

const byName = (n) => (cards.cards ?? cards).find((c) => c.name === n);
const troll = byName('妖精驯服者');
console.log('妖精驯服者 id/cost/type:', troll?.id, troll?.cost, troll?.type);
console.log('effects:', JSON.stringify(troll?.effects));

const st = createMockState();
st.me.resource = 10;
st.me.maxResource = 10;
// 把手牌第一张换成妖精驯服者，其余清掉，只看这一条路径。
st.me.hand = [{
  cardId: String(troll.id),
  name: troll.name,
  cost: troll.cost,
  type: 'follower',
  attack: troll.atk,
  health: troll.life,
  text: troll.text ?? '',
  keywords: troll.keywords ?? [],
}];

console.log('\n打出前 hand:', st.me.hand.map((c) => c.name).join(', ') || '(空)');
const after = applyActionLocally(st, { type: 'PLAY_CARD', handIndex: 0 }, ruleset);
console.log('打出后 hand:', after.me.hand.map((c) => `${c.name} ${c.cost}费 ${c.type}`).join(', ') || '(空)');
console.log('场面:', after.me.board.map((u) => `${u.name} ${u.attack}/${u.health}`).join(', '));
console.log('PP 剩余:', after.me.resource);
