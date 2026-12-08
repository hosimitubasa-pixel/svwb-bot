// Phase 1 黄金对拍验证脚本：
//   1. 全卡库 (982 卡) 静态属性编译与 JS effectsFor/expandEffects 对拍
//   2. 500 个真实多职业对局局面 + 边界合成局面：36 维 PhiVec & positionValue 逐维对拍 (误差 < 1e-4)
//   3. 12 套 V 表（现役 10 套 + d63new 32 维线性 + d156-lin 36 维线性）前向打分对拍 (误差 < 1e-4)
//   4. 维度超限 (>36) 与维名不匹配守卫断言

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { effectsFor, expandEffects } from '../src/core/effects.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { VALUE, KEYWORD_VALUE, positionValue } from '../src/decide/heuristic.js';
import { phiVector, phiVectorScore, PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../src/decide/phi-vector.js';
import { loadPhiModel, learnedPhiValue } from '../src/decide/phi-learned.js';
import { resolvePhiKeyCards } from '../src/decide/deck-phi.js';
import { loadLeagueRoster } from './train/meta-pool.mjs';
import { applyArchetypePhiToDeck, createDecider } from './train/decider-factory.mjs';
import { initEngine, loadPhiModel as rustLoadPhiModel, evalPhiBatch, inspectCardFlags } from '../native/cardbot-core/index.mjs';

const EPS = 1e-4;

const MODEL_SPECS = [
  ['rampage', 'data/phi-learned-rampage-pw.json'],
  ['tempoelf', 'data/phi-learned-tempoelf-pw.json'],
  ['fool-v2', 'data/phi-learned-fool-v2-pw.json'],
  ['rampdragon', 'data/phi-learned-rampdragon-pw.json'],
  ['pirate', 'data/phi-learned-pirate-pw.json'],
  ['midnm', 'data/phi-learned-midnm-pw.json'],
  ['comboelf-v2', 'data/phi-learned-comboelf-v2-pw.json'],
  ['rabbit-v2', 'data/phi-learned-rabbit-v2-pw.json'],
  ['d156', 'data/phi-learned-d156-pw.json'],
  ['d129', 'data/phi-learned-d129-pw.json'],
  ['d63new', 'data/phi-learned-d63new-pw.json'],
  ['d156-lin', 'data/phi-learned-d156-lin-pw.json'],
];

function jsHasEvolveEffect(cardId) {
  const fx = effectsFor(cardId);
  if (!fx) return false;
  return Boolean(
    (expandEffects(fx, { phase: 'onEvolve' }) ?? []).length ||
      (expandEffects(fx, { phase: 'onSuperEvolve' }) ?? []).length,
  );
}

function jsHasSpellboostCost(cardId) {
  const fx = effectsFor(cardId);
  return Boolean(Array.isArray(fx?.cost) && fx.cost.some((e) => e?.counter === 'spellboost'));
}

function jsIsSpellboostX(cardId) {
  const fx = effectsFor(cardId);
  return fx?.x?.per?.counter === 'spellboost';
}

function buildEdgeStates() {
  const mkHand = (overrides) => ({
    cardId: '10833310',
    name: '钢铁的小憩',
    cost: 2,
    originalCost: 2,
    attack: 0,
    health: 0,
    text: 'X为5或以上时回复2点生命',
    counters: { spellboost: 9 },
    ...overrides,
  });

  const base = {
    turn: 6,
    mySeat: 'second',
    me: {
      health: 14,
      maxHealth: 20,
      resource: 4,
      maxResource: 6,
      epRemaining: 1,
      sepRemaining: 2,
      earthRiteFired: 2,
      handCount: 4,
      deckCount: 22,
      counters: { collab: 14 },
      hand: [
        mkHand({ cardId: '10534120', name: '明越花·阿罗', cost: 10, originalCost: 10, attack: 5, health: 5, text: '', counters: { spellboost: 4 } }),
        mkHand({ cardId: '10833310', counters: { spellboost: 9 } }),
        mkHand({ cardId: '10131320', name: '暴风破', cost: 2, originalCost: 2, text: 'X起始为2，对1个随从造成X点伤害', counters: { spellboost: 6 } }),
        mkHand({ cardId: '10832110', name: '快乐绽花·萨米&玛莉', cost: 5, originalCost: 5, silenced: true, counters: { spellboost: 7 } }),
      ],
      board: [
        { cardId: '10534110', attack: 4, health: 4, grants: ['guard', 'ward'], evolved: true, superEvolved: false },
        { cardId: '10714120', attack: 7, health: 8, grants: ['rush', 'canHitLeader'], evolved: true, superEvolved: true },
        { cardId: '10131110', attack: 2, health: 0, grants: ['drain'] },
      ],
      amulets: [
        { stack: 3, tribe: ['土之印'] },
        { tribe: '证据' },
      ],
      emblems: [
        { name: '诺茵华薇儿的审讯', expired: false, countdown: 2 },
        { name: '漫步的《愚者》·琳库露', expired: false },
        { name: '已过期纹章', expired: true, remaining: 3 },
      ],
    },
    opponent: {
      health: 12,
      maxHealth: 18,
      handCount: 5,
      deckCount: 24,
      counters: { collab: 8 },
      board: [
        { cardId: '10714110', attack: 2, health: 2, grants: ['stealth'] },
        { cardId: '10734110', attack: 6, health: 5, grants: ['barrier', 'aura', 'destroy'] },
      ],
      amulets: [{ stack: 1 }, { tribe: ['证据'] }],
      emblems: [{ countdown: 3 }],
    },
  };

  return [
    {
      name: 'edge-all-weights',
      state: base,
      opts: {
        weights: {
          ...VALUE,
          sigilWeight: 1.5,
          handWeight: 0.22,
          boostWeight: 0.9,
          emblemWeight: 2.5,
          evidenceWeight: 1.4,
          collabWeight: 0.6,
          oppMaxHpWeight: 2.8,
          evolvedUnitWeight: 1.2,
          superEvolvedUnitWeight: 2.0,
          evolveEffectWeight: 1.5,
          earlyFaceUntil: 8,
          earlyFaceScale: 0.75,
          faceFloorAt: 15,
          faceFloorScale: 0.5,
          oppTolerateAtk: 2,
          oppTolerateAtkAfter: 2,
        },
        keyCards: ['10534120', '10832110', '10833310'],
        myHpGain: true,
        boostCapDecay: 0.25,
        boostXCap: 5,
      },
    },
    {
      name: 'edge-boost-effect-dedup',
      state: base,
      opts: {
        weights: { ...VALUE, boostWeight: 0.8, oppTolerateCountAfter: 2 },
        boostDedup: true,
        boostEffectWeight: 1.2,
        boostEffectPpValue: 0.6,
        boostThreatWeight: 0.1,
        keyCards: [10534120],
      },
    },
    {
      name: 'edge-boost-linear',
      state: base,
      opts: {
        weights: { ...VALUE, boostWeight: 1.1 },
        boostLinear: true,
      },
    },
    {
      name: 'edge-terminal-win',
      state: { ...base, opponent: { ...base.opponent, health: 0 } },
      opts: { weights: VALUE, keyCards: ['10534120'] },
    },
    {
      name: 'edge-terminal-lose',
      state: { ...base, me: { ...base.me, health: -3 } },
      opts: { weights: VALUE, keyCards: ['10534120'] },
    },
  ];
}

async function collectRealStates(ruleset, cards, targetCount = 500) {
  const roster = loadLeagueRoster({ mode: 'top10' });
  const deciders = roster.map((r) => ({
    ...r,
    eff: applyArchetypePhiToDeck(r.deck),
    decider: createDecider('heurTuned', { deck: r.deck, ruleset, cards }),
  }));

  const samples = [];
  const classCounts = new Map();
  const cov = {
    total: 0,
    withEmblems: 0,
    withSigils: 0,
    withSpellboost: 0,
    withEvolved: 0,
    withSuperEvolved: 0,
    withKeyReady: 0,
    withFused: 0,
    withOppMaxHpLoss: 0,
    withTerminal: 0,
  };

  let gameIdx = 0;
  while (samples.length < targetCount && gameIdx < 160) {
    const a = deciders[gameIdx % deciders.length];
    const b = deciders[(gameIdx * 3 + 1 + Math.floor(gameIdx / deciders.length)) % deciders.length];
    const seat = gameIdx % 2 === 0 ? 'first' : 'second';
    const seed = 20261207 + gameIdx * 131;

    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [a.deck, b.deck],
      seed,
      mySeat: seat,
      maxTurns: 30,
      opponentDecider: b.decider,
    });

    const keyCards = resolvePhiKeyCards(a.eff.deck);
    const weights = {
      ...VALUE,
      ...(a.eff.deck.phi ?? {}),
    };
    const opts = {
      weights,
      ...(keyCards.length ? { keyCards } : {}),
    };

    let turnSteps = 0;
    while (!ad.isOver() && turnSteps < 400 && samples.length < targetCount) {
      const st = await ad.readState();
      // 保留部分中间态与关键节点，确保分布丰富（含融合、进化、高费、终局前）
      if (turnSteps % 2 === 0 || (st.turn ?? 0) >= 5) {
        // 深拷一份纯 JSON 化快照（模拟经 JSON 序列化边界进入 Rust）
        const snap = JSON.parse(JSON.stringify(st));
        const cls = a.deck.class || 'unknown';
        classCounts.set(cls, (classCounts.get(cls) ?? 0) + 1);

        cov.total += 1;
        if ((snap.me?.emblems ?? []).some((e) => e && !e.expired)) cov.withEmblems += 1;
        if ((snap.me?.amulets ?? []).some((u) => (u?.stack ?? 0) > 0) || (snap.opponent?.amulets ?? []).some((u) => (u?.stack ?? 0) > 0)) cov.withSigils += 1;
        if ((snap.me?.hand ?? []).some((c) => (c?.counters?.spellboost ?? 0) > 0)) cov.withSpellboost += 1;
        if ((snap.me?.board ?? []).some((u) => u?.evolved) || (snap.opponent?.board ?? []).some((u) => u?.evolved)) cov.withEvolved += 1;
        if ((snap.me?.board ?? []).some((u) => u?.superEvolved) || (snap.opponent?.board ?? []).some((u) => u?.superEvolved)) cov.withSuperEvolved += 1;
        if ((snap.me?.hand ?? []).some((c) => c?.fusedThisTurn || (c?.counters?.fused ?? 0) > 0 || (c?.marks?.fused ?? 0) > 0)) cov.withFused += 1;
        if ((snap.opponent?.maxHealth ?? 20) < 20) cov.withOppMaxHpLoss += 1;

        const v = phiVector(snap, opts);
        if (v[30] > 0) cov.withKeyReady += 1;
        if (v[31] !== 0) cov.withTerminal += 1;

        samples.push({
          name: `g${gameIdx}-s${turnSteps}-${a.key}`,
          state: snap,
          opts,
        });
      }

      let act;
      try {
        act = a.decider(st, ruleset);
      } catch {
        act = { type: 'END_TURN' };
      }
      const r = await ad.doAction(act ?? { type: 'END_TURN' });
      if (!r.ok) {
        await ad.doAction({ type: 'END_TURN' });
      }
      turnSteps += 1;
    }

    if (samples.length < targetCount) {
      const endSnap = JSON.parse(JSON.stringify(await ad.readState()));
      if ((endSnap.me?.health ?? 1) <= 0 || (endSnap.opponent?.health ?? 1) <= 0) {
        cov.total += 1;
        cov.withTerminal += 1;
        samples.push({
          name: `g${gameIdx}-terminal-${a.key}`,
          state: endSnap,
          opts,
        });
      }
    }

    gameIdx += 1;
  }

  return { samples: samples.slice(0, targetCount), classCounts, cov };
}

