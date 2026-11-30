// 探针：手工 Φ(s) 对「最终胜负」的 AUROC 到底是多少。
//
// 为什么测这个：有人提出「自博弈 + 终局胜负当标签，对 Φ 的系数做逻辑回归，
// 迭代几轮」。这条路的前提是——**Φ 的分数里真的有胜负信息**。这个量此前
// 从没测过：M4 那次 gate 测的是**神经网络的 win head**（输入是 BC 编码），
// AUC≈0.50，但那和手工 Φ 是两回事，不能混为一谈。
//
//   AUC ≈ 0.50   → 局面分数与胜负无关，拟合 12 个系数只是在拟合噪声，路死。
//   AUC 明显 >0.5 → 信息在特征里，问题只在目标函数（log loss 不是决策质量）
//                   与权重取值，路可走。
//
// 口径要点（每条都是踩过的坑）：
//
//  1) **视角天然统一**。`mock-game.readState()` 只在「轮到我方」时返回值
//     （对手的整回合在 END_TURN 内部一口气跑完），所以 env.stateAt 里全是
//     mySeat 视角的局面，标签统一为「mySeat 最终是否获胜」，不需要按行动方翻转。
//
//  2) **局内样本强相关**。同一局的几十步共享同一个标签，所以
//     「4 万样本」是假象，有效样本量≈局数。SE 按局数算，别信步数。
//
//  3) **必须按回合分层**。第 13 回合血量 5 vs 20 的局面几乎必输，
//     整体 AUC 会被这类局面抬高，而那份「预测力」对早盘决策毫无用处。
//     分层才是有用的口径；全局数字只作参考。
//
//  4) 对照组：单独测 hpDiff / boardDiff / handDiff / ppDiff。若 Φ 的 AUC
//     不比 hpDiff 高多少，说明场面项几乎没带来额外的胜负信息。
//
// 用法：
//   node tools/_probe-phi-auc.mjs --games 2000 --k 16
//   node tools/_probe-phi-auc.mjs --games 600 --k 16 --policy a0 --deck-pool all

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { buildCardIndex } from '../src/train/obs.js';
import { VectorEnv } from '../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../src/decide/search.js';
import { scoreCandidatesRollout } from '../src/decide/rollout.js';
import { positionValue, boardValue, TUNED_VALUE } from '../src/decide/heuristic.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

const GAMES = Number(arg('--games', 2000));
const K = Number(arg('--k', 16));
const SEED = Number(arg('--seed', 20260101));
const DECK_POOL = sarg('--deck-pool', 'first');
const POLICY = sarg('--policy', 'a4');

if (!Number.isFinite(GAMES) || GAMES <= 0) {
  process.stderr.write(`--games 必须是正整数（收到 ${arg('--games', '')}）\n`);
  process.exit(4);
}
if (!Number.isFinite(K) || K <= 0) {
  process.stderr.write(`--k 必须是正整数（收到 ${arg('--k', '')}）\n`);
  process.exit(4);
}
if (POLICY !== 'a0' && POLICY !== 'a4') {
  process.stderr.write(`未知 --policy ${POLICY}（可选 a0|a4）\n`);
  process.exit(4);
}
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}

// 卡组/卡库不匹配的告警会刷屏，吞掉但留计数（与其它 runner 同做法）
const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];

