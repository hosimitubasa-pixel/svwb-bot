// 【诊断】回合末/回合中，我方护符格到底被哪些卡占用？按卡名拆开。
//
// 前置结论（tmp_field_probe）：t15 场格 4.67/5，其中护符 3.83、随从 0.83。
// 且 3.83 = 在场证物 1.83 + 非证物护符 2.00。
// 用户判断「这套卡组的护符最多 2 格」⇒ 需要看清 2.00 格是炼金炉（牌组 3 张）还是
// 大地之魔片（土印载体重建）。二者语义完全不同：
//   · 炼金炉 = 玩家主动打出的真护符，占格是构筑决定的，不是缺陷；
//   · 大地之魔片 = 场上无土印载体时由「土之印+N」自动生成的 token，
//     若它与炼金炉并存，说明 stack 没堆到炼金炉上（规则说应该堆上去）。
// 故本探针必须按 (cardId, name, stack) 三元组统计，并单独报告并存帧。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
};

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const deckLib = loadDecks();
const deck = deckLib.decks[63];

const GAMES = Number(arg('--games', 8)) || 8;
const SEEDS = String(arg('--seeds', '20260101,20260102')).split(',').map((s) => s.trim());
const CAP = RULESET.boardMax ?? RULESET.raw?.board?.max ?? 5;

