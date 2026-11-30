// 对手卡组贝叶斯推断。算法与理由见 docs/deck-inference.md。
//
// 三层：职业过滤 → 特征卡硬判定 → IDF 加权似然累计（+ 节奏特征微调）

import { config } from '../../config.js';
import { loadDecks, candidatesForClass } from './decks.js';

const SOFTMAX_T = 1.0;

/** archetype → 期望的「打脸倾向」(0=纯控制, 1=纯快攻) */
const AGGRESSION_BY_ARCH = {
  aggro: 1.0,
  tempo: 0.7,
  midrange: 0.5,
  combo: 0.25,
  ramp: 0.3,
  control: 0.0,
};

/**
 * 从事件流提取对手的节奏画像。
 *
 * ⚠️ 局限：state.events 目前只含本回合事件，样本极少。
 * 接入真实引擎后，应由 adapter 提供整局的累计统计（打脸次数/交换次数/出牌费用均值），
 * 而不是每回合重算。详见 docs/deck-inference.md 第 5 节。
 */
export function rhythmProfile(state) {
  const evts = (state.events ?? []).filter((e) => e.by === 'opponent');
  const attacks = evts.filter((e) => e.kind === 'ATTACK');
  const faceAttacks = attacks.filter((e) => e.target === '英雄').length;
  return {
    aggression: attacks.length > 0 ? faceAttacks / attacks.length : 0.5,
    samples: attacks.length,
  };
}

/** 节奏匹配度，范围 [-1, 1]。 */
function rhythmMatch(profile, deck) {
  if (profile.samples === 0) return 0;
  const expected = AGGRESSION_BY_ARCH[deck.archetype] ?? 0.5;
  return 1 - Math.abs(profile.aggression - expected) * 2;
}

/**
 * 推断对手卡组。
 * @returns {{candidates: Array, unknown: boolean, top: Object|null}}
 *   candidates: [{deckId, name, confidence, evidence[], deck}]
 */
export function inferDecks(state, lib = loadDecks()) {
  const played = state.playedByOpponent ?? [];
  const heroClass = state.opponent.heroClass;
  const pool = candidatesForClass(lib, heroClass);
  const profile = rhythmProfile(state);

  const scored = pool.map((d) => {
    let score = Math.log(d.prior ?? 1 / pool.length);
    const evidence = [];
    let hitSignature = false;

    for (const name of played) {
      // —— 第二层：特征卡硬判定
      if (d.signature?.includes(name)) {
        score += config.signatureBonus;
        hitSignature = true;
        evidence.push(`${name}(特征卡)`);
        continue;
      }
      // —— 第三层：IDF 加权似然
      // 用职业内 IDF：同一张卡在「本职业」里的常见度才区分得了同职业原型。
      // 用全局 IDF 时，跨职业卡（如中立）分母被稀释，同职业原型会被拉平。
      const card = d.cards?.find((c) => c.name === name);
      const w = lib.idfForClass ? lib.idfForClass(heroClass, name) : lib.idf(name);
      const presence = card?.presence ?? 0.05; // 库外/未收录：给很小的先验，不是 0
      score += w * Math.log(presence);
      if (w >= 0.8) evidence.push(`${name}(w=${w.toFixed(1)})`);
    }

    // —— 节奏特征微调
    if (profile.samples > 0) score += rhythmMatch(profile, d) * config.rhythmWeight;

    return { deckId: d.id, name: d.name, score, evidence, deck: d, hitSignature };
  });

  // 对手一张牌都没出：不能猜，直接返回空候选
  if (played.length === 0) {
    return { candidates: [], unknown: true, top: null };
  }

  // softmax 归一化
  const max = Math.max(...scored.map((s) => s.score));
  const exps = scored.map((s) => Math.exp((s.score - max) * SOFTMAX_T));
  const sum = exps.reduce((a, b) => a + b, 0);
  const candidates = scored
    .map((s, i) => ({ ...s, confidence: exps[i] / sum }))
    .sort((a, b) => b.confidence - a.confidence);

  const top = candidates[0];
  return {
    candidates,
    top,
    unknown: !top || top.confidence < config.deckConfidenceFloor,
  };
}

/**
 * 原型 → 应对要点。只认这 6 个英文原型标签。
 *
 * 官方聚类卡组的 archetype 是玩家自起的卡组标题（中文），不在这张表里，
 * 会自动退到按费用曲线推导——所以这里不需要维护黑名单。
 */
