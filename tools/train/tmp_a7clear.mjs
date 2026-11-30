// A7「能不能解场」的验收尺子：不跑胜率，只看回合末敌场残留。
//
// 用户口径（逐字）：「不能单看胜率，设置几个场面，手上伤害够，看能否解场」
//                  「胜率先不考虑，能解场后，再判断什么情况下解，解多少。」
// 所以本脚本对 `logs/scenes_all_vs39.json` 里每一个真实决策局面各跑一次「整回合」，
// 比较不同 A7 叶值口径下的**终局敌场**，输出：
//   · 解净率（终局账面敌场攻 = 0）
//   · 威胁单位漏解率（起点有威胁度 ≥ 门槛的随从，终局还剩几个）
//   · 平均账面残留场攻
// 每个口径都是「同一个枚举器 enumerateTurnEnds + 不同 leafFn」⇒ 差异只来自叶值，不来自搜索。
import { readFileSync } from 'node:fs';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { decideRollout } from '../../src/decide/rollout.js';
import { resolvePhi, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { buildTeLeaf, boardThreat, THREAT_DEFAULTS } from '../../src/decide/te-leaf.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const numArg = (n, d) => {
  const v = Number(arg(n, 'NaN'));
  return Number.isFinite(v) && v >= 0 ? v : d;
};

const FILE = String(arg('file', 'logs/scenes_all_vs39.json'));
const LIMIT = Number(arg('limit', 200));
const MIN_PP = Number(arg('min-pp', 0));
const NODE_CAP = Number(arg('node-cap', 3000));
const DECK_FILE = String(arg('deck-file', 'data/decks/svwb-龟-连击妖-10.json'));
const VERBOSE = Number(arg('verbose', 0)) !== 0;
// 与 bench 同名的威胁度旋钮（默认取自 te-leaf 的 THREAT_DEFAULTS）。
const THREAT_CFG = {
  minThreat: numArg('min-threat', THREAT_DEFAULTS.minThreat),
  persistMul: numArg('persist-mul', THREAT_DEFAULTS.persistMul),
  attackMul: numArg('attack-mul', THREAT_DEFAULTS.attackMul),
  lastWordsMul: numArg('lastwords-mul', THREAT_DEFAULTS.lastWordsMul),
  superMul: numArg('super-mul', THREAT_DEFAULTS.superMul),
  immuneMul: numArg('immune-mul', THREAT_DEFAULTS.immuneMul),
  scaryMul: numArg('scary-mul', THREAT_DEFAULTS.scaryMul),
  trashMul: numArg('trash-mul', THREAT_DEFAULTS.trashMul),
  highAtkFrom: numArg('high-atk-from', THREAT_DEFAULTS.highAtkFrom),
  highAtkW: numArg('high-atk-w', THREAT_DEFAULTS.highAtkW),
};

const ruleset = await loadRuleset();
loadCards();

const cardsMod = await import('../../src/knowledge/cards.js');
const ALL_CARDS = cardsMod.CARDS ?? cardsMod.default?.CARDS ?? [];
const cardsById = new Map();
for (const c of ALL_CARDS) if (c?.id != null) cardsById.set(String(c.id), c);

// A4 生产口径（与 bench `r12mix1` 同源）。
const A4_OPTS = (() => {
  const dj = JSON.parse(readFileSync(DECK_FILE, 'utf8'));
  const deck = dj?.deck ?? dj;
  const o = { keywords: KEYWORD_VALUE, steps: 12, maxActionsPerTurn: 24, ...resolveActionTuning(deck) };
  const w = resolvePhi(deck);
  if (w) o.weights = w;
  return o;
})();

// A7 叶值基底 = Φ（与 `te` 臂同一个 positionValue），三项是在它之上加罚。
const A7_BASE = {
  valueFn: (s) => positionValue(s, { weights: A4_OPTS.weights, keywords: KEYWORD_VALUE }),
};

const raw = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(raw) ? raw : (raw.scenes ?? raw.rows ?? []);
let items = arr.filter((r) => r?.state).map((r) => {
  const m = /_t(\d+)_/i.exec(String(r?.id ?? ''));
  return { r, pp: Number(r?.state?.me?.resource ?? -1), turn: m ? Number(m[1]) : null };
});
items = items.filter((x) => x.pp >= MIN_PP);
// `--turn 6,7,8`：只要指定回合的场面。默认全要。
const WANT_TURN = String(arg('turn', '')).trim();
if (WANT_TURN) {
  const want = new Set(WANT_TURN.split(',').map((s) => Number(s.trim())));
  items = items.filter((x) => want.has(x.turn));
}
// `--sort pp|none`：默认 PP 降序（大局面优先）；`none` = 保持文件时间序。
if (String(arg('sort', 'pp')) !== 'none') items.sort((a, b) => b.pp - a.pp);
items = items.slice(0, LIMIT);
const ONLY = String(arg('only', '')).trim();
if (ONLY) {
  const want = new Set(ONLY.split(',').map((s) => s.trim()));
  items = items.filter((x) => want.has(String(x.r?.id)));
  console.log(`[only] ${ONLY} ⇒ 命中 ${items.length} 局面`);
}

