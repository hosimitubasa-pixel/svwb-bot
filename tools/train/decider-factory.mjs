// 复用型决策器工厂（分原型任务/快攻 Φ 权重 + 专用 MLP V 表自动挂载）
//
// 严格复用既有决策代码（search / rollout / turn-ends / te-defaults / deploy / deck-phi），
// 并按原型实施结构化 Φ 调整：
//   - 任务/运营型（连击妖、愚者增幅、人灭仇、跳费龙）：适当削弱场面分(unitWeight)、抬高对手威胁折算、增加任务分与手牌资源分(handWeight)
//   - 快攻/抢血型（节奏妖、兔教、海盗皇、快攻梦魇、打脸龙）：增强抢血分(faceDamage)并适当降低对手非致命场面折算

import { existsSync, statSync } from 'node:fs';
import { join, basename, resolve } from 'node:path';
import { nativeDecider } from '../../src/core/native.js';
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
import { MULLIGAN_PRESETS, makeMulligan } from '../../src/decide/mulligan.js';
import { makeTeLeaf, makeTeOpts, teProfileForDeck } from './te-defaults.mjs';
import {
  buildRustPayloads,
  buildTurnEndsOptsPayload,
  rustPickRollout,
} from './rust-bridge.mjs';

const MODEL_CACHE = new Map();

