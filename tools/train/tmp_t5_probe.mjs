// 单决策点三方探针：在指定 (seed, 局号 k, 回合 T) 的**我方回合起点**上，
// 摆出 A4 / A7 / planClear(解场规划器) 三者的选择，并打印 A7 该回合的实际整条线路。
//
// 用途：回答「A7 有没有接上新的解场决策(planClear)」这一类问题。
//   A4        = buildDeployOpts + pickDeployAction（bench `r12mix1`）
//   A7        = enumerateTurnEnds + 同源叶值(Φ+λV)（bench `te`）—— **不含** planClear
//   planClear = 同一搜索换 `clearPlanValue` 叶 + 出牌顺序二次排序（bench `kind:'plan'`）
// 即：planClear 是一条**独立的臂**，A4/A7 的代码路径里都不会调用它。
//
// 用法：
//   node tools/train/tmp_t5_probe.mjs --seed 20260202 --k 2 --turn 5
//   node tools/train/tmp_t5_probe.mjs --seed 20260201 --k 19 --turn 6 --plan-cap 8000
import { readFileSync } from 'node:fs';

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions } from '../../src/core/legality.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { planClear, foeThreatAtk, hasDeerEmblem } from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d;
};

const SEED = Number(arg('seed', 20260202));
const K = Number(arg('k', 2));                 // 0-based，同 tmp_pairdiff.mjs 的「局#N」
const TURN = Number(arg('turn', 5));
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const NODE_CAP = Number(arg('node-cap', 3000));
const PLAN_CAP = Number(arg('plan-cap', 8000));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const MAX_SHOW = Number(arg('show', 16));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

// planClear 需要 cardsById（checkComboOrder / kitWasteOf 读 comboGate 等字段）
const cardsById = new Map();
for (const c of cards.cards ?? []) {
  const id = c?.cardId ?? c?.id;
  if (id != null) cardsById.set(String(id), c);
}
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}
const cardNameOf = (id) => cardsById.get(String(id ?? ''))?.name ?? `#${id}`;

const PHI_MODEL = loadDeployModel(MAIN).model;
const a4Opts = buildDeployOpts(deck, PHI_MODEL);
const a7Opts = {
  valueFn: a4Opts.valueFn,
  nodeCap: NODE_CAP,
  maxMoves: 20,
  prune: 0,
  dedupe: 1,
  drawCap: 2,
  threatWeight: 0,
  oppBoardAtkPenalty: 0,
  wastePpPenalty: 0,
  penaltyGapMin: 0,
  penaltyOnMustClear: 0,
};
const a7Stat = { calls: 0, fallback: 0 };

const pickA4 = (st) => pickDeployAction(st, ruleset, a4Opts)?.action ?? { type: 'END_TURN' };
const pickA7 = (st) => {
  a7Stat.calls += 1;
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) return all[r.index];
  }
  a7Stat.fallback += 1;
  return pickA4(st);
};

const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// ---- 打印辅助 ----
const foeAtk = (st) => {
  const b = st?.opponent?.board ?? [];
  return b.reduce((n, u) => n + (Number(u?.attack) || 0), 0);
};
const boardLine = (b) => (Array.isArray(b) && b.length
  ? b.map((u) => `${u.name} ${u.attack}/${u.health}${u.evolved ? '(进)' : ''}`).join('　')
  : '（空场）');
