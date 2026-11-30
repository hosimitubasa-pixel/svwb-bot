#!/usr/bin/env node
/**
 * 抓取影之诗 Worlds Beyond（二代）全卡库原始数据。
 *
 * 数据源：GET /web/CardList/cardList?offset=N
 *   - 返回 data.card_details：以 card_id 为键的完整卡牌正文（含技能文本、进化后数据）。
 *   - offset 是唯一生效的分页参数，前端每页 displayCount=30。page/limit 等一律无效。
 *   - 实测 offset 从 0 步进 30 可遍历到全部卡牌（约 904 张，含 93 张 token 卡）。
 *
 * 用法：node tools/wb/fetch-cards.js
 * 输出：data/cards/raw/sv-wb-cards-raw.json（原样归档，不做任何解析）
 */

import { BASE, getJSON, rawDir, saveRaw, sleep } from './lib.js';
import fs from 'node:fs';

const STEP = 30;
const MAX_OFFSET = 1500;
const MIN_CARDS = 500;

const cards = new Map();
let emptyStreak = 0;

console.log('抓取二代全卡库（/web/CardList/cardList）...');

for (let off = 0; off < MAX_OFFSET; off += STEP) {
  const j = await getJSON(`${BASE}/web/CardList/cardList?offset=${off}`);
  const details = j?.data?.card_details ?? {};
  const keys = Object.keys(details);
  const before = cards.size;
  for (const k of keys) cards.set(k, details[k]);
  const added = cards.size - before;

  console.log(
    `  offset=${String(off).padStart(4)}  返回 ${String(keys.length).padStart(3)}  新增 ${String(added).padStart(3)}  累计 ${cards.size}`
  );

  if (keys.length === 0 || added === 0) {
    if (++emptyStreak >= 2) break;
  } else emptyStreak = 0;

  await sleep(220);
}

if (cards.size < MIN_CARDS) {
  throw new Error(`抓到的卡牌过少（${cards.size} < ${MIN_CARDS}），拒绝覆盖原始归档`);
}

const list = [...cards.values()].sort((a, b) => Number(a.common.card_id) - Number(b.common.card_id));
saveRaw('sv-wb-cards-raw.json', list);

console.log(`\n完成：${list.length} 张卡`);
console.log(`归档：${new URL('sv-wb-cards-raw.json', rawDir).pathname}`);

// 顺带落盘几个映射表，供 build 阶段使用
const meta = {};
for (const off of [0]) {
  const j = await getJSON(`${BASE}/web/CardList/cardList?offset=${off}`);
  for (const k of ['tribe_names', 'card_set_names', 'skill_names', 'skill_replace_text_names']) {
    meta[k] = j?.data?.[k] ?? {};
  }
}
saveRaw('sv-wb-card-meta.json', meta);
console.log('映射表：tribe_names / card_set_names / skill_names');
console.log(`文件大小：${(fs.statSync(new URL('sv-wb-cards-raw.json', rawDir)).size / 1024).toFixed(0)} KB`);