const sumAtk = (b) => (b ?? []).reduce((n, u) => n + (Number(u?.attack ?? u?.atk ?? 0) || 0), 0);
/** 达标「威胁单位」的个数（旧的 health>=5 大怪口径已被威胁度门槛取代）。 */
const bigCountOf = (b) => boardThreat(b, THREAT_CFG).count;

/** A4 走完整回合（本地浅模拟，不碰 env）。 */
const ERRS = [];
function noteErr(tag, e) {
  if (ERRS.length < 12) ERRS.push(`${tag}: ${e && e.message ? e.message : e}`);
}
function runA4(start) {
  let s = start;
  let plays = 0;
  for (let i = 0; i < 24; i += 1) {
    let pick;
    try {
      pick = decideRollout(s, ruleset, A4_OPTS);
    } catch (e) {
      noteErr('a4-decide', e);
      break;
    }
    const act = pick?.action;
    if (!act || act.type === 'END_TURN') break;
    let ns;
    try {
      ns = applyActionLocally(s, act, ruleset);
    } catch (e) {
      noteErr('a4-apply', e);
      break;
    }
    if (!ns) break;
    if (act.type === 'PLAY_CARD') plays += 1;
    s = ns;
  }
  return { state: s, plays };
}

function replayMoves(start, moves) {
  let s = start;
  for (const a of moves ?? []) {
    if (!a || a.type === 'END_TURN') continue;
    try {
      const ns = applyActionLocally(s, a, ruleset);
      if (!ns) break;
      s = ns;
    } catch (e) {
      noteErr('replay', e);
      break;
    }
  }
  return s;
}

// —— 待比较的 A7 叶值口径 ——
const root = { bigCount: () => 0, hand: () => 0, foeHp: () => 0 };
let rootBig = 0;
let rootHand = 0;
let rootFoeHp = 0;
root.bigCount = () => rootBig;
root.hand = () => rootHand;
root.foeHp = () => rootFoeHp;

const ARMS = [
  { name: 'te0', cfg: {} },
  { name: 'clear', cfg: { bigLeftW: 3, halfClearW: 20 } },
  { name: 'clearLo', cfg: { bigLeftW: 1, halfClearW: 8 } },
  { name: 'super', cfg: { bigLeftW: 1, halfClearW: 8, superEffW: numArg('super-eff', 3) } },
  { name: 'lethal', cfg: { faceW: 2, nearLethalBonus: 50, nearLethalHp: 8 } },
].map((a) => ({
  ...a,
  leaf: buildTeLeaf(A7_BASE.valueFn, { ...THREAT_CFG, ...a.cfg, lethal: 1000, root }),
}));

const AGG = new Map(ARMS.map((a) => [a.name, {
  n: 0, clean: 0, foeSum: 0, bigStart: 0, bigLeft: 0, bigClean: 0, bigHalf: 0, bigScenes: 0, ms: 0, plays: 0,
  faceScenes: 0, faceDone: 0, faceDmgSum: 0,
}]));
const a4Agg = {
  n: 0, clean: 0, foeSum: 0, bigStart: 0, bigLeft: 0, bigClean: 0, bigHalf: 0, bigScenes: 0, plays: 0,
  faceScenes: 0, faceDone: 0, faceDmgSum: 0,
};

/** 把一个「回合末局面」记进统计桶。`start` 提供起点口径（大怪数、敌方 HP）。 */
function tally(g, start, end, ms) {
  if (ms) g.ms = (g.ms ?? 0) + ms;
  const startBig = bigCountOf(start?.opponent?.board);
  const leftBig = bigCountOf(end?.opponent?.board);
  if (startBig > 0) {
    g.bigScenes += 1;
    g.bigStart += startBig;
    g.bigLeft += leftBig;
    if (leftBig === 0) g.bigClean += 1;
    // 「解一半」：清了大怪但没清完 ⇒ 用户明说这种更要罚。
    else if (leftBig < startBig) g.bigHalf += 1;
  }
  const hp0 = Number(start?.opponent?.health ?? 0) || 0;
  const hp1 = Number(end?.opponent?.health ?? 0) || 0;
  if (hp0 > 0) {
    g.faceScenes += 1;
    g.faceDmgSum += Math.max(0, hp0 - hp1);
    if (hp1 <= 0) g.faceDone += 1;
  }
}

