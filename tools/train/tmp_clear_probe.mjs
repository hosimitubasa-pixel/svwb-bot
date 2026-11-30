// 只读探针：现役 r12mix1（含卡组 phi.evolveBias）到底做不做解场。
//
// 用户的口径：「这套牌靠 8 费奇美拉 + 明月花，但解场卡也有很多，不太存在解不了场的局面」。
// 所以这里不看「有没有 ATTACK_UNIT」，而是看**手上有解场卡、敌方场上有随从**时选了什么：
//   · 机会点 = 敌方随从 >=1 且 手里有费用够的解场卡（PLAY_CARD 候选里出现解场卡 id）
//   · 守解场率 = 机会点里 argmax 真的打出解场卡
//   · 放任量 = 选了 END_TURN 时敌方场上随从的总攻击力（这就是「留场面给对面打脸」）
//
//   node tools/train/tmp_clear_probe.mjs --opp-deck 62 --games 10 --seed 20260101
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue, boardValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 6));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));
const EVO_BIAS = Number(arg('evo-bias', NaN));

// 本套牌里「能对敌方随从造成伤害/消灭」的卡。90031310 是琪可塞进手的 1 费魔弹，
// 90001210 神域的物证只是抽牌护符，不算解场。
const CLEAR_IDS = new Set([
  '10131320', // 暴风破   1费  单体 X（X=2+本卡魔力增幅次数）
  '10731120', // 小型怪兽 2费  单体 1
  '90031310', // 玛纳利亚魔弹 1费 随机 1 个 3 点
  '11034120', // 劫焰奇美拉 8费 全体 土印数
  '10534120', // 明越花·阿罗 10费(减) 单体 10
]);
const CLEAR_NAME = {
  10131320: '暴风破', 10731120: '小型怪兽', 90031310: '玛纳利亚魔弹',
  11034120: '劫焰奇美拉', 10534120: '明越花',
};

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W0 = resolvePhi(deck);
const BOOST_WEIGHT_RAW = arg('boost-weight', undefined);
const W = BOOST_WEIGHT_RAW === undefined ? W0 : { ...W0, boostWeight: Number(BOOST_WEIGHT_RAW) };
const KC = resolvePhiKeyCards(deck);
const CARD = new Map((cards.cards ?? []).map((c) => [String(c.id ?? c.cardId), c]));

const heurOpts = { keywords: KEYWORD_VALUE };
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
const PHI_MODEL_PATH = String(arg('phi-model', '')).trim();
const STOP_FOE = arg('stop-foe-turn', '') === '1';
const END_TURN_BIAS = Number(arg('end-turn-bias', 0)) || 0;
const PHI_MODEL = PHI_MODEL_PATH ? loadPhiModel(PHI_MODEL_PATH) : null;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: STEPS,
  keyCards: KC,
  ...(Number.isFinite(EVO_BIAS) ? { evolveBias: EVO_BIAS } : {}),
  ...(STOP_FOE ? { stopAtFoeTurn: true } : {}),
  ...(END_TURN_BIAS !== 0 ? { endTurnBias: END_TURN_BIAS } : {}),
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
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
  games: 0, wins: 0,
  foeNonEmpty: 0,
  opportune: 0, opportuneCleared: 0, opportuneEndTurn: 0, opportuneOther: 0,
  clearGapSum: 0, clearGapMax: -Infinity, clearGapMin: Infinity,
  bestClearRank: {},
  endTurnFoeAtkSum: 0, endTurnCount: 0,
  endTurnFoeAtkSumOpp: 0, endTurnCountOpp: 0,
  opportunityFoeAtkSum: 0,
  perCard: new Map(),
  answerableNoCard: 0,
  foeAtkSumAll: 0,
  endTurnFoeUnitsSum: 0,
  badTrade: 0,
};
const bump = (k) => T.perCard.set(k, (T.perCard.get(k) ?? 0) + 1);

