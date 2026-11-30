// 纹章定义的知识层：把 data/emblems.json 读进来，提供「按名字查」「按授予卡查」两个入口。
//
// 为什么按授予卡查是主入口：纹章的来源永远是某张卡的一次性/触发式授予
// （「获得本纹章」「获得『XX』纹章」）。提取器在卡上看到的只有自己的 cardId，
// 拿它反查纹章定义最稳——比在 op 里内联一整个纹章对象更不容易和卡库失同步。
//
// 数据文件里的 emblems 是**以数字为 key 的对象/数组**（历史遗留），
// 不是 name-keyed，所以查表一律先规约成数组再建索引。
import { readFileSync } from 'node:fs';
import { config } from '../../config.js';
import { setEmblemResolver } from '../core/effects.js';

let cached = null;

function normalize(raw) {
  const list = Array.isArray(raw?.emblems) ? raw.emblems : Object.values(raw?.emblems ?? {});
  return list.filter((e) => e && (e.name || (e.grants ?? []).length));
}

/**
 * 载入纹章库（带缓存）。
 *
 * 返回 { list, byName, byGrantCardId }：
 *   - byName         纹章名 → 定义
 *   - byGrantCardId  授予卡 cardId → 定义（同一张卡授多个纹章时取第一个）
 */
export function loadEmblems(fileUrl = config.paths.emblems) {
  if (cached) return cached;

  let raw;
  try {
    raw = JSON.parse(readFileSync(fileUrl, 'utf8'));
  } catch (err) {
    // 纹章是外挂数据：缺失时引擎必须能继续跑，否则整个对局会因为一个可选数据文件挂掉。
    // 退化成空库，emblemGain 静默无效——漏算优于崩溃。
    // 同时注册一个恒空查表：行为照样确定，而不是「能不能结算取决于谁先加载了纹章库」。
    setEmblemResolver(() => undefined);
    cached = { list: [], byName: new Map(), byGrantCardId: new Map(), missing: true };
    return cached;
  }

  const list = normalize(raw);
  const byName = new Map();
  const byGrantCardId = new Map();

  for (const e of list) {
    if (e.name && !byName.has(e.name)) byName.set(e.name, e);
    for (const g of e.grants ?? []) {
      const id = g?.cardId;
      if (id != null && !byGrantCardId.has(String(id))) byGrantCardId.set(String(id), e);
    }
  }

  cached = { list, byName, byGrantCardId, missing: false };
  // 自注册给 core：expandEffects 拿它把 extractor 写的 emblemName 补成完整定义。
  // 卡面写法是『纹章：XX』，而本文件的 name 不含前缀，所以这里再兜一层剥前缀——
  // 提取器已经规范化过，这层是防御：老卡库、手写数据、别的调用方都可能带前缀。
  setEmblemResolver((name) => {
    if (!name) return undefined;
    const raw = String(name).trim();
    return byName.get(raw) ?? byName.get(raw.replace(/^纹章\s*[：:]\s*/, ''));
  });
  return cached;
}

/** 按纹章名查定义。 */
export function emblemDef(name) {
  if (!name) return undefined;
  return loadEmblems().byName.get(name);
}

/** 按授予卡的 cardId 查纹章定义。 */
export function emblemForCard(cardId) {
  if (cardId == null) return undefined;
  return loadEmblems().byGrantCardId.get(String(cardId));
}

/** 规则表（叠加策略、上限等）直通，便于结算期不重复读文件。 */
export function emblemRules() {
  try {
    const raw = JSON.parse(readFileSync(config.paths.emblems, 'utf8'));
    return raw?.rules ?? {};
  } catch {
    return {};
  }
}

export function resetEmblemCache() {
  cached = null;
}
