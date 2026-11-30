// 对手池 maximin 选表：把「vs 单个 A0 的胜率」换成「在对手池里最差那一格的胜率」。
//
// 为什么要换：现在 `TUNED_VALUE` 是靠 vs-A0 胜率定出来的，而 A0 只是「1-ply + 默认表」
// 一个特定对手。同一个配置在不同对手上差得很远——
//   vs A0(default) 73.69% / vs A4(同深度 rollout) 54.48% / 108 套卡组池 ≈57%
// 这三个数字的落差说明 73.69% 里有相当一部分是「对这个特定对手的定向适配」，不是
// 「对任意对手都更强」。在博弈论里前者叫过拟合对手，后者才是 max——这是 OSFP /
// CFR 那一类平衡类方法唯一真正教给我们的事：目标函数应该是 maximin，不是 mean。
//
// 我们不解纳什（规则保真度和隐藏信息都不允许），只做 maximin 的**廉价代理**：
// 在一个有限对手池上，选「最差格最好」的那张表。它能回答一个 mean 口径永远答不了的
// 问题：**mean 最优的表和 maximin 最优的表是不是同一张**。如果不是，那说明之前
// 坐标下降一直在优化一个偏心的目标。
//
// 口径与 `phi_sweep.mjs` 保持一致，方便互相对数：
//   胜率 = 我方胜 / (我方胜 + 我方负)，平局单列不摊派；
//   同 seed / 同 K / 同卡组池 / 同座位交替 ⇒ 每格面对同一组开局，配对可比。
//
// 一个必须记住的偏置：对手池里各臂强度不同（A0 弱、A4 强），所以 min 往往由最强的
// 那个对手决定，而那一格的绝对胜率会接近 50%（双方搜索深度相同，只剩表差异），
// 区分度天然小。所以输出里 mean 和 min 一起看，不要只看一个。
//
// 用法：
//   node tools/train/phi_maximin.mjs --games 1200 --k 8
//   node tools/train/phi_maximin.mjs --tables tuned,atk06 --opps a0,a4 --games 800
//   node tools/train/phi_maximin.mjs --me heuristic --opps a0,a0t --games 4000   # 粗筛

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { VALUE, KEYWORD_VALUE, TUNED_VALUE } from '../../src/decide/heuristic.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));
const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);

const GAMES = Number(arg('--games', 1200));
const K = Number(arg('--k', 8));
const SEED = Number(arg('--seed', 20260101));
const STEPS = Number(arg('--steps', 12));
const DECK_POOL = sarg('--deck-pool', 'first');
const ME = sarg('--me', 'rollout');

if (!Number.isFinite(GAMES) || GAMES <= 0) {
  process.stderr.write(`--games 必须是正整数（收到 ${arg('--games', '')}）\n`);
  process.exit(4);
}
if (!Number.isFinite(K) || K <= 0) {
  process.stderr.write(`--k 必须是正整数（收到 ${arg('--k', '')}）\n`);
  process.exit(4);
}
if (ME !== 'rollout' && ME !== 'heuristic') {
  process.stderr.write(`未知 --me ${ME}（可选 rollout|heuristic）\n`);
  process.exit(4);
}

// ── 候选表：全部以 TUNED_VALUE 为基准，因为它是当前 mean 口径的赢家。 ──
// 特意混进了几个「A0 形态扫出来很强、A4 形态复测却塌回噪声」的旋钮（atk06 / face17），
// 目的就是看 maximin 会不会把它们筛掉——如果筛掉了，等于用另一条独立路径证实了
// 「那批增益是浅深度假象」这个结论。
const TABLES = {
  default: { label: '默认 VALUE', w: VALUE },
  tuned: { label: 'TUNED hp.7/face1.35', w: TUNED_VALUE },
  atk06: { label: 'TUNED+atk0.6', w: { ...TUNED_VALUE, atkWeight: 0.6 } },
  face17: { label: 'TUNED+face1.7', w: { ...TUNED_VALUE, faceDamage: 1.7 } },
  hp095: { label: 'TUNED+hp0.95', w: { ...TUNED_VALUE, hpWeight: 0.95 } },
  atk06face17: {
    label: 'TUNED+atk0.6+face1.7',
    w: { ...TUNED_VALUE, atkWeight: 0.6, faceDamage: 1.7 },
  },
};

// ── 对手池：从弱到强排，让 min 的归属一目了然。 ──
//   a0  = 1-ply + 默认表，历史基线对手（73.69% 那一格）
//   a0t = 1-ply + 调优表，同深度只差表 —— 检验「我方优势是不是只是表不对称」
//   a1  = 1-ply + 对手反击下界（既有 search 模式）
//   a4  = 12 步 rollout + 默认表，最强对手；我方也用 rollout 时双方同深度
const OPPS = {
  a0: { label: 'A0 1-ply/默认表', mode: 'heuristic', tuned: false },
  a0t: { label: 'A0 1-ply/调优表', mode: 'heuristic', tuned: true },
  a1: { label: 'A1 1-ply+反击/默认表', mode: 'search', tuned: false },
  a4: { label: 'A4 rollout12/默认表', mode: 'rollout', tuned: false, steps: 12 },
};

