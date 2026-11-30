#!/usr/bin/env node
/**
 * 增量合并：把官方 raw 里的「新卡」（sv-cards.json 尚不存在的 id）追加进卡库。
 *
 * 背景：tools/wb/build-cards.js 是全量重写，会吞掉手工补的 effects/attackTimes/keywords。
 * 所以新卡包上线时不能直接重跑 build，只能：
 *   1) node tools/wb/fetch-cards.js        —— 重抓官方 raw（含新卡）
 *   2) node tools/wb/merge-new-cards.mjs   —— 只追加缺失卡，旧卡原样保留
 * 卡片转换逻辑逐字复刻自 build-cards.js（字段口径必须与全量构建一致）。
 *
 * 用法：
 *   node tools/wb/merge-new-cards.mjs            # dry-run：只统计，不写
 *   node tools/wb/merge-new-cards.mjs --write    # 实际写回 data/cards/sv-cards.json
 */

import fs from 'node:fs';

import { extractAll } from './extract-effects.js';

const rawUrl = new URL('../../data/cards/raw/sv-wb-cards-raw.json', import.meta.url);
const metaUrl = new URL('../../data/cards/raw/sv-wb-card-meta.json', import.meta.url);
const dbUrl = new URL('../../data/cards/sv-cards.json', import.meta.url);
const jaUrl = new URL('../../data/cards/raw/sv-wb-cards-ja-raw.json', import.meta.url);
const wbartsUrl = new URL('../../data/wbarts_cards.json', import.meta.url);

const WRITE = process.argv.includes('--write');

/** 二代职业（8 类）。 */
const CLASS_BY_ID = { 0: '中立', 1: '精灵', 2: '皇家', 3: '巫师', 4: '龙', 5: '梦魇', 6: '主教', 7: '复仇者' };
/** type: 1 随从 / 2,3 护符 / 4 法术 */
const TYPE_BY_ID = { 1: 'minion', 2: 'amulet', 3: 'amulet', 4: 'spell' };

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

function extractKeywords(s) {
  const out = [];
  if (!s) return out;
  const re = /【<color=Keyword>([^<]+)<\/color>(?:_(\d+))?】/g;
  for (const m of s.matchAll(re)) out.push({ name: m[1], value: m[2] ? Number(m[2]) : null });
  return out;
}

function splitEvo(skillText) {
  const s = skillText ?? '';
  const m = s.match(/<ev>([\s\S]*?)<\/ev>/);
  const evoRaw = m ? m[1] : '';
  const baseRaw = m ? s.replace(m[0], '') : s;
  return { baseRaw, evoRaw };
}

const raw = JSON.parse(fs.readFileSync(rawUrl, 'utf8'));
const meta = JSON.parse(fs.readFileSync(metaUrl, 'utf8'));
const db = JSON.parse(fs.readFileSync(dbUrl, 'utf8'));

const setNames = meta.card_set_names ?? {};
const tribeNames = meta.tribe_names ?? {};

const jaById = new Map();
if (fs.existsSync(jaUrl)) {
  const ja = JSON.parse(fs.readFileSync(jaUrl, 'utf8'));
  for (const c of ja.cards ?? []) jaById.set(String(c.id), (c.name ?? '').trim());
}
// 日文名兜底：ja-raw 里没有的新卡，用 WBArts 的 name_jpn（去 ruby 标记）。
const wbartsById = new Map();
if (fs.existsSync(wbartsUrl)) {
  const wb = JSON.parse(fs.readFileSync(wbartsUrl, 'utf8'));
  for (const c of wb) {
    const n = String(c.name_jpn ?? '').replace(/<rub=[^>]*>/g, '').replace(/<\/rub>/g, '').trim();
    if (n) wbartsById.set(String(c.card_id), n);
  }
}

const byId = new Map(db.map((c) => [c.id, c]));

