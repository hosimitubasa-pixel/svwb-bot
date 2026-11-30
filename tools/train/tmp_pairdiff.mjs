// 逐局配对对照：同一 seed、同一局号下跑 A4 与 A7，找出「A4 赢、A7 输」的局并输出回放。
//
// 为什么能配对：`vec_env.js` L133 每局 seed = `this.seed*100003 + i*7919 + ep*104729`，
// 只依赖（格级 seed, env 下标, episode 序号），**与决策臂无关**；座位 `alternate` 也只按
// seed 定。所以两臂在同一 SEED 下顺序跑同样的局数，第 k 局就是同一副牌、同一座位、同一个
// 对手起始手牌 —— 胜负差异只可能来自决策器本身。
//
// 校验：每局记录起始手牌（`opening`），两臂必须逐位相同，否则说明配对失效（会打印告警）。
//
// 用法：
//   node tools/train/tmp_pairdiff.mjs --seeds 20260201,20260202 --games 6
//   node tools/train/tmp_pairdiff.mjs --seeds 20260201..20260206 --games 40 --a7-penalty 0
//   --a7-penalty <v>   A7 的 oppBoardAtkPenalty（默认 0 = 生产 `te` 臂口径）
//   --out <path>       差异局回放写成 JSON（默认 logs/pairdiff.json）
//   --max-replays <n>  最多打印多少局回放（默认 4）
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { enumerateActions } from '../../src/core/legality.js';
import { makeTeLeaf, makeTeOpts, TE_DEFAULTS, TE_OPTS_DEFAULTS } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';
import { makeMulligan } from '../../src/decide/mulligan.js';
import { makeLeaderHealNames } from '../../src/decide/evolve-target.js';
import { writeFileSync } from 'node:fs';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const GAMES = Number(arg('games', 6));
const MAXT = Number(arg('max-turns', 40));
// 默认必须跟 `te-defaults.mjs` 走（§8.25 起 nodeCap 已升到 20000）。
// 用 3000 会让 `exact=false` ⇒ `pickA7` 回退到 A4 贪心，配对就变成 A4 vs A4。
const NODE_CAP = Number(arg('node-cap', TE_OPTS_DEFAULTS.nodeCap));
const A7_PENALTY = Number(arg('a7-penalty', 0));
const A7_DRAW_CAP = Number(arg('a7-drawcap', 2));
// ⑧ 连击门槛兑现权重。默认跟 `TE_DEFAULTS` 走（= 0），保证与历史 pairdiff 逐位可比。
const A7_GATE_W = Number(arg('combo-gate-w', TE_DEFAULTS.comboGateW));
// ⑨ 进化目标质量 / ⑩ 对手回血画像。默认跟 `TE_DEFAULTS` 走（= 0 / 2）。
const A7_EVO_TARGET_W = Number(arg('evolve-target-w', TE_DEFAULTS.evolveTargetW));
const A7_FOE_HEAL_PIVOT = Number(arg('foe-heal-pivot', TE_DEFAULTS.foeHealPivot));
// ⑫ 超进化鹿王（§8.44）。默认跟 `TE_DEFAULTS` 走（= 0 关），要复现剂量扫描就传 `--king-play-w`。
const A7_KING_PLAY_W = Number(arg('king-play-w', TE_DEFAULTS.kingPlayW));
// ⑬ 必解场残攻罚 / ⑭ 纹章 3 连击（§8.45）。默认跟 `TE_DEFAULTS` 走（= 0），
// 要复现剂量扫描就显式传 `--must-clear-w` / `--emblem-combo-w`。
// 不接这两个键的话，生成的对照/回放**不是被测那一版**（§8.44 已踩过一次）。
const A7_MUST_CLEAR_W = Number(arg('must-clear-w', TE_DEFAULTS.mustClearAtkW));
const A7_MUST_CLEAR_HP_MUL = Number(arg('must-clear-hp-mul', TE_DEFAULTS.mustClearHpMul));
const A7_EMBLEM_COMBO_W = Number(arg('emblem-combo-w', TE_DEFAULTS.emblemComboW));
const A7_EMBLEM_COMBO_NEED = Number(arg('emblem-combo-need', TE_DEFAULTS.emblemComboNeed));
const A7_ANA_PLAY_W = Number(arg('ana-play-w', TE_DEFAULTS.anaPlayW));
const A7_ANA_CARD_ID = Number(arg('ana-card-id', TE_DEFAULTS.anaCardId));
const A7_ANA_UNTIL_TURN = Number(arg('ana-until-turn', TE_DEFAULTS.anaUntilTurn));
const A7_ANA_EVO_W = Number(arg('ana-evo-w', TE_DEFAULTS.anaEvoW));
// 起手换牌预设（`src/decide/mulligan.js`）：**默认 `none`**，因为**基准就是 `none`**
// （§8.45 的 84.85 全量口径全带 `--mulligan-preset none`；不带它 `heur` 会从 47.80 掉到 28.11）。
// 这里原来默认 `user`（照着 bench L1175 的默认抄的），结果 `tmp_pairdiff` 找出来的「差异局」
// 全是 user 换牌口径下的对局，跟基准口径不是同一批局——踩过：同一 (seed, 局号) 上
// pairdiff 判 A7 输、pairreplay（不传 ⇒ null）播成 A7 赢，起手手牌根本不一样。
// 要复现历史 user 口径必须显式传 `--mulligan-preset user`。
// 预设：user / keepEngine / anaOnly / none。
const MULLIGAN_SPEC = (() => {
  const raw = String(arg('mulligan-preset', 'none')).trim();
  return raw ? makeMulligan(raw) : null;
})();
const OUT = arg('out', 'logs/pairdiff.json');
// 座位口径：默认 'alternate'（与历史逐位可比；20260201–20260208 全为先手）。
// 要测「后手」支线必须传 `--seat-mode split`（偶局先手 / 奇局后手），那是**另一套口径**。
const SEAT_MODE = String(arg('seat-mode', 'alternate')).trim() || 'alternate';
const MAX_REPLAYS = Number(arg('max-replays', 4));
const SEEDS = String(arg('seeds', arg('seed', 20260201)))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

