// 连击兑现旋钮单点扫描：在固定决策点上扫 (内层 innerComboBias, 外层 comboPayoffBias)。
//
// 想回答的问题只有一个：t5 这个决策点，把「打出这一步能不能跨过 combo 3」计入评分后，
// 排序会不会从「魅禄模式2(=回2费) → 安娜」翻到「安娜 → 发芽」。
//
// 两个剂量分开扫，因为两者失效方式不同：
//   · 只给内层 ⇒ rollout 会打出 combo 兑现路线（叶面变），但最初那一步仍由 V 挑；
//   · 只给外层 ⇒ 最初那一步被加分，但 rollout 叶面照旧（可能名不副实）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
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
const MODEL_PATH = arg('phi-model', 'data/phi-learned-d130-pw.json');

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const MODEL = loadPhiModel(MODEL_PATH);
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });
const lvOf = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;

const BASE_OPTS = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  ...(KC_EV ? { keyCards: KC_EV } : {}),
  ...TUNE,
  valueFn: (st) => {
    const v = lvOf(st);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return pvOf(st) + LAM * v;
  },
};
const optsWith = (inner, outer, fired = 0) => (
  { ...BASE_OPTS, innerComboBias: inner, comboPayoffBias: outer, comboFiredBias: fired }
);

const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const NAMES = {
  10714110: '安娜', 10911110: '发芽', 10811130: '莫埃尔', 10513310: '优雅虫风花',
  10514120: '魅禄', 10714120: '鹿王', 10913310: '绯岸', 90011110: '妖精', 90011310: '奥秘',
  10913110: '枝叶', 10712110: '枝叶',
};
const label = (x) => {
  if (x?.type === 'END_TURN') return '结束回合';
  const c = String(x?.cardId ?? '');
  const nm = NAMES[c] ?? (x?.type !== 'PLAY_CARD' ? x?.type : c);
  const mi = x?.modeIndex != null ? `模式${Number(x.modeIndex) + 1}` : '';
  const hi = x?.handIndex != null ? `(手${x.handIndex})` : '';
  return `${nm}${mi}${hi}`;
};
const uS = (u) => `${NAMES[String(u.cardId ?? '')] ?? u.name ?? u.cardId}(${u.atk ?? u.attack}/${u.hp ?? u.health})`;
const bS = (b) => (Array.isArray(b) && b.length ? b.map(uS).join(' ') : '-');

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
    console.log(`=== t${TURN} seed=${BASE} 对手=deck${OPP} λ=${LAM} 模型=${MODEL_PATH.split('/').pop()} ===`);
    console.log(`起点 combo=${comboOf(st)} PP=${st.me.resource}/${st.me.maxResource}`
      + ` 手${st.me.hand.length} 场[${bS(st.me.board)}] | 敌HP${st.opponent.health} 场[${bS(st.opponent.board)}]`);

    // ── 叶面明细：同一批候选在「无偏置 / 强内层偏置」下各滚出什么 ──
    for (const dose of [0, 60]) {
      const opts = optsWith(dose, 0);
      console.log(`\n-- 内层偏置 ${dose} 时各候选的 rollout 叶面 --`);
      for (const a of acts) {
        let next;
        try { next = applyActionLocally(st, a, ruleset); } catch { next = st; }
        const r = rolloutTo(next, ruleset, opts);
        const leaf = r.state;
        console.log(`   ${label(a).padEnd(18)} steps=${String(r.steps).padStart(2)}`
          + ` 叶combo=${comboOf(leaf)} 手${leaf.me.hand?.length} 场[${bS(leaf.me.board)}]`
          + ` pv=${pvOf(leaf).toFixed(1)} lv=${lvOf(leaf).toFixed(1)}`);
      }
    }

    // ── 排序扫描 ──
    console.log('\n-- 排序扫描（内层, 外层, 叶面兑现）--');
    const variants = [
      [0, 0, 0], [60, 0, 0],
      [0, 0, 3], [0, 0, 5], [0, 0, 8], [0, 0, 12],
      [60, 0, 3], [60, 0, 5], [60, 0, 8], [60, 0, 12],
      [60, 20, 8], [60, 60, 8],
    ];
    for (const [inner, outer, fired] of variants) {
      const r = scoreCandidatesRollout(st, ruleset, optsWith(inner, outer, fired));
      const best = argmaxIndex(r.scores);
      const top = [...r.scores.keys()]
        .map((i) => ({ i, s: r.scores[i] }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 3)
        .map((o) => `${label(r.actions[o.i])}=${o.s.toFixed(1)}`)
        .join('  ');
      console.log(`  内${String(inner).padStart(3)} 外${String(outer).padStart(3)} 叶${String(fired).padStart(3)}`
        + ` 选中 ${label(r.actions[best]).padEnd(18)} | 前三 ${top}`);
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
