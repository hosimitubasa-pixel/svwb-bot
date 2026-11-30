// 检查官方原始卡数据结构，寻找日文卡名等可用于中日对照的字段。
import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-cards-raw.json', import.meta.url), 'utf8'));
console.log(`原始卡表 ${raw.length} 张\n`);

const one = raw[0];
console.log('第 1 张卡的完整结构（截断至 2500 字符）:');
console.log(JSON.stringify(one, null, 2).slice(0, 2500));

console.log('\n\n=== 所有出现过的字段路径 ===');
const paths = new Set();
function walk(o, prefix) {
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    for (const [k, v] of Object.entries(o)) {
      const p = prefix ? `${prefix}.${k}` : k;
      paths.add(p);
      walk(v, p);
    }
  } else if (Array.isArray(o) && o.length) {
    walk(o[0], `${prefix}[]`);
  }
}
for (const c of raw.slice(0, 30)) walk(c, '');
for (const p of [...paths].sort()) console.log('  ' + p);
