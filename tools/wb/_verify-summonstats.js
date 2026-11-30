// 校验：写回后的卡库完整性与「召唤身材修正」结果。只读。
import { readFileSync } from 'node:fs';

const list = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
console.log('卡数', list.length);
console.log('带 effects', list.filter((c) => c.effects).length);
const miss = list.filter((c) => !c.id || !c.name || !c.type).length;
console.log('缺基础字段', miss);

const byName = new Map(list.map((c) => [c.name, c]));
for (const n of ['人性的爱', '平庸的制图', '勤劳的女祭司·泰瑞莎', '幽冥中尉', '魔恋的天晶']) {
  const c = byName.get(n);
  console.log(`\n${n}:`, JSON.stringify(c?.effects ?? null));
}
