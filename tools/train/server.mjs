// 训练服务端：把 VectorEnv 挂在 stdin/stdout 上，给 Python 侧的 PPO 用。
//
// 为什么是二进制帧而不是 JSON：一轮 K=64 要传 64×2064 个 float。
// JSON 序列化这 13 万个数字的耗时比环境本身还长（实测单步成本才 67 µs），
// 直接吃掉 5000 步/s 的目标。二进制 + 一次性 memcpy 没有这个问题。
//
// 协议（全部 little-endian）：
//   帧头: u32 magic(0x52533130 'RS10') | u32 type | u32 payloadLen
//   type=1 RESET  payload: i32 seed, i32 K            → 回 OBS 帧
//   type=2 STEP   payload: i32[K] 候选下标            → 回 OBS 帧
//   type=3 CLOSE  payload: 空                         → 退出
//
// OBS 帧 payload：
//   i32 step | i32 K
//   f32[K*OBS_DIM]              state 段
//   f32[K*CAND_SLOTS*CAND_DIM]  候选段
//   u8 [K*CAND_SLOTS]           mask
//   f32[K]                      reward
//   u8 [K]                      done
//
// 用法：node tools/train/server.mjs [--k 64] [--seed 1]
// 日志一律走 stderr —— stdout 是二进制通道，混进去一个字符就会让帧解析错位。

import { stdin, stdout } from 'node:process';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { OBS_DIM, CAND_SLOTS, CAND_DIM } from '../../src/train/schema.js';

const MAGIC = 0x52533130; // 'RS10'
const T_RESET = 1;
const T_STEP = 2;
const T_CLOSE = 3;

const argv = process.argv.slice(2);
const arg = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const sarg = (k, d) => (argv.includes(k) ? String(argv[argv.indexOf(k) + 1]) : d);
const K = arg('--k', 64);
const SEED = arg('--seed', 1);
const MAX_TURNS = arg('--max-turns', 40);
// 评估用开关（M2）。默认值刻意等于 M1/M3 的历史行为：
//   --opponent builtin  对手是内置假 AI（训练时的老对手）
//   --seat first        我方永远先手
//   --deck mixed        两座位各抽卡组
// 做「学生 vs 教师」胜率评估时改成 --opponent search --seat alternate --deck mirror，
// 座位与卡组都对称，胜率里才只剩策略差。
//   --shaping off       势能型奖励 shaping，off 是历史行为（见 docs/m3-reward-shaping.md）
const OPPONENT = sarg('--opponent', 'builtin');
const SEAT_MODE = sarg('--seat', 'first');
const DECK_MODE = sarg('--deck', 'mixed');
// 卡组池范围。默认 first = M1/M2/M3 的历史行为（每职业只留第一套，全库实为 7 套）。
//   --deck-pool first   每个职业取第一套（历史行为，7 套）
//   --deck-pool all     全库 108 套全部进池（自对弈多样性 / 新弹卡组覆盖）
// 只改「喂给训练的环境分布」，规则与奖励都不动。
const DECK_POOL = sarg('--deck-pool', 'first');
// 势能型奖励 shaping（M3 试验）。默认 off = M1/M2/M3 的历史行为不变。
// gamma 必须与 ppo_train 的 --gamma 一致，否则 γΦ(s')−Φ(s) 的望远镜相消失效。
const SHAPING = sarg('--shaping', 'off');
const SHAPING_GAMMA = Number(sarg('--gamma', '0.99'));

const log = (...a) => process.stderr.write(`[server] ${a.join(' ')}\n`);

// 卡组/卡库不匹配的告警必须吞掉，但它进的是 stderr，不会污染通道；留计数即可
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a.join(' '));

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  log(`未知 --deck-pool ${DECK_POOL}（可选 first|all）`);
  process.exit(4);
}
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];
log(`卡组池 ${deckPool.length} 套（--deck-pool ${DECK_POOL}），卡组模式 ${DECK_MODE}`);

const STATE_DIM = OBS_DIM;
const CAND_TOTAL = CAND_SLOTS * CAND_DIM;

/**
 * 对手座位的决策函数。null = 用内置假 AI（历史行为）。
 *
 * 教师走的是和 bc-gen 完全同一条 `scoreCandidates` + argmax，所以
 * 「学生 vs 教师」这个数字里的教师，与给学生打标签的教师是同一个策略，
 * 只是换了 seed —— 这才对得上 M2 的验收口径。
 */
const opponentDecider = OPPONENT === 'builtin'
  ? null
  : (state, rs) => {
    const { actions, scores } = scoreCandidates(state, rs, OPPONENT === 'search' ? 'search' : 'heuristic');
    const i = argmaxIndex(scores);
    return actions[i] ?? { type: 'END_TURN' };
  };
if (OPPONENT !== 'builtin' && OPPONENT !== 'heuristic' && OPPONENT !== 'search') {
  log(`未知 --opponent ${OPPONENT}（可选 builtin|heuristic|search）`);
  process.exit(4);
}

