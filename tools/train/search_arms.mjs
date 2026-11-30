// 搜索强度消融：同一个基线上加「深度」还是加「评估」，到底哪个有用。
//
// 问题背景：现有 `search` 模式（= heuristic 分数 减去 opponentSwing）实测对
// `heuristic` 约 54.3%（两座位平均）。M4 要决定的是「再往上加，加在哪里」。
// 三种加法，成本差一个数量级，但没人测过哪个真的带收益：
//   ① 更深       —— 多推一层对手（被隐藏信息堵住，见 rollout.js 开头）
//   ② 更长 rollout —— 截断到本回合结束再评估
//   ③ 更好的评估函数 —— Φ 换成学出来的价值头（本次不测，第 ③ 项要等前两项的结论）
//
// 这个脚本测 ②：固定基线策略与评估函数 Φ，只改 rollout 深度。
//
// 五臂（每臂对同一个基线 A0 打，同一副牌镜像，两座位各半）：
//   A0  heuristic   —— 基线本身，对自己要打平（自检：偏离 50% 说明 runner 有偏）
//   A1  search      —— 1-ply + 对手反击下界（既有实现，锚点应复现 ≈54.3%）
//   A2  rollout d=2 —— 截断 2 步
//   A3  rollout d=5 —— 截断 5 步
//   A4  rollout d=12 —— 打到本回合收手（12 步是一回合内动作数的上限估计）
//
// 关键设计：**配对比较**。每臂用同一个 `--seed`、同一个 K、同一个卡组池，
// 因此每臂面对的是完全相同的对手与开局序列（`_spawn` 只用 seed/局号/回合号
// 决定卡组与座位）。两个策略在同一条对局上比，方差比独立采样小得多——这是
// 让 54% 与 50% 这个量级的差别能被看见的前提。
//
// 口径：
//   胜率 = 我方胜 / (我方胜 + 我方负)，平局单列不摊派。
//   平局几乎全部来自 `maxTurns` 超时，它本身就是一个有意义的信号：搜索越强
//   越容易把对局拖长，所以平局率必须一起看，不能只看胜率。
//
// 用法：
//   node tools/train/search_arms.mjs --games 400 --k 16
//   node tools/train/search_arms.mjs --arms a1,a3 --games 100 --k 8 --deck-pool all

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { solveTurn } from '../../src/decide/deepsearch.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

const GAMES = Number(arg('--games', 400));
const K = Number(arg('--k', 16));
const SEED = Number(arg('--seed', 20260101));
const DECK_POOL = sarg('--deck-pool', 'first');
const ARMS_ARG = sarg('--arms', 'a0,a1,a2,a3,a4');

if (!Number.isFinite(GAMES) || GAMES <= 0) {
  process.stderr.write(`--games 必须是正整数（收到 ${arg('--games', '')}）\n`);
  process.exit(4);
}
if (!Number.isFinite(K) || K <= 0) {
  process.stderr.write(`--k 必须是正整数（收到 ${arg('--k', '')}）\n`);
  process.exit(4);
}

// 五臂。`spec` 直接喂给打分函数，不在这里判分支。
const ARMS = {
  a0: { label: 'A0 基线 heuristic', mode: 'heuristic' },
  a1: { label: 'A1 search（既有 1-ply）', mode: 'search' },
  a2: { label: 'A2 rollout d=2', mode: 'rollout', steps: 2 },
  a3: { label: 'A3 rollout d=5', mode: 'rollout', steps: 5 },
  a4: { label: 'A4 rollout d=12（本回合到底）', mode: 'rollout', steps: 12 },
  // 补充臂：A3 之后深度已经饱和，这里拆开「深度」与「Φ 里到底放了什么」两件事。
  //   a5 = 每步模拟都用 search 打分（深度 + 对手反击，两项都在）
  //   a6 = 去掉对手反击项（纯 Φ 终局势能，不含任何一步的威胁修正）
  a5: { label: 'A5 rollout d=5 + search 内层', mode: 'rollout', steps: 5, inner: 'search' },
  a6: { label: 'A6 rollout d=5 无对手反击项', mode: 'rollout', steps: 5, threatWeight: 0 },
  //   a7 = 本回合穷举（budgeted DFS），超预算整体回退到 A4。这是「搜索质量」而
  //        不是「Φ 内容」的检验：同一个 Φ，同一个局面，greedy 续手 vs 精确最优。
  //        节点预算按 `_probe-turn-tree.mjs` 的实测（median 23 / p90 4.8 万 /
  //        6.8% 撞 20 万上限，6.3 万节点/秒）取 800 ≈ 13 ms。
  a7: { label: 'A7 本回合穷举 nodeCap=800', mode: 'deep', nodeCap: 800, maxDepth: 12, fallbackSteps: 12 },
};

