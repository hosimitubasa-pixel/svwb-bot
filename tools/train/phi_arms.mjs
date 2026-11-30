// Φ 特征消融：给评估函数补「手牌项」到底值多少分。
//
// 背景：rollout 一路（A3 d=5 / A4 d=12 / A5 / A6）全部停在 67.7~69.7%，彼此在
// 1σ 内 —— 同一套 Φ 下加深搜索已经没有收益。而 Φ 有一个结构性洞：**完全不含
// 手牌**。打出一张牌，Φ 只看见场面涨、看不见手牌掉，于是 rollout 在结构上永远
// 不会为了留牌而收手。本脚本就测这一项。
//
// 单变量设计：
//   Φ_w(s) = Φ(s) + w · handValue(me.hand)      （handValue = Σ 单张粗估值）
//   w = 0 时必须**逐位复现** A4（69.1%）——这是默认路径没被改坏的唯一证据。
//
// 对手池化：所有既有数字（69.1% / 53.8% / 48.9%）都是对 A0（heuristic）一个
// 对手打出来的，那是「对 A0 的胜率」，不是强度。这里每个 w 档都同时对
//   heuristic   —— A0，与历史数字可比
//   search      —— A1，1-ply，比 A0 强约 5pp，用来检验增益是不是只对 A0 成立
// 打一轮。池化不额外花钱：总量不变，只是把同样的局数拆给两个对手。
//
// 配对口径与 search_arms.mjs 完全一致：同 seed / 同 K / 同卡组池 / 镜像 /
// 两座位各半。同一 w 档在不同对手之间**不配对**（对手不同就是不同的对局），
// 所以只在「同一对手的 w 档之间」比差值。
//
// 用法：
//   node tools/train/phi_arms.mjs --w-hand 0,0.3,0.6,0.9,1.2 --games 2000
//   node tools/train/phi_arms.mjs --w-hand 0,0.6 --games 200 --k 8 --opponents heuristic

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

const GAMES = Number(arg('--games', 2000));
const K = Number(arg('--k', 16));
const SEED = Number(arg('--seed', 20260101));
const STEPS = Number(arg('--steps', 12));
const INNER_HAND = Number(arg('--inner-hand', 0));
const DECK_POOL = sarg('--deck-pool', 'first');
const OPP_ARG = sarg('--opponents', 'heuristic,search');
const W_ARG = sarg('--w-hand', '0,0.3,0.6,0.9,1.2');

for (const [k, v] of [
  ['--games', GAMES],
  ['--k', K],
  ['--steps', STEPS],
]) {
  if (!Number.isFinite(v) || v <= 0) {
    process.stderr.write(`${k} 必须是正整数（收到 ${arg(k, '')}）\n`);
    process.exit(4);
  }
}
if (!Number.isFinite(INNER_HAND)) {
  process.stderr.write(`--inner-hand 必须是有限数（收到 ${arg('--inner-hand', '')}）\n`);
  process.exit(4);
}

const ws = W_ARG.split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map(Number);
if (ws.length === 0 || ws.some((w) => !Number.isFinite(w) || w < 0)) {
  process.stderr.write(`--w-hand 需为逗号分隔的非负数（收到 "${W_ARG}"）\n`);
  process.exit(4);
}

const OPPONENTS = {
  heuristic: { label: 'A0 heuristic', mode: 'heuristic' },
  search: { label: 'A1 search 1-ply', mode: 'search' },
};
const opponents = OPP_ARG.split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const badOpp = opponents.filter((o) => !OPPONENTS[o]);
if (badOpp.length) {
  process.stderr.write(`未知 --opponents ${badOpp.join(',')}（可选 heuristic|search）\n`);
  process.exit(4);
}

// 卡组/卡库不匹配的告警会刷屏，吞掉但留计数（与 search_arms.mjs 同做法）
const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];
const loadMs = performance.now() - t0;

const endTurnName =
  Object.entries(ruleset?.raw?.actionTypes ?? {}).find(([k, v]) => !k.startsWith('_') && v?.alwaysLegal)?.[0] ??
  'END_TURN';

/** 对手座位。每个对手一局一套，同一个 w 档扫描过程中对手逐局固定，保证可配对。 */
const baseDeciderOf = (mode) => (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, mode);
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

