// 换牌诊断：同一 seed 下对比 keep=null 与 keep=m3 的实际起手手牌，
// 直接回答「换牌到底有没有生效、生效方向对不对」。
//
//   node tools/train/tmp_probe_mulligan.mjs --deck 130 --opp-deck 11 --games 400
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';

const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 400));
const BASE = Number(arg('seed', 20260301));
const MAXT = Number(arg('max-turns', 40));
const ANA = Number(arg('ana', 10714110));
const MCOST = Number(arg('mulligan-max-cost', 3));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const decks = lib.decks;
const deck = decks[MAIN];
const oppDeck = decks[OPP];
const BY_ID = new Map(cards.cards.map((c) => [String(c.id), c]));
const nameOf = (id) => BY_ID.get(String(id))?.name ?? String(id);

const heurDecide = (state, cands) =>
  cands && cands.length ? argmaxIndex(cands, scoreCandidates(cands, state, { keywordValue: KEYWORD_VALUE, positionValue })) : 0;

const costOf = (id) => Number(BY_ID.get(String(id))?.cost ?? -1);
// m3：必留安娜 + 费用 <= MCOST（现役测过的那个 —— keep 覆盖 31/40 张，只换重牌）
const keepM3 = (hc) => Number(hc?.cardId) === ANA || Number(hc?.cost ?? 99) <= MCOST;
// 按名字反查卡号（deck JSON 只存名字）
const findId = (...kws) => {
  for (const c of cards.cards) {
    const s = `${c.name ?? ''}|${c.nameJa ?? ''}`;
    if (kws.some((k) => s.includes(k))) return Number(c.id);
  }
  return -1;
};
const ID_SEDES = findId('赛德斯', 'セデス');
const ID_DEER = findId('鹿王');
const ID_ORANGE = findId('橙醉', '橙酔');
const ID_KEY = new Set([ANA, ID_SEDES, ID_DEER, ID_ORANGE].filter((x) => x > 0));
// C 只留安娜：起手无安娜 ⇒ 4 张全换（这才是「积极找安娜」的理论口径）
const keepAnaOnly = (hc) => Number(hc?.cardId) === ANA;
// D 留安娜 + 三张终结牌（赛德斯/鹿王/橙酔），其余全换
const keepAnaKey = (hc) => ID_KEY.has(Number(hc?.cardId));

const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const idsOf = (st) => handOf(st).map((c) => Number(c?.cardId ?? c?.id));

const runArm = async (label, keep) => {
  const rows = [];
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
      mulligan: keep ? { keep } : null,
    });
    await env.observe();
    const st = env.stateAt?.[0] ?? env.pendingState?.[0] ?? null;
    const ids = idsOf(st);
    // 换牌后的起手：若开了 keep 且引擎真的执行了 mulligan，这批 id 会与 keep=null 不同
    rows.push({
      seed, seat: st?.me?.seat ?? st?.seat?.me ?? '?',
      n: ids.length, ids,
      ana: ids.filter((x) => x === ANA).length,
      high: ids.filter((x) => costOf(x) >= 4 && x !== ANA).length,
    });
    await env.step([0]);
    if (rows.length >= GAMES) break;
  }
  const n = rows.length;
  const withAna = rows.filter((r) => r.ana > 0).length;
  const withHigh = rows.filter((r) => r.high > 0).length;
  const sizes = new Map();
  for (const r of rows) sizes.set(r.n, (sizes.get(r.n) ?? 0) + 1);
  console.log(`  ${label}`);
  console.log(`    样本 ${n}  起手含安娜 ${withAna} (${((withAna / n) * 100).toFixed(2)}%)  含 4費+非安娜 ${withHigh} (${((withHigh / n) * 100).toFixed(2)}%)`);
  console.log(`    起手张数分布 ${[...sizes.entries()].map(([k, v]) => `${k}张:${v}`).join('  ')}`);
  return rows;
};

console.log('');
console.log('════════════════════════════════════════════════════════════════');
console.log(`换牌诊断 · deck ${MAIN} vs ${OPP} · ${GAMES} 局 · 同 seed 配对`);
console.log('════════════════════════════════════════════════════════════════');
const A = await runArm('A 不换牌（keep=null，现役口径）', null);
const B = await runArm(`B m3（必留安娜 + cost<=${MCOST}）`, keepM3);
const Cc = await runArm('C 只留安娜（无安娜则 4 张全换 = 积极找安娜）', keepAnaOnly);
console.log(`  [D 用的关键卡号] 安娜=${ANA} 赛德斯=${ID_SEDES} 鹿王=${ID_DEER} 橙酔=${ID_ORANGE} ⇒ key 集合 ${[...ID_KEY].join(',')}`);
const Dd = await runArm('D 留安娜+赛德斯+鹿王+橙酔，其余全换', keepAnaKey);

let same = 0;
let diff = 0;
for (let i = 0; i < A.length && i < B.length; i += 1) {
  const a = [...A[i].ids].sort().join(',');
  const b = [...B[i].ids].sort().join(',');
  if (a === b) same += 1; else diff += 1;
}
console.log('');
console.log(`【关键判据】同 seed 下起手 4/5 张是否不同：不同 ${diff} 局 / 相同 ${same} 局`);
console.log(diff === 0
  ? '  ⇒ 换牌**没生效**（说明 mulligan 参数没被引擎执行）'
  : `  ⇒ 换牌**在生效**（${((diff / (diff + same)) * 100).toFixed(1)}% 的局被改动）`);

console.log('');
console.log('【前 6 局起手对比】（看被换掉的是什么牌）');
for (let i = 0; i < Math.min(6, A.length); i += 1) {
  const f = (r) => r.ids.map((x) => `${nameOf(x)}(${costOf(x)})`).join(' ');
  console.log(`  seed=${A[i].seed}`);
  console.log(`    A: ${f(A[i])}`);
  console.log(`    B: ${f(B[i])}`);
}
console.log('');
