#!/usr/bin/env node
/**
 * 把 data/cards/raw/sv-wb-cards-raw.json 解析成项目卡库 data/cards/sv-cards.json。
 *
 * 离线脚本：不联网。
 * 用法：node tools/wb/build-cards.js
 *
 * 输出的 schema 与一代 build 保持一致，src/knowledge/cards.js 可直接复用。
 *
 * ⚠️ 这是**全量重写**：它会用「当前管线的能力」覆盖整份 sv-cards.json。
 *    而卡库里有相当一部分字段是管线抽不出来、后来手工补的。实测（2026-10-25）
 *    一次重跑吞掉了 55 项：effects 46 / attackTimes 6 / keywords 3，
 *    完整清单在 logs/_build-drift.txt。重跑前先备份，跑完必须做结构化 diff：
 *        Copy-Item data\cards\sv-cards.json data\cards\sv-cards.json.bak-<原因>
 *        node tools\wb\build-cards.js
 *        node logs\_diff_lib.mjs data\cards\sv-cards.json.bak-<原因>
 *    真正的解法是「字段级 merge 回写」而不是整份覆盖，见 docs/ 里的 S3-1。
 *    唯一已经安全的部分是激奏/结晶：它们来自 data/cards/alt-modes.json，
 *    构建期合并，重跑不会丢。
 */

import fs from 'node:fs';

import { extractAll } from './extract-effects.js';

const rawUrl = new URL('../../data/cards/raw/sv-wb-cards-raw.json', import.meta.url);
const metaUrl = new URL('../../data/cards/raw/sv-wb-card-meta.json', import.meta.url);
const outUrl = new URL('../../data/cards/sv-cards.json', import.meta.url);

/** 二代职业（8 类）。注意与一代 clan 0-8 完全不同，不可混用。 */
export const CLASS_BY_ID = {
  0: '中立',
  1: '精灵',
  2: '皇家',
  3: '巫师',
  4: '龙',
  5: '梦魇',
  6: '主教',
  7: '复仇者',
};

/** type: 1 随从 / 2,3 护符 / 4 法术 */
const TYPE_BY_ID = { 1: 'minion', 2: 'amulet', 3: 'amulet', 4: 'spell' };

const raw = JSON.parse(fs.readFileSync(rawUrl, 'utf8'));
const meta = JSON.parse(fs.readFileSync(metaUrl, 'utf8'));

// 日文卡名（可选产物，由 tools/wb/fetch-cards-lang.js ja 生成）。
// 官方中/日卡表共用同一套 card_id，所以按 id 对齐即可，不存在任何名称推断。
const jaUrl = new URL('../../data/cards/raw/sv-wb-cards-ja-raw.json', import.meta.url);
const jaById = new Map();
if (fs.existsSync(jaUrl)) {
  for (const c of JSON.parse(fs.readFileSync(jaUrl, 'utf8')).cards ?? []) {
    jaById.set(String(c.id), (c.name ?? '').trim());
  }
}

const tribeNames = meta.tribe_names ?? {};
const setNames = meta.card_set_names ?? {};

/** 去掉站点的富文本标记，保留可读中文。 */
function cleanText(s) {
  if (!s) return '';
  return s
    .replace(/<color=[^>]*>/g, '')
    .replace(/<\/color>/g, '')
    .replace(/<hr>/g, '\n')
    .replace(/<\/?ev>/g, '')
    .replace(/<br\s*\/?>/g, '\n')
    .trim();
}

/**
 * 抽取 skill_text 中的关键词。
 * 站点格式：【<color=Keyword>爆能强化</color>_4】→ { name:'爆能强化', value:4 }
 */
export function extractKeywords(s) {
  const out = [];
  if (!s) return out;
  const re = /【<color=Keyword>([^<]+)<\/color>(?:_(\d+))?】/g;
  for (const m of s.matchAll(re)) {
    out.push({ name: m[1], value: m[2] ? Number(m[2]) : null });
  }
  return out;
}

// 自检：格式一旦变化必须炸出来，而不是静默产出空关键词
{
  const t = extractKeywords('【<color=Keyword>爆能强化</color>_4】本随从+3/+3。');
  if (t.length !== 1 || t[0].name !== '爆能强化' || t[0].value !== 4) {
    throw new Error(`extractKeywords 自检失败: ${JSON.stringify(t)}`);
  }
}

/** 拆分「进化前 / 进化后」文本。 */
function splitEvo(skillText) {
  const s = skillText ?? '';
  const m = s.match(/<ev>([\s\S]*?)<\/ev>/);
  const evoRaw = m ? m[1] : '';
  const baseRaw = m ? s.replace(m[0], '') : s;
  return { baseRaw, evoRaw };
}