const wanted = ARMS_ARG.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const unknown = wanted.filter((a) => !ARMS[a]);
if (unknown.length) {
  process.stderr.write(`未知 --arms ${unknown.join(',')}（可选 ${Object.keys(ARMS).join('|')}）\n`);
  process.exit(4);
}

// 卡组/卡库不匹配的告警会刷屏，吞掉但留计数（与 bench_env.mjs 同做法）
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

/** 基线决策函数：对手座位永远由它来坐，五臂共用，保证「对手」逐局相同。 */
const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  const i = argmaxIndex(scores);
  return actions[i] ?? { type: 'END_TURN' };
};

/** 试验臂的决策函数：返回候选下标（与 VectorEnv.actions 同序，见 rollout.js 的说明）。 */
function pickFactory(spec) {
  if (spec.mode === 'deep') {
    const deepOpts = { nodeCap: spec.nodeCap, maxDepth: spec.maxDepth };
    if (spec.threatWeight !== undefined) deepOpts.threatWeight = spec.threatWeight;
    const fallbackOpts = { steps: spec.fallbackSteps ?? 12 };
    const stats = { total: 0, aborted: 0, nodes: 0, depthMax: 0 };
    const pick = (state, rs) => {
      stats.total += 1;
      const r = solveTurn(state, rs, deepOpts);
      stats.nodes += r.nodes;
      if (r.depth > stats.depthMax) stats.depthMax = r.depth;
      if (r.aborted || r.index < 0) {
        // 预算耗尽 ⇒ 整次作废，回退到已知很强的 d=12 贪心 rollout。不能用截断树
        // 的最优值：那是一棵被砍掉的树的下界，和完整树的最优不是同一个量。
        stats.aborted += 1;
        return argmaxIndex(scoreCandidatesRollout(state, rs, fallbackOpts).scores);
      }
      return r.index;
    };
    pick.stats = stats;
    return pick;
  }
  if (spec.mode === 'rollout') {
    const opts = { steps: spec.steps };
    if (spec.inner) opts.inner = spec.inner;
    if (spec.threatWeight !== undefined) opts.threatWeight = spec.threatWeight;
    return (state, rs) => argmaxIndex(scoreCandidatesRollout(state, rs, opts).scores);
  }
  const mode = spec.mode;
  return (state, rs) => argmaxIndex(scoreCandidates(state, rs, mode).scores);
}

/**
 * 跑一臂。
 *
 * `episodes` 在 VectorEnv 里只在**完成一局**时递增（`_resetOne`），初始 spawn 不计，
 * 所以它就是已完成局数，可以当作主循环的停机条件。
 */
