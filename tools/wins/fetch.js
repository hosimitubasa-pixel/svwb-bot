// 抓取 shadowverse-wins.com（连胜上位卡组汇总）的页面并保存原始 HTML。
//
// 用法：node tools/wins/fetch.js <url> [文件名]
//
// 该站是服务端渲染，直接 fetch 即可，无需浏览器。
import fs from 'node:fs';

const url = process.argv[2];
if (!url) {
  console.error('用法：node tools/wins/fetch.js <url> [文件名]');
  process.exit(1);
}

const dir = new URL('../../data/cards/raw/wins/', import.meta.url);
fs.mkdirSync(dir, { recursive: true });

const name = process.argv[3] ?? `${url.replace(/[^\w]+/g, '_').slice(-80)}.html`;

const r = await fetch(url, {
  headers: {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.9',
  },
});
const html = await r.text();
fs.writeFileSync(new URL(name, dir), html, 'utf8');
console.log(`HTTP ${r.status}  ${html.length} 字符 → data/cards/raw/wins/${name}`);
