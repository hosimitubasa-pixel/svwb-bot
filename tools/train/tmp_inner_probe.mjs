// 内层贪心探针：在 t5 打出安娜之后，逐步打印内层每个动作的 scoreAction 分解，
// 用来确认 (1) raw state 里 combo 计数到底在哪、(2) 连击兑现加分为什么没改变内层选择。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, comboCrossBias } from '../../src/decide/rollout.js';
import { applyActionLocally, enumerateActions } from '../../src/core/legality.js';
import { KEYWORD_VALUE, positionValue, scoreAction } from '../../src/decide/heuristic.js';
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
const MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });
const lvOf = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
const BASE_OPTS = {
  keywords: KEYWORD_VALUE, weights: W, steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  ...(KC_EV ? { keyCards: KC_EV } : {}), ...TUNE,
  valueFn: (st) => {
    const v = lvOf(st);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return pvOf(st) + LAM * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const NAMES = {
  10714110: '安娜', 10911110: '发芽', 10811130: '莫埃尔', 10513310: '优雅虫风花',
  10514120: '魅禄', 10714120: '鹿王', 10913310: '绯岸', 90011110: '妖精', 90011310: '奥秘',
};
const label = (x) => {
  if (x?.type === 'END_TURN') return '结束回合';
  const nm = NAMES[String(x?.cardId ?? '')] ?? (x?.type !== 'PLAY_CARD' ? x?.type : x?.cardId);
  const mi = x?.modeIndex != null ? `模式${Number(x.modeIndex) + 1}` : '';
  return `${nm}${mi}(手${x?.handIndex})`;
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
    console.log(`=== t5 raw state 的计数器结构 ===`);
    console.log(`st.me.counters = ${JSON.stringify(st.me.counters)}`);
    const ana = acts.find((a) => String(a?.cardId ?? '') === '10714110');
    const nx = applyActionLocally(st, ana, ruleset);
    console.log(`打安娜后 me.counters = ${JSON.stringify(nx.me.counters)}`);
    console.log(`打安娜后 顶层 keys = ${Object.keys(nx).join(',')}`);
    console.log(`打安娜后 PP=${nx.me.resource} 手${nx.me.hand.length}`);

    const inner = enumerateActions(nx, ruleset);
    console.log(`\n=== 内层 ${inner.length} 个动作的 scoreAction 分解（+ 连击兑现偏置 60）===`);
    const rows = [];
    for (const a of inner) {
      let nn;
      try { nn = applyActionLocally(nx, a, ruleset); } catch { continue; }
      const sc = scoreAction(nx, a, nn, BASE_OPTS);
      const bias = comboCrossBias(nx, a, 60);
      const mi = a.modeIndex != null ? ` 模式${Number(a.modeIndex) + 1}` : '';
      rows.push({ sc: sc + bias, raw: sc, bias, txt: `${label(a)}${mi}` });
    }
    rows.sort((x, y) => y.sc - x.sc);
    for (const r of rows) {
      console.log(`   合计 ${r.sc.toFixed(2).padStart(9)}   scoreAction ${r.raw.toFixed(2).padStart(7)}`
        + `  偏置 ${r.bias.toFixed(0).padStart(3)}  ${r.txt}`);
    }
    process.exit(0);
  }
  const want = mine
    ? scoreCandidatesRollout(st, ruleset, BASE_OPTS)
    : scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wa = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
  if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) break;
  await env.observe();
}