const cards = raw.map((c) => {
  const cm = c.common ?? {};
  const { baseRaw, evoRaw } = splitEvo(cm.skill_text);

  const tribes = (cm.tribes ?? []).filter((t) => t !== 0);
  const allKw = extractKeywords(cm.skill_text);
  const evoKw = extractKeywords(evoRaw);
  const baseKw = allKw.filter((k) => !evoKw.some((e) => e.name === k.name && e.value === k.value));

  return {
    id: String(cm.card_id),
    baseId: String(cm.base_card_id),
    resourceId: String(cm.card_resource_id),
    // 官方数据里偶有卡名带首尾空白（如 10973310「白牙燐敛 」）。
    // 不 trim 会让 byName() 这类按名查询永远失败——卡名是本库的对外主键之一。
    name: (cm.name ?? '').trim(),
    // 日文名是「抄卡组」的钥匙：官方大赛 / gamewith 的卡表都用日文名，
    // 有了它才能把外部卡表精确对齐回本库的 card_id。
    nameJa: jaById.get(String(cm.card_id)) ?? null,
    nameRuby: (cm.name_ruby ?? '').trim(),

    // 分类
    clsId: cm.class,
    cls: CLASS_BY_ID[cm.class] ?? `未知(${cm.class})`,
    typeId: cm.type,
    type: TYPE_BY_ID[cm.type] ?? `unknown(${cm.type})`,

    // 数值
    cost: cm.cost,
    atk: cm.atk,
    life: cm.life,

    // 组卡限制：卡组中最多可放几张
    deckLimit: cm.deck_enabled_num,
    rarity: cm.rarity,
    setId: cm.card_set_id,
    set: setNames[String(cm.card_set_id)] ?? null,
    rotation: !!cm.is_include_rotation,
    isToken: !!cm.is_token,
    starterCard: cm.starter_card ? String(cm.starter_card.card_id) : null,
    starterAbilityChanged: !!cm.is_starter_ability_changed,

    // 部族
    tribeIds: tribes,
    tribe: tribes.map((t) => tribeNames[String(t)] ?? String(t)),
    // tribes 为 [0] 表示「无部族」
    hasTribe: tribes.length > 0,

    // 文本
    text: cleanText(baseRaw),
    evoText: cleanText(evoRaw),
    flavour: (cm.flavour_text ?? '').replace(/\n/g, ' ').trim(),

    // 关键词
    keywords: baseKw.map((k) => k.name),
    keywordValues: baseKw.filter((k) => k.value !== null).map((k) => `${k.name}_${k.value}`),
    evoKeywords: [...new Set(evoKw.map((k) => k.name))],
    evoKeywordValues: evoKw.filter((k) => k.value !== null).map((k) => `${k.name}_${k.value}`),

    // 规则问答（仅约 1/4 的卡有）
    questions: (cm.questions ?? []).map((q) => ({
      q: cleanText(q.question ?? q.title ?? ''),
      a: cleanText(q.answer ?? q.text ?? ''),
    })),

    // 原始（供排查）
    rawSkillText: cm.skill_text ?? '',
    evoResourceId: c.evo?.card_resource_id ? String(c.evo.card_resource_id) : null,
  };
});

if (cards.length < 500) throw new Error(`卡库过小（${cards.length}），拒绝写出`);

cards.sort((a, b) => Number(a.id) - Number(b.id));

// 效果提取：把卡面自然语言里**确定可识别**的那部分转成结构化声明（见 extract-effects.js）。
// 放在构建里而不是只靠单独跑脚本，是为了让「重跑构建」不会丢掉 effects——
// 否则卡库一重建，动态数值就静默失效，斩杀计算悄悄退回静态版本。
const { annotated } = extractAll(cards);
for (const a of annotated) a.card.effects = a.effects;

// ---- 激奏 / 结晶（替代用法）----
// 官方 CardList 接口**从来不下发**这两个字段：每张卡只有一个拼在一起的 skill_text，
// 而激奏/结晶是「同一张卡的另一种打法」（换费用 + 换掉整张卡的行为），不是正文里的
// 某一句，靠句式抽取永远抽不出来。所以这部分是照卡面手写的，存在
// data/cards/alt-modes.json，构建期合并进来。
//
// 放在这里而不是只写进产物，是因为 sv-cards.json 是**产物**：构建一重跑，
// 手写值就静默消失，激奏卡只是「不能激奏了」——和「本来就没有激奏」长得完全一样。
const altUrl = new URL('../../data/cards/alt-modes.json', import.meta.url);
const altModes = fs.existsSync(altUrl)
  ? (JSON.parse(fs.readFileSync(altUrl, 'utf8')).cards ?? {})
  : {};
const altApplied = [];
for (const c of cards) {
  const m = altModes[c.id];
  if (!m) continue;
  c.effects = { ...(c.effects ?? {}), ...m };
  altApplied.push(c.id);
}
if (altApplied.length !== Object.keys(altModes).length) {
  const missing = Object.keys(altModes).filter((id) => !altApplied.includes(id));
  throw new Error(`alt-modes.json 里 ${missing.length} 张卡不在本次卡库里：${missing.join(', ')}`);
}