function loadModelCached(pathStr) {
  if (!pathStr || !existsSync(pathStr)) return null;
  const st = statSync(pathStr);
  const cacheKey = `${pathStr}|${Math.round(st.mtimeMs)}|${st.size}`;
  if (!MODEL_CACHE.has(cacheKey)) {
    MODEL_CACHE.set(cacheKey, loadPhiModel(pathStr));
  }
  return MODEL_CACHE.get(cacheKey);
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

  if (deckHasCard(deck, '10934110', '万术的罪人·赛菲')) {
    const path = 'data/phi-learned-sephie-pw.json';
    return { archetype: '实验法', category: 'combo', phiOverrides: {}, keyCards: ['10934110'],
      modelCandidates: [path], v2Paths: new Set([path]), defaultLambda: 1 };
  }

  if (isLalaDeck(deck)) {
    const entries = Array.isArray(deck?.cards) && deck.cards.length > 0 ? deck.cards : (deck?.decklist ?? []);
    const operaCnt = entries
      .filter((c) => String(c?.id ?? c?.cardId ?? '') === '11033110' || c?.name === '歌剧助手')
      .reduce((acc, c) => acc + Number(c?.count ?? 1), 0);
    const isLala4Explicit = dName.includes('拉拉土4') || dName.includes('156');
    const isLalaEvidence =
      !isLala4Explicit &&
      (dName.includes('拉拉证据土') ||
        deckHasCard(deck, '11032110', '无聊顾问') ||
        operaCnt >= 2);
    if (isLalaEvidence) {
      return {
        archetype: '拉拉证据土',
        category: 'quest',
        phiOverrides: {
          oppUnitDiscount: 1.08,
          faceDamage: 1.25,
          evidenceWeight: 1.2,
          emblemWeight: 2.0,
        },
        keyCards: ['10734110', '11034120', '11034110', '11033110'],
        modelCandidates: ['data/phi-learned-lalaevidence-pw.json', 'data/phi-learned-d156-pw.json'],
        v2Paths: new Set(['data/phi-learned-lalaevidence-pw.json']),
        defaultLambda: 1.0,
      };
    }
    if (isLala4Explicit) {
      return {
        archetype: '拉拉土',
        category: 'quest',
        phiOverrides: {
          oppUnitDiscount: 1.08,
          faceDamage: 1.25,
          evidenceWeight: 1.2,
          emblemWeight: 2.0,
        },
        keyCards: ['10734110', '11034120', '11034110', '11033110'],
        modelCandidates: ['data/phi-learned-lala4-pw.json', 'data/phi-learned-lalaevidence-pw.json', 'data/phi-learned-lala4-v2-pw.json', 'data/phi-learned-d156-pw.json'],
        v2Paths: new Set(['data/phi-learned-lala4-pw.json', 'data/phi-learned-lalaevidence-pw.json', 'data/phi-learned-lala4-v2-pw.json']),
        defaultLambda: 1.25,
      };
    }
    return {
      archetype: '拉拉土',
      category: 'quest',
      phiOverrides: {},
      keyCards: ['10734110', '11034120'],
      modelCandidates: ['data/phi-learned-lala4-v2-pw.json', 'data/phi-learned-lalaevidence-pw.json', 'data/phi-learned-d156-pw.json'],
      v2Paths: new Set(['data/phi-learned-lala4-v2-pw.json']),
      defaultLambda: 1.0,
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

  // 任务/运营型 — 证据土（满劫焰奇美拉、无拉拉安瑟姆）：保留卡组 sigilWeight，适度强化证据/纹章与手牌资源
  if (
    !isLalaDeck(deck) &&
    !deckHasCard(deck, '10534110', '漫步的《愚者》·琳库露') &&
    (Number(deck?.phi?.sigilWeight ?? 0) > 0 ||
      deckHasCard(deck, '10031210', '魔女的炼金炉') ||
      deckHasCard(deck, '11034110', '迷歌侦探·诺茵华薇儿'))
  ) {
    return {
      archetype: '证据土',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.84,
        oppUnitDiscount: 1.06,
        handWeight: 0.22,
        evidenceWeight: 1.2,
        emblemWeight: 2.2,
      },
      keyCards: ['11034110', '11034120', '10634110'],
      modelCandidates: ['data/phi-learned-earthevidence-pw.json'],
      v2Paths: new Set(['data/phi-learned-earthevidence-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 任务型 — 异形连击妖（操量的安纳提玛 + 播撒生命的异形）：独立路由防撞老连击妖表
  if (
    dName.includes('异形连击妖') ||
    (deckHasCard(deck, '11014120', '播撒生命的异形') && deckHasCard(deck, '10714110', '操量的安纳提玛·达斯特迪兹'))
  ) {
    return {
      archetype: '异形连击妖',
      category: 'quest',
      phiOverrides: {
        unitWeight: 0.78,
        oppUnitDiscount: 1.05,
        handWeight: 0.24,
        emblemWeight: 2.8,
      },
      keyCards: ['11014120', '10714120', '10814110', '10914110'],
      modelCandidates: ['data/phi-learned-anomalyelf-pw.json'],
      v2Paths: new Set(['data/phi-learned-anomalyelf-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 任务型 — 连击妖（含操量的安纳提玛 / 冰界鹿王）：适度削弱场面分，增加手牌资源与纹章任务分
  if (deckHasCard(deck, '10714110', '操量的安纳提玛·达斯特迪兹') || deckHasCard(deck, '10714120', '冰界鹿王')) {
    const isComboElfUlt6 = dName.includes('连击妖终极6');
    const isHangedElf = dName.includes('连击妖倒吊人');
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
      modelCandidates: isComboElfUlt6
        ? ['data/phi-learned-comboelf6-pw.json']
        : ['data/phi-learned-comboelf-v2-pw.json', 'data/phi-learned-d152-pw.json'],
      v2Paths: new Set(isComboElfUlt6 ? ['data/phi-learned-comboelf6-pw.json'] : ['data/phi-learned-comboelf-v2-pw.json']),
      defaultLambda: (isComboElfUlt6 || isHangedElf) ? 1.25 : 1.0,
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
    const isWgpTempoElf = dName.includes('WGP冠军节奏妖') || String(deck?.id ?? '').includes('wgp2026-beita-tempoelf');
    return {
      archetype: '节奏妖',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
        emblemWeight: 2.0,
      },
      keyCards: ['11014110', '11013110', '11013310', '11012310'],
      modelCandidates: isWgpTempoElf ? ['data/phi-learned-wgptempoelf-pw.json'] : ['data/phi-learned-tempoelf-pw.json'],
      v2Paths: new Set(isWgpTempoElf ? ['data/phi-learned-wgptempoelf-pw.json'] : ['data/phi-learned-tempoelf-pw.json']),
      defaultLambda: isWgpTempoElf ? 1.0 : 0.5,
    };
  }

  // 快攻/抢血型 — 兔教（含进化兔教专属拆分）
  if (deckHasCard(deck, '11064110', '地害三恶·拉碧妲赫特') || deckHasCard(deck, '11062310', '荒废的繁殖')) {
    const isEvoRabbit =
      deckHasCard(deck, '10564110', '思念的《力量》·索菲娜') ||
      deckHasCard(deck, '10864110', '飞跃的姐妹') ||
      dName.includes('进化兔教');
    if (isEvoRabbit) {
      return {
        archetype: '进化兔教',
        category: 'aggro',
        phiOverrides: {
          faceDamage: 1.00,
          oppUnitDiscount: 1.25,
          emblemWeight: 2.0,
        },
        keyCards: ['11064110', '11062310', '10564110', '10864110', '10864120'],
        modelCandidates: ['data/phi-learned-evobishop-pw.json', 'data/phi-learned-rabbit-v2-pw.json', 'data/phi-learned-d145-pw.json'],
        v2Paths: new Set(['data/phi-learned-evobishop-pw.json', 'data/phi-learned-rabbit-v2-pw.json']),
        defaultLambda: 1.0,
      };
    }
    const isRabbit1 = dName.includes('兔教1') && !dName.includes('进化');
    if (isRabbit1) {
      return {
        archetype: '兔教1',
        category: 'aggro',
        phiOverrides: {
          faceDamage: 1.00,
          oppUnitDiscount: 1.25,
          emblemWeight: 2.0,
        },
        keyCards: ['11064110', '11062310', '10861120', '10864120'],
        modelCandidates: ['data/phi-learned-rabbit1-pw.json', 'data/phi-learned-rabbit-v2-pw.json', 'data/phi-learned-d145-pw.json'],
        v2Paths: new Set(['data/phi-learned-rabbit1-pw.json', 'data/phi-learned-rabbit-v2-pw.json']),
        defaultLambda: 1.5,
      };
    }
    return {
      archetype: '兔教',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.00,
        oppUnitDiscount: 1.25,
        emblemWeight: 2.0,
      },
      keyCards: ['11064110', '11062310', '10861120', '10864120'],
      modelCandidates: ['data/phi-learned-rabbit-v2-pw.json', 'data/phi-learned-d145-pw.json'],
      v2Paths: new Set(['data/phi-learned-rabbit-v2-pw.json']),
      defaultLambda: 1.25,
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
        modelCandidates: ['data/phi-learned-ctrlroyal-r13-pw.json', 'data/phi-learned-ctrlroyal-pw.json', 'data/phi-learned-d129-pw.json'],
        v2Paths: new Set(['data/phi-learned-ctrlroyal-r13-pw.json', 'data/phi-learned-ctrlroyal-pw.json']),
        defaultLambda: 1.25,
      };
    }
    const isRoyal3 = dName.includes('证据皇3');
    return {
      archetype: '证据皇',
      category: 'control',
      phiOverrides: {},
      keyCards: ['11024110', '10924120', '10724120', '10624110'],
      modelCandidates: isRoyal3
        ? ['data/phi-learned-evidenceroyal3-pw.json', 'data/phi-learned-evidenceroyal2-pw.json', 'data/phi-learned-d129-pw.json']
        : ['data/phi-learned-evidenceroyal2-pw.json', 'data/phi-learned-d129-pw.json'],
      v2Paths: new Set(isRoyal3 ? ['data/phi-learned-evidenceroyal3-pw.json', 'data/phi-learned-evidenceroyal2-pw.json'] : ['data/phi-learned-evidenceroyal2-pw.json']),
      defaultLambda: isRoyal3 ? 1.5 : 0.5,
    };
  }

  // 铺场连携皇（统音·吉尔达利娅铺场轴，不含表里侦探与海盗巴巴洛丝）
  if (
    dName.includes('铺场皇') ||
    (dCls.includes('皇家') &&
      deckHasCard(deck, '10724110', '统音的安纳提玛·吉尔达利娅') &&
      !deckHasCard(deck, '11024110', '表里侦探·诺·莱芙') &&
      !deckHasCard(deck, '10924110', '逆行的罪人·巴巴洛丝'))
  ) {
    return {
      archetype: '铺场连携皇',
      category: 'midrange',
      phiOverrides: {},
      keyCards: ['10724110', '10924120', '10724120', '10824120'],
      modelCandidates: ['data/phi-learned-boardroyal-pw.json'],
      v2Paths: new Set(['data/phi-learned-boardroyal-pw.json']),
      defaultLambda: 0.5,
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
  if (dName.includes('连携皇家') || dName.includes('連携ロイヤル')) {
    return {
      archetype: '连携皇家',
      category: 'midrange',
      phiOverrides: {},
      keyCards: ['10724110', '10424120', '10824110', '10724120', '10423110'],
      modelCandidates: ['data/phi-learned-rallyroyal-pw.json'],
      v2Paths: new Set(['data/phi-learned-rallyroyal-pw.json']),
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
  // 吉尔沃打脸龙（打脸龙1，含 10 弹龙惧·吉尔沃）：独立路由避免误挂载旧打脸龙 V 表（排除打脸龙主表本身）
  if (
    dName.includes('打脸龙1') ||
    (dCls.includes('龙') &&
      !dName.includes('打脸龙') &&
      !dName.includes('フェイスドラゴン') &&
      deckHasCard(deck, '11044120', '龙惧·吉尔沃'))
  ) {
    return {
      archetype: '吉尔沃打脸龙',
      category: 'aggro',
      phiOverrides: {
        faceDamage: 1.75,
        oppUnitDiscount: 0.88,
      },
      keyCards: ['11044120', '10644120', '10944110', '10644110'],
      modelCandidates: ['data/phi-learned-gilvadragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-gilvadragon-pw.json']),
      defaultLambda: 1.0,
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
      keyCards: ['11044120', '10644120', '10944110', '10644110'],
      modelCandidates: ['data/phi-learned-facedragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-facedragon-pw.json']),
      defaultLambda: 1.25,
    };
  }
  if (
    dName.includes('神器复仇者') ||
    dName.includes('AFネメシス') ||
    deckHasCard(deck, '10774110', '虚刻的安纳提玛·斯卡雷特')
  ) {
    return {
      archetype: '神器复仇者',
      category: 'midrange',
      phiOverrides: {},
      keyCards: ['10774110', '10674110', '10874110', '10774120', '10574120'],
      modelCandidates: ['data/phi-learned-artifact-pw.json'],
      v2Paths: new Set(['data/phi-learned-artifact-pw.json']),
      defaultLambda: 1.0,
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
  if (dName.includes('进化主教') || dName.includes('進化ビショップ')) {
    return {
      archetype: '进化主教',
      category: 'control',
      phiOverrides: {},
      keyCards: ['10964110', '10963210', '10864110', '10564110', '10864120'],
      modelCandidates: ['data/phi-learned-evobishop-pw.json'],
      v2Paths: new Set(['data/phi-learned-evobishop-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 天噬证据跳费龙（天噬三恶·莱特欧芙 + 天噬运货人 + 理想国之神·列加尔）
  const isDragonCls = dCls.includes('龙');
  if (
    dName.includes('天噬证据跳费龙') ||
    (isDragonCls &&
      !dName.includes('打脸') &&
      !dName.includes('フェイス') &&
      deckHasCard(deck, '11044110', '天噬三恶·莱特欧芙') &&
      deckHasCard(deck, '11042110', '天噬运货人'))
  ) {
    return {
      archetype: '天噬证据跳费龙',
      category: 'control',
      phiOverrides: {
        unitWeight: 0.80,
        oppUnitDiscount: 1.12,
        handWeight: 0.25,
        evidenceWeight: 1.4,
        emblemWeight: 2.8,
      },
      keyCards: ['10042310', '10544120', '11043110', '11004110', '11044110'],
      modelCandidates: ['data/phi-learned-evidencedragon-pw.json'],
      v2Paths: new Set(['data/phi-learned-evidencedragon-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 控制跳费龙（波摇花·夕夜 + 天噬证据 + 巴哈/慈雨厚控制）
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

  // 证据梦魇（诺克坦的审讯 / 证据套件）
  if (
    dName.includes('证据梦魇') ||
    (dCls.includes('梦魇') && deckHasCard(deck, '11053310', '诺克坦的审讯') && !dName.includes('中速'))
  ) {
    return {
      archetype: '证据梦魇',
      category: 'midrange',
      phiOverrides: {
        evidenceWeight: 1.2,
        emblemWeight: 2.0,
      },
      keyCards: ['11054110', '10754120', '10954120', '10854120'],
      modelCandidates: ['data/phi-learned-evidencenm-pw.json'],
      v2Paths: new Set(['data/phi-learned-evidencenm-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 格莫瑞中速梦魇（中速梦魇1，含 10 弹末日变换·格莫瑞 + 残思侦探·诺克坦）：独立路由避免与中速梦魇2撞表
  if (
    dName.includes('中速梦魇1') ||
    (dCls.includes('梦魇') &&
      !dName.includes('中速梦魇2') &&
      !dName.includes('ミッドレンジ') &&
      !dName.includes('证据') &&
      deckHasCard(deck, '11054120', '末日变换·格莫瑞') &&
      deckHasCard(deck, '11054110', '残思侦探·诺克坦'))
  ) {
    return {
      archetype: '格莫瑞中速梦魇',
      category: 'midrange',
      phiOverrides: {
        emblemWeight: 1.8,
      },
      keyCards: ['11054120', '11054110', '10754110', '10854120'],
      modelCandidates: ['data/phi-learned-gremorynm-pw.json'],
      v2Paths: new Set(['data/phi-learned-gremorynm-pw.json']),
      defaultLambda: 0.5,
    };
  }

  // 中速梦魇
  if (dName.includes('中速梦魇') || dName.includes('ミッドレンジナイトメア')) {
    const isMidnm2 =
      deckHasCard(deck, '10754110', '傍死的安纳提玛·徒姬') &&
      deckHasCard(deck, '10954110', '伊斯坦戴德 对 玛尔奇盖特');
    return {
      archetype: '中速梦魇',
      category: 'midrange',
      phiOverrides: isMidnm2 ? { emblemWeight: 2.2 } : {},
      keyCards: isMidnm2 ? ['11054120', '10754110', '10954110', '10954120', '10754120'] : [],
      modelCandidates: ['data/phi-learned-midnm-pw.json'],
      v2Paths: new Set(['data/phi-learned-midnm-pw.json']),
      defaultLambda: isMidnm2 ? 1.5 : 0.5,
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
    return { model: null, modelName: null, modelAbsPath: null, lambda: 0 };
  }

  const explicitLam = lambdaOverride != null && Number.isFinite(Number(lambdaOverride))
    ? Number(lambdaOverride)
    : null;

  if (typeof modelPath === 'string' && modelPath.trim() && modelPath !== 'auto') {
    const p = modelPath.trim();
    const abs = resolve(p);
    const m = loadModelCached(abs);
    const rawRecLam = m?.meta?.meta?.recommendedLambda ?? m?.meta?.recommendedLambda;
    const recLam = rawRecLam != null && Number.isFinite(Number(rawRecLam)) && Number(rawRecLam) > 0
      ? Number(rawRecLam)
      : null;
    const lam = explicitLam ?? recLam ?? (deck?.phiMixLambda != null && Number(deck.phiMixLambda) > 0 ? Number(deck.phiMixLambda) : (arch.defaultLambda || 0.5));
    return { model: m, modelName: m ? basename(abs) : null, modelAbsPath: m ? abs : null, lambda: m ? lam : 0 };
  }

  for (const rel of arch.modelCandidates) {
    const abs = join(process.cwd(), rel);
    if (!existsSync(abs)) continue;
    const m = loadModelCached(abs);
    if (!m) continue;
    const isV2 = arch.v2Paths.has(rel);
    const rawRecLam = m?.meta?.meta?.recommendedLambda ?? m?.meta?.recommendedLambda;
    const recLam = rawRecLam != null && Number.isFinite(Number(rawRecLam)) ? Number(rawRecLam) : null;
    const lam = explicitLam ?? (arch.overrideLambda != null ? arch.overrideLambda : null) ?? recLam ?? (isV2 ? arch.defaultLambda : (deck?.phiMixLambda != null ? Number(deck.phiMixLambda) : arch.defaultLambda));
    if (lam <= 0 && !isV2) continue;
    return { model: m, modelName: basename(abs), modelAbsPath: abs, lambda: lam > 0 ? lam : arch.defaultLambda };
  }

  return { model: null, modelName: null, modelAbsPath: null, lambda: 0 };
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

/** 根据卡组特征与 SVWB 5v5 门禁实测结果匹配最佳起手预设（用于 `--mulligan auto`）。 */
export function resolveAutoMulliganPreset(deck) {
  if (!deck) return null;
  if (deck.mulligan && typeof deck.mulligan === 'object') return deck.mulligan;
  if (typeof deck.mulligan === 'string' && MULLIGAN_PRESETS[deck.mulligan]) return deck.mulligan;

  const dName = String(deck?.nameZh ?? deck?.name ?? deck?.id ?? '');
  const pick = (...keys) => keys.find((k) => Boolean(MULLIGAN_PRESETS[k])) ?? null;

  if (isLalaDeck(deck)) {
    // Round 5 Step B (1680局 3种子PK): 恢复拉拉土4分座留牌 +1.43pp (47.08% -> 48.51%)
    const isLala4 = dName.includes('156') || dName.includes('拉拉土4');
    if (isLala4) return pick('lala4');
    if (dName.includes('拉拉证据土') || deckHasCard(deck, '11032110', '无聊顾问')) {
      return pick('lalaevidence');
    }
    return null;
  }
  if (deckHasCard(deck, '10534110', '漫步的《愚者》·琳库露')) return pick('fool');
  if (dName.includes('打脸龙1')) return pick('gilvadragon');
  if (dName.includes('打脸龙') && !dName.includes('打脸龙1')) return pick('facedragon');
  // 控制证据皇（Round 13 Step B low_curve 3种子PK 59.66%，较 off 56.88% +2.79pp，3/3胜）
  if (dName.includes('控制证据皇') || (dName.includes('控制') && deckHasCard(deck, '11024110', '表里侦探·诺·莱芙'))) {
    return pick('ctrlroyal');
  }
  if (dName.includes('证据皇3')) return pick('evidenceroyal3');
  if (dName.includes('证据皇2')) return pick('evidenceroyal2');
  if (dName.includes('进化兔教')) return pick('evobishop');
  if (dName.includes('兔教2')) return pick('rabbit2');
  if (dName.includes('兔教1') && !dName.includes('进化')) return pick('rabbit1');
  if (dName.includes('WGP冠军节奏妖') || String(deck?.id ?? '').includes('wgp2026-beita-tempoelf')) {
    return pick('tempoelf');
  }
  if (dName.includes('连击妖倒吊人')) return pick('hangedelf');
  if (
    !dName.includes('异形') &&
    !deckHasCard(deck, '11014120', '播撒生命的异形') &&
    (dName.includes('连击妖') || deckHasCard(deck, '10714110', '操量的安纳提玛·达斯特迪兹'))
  ) {
    return pick('comboelf');
  }
  if (dName.includes('快攻梦魇')) return pick('aggronm');
  if (dName.includes('中速梦魇1')) return pick('gremorynm');
  if (dName.includes('中速梦魇') && !dName.includes('中速梦魇1')) return pick('midnm');
  if (dName.includes('证据梦魇')) return pick('evidencenm');
  if (dName.includes('造物仇') || dName.includes('神器复仇者') || deckHasCard(deck, '10774110', '虚刻的安纳提玛·斯卡雷特')) {
    return pick('artifact');
  }
  return null;
}

function resolveMulliganSpec(mode = 'off', deck = null) {
  if (!mode || mode === 'off' || mode === 'none') return null;
  if (mode === 'auto') {
    const autoKey = resolveAutoMulliganPreset(deck);
    if (!autoKey) return null;
    return typeof autoKey === 'string' ? MULLIGAN_PRESETS[autoKey] : autoKey;
  }
  if (mode === 'lala') {
    return {
      keepCardIds: ['11034110'],
      keepNames: [],
      maxCost: 2,
      rngXor: 0x9e3779b9,
    };
  }
  if (typeof mode === 'object') return mode;
  if (typeof mode === 'string' && MULLIGAN_PRESETS[mode]) return MULLIGAN_PRESETS[mode];
  throw new Error(`未知 mulligan 模式: ${mode}`);
}

/** 构造起手换牌策略。 */
export function buildMulligan(mode = 'off', deck = null) {
  const spec = resolveMulliganSpec(mode, deck);
  return spec ? makeMulligan(spec) : null;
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
  backend = 'rust',
}) {
  const { deck: effDeck, arch } = applyArchetypePhiToDeck(deck, { disableArchetypePhi });
  const { model, modelAbsPath, lambda } = resolveModelAndLambda(effDeck, arch, modelPath, lambdaOverride);
  const deployOpts = buildDeployOpts(effDeck, model, { steps: 12, lambda });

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
    useComboNeed: Boolean(prof.comboGateW),
    ...(comboNeedOf ? { comboNeedOf } : {}),
    ...(comboBonusOf ? { comboBonusOf } : {}),
  });
  const harvestOpts = {
    weights: deployOpts.weights,
    keyCards: resolvePhiKeyCards(effDeck),
  };

  const useRust = backend === 'rust';
  const rustPayloads = useRust
    ? buildRustPayloads({ deployOpts, teLeaf, lambda }, effDeck, { modelAbsPath })
    : null;

  const r12Pick = useRust
    ? (st) => rustPickRollout(st, rustPayloads, ruleset)
    : (st) => {
        const { actions, scores } = scoreCandidatesRollout(st, ruleset, deployOpts);
        return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      };

  return {
    backend: useRust ? 'rust' : 'js',
    effDeck,
    arch,
    model,
    modelAbsPath,
    lambda,
    deployOpts,
    rustPayloads,
    r12Pick,
    teLeaf,
    teOpts,
    harvestOpts,
  };
}

/**
 * 构造同步决策函数：(state) => action（支持 JS / Rust 双后端）。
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
    backend = 'rust',
  },
) {
  if (backend === 'rust') {
    if (armName === 'builtin') throw new Error('builtin requires the match simulator');
    return nativeDecider(buildRustDeciderSpec(armName, {
      deck, ruleset, cards, modelPath, lambdaOverride, disableArchetypePhi, teNodeCap,
    }));
  }
  if (backend !== 'js') throw new Error('Unknown backend: ' + backend);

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
      backend,
    });

    return (st) => {
      teLeaf.refresh(st);
      const r = enumerateTurnEnds(st, ruleset, teOpts);
      if ((r.exact || (teOpts.perFirstCap ?? 0) > 0) && r.index != null) {
        const acts = enumerateActions(st, ruleset);
        if (acts[r.index]) return acts[r.index];
      }
      return r12Pick(st);
    };
  }

  throw new Error(`未知决策臂名称: ${armName}（可选: heur|heurTuned|r12mix|te）`);
}

/** 将规范化卡组序列化为 Rust `DeckSpec` JSON 载荷。 */
export function serializeDeckForRust(deck) {
  const list = Array.isArray(deck?.cards) && deck.cards.length > 0
    ? deck.cards
    : (Array.isArray(deck?.decklist) ? deck.decklist : []);
  return {
    id: String(deck?.id ?? ''),
    name: String(deck?.nameZh ?? deck?.name ?? deck?.id ?? ''),
    class: String(deck?.class ?? deck?.cls ?? ''),
    cards: list.map((e) => ({
      ...(e.id != null ? { id: String(e.id) } : {}),
      ...(e.cardId != null ? { cardId: String(e.cardId) } : (e.id != null ? { cardId: String(e.id) } : {})),
      name: String(e.name ?? ''),
      ...(e.cost != null ? { cost: Number(e.cost) } : {}),
      count: Math.max(0, Math.trunc(Number(e.count ?? 1))),
    })),
  };
}

function serializeMulliganRule(rule) {
  if (!rule || typeof rule !== 'object') return null;
  return {
    keepCardIds: Array.isArray(rule.keepCardIds) ? [...rule.keepCardIds] : [],
    keepNames: Array.isArray(rule.keepNames) ? [...rule.keepNames] : [],
    ...(rule.maxCost != null ? { maxCost: Number(rule.maxCost) } : {}),
  };
}

/** 构造供 Rust MockGame 使用的 MulliganSpec JSON（与 buildMulligan / MULLIGAN_PRESETS 对齐）。 */
export function buildRustMulliganSpec(mode = 'off', deck = null) {
  const spec = resolveMulliganSpec(mode, deck);
  if (!spec) return null;
  const base = serializeMulliganRule(spec);
  return {
    ...base,
    ...(process.env.COMBO_ELF_ROYAL_TEMPO === '1' && base.keepCardIds.includes('10714110')
      && base.keepCardIds.includes('10503210') ? { royalTempo: true } : {}),
    ...(spec.first ? { first: serializeMulliganRule(spec.first) } : {}),
    ...(spec.second ? { second: serializeMulliganRule(spec.second) } : {}),
    rngXor: spec.rngXor != null ? Number(spec.rngXor) >>> 0 : 0x9e3779b9,
  };
}

/** 构造供 Rust `sim`（evalMatchesBatch / pairMatchesBatch）使用的 DeciderSpec JSON。 */
export function buildRustDeciderSpec(
  armName,
  {
    deck,
    ruleset,
    cards,
    modelPath = 'auto',
    lambdaOverride = null,
    disableArchetypePhi = false,
    teNodeCap = 12000,
    perFirstCap = 600,
    useTurnCache = false,
    teOptsOverride = null,
  } = {},
) {
  if (armName === 'builtin') {
    return { arm: 'builtin' };
  }
  if (armName === 'heur') {
    return {
      arm: 'heur',
      evalOpts: { weights: VALUE, keywords: KEYWORD_VALUE },
    };
  }
  if (armName === 'heurTuned') {
    return {
      arm: 'heurTuned',
      evalOpts: { weights: TUNED_VALUE, keywords: KEYWORD_VALUE },
    };
  }
  if (armName === 'r12mix' || armName === 'te') {
    const ctx = buildTeContext({
      deck,
      ruleset,
      cards,
      modelPath,
      lambdaOverride,
      disableArchetypePhi,
      teNodeCap,
      perFirstCap,
      backend: 'rust',
    });
    return {
      arm: armName,
      evalOpts: ctx.rustPayloads.evalOpts,
      modelKey: ctx.rustPayloads.modelKey,
      lambda: ctx.rustPayloads.lambda,
      teConfig: ctx.rustPayloads.teConfig,
      teOpts: buildTurnEndsOptsPayload(ctx.teOpts, teOptsOverride ?? {}),
      rolloutOpts: ctx.rustPayloads.rolloutOpts,
      useTurnCache: Boolean(useTurnCache),
    };
  }
  throw new Error(`未知决策臂名称: ${armName}（可选: builtin|heur|heurTuned|r12mix|te）`);
}

/** 构造供 Rust `harvestCounterfactualBatch` 使用的主/分叉决策器与 harvestEvalOpts。 */
export function buildRustHarvestSpec(
  deck,
  {
    ruleset,
    cards,
    meArm = 'te',
    modelPath = 'auto',
    lambdaOverride = null,
    disableArchetypePhi = false,
    teNodeCap = 6000,
    forkNodeCap = 1500,
    forkPerFirstCap = 200,
  } = {},
) {
  const ctx = buildTeContext({
    deck,
    ruleset,
    cards,
    modelPath,
    lambdaOverride,
    disableArchetypePhi,
    teNodeCap,
    perFirstCap: 600,
    backend: 'rust',
  });
  const mainTeOpts = buildTurnEndsOptsPayload(ctx.teOpts);
  const forkTeOpts = buildTurnEndsOptsPayload(
    makeTeOpts(ctx.teLeaf.valueFn, {
      nodeCap: forkNodeCap,
      perFirstCap: forkPerFirstCap,
      useComboNeed: Boolean(ctx.teOpts.useComboNeed),
    }),
  );
  const baseSpec = {
    arm: meArm,
    evalOpts: ctx.rustPayloads.evalOpts,
    modelKey: ctx.rustPayloads.modelKey,
    lambda: ctx.rustPayloads.lambda,
    teConfig: ctx.rustPayloads.teConfig,
    rolloutOpts: ctx.rustPayloads.rolloutOpts,
    useTurnCache: meArm !== 'r12mix',
  };
  return {
    myDecider: { ...baseSpec, teOpts: mainTeOpts },
    forkDecider: { ...baseSpec, teOpts: forkTeOpts },
    harvestEvalOpts: {
      weights: ctx.harvestOpts.weights,
      keywords: KEYWORD_VALUE,
      keyCards: ctx.harvestOpts.keyCards,
    },
  };
}
