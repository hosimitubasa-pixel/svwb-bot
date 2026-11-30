// 机制诊断（shaping-11b）：跨回合 rollout 崩塌 −44pp，到底是哪一环。
//
// 已排除的假设：跨回合把 PP 重置成满值 ⇒ Φ 的资源效率信号被抹平。
// 部署表实测权重否掉了它 —— `x.myResource` 只有 0.326，`x.turn` / `x.maxResource`
// / `x.myDeckCount` 全是 **0**，跨回合改这些维合计不到 2 分，而 Φ 典型候选差分是
// 数十~数百。
//
// 剩下的假设是「内层贪心把候选间的差异吃掉」：rolloutTo 的内层是**单步贪心**，
// 它会一直把牌打到打不动为止；跨回合后每个候选又被允许再打一整回合，于是
// 「本回合怎么收手」的差异被第二回合的补齐抹平 ⇒ 候选间分数趋同 ⇒ decider
// 近似随机。若成立，cross=1 的「同决策点内分数极差」应显著小于 cross=0。
//
// 用 `scoreCandidatesRollout` 的真实分数（含 Φ/V），不是代理量。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions } from '../../src/core/legality.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { loadPhiModel } from '../../src/decide/phi-learned.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}
const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 3));
const MAX_TURNS = 40;
const MAX_STEPS = 400;
const STEPS = Number(arg('--steps', 12));
const PHI = arg('--phi-model', 'data/phi-learned-d11-blend-pw.json');

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];
const phi = loadPhiModel(PHI);

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// 与 bench 的 r12mix1 同结构：λ=1 的 V + 12 步 rollout。
function optsFor(cross) {
  const o = { steps: STEPS, mixLambda: 1, phiModel: phi };
  if (cross > 0) o.crossTurns = cross;
  return o;
}

const q = (arr, p) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)))];
};
const mean = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);
const sd = (arr) => {
  if (arr.length < 2) return 0;
  const m = mean(arr);
  return Math.sqrt(arr.reduce((s, v) => s + (v - m) ** 2, 0) / (arr.length - 1));
};

const S = { games: 0, decisions: 0, pts: 0, spread0: [], spread1: [], range0: [], range1: [], agree: 0, pickEnd0: 0, pickEnd1: 0 };

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260109 + gid * 7919,
    gameId: `probe-s6d-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const chosen = heuristicDecider(st, ruleset);
    S.decisions += 1;

    let r0 = null;
    let r1 = null;
    try { r0 = scoreCandidatesRollout(st, ruleset, optsFor(0)); } catch { r0 = null; }
    try { r1 = scoreCandidatesRollout(st, ruleset, optsFor(1)); } catch { r1 = null; }
    if (r0 && r1 && r0.scores.length >= 2 && r1.scores.length === r0.scores.length) {
      S.pts += 1;
      const a0 = Array.from(r0.scores);
      const a1 = Array.from(r1.scores);
      S.spread0.push(sd(a0));
      S.spread1.push(sd(a1));
      S.range0.push(Math.max(...a0) - Math.min(...a0));
      S.range1.push(Math.max(...a1) - Math.min(...a1));
      const i0 = argmaxIndex(a0);
      const i1 = argmaxIndex(a1);
      if (i0 === i1) S.agree += 1;
      const isEnd = (i) => String(r0.actions[i]?.type ?? '').includes('END');
      if (isEnd(i0)) S.pickEnd0 += 1;
      if (isEnd(i1)) S.pickEnd1 += 1;
    }

    const r = await ad.doAction(chosen);
    if (!r.ok) break;
  }
  S.games += 1;
}

console.log(`\n=== 局数 ${S.games} / 决策点 ${S.decisions} / 可比决策点 ${S.pts} ===`);
console.log(`\n[1] 候选分数标准差（同决策点内）：`);
console.log(`    cross=0  mean ${mean(S.spread0).toFixed(2)}  p50 ${q(S.spread0, 0.5).toFixed(2)}  p90 ${q(S.spread0, 0.9).toFixed(2)}`);
console.log(`    cross=1  mean ${mean(S.spread1).toFixed(2)}  p50 ${q(S.spread1, 0.5).toFixed(2)}  p90 ${q(S.spread1, 0.9).toFixed(2)}`);
console.log(`\n[2] 候选分数极差（max-min）：`);
console.log(`    cross=0  mean ${mean(S.range0).toFixed(2)}  p50 ${q(S.range0, 0.5).toFixed(2)}`);
console.log(`    cross=1  mean ${mean(S.range1).toFixed(2)}  p50 ${q(S.range1, 0.5).toFixed(2)}`);
console.log(`\n[3] argmax 一致率：${(100 * S.agree / Math.max(1, S.pts)).toFixed(1)}%  (n=${S.pts})`);
console.log(`[4] argmax 落在 END_TURN：cross=0 ${(100 * S.pickEnd0 / Math.max(1, S.pts)).toFixed(1)}%   cross=1 ${(100 * S.pickEnd1 / Math.max(1, S.pts)).toFixed(1)}%`);
