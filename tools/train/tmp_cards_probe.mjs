// 只看几张卡的原始数据，供 §8.26 判断「进化安纳提玛」「虫风花的飞翔」等口径。
import { readFileSync } from 'node:fs';
const j = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(j) ? j : j.cards || Object.values(j);
const WANT = ['操量的安纳提玛', '爱意天使', '虫风花的飞翔', '优雅的虫风花', '神域的物证', '发芽组员'];
for (const name of WANT) {
  const hits = arr.filter((c) => String(c.name || c.n || '').includes(name));
  for (const c of hits) {
    console.log(`\n=== ${c.id} ${c.name} | type=${c.type} cost=${c.cost} atk=${c.atk} hp=${c.hp} tribe=${JSON.stringify(c.tribe || c.tribes)} kw=${JSON.stringify(c.keywords || c.kw)}`);
    const eff = c.eff || c.effects || {};
    console.log(JSON.stringify(eff));
  }
}
