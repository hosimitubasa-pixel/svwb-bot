// 读本地 gamewith HTML 并提取可读正文（调试用）。
//
// 用法：
//   node tools/gw/probe-page.js <gwId> [limit] [start]
//   node tools/gw/probe-page.js <gwId> --grep <正则> [前后字符数]
import fs from 'node:fs';

const id = process.argv[2];
const html = fs.readFileSync(new URL(`../../data/cards/raw/gw/${id}.html`, import.meta.url), 'utf8');

const text = html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<\/(?:div|li|tr|h[1-6]|p|table|ol|ul|section|article)>/gi, '\n')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#0?39;/g, "'")
  .replace(/[ \t\u3000]+/g, ' ')
  .replace(/\n{2,}/g, '\n')
  .trim();

if (process.argv[3] === '--grep') {
  const re = new RegExp(process.argv[4], 'g');
  const ctx = Number(process.argv[5] ?? 320);
  const hits = [...text.matchAll(re)];
  console.log(`"${process.argv[4]}" 命中 ${hits.length} 次（正文 ${text.length} 字符）\n`);
  for (const h of hits.slice(0, 14)) {
    console.log(`--- @${h.index} ---`);
    console.log(text.slice(Math.max(0, h.index - ctx), h.index + ctx).replace(/\n/g, ' ⏎ '));
    console.log();
  }
} else {
  const limit = Number(process.argv[3] ?? 3000);
  const start = Number(process.argv[4] ?? 0);
  console.log(`正文长度 ${text.length}  显示 [${start}, ${start + limit})\n`);
  console.log(text.slice(start, start + limit));
}
