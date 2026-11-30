// 查纹章：按名字模糊匹配，打印 name/body/effects。
import fs from 'node:fs';
const em = JSON.parse(fs.readFileSync('data/emblems.json', 'utf8'));
const list = Array.isArray(em) ? em : (em.emblems ?? em.list ?? Object.values(em));
const kw = process.argv[2] ?? '';
const hit = list.filter(e => JSON.stringify(e).includes(kw));
console.log(`匹配 ${hit.length} 条`);
for (const e of hit) {
  console.log('---');
  console.log(JSON.stringify(e, null, 2));
}
