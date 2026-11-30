// 探针：每个职业在天梯卡组站上实际有多少套可用卡组（不发大量请求，只查 count）。
// 运行: node tools/_probe-count.js

import { postForm, sleep } from './wb/lib.js';

const classes = [1, 2, 3, 4, 5, 6, 7];
const names = { 1: '精灵', 2: '皇家', 3: '巫师', 4: '龙', 5: '梦魇', 6: '主教', 7: '复仇者' };

let sum = 0;
for (const c of classes) {
  const j = await postForm('/web/DeckSearch/index', {
    battle_format: '1',
    class_ids: String(c),
    sort_order: '2',
    limit: '1',
    offset: '0',
  });
  const n = j?.data?.count ?? -1;
  if (n > 0) sum += n;
  console.log(`${names[c].padEnd(4)} class_id=${c}  count=${n}`);
  await sleep(350);
}
console.log(`\n合计可用 ${sum} 套（limit 上限 1000/职业）`);
