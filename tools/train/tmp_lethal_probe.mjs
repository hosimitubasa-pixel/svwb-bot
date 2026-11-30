// 斩杀上限计算器的对局内实况探针：每步打印 maxLethalUpper 与对方当前生命。
// 目的是核对「能斩杀时上界确实盖过对方血量」「不能斩杀时不虚高」。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadEmblems } from '../../src/knowledge/emblems.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { maxLethalUpper } from '../../src/decide/lethal.js';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(loadEmblems());
const deck = loadDecks().decks[64];

const decider = (state, rs) => {
  try {
    const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  } catch {
    return { type: 'END_TURN' };
  }
};

const ad = createMockAdapter({
  ruleset, cards, decks: [deck, deck], seed: 777777, mySeat: 'first', maxTurns: 40, opponentDecider: decider,
});

let maxSeen = 0;
for (let i = 0; i < 400; i += 1) {
  if (ad.isOver()) break;
  const s = await ad.readState();
  if (s.activePlayer === 'me' || s.activePlayer === s.mySeat) {
    const lethal = maxLethalUpper(s, ruleset);
    const oppHp = s.opponent?.health ?? 0;
    if (lethal > maxSeen) maxSeen = lethal;
    const hand = (s.me.hand ?? []).map((c) => `${String(c.name).slice(0, 6)}(${c.cost}/${c.attack ?? '-'})`).join(' ');
    console.log(
      `t${String(s.turn).padStart(2)} pp=${s.me.resource}+${s.me.extraPp ?? 0} ep=${s.me.epRemaining} sep=${s.me.sepRemaining} ` +
        `board=${(s.me.board ?? []).length} oppHp=${oppHp} 斩杀上界=${String(lethal).padStart(3)} ` +
        `${lethal >= oppHp ? '★范围' : '     '} hand=[${hand}]`,
    );
  }
  const { actions, scores } = scoreCandidates(s, ruleset, 'heuristic');
  const a = actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  await ad.doAction(a);
}

console.log(`\n对局结束。本局观测到的最大斩杀上界 = ${maxSeen}`);
