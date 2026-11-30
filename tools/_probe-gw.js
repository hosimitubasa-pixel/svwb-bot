// 分析 gamewith 卡组页的原始 HTML，寻找可精确匹配卡牌的标识（卡图 hash、card_id 等）。
const url = process.argv[2];

const res = await fetch(url, {
  headers: {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.9',
  },
});
const html = await res.text();
console.log(`HTML ${html.length} 字符  status=${res.status}\n`);

// 1. img src 域名分布
const srcs = [...html.matchAll(/<img[^>]*\ssrc=["']([^"']+)["']/gi)].map((m) => m[1]);
const host = new Map();
for (const s of srcs) {
  let h;
  try { h = new URL(s).host; } catch { h = '(相对路径)'; }
  host.set(h, (host.get(h) ?? 0) + 1);
}
console.log(`img 共 ${srcs.length} 个，域名分布:`);
for (const [h, n] of [...host].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${h}`);

// 2. 疑似官方卡图 URL 样本
const sv = srcs.filter((s) => /shadowverse|card|deck/i.test(s));
console.log(`\n疑似卡图/卡组 URL 样本 (${sv.length} 个，显示前 25):`);
for (const s of sv.slice(0, 25)) console.log('  ' + s.slice(0, 170));

// 3. data-* 属性名统计
const attrs = new Map();
for (const m of html.matchAll(/\s(data-[a-z0-9_-]+)=/gi)) attrs.set(m[1], (attrs.get(m[1]) ?? 0) + 1);
console.log('\ndata-* 属性:');
for (const [k, n] of [...attrs].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${String(n).padStart(4)}  ${k}`);

// 4. 卡表所在区块的原始 HTML（定位含「枚」或 ×N 的表格）
const idx = html.search(/×3|&times;3|枚/);
console.log(`\n卡表线索首次出现在偏移 ${idx}`);
if (idx > 0) {
  console.log('该处前后原始 HTML（1200 字符）:');
  console.log(html.slice(Math.max(0, idx - 700), idx + 500).replace(/\s+/g, ' '));
}
