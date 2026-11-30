// 验证 gamewith 抄来的比赛卡组是否符合当前环境（只用 rotation 内的卡）。
//
// 用法：node tools/gw/probe-env.js
import fs from 'node:fs';
import { loadCards } from '../../src/knowledge/cards.js';

const dir = new URL('../../data/decks/tournament/', import.meta.url);
const meta = JSON.parse(
  fs.readFileSync(new URL('../../data/cards/raw/sv-wb-card-meta.json', import.meta.url), 'utf8'),
);
const setNames = meta.card_set_names ?? {};

const lib = loadCards();
const rotById = new Map(lib.cards.map((c) => [c.id, c.rotation]));
const rotSets = new Set(lib.cards.filter((c) => c.rotation).map((c) => c.setId).filter(Boolean));

const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
console.log(`环境内卡包：${[...rotSets].sort().map((s) => `${s}=${setNames[s] ?? '?'}`).join('  ')}\n`);

const setTotal = new Map();
let bad = 0;

for (const f of files) {
  const d = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  const bySet = new Map();
  const illegal = [];
  for (const c of d.decklist) {
    bySet.set(c.setId, (bySet.get(c.setId) ?? 0) + c.count);
    setTotal.set(c.setId, (setTotal.get(c.setId) ?? 0) + c.count);
    if (rotById.get(c.id) === false) illegal.push(`${c.name}(${c.id})`);
  }
  if (illegal.length) bad++;

  const sets = [...bySet].sort((a, b) => b[1] - a[1]);
  console.log(
    `${illegal.length ? '✗' : '✓'} ${d.name.padEnd(16)} ${String(d.cls).padEnd(10)} ${d.totalCards}张  ` +
      sets.map(([k, v]) => `${setNames[k] ?? k}:${v}`).join(' '),
  );
  if (illegal.length) console.log(`      环境外卡：${illegal.join('、')}`);
}

console.log('\n全部卡组合计用量:');
for (const [k, v] of [...setTotal].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(setNames[k] ?? k).padEnd(12)} (${k})  ${v} 张`);
}

const usedSets = [...setTotal.keys()].filter((k) => k !== 90000).sort();
console.log(`\n用到的卡包：${usedSets.length} 个 → ${usedSets.join(', ')}`);
console.log(`环境内卡包：${[...rotSets].sort().join(', ')}`);
console.log(bad ? `\n${bad} 套卡组含环境外卡` : '\n全部卡组 100% 符合当前环境');
if (bad) process.exitCode = 1;