let env = null;

/** 组一帧 OBS 的 payload。 */
function obsPayload(stepIndex, counts, rewards, dones) {
  const n = 4 + 4;
  const sizeState = K * STATE_DIM * 4;
  const sizeCand = K * CAND_TOTAL * 4;
  const sizeMask = K * CAND_SLOTS;
  const sizeR = K * 4;
  const sizeD = K;
  const total = n + sizeState + sizeCand + sizeMask + sizeR + sizeD;
  const buf = Buffer.allocUnsafe(total);
  let o = 0;
  buf.writeInt32LE(stepIndex, o); o += 4;
  buf.writeInt32LE(K, o); o += 4;
  // Float32Array → Buffer 零拷贝视图：底层 ArrayBuffer 就是同一块内存
  Buffer.from(env.obs.buffer, env.obs.byteOffset, env.obs.byteLength).copy(buf, o);
  o += sizeState;
  // 候选段：obs 是「每局 stride 内 state 在前、cand 在后」的连续缓冲，
  // 所以不能整块拷——必须按局取每段尾部，拼成连续块。见 writeCands。
  writeCands(buf, o);
  o += sizeCand;
  Buffer.from(env.mask.buffer, env.mask.byteOffset, env.mask.byteLength).copy(buf, o);
  o += sizeMask;
  Buffer.from(rewards.buffer, rewards.byteOffset, rewards.byteLength).copy(buf, o);
  o += sizeR;
  Buffer.from(dones.buffer, dones.byteOffset, dones.byteLength).copy(buf, o);
  return buf;
}

/** 把每局 stride 尾部的那段候选特征拼成连续块。 */
function writeCands(buf, offset) {
  const stride = STATE_DIM + CAND_TOTAL;
  const dst = new Float32Array(buf.buffer, buf.byteOffset + offset, K * CAND_TOTAL);
  const src = env.obs;
  for (let i = 0; i < K; i += 1) {
    dst.set(src.subarray(i * stride + STATE_DIM, (i + 1) * stride), i * CAND_TOTAL);
  }
}

function writeFrame(type, payload) {
  const head = Buffer.allocUnsafe(12);
  head.writeUInt32LE(MAGIC, 0);
  head.writeUInt32LE(type, 4);
  head.writeUInt32LE(payload ? payload.length : 0, 8);
  if (payload && payload.length) {
    stdout.write(head);
    stdout.write(payload);
  } else {
    stdout.write(head);
  }
}

let stepIndex = 0;

async function sendObs(counts, rewards, dones) {
  const payload = obsPayload(stepIndex, counts, rewards, dones);
  writeFrame(1, payload);
  stepIndex += 1;
}

/** 输入分帧：累积到足够长再切。 */
let acc = Buffer.alloc(0);

async function handleFrame(type, payload) {
  if (type === T_CLOSE) {
    process.exit(0);
  }
  if (type === T_RESET) {
    const seed = payload.readInt32LE(0);
    const k = payload.readInt32LE(4);
    env = new VectorEnv({
      ruleset,
      cards,
      deckPool,
      cardIdx,
      numEnvs: k,
      seed,
      maxTurns: MAX_TURNS,
      opponentDecider,
      seatMode: SEAT_MODE,
      deckMode: DECK_MODE,
      shaping: SHAPING,
      gamma: SHAPING_GAMMA,
    });
    const { counts } = await env.observe();
    await sendObs(counts, new Float32Array(k), new Uint8Array(k));
    return;
  }
  if (type === T_STEP) {
    if (!env) throw new Error('STEP 前必须先 RESET');
    const k = env.K;
    const choice = new Int32Array(k);
    for (let i = 0; i < k; i += 1) choice[i] = payload.readInt32LE(i * 4);
    const { rewards, dones } = await env.step(choice);
    // 执行完再取新观测
    const { counts } = await env.observe();
    await sendObs(counts, rewards, dones);
    return;
  }
  throw new Error(`未知帧类型 ${type}`);
}

stdin.on('data', (chunk) => {
  acc = acc.length ? Buffer.concat([acc, chunk]) : chunk;
  while (acc.length >= 12) {
    const magic = acc.readUInt32LE(0);
    if (magic !== MAGIC) {
      log(`帧魔数不匹配 0x${magic.toString(16)}，通道已错位，退出`);
      process.exit(2);
    }
    const type = acc.readUInt32LE(4);
    const len = acc.readUInt32LE(8);
    if (acc.length < 12 + len) return; // 等更多数据
    const payload = acc.subarray(12, 12 + len);
    acc = acc.subarray(12 + len);
    handleFrame(type, Buffer.from(payload)).catch((e) => {
      log(`处理帧失败: ${e.stack || e.message}`);
      process.exit(3);
    });
  }
});

stdin.on('end', () => process.exit(0));

log(`就绪 K=${K} seed=${SEED} obs=${STATE_DIM} cand=${CAND_TOTAL} 告警=${warns.length}`);