const W = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const LEAF = { weights: W, keywords: KEYWORD_VALUE };
const A4_OPTS = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KEY_CARDS }, null);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, LEAF) + 1 * v;
  },
};
const OPP_OPTS = { keywords: KEYWORD_VALUE };
const oppDecider = (st) => {
  const { actions, scores } = scoreCandidates(st, RULESET, 'heuristic', OPP_OPTS);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const FURNACE = '10031210';  // 魔女的炼金炉（真护符，牌组 3 张，带土之印）
const SHARD = '90031210';    // 大地之魔片（土印载体 token）
const EVID = '90001210';     // 神域的物证（证据 token）

const nameOf = (a) => {
  const id = String(a?.cardId ?? '');
  if (id === FURNACE) return '炼金炉';
  if (id === SHARD) return '大地之魔片';
  if (id === EVID) return '证物';
  return String(a?.name ?? id ?? '?');
};

// 每条记录是一个我方回合的帧：{turn, amulets:[{n,s}], followers}
const frames = [];
// 证物滞留期追踪：投影不带 uid，故用「数量差 + FIFO 队列」近似。
// 证物彼此同质（都是 1 费抽 1 腾 1 格），FIFO 与真实启动顺序的偏差不影响结论量级。
const evLife = [];          // 每张证物的滞留回合数
const evHist = new Map();   // 决策点上「在场证物数」的直方图
let actEv = 0;              // 我实际执行的「启动证物」次数
const actTypes = new Map(); // 我执行的每类动作次数
const TRACE = process.argv.includes('--trace');
const trace = [];           // 逐帧证物数轨迹（诊断用）
const actByBucket = new Map(); // 回合段 -> 启动次数（按被启动的护符拆）

for (const seed of SEEDS) {
  for (let gi = 0; gi < GAMES; gi += 1) {
    const ad = createMockAdapter({
      ruleset: RULESET, cards: lib, decks: [deck, deck],
      seed: (((Number(seed) >>> 0) * 7919) + gi * 104729 + 13) >>> 0, gameId: `amx-${seed}-${gi}`,
      maxTurns: 40, opponentDecider: oppDecider,
    });
    let guard = 0;
    let lastTurn = -1;
    const evQ = [];   // 本局在场证物的入场回合队列（FIFO）
    while (!ad.isOver() && guard < 400) {
      guard += 1;
      const st = await ad.readState();
      if (!st || st.activePlayer !== 'me') break;
      // 每回合只记第一帧（回合起手），避免同一回合内重复计入
      if (st.turn !== lastTurn) {
        lastTurn = st.turn;
        const am = st.me.amulets ?? [];
        frames.push({
          turn: Number(st.turn) || 0,
          amulets: am.map((a) => ({ n: nameOf(a), s: Number(a?.stack) || 0 })),
          followers: (st.me.board ?? []).length,
          ev: am.filter((a) => String(a?.cardId ?? '') === EVID).length,
        });
        // 证物滞留记账：数量差 + FIFO
      }
      {
        const am2 = st.me.amulets ?? [];
        const nEv = am2.filter((a) => String(a?.cardId ?? '') === EVID).length;
        evHist.set(nEv, (evHist.get(nEv) ?? 0) + 1);
        const prev = evQ.length;
        if (nEv > prev) {
          for (let i = 0; i < nEv - prev; i += 1) evQ.push(Number(st.turn) || 0);
        } else if (nEv < prev) {
          for (let i = 0; i < prev - nEv; i += 1) evLife.push((Number(st.turn) || 0) - evQ.shift());
        }
        if (TRACE && trace.length < 60) trace.push({ turn: Number(st.turn) || 0, nEv, q: evQ.length, evLife: evLife.length });
      }
      const { actions, scores } = scoreCandidatesRollout(st, RULESET, A4_OPTS);
      const pick = actions?.[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      // 统计：我实际执行的「启动证物」次数，以及它对在场证物数的影响
      if (String(pick.type) === 'ACTIVATE' && String(pick.cardId ?? '') === EVID) actEv += 1;
      if (String(pick.type) === 'ACTIVATE') {
        const turnNow = Number(st.turn) || 0;
        const bk = turnNow <= 7 ? 't1-7' : turnNow <= 11 ? 't8-11' : turnNow <= 14 ? 't12-14' : 't15+';
        const bb = actByBucket.get(bk) ?? { ev: 0, furnace: 0, other: 0, frames: 0 };
        if (String(pick.cardId ?? '') === EVID) bb.ev += 1;
        else if (String(pick.cardId ?? '') === FURNACE) bb.furnace += 1;
        else bb.other += 1;
        actByBucket.set(bk, bb);
      }
      actTypes.set(String(pick.type), (actTypes.get(String(pick.type)) ?? 0) + 1);
      const r = await ad.doAction(pick);
      if (!r?.ok) break;
    }
  }
  console.log(`  seed ${seed} 完成（帧 ${frames.length}）`);
}

const bucketOf = (t) => (t <= 7 ? 't1-7' : t <= 11 ? 't8-11' : t <= 14 ? 't12-14' : 't15+');
const buckets = new Map();
for (const f of frames) {
  const k = bucketOf(f.turn);
  const b = buckets.get(k) ?? { n: 0, slots: 0, cap: 0, byName: new Map(), stackSum: 0, stackN: 0, dualCarrier: 0, evSum: 0 };
  b.n += 1;
  const total = f.amulets.length + f.followers;
  b.slots += total;
  b.cap += CAP;
  b.evSum += f.ev;
  const carriers = f.amulets.filter((a) => a.n === '炼金炉' || a.n === '大地之魔片');
  // 「载体并存」：土之印载体 ≥2 张 ⇒ stack 没堆到同一张上
  if (carriers.length >= 2) b.dualCarrier += 1;
  for (const a of f.amulets) {
    b.byName.set(a.n, (b.byName.get(a.n) ?? 0) + 1);
    if (a.n === '炼金炉' || a.n === '大地之魔片') {
      b.stackSum += a.s;
      b.stackN += 1;
    }
  }
  buckets.set(k, b);
}

console.log(`\n=== 我方回合起手的护符构成（${frames.length} 帧 / 顶格 ${CAP}）===`);
console.log('回合段   帧数  平均场格  随从   护符   平均土印stack  载体并存率');
for (const k of ['t1-7', 't8-11', 't12-14', 't15+']) {
  const b = buckets.get(k);
  if (!b || b.n === 0) continue;
  const amu = [...b.byName.values()].reduce((s, v) => s + v, 0) / b.n;
  const fol = (b.slots - [...b.byName.values()].reduce((s, v) => s + v, 0)) / b.n;
  const stk = b.stackN > 0 ? (b.stackSum / b.stackN).toFixed(2) : '-';
  console.log(
    `${k.padEnd(8)} ${String(b.n).padStart(4)}  ${(b.slots / b.n).toFixed(2).padStart(7)}  ${fol.toFixed(2).padStart(5)}  ${amu.toFixed(2).padStart(5)}  ${String(stk).padStart(12)}  ${((b.dualCarrier / b.n) * 100).toFixed(1)}%`,
  );
}

console.log('\n=== 护符按卡名拆（每帧平均张数）===');
const allNames = new Set();
for (const b of buckets.values()) for (const n of b.byName.keys()) allNames.add(n);
const order = [...new Set(['炼金炉', '大地之魔片', '证物', ...allNames])];
console.log(`回合段   ${order.map((n) => n.padStart(10)).join('')}`);
for (const k of ['t1-7', 't8-11', 't12-14', 't15+']) {
  const b = buckets.get(k);
  if (!b || b.n === 0) continue;
  const cells = order.map((n) => ((b.byName.get(n) ?? 0) / b.n).toFixed(2).padStart(10));
  console.log(`${k.padEnd(8)} ${cells.join('')}`);
}

// ---- 证物滞留期 ----
if (evLife.length > 0) {
  const sorted = [...evLife].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const hist = new Map();
  for (const v of evLife) hist.set(v, (hist.get(v) ?? 0) + 1);
  console.log(`\n=== 证物在场滞留（${evLife.length} 张观测到离场）===`);
  console.log(`  平均 ${(evLife.reduce((s, v) => s + v, 0) / evLife.length).toFixed(2)} 回合，中位 ${med}`);
  for (const v of [...hist.keys()].sort((a, b) => a - b)) {
    console.log(`    ${String(v).padStart(2)} 回合  ${String(hist.get(v)).padStart(4)} 张  ${((hist.get(v) / evLife.length) * 100).toFixed(1)}%`);
  }
} else {
  console.log('\n=== 证物滞留 === 未观测到证物离场');
}
console.log('\n=== 决策点上的「在场证物数」直方图 ===');
const evTotal = [...evHist.values()].reduce((s, v) => s + v, 0);
for (const k of [...evHist.keys()].sort((a, b) => a - b)) {
  console.log(`  ${String(k).padStart(2)} 张  ${String(evHist.get(k)).padStart(5)} 帧  ${((evHist.get(k) / evTotal) * 100).toFixed(1)}%`);
}
console.log(`\n我执行的「启动证物」次数 = ${actEv}`);
console.log('\n=== 启动按回合段拆（次数 / 该段我方回合帧）===');
console.log('回合段      证物   炼金炉   其它   帧数   证物/帧');
for (const k of ['t1-7', 't8-11', 't12-14', 't15+']) {
  const b = actByBucket.get(k) ?? { ev: 0, furnace: 0, other: 0 };
  const fr = buckets.get(k)?.n ?? 0;
  console.log(`${k.padEnd(8)} ${String(b.ev).padStart(5)} ${String(b.furnace).padStart(7)} ${String(b.other).padStart(6)} ${String(fr).padStart(6)} ${(fr ? (b.ev / fr) : 0).toFixed(2).padStart(9)}`);
}
if (TRACE) {
  console.log('\n=== 逐帧证物轨迹（turn / 在场证物 / 队列 / 已结算滞留）===');
  for (const t of trace) console.log(`  t${String(t.turn).padStart(2)}  nEv=${t.nEv}  q=${t.q}  life=${t.evLife}`);
}
console.log('我执行的动作类型分布：');
for (const [k, v] of [...actTypes.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(v).padStart(4)}  ${k}`);
}

console.log('\n注：「载体并存率」= 场上同时有 ≥2 张土之印载体(炼金炉/大地之魔片)的帧占比。');
console.log('    按规则「土之印+N」应堆到已存在的载体上，若该比例高说明在重复新建载体。');
