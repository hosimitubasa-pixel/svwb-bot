// 单套卡组 × Φ 的交互效应诊断。
//
// 要回答的唯一问题：**7 套卡组各自的 (TUNED − default) 增益是否相同？**
//   · 若 7 套都 ≈ +3~4 pp ⇒ Φ 是通用的，按卡组特化没有信息空间，方向可以收工；
//   · 若显著分化（如快攻 +8、控制 −1）⇒ 有空间，且分化模式直接告诉我们「风格参数」
//     该取哪几维。
//
// 为什么必须按单套卡组跑：既有脚本（phi_sweep / phi_maximin）都用 `deckMode: 'mirror'`
// 加全池随机，测出来的胜率是 7 套的混合，**卡组间差异被平均掉了**，正是这次要看的量。
// 这里把 deckPool 收窄成 [单套]，双方镜像同一套 ⇒ 测的就是「这套卡组的内战里 Φ 值多少」。
//
// 一个必须记住的统计限制：2000 局配对的分辨率约 ±1.5 pp，而 7 套卡组本身对 A0 的强度
// 差异可能就有 5 pp 以上。所以**不要**拿单格的绝对胜率去比较卡组强弱（那是卡组强度，
// 不是 Φ 的效果）；唯一有意义的量是**同一套卡组内部 default → tuned 的差值**，
// 因为那一对是同一组开局、只换我方的表。
//
// 用法：
//   node tools/train/phi_perdeck.mjs --deck-index 0 --games 1200
//   node tools/train/phi_perdeck.mjs --deck-index 3 --games 2000 --steps 12

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { VALUE, KEYWORD_VALUE, TUNED_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi, describeDeckPhi } from '../../src/decide/deck-phi.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

// 卡组自带 Φ（`phi` 字段）是否压到本次所有格上。
// 默认关：不传就还是「同一条表跑全池」，与历史结果逐位可比。
// 传 --deck-phi 时，每格的 base 表先过 resolvePhi(deck, base)——这样 `phi` 字段
// 才真的参与计算，而不是躺在卡组 json 里当注释。
const DECK_PHI = process.argv.includes('--deck-phi');

const GAMES = Number(arg('--games', 1200));
const K = Number(arg('--k', 8));
const SEED = Number(arg('--seed', 20260101));
const STEPS = Number(arg('--steps', 12));
const IDX = Number(arg('--deck-index', -1));
// 我方决策形态。默认 rollout（= A4），与 phi_sweep 的 `--me rollout` 同口径；
// `heuristic` 用来跑「A0 形态的镜像对照」——此时 default 格的两方完全对称
// （同策略、同表、座位交替），胜率必须落在 50% 附近；偏离就说明引擎或卡组不对称。
const ME = sarg('--me', 'rollout');
// 内层（前瞻续手）用哪种贪心：`heuristic` 是 A4 形态，`search` 会额外扣掉对手
// 反击的下界（A5 形态）。巫师那套崩得很可能是内层贪心把关键牌打掉了。
const INNER = sarg('--inner', 'heuristic');
if (INNER !== 'heuristic' && INNER !== 'search') {
  process.stderr.write(`未知 --inner ${INNER}（可选 heuristic|search）\n`);
  process.exit(4);
}
// 卡组池：`first` = 每职业第一套（7 套，与 phi_sweep 的 --deck-pool first 一致）；
// `all` = 全池 108 套，用来验证「某类卡组」的结论，而不是只盯着那 7 套。
const DECK_POOL = sarg('--deck-pool', 'first');
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}

if (!Number.isInteger(IDX) || IDX < 0) {
  process.stderr.write(`--deck-index 必须是 0 起的整数（收到 ${arg('--deck-index', '')}）\n`);
  process.exit(4);
}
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

// 两张表：default 与 tuned。两者跑的是同一组开局（同 seed / 同 K / 同座位交替），
// 因此差值可以按对看。
//
// `--set knob=value` / `--hand-weight W` 是「叶节点定价」类假设的单点验证入口：
// 给了任一个就**只跑一格**（不再跑 default/tuned 那一对），key 里带上覆盖摘要，
// 这样多格结果可以直接并排贴表。`--tuned` 让覆盖以 TUNED_VALUE 为底表。
const SET = sarg('--set', '');
const HAND_RAW = arg('--hand-weight', '');
const HAND_W = HAND_RAW === '' ? null : Number(HAND_RAW);
if (HAND_W !== null && !Number.isFinite(HAND_W)) {
  process.stderr.write(`--hand-weight 必须是数字（收到 ${HAND_RAW}）\n`);
  process.exit(4);
}
const TUNED_BASE = process.argv.includes('--tuned');

let TABLES;
if (SET === '' && HAND_W === null) {
  TABLES = [
    { key: 'default', weights: VALUE, handWeight: 0 },
    { key: 'tuned', weights: TUNED_VALUE, handWeight: 0 },
  ];
} else {
  let weights = { ...(TUNED_BASE ? TUNED_VALUE : VALUE) };
  if (SET !== '') {
    const m = /^([A-Za-z]+)=(-?\d+(?:\.\d+)?)$/.exec(SET);
    if (!m) {
      process.stderr.write(`--set 需要 knob=value 形式（收到 ${SET}）\n`);
      process.exit(4);
    }
    const [, k, v] = m;
    if (!(k in VALUE)) {
      process.stderr.write(`--set 未知权重 ${k}（可选 ${Object.keys(VALUE).join('|')}）\n`);
      process.exit(4);
    }
    weights = { ...weights, [k]: Number(v) };
  }
  const parts = [];
  if (SET !== '') parts.push(SET);
  if (HAND_W !== null) parts.push(`hw${HAND_W}`);
  TABLES = [
    {
      key: `${TUNED_BASE ? 'tuned' : 'default'}+${parts.join('+')}`,
      weights,
      handWeight: HAND_W ?? 0,
    },
  ];
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);