const nameOfHand = (st, i) => st?.me?.hand?.[Number(i)]?.name ?? `#${i}`;
const nameOfUnit = (st, side, i) => {
  const b = side === 'me' ? st?.me?.board : st?.opponent?.board;
  return b?.[Number(i)]?.name ?? `#${i}`;
};
const describe = (st, act) => {
  if (!act) return '（无动作）';
  const side = st.activePlayer === 'me' ? 'me' : 'op';
  const targetName = (i, zone) => {
    const k = Number(i);
    if (String(zone ?? '') === 'own') return `${st?.me?.board?.[k]?.name ?? `#${k}`}（我方）`;
    const b = st?.opponent?.board?.[k]?.name;
    if (b) return `${b}（敌方）`;
    return `${st?.me?.board?.[k]?.name ?? `#${k}`}（我方）`;
  };
  switch (act.type) {
    case 'END_TURN': return '结束回合';
    case 'PLAY_CARD': {
      const nm = st.activePlayer === 'me' ? nameOfHand(st, act.handIndex) : cardNameOf(act.cardId);
      let s = `打出「${nm}」`;
      if (act.playMode) s += `（${act.playMode}）`;
      if (Number.isFinite(Number(act.targetIndex))) s += ` → ${targetName(act.targetIndex, act.targetZone)}`;
      return s;
    }
    case 'ATTACK': {
      const a = nameOfUnit(st, side, act.attackerIndex);
      if (act.targetKind === 'LEADER') return `「${a}」攻击主战者`;
      return `「${a}」攻击「${nameOfUnit(st, side === 'me' ? 'opponent' : 'me', act.targetIndex)}」`;
    }
    case 'EVOLVE': return `${act.mode === 'super' ? '超进化' : '进化'}「${nameOfUnit(st, side, act.attackerIndex)}」`;
    case 'ACTIVATE': {
      const am = st?.[side === 'me' ? 'me' : 'opponent']?.amulets?.[Number(act.amuletIndex)]?.name;
      return `启动护符「${am ?? `#${act.amuletIndex}`}」`;
    }
    case 'FUSION': return `融合「${nameOfHand(st, act.handIndex)}」`;
    default: return String(act.type);
  }
};

const mkEnv = (seed) => new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed, maxTurns: MAXT,
  deckMode: 'vsPool', seatMode: 'alternate',
  opponentDecider: oppPick,
});

// ---- 推进到目标局的目标回合起点（用 A7 决策，与回放里的 A7 臂同路）----
const env = mkEnv(SEED);
await env.observe();
const targetEp = K + 1;
let epNow = 0;         // 已完成的局数
let probe = null;      // 目标决策点的 state

outer:
while (epNow < targetEp) {
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
    if (epNow + 1 === targetEp && Number(st.turn) === TURN && st.activePlayer === 'me') {
      probe = st;
      break outer;     // 停在决策点，不 step
    }
    const picked = st.activePlayer === 'me' ? pickA7(st) : oppPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const sres = await env.step([ai]);
    const over = sres?.termReason?.[0] ?? null;
    await env.observe();
    if (over) { epNow += 1; break; }
    if (n === MAX_STEPS - 1) epNow += 1;   // 步数打满也跳过本局，避免死循环
  }
}

if (!probe) {
  console.error(`没找到 seed ${SEED} 局#${K} 的 T${TURN} 我方回合起点（该局可能提前结束了）`);
  process.exit(1);
}

const st = probe;
const comboOf = (s) => Number(s?.counters?.combo ?? 0) || 0;
console.log(`\n=== seed ${SEED} 局#${K}　T${TURN} 我方回合起点 ===`);
console.log(`我方 HP ${st.me?.health}/${st.me?.maxHealth}　PP ${st.me?.resource}/${st.me?.maxResource}`
  + `　EP ${st.me?.epRemaining} SEP ${st.me?.sepRemaining}　combo ${comboOf(st.me)}`
  + `　牌库 ${st.me?.deckCount}`);
console.log(`敌方 HP ${st.opponent?.health}/${st.opponent?.maxHealth}　手牌 ${st.opponent?.handCount}`);
console.log(`敌方场面：${boardLine(st.opponent?.board)}　（我算的场攻 ${foeThreatAtk(st.opponent?.board)}，裸和 ${foeAtk(st)}）`);
console.log(`我方场面：${boardLine(st.me?.board)}`);
console.log(`我方护符：${(st.me?.amulets ?? []).map((a) => a.name).join('　') || '无'}`
  + `　纹章：${(st.me?.emblems ?? []).map((a) => a.name).join('　') || '无'}`
  + `　鹿王纹章 ${hasDeerEmblem(st) ? '有' : '无'}`);