// cardId → 名字，回放里直接显示中文卡名
const NAME = new Map();
for (const c of cards.cards ?? []) {
  const id = c?.id ?? c?.cardId ?? c?.card_id;
  const nm = c?.name ?? c?.cardName ?? c?.cn_name;
  if (id != null && nm) NAME.set(String(id), String(nm));
}
const nm = (id) => NAME.get(String(id)) ?? `#${id}`;

let model = null;
try {
  model = loadDeployModel(MAIN).model;
} catch {
  model = null;
}
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };

// A7 口径：与 bench `te` 臂逐位一致（同源叶值 + te-leaf 加法层 + threatWeight 1.0）。
// 早期这里手写 `threatWeight: 0`、没有加法层，跑出来的 A7 不是 bench 记的那个 A7。
// ⑧ 连击门槛：`comboGateW` 只给权重，还必须同时注入 `comboNeedOf`（cardId → 门槛连击数），
// 否则叶值既数不出「兑现了几次门槛」，③ 的引擎抽牌豁免也拿不到同源计数。
// 早先这里只写 `makeTeLeaf(opts.valueFn)` ⇒ A7 的门槛项恒为 0，与本文件之外的 bench 口径也不一致。
const comboNeedOf = makeComboNeedOf(cards.cards);
// ⑩ 的回血画像表：卡名 → 主战者回血权重（含 `1/3` 权重，处理「三分支随机里只有一条回血」）。
const foeHealNames = makeLeaderHealNames(cards.cards);
const te = makeTeLeaf(opts.valueFn, {
  comboGateW: A7_GATE_W,
  comboNeedOf,
  evolveTargetW: A7_EVO_TARGET_W,
  foeHealPivot: A7_FOE_HEAL_PIVOT,
  foeHealNames,
  kingPlayW: A7_KING_PLAY_W,
  mustClearAtkW: A7_MUST_CLEAR_W,
  mustClearHpMul: A7_MUST_CLEAR_HP_MUL,
  emblemComboW: A7_EMBLEM_COMBO_W,
  emblemComboNeed: A7_EMBLEM_COMBO_NEED,
  anaPlayW: A7_ANA_PLAY_W,
  anaCardId: A7_ANA_CARD_ID,
  anaUntilTurn: A7_ANA_UNTIL_TURN,
  anaEvoW: A7_ANA_EVO_W,
});
const a7Opts = makeTeOpts(te.valueFn, {
  nodeCap: NODE_CAP,
  drawCap: A7_DRAW_CAP,
  oppBoardAtkPenalty: A7_PENALTY,
});
const a7Stat = { calls: 0, fallback: 0 };
const pickA4 = (st) => pickDeployAction(st, ruleset, opts);
const pickA7 = (st) => {
  a7Stat.calls += 1;
  te.refresh(st);   // 每个决策点重填「起点威胁数/手牌/敌血」
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) return { action: all[r.index] };
  }
  a7Stat.fallback += 1;
  return pickDeployAction(st, ruleset, opts);
};
const oppDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const sumAtk = (b) => (Array.isArray(b) ? b : []).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const aliveN = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0).length;

