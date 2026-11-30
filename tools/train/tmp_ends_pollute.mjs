// 污染/非确定性诊断：同一 state 连续跑同一配置两次，值必须逐位相同。
// 若 A,A' 不同 => enumerateTurnEnds 会改传入 state（漏拷字段穿透）。
// 若 A==A' 但 B!=A => dedupe 的 hashState 误合并不同状态。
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
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 3);
const PER_GAME = num('--samples', 4);
const MIN_TURN = num('--min-turn', 4);
const MAX_BRANCH = num('--max-branch', 9);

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
const endTurnName = 'END_TURN';
const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

const run = (st, cfg) => enumerateTurnEnds(st, ruleset, { valueFn, maxMoves: 20, ...cfg });
const fmt = (r) => `${r.nodes}节点/${r.exact ? 'E' : 'X'}/${r.value.toFixed(2)}/i${r.index}`;

const rows = [];
for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260215 * 1000 + gi * 7919) >>> 0;
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foePool[gi % foePool.length]], seed, mySeat: gi % 2 === 0 ? 'first' : 'second',
    maxTurns: 40, opponentDecider: baseDecider,
  });
  let guard = 0;
  let taken = 0;
  while (!ad.isOver() && guard < 400 && taken < PER_GAME) {
    guard += 1;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    if ((Number(st?.turn) || 0) >= MIN_TURN && acts.length >= 3 && acts.length <= MAX_BRANCH) {
      const CONFIG = { valueFn, prune: 0, dedupe: 1, nodeCap: 400000 };
      const a1 = run(st, CONFIG);
      const a2 = run(st, CONFIG); // 同配置第二次：检验是否污染
      const b1 = run(st, { valueFn, prune: 0, dedupe: 0, nodeCap: 400000 }); // 不剪不dedupe
      const a3 = run(st, CONFIG); // 再跑一次，确认污染是累积性还是偶发
      rows.push({ turn: Number(st.turn) || 0, branch: acts.length, a1, a2, a3, b1 });
      taken += 1;
    }
    const { scores } = scoreCandidates(st, ruleset, 'heuristic');
    await ad.doAction(acts[Math.min(argmaxIndex(scores), acts.length - 1)]);
  }
}

console.log('turn br | A1 | A2 | A3 | B(无去重) | A2==A1 A3==A1 B==A1');
let sameA2 = 0;
let sameA3 = 0;
let sameB = 0;
for (const r of rows) {
  const e12 = r.a2.value === r.a1.value && r.a2.nodes === r.a1.nodes;
  const e13 = r.a3.value === r.a1.value && r.a3.nodes === r.a1.nodes;
  const eb = r.b1.value === r.a1.value;
  if (e12) sameA2 += 1;
  if (e13) sameA3 += 1;
  if (eb) sameB += 1;
  console.log(
    `${String(r.turn).padStart(4)} ${String(r.branch).padStart(2)} | ${fmt(r.a1)} | ${fmt(r.a2)} | ${fmt(r.a3)} | ${fmt(r.b1)} | ${e12 ? 'Y' : 'N'} ${e13 ? 'Y' : 'N'} ${eb ? 'Y' : 'N'}`,
  );
}
console.log('');
console.log(`重复调用一致性：A2==A1 ${sameA2}/${rows.length}   A3==A1 ${sameA3}/${rows.length}   B==A1（去重保值）${sameB}/${rows.length}`);
