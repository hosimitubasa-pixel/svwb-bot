// 列出 data/decks/tournament/ 下所有比赛卡组的名称、职业、卡包构成。
//
// 用法：node tools/gw/list-decks.js
import fs from 'node:fs';

const dir = new URL('../../data/decks/tournament/', import.meta.url);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();

console.log(`共 ${files.length} 个比赛卡组\n`);
const missing = [];
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  const sets = new Map();
  for (const c of d.decklist) sets.set(c.setId, (sets.get(c.setId) ?? 0) + c.count);
  if (!d.nameZh) missing.push(d.nameJa);
  console.log(
    `${(d.nameZh ?? '?').padEnd(12)} ${d.nameJa.padEnd(13)} ${d.cls.padEnd(8)} ` +
      `${d.totalCards}张/${d.decklist.length}种  包=${[...sets.keys()].sort().join(',')}`,
  );
}
if (missing.length) console.log(`\n缺中文译名：${missing.join('、')}`);
else console.log('\n全部有中文译名');
