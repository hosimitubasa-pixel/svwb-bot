// 检查 gw573926 为什么解析出 80 张：定位卡表分段点。
import fs from 'node:fs';
import { parseCardList } from './gw/lib.js';

const html = fs.readFileSync(new URL('../data/cards/raw/gw/573926.html', import.meta.url), 'utf8');
const items = parseCardList(html);
const total = items.reduce((s, i) => s + i.count, 0);
console.log(`解析 ${items.length} 项，共 ${total} 张`);

// 累计到 40 张时的分界项
let acc = 0;
let boundary = -1;
for (let i = 0; i < items.length; i++) {
  acc += items[i].count;
  if (acc === 40) {
    boundary = i;
    break;
  }
}
console.log(`前 40 张结束于第 ${boundary + 1} 项（${items[boundary]?.ja}）`);

// 定位每个卡表项在 HTML 中的起点
const starts = [...html.matchAll(/<a[^>]*>\s*<img[^>]*data-original='[^']*\/s(\d+)\.png'/g)].map((m) => m.index);
console.log(`HTML 中卡表项锚点 ${starts.length} 个\n`);

const pos = starts[boundary + 1];
if (pos === undefined) {
  console.log('未找到分界锚点');
} else {
  console.log(`第 ${boundary + 2} 项锚点 @ ${pos}，其前 1600 字符：\n`);
  console.log(html.slice(Math.max(0, pos - 1600), pos).replace(/></g, '>\n<'));
}

// data-deck 出现次数
console.log(`\ndata-deck 出现 ${html.split('data-deck=').length - 1} 次`);
