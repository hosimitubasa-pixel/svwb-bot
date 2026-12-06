// R3b：采「同一决策点、不同候选、各自真实终局胜负」的 pairwise 数据集。
//
// == 为什么需要它 ==
// R3 的 V 用「整局胜负」当标签，学的是 P(我赢 | 局面)。而部署时 V 的职责是
// **在一个决策点的多个候选之间排序**。这两件事的差集，就是 R3 单用 V 打平 Φ
// 的根本原因：全局胜负的可分方差长在「同一时刻所有候选都一样」的那部分特征上
// （回合数、双方牌库），对 argmax 零贡献。要修这个，标签必须**在同决策点内有变化**。
//
// == 怎么拿到反事实标签 ==
// mock adapter 是确定性的：同 seed + 同我方动作序列 ⇒ 同一局面（已由
// tmp_fork_probe.mjs 验证）。所以「分叉」不必改 src/，用**重放前缀**实现：
//
//   主对局跑到终局，只记我方动作序列 trace[]
//   对选中的决策点 k、候选 c：
//     新 adapter(同 seed) → 重放 trace[0..k-1] → 执行 c → 用 A4 打到终局 → 记胜负
//
// 每个候选就此拿到「如果当时这么走，这局会怎样」的**真实结果**，而不是靠估值猜。
//
// == 特征口径 ==
// 候选特征 = `phiVector(rolloutTo(applyActionLocally(s, c)).state)`。
// 这正是部署时 `scoreCandidatesRollout` 喂给 `ensembleValue` 的那个局面
// （A4 12 步收手时的状态），所以训练/部署同口径，不制造 skew。
//
// == 为什么标签是 (胜负, 血量差) 而不是单纯胜负 ==
// 第一版只用整局胜负，结果 72% 的决策点「所有候选最后都赢」或「都输」——这局本来
// 就赢定了/输定了，选哪个候选结局一样。那样的组给不出任何偏好对，数据全废。
// 改成字典序 (win, 终局血量差)：同胜负的候选里，剩余血量多的那个更好。
// 这与 AlphaZero 用胜负当主信号、value head 学 margin 是同一个道理，
// 而且它把「这局已定」的组救回来——差别转移到了 margin 上。
//
// 输出（--out 前缀）：
//   <out>.x.f32  N × PHI_VECTOR_DIM
//   <out>.y.f32  N × 5 = [y, dpid, gid, phi, hp]
//                y∈{0,1} 该候选的终局胜负；dpid 决策点全局编号（同组内才可比）；
//                gid 局序号；phi = 该候选叶局面的 Φ 标量（baseline 排序用）；
//                hp = 终局我方血量 − 对方血量（同胜负时比较用）
//   <out>.json   元信息
//
// 用法：
//   node tools/train/tmp_pairwise.mjs --deck-index 63 --games 600 --forks 2

