// 按卡包分组统计关键词，找出每个卡包「首次引入」的关键词 —— 这才是「新卡包有没有新规则」的判据。
import fs from 'node:fs';
import { loadRuleset } from '../src/knowledge/ruleset.js';

const ruleset = await loadRuleset();
const raw = JSON.parse(
  fs.readFileSync(new URL('../data/cards/sv-cards.json', import.meta.url), 'utf8'),
);
const arr = Array.isArray(raw) ? raw : raw.cards;

const declaredL = new Set(
  Object.keys(ruleset.raw.keywords?.legality ?? {}).filter((k) => !k.startsWith('_')),
);
const declaredD = new Set(
  Object.keys(ruleset.raw.keywords?.decisionOnly ?? {}).filter((k) => !k.startsWith('_')),
);

// setId -> {name, cards, keywords:Set}
const sets = new Map();
for (const c of arr) {
  const id = c.setId;
  if (!sets.has(id)) sets.set(id, { name: c.set, cards: 0, kw: new Set(), keywords: [] });
  const s = sets.get(id);
  s.cards += 1;
  for (const k of c.keywords ?? []) s.kw.add(k);
  for (const k of c.evoKeywords ?? []) s.kw.add(k);
}

const ordered = [...sets.entries()].sort((a, b) => a[0] - b[0]);
const seen = new Set();
console.log('卡包          张数  首次引入的关键词');
console.log('─'.repeat(72));
for (const [id, s] of ordered) {
  const fresh = [...s.kw].filter((k) => !seen.has(k));
  for (const k of s.kw) seen.add(k);
  const label = `${id} ${s.name}`.padEnd(20);
  console.log(`${label} ${String(s.cards).padStart(4)}  ${fresh.length ? fresh.join('、') : '（无，全部沿用）'}`);
}

// 环境口径：最新 6 包 + 基础
const ENV_SETS = [10000, 10004, 10005, 10006, 10007, 10008, 10009];
const envKw = new Set();
for (const id of ENV_SETS) for (const k of sets.get(id)?.kw ?? []) envKw.add(k);
console.log();
console.log('=== 环境口径（最新 6 包 10004~10009 + 基础 10000）===');
const envCards = ENV_SETS.reduce((n, id) => n + (sets.get(id)?.cards ?? 0), 0);
console.log(`卡数 ${envCards}，用到 ${envKw.size} 种关键词`);
console.log(`其中 ruleset 未声明：${[...envKw].filter((k) => !declaredL.has(k) && !declaredD.has(k)).length} 种`);

// 只在环境外出现的关键词 —— 说明规则集里有「为旧包准备但环境用不到」的条目
const envOut = [...declaredL, ...declaredD].filter((k) => !envKw.has(k));
console.log(`ruleset 声明但环境内用不到：${envOut.length} 种`);
for (const k of envOut) console.log(`  ${k.padEnd(12)} ${declaredL.has(k) ? 'legality' : 'decision'}`);