const STEPS = 12;
/** 自博弈双方用同一个策略：数据分布 = 这个策略自己打出来的局面分布。 */
const oppDecider = (state, rs) => {
  if (POLICY === 'a0') {
    const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  }
  const { actions, scores } = scoreCandidatesRollout(state, rs, { steps: STEPS });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

/** 一帧局面的特征快照。全部是「越大越对我好」的方向。 */
function snapshot(st) {
  const me = st?.me ?? {};
  const op = st?.opponent ?? {};
  const alive = (b) => (Array.isArray(b) ? b.filter((u) => (u?.health ?? 0) > 0) : []);
  const myHp = Number(me.health ?? 0);
  const oppHp = Number(op.health ?? 0);
  // Φ 的两大块拆开记录，好离线重组任意权重（见下面的 λ 扫描）：
  //   场面块 = boardValue(me) − boardValue(opp)·oppUnitDiscount   （unitWeight=1.0）
  //   血量块 = −oppHp·faceDamage − myHp·selfDamage                （tuned 的 face=1.35）
  // λ=1 时 score = 场面块 + 血量块 就等于 tuned 表的 Φ，可作自检。
  const boardTerm =
    boardValue(alive(me.board)) - boardValue(alive(op.board)) * TUNED_VALUE.oppUnitDiscount;
  const hpTerm = -(oppHp * TUNED_VALUE.faceDamage) - myHp * TUNED_VALUE.selfDamage;
  return {
    turn: st?.turn ?? 0,
    phiDefault: positionValue(st),
    phiTuned: positionValue(st, { weights: TUNED_VALUE }),
    boardTerm,
    hpTerm,
    hpDiff: myHp - oppHp,
    boardDiff: boardValue(alive(me.board)) - boardValue(alive(op.board)),
    handDiff: (me.handCount ?? 0) - (op.handCount ?? 0),
    ppDiff: (me.resource ?? 0) - (op.resource ?? 0),
  };
}

// ── AUROC（Mann-Whitney，并列取平均秩）──────────────────────────────
// 并列必须处理：Φ 的分数在大量局面上完全相同（同一场面只有血量微差），
// 不当并列算会让 AUC 虚高或虚低。
function aucOf(score, label, n) {
  if (n <= 0) return NaN;
  let n1 = 0;
  for (let i = 0; i < n; i += 1) if (label[i] === 1) n1 += 1;
  const n0 = n - n1;
  if (!n1 || !n0) return NaN;
  const idx = new Array(n);
  for (let i = 0; i < n; i += 1) idx[i] = i;
  idx.sort((a, b) => score[a] - score[b]);
  let rankSum = 0;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && score[idx[j + 1]] === score[idx[i]]) j += 1;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) if (label[idx[k]] === 1) rankSum += avgRank;
    i = j + 1;
  }
  return (rankSum - (n1 * (n1 + 1)) / 2) / (n1 * n0);
}

/**
 * 保守 SE：把有效样本量按**局数**计，而不是按步数。
 * Hanley-McNeil 在 n1=n0=nEff/2 下的闭式值——比真实值大，宁可保守。
 */
function aucSe(a, gamesWithLabel) {
  if (!Number.isFinite(a)) return NaN;
  const nEff = Math.max(2, gamesWithLabel);
  const n1 = nEff / 2;
  const q1 = a / (2 - a);
  const q2 = (2 * a * a) / (1 + a);
  const v = (a * (1 - a) + (n1 - 1) * (q1 - a * a) + (n1 - 1) * (q2 - a * a)) / (n1 * n1);
  return Math.sqrt(Math.max(0, v));
}

// ── 采集 ──────────────────────────────────────────────────────────
const env = new VectorEnv({
  ruleset,
  cards,
  deckPool,
  cardIdx,
  numEnvs: K,
  seed: SEED,
  maxTurns: 40,
  opponentDecider: oppDecider,
  seatMode: 'alternate',
  deckMode: 'mirror',
});

const FEATS = ['phiDefault', 'phiTuned', 'hpDiff', 'boardDiff', 'handDiff', 'ppDiff'];
const rows = [];
const pending = Array.from({ length: K }, () => []);
let played = 0;
let gameWin = 0;
let gameLoss = 0;
let draws = 0;
let bad = 0;
const t0 = performance.now();

