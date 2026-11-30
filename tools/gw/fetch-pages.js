// 抓取 gamewith 卡组页 / 文章页的原始 HTML，原样落盘到 data/cards/raw/gw/。
//
// 用法：node tools/gw/fetch-pages.js <gamewithId|URL> [...]
//
// 落盘后由 tools/gw/build-decks.js 离线解析。抓取脚本永不解析业务逻辑，
// 这样站点改版时只需重跑构建、无需重新联网。

import fs from 'node:fs';
import { GW, gwGet, sleep } from './lib.js';

const outDir = new URL('../../data/cards/raw/gw/', import.meta.url);

const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法：node tools/gw/fetch-pages.js <gamewithId|URL> [...]');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });

let ok = 0;
let miss = 0;

for (const a of args) {
  const id = a.match(/(\d{4,})/)?.[1];
  if (!id) {
    console.error(`  跳过无法识别的参数：${a}`);
    miss++;
    continue;
  }

  const file = new URL(`${id}.html`, outDir);
  if (fs.existsSync(file)) {
    console.log(`  ${id}  已存在，跳过`);
    ok++;
    continue;
  }

  try {
    const html = await gwGet(a.startsWith('http') ? a : `${GW}/${id}`);
    fs.writeFileSync(file, html, 'utf8');
    ok++;
    console.log(`  ${id}  ${(html.length / 1024).toFixed(0)} KB`);
  } catch (e) {
    console.error(`  ${id}  失败：${e.message}`);
    miss++;
  }
  await sleep(400);
}

console.log(`\n完成 ${ok}/${args.length}（失败 ${miss}），目录 data/cards/raw/gw/`);