function convert(c) {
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
    name: (cm.name ?? '').trim(),
    nameJa: jaById.get(String(cm.card_id)) ?? wbartsById.get(String(cm.card_id)) ?? null,
    nameRuby: (cm.name_ruby ?? '').trim(),
    clsId: cm.class,
    cls: CLASS_BY_ID[cm.class] ?? `未知(${cm.class})`,
    typeId: cm.type,
    type: TYPE_BY_ID[cm.type] ?? `unknown(${cm.type})`,
    cost: cm.cost,
    atk: cm.atk,
    life: cm.life,
    deckLimit: cm.deck_enabled_num,
    rarity: cm.rarity,
    setId: cm.card_set_id,
    set: setNames[String(cm.card_set_id)] ?? null,
    rotation: !!cm.is_include_rotation,
    isToken: !!cm.is_token,
    starterCard: cm.starter_card ? String(cm.starter_card.card_id) : null,
    starterAbilityChanged: !!cm.is_starter_ability_changed,
    tribeIds: tribes,
    tribe: tribes.map((t) => tribeNames[String(t)] ?? String(t)),
    hasTribe: tribes.length > 0,
    text: cleanText(baseRaw),
    evoText: cleanText(evoRaw),
    flavour: (cm.flavour_text ?? '').replace(/\n/g, ' ').trim(),
    keywords: baseKw.map((k) => k.name),
    keywordValues: baseKw.filter((k) => k.value !== null).map((k) => `${k.name}_${k.value}`),
    evoKeywords: [...new Set(evoKw.map((k) => k.name))],
    evoKeywordValues: evoKw.filter((k) => k.value !== null).map((k) => `${k.name}_${k.value}`),
    questions: (cm.questions ?? []).map((q) => ({
      q: cleanText(q.question ?? q.title ?? ''),
      a: cleanText(q.answer ?? q.text ?? ''),
    })),
    rawSkillText: cm.skill_text ?? '',
    evoResourceId: c.evo?.card_resource_id ? String(c.evo.card_resource_id) : null,
  };
}

// ---- 差异分析 ----
const fresh = [];
const changed = [];
const removedInRaw = [];
const rawIds = new Set();

for (const c of raw) {
  const id = String(c.common?.card_id ?? '');
  rawIds.add(id);
  if (!byId.has(id)) fresh.push(convert(c));
  else {
    const oldRaw = byId.get(id).rawSkillText ?? '';
    const newRaw = c.common?.skill_text ?? '';
    if (oldRaw !== newRaw) changed.push({ id, oldLen: oldRaw.length, newLen: newRaw.length });
  }
}
for (const old of db) if (!rawIds.has(String(old.id))) removedInRaw.push(old.id);

// ---- 新卡 effects 自动提取（口径与 build-cards.js 一致）----
const { annotated } = extractAll(fresh);
for (const a of annotated) a.card.effects = a.effects;
const withEffects = fresh.filter((c) => c.effects && Object.keys(c.effects).length > 0);

// 按 setId 分组统计
const bySet = new Map();
for (const c of fresh) bySet.set(c.setId, (bySet.get(c.setId) ?? 0) + 1);

console.log('==== 合并分析 ====');
console.log(`官方 raw 卡数：${raw.length}   卡库现有：${db.length}`);
console.log(`新增卡：${fresh.length} 张  (${[...bySet].map(([s, n]) => `set ${s}: ${n}`).join(', ')})`);
console.log(`新卡自动提取到 effects：${withEffects.length}/${fresh.length}`);
for (const c of fresh) {
  const e = c.effects && Object.keys(c.effects).length ? JSON.stringify(c.effects) : '—';
  console.log(`  + ${c.id} ${c.set} / ${c.name}  [${c.type} cost=${c.cost}] effects=${e.length > 90 ? e.slice(0, 90) + '…' : e}`);
}
if (changed.length) {
  console.log(`\n旧卡文本有变化：${changed.length} 张（本次不自动覆盖，手工 effects 需人工复核）`);
  for (const c of changed.slice(0, 20)) console.log(`  ~ ${c.id}  len ${c.oldLen} -> ${c.newLen}`);
}
if (removedInRaw.length) {
  console.log(`\n⚠ 卡库里有、官方 raw 里没有：${removedInRaw.length} 张（不删除，仅提示）: ${removedInRaw.slice(0, 10).join(', ')}`);
}

if (!WRITE) {
  console.log('\n(dry-run) 未写入。加 --write 实际写回 sv-cards.json。');
  process.exit(0);
}

// ---- 写回：旧卡原样 + 新卡追加，统一按 id 排序 ----
const merged = [...db, ...fresh].sort((a, b) => Number(a.id) - Number(b.id));
fs.writeFileSync(dbUrl, JSON.stringify(merged, null, 2) + '\n', 'utf8');
console.log(`\n已写入：${merged.length} 张 → data/cards/sv-cards.json`);
