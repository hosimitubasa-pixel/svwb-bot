// 引擎字段覆盖评估：卡库里到底有多少字段、当前引擎用到了哪些。
// 输出是「补引擎」的清单基线——每个未被使用的字段都要么实现、要么明确标注为不结算。

import { readFileSync } from 'node:fs';
import { DAMAGE_TARGETS } from '../src/core/effects.js';

const URL_CARDS = new URL('../data/cards/sv-cards.json', import.meta.url);
const cards = JSON.parse(readFileSync(URL_CARDS, 'utf8'));

const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);

// ---- 1. 顶级字段覆盖
const topKeys = new Map();
for (const c of cards) for (const k of Object.keys(c)) inc(topKeys, k);

// ---- 2. effects 内部结构
const fxTop = new Map();
const onPlaySub = new Map();
const evoSub = new Map();
let withEffects = 0;
for (const c of cards) {
  const fx = c.effects;
  if (!fx || typeof fx !== 'object' || !Object.keys(fx).length) continue;
  withEffects += 1;
  for (const [k, v] of Object.entries(fx)) {
    inc(fxTop, k);
    if (k === 'onPlay' && v && typeof v === 'object') for (const kk of Object.keys(v)) inc(onPlaySub, kk);
    if (k === 'onEvolve' && v && typeof v === 'object') for (const kk of Object.keys(v)) inc(evoSub, kk);
  }
}

// ---- 3. 当前唯一生效的路径：onPlay.damage + target 在词表内
const TARGET_SET = new Set(DAMAGE_TARGETS);
let hasDamage = 0;
let damageOk = 0;
const badTargets = new Map();
for (const c of cards) {
  const ds = c.effects?.onPlay?.damage;
  if (!Array.isArray(ds) || !ds.length) continue;
  hasDamage += 1;
  for (const d of ds) {
    if (d && typeof d.to === 'string' && TARGET_SET.has(d.to)) damageOk += 1;
    else inc(badTargets, String(d?.to));
  }
}

// ---- 4. 关键词
const kw = new Map();
for (const c of cards) {
  for (const k of c.keywords ?? []) inc(kw, k);
  for (const k of c.evoKeywords ?? []) inc(kw, `evo:${k}`);
}

// ---- 5. 文本/类型分布
const byType = new Map();
for (const c of cards) inc(byType, c.type);
const withText = cards.filter((c) => (c.text ?? '').trim()).length;
const withEvoText = cards.filter((c) => (c.evoText ?? '').trim()).length;

const dump = (title, m, limit = 40) => {
  console.log(`\n--- ${title} ---`);
  [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .forEach(([k, v]) => console.log(`  ${String(k).padEnd(28)} ${v}`));
};

console.log('=== 卡库规模 ===');
console.log(`  总卡数              ${cards.length}`);
console.log(`  带 text             ${withText}`);
console.log(`  带 evoText          ${withEvoText}`);
console.log(`  带非空 effects      ${withEffects}  (${((withEffects / cards.length) * 100).toFixed(1)}%)`);
dump('type', byType);
dump('顶级字段', topKeys, 45);
dump('effects 一级键', fxTop);
dump('effects.onPlay 子键', onPlaySub);
dump('effects.onEvolve 子键', evoSub, 20);
dump('keywords / evoKeywords', kw, 40);

console.log('\n--- 当前唯一生效路径 onPlay.damage ---');
console.log(`  有 onPlay.damage 的卡   ${hasDamage}`);
console.log(`  词表内可结算的 ops      ${damageOk}`);
dump('词表外的 target（静默丢弃）', badTargets, 20);

// ---- 6. effects 样本，用于确认结构
console.log('\n--- effects 样本（前 4 张有 effects 的卡）---');
cards
  .filter((c) => c.effects && Object.keys(c.effects).length)
  .slice(0, 4)
  .forEach((c) => {
    console.log(`\n  [${c.id}] ${c.name} (${c.cls} ${c.type} ${c.cost}费)`);
    console.log(`  effects = ${JSON.stringify(c.effects)}`);
    console.log(`  keywords=${JSON.stringify(c.keywords ?? [])} keywordValues=${JSON.stringify(c.keywordValues ?? {})}`);
  });
