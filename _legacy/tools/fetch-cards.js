// 从官方公开 API 抓一次全卡数据，落到 data/cards/raw/。
//
// 只跑一次。抓完之后所有构建脚本都读本地档，不再联网——
// 这是对「低频访问、不对人家服务器施压」的兑现，不是可选的优化。
//
// 用法: node tools/fetch-cards.js

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const API = 'https://shadowverse-portal.com/api/v1/cards?format=json&lang=zh-tw';
const OUT_DIR = new URL('../data/cards/raw/', import.meta.url);
const OUT = new URL('sv-cards-raw.json', OUT_DIR);

// 已知体量约 14 MB / 5933 条。低于这个量级说明拿到的是错误页或截断响应。
const MIN_BYTES = 5 * 1024 * 1024;
const MIN_CARDS = 5000;

fs.mkdirSync(fileURLToPath(OUT_DIR), { recursive: true });

console.log(`抓取 ${API}`);
const started = Date.now();
const res = await fetch(API, {
  headers: { 'user-agent': 'cardbot/0.1 (local research; single fetch)' },
  signal: AbortSignal.timeout(120_000),
});

if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);

const text = await res.text();
const bytes = Buffer.byteLength(text, 'utf8');
console.log(`  收到 ${(bytes / 1024 / 1024).toFixed(2)} MB，${Date.now() - started}ms`);

if (bytes < MIN_BYTES) throw new Error(`响应只有 ${bytes} 字节，疑似错误页，拒绝落盘`);

// 先解析再落盘：宁可不写，也不要留一份坏档给下游当输入
let parsed;
try {
  parsed = JSON.parse(text);
} catch (e) {
  throw new Error(`响应不是合法 JSON: ${e.message}`);
}

const cards = parsed?.data?.cards;
if (!Array.isArray(cards)) throw new Error('结构异常：找不到 data.cards');
if (cards.length < MIN_CARDS) throw new Error(`只解析出 ${cards.length} 张卡，少于预期下限 ${MIN_CARDS}`);

fs.writeFileSync(OUT, text, 'utf8');
console.log(`已写入 ${join(...fileURLToPath(OUT).split(/[\\/]/).slice(-3))}`);
console.log(`共 ${cards.length} 张卡。接着跑: node tools/build-cards.js`);
