// 连击妖 deck 142「80% 最优解场」验收：A4 / planClear / 纯解场最优(OPT) 三方对比。
//
// 口径来源（用户逐字）：
//   「现在给个 80% 的最优解场方式。特指连击妖。要保证能触发连击效果的基本卡组逻辑，
//     然后解场（突进，包括进化和超进化，法术伤害，入场曲伤害，破坏，必杀等）不多交，
//     没鹿王纹章优先超进化鹿王，1 攻杂鱼怪可以适当留。」
//   「在你已经能搜到所有解场方式的前提下，80% 情况下根据上面的标准就是最优解。」
//
// 三方定义：
//   A4    生产决策（`decideRollout` 循环走完整回合）= 当前实际解场水平
//   PLAN  `clear-plan.js` 的规则打分器（A7 全枚举 + L0~L4 排序）
//   OPT   纯解场最优：A7 `perFirstMinFoe` 给出的**可达最小**敌方场攻 = 这一回合
//         任何打法能压到的下界（"能搜到所有解场方式"的量化形态）
//
// 关键口径说明：OPT 只看**回合内账面**（叶端 state），鹿王的回合末分配伤害它看不见。
// 所以「达标」取双口径任一：账面达下界，或算上鹿王回合末之后真的清干净。
//
// 用法：
//   node tools/train/tmp_clearplan.mjs --file logs/scenes_vs39.json --limit 67
//   node tools/train/tmp_clearplan.mjs --file logs/scenes_all_vs39.json --limit 290
//   # 参数扫描（A4/OPT 只算一次，各变体共用）：
//   node tools/train/tmp_clearplan.mjs --sweep "cardPenalty=7,15,22,30"
//   node tools/train/tmp_clearplan.mjs --sweep "cardPenalty=7,15;deerSuperBonus=0,150"
import { readFileSync } from 'node:fs';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { decideRollout } from '../../src/decide/rollout.js';
import { resolvePhi, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import {
  planClear,
  foeThreatAtk,
  deerTurnEndKill,
  deerBoardAtk,
  hasDeerEmblem,
  hasSuperDeer,
  comboOf,
  CLEAR_PLAN,
} from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};

const FILE = String(arg('file', 'logs/scenes_vs39.json'));
const LIMIT = Number(arg('limit', 200));
const MIN_PP = Number(arg('min-pp', 0));
const NODE_CAP = Number(arg('node-cap', 12000));
const A7_CAP = Number(arg('a7-cap', 20000));
const DECK_FILE = String(arg('deck-file', 'data/decks/svwb-龟-连击妖-10.json'));
const GATE = Number(arg('gate', 0)); // 0 = 按手牌自动推断
const VERBOSE = Number(arg('verbose', 0)) !== 0;
const TRASH_W = Number(arg('trash-w', CLEAR_PLAN.trashWeight));

const ruleset = await loadRuleset();
loadCards();

const cardsMod = await import('../../src/knowledge/cards.js');
const ALL_CARDS = cardsMod.CARDS ?? cardsMod.default?.CARDS ?? [];
const cardsById = new Map();
for (const c of ALL_CARDS) if (c?.id != null) cardsById.set(String(c.id), c);
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}
const getCard = (id) => cardsById.get(String(id ?? ''));

// A4 生产口径（与 bench `r12mix1` 臂同源：steps 12 + 卡组 actionTuning + Φ weights）。
const A4_OPTS = (() => {
  const dj = JSON.parse(readFileSync(DECK_FILE, 'utf8'));
  const deck = dj?.deck ?? dj;
  const o = {
    keywords: KEYWORD_VALUE,
    steps: 12,
    maxActionsPerTurn: 24,
    ...resolveActionTuning(deck),
  };
  const w = resolvePhi(deck);
  if (w) o.weights = w;
  return o;
})();

