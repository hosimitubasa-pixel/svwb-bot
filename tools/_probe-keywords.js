// 统计官方卡表里实际出现的关键词，与 ruleset 声明的两栏对照，找出错名 / 漏收。
import fs from 'node:fs';
import { loadRuleset } from '../src/knowledge/ruleset.js';

const ruleset = await loadRuleset();
const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/sv-cards.json', import.meta.url), 'utf8'));
const arr = Array.isArray(raw) ? raw : raw.cards;
console.log(`卡表 ${arr.length} 张`);

const tally = (field) => {
  const m = new Map();
  for (const c of arr) for (const k of c[field] ?? []) m.set(k, (m.get(k) ?? 0) + 1);
  return m;
};
const inCards = tally('keywords');
const inEvo = tally('evoKeywords');

const declaredL = new Set(Object.keys(ruleset.raw.keywords?.legality ?? {}).filter((k) => !k.startsWith('_')));
const declaredD = new Set(
  Object.keys(ruleset.raw.keywords?.decisionOnly ?? {}).filter((k) => !k.startsWith('_')),
);
const tag = (k) => (declaredL.has(k) ? 'legality' : declaredD.has(k) ? 'decision' : '★未声明');

const dump = (title, m) => {
  console.log(`\n=== ${title}：${m.size} 种 ===`);
  for (const [k, n] of [...m.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(5)}  ${k.padEnd(12)} ${tag(k)}`);
  }
};
dump('keywords（本体）', inCards);
dump('evoKeywords（进化后）', inEvo);

const used = new Set([...inCards.keys(), ...inEvo.keys()]);
const unused = [...declaredL, ...declaredD].filter((k) => !used.has(k));
console.log(`\n=== ruleset 声明了但卡表里从未出现：${unused.length} 种 ===`);
for (const k of unused) console.log(`  ${k.padEnd(12)} ${declaredL.has(k) ? 'legality' : 'decision'}`);

const undeclared = [...used].filter((k) => !declaredL.has(k) && !declaredD.has(k));
console.log(`\n=== 卡表出现但 ruleset 未声明：${undeclared.length} 种 ===`);
console.log(undeclared.length ? '  ' + undeclared.join('、') : '  （无）');
