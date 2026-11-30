// 去重正确性诊断：A=完全精确(prune0 dedupe0) B=去重(prune0 dedupe1) C=剪枝+去重(prune1 dedupe1)
// 若 A != B 或在 B 之上 C 更高 => dedupe 的 hashState 误合并了不同状态（丢真实分支），必须补全。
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
import { enumerateTurnEnds, assessThreat, hashState } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 5);
const PER_GAME = num('--samples', 4);
const MIN_TURN = num('--min-turn', 4);
const MAX_BRANCH = num('--max-branch', 9); // dedupe:0 会爆炸，只在窄点抽查

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };
const valueFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};
const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();
const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

const rows = [];
for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260215 * 1000 + gi * 7919) >>> 0;
  const me = gi % 2 === 0 ? 'first' : 'second';
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foePool[gi % foePool.length]], seed, mySeat: me, maxTurns: 40, opponentDecider: baseDecider,
  });
  let guard = 0;
  let taken = 0;
  while (!ad.isOver() && guard < 400 && taken < PER_GAME) {
    guard += 1;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    if ((Number(st?.turn) || 0) >= MIN_TURN && acts.length >= 3 && acts.length <= MAX_BRANCH) {
      const A = enumerateTurnEnds(st, ruleset, { valueFn, prune: 0, dedupe: 0, nodeCap: 400000, maxMoves: 20 });
      const B = enumerateTurnEnds(st, ruleset, { valueFn, prune: 0, dedupe: 1, nodeCap: 400000, maxMoves: 20 });
      const C = enumerateTurnEnds(st, ruleset, { valueFn, prune: 1, dedupe: 1, nodeCap: 4000, maxMoves: 20 });
      const t = assessThreat(st);
      rows.push({ turn: Number(st.turn) || 0, branch: acts.length, mustClear: t.mustClear, threat: t.threatAtk, hp: t.myHp, A, B, C });
      taken += 1;
    }
    const { scores } = scoreCandidates(st, ruleset, 'heuristic');
    await ad.doAction(acts[Math.min(argmaxIndex(scores), acts.length - 1)]);
  }
}

console.log('turn br 必解 | A(精确) nodes exact val | B(去重) nodes exact val | C(剪枝) nodes exact val | B-A C-B | key一致');
for (const r of rows) {
  const dBA = r.B.value - r.A.value;
  const dCB = r.C.value - r.A.value;
  console.log(
    `${String(r.turn).padStart(4)} ${String(r.branch).padStart(2)} ${String(r.mustClear ? 'Y' : '.').padStart(4)} | ` +
      `${String(r.A.nodes).padStart(7)} ${String(r.A.exact ? 'Y' : 'N').padStart(5)} ${r.A.value.toFixed(2).padStart(9)} | ` +
      `${String(r.B.nodes).padStart(7)} ${String(r.B.exact ? 'Y' : 'N').padStart(5)} ${r.B.value.toFixed(2).padStart(9)} | ` +
      `${String(r.C.nodes).padStart(7)} ${String(r.C.exact ? 'Y' : 'N').padStart(5)} ${r.C.value.toFixed(2).padStart(9)} | ` +
      `${dBA.toFixed(2).padStart(7)} ${dCB.toFixed(2).padStart(7)} | A${r.A.index} B${r.B.index} C${r.C.index}`,
  );
}
const dedupeBad = rows.filter((r) => Math.abs(r.B.value - r.A.value) > 1e-6 || !r.B.exact);
const aboveA = rows.filter((r) => r.C.value > r.A.value + 1e-6);
console.log('');
console.log(`去重失真（B!=A 或 B 未精确）：${dedupeBad.length}/${rows.length}`);
console.log(`剪枝胜过精确 A（说明 A 被去重漏掉真分支）：${aboveA.length}/${rows.length}`);
const shrink = rows.filter((r) => r.A.nodes > 0).map((r) => r.A.nodes / Math.max(1, r.B.nodes));
console.log(`去重压缩比 mean ${(shrink.reduce((a, b) => a + b, 0) / Math.max(1, shrink.length)).toFixed(1)}x  min ${Math.min(...shrink).toFixed(1)}x max ${Math.max(...shrink).toFixed(1)}x`);