// 手写 effects 覆盖（data/cards/fx-overrides.json）：与 alt-modes 同一套理由——
// sv-cards.json 是产物，extractAll 抽不出自由文本卡的效果，手写补齐的值必须
// 在构建期合并，否则一重跑就静默消失，卡从「有结算」退回「打出来什么都不发生」。
// 结构与 alt-modes 一致：cards[id] 是顶层 phase 片段，浅合并进 c.effects；
// __keywords 把关键词追加进卡库顶层 keywords（用来补提取器漏掉的静态关键词）。
const fxUrl = new URL('../../data/cards/fx-overrides.json', import.meta.url);
const fxOv = fs.existsSync(fxUrl) ? (JSON.parse(fs.readFileSync(fxUrl, 'utf8')).cards ?? {}) : {};
const fxApplied = [];
for (const c of cards) {
  const patch = fxOv[c.id];
  if (!patch) continue;
  const { __keywords, ...fx } = patch;
  if (Object.keys(fx).length) c.effects = { ...(c.effects ?? {}), ...fx };
  if (Array.isArray(__keywords)) {
    const kw = Array.isArray(c.keywords) ? c.keywords.slice() : [];
    for (const k of __keywords) if (!kw.includes(k)) kw.push(k);
    c.keywords = kw;
  }
  fxApplied.push(c.id);
}
if (fxApplied.length !== Object.keys(fxOv).length) {
  const missing = Object.keys(fxOv).filter((id) => !fxApplied.includes(id));
  throw new Error(`fx-overrides.json 里 ${missing.length} 张卡不在本次卡库里：${missing.join(', ')}`);
}

// 交叉校验：上游 swb-rl 的 alt_modes 是另一条独立数据源。它列出的激奏/结晶卡，
// 本地必须有对应条目——否则说明新卡上线而我们没补。宁可构建失败，也不静默少算。
{
  const upUrl = new URL('../../data/cards/raw/swb-rl/src/shadowverse_cards.json', import.meta.url);
  if (fs.existsSync(upUrl)) {
    const up = JSON.parse(fs.readFileSync(upUrl, 'utf8'));
    const KEY = { 激奏: 'accelerate', 结晶: 'crystallize' };
    const gaps = [];
    for (const c of Array.isArray(up) ? up : (up.cards ?? [])) {
      for (const m of c.alt_modes ?? []) {
        const key = KEY[m.type];
        if (!key) continue;
        const id = String(c.card_id ?? c.id ?? '');
        if (!altModes[id]?.[key]) gaps.push(`${id}(${m.type})`);
      }
    }
    if (gaps.length) {
      throw new Error(
        `上游 alt_modes 里有 ${gaps.length} 条激奏/结晶没进 data/cards/alt-modes.json：${gaps.join(', ')}`,
      );
    }
  }
}

// 美化输出：这份文件是需要人工核对的数据产物（卡名/费用/攻防/技能文本），
// 单行 1 MB 无法打开验证、也无法看 diff。体积换可读性，值得。
fs.writeFileSync(outUrl, JSON.stringify(cards, null, 2) + '\n', 'utf8');

// ---- 报告 ----
const byClass = new Map();
const byType = new Map();
for (const c of cards) {
  byClass.set(c.cls, (byClass.get(c.cls) ?? 0) + 1);
  byType.set(c.type, (byType.get(c.type) ?? 0) + 1);
}
console.log(`卡库：${cards.length} 张  →  data/cards/sv-cards.json (${(JSON.stringify(cards).length / 1024).toFixed(0)} KB)`);
console.log('职业：' + [...byClass].map(([k, v]) => `${k} ${v}`).join('  '));
console.log('类型：' + [...byType].map(([k, v]) => `${k} ${v}`).join('  '));
console.log(`token 卡：${cards.filter((c) => c.isToken).length}  带规则问答：${cards.filter((c) => c.questions.length).length}`);
console.log(`带动态数值效果：${annotated.length} 张（${((annotated.length / cards.length) * 100).toFixed(2)}%）`);
console.log(`激奏/结晶：${altApplied.length} 张（来自 data/cards/alt-modes.json，手写数据）`);

const kw = new Map();
for (const c of cards) for (const k of c.keywords) kw.set(k, (kw.get(k) ?? 0) + 1);
console.log('关键词 top15：' + [...kw].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, v]) => `${k}:${v}`).join('  '));

const noType = cards.filter((c) => c.type.startsWith('unknown'));
if (noType.length) console.log(`警告：${noType.length} 张卡的类型未识别`);
const noCls = cards.filter((c) => c.cls.startsWith('未知'));
if (noCls.length) console.log(`警告：${noCls.length} 张卡的职业未识别`);

const noJa = cards.filter((c) => !c.nameJa);
console.log(
  `日文名覆盖：${cards.length - noJa.length}/${cards.length}` +
    (noJa.length ? `  缺失样例：${noJa.slice(0, 5).map((c) => c.id).join(', ')}` : ''),
);
