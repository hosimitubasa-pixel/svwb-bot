// 生产决策：把「枚举全部动作 → Φ 打分（+λ·V(s')） → 选最高」这套接进对局循环。
//
// 这套打法的胜率标尺只有一个：tools/train/bench.mjs 的 `r12mix` 臂（deck 130 上 λ=3）。
// 所以本文件的核心职责是**把 bench 那套 opts 口径原样复刻**，而不是自己发明默认值。
// 任何一处口径漂移都会让「bench 上的数字」和「真跑出来的表现」对不上，且极难归因
// （踩过的坑：漏传 `--phi-model auto` ⇒ 静默回落到 d63 的 V 表 ⇒ 78.91% 掉到 23.33%）。
//
// 与 bench 的三处关键对应（改动前请先回去看 bench.mjs L800-1020）：
//   1. opts.weights   = resolvePhi(deck)   —— deck 无 `phi` 覆盖时就是 TUNED_VALUE
//   2. opts.keywords  = KEYWORD_VALUE      —— A4 基线就是在这个口径下测的，漏了等于换表
//   3. opts.valueFn   = positionValue + λ·V —— 终局（|v| >= PHI_LEARNED_TERMINAL）不做混合
// 另外 `learnedPhiValue` 的第三参数**必须**传已加载的模型对象：它的默认值是
// data/phi-learned-d63new-pw.json（deck 63 的表），对别的卡组是错位的 V，而且不会报错。

import { existsSync } from 'node:fs';

import { decideRollout } from './rollout.js';
import {
  resolvePhi,
  resolvePhiKeyCards,
  resolveActionTuning,
  deckEndTurnNoApply,
} from './deck-phi.js';
import { KEYWORD_VALUE, positionValue } from './heuristic.js';
import { loadPhiModel, learnedPhiValue, PHI_LEARNED_TERMINAL } from './phi-learned.js';

/** 默认超参：与 bench 的 `r12mix` 臂逐位一致。 */
export const DEPLOY = Object.freeze({
  steps: 12, // rollout 单回合最大步数（bench 默认 12）
  lambda: 3, // λ·V 的混合系数（deck 130 的 phiMixLambda）
  maxActionsPerTurn: 24, // 一回合最多真的执行多少个动作（防死循环）
});

export function deployLambda(deck, over = {}) {
  const lamRaw =
    over.lambda !== undefined && over.lambda !== null
      ? Number(over.lambda)
      : Number(deck?.phiMixLambda);
  const lambda = Number.isFinite(lamRaw) ? lamRaw : DEPLOY.lambda;

  return lambda;
}

/**
 * 按卡组号找专属 V 表，顺序与 bench 的 `--phi-model auto` 完全相同（越新越优先）。
 * 找不到返回 null —— 由调用方决定是报错还是不用 V。
 *
 * 最后一级回落 `data/phi-learned-d11-blend-pw.json` 是 bench 的默认表
 * （bench.mjs L599 `p = 'data/phi-learned-d11-blend-pw.json'`）。加它是因为
 * deck 142 的专属表 `phi-learned-d142-pw.json` 已被隔离成 REJECTED（实测比默认表差），
 * 于是 `resolveDeployModelPath(142)` 会返回 null 而 `loadDeployModel` 直接抛错——
 * 也就是 bench 量的是 88.98、生产却起不来。回落这一张让两条路走同一张 V。
 * 仍然是「只认文件名」，绝不像 `learnedPhiValue` 那样静默用 deck 63 的表。
 */
export function resolveDeployModelPath(deckIndex) {
  for (const f of [
    `data/phi-learned-d${deckIndex}-pw.json`,
    `data/phi-learned-d${deckIndex}big-pw.json`,
    `data/phi-learned-d${deckIndex}pool-pw.json`,
    'data/phi-learned-d11-blend-pw.json',
  ]) {
    if (existsSync(f)) return f;
  }
  return null;
}

/**
 * 加载 V 表。**找不到就直接抛**，不静默退回默认表。
 *
 * 这是本文件里最重要的一条纪律：`learnedPhiValue(state, opts)` 不传模型时用的是
 * deck 63 的表，它不会报错、只会让策略悄悄变成另一套，实测能把 78.91% 打到 23.33%。
 * 生产路径上宁可启动失败，也不要跑一套错位的 V。
 */
export function loadDeployModel(deckIndex, modelPath) {
  const p = modelPath || (deckIndex === undefined || deckIndex === null ? null : resolveDeployModelPath(deckIndex));
  if (!p) {
    throw new Error(
      `deploy: 找不到 deck ${deckIndex} 的 V 表（期望 data/phi-learned-d${deckIndex}-pw.json）。\n` +
        '如果确实要「不用 V，只用 Φ」，请显式传 { model: null, lambda: 0 }。',
    );
  }
  if (!existsSync(p)) throw new Error(`deploy: V 表不存在：${p}`);
  return { path: p, model: loadPhiModel(p) };
}

/**
 * 复刻 bench `r12mix` 的 rollout opts。
 *
 * @param {Object} deck        卡组 JSON（含 phi / phiKeyCards / phiMixLambda / actionTuning）
 * @param {Object|null} model  已加载的 V 模型（loadDeployModel 的返回值里的 model）
 * @param {{lambda?: number, steps?: number}} [over] 覆盖项
 * @returns {Object} 可直接交给 decideRollout / scoreCandidatesRollout 的 opts
 */