// —— 参数扫描变体 ——
// `--sweep "a=1,2;b=3,4"` = 笛卡尔积；不传则只有 default 一个变体。
const variants = (() => {
  const spec = String(arg('sweep', '')).trim();
  if (!spec) return [{ name: '(default)', plan: {} }];
  const groups = spec
    .split(';')
    .map((g) => g.trim())
    .filter(Boolean)
    .map((g) => {
      const eq = g.indexOf('=');
      const key = g.slice(0, eq).trim();
      const vals = g
        .slice(eq + 1)
        .split(',')
        .map((v) => Number(v.trim()))
        .filter((v) => Number.isFinite(v));
      return { key, vals };
    });
  let out = [{ name: '', plan: {} }];
  for (const g of groups) {
    const next = [];
    for (const o of out) {
      for (const v of g.vals) {
        next.push({ name: `${o.name}${o.name ? ' ' : ''}${g.key}=${v}`, plan: { ...o.plan, [g.key]: v } });
      }
    }
    out = next;
  }
  return out.length ? out : [{ name: '(default)', plan: {} }];
})();

const raw = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(raw) ? raw : (raw.scenes ?? raw.rows ?? []);
let items = arr.filter((r) => r?.state).map((r) => ({ r, pp: Number(r?.state?.me?.resource ?? -1) }));
items = items.filter((x) => x.pp >= MIN_PP);
items.sort((a, b) => b.pp - a.pp);
items = items.slice(0, LIMIT);
// `--only id,id`：只跑指定局面。用来把评测脚本自己的输入输出和单局面诊断对齐。
const ONLY = String(arg('only', '')).trim();
if (ONLY) {
  const want = new Set(ONLY.split(',').map((s) => s.trim()));
  const before = items.length;
  items = items.filter((x) => want.has(String(x.r?.id)));
  console.log(`[only] ${ONLY} ⇒ 命中 ${items.length}/${before} 局面`);
}

/** 手牌里最贵的 combo 门槛（deck 142 全是 3）。没有门槛牌 ⇒ 0（不要求连击）。 */
function inferGate(state) {
  const hand = state?.me?.hand ?? [];
  let g = 0;
  for (const c of hand) {
    const def = getCard(c?.cardId ?? c?.id);
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      const g0 = node.gate;
      if (g0 && String(g0.src ?? '') === 'counter' && String(g0.key ?? '') === 'combo') {
        const mn = Number(g0.min);
        if (Number.isFinite(mn) && mn > g) g = mn;
      }
      for (const v of Object.values(node)) {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === 'object') walk(v);
      }
    };
    walk(def?.effects);
  }
  return g;
}

/** A4 走完整回合（本地浅模拟，不碰 env）。 */
function runA4(start) {
  let s = start;
  let plays = 0;
  for (let i = 0; i < 24; i += 1) {
    let pick;
    try {
      pick = decideRollout(s, ruleset, A4_OPTS);
    } catch {
      break;
    }
    const act = pick?.action;
    if (!act || act.type === 'END_TURN') break;
    let ns;
    try {
      ns = applyActionLocally(s, act, ruleset);
    } catch {
      break;
    }
    if (!ns) break;
    if (act.type === 'PLAY_CARD') plays += 1;
    s = ns;
  }
  return { state: s, plays };
}

/** 重放动作序列（本地浅模拟）。 */
function replayMoves(start, moves) {
  let s = start;
  for (const a of moves ?? []) {
    if (!a || a.type === 'END_TURN') continue;
    try {
      const ns = applyActionLocally(s, a, ruleset);
      if (!ns) break;
      s = ns;
    } catch {
      break;
    }
  }
  return s;
}

const sumAtk = (b) => (b ?? []).reduce((n, u) => n + (Number(u?.attack ?? u?.atk ?? 0) || 0), 0);

/** 含鹿王回合末伤害的真实残留加权场攻。 */
function effFoe(st) {
  const w = foeThreatAtk(st?.opponent?.board, TRASH_W);
  const dmg = deerBoardAtk(st);
  if (dmg <= 0) return w;
  return Math.max(0, w - deerTurnEndKill(st?.opponent?.board, dmg, TRASH_W));
}