async function runArm(key, spec) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool,
    cardIdx,
    numEnvs: K,
    seed: SEED,
    maxTurns: 40,
    opponentDecider: baseDecider,
    // alternate：按 seed 位让「我方先攻 / 后攻」各半，一次批量评估里两个座位都有样本。
    seatMode: 'alternate',
    // mirror：双方同卡组。不镜像的话胜率里混着卡组强度差，看不出策略强弱。
    deckMode: 'mirror',
  });
  const pick = pickFactory(spec);

  const tally = { me: 0, opponent: 0, draw: 0, bad: 0 };
  const badNotes = [];
  let stepsTaken = 0;
  const t = performance.now();
  // 停机靠 episodes 计数，guard 只防「一局都打不完」的异常局面把进程挂死。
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
      // stateAt 是 observe() 刚读到的那一帧，与 actions[i] 由同一个 state 枚举而来，
      // 因此 pick 内部重新枚举出来的顺序与 actions[i] 逐个对齐。
      choice[i] = pick(env.stateAt[i], ruleset);
      if (choice[i] < 0 || choice[i] >= acts.length) choice[i] = acts.length - 1;
    }
    const { termReason } = await env.step(choice);
    stepsTaken += K;
    for (const w of termReason) {
      if (w === null) continue;
      if (w === 'me') tally.me += 1;
      else if (w === 'opponent') tally.opponent += 1;
      else if (w === 'draw') tally.draw += 1;
      else {
        // 枚举出来的动作被执行层拒绝 / 下标越界 = 两个引擎的合法集分叉，是真 bug。
        // 不能静默算进胜率，必须让它在结果里显形。
        tally.bad += 1;
        if (badNotes.length < 5) badNotes.push(String(w));
      }
    }
  }

  const ms = performance.now() - t;
  const decided = tally.me + tally.opponent;
  const games = tally.me + tally.opponent + tally.draw + tally.bad;
  return {
    key,
    label: spec.label,
    ...tally,
    decided,
    games,
    winRate: decided > 0 ? tally.me / decided : NaN,
    // 注意：`tally` 里没有 games 字段，之前写成 `tally.games` 会让平局率恒为 NaN。
    drawRate: games > 0 ? tally.draw / games : NaN,
    stepsTaken,
    ms,
    // deep 臂的预算使用情况：abort 率高意味着「穷举」这个名字有名无实，胜率要按
    // 「穷举 + 回退」的混合策略来读。
    deep: pick.stats ?? null,
    badNotes,
    truncated: env.stats.truncated,
    rejected: env.stats.rejected,
  };
}

console.log(`\n=== 搜索强度消融（配对设计：五臂同 seed / 同卡组池 / 两座位各半） ===`);
console.log(`种子 ${SEED}，K=${K}，每臂 ${GAMES} 局，卡组池 ${deckPool.length} 套（--deck-pool ${DECK_POOL}），镜像`);
console.log(`加载 ${loadMs.toFixed(0)} ms，基线 A0 = heuristic argmax\n`);

const results = [];
for (const key of wanted) {
  const r = await runArm(key, ARMS[key]);
  results.push(r);
  const wr = Number.isFinite(r.winRate) ? (r.winRate * 100).toFixed(1) + '%' : '—';
  const dr = Number.isFinite(r.drawRate) ? (r.drawRate * 100).toFixed(1) + '%' : '—';
  console.log(
    `${r.label.padEnd(30)} 胜率 ${wr.padStart(6)}  （${r.me}胜 ${r.opponent}负 ${r.draw}平` +
      `${r.bad ? ` ${r.bad}异常` : ''}）  平局率 ${dr.padStart(6)}  ` +
      `${(r.ms / 1000).toFixed(1)} s  ${((r.stepsTaken / r.ms) * 1000).toFixed(0)} 步/秒`,
  );
  if (r.badNotes.length) console.log(`  ⚠️ 异常终止：${r.badNotes.join(' | ')}`);
  if (r.deep) {
    const pct = r.deep.total > 0 ? (r.deep.aborted / r.deep.total) * 100 : 0;
    const avg = r.deep.total > 0 ? r.deep.nodes / r.deep.total : 0;
    console.log(
      `  穷举预算：回退 ${r.deep.aborted}/${r.deep.total}（${pct.toFixed(1)}%），` +
        `平均展开 ${avg.toFixed(0)} 节点/决策，最大深度 ${r.deep.depthMax}`,
    );
  }
  if (r.truncated) console.log(`  候选被 CAND_SLOTS 截断 ${r.truncated} 次（不影响本实验：决策不经过观测编码）`);
}

console.log('\n--- 相对 A0 ---');
const a0 = results.find((r) => r.key === 'a0');
for (const r of results) {
  if (r.key === 'a0') continue;
  if (!a0 || !Number.isFinite(a0.winRate) || !Number.isFinite(r.winRate)) continue;
  const d = (r.winRate - a0.winRate) * 100;
  console.log(`${r.label.padEnd(30)} ${d >= 0 ? '+' : ''}${d.toFixed(1)} pp`);
}
console.log('');