// 与 phi_sweep / search_arms 的 `--deck-pool first` 完全一致的取法：
// 每职业取遍历顺序第一套，得到 7 套。
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];
if (IDX >= pool.length) {
  process.stderr.write(`--deck-index ${IDX} 越界（${DECK_POOL} 池只有 ${pool.length} 套）\n`);
  process.exit(4);
}
const deck = pool[IDX];
const loadMs = performance.now() - t0;

/** 对手固定 A0 形态 + 默认表：与 phi_sweep 的 `--opp-me heuristic` 同一口径。 */
const oppDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

async function runCell(weights, handWeight = 0) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck], // 关键：收窄成单套，不再是 7 套混合
    cardIdx,
    numEnvs: K,
    seed: SEED,
    maxTurns: 40,
    opponentDecider: oppDecider,
    seatMode: 'alternate',
    deckMode: 'mirror',
  });
  const opts = { steps: STEPS, weights, keywords: KEYWORD_VALUE, handWeight, inner: INNER };
  const tally = { me: 0, opponent: 0, draw: 0, bad: 0 };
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
      // scoreCandidatesRollout 会改写传入的 state，env.stateAt[i] 每次 observe 都重新
      // 投影，所以这里直接用是安全的（与 phi_maximin 同一用法）。
      const st = env.stateAt[i];
      const a =
        ME === 'heuristic'
          ? argmaxIndex(scoreCandidates(st, ruleset, 'heuristic', opts).scores)
          : argmaxIndex(scoreCandidatesRollout(st, ruleset, opts).scores);
      choice[i] = Number.isInteger(a) && a >= 0 && a < acts.length ? a : -1;
    }
    const { termReason } = await env.step(choice);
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
  return { ...tally, secs, winRate: decided > 0 ? tally.me / decided : NaN };
}

// 卡组身份统计：只用来在报告里标出「这套是什么流派」，不参与任何计算。
const cardsOfDeck = Array.isArray(deck.cards) ? deck.cards : [];
const nCards = cardsOfDeck.reduce((s, c) => s + (c.count ?? 1), 0);
const cls = deck.class ?? '?';
const name = deck.name ?? '(无名)';

process.stderr.write(
  `[deck ${IDX}] ${cls} / ${name}（${cardsOfDeck.length} 种 ${nCards} 张，id=${deck.id ?? '-'}）` +
    `  ${GAMES} 局/格  K=${K}  me=${ME}` +
    `  Φ=${DECK_PHI ? describeDeckPhi(deck) : 'off'}\n`,
);

const results = new Map();
for (const t of TABLES) {
  const cellWeights = DECK_PHI ? resolvePhi(deck, t.weights) : t.weights;
  const cell = await runCell(cellWeights, t.handWeight ?? 0);
  results.set(t.key, cell);
  const wr = (cell.winRate * 100).toFixed(2);
  // 机器可读：一套卡组两行 + 一行增益，字段顺序固定。
  console.log(
    `PHI_PERDECK\t${IDX}\t${cls}\t${name}\t${t.key}\t${wr}\t` +
      `${cell.me}\t${cell.opponent}\t${cell.draw}\t${cell.bad}\t${cell.secs.toFixed(1)}`,
  );
  process.stderr.write(
    `  ${t.key.padEnd(8)} ${wr}%  （${cell.me}胜 ${cell.opponent}负 ${cell.draw}平）` +
      `  ${cell.secs.toFixed(0)} s\n`,
  );
}

// 单格模式（--set / --hand-weight）下没有 default/tuned 这一对，跳过增益行。
const d = results.get('default');
const tn = results.get('tuned');
if (d && tn && Number.isFinite(d.winRate) && Number.isFinite(tn.winRate)) {
  const gain = (tn.winRate - d.winRate) * 100;
  // 保守 SE：把每一局当独立样本（实际同 seed 配对，真实误差更小）。
  const se = Math.sqrt(d.winRate * (1 - d.winRate) / Math.max(1, d.me + d.opponent) +
                        tn.winRate * (1 - tn.winRate) / Math.max(1, tn.me + tn.opponent)) * 100;
  console.log(
    `PHI_PERDECK\t${IDX}\t${cls}\t${name}\tgain\t${gain.toFixed(2)}\t0\t0\t0\t0\t` +
      `${(se).toFixed(2)}`,
  );
  process.stderr.write(
    `  ⇒ TUNED − default = ${gain >= 0 ? '+' : ''}${gain.toFixed(2)} pp（保守 SE ${se.toFixed(2)} pp）\n`,
  );
}

const totalSecs = (performance.now() - t0) / 1000;
process.stderr.write(`[deck ${IDX}] 合计 ${totalSecs.toFixed(0)} s  加载 ${loadMs.toFixed(0)} ms\n`);
if (warns.length) process.stderr.write(`  卡组/卡库告警 ${warns.length} 条（已吞）\n`);
