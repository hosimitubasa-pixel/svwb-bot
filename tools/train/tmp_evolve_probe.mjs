// 只读探针：现役 r12mix1 会不会主动进化（保场面 / 提升交换能力）与主动解场？
//
// EVOLVE 在规则层只能指向**我方**场上单位（legality.js L706-715，带 attackerIndex、
// 无 targetIndex），所以「进化解场」只能是进化后靠身材去交换，不能直接消灭对面。
// 那么要回答两件事：
//   1. 有可进化随从时，argmax 选不选 EVOLVE？最佳 EVOLVE 落后 argmax 多少分？
//   2. 有可攻击敌方随从时，选不选 ATTACK(targetKind=UNIT)？还是全打脸？
// 卡组核心机制「迷歌侦探进化后每回合白嫖 1 费」完全依赖主动进化，因此单独统计它。
//
//   node tools/train/tmp_evolve_probe.mjs --opp-deck 0 --games 6 --seed 20260101
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';
import { PHI_VECTOR_IDX } from '../../src/decide/phi-vector.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 6));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STOP_FOE = Number(arg('stop-at-foe', 0)) === 1;
// 诊断开关：把 V 表里「进化点留存」的权重清零，检验「V 表给不进化发工资」这条因果。
const ZERO_EP = Number(arg('zero-ep', 0)) === 1;
// 进化定价扫参：不经卡组 json，直接在本次运行里覆盖 Φ 的三个新旋钮。
const EVO_W = Number(arg('evo-w', NaN));
const SUPER_W = Number(arg('super-w', NaN));
const EFF_W = Number(arg('evo-eff-w', NaN));
const EP_MULT = Number(arg('ep-mult', NaN));
const STEPS = Number(arg('steps', 12));
const DIAG = Number(arg('diag', 0)) === 1;
const EVO_BIAS = Number(arg('evo-bias', NaN));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = { ...resolvePhi(deck) };
if (Number.isFinite(EVO_W)) W.evolvedUnitWeight = EVO_W;
if (Number.isFinite(SUPER_W)) W.superEvolvedUnitWeight = SUPER_W;
if (Number.isFinite(EFF_W)) W.evolveEffectWeight = EFF_W;
if (Number.isFinite(EP_MULT)) {
  for (const k of ['evolvedUnitWeight', 'superEvolvedUnitWeight', 'evolveEffectWeight']) {
    if (W[k] > 0) W[k] *= EP_MULT;
  }
}
if (W.evolvedUnitWeight || W.superEvolvedUnitWeight || W.evolveEffectWeight) {
  process.stderr.write(
    `[evo] evolvedUnitWeight=${W.evolvedUnitWeight} super=${W.superEvolvedUnitWeight} eff=${W.evolveEffectWeight}\n`,
  );
}
const MODEL = (() => {
  if (!ZERO_EP) return null;
  const m = loadPhiModel();
  const log = [];
  for (const k of ['x.epRemaining', 'x.sepRemaining']) {
    const i = PHI_VECTOR_IDX[k];
    if (i != null && Array.isArray(m.a)) {
      log.push(`${k}[${i}]: ${Number(m.a[i]).toFixed(3)} -> 0`);
      m.a[i] = 0;
    } else log.push(`${k}[${i}]: SKIP kind=${m.kind} a=${typeof m.a}`);
    if (k in W) W[k] = 0;
  }
  process.stderr.write(`[diag] ${log.join(' | ')}\n`);
  return m;
})();
const KC = resolvePhiKeyCards(deck);
const NAME = new Map((cards.cards ?? []).map((c) => [Number(c.id ?? c.cardId), c.name ?? String(c.id)]));

const heurOpts = { keywords: KEYWORD_VALUE };
const MIX_LAMBDA = 1;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: STEPS,
  keyCards: KC,
  ...(STOP_FOE ? { stopAtFoeTurn: 1 } : {}),
  ...(Number.isFinite(EVO_BIAS) ? { evolveBias: EVO_BIAS } : {}),
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const T = {
  decisions: 0,
  picked: { END_TURN: 0, PLAY_CARD: 0, EVOLVE: 0, ATTACK_UNIT: 0, ATTACK_FACE: 0, ACTIVATE: 0, OTHER: 0 },
  evoAvail: 0, evoPicked: 0, evoGapSum: 0, evoGapMax: -Infinity, evoGapMin: Infinity,
  evoRank: {},
  evoAvailWithFoeUnits: 0, evoPickedWithFoeUnits: 0,
  atkUnitAvail: 0, atkUnitPicked: 0, atkFacePicked: 0,
  atkUnitGapSum: 0,
  detectiveOnBoardUnevolved: 0, detectiveEvolved: 0,
  evoByCard: new Map(),
  myEvoTotal: 0,
  myEmptyBoard: 0,
  myHandSum: 0,
  endTurnWithBoard: 0,
};

