// V 系数单点扫描：在固定决策点上重复评分，看哪个系数决定了排序。
// 只改 model.a 的两个维度：[9]=x.myBoardAtk、[15]=x.myHandCount。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 0));
const BASE = Number(arg('seed', 20307615));
const TURN = Number(arg('turn', 5));
const LAM = Number(arg('lam', 1)) || 1;
const MAXT = Number(arg('max-turns', 40));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const BASE_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });

function buildOpts(model) {
  const lv = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, model);
  return {
    keywords: KEYWORD_VALUE,
    weights: W,
    steps: 12,
    ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
    ...(KC_EV ? { keyCards: KC_EV } : {}),
    ...TUNE,
    valueFn: (st) => {
      const v = lv(st);
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return pvOf(st) + LAM * v;
    },
  };
}
const withW = (w9, w15) => {
  const m = { ...BASE_MODEL, a: [...BASE_MODEL.a] };
  if (w9 != null) m.a[9] = w9;
  if (w15 != null) m.a[15] = w15;
  return m;
};
const withDims = (pairs) => {
  const m = { ...BASE_MODEL, a: [...BASE_MODEL.a] };
  for (const [i, v] of pairs) m.a[i] = v;
  return m;
};

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const label = (x) => {
  if (x?.type === 'END_TURN') return '结束回合';
  const c = x?.cardId ?? '';
  const nm = { 10714110: '安娜', 10911110: '发芽', 10811130: '莫埃尔', 10513310: '优雅虫风花', 10514120: '魅禄' }[c] ?? c;
  const mi = x?.modeIndex != null ? `模式${Number(x.modeIndex) + 1}` : '';
  return `${nm}${mi}`;
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed: BASE >>> 0, maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
});
await env.observe();

for (let guard = 0; guard < 6000; guard += 1) {
  const st = env.stateAt[0];
  const acts = env.actions[0] ?? [];
  if (!st || !acts.length) break;
  const mine = st.activePlayer === 'me';
  if (mine && st.turn === TURN) {
    console.log(`=== t${TURN} seed=${BASE} λ=${LAM} ===`);
    const variants = [
      { tag: '基线(现行)', m: BASE_MODEL },
      { tag: 'w15(x.myHandCount)=0', m: withW(null, 0) },
      { tag: 'w9(x.myBoardAtk)=2', m: withW(2, null) },
      { tag: 'w9=2 且 w15=0', m: withW(2, 0) },
      { tag: 'w15=+1.9(反号)', m: withW(null, 1.917) },
      { tag: 'w11(敌场攻)=0', m: withDims([[11, 0]]) },
      { tag: 'w11=-3.1(反号)', m: withDims([[11, -3.102]]) },
      { tag: 'w11=0 w12=0', m: withDims([[11, 0], [12, 0]]) },
      { tag: 'w11=-3 w12=-2', m: withDims([[11, -3.102], [12, -1.961]]) },
      { tag: 'w14(敌单位数)=0', m: withDims([[14, 0]]) },
    ];
    for (const v of variants) {
      const opts = buildOpts(v.m);
      const r = scoreCandidatesRollout(st, ruleset, opts);
      const best = argmaxIndex(r.scores);
      const top = [...r.scores.keys()]
        .map((i) => ({ i, s: r.scores[i] }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 3)
        .map((o) => `${label(r.actions[o.i])}=${o.s.toFixed(1)}`)
        .join('  ');
      console.log(`  ${v.tag.padEnd(22)} 选中 ${label(r.actions[best]).padEnd(10)} | 前三 ${top}`);
    }
    process.exit(0);
  }
  const want = mine
    ? scoreCandidatesRollout(st, ruleset, buildOpts(BASE_MODEL))
    : scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wa = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
  if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) break;
  await env.observe();
}
