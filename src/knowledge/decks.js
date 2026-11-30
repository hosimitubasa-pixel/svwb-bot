// 卡组先验库：加载 data/decks/*.json，建立索引与 IDF 权重。
// 算法细节见 docs/deck-inference.md。

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { config } from '../../config.js';

/**
 * @typedef {Object} DeckLib
 * @property {Object[]} decks
 * @property {Map<string, number>} idfByCard  卡的区分度权重
 * @property {(name: string) => number} idf
 * @property {Object|null} generic            未识别卡组时的通用策略
 */

let cached = null;

/** 加载卡组库（带缓存）。下划线开头的文件视为非卡组，跳过。 */
export function loadDecks(dirUrl = config.paths.decks) {
  if (cached) return cached;

  const dir = fileURLToPath(dirUrl);
  const decks = [];
  let generic = null;

  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const raw = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (f === '_generic.json') {
      generic = raw;
      continue;
    }
    if (f.startsWith('_')) continue;
    decks.push(raw);
  }

  // IDF: 一张卡出现在越少卡组里，区分度越高。
  // w(c) = log(卡组总数 / 含 c 的卡组数)
  const total = decks.length;
  const containCount = new Map();
  for (const d of decks) {
    for (const c of d.cards ?? []) {
      containCount.set(c.name, (containCount.get(c.name) ?? 0) + 1);
    }
    for (const s of d.signature ?? []) {
      if (!containCount.has(s)) containCount.set(s, 1);
    }
  }

  const idfByCard = new Map();
  for (const [name, n] of containCount) {
    idfByCard.set(name, Math.log(total / n));
  }

  // 按职业的 IDF：推断时已按职业过滤，职业内权重才分辨得出同职业的不同原型。
  const classTotal = new Map();
  const classCount = new Map(); // cls -> Map<cardName, 出现该卡的卡组数>
  for (const d of decks) {
    const cls = d.class ?? '_';
    classTotal.set(cls, (classTotal.get(cls) ?? 0) + 1);
    if (!classCount.has(cls)) classCount.set(cls, new Map());
    const m = classCount.get(cls);
    for (const c of d.cards ?? []) m.set(c.name, (m.get(c.name) ?? 0) + 1);
    for (const s of d.signature ?? []) if (!m.has(s)) m.set(s, 1);
  }
  const idfByClass = new Map();
  for (const [cls, m] of classCount) {
    const t = classTotal.get(cls);
    idfByClass.set(cls, new Map([...m].map(([name, n]) => [name, Math.log(t / n)])));
  }

  cached = {
    decks,
    generic,
    idfByCard,
    idfByClass,
    idf: (name) => idfByCard.get(name) ?? Math.log(total), // 库外未知卡：按最高区分度处理
    /** 职业内的区分度权重；职业未知时退回全局。 */
    idfForClass: (cls, name) => {
      const m = idfByClass.get(cls);
      if (!m) return idfByCard.get(name) ?? Math.log(total);
      return m.get(name) ?? Math.log(classTotal.get(cls) ?? total);
    },
    classes: [...new Set(decks.map((d) => d.class))],
  };
  return cached;
}

/** 按职业过滤候选。若职业名对不上（私服命名差异），回退到全部卡组。 */
export function candidatesForClass(lib, heroClass) {
  const hit = lib.decks.filter((d) => d.class === heroClass);
  return hit.length > 0 ? hit : lib.decks;
}

/** 清空缓存（测试用）。 */
export function resetDeckCache() {
  cached = null;
}
