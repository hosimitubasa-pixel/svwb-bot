// A7「提前收手」到底合不合理？
//
// 用户的判据：解场完毕、手卡过牌打完、启动点满、对空气进化无收益 ⇒ 收手没问题。
// 所以不能罚「收手」本身，只能罚「有解场手段却没解就收手」。
//
// 本探针对每个决策点跑 A7，落到它的终局，然后分桶：
//   ① 解场完毕终局（敌场无怪）
//   ② PP 已用尽（想打也打不出）
//   ③ 无可打动作（枚举出的动作全是无效/无收益）
//   ④ ★可疑早收：敌场还有怪 + 我方还有 PP + 当前局面存在单动作即可降低敌场攻
// 并给 ④ 补上对照：A4 在同一起点走完本回合后的敌场攻 / 剩余 PP。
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
import { enumerateTurnEnds, snapshotState } from '../../src/decide/turn-ends.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 8);
const PER_GAME = num('--samples', 6);
const MIN_TURN = num('--min-turn', 4);
const MAX_STEPS = num('--max-steps', 25);
const TW = num('--te-threat', 1.0);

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

const leafFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};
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
for (const d of deckLib.decks) if (d.class && !byClass.has(d.class)) byClass.set(d.class, d);
const foePool = [...byClass.values()];

const alive = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const sumAtk = (b) => alive(b).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const ppOf = (st) => Math.max(0, Number(st?.me?.resource) || 0);

function playA4(st0) {
  let cur = snapshotState(st0);
  let plays = 0;
  for (let i = 0; i < MAX_STEPS; i += 1) {
    const { actions, scores } = scoreCandidatesRollout(cur, ruleset, opts);
    const a = actions[argmaxIndex(scores)];
    if (!a || a.type === endTurnName) break;
    let ns = null;
    try { ns = applyActionLocally(cur, a, ruleset); } catch { ns = null; }
    if (!ns) break;
    cur = ns;
    plays += 1;
  }
  return { st: cur, plays };
}

function playSeq(st0, moves) {
  let cur = snapshotState(st0);
  let plays = 0;
  for (const a of moves) {
    let ns = null;
    try { ns = applyActionLocally(cur, a, ruleset); } catch { ns = null; }
    if (!ns) break;
    cur = ns;
    plays += 1;
  }
  return { st: cur, plays };
}

/** 当前局面是否「存在单个动作即可降低敌方场攻（或清掉怪）」。 */
function oneShotClearExists(st) {
  const acts = enumerateActions(st, ruleset);
  const baseAtk = sumAtk(st?.opponent?.board);
  const baseN = alive(st?.opponent?.board).length;
  for (const a of acts) {
    if (a.type === endTurnName) continue;
    let ns = null;
    try { ns = applyActionLocally(st, a, ruleset); } catch { ns = null; }
    if (!ns) continue;
    if (sumAtk(ns?.opponent?.board) < baseAtk || alive(ns?.opponent?.board).length < baseN) return true;
  }
  return false;
}

const bucket = { clearDone: 0, noPp: 0, noAction: 0, suspect: 0, total: 0 };
const susp = [];

