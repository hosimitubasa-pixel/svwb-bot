// 一次性诊断：在**同一批决策点**上导出「手写 Φ」与「网络 obs」，供 Python 侧比 AUC。
//
// 要回答的问题（用户提问）：0.6447 这个 V 的 AUC 没有对照组 —— 手写 Φ 自己是多少？
//   · Φ 的 AUC ≈ 0.70 ⇒ V(0.6447) 是退步，学 V 的方案该否决；
//   · Φ 的 AUC ≈ 0.55 ⇒ V 是大幅提升，「学 V(Φ特征)」有明确空间。
//
// 关键设计：
//   1. 三个 Φ 变体同帧计算，差异只来自权重表（base / tuned / tuned+sg1.5）。
//      phi_tuned 与 phi_tuned_sg 的 AUC 差 = **「土印特征进不进排序」的直接检验**，
//      也就是用户第 2 点「把制胜手段加进评分」是否真有信息量。
//   2. obs 用 `encodeStep` 写成和 Python 侧完全一致的 532 维前段，保证 V 的输入没错位。
//   3. 策略：我方与对手**都用 heuristic argmax**，复刻 0.6447 所在的「教师分布」。
//      换网络自己走就变成学生分布（文档实测那里只有 0.4958），不可比。
//   4. 标签 = 终局 ±1；|r| != 1（判平 / 血量兜底）整局丢弃，与 value_auc.py 口径一致。
//
// 输出（--out 前缀）：
//   <out>.obs.f16    N × OBS_DIM，float16，state 段
//   <out>.meta.f32   N × 5，[phi_base, phi_tuned, phi_tuned_sg, frac, y]
//   <out>.json       元信息
//
// 用法：
//   node tools/train/tmp_auc_phi.mjs --deck-index 63 --games 1000 --k 32

import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { OBS_DIM, CAND_SLOTS, CAND_DIM } from '../../src/train/schema.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { positionValue, VALUE, TUNED_VALUE } from '../../src/decide/heuristic.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const GAMES = Number(arg('--games', 1000));
const K = Number(arg('--k', 32));
const SEED = Number(arg('--seed', 20260101));
const IDX = Number(arg('--deck-index', 63));
const MAX_TURNS = Number(arg('--max-turns', 40));
const OUT = String(arg('--out', 'E:/dswork/cardbot/logs/train/auc_phi_d' + IDX));