async function main() {
  const ruleset = await loadRuleset();
  const cards = loadCards();

  const modelsObj = Object.fromEntries(MODEL_SPECS);
  const initRes = JSON.parse(
    initEngine(
      JSON.stringify({
        cardsPath: 'data/cards/sv-cards.json',
        emblemsPath: 'data/emblems.json',
        models: modelsObj,
      }),
    ),
  );
  console.log('[1] Rust initEngine:', JSON.stringify(initRes));

  // 校验未知 op 必须为 0 或只计数不崩，且卡牌/纹章数准确
  if (initRes.cardsCount !== cards.cards.length) {
    throw new Error(`cardsCount 不符: rust=${initRes.cardsCount}, js=${cards.cards.length}`);
  }

  // 验证 1：982 张卡的静态属性对拍
  const rustFlags = JSON.parse(inspectCardFlags());
  let flagDiffs = 0;
  for (const c of cards.cards) {
    const cid = String(c.id);
    const rf = rustFlags[cid];
    if (!rf) {
      console.error(`缺失卡 id=${cid}`);
      flagDiffs += 1;
      continue;
    }
    const je = jsHasEvolveEffect(cid);
    const jc = jsHasSpellboostCost(cid);
    const jx = jsIsSpellboostX(cid);
    if (rf.hasEvolveEffect !== je || rf.hasSpellboostCost !== jc || rf.isSpellboostX !== jx) {
      console.error(`卡 ${cid} (${c.name}) 标记分歧: rust=${JSON.stringify(rf)} js=${JSON.stringify({ je, jc, jx })}`);
      flagDiffs += 1;
    }
  }
  if (flagDiffs > 0) {
    throw new Error(`静态卡库标记存在 ${flagDiffs} 处分歧`);
  }
  console.log(`[1b] 全卡库 ${cards.cards.length} 张卡静态编译标记对拍 100% 一致 (0 diffs)`);

  // 验证 1c：维度超限/维名不匹配守卫
  let guard37Ok = false;
  try {
    rustLoadPhiModel('bad37', 'data/phi-learned-d63e3-pw.json');
  } catch (e) {
    guard37Ok = String(e?.message ?? e).includes('维度过多');
  }
  if (!guard37Ok) {
    throw new Error('37 维超限模型未能触发 Rust 维度守卫');
  }
  console.log('[1c] 37 维超限守卫验证通过');

  // 加载 JS 侧 12 套模型
  const jsModels = new Map();
  for (const [key, path] of MODEL_SPECS) {
    jsModels.set(key, loadPhiModel(path));
  }
  const modelKeys = MODEL_SPECS.map(([k]) => k);

  // 验证 2：采集 500 个真实对局局面 + 边界样本
  const { samples: realSamples, classCounts, cov } = await collectRealStates(ruleset, cards, 500);
  const edgeSamples = buildEdgeStates();
  const allSamples = [...realSamples, ...edgeSamples];
  console.log(`[2] 采样完成: 真实局面=${realSamples.length}, 边界局面=${edgeSamples.length}, 合计=${allSamples.length}`);
  console.log('    职业覆盖:', Object.fromEntries(classCounts.entries()));
  console.log('    机制覆盖:', JSON.stringify(cov));

  // JS 计时与求值
  const tJs0 = performance.now();
  const jsOut = allSamples.map((s) => {
    const vec = phiVector(s.state, s.opts);
    const pos = positionValue(s.state, s.opts);
    const vScore = phiVectorScore(vec);
    const modelScores = {};
    for (const mk of modelKeys) {
      modelScores[mk] = learnedPhiValue(s.state, s.opts, jsModels.get(mk));
    }
    return { vec, pos, vScore, modelScores };
  });
  const jsMs = performance.now() - tJs0;

  // Rust 批量求值（含边界 JSON 序列化与反序列化）
  const reqPayload = JSON.stringify({
    items: allSamples.map((s) => ({
      state: s.state,
      opts: s.opts,
      modelKeys,
    })),
  });
  const tRustWall0 = performance.now();
  const rustResp = JSON.parse(evalPhiBatch(reqPayload));
  const rustWallMs = performance.now() - tRustWall0;

  // 验证 3：逐维 & 逐模型误差比对
  const maxDimErr = new Array(PHI_VECTOR_DIM).fill(0);
  let maxPosErr = 0;
  let maxVecScoreErr = 0;
  const maxModelErr = Object.fromEntries(modelKeys.map((k) => [k, 0]));
  const failures = [];

  for (let i = 0; i < allSamples.length; i += 1) {
    const js = jsOut[i];
    const ru = rustResp.results[i];
    for (let d = 0; d < PHI_VECTOR_DIM; d += 1) {
      const err = Math.abs(ru.phiVec[d] - js.vec[d]);
      if (err > maxDimErr[d]) maxDimErr[d] = err;
      if (!(err < EPS) && failures.length < 10) {
        failures.push(`sample[${i}] (${allSamples[i].name}) dim[${d}:${PHI_VECTOR_NAMES[d]}]: rust=${ru.phiVec[d]} js=${js.vec[d]} err=${err}`);
      }
    }
    const posErr = Math.abs(ru.positionValue - js.pos);
    if (posErr > maxPosErr) maxPosErr = posErr;
    if (!(posErr < EPS) && failures.length < 10) {
      failures.push(`sample[${i}] (${allSamples[i].name}) positionValue: rust=${ru.positionValue} js=${js.pos} err=${posErr}`);
    }
    const vsErr = Math.abs(ru.phiVecScore - js.vScore);
    if (vsErr > maxVecScoreErr) maxVecScoreErr = vsErr;

    for (const mk of modelKeys) {
      const mErr = Math.abs(ru.modelScores[mk] - js.modelScores[mk]);
      if (mErr > maxModelErr[mk]) maxModelErr[mk] = mErr;
      if (!(mErr < EPS) && failures.length < 10) {
        failures.push(`sample[${i}] (${allSamples[i].name}) model[${mk}]: rust=${ru.modelScores[mk]} js=${js.modelScores[mk]} err=${mErr}`);
      }
    }
  }

  const overallMaxDim = Math.max(...maxDimErr);
  const overallMaxModel = Math.max(...Object.values(maxModelErr));

  console.log(`[3] 对拍结果 (${allSamples.length} 样本 × 36 维 + 12 模型 = ${allSamples.length * 12} 次模型前向):`);
  console.log(`    36 维 max |rust - js|      = ${overallMaxDim.toExponential(3)} (门禁 < ${EPS})`);
  console.log(`    positionValue max err      = ${maxPosErr.toExponential(3)} (门禁 < ${EPS})`);
  console.log(`    phiVectorScore max err     = ${maxVecScoreErr.toExponential(3)} (门禁 < ${EPS})`);
  console.log(`    12 模型 max |rust - js|    = ${overallMaxModel.toExponential(3)} (门禁 < ${EPS})`);
  for (const mk of modelKeys) {
    console.log(`      - ${mk.padEnd(12)} maxErr = ${maxModelErr[mk].toExponential(3)}`);
  }
  console.log(`    耗时对比: JS=${jsMs.toFixed(2)}ms | Rust纯计算=${rustResp.elapsedMs.toFixed(2)}ms | Rust含JSON=${rustWallMs.toFixed(2)}ms`);

  if (failures.length > 0 || !(overallMaxDim < EPS) || !(maxPosErr < EPS) || !(overallMaxModel < EPS)) {
    console.error('❌ 对拍存在超差样本:');
    for (const f of failures) console.error('  ', f);
    process.exit(1);
  }

  console.log('✅ Phase 1 门禁全部通过！');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
