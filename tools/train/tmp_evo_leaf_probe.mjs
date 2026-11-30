// 只读诊断：为什么 evolvedUnitWeight 对候选排序零影响？
//   1. 单元测试：positionValue 是否真的给「已进化」随从加价；
//   2. 叶节点探针：rollout 的叶状态里到底有没有 evolved 单位。
//   node tools/train/tmp_evo_leaf_probe.mjs --deck 63 --opp-deck 0 --games 2
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[Number(arg('deck', 63))];
const oppDeck = lib.decks[Number(arg('opp-deck', 0))];
const GAMES = Number(arg('games', 2));
const W0 = { ...resolvePhi(deck) };
const W8 = { ...W0, evolvedUnitWeight: 8 };

// ---- 1. 单元测试 ----
{
  const mk = (evolved) => ({
    me: { health: 20, board: [{ cardId: '10731120', attack: 4, health: 4, evolved }], hand: [], amulets: [] },
    opponent: { health: 20, board: [], amulets: [] },
  });
  const a = positionValue(mk(false), { weights: W0, keywords: KEYWORD_VALUE });
  const b = positionValue(mk(true), { weights: W0, keywords: KEYWORD_VALUE });
  const c = positionValue(mk(true), { weights: W8, keywords: KEYWORD_VALUE });
  console.log(`[unit] 未进化(w=0)=${a.toFixed(3)}  已进化(w=0)=${b.toFixed(3)}  已进化(w=8)=${c.toFixed(3)}  差=${(c - a).toFixed(3)}`);
}

// ---- 2. 叶节点探针 ----
const MODEL = loadPhiModel();
const KC = resolvePhiKeyCards(deck);
const MIX_LAMBDA = 1;
const mkMix = (W) => ({
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
});
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const S = {
  points: 0,
  evoCandPoints: 0,
  leafHasEvolved: 0,
  leafChecked: 0,
  evoLeafEvolved: 0, // 从 EVOLVE 候选出发的叶子里，我方 evolved 数量 > 0 的次数
  evoRollSteps: 0,
  baseLeafEvolved: 0, // 任何候选叶子里 evolved>0 的次数
  flip: 0, // w=0 与 w=8 的 argmax 不同的决策点
};

for (let g = 0; g < GAMES; g += 1) {
  const seed = (Number(arg('seed', 20260101)) + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: Number(arg('max-turns', 40)), deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    if (st.activePlayer === 'me') {
      const r0 = scoreCandidatesRollout(st, ruleset, mkMix(W0));
      const r8 = scoreCandidatesRollout(st, ruleset, mkMix(W8));
      S.points += 1;
      const i0 = argmaxIndex(r0.scores);
      const i8 = argmaxIndex(r8.scores);
      if (i0 !== i8) S.flip += 1;

      const hasEvo = r0.actions.some((a) => a.type === 'EVOLVE');
      if (hasEvo) S.evoCandPoints += 1;
      for (let i = 0; i < r0.actions.length; i += 1) {
        const isEvo = r0.actions[i].type === 'EVOLVE';
        if (!isEvo && i !== i0) continue; // 只测 EVOLVE 候选和 argmax 候选，省时间
        const leaf = rolloutTo(r0.nexts[i], ruleset, mkMix(W0)).state;
        const evo = (leaf?.me?.board ?? []).filter((u) => u?.evolved && (u?.health ?? 0) > 0).length;
        S.leafChecked += 1;
        if (evo > 0) S.baseLeafEvolved += 1;
        if (isEvo) {
          S.evoLeafEvolved += evo > 0 ? 1 : 0;
          S.evoRollSteps += 1;
        }
      }
    }
    let picked = null;
    if (st.activePlayer === 'me') {
      const r = scoreCandidatesRollout(st, ruleset, mkMix(W0));
      picked = r.actions[argmaxIndex(r.scores)] ?? null;
    }
    if (!picked) {
      const r = scoreCandidatesRollout(st, ruleset, mkMix(W0));
      picked = r.actions[argmaxIndex(r.scores)] ?? { type: 'END_TURN' };
    }
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    await env.observe();
    if (res.termReason[0] !== null) break;
  }
}

console.log(`\n[leaf] 决策点 ${S.points}，其中 EVOLVE 候选 ${S.evoCandPoints}`);
console.log(`[leaf] 检查叶状态 ${S.leafChecked} 个；叶子中我方 evolved>0：${S.baseLeafEvolved}（${((100 * S.baseLeafEvolved) / Math.max(1, S.leafChecked)).toFixed(1)}%）`);
console.log(`[leaf] 从 EVOLVE 候选出发的叶 ${S.evoRollSteps} 个，其中 evolved>0：${S.evoLeafEvolved}`);
console.log(`[leaf] w=0 与 w=8 的 argmax 不同：${S.flip} 个决策点`);
