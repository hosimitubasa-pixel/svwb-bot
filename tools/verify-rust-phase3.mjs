// Phase 3 三层黄金对拍 + 性能基准验证脚本：
//   Tier 1: te-leaf (全 10 强 teProfile + 专用 MLP V 表) >= 500 样本，max |err| < 1e-3
//   Tier 2: enumerateTurnEnds 300~500 真实多职业局面同配置对拍（exact 叶值 < 1e-3，首步匹配 >= 99%）
//           并测 nodeCap=8000 单线程 Rust 纯搜索均耗时 (目标 <= 2.0 ms) 与 rayon 并行加速比
//   Tier 3: rollout / r12mix 兜底路径 >= 100 局面（含 10 强 + svwb-龟-证据皇家-01）对拍

import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions, applyActionLocally } from '../src/core/legality.js';
import { actionKey } from '../src/core/types.js';
import { KEYWORD_VALUE, positionValue } from '../src/decide/heuristic.js';
import { decideRollout } from '../src/decide/rollout.js';
import { enumerateTurnEnds } from '../src/decide/turn-ends.js';
import { resolvePhiKeyCards } from '../src/decide/deck-phi.js';
import { loadLeagueRoster, normalizeDeck } from './train/meta-pool.mjs';
import {
  applyArchetypePhiToDeck,
  buildTeContext,
  describeModelForDeck,
} from './train/decider-factory.mjs';
import { TE_OPTS_DEFAULTS } from './train/te-defaults.mjs';
import {
  initEngine,
  loadPhiModel as rustLoadPhiModel,
  evalTeLeafBatch,
  searchTurnEndsBatch,
  evalRolloutBatch,
} from '../native/cardbot-core/index.mjs';

const EPS = 1e-3;
const MATCH_MIN_RATE = 0.99;

function makeRng(seed = 20260309) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

