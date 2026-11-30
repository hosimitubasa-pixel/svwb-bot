// 只读探针：END_TURN 候选的 12 步 rollout 到底模拟了什么？
// 疑点：rollout 内层贪心用**我方权重表**替对手选动作；若因此对手在模拟里从不打脸，
// END_TURN（唯一会走进对手回合的候选）就会被系统性高估。
//   node tools/train/tmp_endturn_probe.mjs --opp-deck 0 --games 1 --seed 20260101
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
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 1));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const SAMPLES = Number(arg('samples', 4));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);

const heurOpts = { keywords: KEYWORD_VALUE };
const MIX_LAMBDA = 1;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, null);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const line = (s, st) => `${s} activePlayer=${st.activePlayer} me.HP=${st.me?.health} opp.HP=${st.opponent?.health}`
  + ` me.board=${(st.me?.board ?? []).map((u) => `${u.attack}/${u.health}`).join(',') || '-'}`
  + ` opp.board=${(st.opponent?.board ?? []).map((u) => `${u.attack}/${u.health}`).join(',') || '-'}`
  + ` me.pp=${st.me?.resource}`;

const out = [];
out.push(`[END_TURN rollout 探针] deck${MAIN} vs deck${OPP}（对手=heur），seed ${BASE}`);
let taken = 0;

for (let g = 0; g < GAMES && taken < SAMPLES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
    // 取样条件：我方回合、血量落后、且我方空场（= 正在被对面打脸的时刻）
    if (taken < SAMPLES && st.activePlayer === 'me' && endIdx >= 0
        && (st.me.resource ?? 0) >= 3 && (st.me.board ?? []).length === 0
        && (st.me.health ?? 0) < (st.opponent.health ?? 0)
        && (st.opponent.board ?? []).length > 0) {
      const endAct = acts[endIdx];
      const afterEnd = applyActionLocally(st, endAct, ruleset);
      const rolled = rolloutTo(afterEnd, ruleset, mixOpts);
      const rolledAdv = rolloutTo(afterEnd, ruleset, { ...mixOpts, stopAtFoeTurn: 1 });
      out.push('');
      out.push(`=== 取样 ${taken + 1}（局 ${g + 1} 第 ${steps + 1} 步）`);
      out.push(`  决策前         : ${line('', st)}`);
      out.push(`  END应用后      : ${line('', afterEnd)}`);
      out.push(`  rollout(现状)  : ${line('', rolled.state)}  steps=${rolled.steps}`);
      out.push(`  rollout(对手会打): ${line('', rolledAdv.state)}  steps=${rolledAdv.steps}`);
      out.push(`  → 模拟里我方掉血：现状 ${(st.me.health ?? 0) - (rolled.state.me?.health ?? 0)} 点`
        + ` / 对抗 ${(st.me.health ?? 0) - (rolledAdv.state.me?.health ?? 0)} 点`);
      out.push(`  叶值 positionValue：现状 ${positionValue(rolled.state, { weights: W, keywords: KEYWORD_VALUE }).toFixed(2)}`
        + ` / 对抗 ${positionValue(rolledAdv.state, { weights: W, keywords: KEYWORD_VALUE }).toFixed(2)}`);
      out.push(`  V：现状 ${learnedPhiValue(rolled.state, { weights: W, keyCards: KC }, null).toFixed(2)}`
        + ` / 对抗 ${learnedPhiValue(rolledAdv.state, { weights: W, keyCards: KC }, null).toFixed(2)}`);
      taken += 1;
    }
    const picked = myDecide(st);
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  out.push('');
  out.push(`局 ${g + 1}: winner=${String(over)}`);
}

console.log(out.join('\n'));
