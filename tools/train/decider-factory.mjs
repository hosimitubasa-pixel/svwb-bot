// 复用型决策器工厂（分原型任务/快攻 Φ 权重 + 专用 MLP V 表自动挂载）
//
// 严格复用既有决策代码（search / rollout / turn-ends / te-defaults / deploy / deck-phi），
// 并按原型实施结构化 Φ 调整：
//   - 任务/运营型（连击妖、愚者增幅、人灭仇、跳费龙）：适当削弱场面分(unitWeight)、抬高对手威胁折算、增加任务分与手牌资源分(handWeight)
//   - 快攻/抢血型（节奏妖、兔教、海盗皇、快攻梦魇、打脸龙）：增强抢血分(faceDamage)并适当降低对手非致命场面折算

import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { enumerateActions } from '../../src/core/legality.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { VALUE, TUNED_VALUE, KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { buildDeployOpts } from '../../src/decide/deploy.js';
import { loadPhiModel } from '../../src/decide/phi-learned.js';
import { makeComboNeedOf, makeComboBonusOf } from '../../src/decide/combo-gate.js';
import { makeLeaderHealNames } from '../../src/decide/evolve-target.js';
import { makeTeLeaf, makeTeOpts, teProfileForDeck } from './te-defaults.mjs';

const MODEL_CACHE = new Map();

function loadModelCached(pathStr) {
  if (!pathStr || !existsSync(pathStr)) return null;
  if (!MODEL_CACHE.has(pathStr)) {
    MODEL_CACHE.set(pathStr, loadPhiModel(pathStr));
  }
  return MODEL_CACHE.get(pathStr);
}

function deckHasCard(deck, id, name) {
  const list = [...(deck?.cards ?? []), ...(deck?.decklist ?? [])].filter((c) => Number(c?.count ?? 1) > 0);
  return list.some((c) => String(c?.id ?? c?.cardId ?? '') === String(id) || c?.name === name);
}

/** 判定是否为拉拉土体系。 */
export function isLalaDeck(deck) {
  const hasLala = deckHasCard(deck, '10734110', '万食的安纳提玛·拉拉安瑟姆');
  const sigilWeight = Number(deck?.phi?.sigilWeight ?? 0);
  const hasFurnace = deckHasCard(deck, '10031210', '魔女的炼金炉');
  return hasLala && (sigilWeight > 0 || hasFurnace);
}

/**
 * 解析卡组原型对应的结构化 Φ 覆盖、keyCards 与专属 V 表候选顺序。
 * - 任务型：削弱 unitWeight，增加任务词条分与 handWeight；
 * - 快攻型：增强 faceDamage。
 */
