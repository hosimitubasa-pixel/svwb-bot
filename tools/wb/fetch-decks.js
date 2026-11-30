#!/usr/bin/env node
/**
 * 抓取影之诗 WB（二代）卡组。
 *
 * 数据源：
 *   列表 POST /web/DeckSearch/index   （urlencoded；GET 会静默忽略全部参数）
 *        params: limit / offset / sort_order / battle_format / class_ids
 *        resp  : data.count（上限 1000）、data.deck_list[]
 *   详情 GET  /web/DeckBuilder/deckModal?deck_id=&user_id=&battle_format=
 *        resp  : data.deck_card_num（{card_id: 张数}）、data.hash（分享码）、
 *                data.mana_curve / num_follower / num_spell / num_amulet / key_card_id
 *
 * 用法：
 *   node tools/wb/fetch-decks.js --per-class 25
 *   node tools/wb/fetch-decks.js --per-class 5 --format 1 --sort 2
 *
 * 输出：data/decks/raw/sv-wb-decks-raw.json
 */

import fs from 'node:fs';
import { BASE, getJSON, postForm, saveRaw, sleep } from './lib.js';

// ---- 参数 ----
const argv = process.argv.slice(2);
function arg(name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}
const PER_CLASS = Number(arg('per-class', 25));
const FORMAT = Number(arg('format', 1)); // 1=rotation 2=unlimited 3=infinity 4=starter
const SORT = Number(arg('sort', 2)); // 2=viewCountDesc 4=updateDateDesc
const CLASSES = [1, 2, 3, 4, 5, 6, 7];

// ---- 1. 列表 ----
console.log(`抓取卡组列表（format=${FORMAT} sort=${SORT} 每职业 ${PER_CLASS} 套）...`);

const seen = new Map(); // deck_id -> meta
for (const cls of CLASSES) {
  const j = await postForm('/web/DeckSearch/index', {
    limit: String(PER_CLASS),
    offset: '0',
    sort_order: String(SORT),
    battle_format: String(FORMAT),
    class_ids: String(cls),
  });
  const total = j?.data?.count;
  const list = j?.data?.deck_list ?? [];
  for (const d of list) seen.set(d.deck_id, d);
  console.log(`  class_id=${cls}  该职业共 ${total} 套  取 ${list.length}  累计 ${seen.size}`);
  await sleep(320);
}

// ---- 2. 详情 ----
console.log(`\n抓取 ${seen.size} 套卡组详情（deckModal）...`);

const decks = [];
let failed = 0;
let i = 0;
for (const meta of seen.values()) {
  i++;
  try {
    const j = await getJSON(
      `${BASE}/web/DeckBuilder/deckModal?deck_id=${meta.deck_id}&user_id=${meta.user_id}&battle_format=${meta.battle_format}`,
      { referer: `${BASE}/chs/deck/detail/?deck_id=${meta.deck_id}` }
    );
    const d = j?.data;
    const num = d?.deck_card_num ?? {};
    const copies = Object.values(num).reduce((a, b) => a + Number(b), 0);
    if (!copies) {
      failed++;
      console.log(`  [${i}/${seen.size}] deck ${meta.deck_id} 空卡表，跳过`);
      continue;
    }
    decks.push({
      deckId: meta.deck_id,
      userId: meta.user_id,
      hash: d?.hash ?? null,
      name: d?.name ?? meta.name,
      classId: d?.class_id ?? meta.class_id,
      battleFormat: d?.battle_format ?? meta.battle_format,
      creatorName: d?.creator_name ?? meta.user_name,
      viewCount: meta.view_count,
      updateTime: meta.update_time,
      keyCardId: d?.key_card_id ? String(d.key_card_id) : null,
      deckCardNum: Object.fromEntries(Object.entries(num).map(([k, v]) => [String(k), Number(v)])),
      copies,
      distinct: Object.keys(num).length,
      costCurve: d?.mana_curve ?? null, // 官方字段名是 mana_curve，二代资源叫 PP，这里统一为费用曲线
      numFollower: d?.num_follower ?? null,
      numSpell: d?.num_spell ?? null,
      numAmulet: d?.num_amulet ?? null,
      totalRedEther: d?.total_red_ether ?? null,
    });
    if (i % 25 === 0) console.log(`  [${i}/${seen.size}] 已入库 ${decks.length}`);
  } catch (e) {
    failed++;
    console.log(`  [${i}/${seen.size}] deck ${meta.deck_id} 失败：${e.message}`);
  }
  await sleep(280);
}

if (decks.length < 8) throw new Error(`抓到的卡组过少（${decks.length}），拒绝写出`);

const out = { fetchedAt: new Date().toISOString(), format: FORMAT, sort: SORT, decks };
saveRaw('sv-wb-decks-raw.json', out);
// 同时写到 data/decks/raw/
const decksRawDir = new URL('../../data/decks/raw/', import.meta.url);
fs.mkdirSync(decksRawDir, { recursive: true });
fs.writeFileSync(new URL('sv-wb-decks-raw.json', decksRawDir), JSON.stringify(out), 'utf8');

console.log(`\n完成：${decks.length} 套（失败 ${failed}）`);
const byCls = new Map();
for (const d of decks) byCls.set(d.classId, (byCls.get(d.classId) ?? 0) + 1);
console.log('按职业：' + [...byCls].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join('  '));
const bad = decks.filter((d) => d.copies !== 40);
console.log(`张数不等于 40 的：${bad.length} 套` + (bad.length ? ` 例:${bad.slice(0, 3).map((d) => d.copies).join(',')}` : ''));
console.log(`文件：data/decks/raw/sv-wb-decks-raw.json (${(fs.statSync(new URL('sv-wb-decks-raw.json', decksRawDir)).size / 1024).toFixed(0)} KB)`);