while (played < GAMES) {
  await env.observe();
  const choice = new Int32Array(K);
  for (let i = 0; i < K; i += 1) {
    const st = env.stateAt[i];
    pending[i].push(snapshot(st));
    if (POLICY === 'a0') {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
      choice[i] = argmaxIndex(scores);
    } else {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, { steps: STEPS });
      choice[i] = argmaxIndex(scores);
    }
    if (choice[i] < 0) choice[i] = 0;
  }
  const { dones, termReason } = await env.step(choice);
  for (let i = 0; i < K; i += 1) {
    if (!dones[i]) continue;
    const tr = termReason[i];
    const y = tr === 'me' ? 1 : tr === 'opponent' ? 0 : null;
    if (y === null) {
      if (tr === 'draw') draws += 1;
      else bad += 1;
    } else {
      for (const s of pending[i]) {
        s.y = y;
        rows.push(s);
      }
      played += 1;
      if (y === 1) gameWin += 1;
      else gameLoss += 1;
    }
    pending[i] = [];
  }
}
const secs = (performance.now() - t0) / 1000;

// ── 报告 ──────────────────────────────────────────────────────────
const out = [];
const P = (s) => out.push(s);
P(`自博弈策略 ${POLICY}（d=${STEPS}）  卡组池 ${DECK_POOL}  种子 ${SEED}`);
P(
  `完成 ${played} 局（胜 ${gameWin} / 负 ${gameLoss} / 平 ${draws} / 异常 ${bad}）` +
    `  样本 ${rows.length} 步  用时 ${secs.toFixed(0)} s`,
);
P('');

// 全局
const nAll = rows.length;
const yAll = Uint8Array.from(rows, (r) => r.y);
P('特征            整体AUC   保守SE    （n 步 = ' + nAll + '，有效 n 局 = ' + played + '）');
for (const f of FEATS) {
  const sc = Float64Array.from(rows, (r) => r[f]);
  const a = aucOf(sc, yAll, nAll);
  const se = aucSe(a, played);
  P(`  ${f.padEnd(14)}${a.toFixed(4)}    ±${se.toFixed(4)}`);
}
P('');

// 分层：这里才是可用口径
const BUCKETS = [
  [1, 4],
  [5, 8],
  [9, 12],
  [13, 99],
];
P('按回合分层（同一桶内的局面才可比）：');
P('  回合      步数      phiDefault  phiTuned   hpDiff     boardDiff');
for (const [lo, hi] of BUCKETS) {
  const sub = rows.filter((r) => r.turn >= lo && r.turn <= hi);
  if (!sub.length) continue;
  const yb = Uint8Array.from(sub, (r) => r.y);
  const cells = ['phiDefault', 'phiTuned', 'hpDiff', 'boardDiff'].map((f) => {
    const sc = Float64Array.from(sub, (r) => r[f]);
    return aucOf(sc, yb, sub.length).toFixed(4);
  });
  const tag = hi > 90 ? `${lo}+` : `${lo}-${hi}`;
  P(`  ${tag.padEnd(9)}${String(sub.length).padStart(7)}    ${cells.join('   ')}`);
}
P('');

// 逐回合 AUC 曲线（只对 phiDefault / hpDiff，步数太少的回合跳过）
P('逐回合（phiDefault / hpDiff，n>=200 才列）：');
const byTurn = new Map();
for (const r of rows) {
  const t = r.turn;
  if (!byTurn.has(t)) byTurn.set(t, []);
  byTurn.get(t).push(r);
}
const turns = [...byTurn.keys()].sort((a, b) => a - b);
for (const t of turns) {
  const sub = byTurn.get(t);
  if (sub.length < 200) continue;
  const yb = Uint8Array.from(sub, (r) => r.y);
  const a1 = aucOf(Float64Array.from(sub, (r) => r.phiDefault), yb, sub.length);
  const a2 = aucOf(Float64Array.from(sub, (r) => r.hpDiff), yb, sub.length);
  P(`  T${String(t).padStart(2)}  n=${String(sub.length).padStart(6)}   ${a1.toFixed(4)}   ${a2.toFixed(4)}`);
}

