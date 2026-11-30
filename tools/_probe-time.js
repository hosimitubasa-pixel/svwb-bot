// 核查已抓卡组的时间分布，判断样本是否属于最新环境。
import fs from 'node:fs';

const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));
const fmt = (t) => new Date(t * 1000).toISOString().slice(0, 10).replace(/-/g, '/');

console.log(`顶层元信息: fetchedAt=${raw.fetchedAt}  format=${raw.format}  sort=${raw.sort}`);
console.log(`卡组 ${raw.decks.length} 套\n`);

const times = raw.decks.map((d) => d.updateTime).filter(Boolean).sort((a, b) => a - b);
console.log(`updateTime 范围: ${fmt(times[0])} ~ ${fmt(times.at(-1))}\n`);

const byMonth = new Map();
for (const t of times) {
  const k = new Date(t * 1000).toISOString().slice(0, 7);
  byMonth.set(k, (byMonth.get(k) ?? 0) + 1);
}
console.log('按月分布:');
for (const [k, v] of [...byMonth].sort()) {
  console.log(`  ${k}  ${String(v).padStart(4)} 套  ${'#'.repeat(Math.ceil(v / 5))}`);
}

// 各职业的最新时间
console.log('\n各职业最新卡组时间:');
const byClass = new Map();
for (const d of raw.decks) {
  const cur = byClass.get(d.classId);
  if (!cur || d.updateTime > cur) byClass.set(d.classId, d.updateTime);
}
const NAMES = { 1: '精灵', 2: '皇家', 3: '巫师', 4: '龙', 5: '梦魇', 6: '主教', 7: '复仇者' };
for (const [k, v] of [...byClass].sort((a, b) => a[0] - b[0])) {
  console.log(`  ${NAMES[k] ?? k}  最新 ${fmt(v)}`);
}
