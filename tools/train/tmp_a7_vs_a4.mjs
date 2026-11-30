// A7（回合末枚举）为什么打不过 A4（单步枚举+12 步贪心续线）？
//
// 口径：同一决策点，分别让 A7 和 A4 走完本回合，比较它们**到达的回合末局面**，
// 并用**同一个叶值**（Φ+1·V，含 A4 的 swing 折扣）给两个终局打分。
//
// 由此把「差 14pp」拆成两种可能：
//   (a) A7 的终局值更低  ⇒ 枚举没找到 A4 找到的路（搜索形状/剪枝问题）
//   (b) A7 的终局值不低但仍输 ⇒ 叶值本身与胜率不一致（估值问题，与搜索无关）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex, opponentSwing } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { enumerateTurnEnds, assessThreat, snapshotState } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 8);
const PER_GAME = num('--samples', 6);
const MIN_TURN = num('--min-turn', 4);
const MAX_STEPS = num('--max-steps', 25);

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };
const opts = { weights: w, keywords: KEYWORD_VALUE };

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

// r12mix1 同源叶值（不含 swing 折扣）
const leafFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};
// A4 的 ensembleValue 口径：补上对手反击折扣（与 rollout.js leafVal 同源）
const scored = (st) => {
  const v = leafFn(st);
  if (Math.abs(v) >= 1000) return v;
  const sw = opponentSwing(st);
  return sw.lethal ? v - 1000 : v - sw.gain * 0.5;
};

const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

const alive = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const sumAtk = (b) => alive(b).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const sigilOf = (p) => (Array.isArray(p?.amulets) ? p.amulets : []).reduce((s, a) => s + Math.max(0, Number(a?.stack) || 0), 0);
const snap = (st) => ({
  pp: Number(st?.me?.resource) || 0,
  hand: (st?.me?.hand ?? []).length,
  myAtk: sumAtk(st?.me?.board),
  myN: alive(st?.me?.board).length,
  foeAtk: sumAtk(st?.opponent?.board),
  foeN: alive(st?.opponent?.board).length,
  myHp: Number(st?.me?.health) || 0,
  foeHp: Number(st?.opponent?.health) || 0,
  sigil: sigilOf(st?.me),
});

/** A4 自己走完本回合：每步重决策，遇 END_TURN 停。 */
function playA4(st0, rulesetRef) {
  let cur = snapshotState(st0);
  let plays = 0;
  for (let i = 0; i < MAX_STEPS; i += 1) {
    const { actions, scores } = scoreCandidatesRollout(cur, rulesetRef, opts);
    const a = actions[argmaxIndex(scores)];
    if (!a || a.type === endTurnName) break;
    let ns = null;
    try {
      ns = applyActionLocally(cur, a, rulesetRef);
    } catch {
      ns = null;
    }
    if (!ns) break;
    cur = ns;
    plays += 1;
  }
  return { st: cur, plays };
}

/** A7 报出的 moves 序列直接落到终局。 */
function playSeq(st0, moves, rulesetRef) {
  let cur = snapshotState(st0);
  let plays = 0;
  for (const a of moves) {
    let ns = null;
    try {
      ns = applyActionLocally(cur, a, rulesetRef);
    } catch {
      ns = null;
    }
    if (!ns) break;
    cur = ns;
    plays += 1;
  }
  return { st: cur, plays };
}

const rows = [];
for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260401 * 1000 + gi * 7919) >>> 0;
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
    const th = assessThreat(st);
    if ((Number(st?.turn) || 0) >= MIN_TURN && acts.filter((a) => a.type !== endTurnName).length >= 2) {
      taken += 1;
      const r = enumerateTurnEnds(st, ruleset, {
        valueFn: leafFn, prune: 1, dedupe: 1, nodeCap: 20000, maxMoves: 20, drawCap: 2, threatWeight: 0.5,
      });
      const a7 = playSeq(st, r.moves ?? [], ruleset);
      const a4 = playA4(st, ruleset);
      const v7 = scored(a7.st);
      const v4 = scored(a4.st);
      rows.push({
        turn: Number(st?.turn) || 0,
        must: th.mustClear ? 'Y' : '.',
        v7, v4, d: v7 - v4,
        plays7: a7.plays, plays4: a4.plays,
        s7: snap(a7.st), s4: snap(a4.st),
      });
      const step = baseDecider(st, ruleset);
      await ad.doAction(step);
      continue;
    }
    const step = baseDecider(st, ruleset);
    await ad.doAction(step);
  }
  process.stdout.write(`  game ${gi + 1}/${GAMES}  样本 ${rows.length}\n`);
}

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const win7 = rows.filter((x) => x.d > 0.01).length;
const win4 = rows.filter((x) => x.d < -0.01).length;
const tie = rows.length - win7 - win4;

process.stdout.write(`\n=== A7 vs A4 回合末局面（同叶值口径，${rows.length} 点）===\n`);
process.stdout.write(`  A7 终局值更高 ${win7}   A4 更高 ${win4}   持平 ${tie}\n`);
process.stdout.write(`  均值 A7 ${mean(rows.map((x) => x.v7)).toFixed(2)}  A4 ${mean(rows.map((x) => x.v4)).toFixed(2)}  差 ${mean(rows.map((x) => x.d)).toFixed(2)}\n`);
process.stdout.write(`  打出牌数 A7 ${mean(rows.map((x) => x.plays7)).toFixed(2)}  A4 ${mean(rows.map((x) => x.plays4)).toFixed(2)}\n`);

const dims = [
  ['pp', '剩余PP'], ['hand', '手牌'], ['myAtk', '我场攻'], ['myN', '我怪数'],
  ['foeAtk', '敌场攻'], ['foeN', '敌怪数'], ['myHp', '我HP'], ['foeHp', '敌HP'], ['sigil', '土片'],
];
process.stdout.write(`\n  维度        A7均值    A4均值     差(A7-A4)\n`);
for (const [k, label] of dims) {
  const m7 = mean(rows.map((x) => x.s7[k]));
  const m4 = mean(rows.map((x) => x.s4[k]));
  process.stdout.write(`  ${label.padEnd(8)} ${m7.toFixed(2).padStart(8)} ${m4.toFixed(2).padStart(9)} ${(m7 - m4).toFixed(2).padStart(11)}\n`);
}

// 需要解场的子集单独看
const must = rows.filter((x) => x.must === 'Y');
if (must.length) {
  process.stdout.write(`\n  必解场子集 ${must.length} 点：A7 更高 ${must.filter((x) => x.d > 0.01).length} / A4 更高 ${must.filter((x) => x.d < -0.01).length}，均值差 ${mean(must.map((x) => x.d)).toFixed(2)}\n`);
}