const tableKeys = list(sarg('--tables', Object.keys(TABLES).join(',')));
const oppKeys = list(sarg('--opps', Object.keys(OPPS).join(',')));
// 校验延后到 resolveTable 之后（它需要 TABLES 已定义，且要支持 `a+b` 语法）。
const oppBadEarly = oppKeys.filter((k) => !OPPS[k]);
if (oppBadEarly.length) {
  process.stderr.write(`未知 --opps ${oppBadEarly.join(',')}（可选 ${Object.keys(OPPS).join('|')}）\n`);
  process.exit(4);
}
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];
const loadMs = performance.now() - t0;

/** 对手决策函数：权重表与模式都可独立指定，这是「池化」的物理基础。
 *
 * ⚠️ `opponentDecider` 的契约是返回**动作对象**（见 vec_env.js / search_arms.mjs 的
 * baseDecider），不是候选下标。下标只属于主循环里的 `choice` 数组。这里返回错类型
 * 不会报错，只会让对手每步都应用失败、我方虚高到 90%+ —— 已经踩过一次，别改回去。
 */
function makeOppDecider(spec) {
  const tableOpts = spec.tuned ? { weights: TUNED_VALUE, keywords: KEYWORD_VALUE } : undefined;
  if (spec.mode === 'rollout') {
    const ro = { ...(tableOpts ?? {}), steps: spec.steps ?? 12 };
    return (state, rs) => {
      const { actions, scores } = scoreCandidatesRollout(state, rs, ro);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }
  return (state, rs) => {
    const { actions, scores } = scoreCandidates(state, rs, spec.mode, tableOpts);
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };
}

/**
 * 解析 `--tables` 里的一个条目。`+` 把多张表拼成一个**集成员**：
 *   `tuned`         → 单表
 *   `tuned+face17`  → 终局估值取这两张表的平均（见 rollout.js 的 ensembleValue）
 *
 * 注意集成 ≠ 策略混合。混合策略在固定对手下收益不可能超过最好的纯策略，那是对
 * 会适应的对手才成立的东西；集成压的是**估值噪声**，对手固定也一样有效。
 */
function resolveTable(key) {
  const parts = key.split('+').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0 || parts.some((p) => !TABLES[p])) return null;
  const entries = parts.map((p) => TABLES[p]);
  if (entries.length === 1) {
    return { key, label: key, weights: entries[0].w, tables: null };
  }
  return { key, label: key, weights: entries[0].w, tables: entries.map((e) => e.w) };
}

/** 我方决策：A4 形态 + 指定表（或集成）。我方一律用 rollout，因为 A0 形态的结论不迁移。 */
function makeMeDecider(spec) {
  const opts = { steps: STEPS, weights: spec.weights, keywords: KEYWORD_VALUE };
  // tables 为 null 时不写入 opts，保证单表路径与历史完全一致（ensembleValue 走原样分支）。
  if (spec.tables) opts.tables = spec.tables;
  if (ME === 'heuristic') {
    return (state, rs) => {
      const { actions, scores } = scoreCandidates(state, rs, 'heuristic', opts);
      const i = argmaxIndex(scores);
      return actions[i] ?? { type: 'END_TURN' };
    };
  }
  return (state, rs) => argmaxIndex(scoreCandidatesRollout(state, rs, opts).scores);
}

/** 跑一格：(候选表 × 对手)。返回该格的胜负统计。 */
async function runCell(spec, oppSpec) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool,
    cardIdx,
    numEnvs: K,
    seed: SEED,
    maxTurns: 40,
    opponentDecider: makeOppDecider(oppSpec),
    seatMode: 'alternate',
    deckMode: 'mirror',
  });
  const pick = makeMeDecider(spec);

  const tally = { me: 0, opponent: 0, draw: 0, bad: 0 };
  let steps = 0;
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
      // stateAt 与 actions[i] 由同一个 state 枚举而来，下标同序（见 rollout.js 说明）。
      const a = pick(env.stateAt[i], ruleset);
      choice[i] = Number.isInteger(a) && a >= 0 && a < acts.length ? a : -1;
    }
    const { termReason } = await env.step(choice);
    steps += K;
    // termReason 与 numEnvs 同长，null 表示该 env 还在打（见 vec_env.js）。
    for (const w of termReason) {
      if (w === null) continue;
      if (w === 'me') tally.me += 1;
      else if (w === 'opponent') tally.opponent += 1;
      else if (w === 'draw') tally.draw += 1;
      else tally.bad += 1;
    }
  }
  const secs = (performance.now() - t) / 1000;
  const decided = tally.me + tally.opponent;
  return {
    ...tally,
    secs,
    steps,
    winRate: decided > 0 ? tally.me / decided : NaN,
  };
}