const targetsOf = (a) => (a.type === 'ATTACK' ? (a.targetKind === 'UNIT' ? 'ATTACK_UNIT' : 'ATTACK_FACE') : a.type);

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    let picked = null;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      if (DIAG && !globalThis.__evoDiag) {
        globalThis.__evoDiag = 1;
        const pv = positionValue(st, { weights: mixOpts.weights, keywords: KEYWORD_VALUE });
        process.stderr.write(
          `[diag] mixOpts.weights.evolvedUnitWeight=${mixOpts.weights.evolvedUnitWeight}`
          + ` sameObj=${mixOpts.weights === W} pv=${pv.toFixed(2)}`
          + ` boardEvolved=${(st.me?.board ?? []).filter((u) => u.evolved).length}/${(st.me?.board ?? []).length}\n`,
        );
      }
      const best = argmaxIndex(scores);
      const bestAct = actions[best];
      picked = bestAct;
      const kind = targetsOf(bestAct);
      T.decisions += 1;
      T.picked[kind in T.picked ? kind : 'OTHER'] += 1;

      const foeUnits = (st.opponent?.board ?? []).length;
      const myUnits = (st.me?.board ?? []).length;
      T.myHandSum += (st.me?.hand ?? []).length;
      if (myUnits === 0) T.myEmptyBoard += 1;
      if (kind === 'END_TURN' && myUnits > 0) T.endTurnWithBoard += 1;
      const evoIdx = [];
      const atkUnitIdx = [];
      for (let i = 0; i < actions.length; i += 1) {
        if (actions[i]?.type === 'EVOLVE') evoIdx.push(i);
        if (targetsOf(actions[i]) === 'ATTACK_UNIT') atkUnitIdx.push(i);
      }
      if (DIAG && evoIdx.length > 0 && !globalThis.__evoDiag2) {
        globalThis.__evoDiag2 = 1;
        const mkOpts = (wv) => {
          const WW = { ...W, evolvedUnitWeight: wv };
          return {
            ...mixOpts,
            weights: WW,
            valueFn: (st2) => {
              const v = learnedPhiValue(st2, { weights: WW, keyCards: KC }, MODEL);
              if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
              return positionValue(st2, { weights: WW, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
            },
          };
        };
        const ra = scoreCandidatesRollout(st, ruleset, mkOpts(0));
        const rb = scoreCandidatesRollout(st, ruleset, mkOpts(8));
        const bestOf = (r, t) => {
          let m = -Infinity;
          for (let i = 0; i < r.actions.length; i += 1) if (r.actions[i].type === t && r.scores[i] > m) m = r.scores[i];
          return m;
        };
        const ia = argmaxIndex(ra.scores);
        const ib = argmaxIndex(rb.scores);
        process.stderr.write(
          `[diag2] 候选 ${ra.actions.length}；argmax w0=${JSON.stringify(ra.actions[ia])} w8=${JSON.stringify(rb.actions[ib])}`
          + `；bestEVO w0=${bestOf(ra, 'EVOLVE').toFixed(2)} w8=${bestOf(rb, 'EVOLVE').toFixed(2)}`
          + `；bestEND w0=${bestOf(ra, 'END_TURN').toFixed(2)} w8=${bestOf(rb, 'END_TURN').toFixed(2)}\n`,
        );
        let moved = 0;
        for (let i = 0; i < ra.actions.length; i += 1) if (Math.abs(ra.scores[i] - rb.scores[i]) > 1e-9) moved += 1;
        process.stderr.write(`[diag2] 分数发生变化的候选 ${moved}/${ra.actions.length}\n`);
      }
      if (evoIdx.length > 0) {
        T.evoAvail += 1;
        let bestEvo = -Infinity;
        let bestEvoRank = 0;
        for (const i of evoIdx) if (scores[i] > bestEvo) bestEvo = scores[i];
        for (let i = 0; i < actions.length; i += 1) if (scores[i] > bestEvo) bestEvoRank += 1;
        const key = String(bestEvoRank + 1);
        T.evoRank[key] = (T.evoRank[key] ?? 0) + 1;
        const gap = scores[best] - bestEvo;
        T.evoGapSum += gap;
        if (gap > T.evoGapMax) T.evoGapMax = gap;
        if (gap < T.evoGapMin) T.evoGapMin = gap;
        if (foeUnits > 0) {
          T.evoAvailWithFoeUnits += 1;
          if (kind === 'EVOLVE') T.evoPickedWithFoeUnits += 1;
        }
        if (kind === 'EVOLVE') T.evoPicked += 1;
      }
      if (atkUnitIdx.length > 0) {
        T.atkUnitAvail += 1;
        if (kind === 'ATTACK_UNIT') T.atkUnitPicked += 1;
        let bestAU = -Infinity;
        for (const i of atkUnitIdx) if (scores[i] > bestAU) bestAU = scores[i];
        T.atkUnitGapSum += scores[best] - bestAU;
      }
      if (kind === 'ATTACK_FACE') T.atkFacePicked += 1;

      if (kind === 'EVOLVE') {
        const u = st.me.board?.[bestAct.attackerIndex];
        const cid = Number(u?.cardId ?? u?.id);
        T.evoByCard.set(cid, (T.evoByCard.get(cid) ?? 0) + 1);
        T.myEvoTotal += 1;
        if (cid === 11034110) T.detectiveEvolved += 1;
      }
      const det = (st.me.board ?? []).find((u) => Number(u.cardId ?? u.id) === 11034110);
      if (det && !det.evolved) T.detectiveOnBoardUnevolved += 1;
    }
    if (!picked) {
      const r = scoreCandidatesRollout(st, ruleset, mixOpts);
      picked = r.actions[argmaxIndex(r.scores)] ?? { type: 'END_TURN' };
    }
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  process.stderr.write(`  局 ${g + 1}: winner=${String(over)}\n`);
}

