// 用官方原始数据（700 套卡组）对撞本地卡表与卡组解析结果。
//
// 运行: node tools/_probe-hash.js
//
// 官方 raw 里每套卡组都带 deckCardNum（权威卡表 {cardId:count}）与 manaCurve（官方费用曲线）。
// 前者可验证卡组解析，后者可独立验证【卡表的费用字段】——费用错一张，曲线就对不上。
// hash 形如 1.<classId>.<code>...，code 个数应等于总张数，第 2 段应等于 classId。

import fs from 'node:fs';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';

const lib = loadCards();
const deckLib = loadDecks();
const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));

const problems = [];
const warnings = [];
const bad = (where, msg) => problems.push(`${where}: ${msg}`);
const warn = (where, msg) => warnings.push(`${where}: ${msg}`);

// 费用曲线对撞的累计统计：哪些卡的费用被官方曲线验证过
const costVerified = new Set();
let curveChecked = 0;
let curveMismatch = 0;
const mismatchSamples = [];

for (const d of raw.decks) {
  const where = `deck ${d.deckId}`;
  const dcn = d.deckCardNum;
  if (!dcn || typeof dcn !== 'object') { bad(where, 'deckCardNum 缺失'); continue; }

  const ids = Object.keys(dcn);
  const sum = ids.reduce((s, id) => s + dcn[id], 0);

  // A/B/H: 内部一致性
  if (sum !== d.copies) bad(where, `张数合计 ${sum} != copies ${d.copies}`);
  if (ids.length !== d.distinct) bad(where, `卡种数 ${ids.length} != distinct ${d.distinct}`);
  if (sum !== 40) bad(where, `张数合计 ${sum} != 40`);
  for (const id of ids) {
    if (!(dcn[id] >= 1 && dcn[id] <= 3)) bad(where, `卡 ${id} count=${dcn[id]} 越界`);
  }

  // C/I: hash 结构
  const parts = String(d.hash ?? '').split('.');
  if (parts.length >= 2) {
    if (parts.length - 2 !== sum) bad(where, `hash 牌码 ${parts.length - 2} 个 != 总张数 ${sum}`);
    if (Number(parts[1]) !== d.classId) bad(where, `hash 职业号 ${parts[1]} != classId ${d.classId}`);
    if (parts[0] !== '1') warn(where, `hash 版本段为 "${parts[0]}"`);
  } else {
    bad(where, 'hash 格式异常');
  }

  // D/F: 卡表解析 + 职业一致
  const curves = {};
  for (const id of ids) {
    const c = lib.byId(id);
    if (!c) { bad(where, `卡 ${id} 不在卡表（904 张）中`); continue; }
    if (c.isToken) bad(where, `卡 ${c.name}(${id}) 是造物/衍生物，不该出现在可构筑卡组里`);
    if (c.cost >= 0) {
      curves[c.cost] = (curves[c.cost] ?? 0) + dcn[id];
      costVerified.add(c.id);
    }
    // classId 0=中立；非中立卡必须与卡组职业一致
    if (c.clsId !== 0 && c.clsId !== d.classId) {
      bad(where, `卡 ${c.name}(${id}) 职业 ${c.clsId} 与卡组 classId ${d.classId} 不符`);
    }
  }

  // E: 官方费用曲线 vs 用本地卡表费用重算的曲线 —— 独立验证费用字段
  const official = d.manaCurve ?? {};
  const keys = new Set([...Object.keys(official), ...Object.keys(curves)]);
  let diff = false;
  for (const k of keys) {
    const a = official[k] ?? 0;
    const b = curves[k] ?? 0;
    if (a !== b) {
      diff = true;
      if (mismatchSamples.length < 8) {
        mismatchSamples.push(`deck ${d.deckId} 费用${k}: 官方 ${a} vs 本地重算 ${b}`);
      }
    }
  }
  curveChecked++;
  if (diff) {
    curveMismatch++;
    bad(where, '官方 manaCurve 与按本地卡表费用重算的结果不一致');
  }

  // G: keyCardId 应在卡表中
  if (d.keyCardId && !lib.byId(String(d.keyCardId))) {
    bad(where, `keyCardId ${d.keyCardId} 不在卡表中`);
  }
}

// ---- 生成的原型卡组：decklist 是否忠实于 raw ----
const rawById = new Map(raw.decks.map((d) => [String(d.deckId), d]));
let protoChecked = 0;
for (const d of deckLib.decks) {
  const rep = d.source?.representative;
  if (!rep) continue;
  const src = rawById.get(String(rep.deckId));
  if (!src) { bad(`${d.id}`, `代表卡组 ${rep.deckId} 不在 raw 中`); continue; }
  protoChecked++;

  const mine = new Map(d.decklist.map((c) => [String(c.id), c.count]));
  const theirs = src.deckCardNum;
  if (mine.size !== Object.keys(theirs).length) {
    bad(`${d.id}`, `decklist ${mine.size} 种 != 官方 ${Object.keys(theirs).length} 种`);
  }
  for (const [id, n] of Object.entries(theirs)) {
    if (!mine.has(id)) bad(`${d.id}`, `官方卡 ${id} 未出现在 decklist 中`);
    else if (mine.get(id) !== n) bad(`${d.id}`, `卡 ${id} 张数 ${mine.get(id)} != 官方 ${n}`);
  }
  for (const id of mine.keys()) {
    if (!(id in theirs)) bad(`${d.id}`, `decklist 多了官方没有的卡 ${id}`);
  }
  // 卡组职业应与官方一致
  if (src.classId !== d.classIdFromSource && d.classIdFromSource != null) {
    bad(`${d.id}`, '职业号与 raw 不一致');
  }
}

// ---- 报告 ----
console.log(`官方原始卡组 ${raw.decks.length} 套；本地原型 ${deckLib.decks.length} 套（已对撞 ${protoChecked} 套）`);
console.log(`费用曲线对撞：${curveChecked} 套中有 ${curveMismatch} 套不一致`);
console.log(`被官方曲线间接验证过费用的卡：${costVerified.size} / ${lib.cards.length} 张`);

if (mismatchSamples.length) {
  console.log('\n曲线不一致样例：');
  for (const s of mismatchSamples) console.log('  - ' + s);
}

if (warnings.length) {
  console.log(`\n提醒 ${warnings.length} 条：`);
  for (const w of warnings.slice(0, 10)) console.log('  ! ' + w);
}

if (problems.length) {
  console.log(`\n问题 ${problems.length} 条：`);
  for (const p of problems.slice(0, 25)) console.log('  ✗ ' + p);
  if (problems.length > 25) console.log(`  ... 另有 ${problems.length - 25} 条`);
  process.exit(1);
}
console.log('\n问题 0 条 —— 本地卡表与卡组解析均与官方原始数据一致');