// 动作 → 可读字符串（字段名以 legality.js 为准：出牌 handIndex、攻击 attackerIndex/targetKind、
// 进化 attackerIndex + mode、PP 是 me.resource 这个裸数字）
function actStr(a, st) {
  if (!a || typeof a !== 'object') return String(a);
  const t = a.type ?? '?';
  if (t === 'PLAY_CARD') {
    const c = st?.me?.hand?.[a.handIndex];
    return `出牌 ${nm(c?.cardId ?? c?.id ?? a.cardId ?? a.id)}`;
  }
  if (t === 'ATTACK') {
    const leader = String(a.targetKind ?? '').toUpperCase().includes('LEADER');
    const who = leader ? '打脸' : `换随从#${a.targetIndex ?? '?'}`;
    return `攻击[${a.attackerIndex ?? '?'}]→${who}`;
  }
  if (t === 'EVOLVE') return `${a.mode === 'super' ? '超进化' : '进化'}[${a.attackerIndex ?? '?'}]`;
  if (t === 'FUSION') return `融合(手牌#${a.handIndex} 材料#${a.materialIndex})`;
  if (t === 'ACTIVATE') return `启动(护符#${a.amuletIndex ?? a.handIndex ?? '?'})`;
  if (t === 'END_TURN') return '结束回合';
  return `${t} ${JSON.stringify(a)}`;
}

const boardStr = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0)
  .map((u) => `${nm(u?.cardId ?? u?.id)}(${u?.attack}/${u?.health})`).join(' ') || '空';

// 局面快照（一行摘要）
function snap(st) {
  const me = st?.me ?? {};
  const op = st?.opponent ?? {};
  const hand = Array.isArray(me.hand) ? me.hand.map((c) => nm(c?.cardId ?? c?.id)).join('、') : '';
  return {
    myHp: Number(me.health ?? 0),
    opHp: Number(op.health ?? 0),
    pp: Number(me.resource ?? 0),
    myBoard: boardStr(me.board),
    opBoard: boardStr(op.board),
    hand,
    ep: Number(me.epRemaining ?? 0),
    sep: Number(me.sepRemaining ?? 0),
  };
}