const pct = (a, b) => (b > 0 ? `${(100 * a / b).toFixed(1)}%` : 'n/a');
const out = [];
out.push(`[进化/解场探针] deck${MAIN} vs deck${OPP}（对手=heur）${GAMES} 局 seed ${BASE}${STOP_FOE ? ' stopAtFoeTurn=1' : ''}`);
out.push('');
out.push(`决策点总数 ${T.decisions}`);
out.push('  argmax 选了：' + Object.entries(T.picked).filter(([, v]) => v > 0)
  .map(([k, v]) => `${k} ${v}(${pct(v, T.decisions)})`).join('  '));
out.push('');
out.push('--- 进化 ---');
out.push(`有 EVOLVE 候选的决策点 ${T.evoAvail}（${pct(T.evoAvail, T.decisions)} of 全部）`);
out.push(`  其中真的进化了   ${T.evoPicked}（${pct(T.evoPicked, T.evoAvail)} of 有候选）`);
out.push(`  最佳 EVOLVE 落后 argmax：均 ${(T.evoGapSum / Math.max(1, T.evoAvail)).toFixed(1)} 分，`
  + `最小 ${T.evoGapMin === Infinity ? 'n/a' : T.evoGapMin.toFixed(1)}，最大 ${T.evoGapMax === -Infinity ? 'n/a' : T.evoGapMax.toFixed(1)}`);
out.push(`  最佳 EVOLVE 排名分布：${Object.entries(T.evoRank).sort((a, b) => Number(a[0]) - Number(b[0]))
  .map(([k, v]) => `第${k}名 ${v}`).join('  ')}`);
out.push(`  敌方场上有随从时：有候选 ${T.evoAvailWithFoeUnits}，进化了 ${T.evoPickedWithFoeUnits}`
  + `（${pct(T.evoPickedWithFoeUnits, T.evoAvailWithFoeUnits)}）`);
out.push(`  迷歌侦探在场未进化且可进化：${T.detectiveOnBoardUnevolved} 个决策点；真进化它 ${T.detectiveEvolved} 次`);
out.push(`  进化随从明细：${[...T.evoByCard.entries()].map(([k, v]) => `${NAME.get(k) ?? k}×${v}`).join('  ') || '（一次都没有）'}`);
out.push('');
out.push('--- 解场 ---');
out.push(`有「攻击敌方随从」候选的决策点 ${T.atkUnitAvail}（${pct(T.atkUnitAvail, T.decisions)}）`);
out.push(`  真的攻击随从 ${T.atkUnitPicked}（${pct(T.atkUnitPicked, T.atkUnitAvail)} of 有候选）`);
out.push(`  攻击主战者 ${T.atkFacePicked}（${pct(T.atkFacePicked, T.decisions)} of 全部）`);
out.push(`  最佳 ATTACK_UNIT 落后 argmax：均 ${(T.atkUnitGapSum / Math.max(1, T.atkUnitAvail)).toFixed(1)} 分`);
out.push('');
out.push(`--- 场面 ---`);
out.push(`我方空场的决策点 ${T.myEmptyBoard}（${pct(T.myEmptyBoard, T.decisions)} of 全部）`);
out.push(`  空场时凑不出任何 EVOLVE 候选 —— 这是「不进化」的第一层原因`);
out.push(`我方有随从却仍 END_TURN ${T.endTurnWithBoard} 次（${pct(T.endTurnWithBoard, T.decisions)} of 全部）`);
out.push(`平均手牌 ${(T.myHandSum / Math.max(1, T.decisions)).toFixed(1)} 张`);
console.log(out.join('\n'));
