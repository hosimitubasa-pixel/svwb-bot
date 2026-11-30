// 只读诊断：为什么【空过 END_TURN】会压过「明明能打的牌 / 能点的启动」？
//
// 前一次实测发现一个很可疑的现象：END_TURN 与「打 0 费明越花」两条分支
// 各自 rolloutTo(12 步) 之后落在**完全相同**的叶状态上，分数却差 14 分。
// 若普遍如此，说明 rollout 太长、把候选抹平成同一终局，比较失去区分度，
// 决策实际退化由 step 级启发式项决定。
//
// 本探针在每个「END_TURN 是 argmax、且存在非 END_TURN 候选」的我方决策点：
//   · 对比 END_TURN 与最佳非 END_TURN 候选的分数与叶状态
//   · 统计「叶完全相同」的出现比例
//   · 打印若干条明细（含分差、叶摘要）
//
//   node tools/train/tmp_endturn_diag.mjs --opp-deck 0 --games 6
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
import { phiVector, PHI_VECTOR_NAMES, PHI_VECTOR_DIM } from '../../src/decide/phi-vector.js';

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

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel(String(arg('phi-model', '')).trim() || undefined);

const mixOpts = {
  keywords: KEYWORD_VALUE, weights: W, steps: STEPS, keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const leafKey = (L) => [
  L.turn, L.me?.health, L.me?.resource, L.me?.hand?.length,
  (L.me?.board ?? []).filter((u) => u.health > 0).length,
  L.opponent?.health, (L.opponent?.board ?? []).filter((u) => u.health > 0).length,
].join('|');

const T = { idle: 0, same: 0, diff: 0, gaps: [], examples: [] };
const A = PHI_MODEL?.a ?? null;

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
    let pos = -1;
    let allActions = null;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      allActions = actions;
      const best = argmaxIndex(scores);
      pos = best;
      if (actions[best]?.type === 'END_TURN' && actions.length > 1) {
        let alt = -1;
        for (let i = 0; i < actions.length; i += 1) {
          if (i !== best && actions[i]?.type !== 'END_TURN' && (alt < 0 || scores[i] > scores[alt])) alt = i;
        }
        if (alt >= 0) {
          T.idle += 1;
          const gap = scores[best] - scores[alt];
          T.gaps.push(gap);
          const leafE = rolloutTo(applyActionLocally(st, actions[best], ruleset), ruleset, mixOpts).state;
          const leafA = rolloutTo(applyActionLocally(st, actions[alt], ruleset), ruleset, mixOpts).state;
          const same = leafKey(leafE) === leafKey(leafA);
          if (same) T.same += 1; else T.diff += 1;
          if (T.examples.length < 8) {
            const tag = (a) => {
              if (!a) return '?';
              if (a.type === 'END_TURN') return 'END_TURN';
              if (a.type === 'ACTIVATE') return `启动#${a.amuletIndex}`;
              if (a.type === 'PLAY_CARD') return `出牌#${a.handIndex}`;
              return `${a.type}#${a.attackerIndex ?? a.handIndex ?? ''}`;
            };
            const dPhi = [];
            if (!same && A) {
              const vE = phiVector(leafE, { weights: W, keyCards: KC });
              const vA = phiVector(leafA, { weights: W, keyCards: KC });
              for (let i = 0; i < PHI_VECTOR_DIM; i += 1) {
                const d = vE[i] - vA[i];
                if (Math.abs(d) > 1e-9) {
                  const sign = ['w.myBoard', 'w.sigil', 'w.hand', 'w.boost'].includes(PHI_VECTOR_NAMES[i]) ? 1 : -1;
                  const dPos = sign * d;
                  if (Math.abs(dPos) > 1) dPhi.push(`${PHI_VECTOR_NAMES[i]}Δ=${d.toFixed(1)}→pos${dPos.toFixed(1)}`);
                }
              }
            }
            T.examples.push(
              `  ${seed} #${T.idle}: 我HP${st.me?.health} PP${st.me?.resource} 手${st.me?.hand?.length}`
              + ` 场${(st.me?.board ?? []).filter((u) => u.health > 0).length} | 敌HP${st.opponent?.health}`
              + ` 场${(st.opponent?.board ?? []).filter((u) => u.health > 0).length}`
              + ` ⇒ END_TURN ${scores[best].toFixed(1)} vs ${tag(actions[alt])} ${scores[alt].toFixed(1)} 差${gap.toFixed(1)}`
              + ` | 叶${same ? '相同' : '不同'}[${leafKey(leafE)}]`
              + (dPhi.length ? ` | ${dPhi.slice(0, 4).join(' ')}` : ''),
            );
          }
        }
      }
    }
    if (pos < 0 || !allActions) {
      const r = scoreCandidatesRollout(st, ruleset, mixOpts);
      allActions = r.actions;
      pos = argmaxIndex(r.scores);
    }
    const act = allActions[pos] ?? { type: 'END_TURN' };
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(act));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
}

const avg = T.gaps.length ? T.gaps.reduce((a, b) => a + b, 0) / T.gaps.length : 0;
console.log(`deck ${MAIN} vs deck ${OPP}  「END_TURN 胜出且有其他候选」的决策点 ${T.idle}`);
console.log(`  其中 rollout 后叶【相同】${T.same}（${((T.same / Math.max(1, T.idle)) * 100).toFixed(1)}%） 【不同】${T.diff}`);
console.log(`  平均分差 ${avg.toFixed(1)}（最小 ${Math.min(...T.gaps).toFixed(1)} 最大 ${Math.max(...T.gaps).toFixed(1)}）`);
console.log('');
console.log(T.examples.join('\n'));