async function runArm(SEED, pickFn) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed: SEED,
    maxTurns: MAXT,
    deckMode: 'vsPool',
    seatMode: SEAT_MODE,
    opponentDecider: oppDecide,
    mulligan: MULLIGAN_SPEC ? { keep: MULLIGAN_SPEC.keep } : null,
  });
  await env.observe();
  const out = [];
  let cur = null;
  for (let step = 0; cur === null || out.length < GAMES; step += 1) {
    if (step > 400000) break;
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      await env.observe();
      continue;
    }
    const k = out.length;
    if (!cur) {
      cur = { k, opening: (st.me?.hand ?? []).map((c) => String(c?.cardId ?? c?.id)), log: [] };
    }
    // **只在轮到我方时用被测臂**。长期 bug（§8.45 发现）：这里原来无条件调 `pickFn(st)`，
    // 于是对手回合也拿 A4/A7 的打分器去挑一个「我方视角」的动作，运气好匹配不到就落到
    // END_TURN，运气好匹配到 acts 里某个真动作就**直接替对手出牌**；而且 A4 与 A7 的
    // 打分器挑中的东西不同，两臂的对手因此被打成了不同的对手。表现就是同一 (seed, 局号)
    // 上 `tmp_pairdiff` 判 A7 输、`tmp_pairreplay` 播成 A7 赢，还被我当成「回放跑偏」查了半天。
    // 对手回合必须和 `tmp_pairreplay.mjs` 的 `playOne` 一样走 `oppDecide`。
    const pick = st.activePlayer === 'me' ? pickFn(st) : oppDecide(st);
    const picked = pick?.action ?? { type: 'END_TURN' };
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) {
      const e = acts.findIndex((x) => x?.type === 'END_TURN');
      a = e >= 0 ? e : acts.length - 1;
    }
    const act = acts[a];
    const before = snap(st);
    const res = await env.step([a]);
    cur.log.push({
      turn: st.turn,
      seat: st.me?.seat ?? st.mySeat ?? null,
      act: actStr(act, st),
      ...before,
      oppAtkBefore: sumAtk(st.opponent?.board),
      oppUnitsBefore: aliveN(st.opponent?.board),
    });
    if (res.termReason[0] !== null) {
      cur.winner = res.termReason[0];
      cur.myHp = Number(res?.termInfo?.[0]?.health?.me ?? st.me?.health ?? 0);
      cur.opHp = Number(res?.termInfo?.[0]?.health?.opponent ?? st.opponent?.health ?? 0);
      cur.steps = cur.log.length;
      cur.finalTurn = st.turn;
      out.push(cur);
      cur = null;
    }
    await env.observe();
  }
  return out;
}

const allDiff = [];
let agree = 0;
let total = 0;
const tally = { a4win_a7lose: 0, a4lose_a7win: 0, bothwin: 0, bothlose: 0, other: 0 };

for (const SEED of SEEDS) {
  const g4 = await runArm(SEED, pickA4);
  const g7 = await runArm(SEED, pickA7);
  const n = Math.min(g4.length, g7.length);
  if (g4.length !== g7.length) console.log(`  [告警] seed ${SEED}：A4 跑出 ${g4.length} 局、A7 跑出 ${g7.length} 局，只比较前 ${n} 局`);
  for (let k = 0; k < n; k += 1) {
    const a = g4[k];
    const b = g7[k];
    total += 1;
    const openingSame = JSON.stringify(a.opening) === JSON.stringify(b.opening);
    if (a.winner === b.winner) agree += 1;
    let tag;
    if (a.winner === 'me' && b.winner === 'opponent') { tag = 'A4赢/A7输'; tally.a4win_a7lose += 1; }
    else if (a.winner === 'opponent' && b.winner === 'me') { tag = 'A4输/A7赢'; tally.a4lose_a7win += 1; }
    else if (a.winner === 'me' && b.winner === 'me') { tag = '都赢'; tally.bothwin += 1; }
    else if (a.winner === 'opponent' && b.winner === 'opponent') { tag = '都输'; tally.bothlose += 1; }
    else { tag = `其它(${a.winner}/${b.winner})`; tally.other += 1; }
    if (tag === 'A4赢/A7输' || tag === 'A4输/A7赢') {
      allDiff.push({
        seed: SEED,
        k,
        tag,
        openingSame,
        a4: { winner: a.winner, myHp: a.myHp, opHp: a.opHp, steps: a.steps, finalTurn: a.finalTurn },
        a7: { winner: b.winner, myHp: b.myHp, opHp: b.opHp, steps: b.steps, finalTurn: b.finalTurn },
        a4log: a.log,
        a7log: b.log,
      });
    }
  }
}