for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (20260501 * 1000 + gi * 7919) >>> 0;
  const me = gi % 2 === 0 ? 'first' : 'second';
  const foe = foePool[gi % foePool.length];
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foe], seed, mySeat: me, maxTurns: 40, opponentDecider: baseDecider,
  });
  let taken = 0;
  let guard = 0;
  while (!ad.isOver() && guard < 400 && taken < PER_GAME) {
    guard += 1;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const turn = Number(st?.turn) || 0;
    if (turn >= MIN_TURN && acts.filter((a) => a.type !== endTurnName).length >= 3) {
      taken += 1;
      bucket.total += 1;
      const r = enumerateTurnEnds(st, ruleset, {
        valueFn: leafFn, prune: 0, dedupe: 1, nodeCap: 20000, maxMoves: 20, drawCap: 2, threatWeight: TW,
      });
      const endSt = r.moves?.length ? playSeq(st, r.moves).st : snapshotState(st);
      const foeN = alive(endSt?.opponent?.board).length;
      const foeAtk = sumAtk(endSt?.opponent?.board);
      const ppLeft = ppOf(endSt);
      const handN = (endSt?.me?.hand ?? []).length;
      const myAtk = sumAtk(endSt?.me?.board);
      const stopIdx = r.moves?.length ? null : r.index;

      if (foeN === 0) bucket.clearDone += 1;
      else if (ppLeft === 0) bucket.noPp += 1;
      else if (!oneShotClearExists(st)) bucket.noAction += 1;
      else {
        bucket.suspect += 1;
        const a4 = playA4(st);
        susp.push({
          turn, foeN, foeAtk, ppLeft, handN, myAtk,
          a4FoeAtk: sumAtk(a4.st?.opponent?.board),
          a4FoeN: alive(a4.st?.opponent?.board).length,
          a4Pp: ppOf(a4.st),
          a4Plays: a4.plays,
          a7Plays: r.moves?.length ?? 0,
          vA7: scored(endSt), vA4: scored(a4.st),
          idx: r.index ?? stopIdx,
        });
      }
    }
    if (taken >= PER_GAME) break;
    await ad.doAction(baseDecider(st, ruleset));
  }
  process.stdout.write(`  game ${gi + 1}/${GAMES}  采样 ${bucket.total}\n`);
}

const pct = (n) => (bucket.total ? `${((n / bucket.total) * 100).toFixed(1)}%` : '-');
process.stdout.write(`\n=== A7 收手情形分桶（${bucket.total} 个决策点，TW=${TW}）===\n`);
process.stdout.write(`  ① 解场完毕才收手（敌场无怪）        ${String(bucket.clearDone).padStart(4)}  ${pct(bucket.clearDone)}\n`);
process.stdout.write(`  ② PP 用尽才收手                     ${String(bucket.noPp).padStart(4)}  ${pct(bucket.noPp)}\n`);
process.stdout.write(`  ③ 无可清场动作（单步内清不掉）      ${String(bucket.noAction).padStart(4)}  ${pct(bucket.noAction)}\n`);
process.stdout.write(`  ④ ★可疑早收（有怪+有PP+能一步清场） ${String(bucket.suspect).padStart(4)}  ${pct(bucket.suspect)}\n`);

if (susp.length) {
  const avg = (k) => (susp.reduce((s, r) => s + r[k], 0) / susp.length).toFixed(2);
  process.stdout.write(`\n  ④ 明细均值（${susp.length} 点）：\n`);
  process.stdout.write(`    A7 终局：敌怪 ${avg('foeN')} 敌场攻 ${avg('foeAtk')} 剩余PP ${avg('ppLeft')} 我场攻 ${avg('myAtk')} 手牌 ${avg('handN')} 动作 ${avg('a7Plays')}\n`);
  process.stdout.write(`    A4 终局：敌怪 ${avg('a4FoeN')} 敌场攻 ${avg('a4FoeAtk')} 剩余PP ${avg('a4Pp')} 动作 ${avg('a4Plays')}\n`);
  process.stdout.write(`    叶值：A7 ${avg('vA7')}  A4 ${avg('vA4')}\n`);
  const better = susp.filter((r) => r.vA4 > r.vA7 + 0.01).length;
  const same = susp.filter((r) => Math.abs(r.vA4 - r.vA7) <= 0.01).length;
  process.stdout.write(`    A4 叶值更高 ${better}  持平 ${same}  A7 更高 ${susp.length - better - same}\n`);
  process.stdout.write(`\n    前 8 点：\n`);
  for (const r of susp.slice(0, 8)) {
    process.stdout.write(`      t${String(r.turn).padStart(2)}  敌怪${r.foeN}/atk${r.foeAtk} pp${r.ppLeft} 手${r.handN}  A7走${r.a7Plays}  A4走${r.a4Plays}(敌atk${r.a4FoeAtk})  叶值 A7 ${r.vA7.toFixed(1)} / A4 ${r.vA4.toFixed(1)}\n`);
  }
}