const handIdsOf = (st) => (st.me?.hand ?? []).map((c) => String(c?.cardId ?? c?.id ?? ''));
const foeBoard = (st) => (st.opponent?.board ?? []).filter((u) => u && u.health > 0);
const foeAtk = (st) => foeBoard(st).reduce((s, u) => s + (Number(u.attack) || 0), 0);

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  T.games += 1;
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    let picked = null;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const best = argmaxIndex(scores);
      const bestAct = actions[best];
      picked = bestAct;
      T.decisions += 1;

      const fb = foeBoard(st);
      T.foeAtkSumAll += foeAtk(st);
      if (fb.length > 0) T.foeNonEmpty += 1;

      // 候选里的解场动作（按卡 id 认，不看 rollout 给的分数）
      const clearIdx = [];
      for (let i = 0; i < actions.length; i += 1) {
        const a = actions[i];
        if (a?.type !== 'PLAY_CARD') continue;
        const hid = a.handIndex != null ? String(st.me?.hand?.[a.handIndex]?.cardId ?? st.me?.hand?.[a.handIndex]?.id ?? '') : '';
        if (CLEAR_IDS.has(hid)) clearIdx.push(i);
      }
      const handClear = handIdsOf(st).filter((id) => CLEAR_IDS.has(id));

      if (fb.length > 0 && clearIdx.length > 0) {
        T.opportune += 1;
        T.opportunityFoeAtkSum += foeAtk(st);
        const bestClear = Math.max(...clearIdx.map((i) => scores[i]));
        const gap = scores[best] - bestClear;
        T.clearGapSum += gap;
        if (gap > T.clearGapMax) T.clearGapMax = gap;
        if (gap < T.clearGapMin) T.clearGapMin = gap;
        let rank = 0;
        for (let i = 0; i < actions.length; i += 1) if (scores[i] > bestClear) rank += 1;
        T.bestClearRank[String(rank + 1)] = (T.bestClearRank[String(rank + 1)] ?? 0) + 1;

        const pickedIsClear = bestAct?.type === 'PLAY_CARD' && clearIdx.includes(best);
        if (pickedIsClear) {
          T.opportuneCleared += 1;
          const hid = String(st.me?.hand?.[bestAct.handIndex]?.cardId ?? '');
          bump(hid);
        } else if (bestAct?.type === 'END_TURN') {
          T.opportuneEndTurn += 1;
        } else {
          T.opportuneOther += 1;
        }
      } else if (fb.length > 0 && handClear.length === 0) {
        T.answerableNoCard += 1;
      }

      if (bestAct?.type === 'END_TURN') {
        T.endTurnCount += 1;
        T.endTurnFoeAtkSum += foeAtk(st);
        T.endTurnFoeUnitsSum += fb.length;
        if (fb.length > 0) {
          T.endTurnCountOpp += 1;
          T.endTurnFoeAtkSumOpp += foeAtk(st);
        }
      }
    }
    // 与 tmp_evolve_probe / bench 同一套推进方式：按 JSON 找到本局决策在 envActs 里的下标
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
  if (over === 'me') T.wins += 1;
  process.stderr.write(`  局 ${g + 1}: ${String(over)}\n`);
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');
const out = [];
out.push(`=== 解场探针：deck ${MAIN} ${deck.name ?? ''} vs deck ${OPP} ${oppDeck.name ?? ''}  对手 heur ===`);
out.push(`局数 ${GAMES}  决策点 ${T.decisions}  进化倾向 ${W.evolveBias ?? 0}  steps ${STEPS}`);
out.push('');
out.push(`敌方场上有随从的决策点 ${T.foeNonEmpty}（${pct(T.foeNonEmpty, T.decisions)}），其平均敌方总攻击力 ${(T.foeAtkSumAll / Math.max(1, T.decisions)).toFixed(1)}`);
out.push('');
out.push('--- 机会点：敌方场上>=1 随从 且 手里有费用够的解场卡 ---');
out.push(`  机会点 ${T.opportune}（${pct(T.opportune, T.decisions)} of 全部）  其平均敌方总攻击力 ${(T.opportunityFoeAtkSum / Math.max(1, T.opportune)).toFixed(1)}`);
out.push(`  真的解场 ${T.opportuneCleared}（${pct(T.opportuneCleared, T.opportune)} of 机会）`);
out.push(`  改成 END_TURN ${T.opportuneEndTurn}（${pct(T.opportuneEndTurn, T.opportune)} of 机会）`);
out.push(`  出了别的牌 ${T.opportuneOther}（${pct(T.opportuneOther, T.opportune)} of 机会）`);
out.push(`  最佳解场候选落后 argmax：均 ${(T.clearGapSum / Math.max(1, T.opportune)).toFixed(1)} 分，最小 ${T.clearGapMin === Infinity ? '-' : T.clearGapMin.toFixed(1)}，最大 ${T.clearGapMax === -Infinity ? '-' : T.clearGapMax.toFixed(1)}`);
out.push(`  最佳解场候选排名分布：${Object.entries(T.bestClearRank).sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => `第${k}名 ${v}`).join('  ')}`);
out.push(`  解场明细：${[...T.perCard.entries()].map(([k, v]) => `${CLEAR_NAME[k] ?? k}×${v}`).join('  ') || '（一次都没有）'}`);
out.push('');
out.push('--- 放任量：选 END_TURN 时的敌方面板 ---');
out.push(`  END_TURN ${T.endTurnCount} 次（${pct(T.endTurnCount, T.decisions)} of 全部）`);
out.push(`  其中敌方有随从 ${T.endTurnCountOpp} 次，这些时候敌方总攻击力均 ${(T.endTurnFoeAtkSumOpp / Math.max(1, T.endTurnCountOpp)).toFixed(1)}，敌随从数均 ${(T.endTurnFoeUnitsSum / Math.max(1, T.endTurnCount)).toFixed(1)}`);
out.push(`  想让也解不了的决策点（敌方有随从但手里没有解场卡）${T.answerableNoCard}（${pct(T.answerableNoCard, T.foeNonEmpty)} of 敌有随从）`);
out.push('');
for (const id of CLEAR_IDS) {
  const c = CARD.get(id);
  out.push(`  ${CLEAR_NAME[id] ?? id} cost=${c?.cost ?? '?'} effects=${c?.effects ? 'yes' : 'NO'} 实际打出 ${T.perCard.get(id) ?? 0} 次`);
}
const id = '10131320';
const storm = CARD.get(id);
out.push('');
out.push(`暴风破 effects 原文：${JSON.stringify(storm?.effects)}`);
out.push(`  ⇒ 只有 x 声明、没有 onPlay.damage ⇒ 打出后引擎无任何结算`);
// 量化「杀一个随从」在 positionValue 里值多少分，和「放任」值多少分
const fake = (atk, hp) => ({ board: [{ attack: atk, health: hp, keywords: [], cardId: 'x' }] });
const one = (a, h) => boardValue(fake(a, h).board, { weights: W, keywords: KEYWORD_VALUE });
out.push('');
out.push(`刻度：boardValue 单价 —— 1/1 = ${one(1, 1).toFixed(2)}，2/2 = ${one(2, 2).toFixed(2)}，3/3 = ${one(3, 3).toFixed(2)}，4/4 = ${one(4, 4).toFixed(2)}（已含 oppUnitDiscount=${W.oppUnitDiscount}）`);
console.log(out.join('\n'));