export function resolveArchetypeTuning(deck) {
  const dName = String(deck?.nameZh ?? deck?.name ?? '');
  const dCls = String(deck?.class ?? deck?.cls ?? '');
  const dArch = String(deck?.archetype ?? '');

  if (isLalaDeck(deck)) {
    return {
      archetype: '拉拉土',
      category: 'quest',
      phiOverrides: {},
      keyCards: ['10734110', '11034120'],
      modelCandidates: ['data/phi-learned-d156-pw.json'],
      v2Paths: new Set(),
      defaultLambda: 0.5,
    };
  }

  // 任务型 — 愚者增幅法（含漫步的《愚者》·琳库露）：适度削弱场面分，强化增幅/削上限/手牌资源与纹章
  if (deckHasCard(deck, '10534110', '漫步的《愚者》·琳库露')) {
    return {
      archetype: '愚者增幅',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.78,
        oppUnitDiscount: 1.08,
        handWeight: 0.22,
        boostWeight: 1.25,
        oppMaxHpWeight: 3.0,
        emblemWeight: 3.0,
      },
      keyCards: ['10534110', '10834110'],
      modelCandidates: ['data/phi-learned-fool-v2-pw.json'],
      v2Paths: new Set(['data/phi-learned-fool-v2-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 任务型 — 连击妖（含操量的安纳提玛 / 冰界鹿王）：适度削弱场面分，增加手牌资源与纹章任务分
  if (deckHasCard(deck, '10714110', '操量的安纳提玛·达斯特迪兹') || deckHasCard(deck, '10714120', '冰界鹿王')) {
    return {
      archetype: '连击妖',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.78,
        oppUnitDiscount: 1.05,
        handWeight: 0.24,
        emblemWeight: 2.8,
      },
      keyCards: ['10714120', '10814110', '10914110'],
      modelCandidates: ['data/phi-learned-comboelf-v2-pw.json', 'data/phi-learned-d152-pw.json'],
      v2Paths: new Set(['data/phi-learned-comboelf-v2-pw.json']),
      defaultLambda: 1.0,
    };
  }

  // 任务型 — 人灭仇/融合仇（含兰佩吉 / 最凶恶的收容）：削弱场面分，增加手牌/证据/融合/削上限任务分
  if (deckHasCard(deck, '11074110', '人灭三恶·兰佩吉') || deckHasCard(deck, '11073310', '最凶恶的收容')) {
    return {
      archetype: '人灭仇',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.78,
        oppUnitDiscount: 1.08,
        handWeight: 0.25,
        evidenceWeight: 1.5,
        fusionMarkGain: 3.6,
        oppMaxHpWeight: 2.8,
        emblemWeight: 3.0,
      },
      keyCards: ['11074110', '11074120', '11073110', '10874110'],
      modelCandidates: ['data/phi-learned-rampage-pw.json'],
      v2Paths: new Set(['data/phi-learned-rampage-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 快攻/抢血型 — 节奏妖（诺榭 / 鸟兽述怀）
  if (deckHasCard(deck, '11014110', '兽语侦探·诺榭') || deckHasCard(deck, '11012310', '鸟兽述怀')) {
    return {
      archetype: '节奏妖',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
        emblemWeight: 2.0,
      },
      keyCards: ['11014110', '11013110', '11013310', '11012310'],
      modelCandidates: ['data/phi-learned-tempoelf-pw.json'],
      v2Paths: new Set(['data/phi-learned-tempoelf-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 快攻/抢血型 — 兔教
  if (deckHasCard(deck, '11064110', '地害三恶·拉碧妲赫特') || deckHasCard(deck, '11062310', '荒废的繁殖')) {
    return {
      archetype: '兔教',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
        emblemWeight: 2.0,
      },
      keyCards: ['11064110', '11062310', '10861120', '10864120'],
      modelCandidates: ['data/phi-learned-rabbit-v2-pw.json', 'data/phi-learned-d145-pw.json'],
      v2Paths: new Set(['data/phi-learned-rabbit-v2-pw.json']),
      defaultLambda: 1.0,
    };
  }

  // 证据皇（含控制证据皇变种）
  if (deckHasCard(deck, '11024110', '表里侦探·诺·莱芙') || deckHasCard(deck, '11023110', '安逸爱好家')) {
    const isCtrlRoyal =
      deckHasCard(deck, '10804110', '阿尔比昂巴哈姆特') ||
      deckHasCard(deck, '10804120', '高洁的黑翼·奥莉薇') ||
      dName.includes('控制') ||
      dArch === 'control';
    if (isCtrlRoyal) {
      return {
        archetype: '控制证据皇',
        category: 'control',
        phiOverrides: {
          unitWeight: 0.85,
          oppUnitDiscount: 1.12,
          handWeight: 0.24,
          evidenceWeight: 1.4,
          emblemWeight: 2.4,
        },
        keyCards: ['11024110', '10804110', '10724120', '10724110', '10624110'],
        modelCandidates: ['data/phi-learned-ctrlroyal-pw.json', 'data/phi-learned-d129-pw.json'],
        v2Paths: new Set(['data/phi-learned-ctrlroyal-pw.json']),
        defaultLambda: 0.5,
      };
    }
    return {
      archetype: '证据皇',
      category: 'control',
      phiOverrides: {},
      keyCards: ['11024110', '10924120', '10724120', '10624110'],
      modelCandidates: ['data/phi-learned-d129-pw.json'],
      v2Paths: new Set(),
      defaultLambda: 1.0,
    };
  }

  // 快攻/抢血型 — 海盗皇家 / 快攻梦魇 / 打脸龙
  if (
    deckHasCard(deck, '10924110', '逆行的罪人·巴巴洛丝') ||
    dName.includes('海盗皇') || dName.includes('海賊ロイヤル')
  ) {
    return {
      archetype: '海盗皇家',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
      },
      keyCards: ['10924110', '10923310'],
      modelCandidates: ['data/phi-learned-pirate-pw.json'],
      v2Paths: new Set(['data/phi-learned-pirate-pw.json']),
      defaultLambda: 0.5,
    };
  }
  if (dName.includes('快攻梦魇') || dName.includes('アグロナイトメア')) {
    return {
      archetype: '快攻梦魇',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
      },
      keyCards: [],
      modelCandidates: ['data/phi-learned-aggronm-pw.json'],
      v2Paths: new Set(['data/phi-learned-aggronm-pw.json']),
      defaultLambda: 0.5,
    };
  }
  if (dName.includes('打脸龙') || dName.includes('フェイスドラゴン')) {
    return {
      archetype: '打脸龙',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
      },
      keyCards: [],
      modelCandidates: ['data/phi-learned-facedragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-facedragon-pw.json']),
      defaultLambda: 0.5,
    };
  }
  if (dName.includes('宇宙复仇者') || dName.includes('ハイランダーネメシス')) {
    return {
      archetype: '宇宙复仇者',
      category: 'control',
      phiOverrides: {
        unitWeight: 0.85,
        oppUnitDiscount: 1.08,
        handWeight: 0.22,
      },
      keyCards: [],
      modelCandidates: ['data/phi-learned-highlander-pw.json'],
      v2Paths: new Set(['data/phi-learned-highlander-pw.json']),
      defaultLambda: 0.5,
    };
  }
  if (dName.includes('护符主教') || dName.includes('アミュレットビショップ')) {
    return {
      archetype: '护符主教',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.85,
        oppUnitDiscount: 1.06,
        handWeight: 0.22,
        emblemWeight: 2.2,
      },
      keyCards: [],
      modelCandidates: ['data/phi-learned-amuletbishop-pw.json'],
      v2Paths: new Set(['data/phi-learned-amuletbishop-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 控制跳费龙（波摇花·夕夜 + 天噬证据 + 巴哈/慈雨厚控制）
  const isDragonCls = dCls.includes('龙');
  if (
    dName.includes('控制跳费龙') ||
    (isDragonCls &&
      !dName.includes('打脸') &&
      !dName.includes('フェイス') &&
      (deckHasCard(deck, '10544120', '波摇花·夕夜') ||
        deckHasCard(deck, '11044110', '天噬三恶·莱特欧芙') ||
        deckHasCard(deck, '10243110', '苍海的制裁·尼普顿') ||
        deckHasCard(deck, '10804110', '阿尔比昂巴哈姆特') ||
        deckHasCard(deck, '11041310', '水龙神的慈雨') ||
        dName.includes('控制') ||
        dArch === 'control'))
  ) {
    return {
      archetype: '控制跳费龙',
      category: 'control',
      phiOverrides: {
        unitWeight: 0.80,
        oppUnitDiscount: 1.12,
        handWeight: 0.25,
        emblemWeight: 2.8,
      },
      keyCards: ['10042310', '10544120', '11043110', '10544110', '10804110'],
      modelCandidates: ['data/phi-learned-ctrldragon-pw.json', 'data/phi-learned-rampdragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-ctrldragon-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 跳费龙（偏任务/资源囤积）
  if (
    dName.includes('跳费龙') || dName.includes('ランプドラゴン') ||
    (isDragonCls && (deckHasCard(deck, '10042310', '龙之启示') || deckHasCard(deck, '10041310', '龙之启示')))
  ) {
    return {
      archetype: '跳费龙',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.82,
        oppUnitDiscount: 1.04,
        handWeight: 0.22,
        faceDamage: 1.50,
      },
      keyCards: [],
      modelCandidates: ['data/phi-learned-rampdragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-rampdragon-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 中速梦魇
  if (dName.includes('中速梦魇') || dName.includes('ミッドレンジナイトメア')) {
    return {
      archetype: '中速梦魇',
      category: 'midrange',
      phiOverrides: {},
      keyCards: [],
      modelCandidates: ['data/phi-learned-midnm-pw.json'],
      v2Paths: new Set(['data/phi-learned-midnm-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 通用快攻 / 通用控制兜底
  if (dArch === 'aggro' || /快攻|打脸|アグロ|フェイス/.test(dName)) {
    return {
      archetype: '通用快攻',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
      },
      keyCards: [],
      modelCandidates: [],
      v2Paths: new Set(),
      defaultLambda: 0.5,
    };
  }

  if (dArch === 'control' || /控制|コントロール|龟/.test(dName)) {
    return {
      archetype: '通用控制',
      category: 'control',
      phiOverrides: {
        unitWeight: 0.82,
        oppUnitDiscount: 1.10,
        handWeight: 0.24,
        emblemWeight: 2.4,
      },
      keyCards: [],
      modelCandidates: [],
      v2Paths: new Set(),
      defaultLambda: 0.5,
    };
  }

  return {
    archetype: '纯Φ',
    category: 'balanced',
    phiOverrides: {},
    keyCards: [],
    modelCandidates: [],
    v2Paths: new Set(),
    defaultLambda: 0,
  };
}

/** 构造合并了原型 Φ 覆盖与 keyCards 的生效卡组视图（不篡改原卡组对象）。 */
export function applyArchetypePhiToDeck(deck, { disableArchetypePhi = false } = {}) {
  const arch = resolveArchetypeTuning(deck);
  if (disableArchetypePhi) return { deck, arch };
  const hasOverrides = Object.keys(arch.phiOverrides).length > 0;
  const mergedPhi = hasOverrides
    ? { ...(deck?.phi ?? {}), ...arch.phiOverrides }
    : (deck?.phi ?? undefined);
  const existingKeys = Array.isArray(deck?.phiKeyCards) && deck.phiKeyCards.length > 0;
  const mergedKeys = existingKeys ? deck.phiKeyCards : (arch.keyCards.length > 0 ? arch.keyCards : deck?.phiKeyCards);
  return {
    arch,
    deck: {
      ...deck,
      ...(mergedPhi ? { phi: mergedPhi } : {}),
      ...(mergedKeys ? { phiKeyCards: mergedKeys } : {}),
    },
  };
}

function resolveModelAndLambda(deck, arch, modelPath, lambdaOverride = null) {
  if (modelPath === 'none' || modelPath === 'off' || modelPath === false) {
    return { model: null, modelName: null, lambda: 0 };
  }

  const explicitLam = lambdaOverride != null && Number.isFinite(Number(lambdaOverride))
    ? Number(lambdaOverride)
    : null;

  if (typeof modelPath === 'string' && modelPath.trim() && modelPath !== 'auto') {
    const p = modelPath.trim();
    const m = loadModelCached(p);
    const lam = explicitLam ?? (deck?.phiMixLambda != null && Number(deck.phiMixLambda) > 0 ? Number(deck.phiMixLambda) : (arch.defaultLambda || 0.5));
    return { model: m, modelName: m ? basename(p) : null, lambda: m ? lam : 0 };
  }

  for (const rel of arch.modelCandidates) {
    const abs = join(process.cwd(), rel);
    if (!existsSync(abs)) continue;
    const m = loadModelCached(abs);
    if (!m) continue;
    const isV2 = arch.v2Paths.has(rel);
    const rawRecLam = m?.meta?.meta?.recommendedLambda ?? m?.meta?.recommendedLambda;
    const recLam = rawRecLam != null && Number.isFinite(Number(rawRecLam)) ? Number(rawRecLam) : null;
    const lam = explicitLam ?? recLam ?? (isV2 ? arch.defaultLambda : (deck?.phiMixLambda != null ? Number(deck.phiMixLambda) : arch.defaultLambda));
    if (lam <= 0 && !isV2) continue;
    return { model: m, modelName: basename(abs), lambda: lam > 0 ? lam : arch.defaultLambda };
  }

  return { model: null, modelName: null, lambda: 0 };
}

/** 描述某卡组当前解析出的原型调优、V 表与 λ（便于战报透明呈现）。 */
export function describeModelForDeck(deck, modelPath = 'auto', lambdaOverride = null) {
  const arch = resolveArchetypeTuning(deck);
  const { modelName, lambda } = resolveModelAndLambda(deck, arch, modelPath, lambdaOverride);
  return {
    archetype: arch.archetype,
    category: arch.category,
    modelName,
    lambda,
    hasPhiTune: Object.keys(arch.phiOverrides).length > 0,
  };
}

/** 构造起手换牌策略。 */
export function buildMulligan(mode = 'off', _deck = null) {
  if (!mode || mode === 'off' || mode === 'none') return null;
  if (mode === 'lala') {
    return {
      keep: (hc) => {
        const cid = String(hc?.cardId ?? hc?.id ?? '');
        return Number(hc?.cost ?? 99) <= 2 || cid === '11034110';
      },
    };
  }
  throw new Error(`未知 mulligan 模式: ${mode}`);
}

/**
 * 构造 A7 / TE 完整上下文（供 `createDecider('te')` 与反事实采样复用）。
 */
export function buildTeContext({
  deck,
  ruleset,
  cards,
  modelPath = 'auto',
  lambdaOverride = null,
  disableArchetypePhi = false,
  teNodeCap = 12000,
  perFirstCap = 600,
}) {
  const { deck: effDeck, arch } = applyArchetypePhiToDeck(deck, { disableArchetypePhi });
  const { model, lambda } = resolveModelAndLambda(effDeck, arch, modelPath, lambdaOverride);
  const deployOpts = buildDeployOpts(effDeck, model, { steps: 12, lambda });

  const r12Pick = (st) => {
    const { actions, scores } = scoreCandidatesRollout(st, ruleset, deployOpts);
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };

  const leafOpts = { weights: deployOpts.weights, keywords: KEYWORD_VALUE };
  const baseFn = typeof deployOpts.valueFn === 'function'
    ? deployOpts.valueFn
    : (st) => positionValue(st, leafOpts);
  const prof = teProfileForDeck(effDeck);
  const comboNeedOf = prof.comboGateW ? makeComboNeedOf(cards) : null;
  const comboBonusOf = prof.comboGateW ? makeComboBonusOf(cards) : null;
  const foeHealNames = prof.evolveTargetW ? makeLeaderHealNames(cards) : null;
  const teLeaf = makeTeLeaf(baseFn, {
    ...prof,
    ...(comboNeedOf ? { comboNeedOf } : {}),
    ...(comboBonusOf ? { comboBonusOf } : {}),
    ...(foeHealNames ? { foeHealNames } : {}),
  });
  const nodeCap = Number.isFinite(Number(teNodeCap)) && Number(teNodeCap) > 0 ? Number(teNodeCap) : 12000;
  const pCap = Number.isFinite(Number(perFirstCap)) && Number(perFirstCap) >= 0 ? Number(perFirstCap) : 600;
  const teOpts = makeTeOpts(teLeaf.valueFn, {
    nodeCap,
    perFirstCap: pCap,
  });
  const harvestOpts = {
    weights: deployOpts.weights,
    keyCards: resolvePhiKeyCards(effDeck),
  };

  return {
    effDeck,
    arch,
    model,
    lambda,
    deployOpts,
    r12Pick,
    teLeaf,
    teOpts,
    harvestOpts,
  };
}

/**
 * 构造同步纯 JS 决策函数：(state) => action。
 * @param {'heur'|'heurTuned'|'r12mix'|'te'} armName
 */
export function createDecider(
  armName,
  {
    deck,
    ruleset,
    cards,
    modelPath = 'auto',
    lambdaOverride = null,
    disableArchetypePhi = false,
    teNodeCap = 12000,
  },
) {
  if (armName === 'heur') {
    const opts = { weights: VALUE, keywords: KEYWORD_VALUE };
    return (st) => {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }

  if (armName === 'heurTuned') {
    const opts = { weights: TUNED_VALUE, keywords: KEYWORD_VALUE };
    return (st) => {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }

  if (armName === 'r12mix') {
    const { deck: effDeck, arch } = applyArchetypePhiToDeck(deck, { disableArchetypePhi });
    const { model, lambda } = resolveModelAndLambda(effDeck, arch, modelPath, lambdaOverride);
    const deployOpts = buildDeployOpts(effDeck, model, { steps: 12, lambda });
    return (st) => {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, deployOpts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }

  if (armName === 'te') {
    const { r12Pick, teLeaf, teOpts } = buildTeContext({
      deck,
      ruleset,
      cards,
      modelPath,
      lambdaOverride,
      disableArchetypePhi,
      teNodeCap,
      perFirstCap: 600,
    });

    return (st) => {
      teLeaf.refresh(st);
      const r = enumerateTurnEnds(st, ruleset, teOpts);
      if (r.exact && r.index != null) {
        const acts = enumerateActions(st, ruleset);
        if (acts[r.index]) return acts[r.index];
      }
      return r12Pick(st);
    };
  }

  throw new Error(`未知决策臂名称: ${armName}（可选: heur|heurTuned|r12mix|te）`);
}
