// Φ 权重扫描：单旋钮单格，跑完打印一行胜率，由外层脚本并发拼表。
//
// 为什么拆成「一格一进程」：VectorEnv 是 CPU 密集的（单格 2000 局约 166 s），
// 而机器有 12 核。把整张表塞进一个进程是串行 40 分钟；拆开并发只要几分钟。
// 配对性靠**同一个 seed**保证：`VectorEnv._spawn` 的卡组与座位只由 (seed, 局号,
// 回合号) 决定，所以每个进程面对的是完全相同的开局序列，与旋钮取值无关。
//
// 为什么扫的是权重而不是结构：Φ 的结构改动（价值头、手牌项）已经试过两次都
// 是零/负收益，而权重从来没有被任何数据调过——20 个数字全是手写判断。这是
// 唯一一个「便宜且未被证伪」的改进方向。
//
// 用法：
//   node tools/train/phi_sweep.mjs --baseline --games 2000 --k 16
//   node tools/train/phi_sweep.mjs --knob atkWeight --mult 1.3 --games 2000 --k 16
//   node tools/train/phi_sweep.mjs --knob threatWeight --mult 0 --games 2000 --k 16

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
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : dflt;
}
function has(name) {
  return process.argv.includes(name);
}

const GAMES = Number(arg('--games', '2000'));
const K = Number(arg('--k', '16'));
const SEED = Number(arg('--seed', '20260101'));
const STEPS = Number(arg('--steps', '12'));
const DECK_POOL = arg('--deck-pool', 'first');
const BASELINE = has('--baseline');
const KNOB = arg('--knob', '');
const MULT = Number(arg('--mult', '1'));

for (const [nm, v] of [['--games', GAMES], ['--k', K], ['--seed', SEED]]) {
  if (!Number.isFinite(v) || v <= 0) {
    process.stderr.write(`${nm} 必须是正整数（收到 ${arg(nm, '')}）\n`);
    process.exit(4);
  }
}
// steps 单独校验：0 是合法且有意义的取值（不展开前瞻，直接按势能排序），
// 正是 `steps` 扫描的下界。
if (!Number.isInteger(STEPS) || STEPS < 0) {
  process.stderr.write(`--steps 必须是非负整数（收到 ${arg('--steps', '')}）\n`);
  process.exit(4);
}

// 每个旋钮：默认值、落在哪张表、以及在多小的尺度上才值得扫。
// `unitWeight` 一度被排除（理由：它整体缩放场面项，与同时缩放 atkWeight/hpWeight
// 等价，单扫只测同一件事）。这个理由只在「微调」尺度成立；要问的是**极端**问题
// ——场面块整体归零会怎样——就只有它问得出来。清零后 Φ 退化成「纯血量差 + 斩杀
// /自伤」，正是 AUC 最高那个特征（hpDiff 0.689 vs Φ 0.627）对应的评估器，用来
// 检验「AUC 高」到底等不等于「决策好」。
const KNOBS = {
  unitWeight: { table: 'weights', def: VALUE.unitWeight },
  atkWeight: { table: 'weights', def: VALUE.atkWeight },
  hpWeight: { table: 'weights', def: VALUE.hpWeight },
  faceDamage: { table: 'weights', def: VALUE.faceDamage },
  oppUnitDiscount: { table: 'weights', def: VALUE.oppUnitDiscount },
  // selfDamage 之前被漏掉：faceDamage 抬上去之后「自己掉血」的相对价格就变了，
  // 这两项是同一个方向的对手项，必须能一起扫。
  selfDamage: { table: 'weights', def: VALUE.selfDamage },
  evolveGain: { table: 'weights', def: VALUE.evolveGain },
  superGain: { table: 'weights', def: VALUE.superGain },
  fusionMatCost: { table: 'weights', def: VALUE.fusionMatCost },
  extraPpDiscount: { table: 'weights', def: VALUE.extraPpDiscount },
  // 护符堆叠（土之印）单价。默认 0 ⇒ 不开这个旋钮时行为与既有基线完全一致；
  // 打开后只影响场上带 stack 字段的护符，普通护符不受影响。
  sigilWeight: { table: 'weights', def: VALUE.sigilWeight },
  canHitLeader: { table: 'keywords', def: KEYWORD_VALUE.canHitLeader },
  guard: { table: 'keywords', def: KEYWORD_VALUE.guard },
  rush: { table: 'keywords', def: KEYWORD_VALUE.rush },
  // 注意：`threatWeight` / `inner` 故意不在这里。它们只在 `inner === 'search'`
  // 那个分支里生效（见 rollout.js 内层），而 A4 的内层是贪心 ⇒ 改了它们
  // **行为完全不变**，扫出来的只会是 0 加噪音。要扫得换 a5 形态，另跑。
};

