// rollout 轨迹追踪：从 t5 决策点出发，手动把「打魅禄」这一支的 12 步贪心展开
// 逐步打印，检查叶面是否自洽（PP 是否被扣成负数、手牌是否凭空回填）。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { enumerateActions } from '../../src/core/legality.js';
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
const MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });
const lvOf = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
const OPTS = {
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
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const nm = (x) => (x?.type === 'END_TURN' ? '结束回合' : `${x?.type}:${x?.cardId ?? x?.name ?? ''}${x?.targetUid != null ? `->u${x.targetUid}` : ''}`);
const uS = (u) => `${u.name ?? u.cardId}(${u.atk ?? u.attack}/${u.hp ?? u.health})`;
const bS = (b) => (Array.isArray(b) && b.length ? b.map(uS).join(' ') : '-');
const hS = (h) => (Array.isArray(h) && h.length ? h.map((c) => `${c.name ?? c.cardId}(${c.cost})`).join(' ') : '-');
const dump = (tag, s) => {
  console.log(`${tag} 手${s.me.hand?.length} [${hS(s.me.hand)}] PP${s.me.resource}/${s.me.maxResource}`
    + ` 场[${bS(s.me.board)}] | 敌HP${s.opponent.health} 场[${bS(s.opponent.board)}]`
    + ` | pv=${pvOf(s).toFixed(1)} lv=${lvOf(s).toFixed(1)}`);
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
    console.log('=== 决策点 ===');
    dump('起', st);
    const raw = env.stateAt[0];
    // ── A. 内层枚举是否校验 PP ──
    const a8 = acts[8];
    const nx8 = applyActionLocally(raw, a8, ruleset);
    console.log(`\n-- A. 打魅禄之后：PP=${nx8.me.resource}/${nx8.me.maxResource} 手${nx8.me.hand.length} 场[${bS(nx8.me.board)}]`);
    let inner = [];
    try { inner = enumerateActions(nx8, ruleset); } catch (e) { console.log(`  enumerate 抛错 ${e.message}`); }
    console.log(`  内层可枚举 ${inner.length} 个动作：`);
    for (const x of inner) {
      if (x.type !== 'PLAY_CARD') { console.log(`    ${nm(x)}`); continue; }
      const c = nx8.me.hand[x.handIndex];
      console.log(`    ${nm(x)} hi=${x.handIndex} mode=${x.playMode ?? 'normal'}`
        + ` 卡费=${c?.cost} 当前PP=${nx8.me.resource}`);
    }
    // ── B. 同一动作重复 rollout：是否非确定 ──
    console.log('\n-- B. 同一候选 rollout 5 次（检查非确定性）');
    for (let k = 0; k < 5; k += 1) {
      const r = rolloutTo(nx8, ruleset, OPTS);
      const s = r.state;
      console.log(`   第${k + 1}次 steps=${r.steps} 原始PP=${s.me.resource} 手${s.me.hand?.length}`
        + ` 场[${bS(s.me.board)}] pv=${pvOf(s).toFixed(1)} lv=${lvOf(s).toFixed(1)}`);
    }
    process.exit(0);
  }
  const want = mine
    ? scoreCandidatesRollout(st, ruleset, OPTS)
    : scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wa = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
  if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) { console.log(`终局 t${st.turn} ${res.termReason[0]}`); break; }
  await env.observe();
}
