// 规则集加载层。
//
// 方案 B 的落点：core 只认「具名资源池 + 数值属性 + 关键词标签」，
// 具体数值与关键词清单由 ruleset 数据文件声明，代码不得硬编码。
// 换一个游戏 = 换一份 data/rulesets/*.json + 换 adapter，core 不动。
//
// 关键词分两类，这个划分是本层最重要的契约：
//   legality      —— 影响「动作是否合法」（守护/疾驰/突进…），legality.js 要用
//   decisionOnly  —— 只影响「决策好不好」（入场曲/谢幕曲/爆能强化…），判断合法性时忽略，
//                    但必须作为自然语言喂给 LLM，它们是威胁评估与节奏判断的主要依据

import { readFile } from 'node:fs/promises';
import { config } from '../../config.js';

let cache = null;

/** @returns {Promise<Ruleset>} */
export async function loadRuleset(id = config.ruleset) {
  if (cache && cache.id === id) return cache;

  const file = new URL(`${id}.json`, config.paths.rulesets);
  const raw = JSON.parse(await readFile(file, 'utf8'));

  const legality = new Map();
  const decisionDesc = new Map();
  /** grant 标记 → 中文关键词名，供渲染层反查（rush 因有歧义另行处理）。 */
  const legalityLabels = new Map();
  for (const [name, spec] of Object.entries(raw.keywords?.legality ?? {})) {
    if (name.startsWith('_')) continue;
    legality.set(name, spec);
    if (spec.grants && !legalityLabels.has(spec.grants)) legalityLabels.set(spec.grants, name);
  }
  for (const [name, desc] of Object.entries(raw.keywords?.decisionOnly ?? {})) {
    if (name.startsWith('_')) continue;
    decisionDesc.set(name, desc);
  }

  const classById = new Map(Object.entries(raw.classes ?? {}).map(([k, v]) => [Number(k), v]));

  /** 把一组关键词分成两类。未收录的关键词单独返回，绝不静默丢弃。 */
  function partition(names = []) {
    const legalityHits = [];
    const decisionHits = [];
    const unknown = [];
    for (const n of names) {
      if (legality.has(n)) legalityHits.push(n);
      else if (decisionDesc.has(n)) decisionHits.push(n);
      else unknown.push(n);
    }
    return { legality: legalityHits, decision: decisionHits, unknown };
  }

  cache = {
    id: raw.id,
    raw,

    // ---- 资源池与数值属性 ----
    resource: raw.resource,
    leaderHealth: raw.leader?.health,
    deckSize: raw.deck?.size,
    copyLimit: raw.deck?.copyLimit,
    boardMax: raw.board?.max,
    /**
     * 纹章区上限。纹章是**玩家级持久区**，与场地的 boardMax 互不相干：
     * 既有 5 个随从/护符、又有 5 个纹章是合法状态。
     */
    emblemMax: raw.emblem?.max ?? 5,
    handMax: raw.hand?.max,
    evolution: raw.evolution,
    /** 后攻方补偿（额外 PP 透支）。core 尚未实现，先原样透出，供后续 legality/heuristic 接入。 */
    extraPp: raw.extraPp,

    /** 计数器表：core 按 inc/scope 累加与重置，卡牌效果通过名字引用。 */
    counters: raw.counters ?? {},

    // ---- 职业 / 类型 ----
    classById,
    classNames: [...classById.values()],
    typeById: new Map(Object.entries(raw.cardTypes ?? {}).map(([k, v]) => [Number(k), v])),

    // ---- 关键词 ----
    legalityKeywords: legality,
    decisionKeywords: decisionDesc,

    isLegality: (name) => legality.has(name),
    isDecision: (name) => decisionDesc.has(name),

    /** 该关键词授予的场面标记（adapter 用它填 Unit 上的字段），非合法性关键词返回空。 */
    grantsOf(name) {
      const spec = legality.get(name);
      if (!spec) return [];
      const g = [spec.grants];
      if (spec.canHitLeader) g.push('canHitLeader');
      return g;
    },

    /**
     * 场面标记 → 人话标签，供渲染层使用。
     * rush 按是否附带 canHitLeader 区分「疾驰 / 突进」，这是两道不同的规则。
     */
    grantLabels(grants = []) {
      const out = [];
      const set = new Set(grants);
      for (const g of set) {
        if (g === 'rush') {
          out.push(set.has('canHitLeader') ? '疾驰' : '突进');
          continue;
        }
        if (g === 'canHitLeader') continue; // 只修饰 rush，不单独显示
        const cn = legalityLabels.get(g);
        if (cn) out.push(cn);
      }
      return out;
    },

    /** 把一张卡的关键词分成两类，非法关键词会被记录而不是静默丢弃。 */
    partition,

    /** 给 LLM 看的自然语言说明。只输出该卡真正带的关键词，不整表灌进去。 */
    describe(names = []) {
      const { legality: l, decision: d, unknown } = partition(names);
      const lines = [];
      for (const n of l) lines.push(`${n}：${legality.get(n).desc ?? ''}`);
      for (const n of d) lines.push(`${n}：${decisionDesc.get(n)}`);
      for (const n of unknown) lines.push(`${n}：（ruleset 未收录的关键词，按卡面文本理解）`);
      return lines;
    },
  };
  return cache;
}

export function resetRulesetCache() {
  cache = null;
}
