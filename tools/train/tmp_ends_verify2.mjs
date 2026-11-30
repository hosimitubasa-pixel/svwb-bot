// 【P1/P2/P3】turn-ends.js 验证：剪枝是否漏解、去重保不保值、耗时多少。
//
// 口径：真实自对弈（deck 63 我方 vs 图鉴同序卡组），在 turn>=4、合法动作>=3 的决策点取样。
//   truth  = prune:0 dedupe:1 cap 200000  <- 去重全枚举，本探针的 ground truth
//   pruned = prune:1 dedupe:1 cap 4000    <- 待验证的实现
// 判据：
//   P1 剪枝版 best 值 >= truth best 值 - eps（剪枝只减候选，不允许凭空变好）
//   P2 去重不改变 best 值（prune:0 时 dedupe:0 与 dedupe:1 同值；只在少量点上抽查，贵）
//   P3 剪枝版 exact 率 >= 95% 且 p90 耗时 < 150 ms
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
import { enumerateTurnEnds, assessThreat } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 8);
const PER_GAME = num('--samples', 6);
const MIN_TURN = num('--min-turn', 4);
const PRUNE_CAP = num('--prune-cap', 4000);
const DRAW_CAP = num('--draw-cap', 2);
const DEDUPE_CHECK = num('--dedupe-check', 4);

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };

// 与 bench 的 r12mix1 完全同源的叶值：Phi + 1*V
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

const q = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

const rows = [];
for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260215 * 1000 + gi * 7919) >>> 0;
  const me = gi % 2 === 0 ? 'first' : 'second';
  const foe = foePool[gi % foePool.length];
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foe], seed, mySeat: me, maxTurns: 40, opponentDecider: baseDecider,
  });
  let guard = 0;
  let taken = 0;
  while (!ad.isOver() && guard < 400 && taken < PER_GAME) {
    guard += 1;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const t = assessThreat(st);
    if ((Number(st?.turn) || 0) >= MIN_TURN && acts.length >= 3) {
      const truth = enumerateTurnEnds(st, ruleset, { valueFn, prune: 0, dedupe: 1, nodeCap: 200000, maxMoves: 20 });
      const pruned = enumerateTurnEnds(st, ruleset, { valueFn, prune: 1, dedupe: 1, nodeCap: PRUNE_CAP, maxMoves: 20, drawCap: DRAW_CAP });
      let dedupeSame = null;
      if (rows.length < DEDUPE_CHECK) {
        const nod = enumerateTurnEnds(st, ruleset, { valueFn, prune: 0, dedupe: 0, nodeCap: 200000, maxMoves: 20 });
        dedupeSame = Math.abs(nod.value - truth.value) <= 1e-9 && nod.index === truth.index;
      }
      rows.push({
        gi, turn: Number(st.turn) || 0, pp: Number(st?.me?.resource) || 0, branch: acts.length,
        hand: (st?.me?.hand ?? []).length, myUnits: (st?.me?.board ?? []).length,
        oppUnits: (st?.opponent?.board ?? []).length, amulets: (st?.me?.amulets ?? []).length,
        threat: t.threatAtk, myHp: t.myHp, mustClear: t.mustClear, emptyVsBoard: t.emptyVsBoard,
        truth, pruned, dedupeSame,
      });
      taken += 1;
    }
    const { scores } = scoreCandidates(st, ruleset, 'heuristic');
    await ad.doAction(acts[Math.min(argmaxIndex(scores), acts.length - 1)]);
  }
}

const EPS = 1e-6;
const lost = rows.filter((r) => r.pruned.value < r.truth.value - EPS);
const sameIdx = rows.filter((r) => r.pruned.index === r.truth.index);
const dedupeRows = rows.filter((r) => r.dedupeSame !== null);

console.log(`采样 ${rows.length} 个决策点（turn>=${MIN_TURN}，合法动作>=3）`);
console.log('turn PP 手 我场 敌场 护符 威胁/HP 必解 分支 | truth nodes depth exact ms | prune nodes pruned deduped exact ms | dVal 同首步');
for (const r of rows) {
  console.log(
    `${String(r.turn).padStart(4)} ${String(r.pp).padStart(2)} ${String(r.hand).padStart(2)} ${String(r.myUnits).padStart(4)} ${String(r.oppUnits).padStart(4)} ${String(r.amulets).padStart(4)} ` +
      `${String(r.threat).padStart(4)}/${String(r.myHp).padStart(3)} ${String(r.mustClear ? 'Y' : '.').padStart(4)} ${String(r.branch).padStart(4)} | ` +
      `${String(r.truth.nodes).padStart(6)} ${String(r.truth.depth).padStart(5)} ${String(r.truth.exact ? 'Y' : 'N').padStart(5)} ${String(r.truth.ms).padStart(5)} | ` +
      `${String(r.pruned.nodes).padStart(6)} ${String(r.pruned.pruned).padStart(6)} ${String(r.pruned.deduped).padStart(7)} ${String(r.pruned.exact ? 'Y' : 'N').padStart(5)} ${String(r.pruned.ms).padStart(5)} | ` +
      `${(r.pruned.value - r.truth.value).toFixed(3).padStart(8)} ${r.pruned.index === r.truth.index ? 'Y' : 'N'}`,
  );
}

console.log('');
console.log(`P1 漏解检查   剪枝值 < truth 值的点：${lost.length}/${rows.length}`);
if (lost.length) {
  console.log(
    `   最差 ${Math.min(...lost.map((r) => r.pruned.value - r.truth.value)).toFixed(3)}；涉及 ` +
      lost.map((r) => `t${r.turn}/b${r.branch}/${r.mustClear ? '必解' : '自由'}`).join(' '),
  );
}
console.log(`P1 首步一致   ${sameIdx.length}/${rows.length}（${((sameIdx.length / rows.length) * 100).toFixed(1)}%）`);
console.log(`P2 去重保值   抽查 ${dedupeRows.length} 点，dedupe:0 与 dedupe:1 同值同首步 ${dedupeRows.filter((r) => r.dedupeSame).length}/${dedupeRows.length}`);
console.log(`P3 exact 率   truth ${((rows.filter((r) => r.truth.exact).length / rows.length) * 100).toFixed(1)}%  prune ${((rows.filter((r) => r.pruned.exact).length / rows.length) * 100).toFixed(1)}%`);
console.log(
  `P3 耗时 ms    truth p50 ${q(rows.map((r) => r.truth.ms), 0.5)} p90 ${q(rows.map((r) => r.truth.ms), 0.9)}  |  ` +
    `prune p50 ${q(rows.map((r) => r.pruned.ms), 0.5)} p90 ${q(rows.map((r) => r.pruned.ms), 0.9)} mean ${mean(rows.map((r) => r.pruned.ms)).toFixed(1)}`,
);
console.log(
  `节点          truth mean ${mean(rows.map((r) => r.truth.nodes)).toFixed(0)}  prune mean ${mean(rows.map((r) => r.pruned.nodes)).toFixed(0)}  ` +
    `去重省 mean ${mean(rows.map((r) => r.pruned.deduped)).toFixed(0)}  剪枝省 mean ${mean(rows.map((r) => r.pruned.pruned)).toFixed(0)}`,
);
console.log(`必须解场点 ${rows.filter((r) => r.mustClear).length} 个 / 我方空场且敌有怪 ${rows.filter((r) => r.emptyVsBoard).length} 个`);
