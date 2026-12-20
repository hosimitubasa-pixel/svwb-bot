// Rust 原生引擎 (native/cardbot-core) 训练/评测桥接封装
//
// 要点：
// 1. native/cardbot-core 内部 ENGINE 为进程级共享单例，必须由主线程在创建 worker 前
//    调用一次 ensureRustEngineReady()，worker 内仅做只读探活（绝不覆盖重设 ENGINE）。
// 2. modelKey 携带 mtimeMs 与文件字节大小，避免训练覆盖 cand/out 模型文件后命中旧缓存。

import {
  decideTurnEnd,
  evalRolloutBatch,
  evalMatchesBatch,
  pairMatchesBatch,
  harvestCounterfactualBatch,
  simulateGameDebug,
  discoverBrilliantMovesBatch,
} from '../../native/cardbot-core/index.mjs';

import { ensureRustEngineReady } from '../../src/core/native.js';
export { ensureRustEngineReady };
export { ensureRustModelLoaded, buildRustPayloads } from '../../src/decide/native-rollout.js';

/** 将 JS teOpts（含覆盖项）规范化为 Rust TurnEndsOpts JSON 结构。 */
export function buildTurnEndsOptsPayload(teOpts = {}, overrides = {}) {
  const o = { ...teOpts, ...overrides };
  const rawCap = Number(o.nodeCap);
  return {
    nodeCap: Number.isFinite(rawCap) && rawCap > 0 ? Math.trunc(rawCap) : 12000,
    perFirstCap: Math.max(0, Math.trunc(Number(o.perFirstCap ?? 0) || 0)),
    maxMoves: Math.max(1, Math.trunc(Number(o.maxMoves ?? 20) || 20)),
    threatWeight: Number(o.threatWeight ?? 1.0),
    lethal: Number(o.lethal ?? 1000),
    prune: Number(o.prune ?? 0),
    dedupe: Number(o.dedupe ?? 1),
    drawCap: Math.max(0, Math.trunc(Number(o.drawCap ?? 2) || 0)),
    pruneBoard: Number(o.pruneBoard ?? 0),
    clearGuard: Number(o.clearGuard ?? 0.5),
    clearTurn: Math.trunc(Number(o.clearTurn ?? 4) || 4),
    oppBoardAtkPenalty: Number(o.oppBoardAtkPenalty ?? 0),
    wastePpPenalty: Number(o.wastePpPenalty ?? 0),
    penaltyGapMin: Number(o.penaltyGapMin ?? 0),
    penaltyOnMustClear: Number(o.penaltyOnMustClear ?? 0),
    minStopDepth: Math.max(0, Math.trunc(Number(o.minStopDepth ?? 0) || 0)),
    stopOnlyLeaf: Number(o.stopOnlyLeaf ?? 0),
    tieBreak: o.tieBreak ?? 'first',
    topK: Math.max(0, Math.trunc(Number(o.topK ?? 0) || 0)),
    trackClear: Number(o.trackClear ?? 0),
    perFirst: Number(o.perFirst ?? 0),
    perFirstMinFoe: Number(o.perFirstMinFoe ?? 0),
    hashCombo: Boolean(o.hashCombo),
    useComboNeed: Boolean(o.useComboNeed),
    trackSevoOrder: Boolean(o.trackSevoOrder),
    replyTopK: Math.max(0, Math.trunc(Number(o.replyTopK ?? 0) || 0)),
    replyWeight: Number(o.replyWeight ?? 0.45),
    replyNodeCap: Math.max(48, Math.trunc(Number(o.replyNodeCap ?? 120) || 120)),
    replyThreatRatio: Number(o.replyThreatRatio ?? 0),
    keyCardTopK: Math.min(3, Math.max(0, Math.trunc(Number(o.keyCardTopK) || 0))),
    followupNodeCap: Math.min(2000, Math.max(0, Math.trunc(Number(o.followupNodeCap) || 0))),
  };
}

/** 调用 Rust 原生引擎执行单局面 TurnEnds 全枚举搜索。 */
export function rustSearchTurnEnds(state, payloads, teOpts, optsOverride = {}) {
  const req = {
    state,
    evalOpts: payloads.evalOpts,
    modelKey: payloads.modelKey,
    lambda: payloads.lambda,
    teConfig: payloads.teConfig,
    opts: buildTurnEndsOptsPayload(teOpts, optsOverride),
  };
  return JSON.parse(decideTurnEnd(JSON.stringify(req)));
}

/** 调用 Rust 原生引擎执行单局面 12 步 rollout 决策，直接返回 Rust 动作。 */
export function rustPickRollout(state, payloads) {
  const req = {
    items: [
      {
        state,
        evalOpts: payloads.evalOpts,
        modelKey: payloads.modelKey,
        lambda: payloads.lambda,
        rolloutOpts: payloads.rolloutOpts,
      },
    ],
    parallel: false,
  };
  const parsed = JSON.parse(evalRolloutBatch(JSON.stringify(req)));
  const act = parsed.results?.[0]?.action;
  return act ?? { type: 'END_TURN' };
}

/** 批量并行模拟单卡组对局（Rust rayon 整局模拟器，无需 Node Worker）。 */
export function rustEvalMatchesBatch(req) {
  ensureRustEngineReady();
  return JSON.parse(evalMatchesBatch(JSON.stringify(req)));
}

/** 批量并行模拟联赛配对赛（Rust rayon）。 */
export function rustPairMatchesBatch(req) {
  ensureRustEngineReady();
  return JSON.parse(pairMatchesBatch(JSON.stringify(req)));
}

/** 批量并行执行反事实决策点分叉 PhiVec 采样（Rust rayon，并按需直写 .x.f32/.y.f32/.json）。 */
export function rustHarvestCounterfactualBatch(req) {
  ensureRustEngineReady();
  return JSON.parse(harvestCounterfactualBatch(JSON.stringify(req)));
}

/** 单局同种子调试模拟（用于 JS <-> Rust 1:1 语义一致性验收）。 */
export function rustSimulateGameDebug(req) {
  ensureRustEngineReady();
  return JSON.parse(simulateGameDebug(JSON.stringify(req)));
}

/** 批量并行在 Rust 原生模拟器中挖掘人类盲区妙手（CRN 多牌序 Rollout）。 */
export function rustDiscoverBrilliantMovesBatch(req) {
  ensureRustEngineReady();
  return JSON.parse(discoverBrilliantMovesBatch(JSON.stringify(req)));
}
