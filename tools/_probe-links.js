// 抓页面并提取链接 / 可能的接口线索。
// 用法: node tools/_probe-links.js <url> [过滤关键词]
const url = process.argv[2];
const filter = process.argv[3] ?? '';

const res = await fetch(url, {
  headers: {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.8',
  },
});
const html = new TextDecoder('utf-8').decode(await res.arrayBuffer());
console.log(`URL: ${url}\nstatus: ${res.status}  HTML ${html.length} 字符\n`);

// 1. 链接
const links = new Map();
for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
  const href = m[1];
  const text = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (filter && !(href.includes(filter) || text.includes(filter))) continue;
  if (!links.has(href)) links.set(href, text.slice(0, 70));
}
console.log(`=== 链接 ${links.size} 个 ===`);
for (const [h, t] of [...links].slice(0, 60)) console.log(`  ${t.padEnd(44)} ${h}`);

// 2. 接口线索
const apis = new Set();
for (const m of html.matchAll(/["'`(](\/[\w\-./]*(?:api|json|list|deck|search)[\w\-./]*)["'`)]/gi)) apis.add(m[1]);
for (const m of html.matchAll(/https?:\/\/[\w\-.]+\.(?:jp|com|net|io)\/[\w\-./]*(?:api|json)[\w\-./]*/gi)) apis.add(m[0]);
console.log(`\n=== 接口线索 ${apis.size} 个 ===`);
for (const a of [...apis].slice(0, 30)) console.log('  ' + a);

// 3. 内联 script 里的 fetch/ajax 调用
console.log('\n=== script 中的请求调用 ===');
const seen = new Set();
for (const m of html.matchAll(/(?:fetch|axios\.\w+|\$\.\w+)\s*\(\s*["'`]([^"'`]{4,120})["'`]/g)) {
  if (!seen.has(m[1])) { seen.add(m[1]); console.log('  ' + m[1]); }
}
if (!seen.size) console.log('  （无）');
