// 通用抓页工具：去标签后打印纯文本，用于快速察看第三方站点结构。
// 用法: node tools/_probe-web.js <url> [打印字符数]
const url = process.argv[2];
if (!url) {
  console.error('用法: node tools/_probe-web.js <url> [字符数]');
  process.exit(2);
}
const limit = Number(process.argv[3] ?? 3000);
const start = Number(process.argv[4] ?? 0);

const res = await fetch(url, {
  headers: {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.8',
  },
});
const buf = await res.arrayBuffer();
const ct = res.headers.get('content-type') ?? '';
const charset = /charset=["']?([\w-]+)/i.exec(ct)?.[1];
let html = new TextDecoder(charset && !/utf-?8/i.test(charset) ? charset : 'utf-8').decode(buf);

const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
const text = html
  .replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
  .replace(/\s+/g, ' ')
  .trim();

console.log(`URL:    ${url}`);
console.log(`status: ${res.status}   charset: ${charset ?? '(未声明)'}`);
console.log(`title:  ${title}`);
console.log(`正文长度: ${text.length}  显示 [${start}, ${start + limit}) 区间\n`);
console.log(text.slice(start, start + limit));
