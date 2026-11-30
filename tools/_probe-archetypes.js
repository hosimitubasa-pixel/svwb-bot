// 统计卡组库的原型分布与可用于推导应对策略的字段
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const dir = fileURLToPath(config.paths.decks);
const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_'));
const arche = new Map();
const fields = new Map();
let withCp = 0;
const avgs = [];

for (const f of files) {
  const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const a = d.archetype ?? '(无 archetype)';
  arche.set(a, (arche.get(a) ?? 0) + 1);
  for (const k of Object.keys(d)) fields.set(k, (fields.get(k) ?? 0) + 1);
  if (Array.isArray(d.counterplay) && d.counterplay.length) withCp++;
  if (typeof d.avgCost === 'number') avgs.push(d.avgCost);
}

console.log(`卡组总数 ${files.length}`);
console.log(`带非空 counterplay 的: ${withCp}`);
console.log('\narchetype 分布:');
for (const [k, v] of [...arche].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(k).padEnd(16)} ${v}`);
}
avgs.sort((a, b) => a - b);
if (avgs.length) {
  console.log(
    `\navgCost: min=${avgs[0].toFixed(2)} 中位=${avgs[Math.floor(avgs.length / 2)].toFixed(2)} max=${avgs.at(-1).toFixed(2)} (n=${avgs.length})`,
  );
}
console.log('\n顶层字段出现次数:');
for (const [k, v] of [...fields].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(16)} ${v}`);

const sample = JSON.parse(readFileSync(join(dir, 'svwb-tour-01.json'), 'utf8'));
console.log('\n样例顶层字段:', Object.keys(sample).join(', '));
console.log('样例 avgCost:', sample.avgCost, '| signature:', JSON.stringify(sample.signature));
console.log('样例 cards[0] 字段:', Object.keys(sample.cards[0]).join(', '));

// ---- 官方聚类卡组：archetype 是玩家自起的标题，应该全部走费用曲线推导 ----
const { loadDecks } = await import('../src/knowledge/decks.js');
const { selectCounterplay } = await import('../src/knowledge/infer.js');
const lib = loadDecks();
const official = lib.decks.filter((d) => d.source !== 'tournament');
const buckets = new Map();
let noLines = 0;
for (const d of official) {
  const cand = { name: d.name, deck: d, confidence: 0.9 };
  const cp = selectCounterplay({ top: cand, candidates: [cand], unknown: false, evidence: [] }, lib);
  if (!cp.lines.length) noLines++;
  const key = (cp.lines[0] ?? '(无要点)').slice(0, 14);
  if (!buckets.has(key)) buckets.set(key, []);
  buckets.get(key).push(d.name);
}
console.log(`\n官方聚类卡组 ${official.length} 套的首行分档（无要点 ${noLines} 套）：`);
for (const [k, v] of [...buckets].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${String(v.length).padStart(3)}  ${k}…`);
  console.log(`       例：${v.slice(0, 5).join('、')}`);
}
