import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { KEYWORD_VALUE } from './heuristic.js';
import { resolvePhiKeyCards } from './deck-phi.js';
import { loadPhiModel, evalRolloutBatch } from '../../native/cardbot-core/index.mjs';

import { ensureRustEngineReady } from '../core/native.js';

const LOADED_MODEL_KEYS = new Set();

/** 按绝对路径与文件时间戳幂等加载 V 表模型，返回供 Rust 使用的 modelKey（无模型则返回 null）。 */
export function ensureRustModelLoaded(modelAbsPath) {
  if (!modelAbsPath) return null;
  const abs = resolve(modelAbsPath);
  if (!existsSync(abs)) return null;
  const st = statSync(abs);
  const modelKey = `${abs}|${Math.round(st.mtimeMs)}|${st.size}`;
  if (!LOADED_MODEL_KEYS.has(modelKey)) {
    loadPhiModel(modelKey, abs);
    LOADED_MODEL_KEYS.add(modelKey);
  }
  return modelKey;
}

const ROLLOUT_COPY_KEYS = [
  'steps',
  'innerSearch',
  'threatWeight',
  'lethal',
  'innerHandWeight',
  'innerComboBias',
  'stopAtFoeTurn',
  'crossTurns',
  'endTurnNoApply',
  'oppBoardAtkPenalty',
  'evolveBias',
  'wastePenalty',
  'evolveNormalBias',
  'keyCards',
  'superKeyBias',
  'evolveKeyBias',
  'superOtherBias',
  'activateBias',
  'activateHotBias',
  'activateHotCards',
  'siphonBias',
  'siphonCards',
  'hasteBias',
  'endTurnBias',
  'endTurnBiasPerAtk',
  'comboFiredBias',
  'comboPayoffBias',
  'emblemComboBias',
  'comboZeroSkip',
  'comboGateDrawWait',
  'comboBlankPenalty',
  'anathemaCards',
  'anathemaPlayAnaBias',
  'anathemaEvoMissingBias',
  'anathemaPlayAnaMinTurn',
  'anathemaPlayAnaMinTurnSecond',
];

/** 构造可供 decideTurnEnd / evalRolloutBatch 复用的持久化配置载荷。 */
export function buildRustPayloads(ctx, effDeck, { modelAbsPath = null } = {}) {
  ensureRustEngineReady();
  const modelKey = ensureRustModelLoaded(modelAbsPath);
  const d = ctx.deployOpts ?? {};

  const evalOpts = {
    weights: d.weights ?? {},
    keywords: KEYWORD_VALUE,
    keyCards: resolvePhiKeyCards(effDeck),
    ...(d.boostEffectWeight != null ? { boostEffectWeight: d.boostEffectWeight } : {}),
    ...(d.boostEffectPpValue != null ? { boostEffectPpValue: d.boostEffectPpValue } : {}),
    ...(d.boostThreatWeight != null ? { boostThreatWeight: d.boostThreatWeight } : {}),
    ...(d.boostLinear != null ? { boostLinear: Boolean(d.boostLinear) } : {}),
    ...(d.boostCapDecay != null ? { boostCapDecay: d.boostCapDecay } : {}),
    ...(d.boostXCap != null ? { boostXCap: d.boostXCap } : {}),
    ...(d.boostDedup != null ? { boostDedup: Boolean(d.boostDedup) } : {}),
    ...(d.earlyAtkTradeWeight != null ? { earlyAtkTradeWeight: d.earlyAtkTradeWeight } : {}),
    ...(d.extraPpComboValue != null ? { extraPpComboValue: Boolean(d.extraPpComboValue) } : {}),
  };

  const teConfig = {};
  for (const [k, v] of Object.entries(ctx.teLeaf?.cfg ?? {})) {
    if (typeof v === 'function' || v instanceof Map || v === undefined) continue;
    teConfig[k] = v;
  }

  const rolloutOpts = {};
  for (const k of ROLLOUT_COPY_KEYS) {
    if (d[k] !== undefined) rolloutOpts[k] = d[k];
  }

  return {
    evalOpts,
    teConfig,
    rolloutOpts,
    modelKey,
    lambda: ctx.lambda ?? 0,
  };
}


export function createRolloutPicker(opts, deck, modelAbsPath, lambda) {
  const payload = buildRustPayloads({ deployOpts: opts, lambda }, deck, { modelAbsPath });
  if (modelAbsPath && !payload.modelKey) throw new Error('Missing model: ' + modelAbsPath);
  return (state) => {
    const request = { items: [{ state, ...payload }], parallel: false };
    const [pick] = JSON.parse(evalRolloutBatch(JSON.stringify(request))).results;
    return pick.action ? { ...pick, index: pick.bestIndex } : null;
  };
}