/** 跑一个 (对手, w) 格子。 */
async function runCell(oppKey, baseDecider, w) {
  const opts = { steps: STEPS, handWeight: w };
  if (INNER_HAND !== 0) opts.innerHandWeight = INNER_HAND;

  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool,
    cardIdx,
    numEnvs: K,
    seed: SEED,
    maxTurns: 40,
    opponentDecider: baseDecider,
    seatMode: 'alternate',
    deckMode: 'mirror',
  });

  const tally = { me: 0, opponent: 0, draw: 0, bad: 0, endTurn: 0, decisions: 0 };
  const badNotes = [];
  let stepsTaken = 0;
  const t = performance.now();
  const guard = Math.ceil((GAMES * 400) / K) + 1000;

  for (let s = 0; s < guard; s += 1) {
    if (env.stats.episodes >= GAMES) break;
    await env.observe();
    const choice = new Int32Array(K);
    for (let i = 0; i < K; i += 1) {
      const acts = env.actions[i];
      if (!acts || acts.length === 0) {
        choice[i] = -1;
        continue;
      }
      choice[i] = argmaxIndex(scoreCandidatesRollout(env.stateAt[i], ruleset, opts).scores);
      if (choice[i] < 0 || choice[i] >= acts.length) choice[i] = acts.length - 1;
      tally.decisions += 1;
      // 「多早收手」是手牌项最直接的行为指纹：w 太大时策略会变成「宁可不打牌」，
      // 表现就是 END_TURN 占比飙升 + 平局率飙升（打不死人，拖到 maxTurns）。
      if (acts[choice[i]]?.type === endTurnName) tally.endTurn += 1;
    }
    const { termReason } = await env.step(choice);
    stepsTaken += K;
    for (const r of termReason) {
      if (r === null) continue;
      if (r === 'me') tally.me += 1;
      else if (r === 'opponent') tally.opponent += 1;
      else if (r === 'draw') tally.draw += 1;
      else {
        tally.bad += 1;
        if (badNotes.length < 5) badNotes.push(String(r));
      }
    }
  }

  const ms = performance.now() - t;
  const decided = tally.me + tally.opponent;
  // 注意计数口径：`decided` 只含分胜负的局（平局与异常都排除在胜率分母外），
  // 而 `games` 含全部。写错任何一个都会让胜率/平局率互相矛盾。
  const games = tally.me + tally.opponent + tally.draw + tally.bad;
  return {
    oppKey,
    w,
    ...tally,
    decided,
    games,
    winRate: decided > 0 ? tally.me / decided : NaN,
    drawRate: games > 0 ? tally.draw / games : NaN,
    endTurnRate: tally.decisions > 0 ? tally.endTurn / tally.decisions : NaN,
    stepsTaken,
    ms,
    badNotes,
  };
}

const miss = ws.includes(0) ? '' : '（未含 w=0，无法自检默认路径）';
console.log(`\n=== Φ 手牌项消融（配对：同 seed / 同卡组池 / 镜像 / 两座位各半） ===`);
console.log(
  `种子 ${SEED}，K=${K}，每格 ${GAMES} 局，卡组池 ${deckPool.length} 套（--deck-pool ${DECK_POOL}），` +
    `rollout d=${STEPS}，内层手牌项 ${INNER_HAND}${miss}`,
);
console.log(`w 档 ${ws.join(' / ')}，对手 ${opponents.join(' + ')}，加载 ${loadMs.toFixed(0)} ms\n`);

const results = [];
for (const oppKey of opponents) {
  const baseDecider = baseDeciderOf(OPPONENTS[oppKey].mode);
  console.log(`--- 对手 ${OPPONENTS[oppKey].label} ---`);
  const cells = [];
  for (const w of ws) {
    const r = await runCell(oppKey, baseDecider, w);
    cells.push(r);
    results.push(r);
    const wr = Number.isFinite(r.winRate) ? (r.winRate * 100).toFixed(1) + '%' : '—';
    const dr = Number.isFinite(r.drawRate) ? (r.drawRate * 100).toFixed(1) + '%' : '—';
    const er = Number.isFinite(r.endTurnRate) ? (r.endTurnRate * 100).toFixed(1) + '%' : '—';
    console.log(
      `  w=${String(r.w).padEnd(5)} 胜率 ${wr.padStart(6)}  （${r.me}胜 ${r.opponent}负 ${r.draw}平` +
        `${r.bad ? ` ${r.bad}异常` : ''}）  平局率 ${dr.padStart(6)}  END_TURN 占比 ${er.padStart(6)}  ` +
        `${(r.ms / 1000).toFixed(1)} s  ${((r.stepsTaken / r.ms) * 1000).toFixed(0)} 步/秒`,
    );
    if (r.badNotes.length) console.log(`    ⚠️ 异常终止：${r.badNotes.join(' | ')}`);
  }
  const base = cells.find((c) => c.w === 0);
  if (base && Number.isFinite(base.winRate)) {
    const lines = cells
      .filter((c) => c.w !== 0 && Number.isFinite(c.winRate))
      .map((c) => {
        const d = (c.winRate - base.winRate) * 100;
        return `w=${c.w}: ${d >= 0 ? '+' : ''}${d.toFixed(1)} pp`;
      });
    if (lines.length) console.log(`  相对 w=0：${lines.join('   ')}`);
  }
  // 粗略 95% 区间（未配对，n=decided）：±1.96·sqrt(p(1-p)/n)
  const p = cells.map((c) => c.winRate).filter(Number.isFinite);
  if (p.length) {
    const mean = p.reduce((a, b) => a + b, 0) / p.length;
    const n = cells[0].decided || GAMES;
    const se = Math.sqrt((mean * (1 - mean)) / Math.max(1, n)) * 100;
    console.log(`  参考：单格标准误 ≈ ${se.toFixed(2)} pp（n=${n}），Δ 需 >${(2 * se).toFixed(1)} pp 才算过噪\n`);
  }
}

// 自检：w=0 + heuristic 必须落在 A4 的历史区间（69.1% ± 数 pp），否则说明这次改动
// 动了默认路径，或者 runner 口径漂了，本轮所有数字都不能用。
const selfCheck = results.find((r) => r.oppKey === 'heuristic' && r.w === 0);
if (selfCheck) {
  const wr = selfCheck.winRate * 100;
  const ok = wr > 66 && wr < 72;
  console.log(
    `自检（w=0 / 对手 A0）: ${wr.toFixed(1)}%（历史 A4 = 69.1%，同 seed 同配对应逐位一致）` +
      (ok ? ' ✅ 通过' : ' ❌ 偏离历史区间 [66,72]，本轮结果不可比'),
  );
}
console.log('');