if (!Number.isInteger(IDX) || IDX < 0) {
  process.stderr.write(`--deck-index 必须是 0 起的整数\n`);
  process.exit(4);
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const pool = deckLib.decks.slice();
if (IDX >= pool.length) {
  process.stderr.write(`--deck-index ${IDX} 越界（全池 ${pool.length} 套）\n`);
  process.exit(4);
}
const deck = pool[IDX];
const loadMs = performance.now() - t0;

/** 教师：A0 heuristic argmax。我方与对手共用，复刻 0.6447 的教师分布。 */
const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// 三个 Φ 变体：差异只在权重表。
const W_BASE = VALUE;
const W_TUNED = TUNED_VALUE;
const W_SG = { ...TUNED_VALUE, sigilWeight: 1.5 };

const env = new VectorEnv({
  ruleset,
  cards, // 整个卡片库对象（buildPile 要用 cards.byName），不是 cards.cards 数组
  deckPool: [deck],
  cardIdx,
  numEnvs: K,
  seed: SEED,
  maxTurns: MAX_TURNS,
  deckMode: 'mirror', // 同卡组：排除卡组强度差对胜负排序的干扰
  seatMode: 'alternate', // 两座位各半，避免 AUC 混进座位先验
  opponentDecider: heuristicDecider,
});

const STRIDE = OBS_DIM + CAND_SLOTS * CAND_DIM;
// 每局挂一条 pending：done 之前不知道标签，只能先存着（与 value_auc.py 同构）。
const pend = Array.from({ length: K }, () => []);
const obsChunks = [];
const metaChunks = [];
let w = 0;
let l = 0;
let dr = 0; // 丢弃局（判平 / 血量兜底）
let nSample = 0;
let sgDiff = 0; // phi_tuned 与 phi_tuned_sg 数值不同的样本数

// 注意：observe() 必须在**每轮循环开头**调用。放在循环外会让 stateAt/actions/obs
// 停留在上一帧，用过期 state 打分会枚举出资源已不足的动作，执行层一律
// not_enough_resource 拒绝（实测 105 局 104 负、平均 1.5 步/局）。
const guard = Math.ceil((GAMES * 400) / K) + 1000;
for (let s = 0; s < guard && w + l + dr < GAMES; s += 1) {
  await env.observe();
  const obs = env.obs;
  const choice = new Int32Array(K);
  for (let i = 0; i < K; i += 1) {
    const st = env.stateAt[i];
    const acts = env.actions[i];
    if (!st || !acts || acts.length === 0) {
      choice[i] = -1;
      continue;
    }
    const pb = positionValue(st, { weights: W_BASE });
    const pt = positionValue(st, { weights: W_TUNED });
    const ps = positionValue(st, { weights: W_SG });
    if (ps !== pt) sgDiff += 1;
    // obs 是内部缓冲，step 后会被覆写 ⇒ 必须当场拷贝
    const off = i * STRIDE;
    pend[i].push({ x: Float16Array.from(obs.subarray(off, off + OBS_DIM)), pb, pt, ps });
    const { scores } = scoreCandidates(st, ruleset, 'heuristic');
    const a = argmaxIndex(scores);
    choice[i] = Number.isInteger(a) && a >= 0 && a < acts.length ? a : -1;
  }

  const { rewards, dones } = await env.step(choice);
  for (let i = 0; i < K; i += 1) {
    if (!dones[i]) continue;
    const r = Number(rewards[i]);
    const seq = pend[i];
    pend[i] = [];
    if (Math.abs(r) !== 1) {
      dr += 1;
      continue;
    }
    const y = r > 0 ? 1 : 0;
    if (y) w += 1;
    else l += 1;
    const T = seq.length;
    if (T === 0) continue;
    const chunk = new Float16Array(T * OBS_DIM);
    const meta = new Float32Array(T * 5);
    for (let t = 0; t < T; t += 1) {
      const p = seq[t];
      chunk.set(p.x, t * OBS_DIM);
      const mo = t * 5;
      meta[mo] = p.pb;
      meta[mo + 1] = p.pt;
      meta[mo + 2] = p.ps;
      meta[mo + 3] = t / Math.max(1, T - 1);
      meta[mo + 4] = y;
    }
    obsChunks.push(chunk);
    metaChunks.push(meta);
    nSample += T;
  }
}

// 拼接落盘
const obsAll = new Float16Array(nSample * OBS_DIM);
const metaAll = new Float32Array(nSample * 5);
let oo = 0;
for (let c = 0; c < obsChunks.length; c += 1) {
  obsAll.set(obsChunks[c], oo * OBS_DIM);
  metaAll.set(metaChunks[c], oo * 5);
  oo += obsChunks[c].length / OBS_DIM;
}
writeFileSync(`${OUT}.obs.f16`, Buffer.from(obsAll.buffer, obsAll.byteOffset, obsAll.byteLength));
writeFileSync(`${OUT}.meta.f32`, Buffer.from(metaAll.buffer, metaAll.byteOffset, metaAll.byteLength));

const info = {
  deckIndex: IDX,
  deckName: deck?.name ?? null,
  games: w + l,
  win: w,
  loss: l,
  dropped: dr,
  samples: nSample,
  obsDim: OBS_DIM,
  k: K,
  seed: SEED,
  maxTurns: MAX_TURNS,
  policy: 'heuristic-argmax(both)',
  deckMode: 'mirror',
  seatMode: 'alternate',
  sigilChangesSample: sgDiff,
  stats: env.stats,
  warns: warns.slice(0, 5),
  loadMs: Math.round(loadMs),
  totalSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
};
writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 2));

process.stdout.write(
  `[导出] ${OUT}\n  局 ${w + l}（胜 ${w} / 负 ${l} / 丢弃 ${dr}）  样本步 ${nSample}\n` +
    `  sigil 改变数值的样本 ${sgDiff} / ${nSample}（0 说明 state 投影里没有 amulets.stack）\n` +
    `  用时 ${info.totalSec} s（加载 ${info.loadMs} ms）\n`,
);