function buildEvalOptsPayload(ctx, effDeck) {
  const w = ctx.deployOpts?.weights ?? {};
  const d = ctx.deployOpts ?? {};
  return {
    weights: w,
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
}

function sanitizeTeConfig(cfg) {
  const out = {};
  for (const [k, v] of Object.entries(cfg || {})) {
    if (typeof v === 'function' || v instanceof Map) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function buildRolloutOptsPayload(deployOpts) {
  const d = deployOpts || {};
  const copyKeys = [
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
  const out = {};
  for (const k of copyKeys) {
    if (d[k] !== undefined) out[k] = d[k];
  }
  return out;
}

function buildTurnEndsOptsPayload(teOpts) {
  return {
    nodeCap: teOpts.nodeCap,
    perFirstCap: teOpts.perFirstCap,
    maxMoves: teOpts.maxMoves,
    threatWeight: teOpts.threatWeight,
    lethal: teOpts.lethal ?? 1000,
    prune: teOpts.prune ?? 0,
    dedupe: teOpts.dedupe ?? 1,
    drawCap: teOpts.drawCap ?? 2,
    pruneBoard: teOpts.pruneBoard ?? 0,
    clearGuard: teOpts.clearGuard ?? 0.5,
    clearTurn: teOpts.clearTurn ?? 4,
    oppBoardAtkPenalty: teOpts.oppBoardAtkPenalty ?? 0,
    wastePpPenalty: teOpts.wastePpPenalty ?? 0,
    penaltyGapMin: teOpts.penaltyGapMin ?? 0,
    penaltyOnMustClear: teOpts.penaltyOnMustClear ?? 0,
    minStopDepth: teOpts.minStopDepth ?? 0,
    stopOnlyLeaf: teOpts.stopOnlyLeaf ?? 0,
    tieBreak: teOpts.tieBreak ?? 'first',
    topK: teOpts.topK ?? 0,
    trackClear: teOpts.trackClear ?? 0,
    perFirst: teOpts.perFirst ?? 0,
    perFirstMinFoe: teOpts.perFirstMinFoe ?? 0,
    hashCombo: Boolean(teOpts.hashCombo),
    useComboNeed: Boolean(teOpts.useComboNeed),
    trackSevoOrder: Boolean(teOpts.trackSevoOrder),
  };
}

function initContextsAndModels(cards, ruleset) {
  const roster = loadLeagueRoster({ mode: 'top10' });
  const extraDeckPath = 'data/decks/svwb-龟-证据皇家-01.json';
  const extraRaw = JSON.parse(readFileSync(extraDeckPath, 'utf8'));
  const extraDeck = normalizeDeck(extraRaw, 'svwb-龟-证据皇家-01');

  const decks = [
    ...roster.map((r) => ({ key: r.key, deck: r.deck })),
    { key: 'svwb-龟-证据皇家-01', deck: extraDeck },
  ];

  const loadedModels = new Map();
  const entries = [];
  for (const item of decks) {
    const { deck: effDeck } = applyArchetypePhiToDeck(item.deck);
    const desc = describeModelForDeck(effDeck);
    let modelKey = null;
    if (desc.modelName) {
      const mPath = `data/${desc.modelName}`;
      if (existsSync(mPath)) {
        modelKey = desc.modelName.replace(/\.json$/i, '');
        if (!loadedModels.has(modelKey)) {
          rustLoadPhiModel(modelKey, mPath);
          loadedModels.set(modelKey, mPath);
        }
      }
    }
    const ctx = buildTeContext({
      deck: item.deck,
      ruleset,
      cards,
      teNodeCap: 6000,
      perFirstCap: 600,
    });
    entries.push({
      key: item.key,
      deck: item.deck,
      effDeck,
      modelKey,
      lambda: ctx.lambda ?? 0,
      ctx,
      evalOpts: buildEvalOptsPayload(ctx, effDeck),
      teConfig: sanitizeTeConfig(ctx.teLeaf.cfg),
      rolloutOpts: buildRolloutOptsPayload(ctx.deployOpts),
    });
  }
  return entries;
}

async function sampleStatesAndPaths(entries, cards, ruleset, rng) {
  const tier1Samples = []; // { entryIdx, rootState, leafState, path }
  const turnStates = [];   // { entryIdx, state }

  // 跑多局自对弈采样真实多职业对局状态（覆盖前期、中期、进化、高费斩杀局面）
  const numGames = 44;
  for (let g = 0; g < numGames; g++) {
    const eMeIdx = g % 10;
    const eOppIdx = (g * 3 + 1) % 10;
    const seat = g % 2 === 0 ? 'first' : 'second';
    const oppEntry = entries[eOppIdx];
    const oppDecider = (st) => {
      const dec = decideRollout(st, ruleset, { ...oppEntry.ctx.deployOpts, steps: 2 });
      return dec?.action ?? { type: 'END_TURN' };
    };
    const adapter = createMockAdapter({
      ruleset,
      cards,
      decks: [entries[eMeIdx].deck, entries[eOppIdx].deck],
      seed: 10000 + g * 137,
      mySeat: seat,
      maxTurns: 30,
      opponentDecider: oppDecider,
    });

    for (let step = 0; step < 220; step++) {
      if (adapter.isOver()) break;
      const stRaw = await adapter.readState();
      if (!stRaw || stRaw.winner) break;
      const st = JSON.parse(JSON.stringify(stRaw));
      const acts = enumerateActions(st, ruleset);
      if (!acts || acts.length === 0) break;

      if (acts.length >= 2 && rng() < 0.42) {
        if (turnStates.length < 360) {
          turnStates.push({ entryIdx: eMeIdx, state: st });
        }

        // 为 Tier 1 生成 1~3 步真实动作序列（叶状态 + path）
        let sCur = st;
        const path = [];
        const targetSteps = 1 + Math.floor(rng() * 3);
        for (let k = 0; k < targetSteps; k++) {
          const curActs = enumerateActions(sCur, ruleset).filter((a) => a.type !== 'END_TURN');
          if (curActs.length === 0) break;
          const pick = curActs[Math.floor(rng() * curActs.length)];
          sCur = applyActionLocally(sCur, pick, ruleset);
          path.push(pick);
          if (tier1Samples.length < 620) {
            tier1Samples.push({
              entryIdx: eMeIdx,
              rootState: st,
              leafState: JSON.parse(JSON.stringify(sCur)),
              path: [...path],
            });
          }
          if (sCur.opponent?.health <= 0 || sCur.me?.health <= 0) break;
        }
        if (tier1Samples.length < 620 && rng() < 0.35) {
          tier1Samples.push({
            entryIdx: eMeIdx,
            rootState: st,
            leafState: st,
            path: [],
          });
        }
      }

      let chosen;
      if (rng() < 0.7) {
        const dec = decideRollout(st, ruleset, { ...entries[eMeIdx].ctx.deployOpts, steps: 2 });
        chosen = dec?.action ?? acts[0];
      } else {
        const nonEnd = acts.filter((a) => a.type !== 'END_TURN');
        const pool = nonEnd.length > 0 && rng() < 0.85 ? nonEnd : acts;
        chosen = pool[Math.floor(rng() * pool.length)];
      }
      await adapter.doAction(chosen);
      if (turnStates.length >= 340 && tier1Samples.length >= 580) break;
    }
    if (turnStates.length >= 340 && tier1Samples.length >= 580) break;
  }

  // 为 Tier 3 补充 svwb-龟-证据皇家-01（entryIdx = 10）的对局局面
  const extraIdx = entries.length - 1;
  const extraStates = [];
  for (let g = 0; g < 6; g++) {
    const oppIdx = (g * 2 + 1) % 10;
    const oppEntry = entries[oppIdx];
    const oppDecider = (st) => {
      const dec = decideRollout(st, ruleset, { ...oppEntry.ctx.deployOpts, steps: 2 });
      return dec?.action ?? { type: 'END_TURN' };
    };
    const adapter = createMockAdapter({
      ruleset,
      cards,
      decks: [entries[extraIdx].deck, entries[oppIdx].deck],
      seed: 90000 + g * 97,
      mySeat: g % 2 === 0 ? 'first' : 'second',
      maxTurns: 30,
      opponentDecider: oppDecider,
    });
    for (let step = 0; step < 180; step++) {
      if (adapter.isOver()) break;
      const stRaw = await adapter.readState();
      if (!stRaw || stRaw.winner) break;
      const st = JSON.parse(JSON.stringify(stRaw));
      const acts = enumerateActions(st, ruleset);
      if (!acts || acts.length === 0) break;
      if (acts.length >= 2 && rng() < 0.45) {
        extraStates.push({ entryIdx: extraIdx, state: st });
      }
      const nonEnd = acts.filter((a) => a.type !== 'END_TURN');
      const pool = nonEnd.length > 0 && rng() < 0.85 ? nonEnd : acts;
      await adapter.doAction(pool[Math.floor(rng() * pool.length)]);
      if (extraStates.length >= 24) break;
    }
    if (extraStates.length >= 24) break;
  }

  return {
    tier1Samples,
    turnStates: turnStates.slice(0, 340),
    extraRolloutStates: extraStates,
  };
}

function runTier1(entries, tier1Samples) {
  console.log(`\n=== Tier 1: te-leaf 对拍 (${tier1Samples.length} 样本) ===`);
  const reqItems = [];
  const jsResults = [];

  for (const smp of tier1Samples) {
    const ent = entries[smp.entryIdx];
    ent.ctx.teLeaf.refresh(smp.rootState);
    const jsBaseFn = ent.ctx.deployOpts.valueFn;
    const jsBase = jsBaseFn
      ? jsBaseFn(smp.leafState)
      : positionValue(smp.leafState, { weights: ent.evalOpts.weights, keywords: KEYWORD_VALUE });
    const jsVal = ent.ctx.teLeaf.valueFn(smp.leafState, smp.path);
    jsResults.push({ jsBase, jsVal });

    reqItems.push({
      rootState: smp.rootState,
      leafState: smp.leafState,
      path: smp.path,
      evalOpts: ent.evalOpts,
      modelKey: ent.modelKey,
      lambda: ent.lambda,
      teConfig: ent.teConfig,
    });
  }

  const raw = evalTeLeafBatch(JSON.stringify({ items: reqItems, parallel: false }));
  const parsed = JSON.parse(raw);
  let maxBaseErr = 0;
  let maxErr = 0;
  const diffs = [];

  for (let i = 0; i < reqItems.length; i++) {
    const r = parsed.results[i];
    const j = jsResults[i];
    const bErr = Math.abs(r.baseValue - j.jsBase);
    const vErr = Math.abs(r.value - j.jsVal);
    if (bErr > maxBaseErr) maxBaseErr = bErr;
    if (vErr > maxErr) maxErr = vErr;
    if (vErr >= EPS && diffs.length < 5) {
      diffs.push({
        idx: i,
        deck: entries[tier1Samples[i].entryIdx].key,
        jsBase: j.jsBase,
        rustBase: r.baseValue,
        jsVal: j.jsVal,
        rustVal: r.value,
        pathLen: tier1Samples[i].path.length,
        pathTypes: tier1Samples[i].path.map((a) => `${a.type}:${a.cardId ?? ''}`),
      });
    }
  }

  console.log(
    `Tier 1 完成: samples=${reqItems.length}, maxBaseErr=${maxBaseErr.toExponential(3)}, maxErr=${maxErr.toExponential(3)}, rustBatchMs=${parsed.elapsedMs.toFixed(1)}ms`,
  );
  if (diffs.length > 0) {
    console.log('Tier 1 前 5 条偏差样本:', JSON.stringify(diffs, null, 2));
  }
  const ok = reqItems.length >= 500 && maxErr < EPS;
  if (!ok) {
    console.error(`❌ Tier 1 未达标 (samples=${reqItems.length}, maxErr=${maxErr})`);
  } else {
    console.log('✅ Tier 1 达标');
  }
  return ok;
}

function runTier2Group(name, entries, states, ruleset, overrides) {
  console.log(`\n--- Tier 2 [${name}] (${states.length} 局面, nodeCap=${overrides.nodeCap}, prune=${overrides.prune}) ---`);
  const reqItems = [];
  const jsOut = [];
  let jsTotalMs = 0;

  for (const item of states) {
    const ent = entries[item.entryIdx];
    const acts = enumerateActions(item.state, ruleset);
    ent.ctx.teLeaf.refresh(item.state);
    const jsTeOpts = {
      ...TE_OPTS_DEFAULTS,
      ...ent.ctx.teOpts,
      ...overrides,
      valueFn: ent.ctx.teLeaf.valueFn,
    };
    const t0 = performance.now();
    const r = enumerateTurnEnds(item.state, ruleset, jsTeOpts);
    jsTotalMs += performance.now() - t0;
    const jsActKey = r.index != null && acts[r.index] ? actionKey(acts[r.index]) : null;
    jsOut.push({ r, acts, jsActKey });

    reqItems.push({
      state: item.state,
      evalOpts: ent.evalOpts,
      modelKey: ent.modelKey,
      lambda: ent.lambda,
      teConfig: ent.teConfig,
      opts: buildTurnEndsOptsPayload(jsTeOpts),
    });
  }

  const rawSeq = searchTurnEndsBatch(JSON.stringify({ items: reqItems, parallel: false }));
  const seq = JSON.parse(rawSeq);

  let bothExact = 0;
  let exactValOk = 0;
  let maxExactErr = 0;
  let strictActMatch = 0;
  let tieTolerantMatch = 0;
  let rustNodesSum = 0;
  let jsNodesSum = 0;
  const mismatchDetails = [];

  for (let i = 0; i < reqItems.length; i++) {
    const j = jsOut[i];
    const r = seq.results[i];
    rustNodesSum += r.nodes || 0;
    jsNodesSum += j.r.nodes || 0;
    const rustActKey = r.index != null && j.acts[r.index] ? actionKey(j.acts[r.index]) : null;
    const valDiff = Math.abs(r.value - j.r.value);

    if (j.r.exact && r.exact) {
      bothExact += 1;
      if (valDiff > maxExactErr) maxExactErr = valDiff;
      if (valDiff < EPS) exactValOk += 1;
    }

    const sameAct = rustActKey === j.jsActKey;
    if (sameAct) strictActMatch += 1;
    // 同分容差：如果双方都确信拿到几乎一致的最优值（差距 < 1e-6）且都是合法首步，视为同分并列
    const tieOk = sameAct || (j.r.exact && r.exact && valDiff < 1e-6 && rustActKey != null && j.jsActKey != null);
    if (tieOk) tieTolerantMatch += 1;

    if ((!tieOk || (j.r.exact && r.exact && valDiff >= EPS)) && mismatchDetails.length < 5) {
      mismatchDetails.push({
        idx: i,
        deck: entries[states[i].entryIdx].key,
        turn: states[i].state.turn,
        jsExact: j.r.exact,
        rustExact: r.exact,
        jsVal: j.r.value,
        rustVal: r.value,
        valDiff,
        jsAct: j.jsActKey,
        rustAct: rustActKey,
        jsNodes: j.r.nodes,
        rustNodes: r.nodes,
      });
    }
  }

  const n = reqItems.length;
  const jsAvgMs = jsTotalMs / n;
  const rustSearchAvgMs = seq.searchMsTotal / n;
  const rustWallAvgMs = seq.elapsedMs / n;
  const strictRate = strictActMatch / n;
  const tolRate = tieTolerantMatch / n;

  console.log(
    `[${name}] bothExact=${bothExact}/${n}, exactValOk=${exactValOk}/${bothExact}, maxExactErr=${maxExactErr.toExponential(3)}, ` +
      `actStrict=${(strictRate * 100).toFixed(2)}%, actTieTol=${(tolRate * 100).toFixed(2)}%`,
  );
  console.log(
    `[${name}] JS avg=${jsAvgMs.toFixed(2)}ms (nodes ${(jsNodesSum / n).toFixed(0)}) | Rust pureSearch avg=${rustSearchAvgMs.toFixed(3)}ms (nodes ${(rustNodesSum / n).toFixed(0)}, wall ${rustWallAvgMs.toFixed(3)}ms, speedup ${(jsAvgMs / Math.max(1e-6, rustSearchAvgMs)).toFixed(1)}x)`,
  );

  if (mismatchDetails.length > 0) {
    console.log(`[${name}] 前 ${mismatchDetails.length} 条偏差样本:`, JSON.stringify(mismatchDetails, null, 2));
  }

  return {
    bothExact,
    exactValOk,
    maxExactErr,
    strictRate,
    tolRate,
    jsAvgMs,
    rustSearchAvgMs,
    reqItems,
  };
}

const BENCH_OPTIONS = Object.freeze({
  nodeCap: 8000,
  perFirstCap: 600,
  threatWeight: 1.0,
  dedupe: 1,
  prune: 0,
});

function runTier2(entries, turnStates, ruleset) {
  console.log(`\n=== Tier 2: enumerateTurnEnds 对拍 (${turnStates.length} 局面) ===`);
  const grpA = runTier2Group('A-std-6000', entries, turnStates, ruleset, {
    nodeCap: 6000,
    perFirstCap: 600,
    threatWeight: 1.0,
    dedupe: 1,
    prune: 0,
  });

  const grpB = runTier2Group('B-prune-6000', entries, turnStates.slice(0, 120), ruleset, {
    nodeCap: 6000,
    perFirstCap: 600,
    threatWeight: 1.0,
    dedupe: 1,
    prune: 1,
  });

  const grpC = runTier2Group('C-bench-8000', entries, turnStates, ruleset, BENCH_OPTIONS);

  // 多线程 rayon 并行测试
  const rawPar = searchTurnEndsBatch(JSON.stringify({ items: grpC.reqItems, parallel: true }));
  const par = JSON.parse(rawPar);
  const parWallMs = par.elapsedMs;
  const seqWallMs = grpC.rustSearchAvgMs * grpC.reqItems.length;
  console.log(
    `[C-bench-8000 rayon parallel] wall=${parWallMs.toFixed(2)}ms (${(parWallMs / grpC.reqItems.length).toFixed(3)}ms/state), ` +
      `vs Rust seq search speedup=${(seqWallMs / Math.max(1e-6, parWallMs)).toFixed(2)}x`,
  );

  // 可选低噪声基准：CARDBOT_BENCH_REPEAT=N 时把 C-bench 单线程纯搜索再跑 N 遍，
  // 打印 min/median/max（本机实测同二进制日内漂移可达 ±10%，单次采样不足以判定微优化收益）。
  const repeat = Number(process.env.CARDBOT_BENCH_REPEAT || 0);
  if (repeat > 0) {
    const samples = [grpC.rustSearchAvgMs];
    for (let i = 0; i < repeat; i++) {
      const repRaw = searchTurnEndsBatch(JSON.stringify({ items: grpC.reqItems, parallel: false }));
      const rep = JSON.parse(repRaw);
      samples.push(rep.searchMsTotal / grpC.reqItems.length);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    console.log(
      `[C-bench-8000 bench] repeats=${samples.length} min=${sorted[0].toFixed(3)}ms ` +
        `median=${median.toFixed(3)}ms max=${sorted[sorted.length - 1].toFixed(3)}ms ` +
        `samples=[${samples.map((v) => v.toFixed(3)).join(', ')}]`,
    );
  }

  const okA = grpA.maxExactErr < EPS && grpA.tolRate >= MATCH_MIN_RATE;
  const okB = grpB.maxExactErr < EPS && grpB.tolRate >= MATCH_MIN_RATE;
  const okC = grpC.maxExactErr < EPS && grpC.tolRate >= MATCH_MIN_RATE;
  const okSpeed = grpC.rustSearchAvgMs <= 2.0;

  if (!okA || !okB || !okC) {
    console.error(`❌ Tier 2 精度/动作未达标: okA=${okA}, okB=${okB}, okC=${okC}`);
  }
  if (!okSpeed) {
    console.error(`❌ Tier 2 性能门禁未达标: nodeCap=8000 单线程纯搜索均耗时 ${grpC.rustSearchAvgMs.toFixed(3)}ms > 2.0ms`);
  }
  if (okA && okB && okC && okSpeed) {
    console.log('✅ Tier 2 精度与性能（<= 2.0ms）全部达标');
  }
  return okA && okB && okC && okSpeed;
}

function runTier3(entries, rolloutStates, ruleset) {
  console.log(`\n=== Tier 3: rollout 对拍 (${rolloutStates.length} 局面, 含 10 强 + 证据皇01) ===`);
  const reqItems = [];
  const jsOut = [];
  let jsMs = 0;

  for (const item of rolloutStates) {
    const ent = entries[item.entryIdx];
    const t0 = performance.now();
    const jd = decideRollout(item.state, ruleset, ent.ctx.deployOpts);
    jsMs += performance.now() - t0;
    const jBestScore = jd.scores && jd.scores.length > 0 ? jd.scores[jd.index ?? 0] : 0;
    const jActKey = jd.action ? actionKey(jd.action) : null;
    jsOut.push({ jd, jBestScore, jActKey });

    reqItems.push({
      state: item.state,
      evalOpts: ent.evalOpts,
      modelKey: ent.modelKey,
      lambda: ent.lambda,
      rolloutOpts: ent.rolloutOpts,
    });
  }

  const raw = evalRolloutBatch(JSON.stringify({ items: reqItems, parallel: false }));
  const parsed = JSON.parse(raw);

  let maxScoreErr = 0;
  let strictMatch = 0;
  let tolMatch = 0;
  const diffs = [];

  for (let i = 0; i < reqItems.length; i++) {
    const r = parsed.results[i];
    const j = jsOut[i];
    const rBestScore = r.scores && r.scores.length > 0 ? r.scores[r.bestIndex ?? 0] : 0;
    const rActKey = r.action ? actionKey(r.action) : null;

    let itemMaxScoreDiff = Math.abs(rBestScore - j.jBestScore);
    let rawScoreDiff = null;
    if (r.scores && j.jd.scores && r.scores.length === j.jd.scores.length) {
      rawScoreDiff = 0;
      for (let k = 0; k < r.scores.length; k++) {
        const d = Math.abs(r.scores[k] - j.jd.scores[k]);
        rawScoreDiff = Math.max(rawScoreDiff, d);
        if (d > itemMaxScoreDiff) itemMaxScoreDiff = d;
      }
    }
    if (itemMaxScoreDiff > maxScoreErr) maxScoreErr = itemMaxScoreDiff;

    const same = rActKey === j.jActKey;
    if (same) strictMatch += 1;
    const tie = same || (itemMaxScoreDiff < 1e-6 && rActKey != null && j.jActKey != null);
    if (tie) tolMatch += 1;

    if ((!tie || itemMaxScoreDiff >= EPS) && diffs.length < 5) {
      diffs.push({
        idx: i,
        deck: entries[rolloutStates[i].entryIdx].key,
        turn: rolloutStates[i].state.turn,
        rawScoreDiff,
        rustArgmaxScore: Math.max(...r.scores),
        jsScore: j.jBestScore,
        rustScore: rBestScore,
        itemMaxScoreDiff,
        jsAct: j.jActKey,
        rustAct: rActKey,
      });
    }
  }

  const n = reqItems.length;
  console.log(
    `Tier 3 完成: states=${n}, maxScoreErr=${maxScoreErr.toExponential(3)}, ` +
      `actStrict=${((strictMatch / n) * 100).toFixed(2)}%, actTieTol=${((tolMatch / n) * 100).toFixed(2)}%, ` +
      `JS=${jsMs.toFixed(1)}ms vs Rust=${parsed.elapsedMs.toFixed(1)}ms`,
  );
  if (diffs.length > 0) {
    console.log('Tier 3 前 5 条偏差样本:', JSON.stringify(diffs, null, 2));
  }
  const ok = n >= 100 && maxScoreErr < EPS && tolMatch / n >= MATCH_MIN_RATE;
  if (!ok) {
    console.error('❌ Tier 3 未达标');
  } else {
    console.log('✅ Tier 3 达标');
  }
  return ok;
}

// Freeze the Phase 3 C workload once. Replays do not sample new games or run JS search.
function freezeBenchmark(path, entries, states) {
  const items = states.map(({ state, entryIdx }) => {
    const { evalOpts, modelKey, lambda, teConfig, ctx } = entries[entryIdx];
    const opts = buildTurnEndsOptsPayload({ ...TE_OPTS_DEFAULTS, ...ctx.teOpts, ...BENCH_OPTIONS });
    return { state, evalOpts, modelKey, lambda, teConfig, opts };
  });
  const models = Object.fromEntries(entries.filter(e => e.modelKey)
    .map(e => [e.modelKey, `data/${e.modelKey}.json`]));
  const assets = ['data/cards/sv-cards.json', 'data/emblems.json', 'data/rulesets/svwb.json', ...Object.values(models)];
  const hashes = Object.fromEntries(assets.map(file => [file, digest(readFileSync(file))]));
  writeFileSync(path, JSON.stringify({ models, hashes, items }), { flag: 'wx' });
  console.log(`Saved ${items.length} states to ${path}`);
}

function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

function replayBenchmark(path) {
  const { hashes, models, items } = JSON.parse(readFileSync(path, 'utf8'));
  for (const [file, hash] of Object.entries(hashes)) {
    if (digest(readFileSync(file)) !== hash) throw new Error('Benchmark asset changed: ' + file);
  }
  initEngine(JSON.stringify({ models }));
  const request = JSON.stringify({ items, parallel: false });
  const runs = Number(process.env.CARDBOT_BENCH_REPEAT ?? 8) + 1;
  if (!Number.isSafeInteger(runs) || runs < 1 || !items.length) throw new Error('Invalid benchmark size');
  const samples = [];
  let expected;
  for (let i = 0; i < runs; i++) {
    const { results, searchMsTotal } = JSON.parse(searchTurnEndsBatch(request));
    const stable = digest(JSON.stringify(results.map(({ ms, ...result }) => result)));
    if (i === 0) {
      expected = stable;
      const nodes = results.reduce((sum, r) => sum + r.nodes, 0);
      console.log(`states=${items.length} nodes=${nodes} resultSHA256=${stable}`);
    } else if (stable !== expected) throw new Error('Search results changed between runs');
    samples.push(searchMsTotal / items.length);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const median = (sorted[Math.floor((runs - 1) / 2)] + sorted[Math.floor(runs / 2)]) / 2;
  console.log(`single-thread ms/state median=${median.toFixed(3)} samples=${samples.map(x => x.toFixed(3))}`);
}

async function main() {
  if (process.argv[2] === '--replay-bench') return replayBenchmark(process.argv[3]);
  const cards = loadCards();
  const ruleset = await loadRuleset();
  const initRes = JSON.parse(
    initEngine(
      JSON.stringify({
        cardsPath: 'data/cards/sv-cards.json',
        emblemsPath: 'data/emblems.json',
        rulesetPath: 'data/rulesets/svwb.json',
      }),
    ),
  );
  console.log(`Rust initEngine OK: cards=${initRes.cardsCount}, emblems=${initRes.emblemsCount}`);

  const entries = initContextsAndModels(cards, ruleset);
  const rng = makeRng(20260309);
  const { tier1Samples, turnStates, extraRolloutStates } = await sampleStatesAndPaths(entries, cards, ruleset, rng);

  if (process.argv[2] === '--freeze-bench') return freezeBenchmark(process.argv[3], entries, turnStates);

  const ok1 = process.env.CARDBOT_BENCH_ONLY === '1' ? true : runTier1(entries, tier1Samples);
  const ok2 = runTier2(entries, turnStates, ruleset);
  if (process.env.CARDBOT_BENCH_ONLY === '1') {
    return;
  }
  // Tier 3 覆盖 10 强局面 + svwb-龟-证据皇家-01
  const rolloutStates = [...turnStates.slice(0, 110), ...extraRolloutStates];
  const ok3 = runTier3(entries, rolloutStates, ruleset);

  if (ok1 && ok2 && ok3) {
    console.log('\n🎉 Phase 3 三层对拍 & 性能基准全部通过！');
    process.exit(0);
  } else {
    console.error('\n💥 Phase 3 存在未达标项，请查看上方日志定位修复。');
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
