// 叶值逐维归因：在指定回合的我方第一个决策点，把每个候选的 12 步 rollout 叶态
// 拆成「手写 pv + λ·学到的 V」，并把 V 的差额按 32 个 Φ 维逐项摊开。
//
// 目的：`--leaf-turn` 只能给 pv/lv 两个数，看不出 lv 差 12 分是哪个维度造成的。
// 这里给出 a_k·Δx_k 的排序，直接指到要动的那个系数。
//
// 口径：与 bench/tmp_loss_log 的 mix1 完全一致（applyActionLocally → rolloutTo →
// positionValue + λ·learnedPhiValue）。
import { writeFileSync } from 'node:fs';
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
import { phiVector, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 0));
const BASE = Number(arg('seed', 20307615));
const TURN = Number(arg('turn', 5));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', ''));
const PHI_MODEL_PATH = String(arg('phi-model', 'data/phi-learned-d130-pw.json'));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel(PHI_MODEL_PATH);
const LAM_DECK = Number(deck?.phiMixLambda ?? 1) || 1;
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;

const NAME_BY_ID = new Map();
for (const c of (cards.cards ?? [])) if (c?.id != null) NAME_BY_ID.set(String(c.id), c.name ?? String(c.id));
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);
const nm = (x) => {
  if (!x) return '?';
  if (x.type === 'END_TURN') return '结束回合';
  const label = x.name ?? (x.cardId != null ? cardName(x.cardId) : '');
  const tgt = x.targetUid != null ? `->u${x.targetUid}` : '';
  return `${x.type}${label ? `:${label}` : ''}${tgt}`;
};
const unitStr = (u) => `${u.name ?? u.cardId}(${u.atk ?? u.attack}/${u.hp ?? u.health})`;
const boardStr = (b) => (Array.isArray(b) && b.length ? b.map(unitStr).join(' ') : '-');
const handStr = (h) => (Array.isArray(h) && h.length ? h.map((c) => `${c.name ?? c.cardId}(${c.cost})`).join(' ') : '-');
const amStr = (a) => (Array.isArray(a) && a.length
  ? a.map((u) => `${u.name ?? u.cardId}${u.countdown != null ? `(吟${u.countdown})` : ''}`).join(' ') : '-');
const leafLine = (s) => `我HP${s.me.health} PP${s.me.resource}/${s.me.maxResource} 手${s.me.hand?.length ?? '?'}`
  + ` 场[${boardStr(s.me.board)}] 护[${amStr(s.me.amulets)}]`
  + ` | 敌HP${s.opponent.health} 场[${boardStr(s.opponent.board)}] 护[${amStr(s.opponent.amulets)}]`;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });
const lvOf = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
const mixOpts = (lam) => ({
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  ...(KC_EV ? { keyCards: KC_EV } : {}),
  ...TUNE,
  valueFn: (st) => {
    const v = lvOf(st);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return pvOf(st) + lam * v;
  },
});
// λ：默认用卡组自带的 phiMixLambda，可用 --lam 覆盖（对齐 tmp_loss_log 的 λ=1 回放）。
const LAM = Number(arg('lam', LAM_DECK)) || LAM_DECK;
const DEC_OPTS = mixOpts(LAM);
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const out = [];
const log = (s) => { out.push(s); };
log(`# 叶值逐维归因 deck=${MAIN} opp=${OPP} seed=${BASE} turn=${TURN} λ=${LAM_DECK} model=${PHI_MODEL_PATH}`);
log('# A_k = 模型系数（已折回原始尺度），Δx_k = 两叶态在该维之差，贡献 = λ·A_k·Δx_k');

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
    const leaves = [];
    for (const a of acts) {
      let nx = st;
      try { nx = applyActionLocally(st, a, ruleset); } catch { nx = st; }
      const rolled = rolloutTo(nx, ruleset, DEC_OPTS);
      const leaf = rolled.state;
      const pv = pvOf(leaf);
      const lv = lvOf(leaf);
      const dec = Math.abs(lv) >= PHI_LEARNED_TERMINAL ? lv : pv + LAM * lv;
      leaves.push({ action: a, leaf, pv, lv, dec, steps: rolled.steps });
    }
    const order = [...leaves].sort((x, y) => y.dec - x.dec);
    log('');
    log(`## t${st.turn} 决策点 候选${acts.length}`);
    log(`## 决策时局面 ${leafLine(st)}`);
    log(`## 决策时手牌 [${handStr(st.me.hand)}]`);
    for (const L of order) {
      log(`  ${nm(L.action).padEnd(30)} sc=${L.dec.toFixed(1)} pv=${L.pv.toFixed(1)} lv=${L.lv.toFixed(1)} steps=${L.steps}`);
      log(`      叶 ${leafLine(L.leaf)}`);
    }
    const base = order[0];
    const bv = phiVector(base.leaf, { weights: W, keyCards: KC });
    log('');
    log(`## 逐维差（相对基准 = ${nm(base.action)}），按 |贡献| 降序取前 10`);
    for (const L of order.slice(1)) {
      const v = phiVector(L.leaf, { weights: W, keyCards: KC });
      const diffs = [];
      for (let k = 0; k < v.length; k += 1) {
        const dx = v[k] - bv[k];
        if (dx === 0) continue;
        const a = PHI_MODEL.a[k];
        diffs.push({ k, dx, a, contrib: LAM * a * dx });
      }
      diffs.sort((x, y) => Math.abs(y.contrib) - Math.abs(x.contrib));
      log(`  ▸ ${nm(L.action)}  Δsc=${(L.dec - base.dec).toFixed(2)}`
        + ` (Δpv=${(L.pv - base.pv).toFixed(2)} + λ·Δlv=${(LAM * (L.lv - base.lv)).toFixed(2)})`);
      for (const d of diffs.slice(0, 10)) {
        log(`      ${PHI_VECTOR_NAMES[d.k].padEnd(18)} Δx=${d.dx.toFixed(3).padStart(8)}`
          + ` A=${d.a.toFixed(3).padStart(9)} 贡献=${d.contrib.toFixed(2).padStart(8)}`);
      }
      log(`      Σ 维度贡献=${diffs.reduce((s, d) => s + d.contrib, 0).toFixed(2)}`
        + ` (λ·Δlv=${(LAM * (L.lv - base.lv)).toFixed(2)})`);
    }
    const text = out.join('\n');
    if (OUT) { writeFileSync(OUT, `${text}\n`, 'utf8'); console.log(`[写完] ${OUT} 共 ${out.length} 行`); }
    else console.log(text);
    process.exit(0);
  }

  // env.step 收的是**下标**（步对象会直接 invalid_action_index）。
  const want = mine
    ? scoreCandidatesRollout(st, ruleset, DEC_OPTS)
    : scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  const wantAction = want.actions[argmaxIndex(want.scores)];
  let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wantAction));
  if (a < 0) {
    const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
    a = endIdx >= 0 ? endIdx : acts.length - 1;
  }
  const res = await env.step([a]);
  if (res?.termReason?.[0] != null) { console.log(`终局于 t${st.turn} reason=${res.termReason[0]}`); break; }
  await env.observe();
}
console.log('未到达目标回合');