// ── λ 扫描：场面项系数是不是该随回合下降？────────────────────────────
// score(λ, s) = λ·场面块 + 血量块。AUC 对整体缩放不变 ⇒ 固定血量系数=1，只扫 λ。
// λ=1 复现 tuned 表。若每桶最优 λ 随回合单调下降，就证实「回合越后场面越不值钱」。
// 扫描点非均匀：早盘最优 λ 可能远大于 1（场面在开局是唯一有信息的量），
// 只扫到 2.5 会撞边界，看不出峰值在哪。
const LAMS = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 1.1, 1.2, 1.3, 1.5, 1.75, 2.0, 2.5, 3.0, 4.0, 5.0, 7.0, 10.0];

P('');
P('λ 扫描：score = λ·(场面块) + (血量块)。每桶各自挑最优 λ。');
P('  回合      步数     λ最优   AUC@λ*    AUC@λ=1   hpDiff');
const lamOf = new Map(); // bucketTag -> {lam, auc, n, w}
let wSum = 0;
let wAuc = 0;
for (const [lo, hi] of BUCKETS) {
  const sub = rows.filter((r) => r.turn >= lo && r.turn <= hi);
  if (!sub.length) continue;
  const yb = Uint8Array.from(sub, (r) => r.y);
  const bt = Float64Array.from(sub, (r) => r.boardTerm);
  const ht = Float64Array.from(sub, (r) => r.hpTerm);
  const sc = new Float64Array(sub.length);
  let best = { lam: NaN, auc: -1 };
  let at1 = NaN;
  for (const lam of LAMS) {
    for (let i = 0; i < sub.length; i += 1) sc[i] = lam * bt[i] + ht[i];
    const a = aucOf(sc, yb, sub.length);
    if (lam === 1) at1 = a;
    if (a > best.auc) best = { lam, auc: a };
  }
  const hp = aucOf(Float64Array.from(sub, (r) => r.hpDiff), yb, sub.length);
  const tag = hi > 90 ? `${lo}+` : `${lo}-${hi}`;
  lamOf.set(tag, { ...best, at1, n: sub.length, hp });
  wSum += sub.length;
  wAuc += sub.length * best.auc;
  P(
    `  ${tag.padEnd(9)}${String(sub.length).padStart(7)}` +
      `    ${best.lam.toFixed(2)}    ${best.auc.toFixed(4)}    ${at1.toFixed(4)}    ${hp.toFixed(4)}`,
  );
}

// 加权平均：这才是真正该优化的口径。决策总是在「某一时刻」做的，
// 而且 rollout 的叶节点和 scoreAction 的差分都留在同一回合内，
// 跨回合的分数根本不会被拿来比较 ⇒ 全局 AUC 是误导性的，桶内排序才是目标。
function weightedAuc(pick) {
  let s = 0;
  let w = 0;
  for (const [lo, hi] of BUCKETS) {
    const tag = hi > 90 ? `${lo}+` : `${lo}-${hi}`;
    const rec = lamOf.get(tag);
    if (!rec) continue;
    s += rec.n * pick(rec);
    w += rec.n;
  }
  return w ? s / w : NaN;
}
const wBest = weightedAuc((r) => r.auc);
const wAt1 = weightedAuc((r) => r.at1);
const wHp = weightedAuc((r) => r.hp);
P('');
P(`分桶加权平均 AUC（按步数加权，总步 ${wSum}）：`);
P(`  每桶最优 λ       ${wBest.toFixed(4)}   ← turn-dependent 的上界`);
P(`  λ 恒为 1（现状） ${wAt1.toFixed(4)}   ← 单张常数表能做到的`);
P(`  裸血量差 hpDiff  ${wHp.toFixed(4)}`);

if (warns.length) P(`\n（吞掉 ${warns.length} 条卡组/卡库告警）`);
console.log(out.join('\n'));
