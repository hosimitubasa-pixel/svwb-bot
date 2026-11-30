// 真实 mock adapter 路径的愚者纹章时序验证：N 张愚者应得 20-2(N-1) 上限。
// 只打印上限发生变化的那些步，避免长日志。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[64];

const FOOL = '10534110';
const handCardId = (s, a) => String(a?.cardId ?? s?.me?.hand?.[a?.handIndex]?.cardId ?? '');
const emblemText = (s) => JSON.stringify(s?.me?.emblems ?? []);
const foolOnBoard = (s) => (s?.me?.board ?? []).filter((u) => String(u?.cardId ?? u?.id) === FOOL).length;

const decider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  // 优先把愚者打出来，否则这个探针永远等不到纹章。
  const fool = actions.find((a) => a.type === 'PLAY_CARD' && handCardId(state, a) === FOOL);
  if (fool) return fool;
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const myDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  const fool = actions.find((a) => a.type === 'PLAY_CARD' && handCardId(state, a) === FOOL);
  if (fool) return fool;
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const ad = createMockAdapter({
  ruleset, cards, decks: [deck, deck], seed: 777777, mySeat: 'first', maxTurns: 40, opponentDecider: decider,
});

console.log('step turn foolOnBoard 纹章  oppHp/max  变化');
let lastMax = null;
let lastFools = 0;
for (let i = 0; i < 500; i += 1) {
  const s = await ad.readState();
  if (ad.isOver()) { console.log('对局结束于 step', i); break; }
  const max = s?.opponent?.maxHealth;
  const fb = foolOnBoard(s);
  if (max !== lastMax || fb !== lastFools) {
    console.log(
      `${String(i).padStart(3)} ${String(s.turn).padStart(3)} ${String(fb).padStart(4)} ` +
        `${emblemText(s).includes('愚者') ? '有' : '无'}  ${s.opponent.health}/${max}`,
    );
    lastMax = max;
    lastFools = fb;
  }
  const a = myDecider(s, ruleset);
  if (i < 4) {
    const { actions: all } = scoreCandidates(s, ruleset, 'heuristic');
    const pcs = all.filter((x) => x.type === 'PLAY_CARD').slice(0, 4).map((x) => JSON.stringify(x));
    const hand = s?.me?.hand ?? [];
    console.log(
      `  [diag] hand=${hand.length} h0keys=${hand[0] ? Object.keys(hand[0]).join(',') : '-'} ` +
        `pick=${JSON.stringify(a)} pc=${pcs.join(' | ') || '(无)'}`,
    );
  }
  await ad.doAction(a);
}
