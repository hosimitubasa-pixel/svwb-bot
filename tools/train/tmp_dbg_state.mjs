// 打印 readState() 的实际字段形状，用来对上斩杀探针的判式。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[63];

const decider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const ad = createMockAdapter({
  ruleset, cards, decks: [deck, deck], seed: 777777, mySeat: 'first', maxTurns: 40, opponentDecider: decider,
});

const st = await ad.readState();
console.log('顶层 keys:', Object.keys(st).join(', '));
console.log('mySeat =', JSON.stringify(st.mySeat), ' activePlayer =', JSON.stringify(st.activePlayer), ' turn =', st.turn);
console.log('me keys:', Object.keys(st.me).join(', '));
console.log('opponent keys:', Object.keys(st.opponent).join(', '));
console.log('me.health =', st.me.health, ' opponent.health =', st.opponent.health);
const b = st.me.board ?? st.me.units ?? [];
console.log('me.board 长度 =', b.length, b[0] ? 'unit keys: ' + Object.keys(b[0]).join(', ') : '');

// 推进几步，看能不能出现可攻击随从
for (let i = 0; i < 40; i += 1) {
  const s = await ad.readState();
  if (ad.isOver()) { console.log('\n对局结束于第', i, '步'); break; }
  const acts = enumerateActions(s, ruleset);
  const mine = s.activePlayer === s.mySeat;
  const leader = acts.filter((a) => a.type === 'ATTACK' && a.targetKind === 'LEADER');
  console.log(
    `步${String(i).padStart(2)} turn=${String(s.turn).padStart(2)} active=${JSON.stringify(s.activePlayer)} mine=${mine} ` +
      `hp=${s.me.health}/${s.opponent.health} board=${(s.me.board ?? []).length} 动作=${acts.length} 可打脸=${leader.length}`,
  );
  const { actions, scores } = scoreCandidates(s, ruleset, 'heuristic');
  const a = actions[argmaxIndex(scores)] ?? acts.find((x) => x.type === 'END_TURN');
  await ad.doAction(a);
}