// --tuned 把基准表换成 `heuristic.js` 里那张用胜率预言机调出来的 TUNED_VALUE；
// 叠上 --set 就还能在它上面继续做坐标下降（否则每格都要把两个数字重抄一遍）。
const TUNED = process.argv.includes('--tuned');

// --set 用**绝对值**（hpWeight=0.7），不是乘数：单旋钮扫描已经给出了方向，
// 联合格要问的是「这几个方向加起来是不是同一个效应」，绝对值不会因为基准漂移
// 而改变含义。可以一次改多个，逗号分隔。
const SET = arg('--set', '');
const sets = [];
if (SET) {
  for (const part of SET.split(',')) {
    const [k, v] = part.split('=').map((x) => (x ?? '').trim());
    if (!KNOBS[k]) {
      process.stderr.write(`--set 里的未知旋钮 ${k}（可选 ${Object.keys(KNOBS).join('|')}）\n`);
      process.exit(4);
    }
    const num = Number(v);
    if (!Number.isFinite(num) || num < 0) {
      process.stderr.write(`--set ${k}=${v} 需要非负数\n`);
      process.exit(4);
    }
    sets.push([k, num]);
  }
}

if (!BASELINE && !TUNED && sets.length === 0 && !KNOBS[KNOB]) {
  process.stderr.write(`未知 --knob ${KNOB}（可选 ${Object.keys(KNOBS).join('|')}）\n`);
  process.exit(4);
}
if (!Number.isFinite(MULT) || MULT < 0) {
  process.stderr.write(`--mult 必须是非负数（收到 ${arg('--mult', '')}）\n`);
  process.exit(4);
}

// 完整覆盖表：base 是默认表的副本，只改被点名的格子。必须整张传，见 heuristic.js 的说明。
const weights = TUNED ? { ...TUNED_VALUE } : { ...VALUE };
const keywords = { ...KEYWORD_VALUE };
function applyKnob(k, v) {
  if (KNOBS[k].table === 'weights') weights[k] = v;
  else keywords[k] = v;
}
if (!BASELINE) {
  if (sets.length) for (const [k, v] of sets) applyKnob(k, v);
  else if (!TUNED) applyKnob(KNOB, KNOBS[KNOB].def * MULT);
  // --tuned 且没给 --set：调优表本身就是这一格，不需要再改任何数字。
}

// 显示「旧值→新值」时必须用**这张格子的基准表**，不能用 KNOBS[k].def：
// --tuned 下基准是 TUNED_VALUE（faceDamage 已经是 1.35），拿默认值 0.8 显示会骗人。
const baseOf = (k) => (KNOBS[k].table === 'weights' ? (TUNED ? TUNED_VALUE : VALUE) : KEYWORD_VALUE)[k];

const label = BASELINE
  ? '基线（默认 Φ）'
  : `${TUNED ? '调优基准' : ''}${sets.length
    ? sets.map(([k, v]) => `${k} ${baseOf(k)}→${v}`).join(' + ')
    : TUNED
      ? '（仅调优表，未加点）'
      : `${KNOB} ${KNOBS[KNOB].def} → ${(KNOBS[KNOB].def * MULT).toFixed(3)} (x${MULT})`}`;
// 机器可读的格子名：--set 的格子没有单一旋钮名，用 `set` 占位，具体改动看最后一行。
const cellName = sets.length ? 'set' : KNOB;
const cellMult = sets.length ? SET.replace(/\s+/g, '') : MULT;

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const deckLib = loadDecks();
const cards = loadCards();
// loadCards() 返回 { cards, ... } 而不是数组：buildCardIndex 要数组本体，
// 而 VectorEnv 要整个对象（它自己从 .cards 取）。两者不能混。
const cardIdx = buildCardIndex(cards.cards);
// `first` = 每个职业取一套（与 search_arms.mjs 逐字一致）。这不是「前 7 套」——
// 前 7 套可能全在同一个职业里，那样胜率里会混进职业对位而不是策略强弱。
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

// 对手固定是 A0（heuristic argmax，1-ply 贪心）。
//  - 默认：对手用**默认表**。否则「我方权重变了」和「对手变强/变弱了」混在
//    一个数字里，扫参结论没法解释。
//  - --opp-tuned：对手也用同一张调优表。
//  - --me heuristic：我方也用 A0 形态（1-ply 贪心）而不是 A4 rollout。
// 两个开关一起开就是 **A0(调优) vs A0(默认)**：唯一差别是权重表，搜索深度
// 完全一致。这是把「Φ 本身更强」和「A4 的搜索恰好吃住了旧表的弱点」分开的
// 唯一干净办法 —— 前者镜像胜率应当显著大于 50%，后者会塌回 50%。
const ME = arg('--me', 'rollout');
const OPP_TUNED = process.argv.includes('--opp-tuned');
if (ME !== 'rollout' && ME !== 'heuristic') {
  process.stderr.write(`未知 --me ${ME}（可选 rollout|heuristic）\n`);
  process.exit(4);
}