/**
 * 「清干净」= 敌方残留里没有一个攻击力 > 1 的单位。
 *
 * 用户的第 4 条标准是「1 攻杂鱼怪可以适当留」，所以残留 2 只 1/1 必须算清干净；
 * 而 `foeThreatAtk` 用 `trashWeight` 只是把它们**折价**，仍然 > 0，不能当判据用。
 */
function isClean(st) {
  const b = st?.opponent?.board ?? [];
  if (b.length === 0) return true;
  const dmg = deerBoardAtk(st);
  if (dmg <= 0) return b.every((u) => (Number(u?.attack ?? u?.atk ?? 0) || 0) <= 1);
  // 有鹿王回合末伤害：先按 `deerTurnEndKill` 的同一贪心口径把能杀的单位扣掉。
  let left = dmg;
  const alive = [...b].sort(
    (x, y) =>
      (Number(y?.attack ?? 0) || 0) / Math.max(1, Number(y?.health ?? 0) || 1)
      - (Number(x?.attack ?? 0) || 0) / Math.max(1, Number(x?.health ?? 0) || 1),
  );
  const killed = new Set();
  for (const u of alive) {
    const hp = Math.max(1, Number(u?.health ?? u?.life ?? 1) || 1);
    if (hp <= left) { left -= hp; killed.add(u); }
  }
  return alive
    .filter((u) => !killed.has(u))
    .every((u) => (Number(u?.attack ?? u?.atk ?? 0) || 0) <= 1);
}

const newAgg = () => ({
  n: 0,
  foeA4: 0, foePlan: 0, foeEffA4: 0, foeEffPlan: 0,
  rawA4: 0, rawPlan: 0, rawOpt: 0, optEffSum: 0,
  planCleared: 0, a4Cleared: 0, optCleared: 0,
  planClearedEff: 0, a4ClearedEff: 0,
  planHitOpt: 0, planHitEither: 0, planHitBook: 0,
  planHalf: 0, a4Half: 0,
  planCards: 0, a4Cards: 0,
  deerScene: 0, deerPlanSuper: 0, deerA4Super: 0,
  trashKeptPlan: 0,
  gateScene: 0, planGateOk: 0, a4GateOk: 0,
  planOrderBad: 0,
  ms: 0,
});

const AGG = new Map(variants.map((v) => [v.name, newAgg()]));
const rows = [];

console.log(
  `${FILE}｜${arr.length} 局面，取 pp>=${MIN_PP} 前 ${items.length}｜PLAN nodeCap ${NODE_CAP}`
  + `｜OPT(A7) nodeCap ${A7_CAP}｜trashWeight ${TRASH_W}｜变体 ${variants.length}\n`,
);

