// 向量化环境的裸吞吐基准：只测「obs 编码 + 合法枚举 + 执行」，不含策略网。
// 用途：给出端到端 steps/s 的**上界**——如果这一步都到不了 5000，后面做前向必然更慢。
//
// 口径（与 docs/performance.md 一致）：必须跑到热态。首次 K 局会包含 JIT 预热，
// 所以先跑一轮 discard，再计时。
//
// 用法：node tools/train/bench_env.mjs [--k 64] [--steps 4000] [--warm 500]

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { OBS_DIM, CAND_SLOTS, CAND_DIM } from '../../src/train/schema.js';

const argv = process.argv.slice(2);
const arg = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const sarg = (k, d) => (argv.includes(k) ? String(argv[argv.indexOf(k) + 1]) : d);
const K = arg('--k', 64);
const STEPS = arg('--steps', 4000);
const WARM = arg('--warm', 500);
const SEED = arg('--seed', 1);
// 与 server.mjs 同名同义：first = 历史口径（每职业第一套），all = 全库
const DECK_POOL = sarg('--deck-pool', 'first');

// 卡组/卡库不匹配的告警会刷屏，吞掉但留计数
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const loadMs = performance.now() - t0;

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];

// 确定性「随机」策略：线性同余，避免 Math.random 的不可复现
let rs = 12345;
const rnd = () => {
  rs = (Math.imul(rs, 1664525) + 1013904223) >>> 0;
  return rs / 4294967296;
};

function makeEnv() {
  return new VectorEnv({ ruleset, cards, deckPool, cardIdx, numEnvs: K, seed: SEED, maxTurns: 40 });
}

/** 跑 n 步，返回分段计时。choice 用「候选表里最后一个非 END_TURN」这类弱策略。 */
async function run(env, n, picker) {
  const acc = { observe: 0, step: 0, steps: 0 };
  for (let s = 0; s < n; s += 1) {
    let t = performance.now();
    const { counts } = await env.observe();
    acc.observe += performance.now() - t;

    const choice = new Int32Array(K);
    for (let i = 0; i < K; i += 1) choice[i] = picker(env.actions[i], counts[i], i);
    t = performance.now();
    await env.step(choice);
    acc.step += performance.now() - t;
    acc.steps += K;
  }
  return acc;
}

// 稳定策略：优先非 END_TURN 的随机候选；没有就 END_TURN
const randomPick = (acts, n) => {
  if (!n) return -1;
  const endIdx = acts.slice(0, n).findIndex((a) => a.type === 'END_TURN');
  const nonEnd = n - (endIdx >= 0 ? 1 : 0);
  if (nonEnd <= 0) return endIdx >= 0 ? endIdx : 0;
  for (let guard = 0; guard < 8; guard += 1) {
    const i = Math.floor(rnd() * n);
    if (acts[i].type !== 'END_TURN') return i;
  }
  return 0;
};

let env = makeEnv();
const warmAcc = await run(env, Math.ceil(WARM / K), randomPick);
env = makeEnv();
const acc = await run(env, Math.ceil(STEPS / K), randomPick);

console.warn = origWarn;

const wall = acc.observe + acc.step;
const steps = acc.steps;
const sps = steps / (wall / 1000);
const line = (k, v) => `${k.padEnd(26)} ${v}`;

console.log('\n=== VectorEnv 裸吞吐（无策略网） ===');
console.log(line('K（并行局数）', K));
console.log(line('obs 每步维数', OBS_DIM + CAND_SLOTS * CAND_DIM));
console.log(line('加载 ruleset/cards', `${loadMs.toFixed(0)} ms`));
console.log(line('状态', `warm ${warmAcc.steps} 步 + 计时 ${steps} 步`));
console.log(line('墙钟', `${(wall / 1000).toFixed(3)} s`));
console.log(line('步/秒', sps.toFixed(0)));
console.log(line('µs/步', ((wall * 1000) / steps).toFixed(2)));
console.log('\n--- 分段 ---');
console.log(line('observe（读态+枚举+编码）', `${(acc.observe / 1000).toFixed(3)} s (${((acc.observe / wall) * 100).toFixed(1)}%)`));
console.log(line('step（执行+对手回合）', `${(acc.step / 1000).toFixed(3)} s (${((acc.step / wall) * 100).toFixed(1)}%)`));
const st = env.stats;
console.log('\n--- 诊断 ---');
console.log(line('完成局数', st.episodes));
console.log(line('候选截断（动作数）', st.truncated));
console.log(line('无效下标', st.badIndex));
console.log(line('执行层拒绝', st.rejected));
if (st.rejectNotes.length) console.log(line('拒绝样本', JSON.stringify(st.rejectNotes)));
console.log(line('卡组告警条数', warns.length));
