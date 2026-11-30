// 探针：在**真实对局**（adapter/mock-game.js）里验证「加入手牌」结算真的接上了。
//
// 与 test/eval_tohand.js 的分工：那个测 core/legality.js 的浅模拟，这个测对局侧。
// 两处各写一份结算的后果是候选评分和真对局悄悄分叉，所以两边都要有断言。
//
// 做法：挑一副真含检索卡的卡组开机，每回合找出手里能打的检索卡直接打出，
// 对比打牌前后的手牌名单——手牌里出现的「卡组里没有的卡名」就是检索产物。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();

const all = cards.cards ?? cards;
const toHandSource = new Map();
for (const c of all) {
  const list = c.effects?.onPlay?.toHand;
  if (Array.isArray(list) && list.length > 0) {
    toHandSource.set(c.name, list.map((t) => t.name));
  }
}
console.log(`卡库内含「加入手牌」的卡：${toHandSource.size} 张`);

const deckList = Array.isArray(decks) ? decks : (decks.decks ?? []);
const mine = deckList.find((d) => (d.cards ?? []).some((e) => toHandSource.has(e.name)));
if (!mine) {
  console.log('没有卡组用到检索卡，探针无法进行');
  process.exit(0);
}
console.log(`选用我方卡组：${mine.name ?? mine.id}（含 ${(mine.cards ?? []).filter((e) => toHandSource.has(e.name)).map((e) => e.name).join('、')}）`);

const opp = deckList.find((d) => d !== mine && d.class === mine.class) ?? deckList.find((d) => d !== mine);

const ad = createMockAdapter({ ruleset, cards, decks: [mine, opp], seed: 11, maxTurns: 20 });

let plays = 0;
let gained = 0;
const samples = [];

for (let step = 0; step < 400; step += 1) {
  if (ad.isOver()) break;
  const st = await ad.readState();
  if (st.activePlayer !== 'me') break;

  const idx = st.me.hand.findIndex(
    (c) => toHandSource.has(c.name) && c.cost <= st.me.resource && c.type !== 'follower'
      || (toHandSource.has(c.name) && c.cost <= st.me.resource && st.me.board.length < ruleset.boardMax),
  );
  if (idx < 0) {
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r.ok) break;
    continue;
  }

  const before = st.me.hand.map((c) => c.name);
  const card = st.me.hand[idx];
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: idx, cardId: card.cardId });
  if (!r.ok) {
    const e = await ad.doAction({ type: 'END_TURN' });
    if (!e.ok) break;
    continue;
  }
  plays += 1;

  const after = (await ad.readState()).me.hand.map((c) => c.name);
  // 差分找「新增」：delta = after - before，正数才是新进手的卡。
  const tally = new Map();
  for (const n of before) tally.set(n, (tally.get(n) ?? 0) - 1);
  for (const n of after) tally.set(n, (tally.get(n) ?? 0) + 1);
  const addedNames = [...tally.entries()].filter(([, v]) => v > 0).map(([k]) => k);
  const expect = toHandSource.get(card.name) ?? [];
  const hit = addedNames.filter((n) => expect.includes(n));
  if (samples.length < 6) {
    samples.push(`打出「${card.name}」期望[${expect.join('、')}] 实际新增[${addedNames.join('、') || '无'}]`
      + ` 手牌 ${before.length}→${after.length}`);
  }
  if (hit.length > 0) {
    gained += hit.length;
  }
}

console.log(`\n打出检索卡 ${plays} 次，确认进手牌 ${gained} 张`);
for (const s of samples) console.log('  ' + s);
console.log(plays === 0
  ? '⚠ 本局没摸到检索卡，探针未覆盖对局侧结算（换 seed）'
  : (gained > 0 ? '✓ 对局侧「加入手牌」结算生效' : '✗ 打出了检索卡但手牌没有增加——接线有问题'));