const ARCHETYPE_LINES = {
  aggro: '对手是快攻：前中期以解场和保血为先，不要对拼打脸；低费解牌别急着交完',
  midrange: '对手是中速：按费用节奏做交换，防他中期最强的那一回合，手牌不要亏',
  control: '对手是控制：他靠后期终结，你前中期必须持续给压力，逼他提前交解牌',
  tempo: '对手是节奏：他会在某个回合靠单卡爆发抢节奏，那个回合尽量留着解牌',
  combo: '对手是组合技：他凑齐组件就赢，不要给他安全的回合，优先解掉组件从者',
  ramp: '对手是跳费：他会加速资源提前上大牌，抢在他成型前压死，别拖后期',
};

/**
 * 按费用曲线两端判断速度。
 *
 * 不用平均费用：影之诗卡组普遍塞满低费卡，平均费用挤在 2.1~5.9 的窄区间里
 * （实测 98 套中位 3.9），拿它分档会把法术巫师、护符主教这类中后期卡组
 * 一并误判成快攻。改为看两端占比——低费卡堆前期压力，高费卡堆后期终结。
 */
function speedOf(deck) {
  const curve = deck?.costCurve;
  if (!curve || typeof curve !== 'object') return null;
  let low = 0;
  let high = 0;
  let total = 0;
  for (const [cost, n] of Object.entries(curve)) {
    const c = Number(cost);
    const v = Number(n);
    if (!Number.isFinite(c) || !Number.isFinite(v)) continue;
    total += v;
    if (c <= 2) low += v;
    if (c >= 7) high += v;
  }
  if (!total) return null;
  return { low, high, total };
}

/**
 * 应对要点为空时的推导：只用卡组库里已有的结构化数据（原型标签 / 费用曲线 / 招牌卡），
 * 不引入任何手写或模型编造的结论。策略层补上 counterplay 后会自动接管。
 */
function deriveLines(deck, inference) {
  const lines = [];

  const arch =
    deck?.archetype && Object.hasOwn(ARCHETYPE_LINES, deck.archetype)
      ? ARCHETYPE_LINES[deck.archetype]
      : null;

  if (arch) {
    lines.push(arch);
  } else {
    const s = speedOf(deck);
    if (s) {
      if (s.high >= 8) lines.push('对手高费卡很多、明显偏后期：别拖，前中期抢节奏逼他提前交解牌');
      else if (s.low >= 20) lines.push('对手低费卡占了半套以上、偏快攻：优先解场，别把资源全压在打脸');
      else lines.push('对手曲线居中：按费用节奏交换，保持手牌不亏');
    } else if (typeof deck?.avgCost === 'number') {
      // 曲线缺失时的最后兜底。avgCost 区分度弱，阈值按实测区间（2.13~5.88）收窄。
      if (deck.avgCost <= 3.2) lines.push('对手曲线偏低、偏快攻：优先解场，别把资源全压在打脸');
      else if (deck.avgCost >= 5.0) lines.push('对手曲线偏高、偏后期：前中期抢节奏，逼他提前交解牌');
      else lines.push('对手曲线居中：按费用节奏交换，保持手牌不亏');
    }
  }

  const sig = deck?.signature ?? [];
  if (sig.length) lines.push(`重点盯防其招牌卡：${sig.slice(0, 3).join('、')}`);
  else lines.push('这套构筑没有区分度高的招牌卡，改按职业与费用节奏判断');

  const seen = inference?.evidence?.length ?? 0;
  if (seen) lines.push(`已观察到对手打出 ${seen} 张可识别卡，按实际节奏修正判断`);
  return lines;
}

/**
 * 决定要往 prompt 里注入哪些应对要点。对应 docs/deck-inference.md 第 7 节。
 *
 * 卡组库里的 counterplay 目前是空占位（留给策略层），此时退化为
 * 从 avgCost / signature 推导出的通用要点，保证 prompt 永远有可执行的建议。
 * @returns {{lines: string[], label: string}}
 */
export function selectCounterplay(inference, lib = loadDecks()) {
  const { top, candidates, unknown } = inference;

  // 注意用 length 判断：counterplay 是 [] 而不是 undefined，?? 兜不住
  const linesOf = (deck) =>
    deck?.counterplay?.length ? deck.counterplay : deriveLines(deck, inference);

  if (unknown || !top) {
    const fallback = linesOf(lib.generic);
    return {
      label: '卡组未识别',
      lines: fallback.length ? fallback : ['保留解牌，观察对手节奏', '不要过度投入资源'],
    };
  }

  if (top.confidence >= 0.6) {
    return { label: top.name, lines: linesOf(top.deck) };
  }

  // 中等置信度：给出两种可能的应对
  const second = candidates[1];
  const lines = [...linesOf(top.deck)];
  if (second) {
    const hint = (second.deck.counterplay ?? [])[0] ?? deriveLines(second.deck, inference)[0] ?? '';
    if (hint) lines.push(`（亦可能是 ${second.name}：${hint}）`);
  }
  return { label: `${top.name} 或 ${second?.name ?? '未知'}`, lines };
}