export function buildDeployOpts(deck, model, over = {}) {
  const weights = resolvePhi(deck);
  const phiKeys = resolvePhiKeyCards(deck);
  const tune = resolveActionTuning(deck) || {};
  const steps = Number.isFinite(over.steps) ? over.steps : DEPLOY.steps;
  // λ 的优先级：显式覆盖 > 卡组自带 phiMixLambda > 默认 3。
  const lambda = deployLambda(deck, over);

  const opts = { weights, keywords: KEYWORD_VALUE, steps };

  // 卡组自带的动作层旋钮先铺默认；空值/空数组跳过（与 bench L984-988 同规则）。
  for (const [k, v] of Object.entries(tune)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && !v.length) continue;
    opts[k] = v;
  }
  // 「定向进化」白名单：只有当动作层真的要罚「非目标超进化」时才必须注入，
  // 否则 rollout 里 superOtherBias 的判定拿不到 keyCardSet，会把罚分打到**每一次**超进化。
  if (!opts.keyCards && Array.isArray(tune.evolveKeyCards) && tune.evolveKeyCards.length) {
    opts.keyCards = tune.evolveKeyCards;
  }
  // 这套卡组要不要把 END_TURN 候选当成「我方收手那一刻」评估。
  if (deckEndTurnNoApply(deck)) opts.endTurnNoApply = 1;

  // λ <= 0 ⇒ 纯 Φ（等价 bench 的 r12phi 臂），此时不挂 valueFn，省掉每次叶值的 V 计算。
  if (model && lambda > 0) {
    const leafOpts = { weights, keywords: KEYWORD_VALUE };
    opts.valueFn = (st) => {
      const v = learnedPhiValue(st, { weights, keyCards: phiKeys }, model);
      // 终局硬信号（直接赢/直接输）不能被 λ 缩放或混合稀释。
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(st, leafOpts) + lambda * v;
    };
  }
  return opts;
}

/**
 * 当前局面下选一个动作。返回 `{action, index, actions, scores}`，无候选时返回 null。
 * 单动作语义：调用方执行完要**重新读状态**再调一次，不要缓存 actions。
 */
export function pickDeployAction(state, ruleset, opts) {
  const r = decideRollout(state, ruleset, opts);
  if (!r || !r.action) return null;
  return r;
}

/** 动作是否就是「结束回合」。与 game-loop 的 endedTurn 保持同一判据。 */
export function isEndTurnAction(action) {
  return action?.type === 'END_TURN';
}

/**
 * 按 deploy 策略打完**我方这一整个回合**（遇到 END_TURN 或步数上限即止）。
 *
 * 每一步都重新读状态、重新校验、重新枚举 —— 与 executePlan 的安全纪律一致
 * （rollout 的搜索树是一路的模拟，真实执行后局面可能已经偏离）。
 *
 * @param {Object} state    当前局面（进循环前已过 assertNoHiddenInfo）
 * @param {{adapter: Object, ruleset: Object, opts: Object, validate: Function,
 *          assertClean?: Function, maxActions?: number}} io
 * @returns {Promise<{executed: Array, steps: Array, endedTurn: boolean, rejected: ?string}>}
 */
export async function runTurnWithDeploy(state, io) {
  const { adapter, ruleset, opts, validate, assertClean, maxActions } = io;
  const cap = Number.isFinite(maxActions) ? maxActions : DEPLOY.maxActionsPerTurn;
  const executed = [];
  const steps = [];
  let cur = state;
  let ended = false;

  for (let i = 0; i < cap; i += 1) {
    const pick = io.pick ? io.pick(cur) : pickDeployAction(cur, ruleset, opts);
    if (!pick) break;
    const action = pick.action;
    const topped = Math.max(0, ...pick.scores.map((s) => (Number.isFinite(s) ? s : -Infinity)));
    steps.push({
      index: pick.index,
      type: action.type,
      cardId: action.cardId ?? null,
      target: action.targetId ?? action.target ?? null,
      score: Number.isFinite(topped) ? Number(topped.toFixed(2)) : null,
      candidates: pick.actions.length,
    });

    if (isEndTurnAction(action)) {
      await adapter.doAction(action);
      executed.push('END_TURN');
      ended = true;
      break;
    }

    const live = assertClean ? assertClean(await adapter.readState()) : await adapter.readState();
    const v = validate(live, action, ruleset);
    if (!v.ok) {
      // 与 executePlan 同策略：非法就停手，把回合交回去，不强行打一个可能更差的动作。
      steps[steps.length - 1].rejected = v.reason;
      break;
    }
    const r = await adapter.doAction(action);
    if (!r.ok) {
      steps[steps.length - 1].rejected = `engine_rejected: ${r.note ?? ''}`;
      break;
    }
    executed.push(action.cardId ? `${action.type}:${action.cardId}` : action.type);
    cur = assertClean ? assertClean(await adapter.readState()) : await adapter.readState();
  }

  return { executed, steps, endedTurn: ended, rejected: steps.find((s) => s.rejected)?.rejected ?? null };
}