import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions, applyActionLocally, leaderFaceDamage } from '../../src/core/legality.js';
import { actionKey } from '../../src/core/types.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, rolloutTo } from '../../src/decide/rollout.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { makeTeLeaf, makeTeOpts, teProfileForDeck } from './te-defaults.mjs';
import { makeComboNeedOf, makeComboBonusOf } from '../../src/decide/combo-gate.js';
import { makeLeaderHealNames } from '../../src/decide/evolve-target.js';
import { loadDeployModel } from '../../src/decide/deploy.js';
import { loadPhiModel, learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { phiVector, phiVectorScore, PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { resolvePhi, resolvePhiKeyCards, describeDeckPhi, deckEndTurnNoApply, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { TUNED_VALUE, KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { makeMulligan } from '../../src/decide/mulligan.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const GAMES = Number(arg('--games', 600));
const SEED = Number(arg('--seed', 20260214));
const IDX = Number(arg('--deck-index', 63));
const MAX_TURNS = Number(arg('--max-turns', 40));
const FORKS = Number(arg('--forks', 2)); // 每局分叉几个决策点
const MIN_CAND = Number(arg('--min-cand', 3)); // 候选数低于此的决策点不分叉（信息量太少）
const STEPS = Number(arg('--steps', 12)); // 候选特征的 rollout 深度，必须与部署一致
const OPP = String(arg('--opp', 'mix50')); // heur | phi | mix50
const TEACHER = String(arg('--teacher', 'a4')).toLowerCase(); // a4 | a7
const PHI_MODEL_ARG = String(arg('--phi-model', 'auto'));
const LAMBDA_ARG = arg('--lambda', '');
const TOP_K = Math.max(2, Number(arg('--top-k', 6)) | 0);
const NODE_CAP = Math.max(500, Number(arg('--node-cap', 12000)) | 0);
const PER_FIRST_CAP = Math.max(0, Number(arg('--per-first-cap', 300)) | 0);
const FORK_NODE_CAP = Math.max(500, Number(arg('--fork-node-cap', 2000)) | 0);
const FORK_PER_FIRST_CAP = Math.max(0, Number(arg('--fork-per-first-cap', 100)) | 0);
// 反事实分叉续打的 A7 覆盖回合数（0 = 全程 A7；默认 2 = 本回合 + 下一回合纯 A7，随后 V-A4 极速收尾）。
const FORK_A7_TURNS = Math.max(0, Number(arg('--fork-a7-turns', 2)) | 0);
// 对手卡组（可选）。留空 = 镜像自对弈（历史口径，采集分布 100% 同卡组）。
// 填了 = 按局轮换的异卡组对手：V 只有在采集阶段见过「被 打脸龙 / 快攻梦魇 抢脸」
// 的局面，才可能学到换场与防守；镜像数据里这类局面根本不存在。
// 注意 `.filter(s => s !== '')` 不能省：`Number('')` 是 0，于是「不传 --opp-decks」
// 会被解析成 `[0]`（= 快攻梦魇），采集全程悄悄跑成异卡组对位而不是镜像。
// 症状是主对局 2 胜 1189 负、metadata 里 deckMode="cross"、oppDecks=[0]。
const OPP_DECKS = String(arg('--opp-decks', ''))
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s !== '')
  .map(Number)
  .filter((n) => Number.isInteger(n) && n >= 0);
const OUT = String(arg('--out', `E:/dswork/cardbot/logs/train/pw_d${IDX}`));
const MULLIGAN_PRESET = String(arg('--mulligan-preset', '')).trim();
const MULLIGAN_OBJ = MULLIGAN_PRESET ? makeMulligan(MULLIGAN_PRESET) : null;

// 权重表必须是**卡组自带的那张**（bench.mjs / tmp_loss_log.mjs 都走 resolvePhi(deck)
// = TUNED_VALUE + deck.phi 覆盖）。这里过去硬编码 `{...TUNED_VALUE, sigilWeight: 1.5}`：
// 卡组后来补的任何卡组特征（如 boostWeight）采集端都看不见，训出来的 V 与部署端
// 就不是同一张 Φ —— 这类分叉不报错，只会让权重在错误的输入分布上错位。
// 所以改为晚于 deck 加载再解析，见下方 `const WEIGHTS = resolvePhi(deck)`。
// ΦVec 的取值口径 = 只带 weights、不带 keywords（与部署一致）。
// `keyCards` 同理，在 deck 就绪后补上。
let OPT = { weights: TUNED_VALUE };

// 诊断开关：只在 PHI_DIAG=1 时累加，正常采集路径零开销、不改任何数值。
// 目的是回答「rollout 末状态上还能不能看见斩杀」，这是决定 Φ 该放什么维度的前提。
const DIAG = process.env.PHI_DIAG === '1';
const diagStat = {
  samples: 0, boardUnits: 0, canAttackUnits: 0, atkSum: 0, handArr: 0, handCards: 0,
  handKeys: new Set(), handIds: new Set(), turns: new Map(), guardUnits: 0,
  faceSum: 0, faceNonZero: 0, oppGuarded: 0, caUnits: 0, caAtkSum: 0,
  rushUnits: 0, chlUnits: 0, markTags: new Set(), unitKeys: new Set(),
};

if (!Number.isInteger(IDX) || IDX < 0) {
  process.stderr.write('--deck-index 必须是 0 起的整数\n');
  process.exit(4);
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const pool = deckLib.decks.slice();
if (IDX >= pool.length) {
  process.stderr.write(`--deck-index ${IDX} 越界（全池 ${pool.length} 套）\n`);
  process.exit(4);
}
const deck = pool[IDX];

// 异卡组对手池（--opp-decks 0,2,11）。越界/非整数直接剔除并记一条告警，
// 不静默回落成镜像——那会让「加了异卡组数据」这件事变成一句没人读的日志。
const OPP_DECK_LIST = [];
const OPP_IDX_LIST = [];
for (const i of OPP_DECKS) {
  if (!pool[i]) { warns.push(`--opp-decks ${i} 越界（全池 ${pool.length} 套），已跳过`); continue; }
  OPP_DECK_LIST.push(pool[i]);
  OPP_IDX_LIST.push(i);
}
if (OPP_DECKS.length) {
  const names = OPP_DECK_LIST.map((d) => d?.name ?? d?.id ?? '?').join(' / ');
  process.stdout.write(`[对手] 异卡组 ${OPP_DECK_LIST.length} 套：${names || '(全越界⇒回落镜像)'}\n`);
}
const oppDeckOf = (gid) => (OPP_DECK_LIST.length ? OPP_DECK_LIST[gid % OPP_DECK_LIST.length] : deck);
const oppIdxOf = (gid) => (OPP_IDX_LIST.length ? OPP_IDX_LIST[gid % OPP_IDX_LIST.length] : IDX);

// 与部署同一张 Φ：底表 TUNED_VALUE + 卡组自带覆盖（sigilWeight / boostWeight …）。
const WEIGHTS = resolvePhi(deck);
const END_TURN_NO_APPLY = deckEndTurnNoApply(deck);
const ACTION_TUNING = resolveActionTuning(deck) || {};
// 卡组 key 牌 → Φ 的 D 段两维（x.keyInHand / x.keyReady）。
// 不配 phiKeyCards 的卡组这里是 []，两维恒 0，与改造前逐位一致。
const KEY_CARDS = resolvePhiKeyCards(deck);
OPT = { weights: WEIGHTS, keyCards: KEY_CARDS };
process.stdout.write(`[Φ] keyCards ${KEY_CARDS.length} 张${KEY_CARDS.length ? `（${KEY_CARDS.join(',')}）` : ''} endTurnNoApply=${END_TURN_NO_APPLY}\n`);

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const oppPhiCache = new Map();
function oppPhiDeciderFor(oppIdx, oDeck) {
  if (oppPhiCache.has(oppIdx)) return oppPhiCache.get(oppIdx);
  const ow = resolvePhi(oDeck);
  const oKeys = resolvePhiKeyCards(oDeck);
  const oTune = resolveActionTuning(oDeck) || {};
  const oEndNoApply = deckEndTurnNoApply(oDeck);
  let oModel = null;
  const mapIdx = (oppIdx === 152)
    ? 152
    : (oppIdx === 151 || oppIdx === 150 || oppIdx === 149 || oppIdx === 142)
      ? 151
      : (oppIdx === 129 || oppIdx === 94)
        ? 129
        : (oppIdx === 145)
          ? 145
          : (oppIdx === 156)
            ? 156
            : (oppIdx === 153 || oppIdx === 57 || oppIdx === 51)
              ? 153
            : (oppIdx === 155)
              ? 155
              : (oppIdx === 63 || oppIdx === 147)
                ? 63
                : -1;
  if (mapIdx >= 0) {
    try { oModel = loadDeployModel(mapIdx).model; } catch {}
  }
  const oLam = Number.isFinite(Number(oDeck?.phiMixLambda)) ? Number(oDeck.phiMixLambda) : 1;
  const oLeafOpts = { weights: ow, keywords: KEYWORD_VALUE };
  const oValFn = (oModel && oLam > 0)
    ? (st) => {
        const v = learnedPhiValue(st, { weights: ow, keyCards: oKeys }, oModel);
        if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
        return positionValue(st, oLeafOpts) + oLam * v;
      }
    : undefined;
  const rOpts = {
    steps: 12,
    weights: ow,
    keywords: KEYWORD_VALUE,
    ...oTune,
    ...(oEndNoApply ? { endTurnNoApply: 1 } : {}),
    ...(oValFn ? { valueFn: oValFn } : {}),
  };
  const fn = (state, rs) => {
    const { actions, scores } = scoreCandidatesRollout(state, rs, rOpts);
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };
  oppPhiCache.set(oppIdx, fn);
  return fn;
}

// 我的策略固定 A4 12 步（= 部署策略）。主对局与分叉后的续手都用它，
// 否则「候选的价值」是在一个和部署不同的后续策略下量出来的。
const ROLLOUT_OPTS = {
  steps: STEPS,
  weights: WEIGHTS,
  keywords: KEYWORD_VALUE,
  ...ACTION_TUNING,
  ...(END_TURN_NO_APPLY ? { endTurnNoApply: 1 } : {}),
};
const a4Decider = (state) => {
  const { actions, scores } = scoreCandidatesRollout(state, ruleset, ROLLOUT_OPTS);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// A7 教师：用部署口径的 V 表 + teProfileForDeck(deck) 驱动主对局、候选初筛与分叉续打。
// 候选特征直接取 A7 perFirst 的真回合末终局状态（phiVector(endSt)），与 A7 部署叶值 100% 同口径。
let a7MainDecider = null;
let a7ForkDecider = null;
let a7SelectCandidates = null;
let a7TeacherInfo = null;

if (TEACHER === 'a7') {
  let teacherModel = null;
  let teacherModelPath = 'none';
  if (PHI_MODEL_ARG && PHI_MODEL_ARG !== 'none' && PHI_MODEL_ARG !== '0') {
    if (PHI_MODEL_ARG === 'auto') {
      const loaded = loadDeployModel(IDX);
      teacherModel = loaded.model;
      teacherModelPath = loaded.path;
    } else {
      teacherModel = loadPhiModel(PHI_MODEL_ARG);
      teacherModelPath = PHI_MODEL_ARG;
    }
  }
  const lam = LAMBDA_ARG !== '' ? Number(LAMBDA_ARG) : (Number.isFinite(Number(deck?.phiMixLambda)) ? Number(deck.phiMixLambda) : 1);
  const leafOpts = { weights: WEIGHTS, keywords: KEYWORD_VALUE };
  const baseValueFn = (teacherModel && lam > 0)
    ? (st) => {
        const v = learnedPhiValue(st, { weights: WEIGHTS, keyCards: KEY_CARDS }, teacherModel);
        if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
        return positionValue(st, leafOpts) + lam * v;
      }
    : (st) => positionValue(st, leafOpts);

  const prof = teProfileForDeck(deck);
  const comboNeedOf = prof.comboGateW ? makeComboNeedOf(cards) : null;
  const comboBonusOf = prof.comboGateW ? makeComboBonusOf(cards) : null;
  const foeHealNames = prof.evolveTargetW ? makeLeaderHealNames(cards) : null;
  const teLeafObj = makeTeLeaf(baseValueFn, {
    ...prof,
    ...(comboNeedOf ? { comboNeedOf } : {}),
    ...(comboBonusOf ? { comboBonusOf } : {}),
    ...(foeHealNames ? { foeHealNames } : {}),
  });
  const baseTeOpts = makeTeOpts(teLeafObj.valueFn, {
    ...(comboNeedOf ? { comboNeedOf } : {}),
    ...(prof.foolSevoBeforeDrawW ? { trackSevoOrder: true } : {}),
  });

  const runA7 = (state, nodeCap, perFirstCap, extra = {}) => {
    teLeafObj.refresh(state);
    return enumerateTurnEnds(state, ruleset, {
      ...baseTeOpts,
      nodeCap,
      perFirstCap,
      ...extra,
    });
  };

  // 回合计划缓存：同一回合内 A7 起点已枚举整回合最优 moves 序列。
  // 只要发生任何牌库抽牌、新牌入手牌、换回合或计划失效，立刻作废缓存重跑 A7，确保抽牌后即时按真牌调整决策。
  const handCountsOf = (st) => {
    const m = new Map();
    for (const c of Array.isArray(st?.me?.hand) ? st.me.hand : []) {
      const id = String(c?.cardId ?? c?.id ?? '');
      m.set(id, (m.get(id) || 0) + 1);
    }
    return m;
  };
  const hasNewCardInHand = (cur, prev) => {
    if (!prev) return true;
    for (const [id, cnt] of cur.entries()) {
      if (cnt > (prev.get(id) || 0)) return true;
    }
    return false;
  };
  const makeCachedA7 = (nodeCap, perFirstCap) => {
    let planTurn = -1;
    let planQueue = [];
    let planDeckCount = -1;
    let planHandCounts = null;
    const reset = () => { planTurn = -1; planQueue = []; planDeckCount = -1; planHandCounts = null; };
    const decide = (state) => {
      const acts = enumerateActions(state, ruleset);
      if (acts.length <= 1) {
        reset();
        return acts[0] ?? { type: 'END_TURN' };
      }
      const curTurn = Number(state?.turn ?? 0);
      const curDeckCount = Number(state?.me?.deckCount ?? -1);
      const curHandCounts = handCountsOf(state);
      if (
        planTurn === curTurn &&
        planQueue.length > 0 &&
        curDeckCount === planDeckCount &&
        !hasNewCardInHand(curHandCounts, planHandCounts)
      ) {
        const nextPlanned = planQueue.shift();
        const wantKey = actionKey(nextPlanned);
        const match = acts.find((a) => actionKey(a) === wantKey);
        if (match) {
          planDeckCount = curDeckCount;
          planHandCounts = curHandCounts;
          return match;
        }
      }
      reset();
      const r = runA7(state, nodeCap, perFirstCap);
      if (Number.isInteger(r.index) && acts[r.index]) {
        planTurn = curTurn;
        planDeckCount = curDeckCount;
        planHandCounts = curHandCounts;
        planQueue = Array.isArray(r.moves) && r.moves.length > 1
          ? r.moves.slice(1)
          : [];
        if (acts[r.index]?.type !== 'END_TURN' && planQueue.length === 0) {
          planQueue.push({ type: 'END_TURN' });
        }
        return acts[r.index];
      }
      return a4Decider(state);
    };
    decide.reset = reset;
    return decide;
  };

  const vRolloutOpts = { ...ROLLOUT_OPTS, valueFn: baseValueFn };
  const vA4Decider = (state) => {
    const { actions, scores } = scoreCandidatesRollout(state, ruleset, vRolloutOpts);
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };

  a7MainDecider = makeCachedA7(NODE_CAP, PER_FIRST_CAP);
  const rawA7Fork = makeCachedA7(FORK_NODE_CAP, FORK_PER_FIRST_CAP);
  let forkStartTurn = -1;
  a7ForkDecider = (state) => {
    const curTurn = Number(state?.turn ?? 0);
    if (forkStartTurn < 0) forkStartTurn = curTurn;
    if (FORK_A7_TURNS > 0 && curTurn >= forkStartTurn + FORK_A7_TURNS) {
      return vA4Decider(state);
    }
    return rawA7Fork(state);
  };
  a7ForkDecider.reset = () => {
    forkStartTurn = -1;
    rawA7Fork.reset();
  };

  a7SelectCandidates = (state, acts) => {
    const r = runA7(state, NODE_CAP, PER_FIRST_CAP, { perFirst: 1 });
    const pf = r.perFirst;
    if (!(pf instanceof Map) || pf.size < 2) return null;
    const items = [];
    for (const [idx, entry] of pf.entries()) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= acts.length || !entry?.st) continue;
      items.push({ idx, action: acts[idx], v: Number(entry.v ?? -Infinity), endSt: entry.st });
    }
    items.sort((a, b) => b.v - a.v);
    const picked = [];
    const seenIdx = new Set();
    const add = (it) => {
      if (!it || seenIdx.has(it.idx)) return;
      seenIdx.add(it.idx);
      picked.push(it);
    };
    if (Number.isInteger(r.index)) add(items.find((x) => x.idx === r.index));
    for (const it of items) {
      if (picked.length >= TOP_K) break;
      add(it);
    }
    const endIt = items.find((x) => x.action?.type === 'END_TURN');
    if (endIt) add(endIt);
    return picked;
  };

  a7TeacherInfo = {
    model: teacherModelPath,
    lambda: lam,
    nodeCap: NODE_CAP,
    perFirstCap: PER_FIRST_CAP,
    forkNodeCap: FORK_NODE_CAP,
    forkPerFirstCap: FORK_PER_FIRST_CAP,
    forkA7Turns: FORK_A7_TURNS,
    topK: TOP_K,
  };
  process.stdout.write(
    `[教师] A7（model=${teacherModelPath} λ=${lam} main=${NODE_CAP}/${PER_FIRST_CAP} fork=${FORK_NODE_CAP}/${FORK_PER_FIRST_CAP} turns=${FORK_A7_TURNS} topK=${TOP_K}）\n`,
  );
}

const mainDecider = TEACHER === 'a7' ? a7MainDecider : a4Decider;
const forkDecider = TEACHER === 'a7' ? a7ForkDecider : a4Decider;

// 按局分配对手，局内固定（与 tmp_phi_vec.mjs 同口径）。
const oppByGame = new Map();
function opponentFor(gid) {
  const key = String(gid);
  const pDec = oppPhiDeciderFor(oppIdxOf(gid), oppDeckOf(gid));
  if (!oppByGame.has(key)) oppByGame.set(key, oppByGame.size % 2 === 0 ? heuristicDecider : pDec);
  const fn = oppByGame.get(key);
  if (OPP === 'heur') return heuristicDecider;
  if (OPP === 'phi') return pDec;
  return fn;
}

const MAX_STEPS_PER_GAME = 400;

function makeAdapter(gid) {
  return createMockAdapter({
    ruleset,
    cards,
    decks: [deck, oppDeckOf(gid)],
    seed: SEED + gid * 7919,
    gameId: `pw-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: opponentFor(gid),
    ...(MULLIGAN_OBJ ? { mulligan: MULLIGAN_OBJ } : {}),
  });
}

/**
 * 分叉：重放 trace 的前 k 个动作，再执行 action，然后 A4 打到终局。
 * @returns {{winner: string|null, hp: number, steps: number}}
 */
async function finishFrom(gid, trace, k, action) {
  const ad = makeAdapter(gid);
  let ok = true;
  for (let i = 0; i < k; i += 1) {
    const r = await ad.doAction(trace[i]);
    if (!r.ok) {
      ok = false;
      break;
    }
  }
  if (!ok) return { winner: null, hp: 0, steps: 0, replayFailed: true };
  if (action) {
    const r = await ad.doAction(action);
    if (!r.ok) return { winner: null, hp: 0, steps: 0, rejected: r.note };
  }
  let steps = 0;
  if (typeof forkDecider.reset === 'function') forkDecider.reset();
  for (let s = 0; s < MAX_STEPS_PER_GAME; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const act = forkDecider(st);
    const r = await ad.doAction(act);
    steps += 1;
    if (!r.ok) break;
  }
  const res = ad.result();
  // 终局血量差：胜负之外的第二个比较维度。mock 的 result() 不带血量，只能再读一次状态。
  let hp = 0;
  try {
    const st = await ad.readState();
    hp = (Number(st?.me?.health) || 0) - (Number(st?.opponent?.health) || 0);
  } catch {
    hp = 0;
  }
  return { winner: res?.winner ?? null, hp, steps };
}

/** 候选特征：与部署同口径的叶局面 ΦVec。 */
function candidateFeatures(state, action) {
  let rolled;
  if (END_TURN_NO_APPLY && action?.type === 'END_TURN') {
    rolled = { state };
  } else {
    let next;
    try {
      next = applyActionLocally(state, action, ruleset);
    } catch {
      next = state;
    }
    rolled = rolloutTo(next, ruleset, ROLLOUT_OPTS);
  }
  if (DIAG) {
    const s2 = rolled.state;
    const bd = Array.isArray(s2?.me?.board) ? s2.me.board : [];
    const hd = s2?.me?.hand;
    diagStat.samples += 1;
    diagStat.boardUnits += bd.length;
    diagStat.canAttackUnits += bd.filter((u) => u?.canAttack).length;
    diagStat.guardUnits += bd.filter((u) => Array.isArray(u?.grants) && u.grants.includes('guard')).length;
    diagStat.atkSum += bd.reduce((a, u) => a + (Number(u?.attack) || 0), 0);
    if (Array.isArray(hd)) {
      diagStat.handArr += 1;
      diagStat.handCards += hd.length;
      for (const c of hd) {
        if (c && typeof c === 'object') for (const k of Object.keys(c)) diagStat.handKeys.add(k);
        const id = c?.cardId ?? c?.id ?? c?.card?.id;
        if (id) diagStat.handIds.add(String(id));
      }
    }
    const t = String(s2?.turn);
    diagStat.turns.set(t, (diagStat.turns.get(t) ?? 0) + 1);

    // 斩杀维的四个可能卡点，逐个计数，定位到底是哪一条把 face 压成 0
    const opp = Array.isArray(s2?.opponent?.board) ? s2.opponent.board : [];
    const face = leaderFaceDamage(s2);
    diagStat.faceSum += face;
    if (face > 0) diagStat.faceNonZero += 1;
    const oppGuard = opp.filter((m) => (m?.health ?? 0) > 0
      && ((Array.isArray(m?.grants) && m.grants.includes('guard'))
        || (Array.isArray(m?.tempGrants) && m.tempGrants.includes('guard')))).length;
    if (oppGuard > 0) diagStat.oppGuarded += 1;
    for (const u of bd) {
      if (!u) continue;
      if (u.canAttack) diagStat.caUnits += 1;
      const g = Array.isArray(u.grants) ? u.grants : [];
      if (g.includes('rush')) diagStat.rushUnits += 1;
      if (g.includes('canHitLeader')) diagStat.chlUnits += 1;
      if (Array.isArray(u.marks)) for (const mk of u.marks) diagStat.markTags.add(String(mk));
      for (const k of Object.keys(u)) diagStat.unitKeys.add(k);
    }
    diagStat.caAtkSum += bd.filter((u) => u?.canAttack).reduce((a, u) => a + (Number(u?.attack) || 0), 0);
  }
  const vec = phiVector(rolled.state, OPT);
  return { vec, leafPhi: phiVectorScore(vec) };
}

const rows = [];
let nFork = 0;
let nCandTotal = 0;
let nReplayFail = 0;
let nRejected = 0;
let nDraw = 0;
let mainWin = 0;
let mainLoss = 0;
let mainDraw = 0;
let nNoInfo = 0; // 该决策点所有候选胜负相同 ⇒ 没有偏好信息

for (let gid = 0; gid < GAMES; gid += 1) {
  // ---- 主对局：跑完，只记我方动作序列 ----
  const trace = [];
  const candCounts = [];
  const pointStates = [];
  {
    const ad = makeAdapter(gid);
    if (typeof mainDecider.reset === 'function') mainDecider.reset();
    for (let s = 0; s < MAX_STEPS_PER_GAME; s += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const acts = enumerateActions(st, ruleset);
      candCounts.push(acts.length);
      pointStates.push(null); // 状态对象太大，不留在内存里；分叉时重放到同一点再枚举
      const act = mainDecider(st);
      trace.push(act);
      const r = await ad.doAction(act);
      if (!r.ok) break;
    }
    const res = ad.result();
    if (res?.winner === 'me') mainWin += 1;
    else if (res?.winner === 'opponent') mainLoss += 1;
    else mainDraw += 1;
  }
  if (trace.length === 0) continue;

  // ---- 选分叉点：候选数够、且均匀铺开（避免全挤在第一回合）----
  const eligible = [];
  for (let k = 0; k < candCounts.length; k += 1) if (candCounts[k] >= MIN_CAND) eligible.push(k);
  if (eligible.length === 0) continue;
  const picks = [];
  const want = Math.min(FORKS, eligible.length);
  for (let i = 0; i < want; i += 1) {
    // 均匀取：第一个点取 1/3 处，往后每 FORKS 个取一个，避开开头（候选少、信息少）
    const t = Math.floor(((i + 1) / (want + 1)) * eligible.length);
    const k = eligible[Math.min(eligible.length - 1, t)];
    if (!picks.includes(k)) picks.push(k);
  }

  for (const k of picks) {
    // 重放前缀，枚举该点候选
    const ad = makeAdapter(gid);
    let ok = true;
    for (let i = 0; i < k; i += 1) {
      const r = await ad.doAction(trace[i]);
      if (!r.ok) {
        ok = false;
        break;
      }
    }
    if (!ok) {
      nReplayFail += 1;
      continue;
    }
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (acts.length < 2) continue;

    const dpid = nFork;
    nFork += 1;
    const group = [];
    if (TEACHER === 'a7' && a7SelectCandidates) {
      const picked = a7SelectCandidates(st, acts);
      const list = picked && picked.length >= 2
        ? picked
        : acts.map((action) => ({ action, endSt: null }));
      for (const item of list) {
        const feat = item.endSt
          ? (() => {
              const vec = phiVector(item.endSt, OPT);
              return { vec, leafPhi: phiVectorScore(vec) };
            })()
          : candidateFeatures(st, item.action);
        const out = await finishFrom(gid, trace, k, item.action);
        if (out.replayFailed) {
          nReplayFail += 1;
          continue;
        }
        if (out.rejected) {
          nRejected += 1;
          continue;
        }
        if (out.winner !== 'me' && out.winner !== 'opponent') {
          nDraw += 1;
          continue;
        }
        group.push({ vec: feat.vec, leafPhi: feat.leafPhi, y: out.winner === 'me' ? 1 : 0, hp: out.hp });
      }
    } else {
      for (const action of acts) {
        const { vec, leafPhi } = candidateFeatures(st, action);
        const out = await finishFrom(gid, trace, k, action);
        if (out.replayFailed) {
          nReplayFail += 1;
          continue;
        }
        if (out.rejected) {
          nRejected += 1;
          continue;
        }
        if (out.winner !== 'me' && out.winner !== 'opponent') {
          nDraw += 1;
          continue;
        }
        group.push({ vec, leafPhi, y: out.winner === 'me' ? 1 : 0, hp: out.hp });
      }
    }
    nCandTotal += group.length;
    if (group.length < 2) continue;
    // 组内可分 = 至少两个候选的 (胜负, 血量差) 不同。全同则该点零信息。
    const keys = new Set(group.map((r) => `${r.y}|${r.hp}`));
    if (keys.size < 2) {
      nNoInfo += 1;
      continue;
    }
    for (const r of group) rows.push({ ...r, dpid, gid });
  }

  const logEvery = TEACHER === 'a7' ? 15 : 50;
  if ((gid + 1) % logEvery === 0) {
    const sec = (performance.now() - t0) / 1000;
    process.stdout.write(
      `  ${gid + 1}/${GAMES} 局  分叉点 ${nFork}  样本 ${rows.length}  用时 ${sec.toFixed(0)}s\n`,
    );
  }
}

// ---- 落盘 ----
const n = rows.length;
const dim = PHI_VECTOR_DIM;
const xAll = new Float32Array(n * dim);
const yAll = new Float32Array(n * 5);
for (let i = 0; i < n; i += 1) {
  const r = rows[i];
  xAll.set(r.vec, i * dim);
  yAll[i * 5 + 0] = r.y;
  yAll[i * 5 + 1] = r.dpid;
  yAll[i * 5 + 2] = r.gid;
  yAll[i * 5 + 3] = r.leafPhi;
  yAll[i * 5 + 4] = r.hp;
}
writeFileSync(`${OUT}.x.f32`, Buffer.from(xAll.buffer, xAll.byteOffset, xAll.byteLength));
writeFileSync(`${OUT}.y.f32`, Buffer.from(yAll.buffer, yAll.byteOffset, yAll.byteLength));

// 可分的偏好对数：同一 dpid 内 (胜负, 血量差) 不同的候选对
let nPairs = 0;
{
  const byDp = new Map();
  for (const r of rows) {
    if (!byDp.has(r.dpid)) byDp.set(r.dpid, []);
    byDp.get(r.dpid).push(r);
  }
  for (const rs of byDp.values()) {
    for (let i = 0; i < rs.length; i += 1) {
      for (let j = i + 1; j < rs.length; j += 1) {
        if (rs[i].y !== rs[j].y || rs[i].hp !== rs[j].hp) nPairs += 1;
      }
    }
  }
}

const info = {
  deckIndex: IDX,
  deckName: deck?.name ?? null,
  mode: 'pairwise-counterfactual',
  games: GAMES,
  mainWin,
  mainLoss,
  mainDraw,
  forks: nFork,
  samples: n,
  pairs: nPairs,
  dim,
  names: PHI_VECTOR_NAMES,
  minCand: MIN_CAND,
  forking: FORKS,
  steps: STEPS,
  seed: SEED,
  maxTurns: MAX_TURNS,
  opp: OPP,
  // 这两项是审计线索，必须写**实际用的**而不是写死的历史值：
  // 采集端过去写死 'sg(TUNED+sigil1.5)' / 'mirror'，卡组补了 boostWeight、
  // 对手换成异卡组之后这里照样那么写，等于让后人按错误的分布去解释这份数据。
  weights: `deckPhi(${describeDeckPhi(deck)})`,
  teacher: TEACHER,
  ...(a7TeacherInfo ? { a7Teacher: a7TeacherInfo } : {}),
  policy: TEACHER === 'a7'
    ? `A7 turn-ends teacher (main ${NODE_CAP}/${PER_FIRST_CAP}, fork ${FORK_NODE_CAP}/${FORK_PER_FIRST_CAP}, topK ${TOP_K})`
    : 'A4-12 rollout (both main & fork continuation)',
  deckMode: OPP_DECK_LIST.length ? 'cross' : 'mirror',
  oppDecks: OPP_DECKS,
  seatMode: 'alternate',
  drop: { replayFailed: nReplayFail, rejected: nRejected, draw: nDraw, groupsWithNoPreference: nNoInfo },
  warns: warns.slice(0, 5),
  totalSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
};
writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 2));

process.stdout.write(
  `[导出] ${OUT}\n` +
    `  主对局 ${GAMES}（胜 ${mainWin} / 负 ${mainLoss} / 平 ${mainDraw}）\n` +
    `  分叉点 ${nFork}  候选 ${nCandTotal}  可用样本 ${n}  可分偏好对 ${nPairs}\n` +
    `  丢弃：重放失败 ${nReplayFail} / 被拒 ${nRejected} / 平局 ${nDraw} / 无偏好组 ${nNoInfo}\n` +
    `  用时 ${info.totalSec} s\n`,
);

if (DIAG) {
  const S = diagStat.samples || 1;
  const turnRows = [...diagStat.turns.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
    .map(([t, c]) => `turn=${t}:${(c / S * 100).toFixed(1)}%`).join(' ');
  process.stdout.write(
    '\n=== PHI_DIAG（rollout 末状态的构成，决定 Φ 能不能看见斩杀）===\n' +
      `  样本 ${diagStat.samples}\n` +
      `  我方随从 ${(diagStat.boardUnits / S).toFixed(2)} 只/样本，其中 canAttack=${(diagStat.canAttackUnits / S).toFixed(3)} 只` +
      `（占 ${(diagStat.boardUnits ? diagStat.canAttackUnits / diagStat.boardUnits * 100 : 0).toFixed(1)}%），` +
      `guard ${(diagStat.guardUnits / S).toFixed(3)} 只\n` +
      `  我方场面总攻击力 ${(diagStat.atkSum / S).toFixed(2)}/样本\n` +
      `  我方 hand 是数组的样本 ${(diagStat.handArr / S * 100).toFixed(1)}%，平均牌数 ${(diagStat.handCards / S).toFixed(2)}\n` +
      `  hand 元素键名 ${[...diagStat.handKeys].slice(0, 12).join(', ')}\n` +
      `  hand 里见过的 cardId 个数 ${diagStat.handIds.size}\n` +
      `  ${turnRows}\n` +
      '\n  --- 斩杀维定位 ---\n' +
      `  leaderFaceDamage 均值 ${(diagStat.faceSum / S).toFixed(3)}，非零样本 ${(diagStat.faceNonZero / S * 100).toFixed(1)}%\n` +
      `  canAttack 单位 ${(diagStat.caUnits / S).toFixed(3)} 只，其攻击力和 ${(diagStat.caAtkSum / S).toFixed(2)}\n` +
      `  对方有活 guard 的样本 ${(diagStat.oppGuarded / S * 100).toFixed(1)}%（这会直接把 face 判成 0）\n` +
      `  我方带 rush ${(diagStat.rushUnits / S).toFixed(3)} 只，带 canHitLeader ${(diagStat.chlUnits / S).toFixed(3)} 只\n` +
      `  随从对象的键名 ${[...diagStat.unitKeys].slice(0, 16).join(', ')}\n` +
      `  随从 marks 见过的标签 ${[...diagStat.markTags].slice(0, 16).join(', ') || '（无 marks 字段）'}\n`,
  );
}
