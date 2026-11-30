// 找 shadowverse-wins 页面里的卡表/推文容器结构。
import fs from 'node:fs';

const html = fs.readFileSync('data/cards/raw/wins/bishop-s69-topaz.html', 'utf8');

for (const key of ['deck', 'card', 'tweet', 'win', 'img']) {
  const re = new RegExp(`class="[^"]*${key}[^"]*"`, 'gi');
  const hits = [...new Set([...html.matchAll(re)].map((m) => m[0]))];
  console.log(`class~${key}: ${hits.length} 种`);
  console.log(`   ${hits.slice(0, 14).join(' | ')}\n`);
}

// 图片：卡表若为图片，会出现 twitter 图床
const imgs = [...new Set([...html.matchAll(/https?:\/\/[^"'\s)]+\.(?:jpg|png)/gi)].map((m) => m[0]))];
console.log(`图片链接 ${imgs.length} 个，前 10：`);
for (const u of imgs.slice(0, 10)) console.log(`   ${u}`);

console.log(`\n<ol 容器数：${(html.match(/<ol/gi) ?? []).length}  <table：${(html.match(/<table/gi) ?? []).length}`);