for (const { r, pp } of items) {
  const start = r.state;
  const gate = GATE > 0 ? GATE : inferGate(start);
  const baseFoe = foeThreatAtk(start?.opponent?.board, TRASH_W);
  const baseRaw = sumAtk(start?.opponent?.board);
  const hadEmblem = hasDeerEmblem(start);
  const deerInHand = (start?.me?.hand ?? []).some((c) => String(c?.cardId ?? c?.id ?? '') === '10714120');
  const deerOnBoard = (start?.me?.board ?? []).some((u) => String(u?.cardId ?? '') === '10714120');
  const sepNow = Number(start?.me?.sepRemaining ?? 0) || 0;
  const ppNow = Number(start?.me?.resource ?? 0) || 0;
  // 「本回合鹿王可达」= 有鹿王可下（手牌或已在场）+ 有超进化点 + 无纹章 + PP 够 6 费。
  const deerReachable = (deerInHand || deerOnBoard) && sepNow > 0 && !hadEmblem && (deerOnBoard || ppNow >= 6);

  // —— A4 与 OPT 与变体无关，只算一次 ——
  const a4 = runA4(start);
  const a4Foe = foeThreatAtk(a4.state?.opponent?.board, TRASH_W);
  const a4FoeEff = effFoe(a4.state);
  const a4Raw = sumAtk(a4.state?.opponent?.board);

  // —— OPT：真实最优解场 ——
  // 叶值直接用**同一个**「真实残留」(`effFoe`)，让 OPT 与 PLAN 在同一把尺子上：
  // 之前 OPT 取 `perFirstMinFoe` 的账面场攻，看不见鹿王回合末伤害，于是
  // 20260202_t9_9 这种「账面 22、真实 13.35」的鹿王线被误判成输给账面 16 的 A4。
  // 一次 A7 同时取两个口径：`value`→真实残留下界，`perFirstMin`→账面原始场攻下界。
  const opt = enumerateTurnEnds(start, ruleset, {
    valueFn: (s) => -effFoe(s),
    nodeCap: A7_CAP,
    prune: 1,
    dedupe: 1,
    drawCap: 2,
    threatWeight: 0,
    perFirst: 1,
    perFirstMinFoe: 1,
  });
  let optRaw = Infinity; // 账面：原始场攻可达下界
  if (opt?.perFirstMin instanceof Map) {
    for (const e of opt.perFirstMin.values()) {
      const fa = Number(e?.fa);
      if (Number.isFinite(fa) && fa < optRaw) optRaw = fa;
    }
  }
  if (!Number.isFinite(optRaw)) optRaw = baseRaw;
  let optEff = Infinity; // 真实：含鹿王回合末的可达下界
  if (opt?.perFirst instanceof Map) {
    for (const e of opt.perFirst.values()) {
      const v = Number(e?.v);
      if (Number.isFinite(v) && -v < optEff) optEff = -v;
    }
  }
  if (!Number.isFinite(optEff)) optEff = baseFoe;

  // —— 各变体 ——
  for (const va of variants) {
    const agg = AGG.get(va.name);
    const plan = planClear(start, ruleset, {
      gate,
      cardsById,
      plan: { nodeCap: NODE_CAP, trashWeight: TRASH_W, ...va.plan },
    });
    const planEnd = replayMoves(start, plan.moves);
    const planFoe = foeThreatAtk(planEnd?.opponent?.board, TRASH_W);
    const planFoeEff = effFoe(planEnd);
    if (ONLY) {
      console.log(`\n[only:${r.id}] va=${va.name} 起点 pp ${start?.me?.resource} 敌 ${sumAtk(start?.opponent?.board)}`
        + ` ⇒ plan idx ${plan.index} v ${Number(plan.value).toFixed(0)} kitWaste ${Number(plan.kitWaste ?? 0).toFixed(2)}`
        + ` fired ${plan.orderFired} bad ${plan.orderBad}`);
      console.log(`  moves: ${(plan.moves ?? []).map((a) => `${a.type}${a.cardId ? ':' + a.cardId : ''}${a.targetIndex != null ? '@t' + a.targetIndex : ''}`).join(' > ')}`);
      console.log(`  重放后敌 ${JSON.stringify((planEnd?.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`))}`
        + ` 账面 ${sumAtk(planEnd?.opponent?.board)} 加权 ${planFoe.toFixed(2)} 真 ${planFoeEff.toFixed(2)}  (A4账 ${a4Raw} OPT真 ${optEff.toFixed(2)})`);
    }
    const planRaw = sumAtk(planEnd?.opponent?.board);
    const planPlays = Math.max(0, comboOf(planEnd) - comboOf(start));
    agg.rawA4 += a4Raw; agg.rawPlan += planRaw; agg.rawOpt += optRaw; agg.optEffSum += optEff;

    agg.n += 1;
    agg.foeA4 += a4Foe; agg.foePlan += planFoe;
    agg.foeEffA4 += a4FoeEff; agg.foeEffPlan += planFoeEff;
    const planClean = isClean(planEnd);
    const a4Clean = isClean(a4.state);
    if (planFoe <= 0) agg.planCleared += 1;
    if (a4Foe <= 0) agg.a4Cleared += 1;
    if (optEff <= 0) agg.optCleared += 1;
    if (planClean) agg.planClearedEff += 1;
    if (a4Clean) agg.a4ClearedEff += 1;
    // 账面达下界（原始场攻口径）与真实达下界（含鹿王回合末口径）分开记。
    const hitBook = planRaw <= optRaw + 1e-9;
    // 容忍一个 1 攻杂鱼的差距：用户口径「1 攻杂鱼怪可以适当留」⇒ PLAN 比 OPT 多留
    // 一个杂鱼不算输（同一批局面里 20260221_t8_8 就是 7.35 vs 7.00 被判失败）。
    const hitOpt = planFoeEff <= optEff + TRASH_W + 1e-9;
    if (hitOpt) agg.planHitOpt += 1;
    // 达标 = 真实残留达下界，或真的清干净（残留只剩 ≤1 攻的杂鱼）。
    const hit = hitOpt || planClean;
    if (hit) agg.planHitEither += 1;
    if (hitBook) agg.planHitBook += 1;
    if (planRaw > 0 && planRaw < baseRaw) agg.planHalf += 1;
    if (a4Raw > 0 && a4Raw < baseRaw) agg.a4Half += 1;
    agg.planCards += planPlays;
    agg.a4Cards += a4.plays;
    if (deerReachable) {
      agg.deerScene += 1;
      if (hasSuperDeer(planEnd)) agg.deerPlanSuper += 1;
      if (hasSuperDeer(a4.state)) agg.deerA4Super += 1;
    }
    const trashPlan = (planEnd?.opponent?.board ?? []).filter((u) => {
      const a = Number(u?.attack ?? u?.atk ?? 0) || 0;
      return a === 1 && (Number(u?.health ?? u?.life ?? 0) || 0) > 0;
    }).length;
    if (trashPlan > 0) agg.trashKeptPlan += 1;
    if (gate > 0) {
      agg.gateScene += 1;
      if (comboOf(planEnd) >= gate) agg.planGateOk += 1;
      if (comboOf(a4.state) >= gate) agg.a4GateOk += 1;
    }
    agg.planOrderBad += plan.orderBad ?? 0;
    agg.ms += plan.ms ?? 0;

    if (va === variants[0]) {
      rows.push({
        id: r.id ?? `${r.seed}_t${r.turn}`,
        pp, baseRaw, gate, deerReachable, hadEmblem,
        planFoe, planFoeEff, planRaw, planPlays, planClean,
        planGate: comboOf(planEnd), planOrderBad: plan.orderBad ?? 0,
        a4Foe, a4FoeEff, a4Raw, a4Plays: a4.plays,
        optRaw, optEff, hitBook, hitOpt, hitEither: hit,
        planDeer: hasSuperDeer(planEnd), a4Deer: hasSuperDeer(a4.state),
      });
    }
  }
}

const pctOf = (x, tot) => (tot > 0 ? `${((100 * x) / tot).toFixed(1)}%` : 'n/a');

console.log('======== 变体对比（PLAN 侧指标，A4/OPT 为共用基线）========\n');
const hdr = ['variant', '账面清', '真清', '达下界', '达标', '牌数', '解一半', '鹿超率', '序错'];
const wds = [36, 9, 8, 8, 8, 6, 8, 8, 5];
const pad = (s, w) => String(s).padEnd(w);
const padL = (s, w) => String(s).padStart(w);
console.log(hdr.map((h, i) => (i === 0 ? pad(h, wds[i]) : padL(h, wds[i]))).join(' '));
console.log(wds.map((w) => '-'.repeat(w)).join(' '));

for (const va of variants) {
  const a = AGG.get(va.name);
  const n = Math.max(1, a.n);
  console.log(
    [
      pad(va.name, wds[0]),
      padL(pctOf(a.planCleared, a.n), wds[1]),
      padL(pctOf(a.planClearedEff, a.n), wds[2]),
      padL(pctOf(a.planHitOpt, a.n), wds[3]),
      padL(pctOf(a.planHitEither, a.n), wds[4]),
      padL((a.planCards / n).toFixed(2), wds[5]),
      padL(pctOf(a.planHalf, a.n), wds[6]),
      padL(pctOf(a.deerPlanSuper, a.deerScene), wds[7]),
      padL(a.planOrderBad, wds[8]),
    ].join(' '),
  );
}

const a0 = AGG.get(variants[0].name);
const n0 = Math.max(1, a0.n);
console.log('\n======== A4 基线（同一批局面）========');
console.log(`  账面清 ${pctOf(a0.a4Cleared, a0.n)}｜真清 ${pctOf(a0.a4ClearedEff, a0.n)}｜解一半 ${pctOf(a0.a4Half, a0.n)}｜牌数 ${(a0.a4Cards / n0).toFixed(2)}`);
console.log(`  加权场攻（账面）${(a0.foeA4 / n0).toFixed(2)}｜（含鹿）${(a0.foeEffA4 / n0).toFixed(2)}｜原始 ${(a0.rawA4 / n0).toFixed(2)}`);

console.log('\n======== OPT 真实下界（含鹿王回合末，与 PLAN 同尺子）========');
console.log(`  清干净 ${pctOf(a0.optCleared, a0.n)}｜真实残留均值 ${(a0.optEffSum / n0).toFixed(2)}｜账面原始场攻均值 ${(a0.rawOpt / n0).toFixed(2)}`);
console.log(`  ⇒ 有挑战性的局面（OPT 能清干净）= ${a0.optCleared}/${a0.n}`);

console.log('\n======== 分项（第一个变体）========');
console.log(`  L0 连击：有门槛场景 ${a0.gateScene}｜PLAN 达成 ${pctOf(a0.planGateOk, a0.gateScene)}｜A4 ${pctOf(a0.a4GateOk, a0.gateScene)}｜PLAN 顺序错 ${a0.planOrderBad} 张`);
console.log(`  L3 鹿王：可达场景 ${a0.deerScene}｜PLAN 超进化 ${pctOf(a0.deerPlanSuper, a0.deerScene)}｜A4 ${pctOf(a0.deerA4Super, a0.deerScene)}`);
console.log(`  L4 1攻杂鱼：PLAN 终局留着 ${pctOf(a0.trashKeptPlan, a0.n)}`);
console.log(`  PLAN 平均耗时 ${(a0.ms / n0).toFixed(0)} ms/局面`);

// —— 未达标清单：这是继续调权重的靶子 ——
const miss = rows.filter((x) => !x.hitEither);
if (miss.length) {
  console.log(`\n======== 未达标局面（${miss.length}/${rows.length}）========`);
  console.log('  id                      pp 敌原 PLAN账 PLAN真  A4账 OPT原 OPT真  牌 门槛 序错 鹿 真清');
  for (const x of miss) {
    console.log(
      `  ${String(x.id).padEnd(22)} ${String(x.pp).padStart(2)} ${String(x.baseRaw).padStart(4)}`
      + ` ${String(x.planRaw).padStart(6)} ${x.planFoeEff.toFixed(2).padStart(6)}`
      + ` ${String(x.a4Raw).padStart(5)} ${String(x.optRaw).padStart(4)} ${x.optEff.toFixed(2).padStart(5)}`
      + ` ${String(x.planPlays).padStart(2)} ${String(x.planGate).padStart(2)}/${x.gate}`
      + `  ${x.planOrderBad ? '✗' : ' '}  ${x.planDeer ? '✓' : '·'}  ${x.planClean ? '✓' : '·'}`,
    );
  }
}

if (VERBOSE) {
  console.log('\n======== 明细（第一个变体）========');
  for (const x of rows) console.log(JSON.stringify(x));
}