// --opp-me：对手也用 rollout（A4 形态）。之前对手被硬编码成 1-ply，于是所有
// 结论都只在「我方搜索 vs 对手不搜索」的不对称条件下成立。开了它就能测
// **A4(调优) vs A4(默认)** —— 双方搜索深度一致、只差权重表，这才是
// 「TUNED_VALUE 能否推广到同等强度的对手」这个问题的唯一诚实答案。
// 默认仍是 heuristic：保持历史数字可比，别让旧 log 的语义悄悄变掉。
const OPP_ME = arg('--opp-me', 'heuristic');
if (OPP_ME !== 'rollout' && OPP_ME !== 'heuristic') {
  process.stderr.write(`未知 --opp-me ${OPP_ME}（可选 rollout|heuristic）\n`);
  process.exit(4);
}

// --hand-weight：叶节点给手牌定价。unitWeight=0 时 handValue 项是唯一的
// 「资源」信号，而巫师正是靠攒牌/增幅赢的 —— 这是巫师 collapse 剩下的那个
// 缺口（deck3 上 uw=0 单独 32.50% → uw=0 + hw=1 46.50%）。
// 默认 0 = 走 positionValue 的 base 分支，与历史数字逐位一致。
const HAND_RAW = arg('--hand-weight', '');
const HAND_W = HAND_RAW === '' ? 0 : Number(HAND_RAW);
if (!Number.isFinite(HAND_W)) {
  process.stderr.write(`--hand-weight 必须是数字（收到 ${HAND_RAW}）\n`);
  process.exit(4);
}

const oppOpts = OPP_TUNED ? { weights, keywords } : undefined;
const baseDecider = (state, rs) => {
  const { actions, scores } = OPP_ME === 'heuristic'
    ? scoreCandidates(state, rs, 'heuristic', oppOpts)
    : scoreCandidatesRollout(state, rs, oppOpts);
  const i = argmaxIndex(scores);
  return actions[i] ?? { type: endTurnName };
};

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

const opts = { steps: STEPS, weights, keywords, handWeight: HAND_W };

const tally = { me: 0, opponent: 0, draw: 0, bad: 0 };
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
    const { scores } =
      ME === 'heuristic'
        ? scoreCandidates(env.stateAt[i], ruleset, 'heuristic', opts)
        : scoreCandidatesRollout(env.stateAt[i], ruleset, opts);
    choice[i] = argmaxIndex(scores);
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
      tally.bad += 1;
      if (badNotes.length < 3) badNotes.push(String(w));
    }
  }
}

const ms = performance.now() - t;
const decided = tally.me + tally.opponent;
const games = tally.me + tally.opponent + tally.draw + tally.bad;
const winRate = decided > 0 ? tally.me / decided : NaN;

// 一行一格，方便外层拼表。机器可读字段放最后；末尾新增的 mode 字段只做追加，
// 前 9 个字段的位置不变，旧解析不会坏。
const modeTag = `${ME === 'heuristic' ? 'me:A0' : 'me:A4'}` +
  `${OPP_ME === 'rollout' ? '+opp:A4' : ''}${OPP_TUNED ? '+opp:tuned' : ''}`;
console.log(
  `PHI_SWEEP\t${BASELINE ? 'baseline' : cellName}\t${cellMult}\t` +
    `${Number.isFinite(winRate) ? (winRate * 100).toFixed(2) : 'NaN'}\t` +
    `${tally.me}\t${tally.opponent}\t${tally.draw}\t${tally.bad}\t${(ms / 1000).toFixed(1)}\t${modeTag}`,
);
console.log(`  [${modeTag}] ${label}：胜率 ${Number.isFinite(winRate) ? (winRate * 100).toFixed(1) + '%' : '—'}` +
  `（${tally.me}胜 ${tally.opponent}负 ${tally.draw}平）  平局率 ${games > 0 ? ((tally.draw / games) * 100).toFixed(1) : '—'}%` +
  `  ${(ms / 1000).toFixed(1)} s  ${((stepsTaken / ms) * 1000).toFixed(0)} 步/秒  加载 ${loadMs.toFixed(0)} ms`);
if (badNotes.length) console.log(`  ⚠️ 异常终止：${badNotes.join(' | ')}`);
if (warns.length) console.log(`  卡组/卡库告警 ${warns.length} 条（已吞）`);
