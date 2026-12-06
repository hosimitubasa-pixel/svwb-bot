// 影之诗全卡库：本地查询表。
//
// 定位：这是**查表用的数据**，不是喂给 LLM 的语料。
// 任何时刻只把与当前盘面/手牌相关的少数几张卡的效果注入 prompt，
// 绝不把整库塞进上下文（见 docs/architecture.md 的数据分层原则）。
//
// 数据由 tools/build-cards.js 从官方 API 产物清洗而来。
// 本模块只负责「取用」，不负责「解释规则」：哪些关键词影响合法性由
// ruleset 声明，卡库这边一律照原样保留官方文本。

import { readFileSync } from 'node:fs';
import { rememberEffects } from '../core/effects.js';
import { config } from '../../config.js';

let cached = null;

/**
 * @typedef {Object} CardLib
 * @property {Object[]} cards
 * @property {(id: number) => Object|null} byId
 * @property {(name: string) => Object[]} byName
 * @property {(cls: string) => Object[]} byClass
 * @property {() => string[]} classes
 */

/** 加载全卡库（带缓存）。 */
export function loadCards(fileUrl = config.paths.cards) {
  if (cached) return cached;

  const cards = JSON.parse(readFileSync(fileUrl, 'utf8'));
  const byIdMap = new Map();
  const byNameMap = new Map();
  const byClassMap = new Map();

  for (const c of cards) {
    byIdMap.set(c.id, c);
    // 同一中文名可能对应多个印次（原始档里 5933 条只归并出 5015 个 baseId），
    // 所以 byName 返回数组，调用方自己决定取哪一版。
    if (c.name) {
      if (!byNameMap.has(c.name)) byNameMap.set(c.name, []);
      byNameMap.get(c.name).push(c);
    }
    if (!byClassMap.has(c.cls)) byClassMap.set(c.cls, []);
    byClassMap.get(c.cls).push(c);
  }

  cached = {
    cards,
    byId: (id) => (id == null ? null : byIdMap.get(String(id)) ?? byIdMap.get(id) ?? null),
    byName: (name) => byNameMap.get(name) ?? [],
    byClass: (cls) => byClassMap.get(cls) ?? [],
    classes: () => [...byClassMap.keys()],
  };
  // 卡库一加载就把 effects 登记进 cardId 表：场面单位不挂 effects（克隆成本），
  // 【进化时】等效果只能靠这张表取。放在这里而不是各调用方，是为了让任何
  // 用到卡库的进程都自动具备这个能力，不需要谁记得手动登记。
  rememberEffects(cards);
  return cached;
}

/** 清空缓存（测试用）。 */
export function resetCardCache() {
  cached = null;
}
