// 把纹章正文跑一遍 extractor，把可解析出的结构化 effects 写进 data/emblems.json。
//
// 为什么存进数据而不是运行时解析：项目纪律是「构建期提取、运行时只读数据」
// （sv-cards.json 的 effects 就是这么来的）。engine 不该依赖 tools/。
//
// 只写 effects，不动 body/countdown —— body 是人工核对过的事实源，
// effects 是它的派生物，派生不出来就留空，绝不用默认值假装生效。
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { extractEffects } from './extract-effects.js';
import { loadCards } from '../../src/knowledge/cards.js';

const DATA = new URL('../../data/emblems.json', import.meta.url);
const BAK = new URL('../../data/emblems.json.bak-effects', import.meta.url);

const lib = loadCards();
const byName = new Map();
for (const c of lib.cards) if (c.name && !byName.has(c.name)) byName.set(c.name, c);

const j = JSON.parse(readFileSync(DATA, 'utf8'));
const list = Array.isArray(j.emblems) ? j.emblems : Object.values(j.emblems);

// 【吟唱_N】是纹章的倒计数标记，不是效果的一部分，喂给 extractor 前剥掉。
const stripCd = (s) => (s ?? '').replace(/^【\s*吟唱\s*_?\s*\d+\s*】\s*/, '').trim();

if (!existsSync(BAK)) copyFileSync(DATA, BAK);

let filled = 0;
let empty = 0;
const still = [];

for (const e of list) {
  const g = (e.grants ?? [])[0];
  const src = g ? lib.byId(g.cardId) : null;
  const body = stripCd(e.body);
  if (!body) {
    empty += 1;
    continue;
  }
  const fx = extractEffects({ ...(src ?? {}), text: body, evoText: '' }, { byName });
  const eff = fx?.effects;
  const keys = eff ? Object.keys(eff).filter((k) => k !== 'quest') : [];
  if (keys.length) {
    e.effects = eff;
    // 记录 provenance，便于以后重跑时判断是派生物还是人工补的
    e.effectsSource = { via: 'extract-effects@fill-emblem-effects', phases: keys };
    filled += 1;
  } else {
    delete e.effects;
    delete e.effectsSource;
    empty += 1;
    still.push(e.name);
  }
}

j._effectsNote =
  'effects 由 tools/wb/fill-emblem-effects.js 从 body 派生；派生不出为缺省（不是空效果），' +
  '结算期按「未建模」跳过，不做任何假装生效的兜底。body 是事实源。';
j._effectsBuiltAt = new Date().toISOString();

writeFileSync(DATA, `${JSON.stringify(j, null, 2)}\n`, 'utf8');

console.log(`纹章总数=${list.length}  写入effects=${filled}  派生不出=${empty}`);
const phaseTally = new Map();
for (const e of list) {
  for (const p of e.effectsSource?.phases ?? []) phaseTally.set(p, (phaseTally.get(p) ?? 0) + 1);
}
console.log('phase 分布:', [...phaseTally.entries()].map(([p, n]) => `${p}=${n}`).join(' '));
console.log(`\n仍派生不出 (${still.length}):`);
for (const n of still) console.log(`  - ${n}`);
