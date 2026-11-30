// 探针：记录引擎每次「选了自己的哪张手牌塞回牌组」，用来核对 `moelReturnPreferBias` 的实际效果。
//
// 用法：
//   node tools/train/tmp_probe_moel.mjs --deck 130 --opp-deck 11 --seeds 20260101,20260102 --max-turns 40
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

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const SEEDS = String(arg('seeds', ''))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
const MIX_LAMBDA = Number(arg('mix-lambda', 3));

const mixOpts = {
  keywords: KEYWORD_VALUE, weights: W, steps: 12, ...TUNE, keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const KW = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.cardId ?? c?.id ?? '');
  if (id) KW.set(id, [].concat(c?.keywords ?? []).map((k) => String(k)));
}
const PREFER = new Set(['疾驰', '虹吸']);
// 与 deck 130 的实际配置对齐：什么才算「塞对了」。
const FORCE_SEQ = [
  ...(TUNE.moelReturnForceUnbuffedCards ?? []).map((id) => ({ id: String(id), un: true })),
  ...(TUNE.moelReturnForceCards ?? []).map((id) => ({ id: String(id), un: false })),
];
const FORCE_MAX = Number(TUNE.moelReturnForceMaxTurn) || 0;
const TIER_CARDS = (TUNE.moelReturnTierCards ?? []).map(String);

const isBuffed = (c) => {
  const oc = Number(c?.originalCost);
  return Number.isFinite(oc) && Number(c?.cost) < oc;
};
// 当前手牌在无条件层窗口下**必须**塞的那张（没 buff 的セタス > 虫风花），没有则 null。
function mustForceId(hand, turn) {
  if (!(FORCE_MAX > 0 && turn < FORCE_MAX)) return null;
  for (const e of FORCE_SEQ) {
    const c = hand.find((x) => String(x?.cardId ?? '') === e.id && (!e.un || !isBuffed(x)));
    if (c) return e.id;
  }
  return null;
}

function tierOf(card) {
  const cid = String(card?.cardId ?? '');
  const idx = TIER_CARDS.indexOf(cid);
  if (idx >= 0) return 1 + (TIER_CARDS.length - idx);
  const kws = [].concat(card?.keywords ?? []).map(String);
  if (kws.some((k) => PREFER.has(k))) return 1;
  return 0;
}

const stat = { casts: 0, hit: 0, miss: 0, rows: [] };

async function runOne(SEED) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
  });
  await env.observe();
  let over = null;
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;

    let ai = -1;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const picked = actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      if (picked?.type === 'PLAY_CARD' && Number.isInteger(picked.targetHandIndex)) {
        const hand = st.me.hand ?? [];
        const tgt = hand[picked.targetHandIndex];
        const src = hand[picked.handIndex];
        const kws = KW.get(String(tgt?.cardId ?? '')) ?? [];
        // 无条件层窗口内必塞的那张若在手 ⇒ 必须塞它；否则塞到 tierCards / 未减费疾驰・虹吸算对。
        const must = mustForceId(hand, st.turn);
        const isHit = must !== null ? String(tgt?.cardId ?? '') === must : tierOf(tgt) >= 1;
        stat.casts += 1;
        if (isHit) stat.hit += 1; else stat.miss += 1;
        stat.rows.push(
          `seed ${SEED} T${st.turn} 打出 ${src?.name ?? '?'} → 塞回 ${tgt?.name ?? '?'}`
          + ` [${kws.join('/') || '-'}] ${isHit ? 'HIT' : 'MISS'}`
          + `   手: ${hand.map((c) => c.name).join(',')}`,
        );
      }
      ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
    } else {
      ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(heurPick(st)));
      if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
      if (ai < 0) ai = acts.length - 1;
    }
    const r = await env.step([ai]);
    over = r?.termReason?.[0] ?? null;
    if (over) break;
    await env.observe();
  }
  return over;
}

for (const s of SEEDS) await runOne(s);

for (const r of stat.rows) console.log(r);
console.log(`\n合计 塞手牌 ${stat.casts} 次：命中疾驰/虹吸 ${stat.hit}，未命中 ${stat.miss}`);