console.log(`=== A7 解场验收：${items.length} 个真实局面｜nodeCap ${NODE_CAP}｜威胁门槛 ${THREAT_CFG.minThreat}（≈4/4） ===\n`);
console.log('id'.padEnd(18) + 'PP 敌方起手牌面'.padEnd(26) + ARMS.map((a) => a.name.padStart(9)).join('') + '      A4');

for (const { r, pp } of items) {
  const start = r.state;
  const baseFoe = sumAtk(start?.opponent?.board);
  const baseBig = bigCountOf(start?.opponent?.board);
  const baseDesc = (start?.opponent?.board ?? [])
    .map((u) => `${u?.name ?? u?.cardId ?? '?'}${u?.attack ?? '?'}/${u?.health ?? '?'}`).join(' ');

  // A4
  const a4r = runA4(start);
  const a4State = a4r.state;
  a4Agg.plays += a4r.plays;
  const a4Foe = sumAtk(a4State?.opponent?.board);
  if (a4Foe === 0) a4Agg.clean += 1;  a4Agg.n += 1;
  a4Agg.foeSum += a4Foe;
  tally(a4Agg, start, a4State, 0);
  const a4BigLeft = bigCountOf(a4State?.opponent?.board);

  const cells = [];
  for (const arm of ARMS) {
    rootBig = baseBig;
    rootHand = (start?.me?.hand ?? []).length;
    rootFoeHp = Number(start?.opponent?.health ?? 0) || 0;
    const t0 = performance.now();
    let res;
    try {
      res = enumerateTurnEnds(start, ruleset, {
        valueFn: arm.leaf, nodeCap: NODE_CAP, maxMoves: 20, prune: 1, dedupe: 1,
        drawCap: 2, threatWeight: 1, wastePpPenalty: 0,
      });
    } catch (e) {
      noteErr(`a7-${arm.name}`, e);
      res = null;
    }
    const ms = performance.now() - t0;
    const end = res ? replayMoves(start, res.moves) : start;
    const foe = sumAtk(end?.opponent?.board);
    const bigLeft = bigCountOf(end?.opponent?.board);
    const g = AGG.get(arm.name);
    g.n += 1;
    g.ms += ms;
    g.foeSum += foe;
    if (res?.exact) g.exactN = (g.exactN ?? 0) + 1;
    g.plays += (res?.moves ?? []).filter((m) => m?.type === 'PLAY_CARD').length;
    if (foe === 0) g.clean += 1;
    tally(g, start, end, ms);
    cells.push({ foe, bigLeft, exact: res?.exact ?? false, ms });
  }

  if (VERBOSE) {
    const line = String(r?.id ?? '?').padEnd(18) + String(pp).padStart(2) + ' '
      + (baseFoe + (baseBig ? `(大${baseBig})` : '')).padEnd(24)
      + cells.map((c) => String(c.foe + (baseBig ? `/${c.bigLeft}` : '')).padStart(9)).join('')
      + '      ' + a4Foe;
    console.log(line + `   │ ${baseDesc.slice(0, 40)}`);
  }
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');
console.log(`\n=== 汇总（${items.length} 局面）===`);
console.log('口径        解净率   平均残留   威胁清率   漏解/总数   斩杀率   平均打脸   均出牌   完整枚举   单步ms');
const show = (name, g, ms) => {
  console.log(
    name.padEnd(11)
    + pct(g.clean, g.n).padStart(8)
    + (g.n ? (g.foeSum / g.n).toFixed(2) : '—').padStart(10)
    + pct(g.bigClean, g.bigScenes).padStart(10)
    + `${g.bigLeft}/${g.bigStart}`.padStart(12)
    + pct(g.faceDone, g.faceScenes).padStart(9)
    + (g.faceScenes ? (g.faceDmgSum / g.faceScenes).toFixed(2) : '—').padStart(11)
    + (g.n ? ((g.plays ?? 0) / g.n).toFixed(2) : '—').padStart(9)
    + (g.exactN != null ? pct(g.exactN, g.n) : '—').padStart(11)
    + (ms != null ? String(Math.round(ms)).padStart(9) : ''),
  );
};
for (const arm of ARMS) {
  const g = AGG.get(arm.name);
  show(arm.name, g, g.n ? g.ms / g.n : null);
}
show('A4', a4Agg, null);
if (ERRS.length) {
  console.log('\n[异常] 前若干条：');
  for (const e of ERRS) console.log('  ' + e);
}