// ── 主循环：表 × 对手，逐格跑。 ──
const tableSpecs = tableKeys.map((k) => ({ key: k, spec: resolveTable(k) }));
const badT = tableSpecs.filter((x) => !x.spec).map((x) => x.key);
if (badT.length) {
  process.stderr.write(
    `未知 --tables ${badT.join(',')}（可选 ${Object.keys(TABLES).join('|')}，或用 + 拼接成集成员）\n`,
  );
  process.exit(4);
}

const grid = new Map(); // table -> Map(opp -> cell)
const tAll = performance.now();

for (const { key: tk, spec: tspec } of tableSpecs) {
  const row = new Map();
  grid.set(tk, row);
  for (const ok of oppKeys) {
    const cell = await runCell(tspec, OPPS[ok]);
    row.set(ok, cell);
    const wr = Number.isFinite(cell.winRate) ? (cell.winRate * 100).toFixed(2) : 'NaN';
    // 机器可读：一格一行，字段顺序固定，方便外层脚本拼表。
    console.log(
      `PHI_MAXIMIN_CELL\t${tk}\t${ok}\t${wr}\t${cell.me}\t${cell.opponent}\t` +
        `${cell.draw}\t${cell.bad}\t${cell.secs.toFixed(1)}`,
    );
    process.stderr.write(
      `  [${tk} vs ${ok}] ${tspec.label} vs ${OPPS[ok].label}：` +
        `${(cell.winRate * 100).toFixed(1)}%（${cell.me}胜 ${cell.opponent}负 ${cell.draw}平）` +
        `  ${cell.secs.toFixed(0)} s\n`,
    );
  }
}

// ── 汇总：min（maximin 判据）/ mean（既有口径）/ 各格明细。 ──
const fmt = (v) => (Number.isFinite(v) ? (v * 100).toFixed(1) : '—');
const rows = tableSpecs.map(({ key: tk, spec: tspec }) => {
  const row = grid.get(tk);
  const wrs = oppKeys.map((ok) => row.get(ok).winRate).filter(Number.isFinite);
  const min = wrs.length ? Math.min(...wrs) : NaN;
  const mean = wrs.length ? wrs.reduce((a, b) => a + b, 0) / wrs.length : NaN;
  const worst = oppKeys.reduce((acc, ok) => {
    const v = row.get(ok).winRate;
    if (!Number.isFinite(v)) return acc;
    return acc === null || v < row.get(acc).winRate ? ok : acc;
  }, null);
  return { tk, label: tspec.label, min, mean, worst, row };
});

const width = Math.max(...rows.map((r) => r.label.length), 8);
console.log('');
console.log(`${'候选表'.padEnd(width + 2)}${oppKeys.map((o) => o.padStart(9)).join('')}${'  min'.padStart(8)}${'  mean'.padStart(8)}  最差格`);
for (const r of rows) {
  const cells = oppKeys.map((ok) => fmt(r.row.get(ok).winRate).padStart(9)).join('');
  console.log(
    `${r.label.padEnd(width + 2)}${cells}${fmt(r.min).padStart(8)}${fmt(r.mean).padStart(8)}  ${r.worst ?? '—'}`,
  );
}

const byMean = [...rows].sort((a, b) => b.mean - a.mean);
const byMin = [...rows].sort((a, b) => b.min - a.min);
console.log('');
console.log(`mean 最优：${byMean[0].label}  ${fmt(byMean[0].mean)}%`);
console.log(`maximin 最优：${byMin[0].label}  min ${fmt(byMin[0].min)}%（最差格 ${byMin[0].worst}），mean ${fmt(byMin[0].mean)}%`);
if (byMean[0].tk === byMin[0].tk) {
  console.log('⇒ 两个判据选中同一张表：现有 TUNED 路径没有明显的对手过拟合。');
} else {
  console.log(
    `⇒ 两个判据选出的表不同（mean→${byMean[0].tk}，maximin→${byMin[0].tk}）：` +
      '说明 vs-单对手口径确实在偏向某个对手，值得按 maximin 重选。',
  );
}

// 各格的配对基线提示：同一张表在池内的极差，比任何单格胜率都更能说明稳健性。
for (const r of rows) {
  const wrs = oppKeys.map((ok) => r.row.get(ok).winRate).filter(Number.isFinite);
  if (wrs.length < 2) continue;
  const spread = (Math.max(...wrs) - Math.min(...wrs)) * 100;
  console.log(`  极差 ${r.label}：${spread.toFixed(1)} pp（池内最强最弱对手之差）`);
}

const totalSecs = (performance.now() - tAll) / 1000;
console.log('');
console.log(`[grid] ${tableKeys.length} 表 × ${oppKeys.length} 对手 × ${GAMES} 局/格  合计 ${totalSecs.toFixed(0)} s  加载 ${loadMs.toFixed(0)} ms`);
if (warns.length) console.log(`  卡组/卡库告警 ${warns.length} 条（已吞）`);
