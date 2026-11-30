// 检查 545013（PS 日程与结果汇总）里的「順位表」结构。
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../data/cards/raw/gw/545013.html', import.meta.url), 'utf8');
const i = html.indexOf('順位表');
console.log(`"順位表" @ ${i}  (HTML ${html.length} 字符)\n`);
console.log(html.slice(Math.max(0, i - 300), i + 3000).replace(/></g, '>\n<'));