console.log(`我方手牌：${(st.me?.hand ?? []).map((c, i) => `[${i}]${c.name}(${c.cost})`).join('　') || '（空）'}`);

const acts = enumerateActions(st, ruleset);
console.log(`\n候选动作数：${acts.length}`);
for (const [i, a] of acts.slice(0, 40).entries()) console.log(`  [${i}] ${describe(st, a)}　${JSON.stringify(a).slice(0, 190)}`);

const a4 = pickDeployAction(st, ruleset, a4Opts);
const a4v = Number(a4?.scores?.[a4?.index] ?? NaN);
console.log(`\n【A4】index ${a4?.index}　v ${Number.isFinite(a4v) ? a4v.toFixed(2) : '?'}`);
console.log(`      ${describe(st, a4?.action)}`);

const a7 = enumerateTurnEnds(st, ruleset, a7Opts);
const a7Act = (a7.exact && a7.index != null) ? acts[a7.index] : pickA4(st);
console.log(`\n【A7】index ${a7.index}　exact ${a7.exact}　nodes ${a7.nodes}　${a7.ms}ms`
  + `${a7.exact ? '' : '　（不精确 ⇒ 实际回落 A4）'}`);
console.log(`      ${describe(st, a7Act)}`);
if (!a7.exact && a7.index != null && acts[a7.index]) {
  console.log(`      注：撞 nodeCap 截断前它偏好 index ${a7.index} = ${describe(st, acts[a7.index])}（不会被执行）`);
}

let plan = null;
try {
  plan = planClear(st, ruleset, { cardsById, plan: { nodeCap: PLAN_CAP } });
} catch (e) {
  console.log(`\n【planClear】抛错：${e?.message ?? e}`);
}
if (plan) {
  console.log(`\n【planClear】index ${plan.index}　value ${Number(plan.value).toFixed(0)}`
    + `　raw ${Number(plan.rawValue).toFixed(0)}　fired ${plan.orderFired} bad ${plan.orderBad}`
    + `　nodes ${plan.nodes} exact ${plan.exact}　${plan.ms}ms`);
  console.log(`      首步：${describe(st, acts[plan.index])}`);
  if (Array.isArray(plan.moves) && plan.moves.length) {
    console.log(`      整回合线路（${plan.moves.length} 步）：`);
    for (const [i, m] of plan.moves.slice(0, MAX_SHOW).entries()) {
      console.log(`        ${i + 1}. ${describe(st, m)}`);
    }
  }
}

// ---- A7 在该回合的实际线路（接着同一个 env 往下走）----
console.log('\n=== A7 在该回合的实际线路 ===');
for (let n = 0; n < MAX_SHOW; n += 1) {
  const cur = env.stateAt[0];
  const list = env.actions[0];
  if (!cur || !Array.isArray(list) || !list.length) break;
  if (Number(cur.turn) !== TURN || cur.activePlayer !== 'me') break;
  const pick = pickA7(cur);
  let idx = list.findIndex((x) => JSON.stringify(x) === JSON.stringify(pick));
  if (idx < 0) idx = list.findIndex((x) => x?.type === 'END_TURN');
  if (idx < 0) idx = list.length - 1;
  const act = list[idx];
  console.log(`  ${n + 1}. ${describe(cur, act)}`);
  console.log(`       出手前：我方 ${boardLine(cur.me?.board)}｜敌方 ${boardLine(cur.opponent?.board)}`
    + `（场攻 ${foeThreatAtk(cur.opponent?.board)}）`);
  const sres = await env.step([idx]);
  const over = sres?.termReason?.[0] ?? null;
  await env.observe();
  if (over) {
    const after = env.stateAt[0];
    console.log(`     ⇒ 终局 ${over}（我方 HP ${after?.me?.health}／敌方 HP ${after?.opponent?.health}）`);
    break;
  }
  if (act.type === 'END_TURN') break;
}

console.log(`\n[探针统计] A7 决策 ${a7Stat.calls} 次，回落 A4 ${a7Stat.fallback} 次`);
