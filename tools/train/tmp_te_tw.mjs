// 确认 --te-threat 真的进了 enumerateTurnEnds 的叶值，而不是被某层吞掉。
// 同一决策点上扫 threatWeight，打印首步下标与叶值；若全同 ⇒ 参数没生效。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { enumerateTurnEnds, TURN_ENDS } from '../../src/decide/turn-ends.js';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

const leafFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};

const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const byClass = new Map();
for (const d of deckLib.decks) if (!d.class) continue; else if (!byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

const ad = createMockAdapter({
  ruleset, cards, decks: [deck, foePool[3]], seed: 20260777, mySeat: 'first', maxTurns: 40, opponentDecider: baseDecider,
});

process.stdout.write(`TURN_ENDS.threatWeight 默认 = ${TURN_ENDS.threatWeight}\n\n`);
let shown = 0;
let guard = 0;
while (!ad.isOver() && guard < 300 && shown < 10) {
  guard += 1;
  const st = await ad.readState();
  const acts = enumerateActions(st, ruleset);
  if (!acts.length) break;
  const turn = Number(st?.turn) || 0;
  if (turn >= 5 && acts.filter((a) => a.type !== endTurnName).length >= 3) {
    shown += 1;
    const line = [];
    for (const oa of [0, 2, 4, 8, 16]) {
      const r = enumerateTurnEnds(st, ruleset, {
        valueFn: leafFn, prune: 0, dedupe: 1, nodeCap: 20000, maxMoves: 20, drawCap: 2,
        threatWeight: 1.0, oppBoardAtkPenalty: oa,
      });
      line.push(`oa=${oa}:i${r.index}/m${(r.moves ?? []).length}`);
    }
    for (const wp of [4, 10, 20]) {
      const r = enumerateTurnEnds(st, ruleset, {
        valueFn: leafFn, prune: 0, dedupe: 1, nodeCap: 20000, maxMoves: 20, drawCap: 2,
        threatWeight: 1.0, wastePpPenalty: wp,
      });
      line.push(`wp=${wp}:i${r.index}/m${(r.moves ?? []).length}`);
    }
    process.stdout.write(`  t${String(turn).padStart(2)} #${shown}  ${line.join('  ')}\n`);
  }
  await ad.doAction(baseDecider(st, ruleset));
}
