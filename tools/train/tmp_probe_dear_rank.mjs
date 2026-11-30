// 冰界鹿王决策探针：回答「鹿王候选到底差多少分」。
//
// 背景：deck 130 里鹿王 32 局进手 21 次、只打出 5 次、被进化 0 次。
// 燃料权重 2->4 实测 +0.06pp（等于零），无纹章加权开关也无效。
// 所以必须先量出「打鹿王」这个候选与当场最优候选的分差，
// 才能判断是罚分太小（加权重有用）、还是 V(s') 结构上就看不见它的价值（加权重永远没用）。
//
// 输出：鹿王可打（在手且 PP 够）的决策点里
//   · 被选中次数
//   · 与 top1 的平均/中位分差
//   · 按「纹章是否已在场」「combo 是否已达标」分组
//
//   node tools/train/tmp_probe_dear_rank.mjs --deck 130 --games 32
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 130));
const GAMES = Number(arg('games', 32));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const FUEL = Number(arg('fuel', 15)) || 0;
const FUEL_STRICT = Number(arg('fuel-mode-strict', 0)) === 1 ? 1 : 0;
const FUEL_NO_EMB = Number(arg('fuel-no-emb', 0)) === 1 ? 1 : 0;
const DEAR_PLAY = Number(arg('dear-play', 0)) || 0;
const DEAR_SEP = Number(arg('dear-super-evo', 0)) || 0;
const SHOW = Number(arg('show', 6));

const ANA = 10714110;
const DEAR = 10714120;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const NAMEOF = new Map();
for (const c of cards.cards) NAMEOF.set(Number(c.cardId ?? c.id), { name: c.nameChs || c.name || String(c.cardId), cost: Number(c.cost ?? 99) });
const nameOf = (c) => NAMEOF.get(Number(c?.cardId ?? c?.id))?.name ?? `#${c?.cardId ?? c?.id}`;

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: PLAY_ANA,
  anathemaEvoMissingBias: EVO_MISS,
  anathemaFuelBias: FUEL,
  anathemaFuelCards: '10514120:2,10714120:2,10503210:2,10913310:1,10911110:1,10511310:2,10513310:1',
  anathemaFuelModeStrict: FUEL_STRICT,
  anathemaFuelNoEmb: FUEL_NO_EMB,
  anathemaDearPlayBias: DEAR_PLAY,
  anathemaDearSuperEvoBias: DEAR_SEP,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const isEnd = (a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT';

// 统计桶
const rows = [];
for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const myTurn = st.activePlayer === 'me';
    // 只在决策发生时打分（我方可动）
    let picked = null;
    let chosenIdx = -1;
    if (myTurn) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      chosenIdx = argmaxIndex(scores);
      picked = actions[chosenIdx];
      const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
      const pp = Number(st.me.resource ?? 0) || 0;
      const combo = Number(st.me.counters?.combo ?? 0) || 0;
      const emb = (st.me.emblems ?? []).some((e) => e && Number(e.grantCardId) === ANA);
      // 找所有「打鹿王」的候选
      const dearIdx = [];
      for (let i = 0; i < actions.length; i += 1) {
        const a = actions[i];
        if (a?.type !== 'PLAY_CARD') continue;
        const c = hand[Number(a.handIndex)];
        if (Number(c?.cardId ?? c?.id) === DEAR) dearIdx.push(i);
      }
      if (dearIdx.length && pp >= 6) {
        const best = scores[chosenIdx];
        const dearBest = dearIdx.reduce((mx, i) => Math.max(mx, scores[i]), -Infinity);
        const gap = best - dearBest;
        rows.push({
          game: g, turn: Number(st.turn) || 0, pp, combo, emb,
          chosen: picked?.type === 'PLAY_CARD' ? nameOf(hand[Number(picked.handIndex)]) : picked?.type,
          gap, picked: dearIdx.includes(chosenIdx),
        });
      }
    }
    // 执行（沿用探针的取动作方式时不需要，直接用 rollout 结果）
    const stepIdx = myTurn && chosenIdx >= 0 ? chosenIdx
      : (normIdx(acts, myTurn) ?? 0);
    const res = await env.step([stepIdx]);
    await env.observe();
    if (res.termReason?.[0] != null) break;
  }
}

function normIdx(acts, myTurn) {
  if (!myTurn) return 0;
  const e = acts.findIndex(isEnd);
  return e >= 0 ? e : 0;
}

// 汇总
const byGroup = (f) => rows.filter(f);
const stat = (arr) => {
  if (!arr.length) return null;
  const g = arr.map((r) => r.gap).sort((a, b) => a - b);
  const mean = g.reduce((s, v) => s + v, 0) / g.length;
  return { n: g.length, mean, med: g[Math.floor(g.length / 2)], min: g[0], max: g[g.length - 1] };
};
const show = (label, arr) => {
  const s = stat(arr);
  const pk = arr.filter((r) => r.picked).length;
  if (!s) { console.log(`${label}: n=0`); return; }
  console.log(`${label}: n=${s.n} 选中=${pk} (${(100 * pk / s.n).toFixed(1)}%) 分差 mean=${s.mean.toFixed(1)} med=${s.med.toFixed(1)} [${s.min.toFixed(1)}, ${s.max.toFixed(1)}]`);
};

console.log(`\n配置：deck=${MAIN} games=${GAMES} fuel=${FUEL} fuelNoEmb=${FUEL_NO_EMB} playAna=${PLAY_ANA} evoMiss=${EVO_MISS}`);
console.log(`「鹿王在手且 PP>=6」的决策点总数：${rows.length}\n`);
show('全部              ', rows);
show('纹章未在场        ', byGroup((r) => !r.emb));
show('纹章已在场        ', byGroup((r) => r.emb));
show('combo<3           ', byGroup((r) => r.combo < 3));
show('combo>=3          ', byGroup((r) => r.combo >= 3));
show('纹章未在场&combo<3', byGroup((r) => !r.emb && r.combo < 3));

if (SHOW > 0) {
  console.log(`\n最大的 ${SHOW} 个分差（最该打却没打）：`);
  const top = rows.slice().sort((a, b) => b.gap - a.gap).slice(0, SHOW);
  for (const r of top) {
    console.log(`  g${r.game} T${r.turn} PP=${r.pp} combo=${r.combo} 纹章=${r.emb ? '有' : '无'} 实际选=${r.chosen} 鹿王差 ${r.gap.toFixed(1)} 分`);
  }
  console.log(`\n最小的 ${SHOW} 个分差（几乎打平）：`);
  const bot = rows.slice().sort((a, b) => a.gap - b.gap).slice(0, SHOW);
  for (const r of bot) {
    console.log(`  g${r.game} T${r.turn} PP=${r.pp} combo=${r.combo} 纹章=${r.emb ? '有' : '无'} 实际选=${r.chosen} 鹿王差 ${r.gap.toFixed(1)} 分`);
  }
}