console.log(`\n=== 逐局配对（${SEEDS.length} seed × ${GAMES} 局 = ${total} 局）===`);
console.log(`胜负一致 ${agree}/${total}（${((agree / total) * 100).toFixed(1)}%）⇒ 差异局 ${total - agree} 局`);
console.log(`  A4赢/A7输 ${tally.a4win_a7lose} ｜ A4输/A7赢 ${tally.a4lose_a7win} ｜ 都赢 ${tally.bothwin} ｜ 都输 ${tally.bothlose} ｜ 其它 ${tally.other}`);
const badPair = allDiff.filter((d) => !d.openingSame).length;
console.log(`配对校验：${allDiff.length} 个差异局里起始手牌不一致的有 ${badPair} 个${badPair ? '（配对失效，结果不可信）' : '（全部一致 ✓）'}`);
console.log(`A7：决策 ${a7Stat.calls} 次，回落 A4 ${a7Stat.fallback} 次`);

// 把一份 log 按我方回合分组（我方回合的 turn 通常是 4,6,8…：双方交替计一回合）
const groupByTurn = (log) => {
  const m = new Map();
  for (const e of log) {
    if (!m.has(e.turn)) m.set(e.turn, { start: e, acts: [] });
    m.get(e.turn).acts.push(e.act);
  }
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([turn, v], i) => ({ turn, idx: i + 1, ...v }));
};

const show = allDiff.filter((d) => d.tag === 'A4赢/A7输').slice(0, MAX_REPLAYS);
for (const d of show) {
  console.log(`\n════════ seed ${d.seed} 局#${d.k}｜A4赢(${d.a4.myHp}v${d.a4.opHp}, ${d.a4.steps}步, 终T${d.a4.finalTurn}) / A7输(${d.a7.myHp}v${d.a7.opHp}, ${d.a7.steps}步, 终T${d.a7.finalTurn}) ════════`);
  const g4 = groupByTurn(d.a4log);
  const g7 = groupByTurn(d.a7log);
  const turns = [...new Set([...g4.map((g) => g.turn), ...g7.map((g) => g.turn)])].sort((a, b) => a - b);
  for (const t of turns) {
    const a = g4.find((g) => g.turn === t);
    const b = g7.find((g) => g.turn === t);
    const s = a?.start ?? b?.start;
    const same = a && b && JSON.stringify(a.acts) === JSON.stringify(b.acts);
    console.log(`  第${a?.idx ?? b?.idx}回合(T${t}) 起手：我${s.myHp}血 PP${s.pp} 场[${s.myBoard}]｜敌${s.opHp}血 场[${s.opBoard}]｜手牌[${s.hand}]`);
    if (same) { console.log('     ✓ 两臂走法完全相同'); continue; }
    if (a) console.log(`     A4: ${a.acts.join(' → ')}`);
    if (b) console.log(`     A7: ${b.acts.join(' → ')}`);
  }
}

try {
  writeFileSync(OUT, JSON.stringify(allDiff, null, 1), 'utf8');
  console.log(`\n差异局回放已写入 ${OUT}（${allDiff.length} 局）`);
} catch (e) {
  console.log(`\n写 ${OUT} 失败：${e?.message ?? e}`);
}
