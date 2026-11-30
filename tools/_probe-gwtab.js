// 在 gamewith 页面 HTML 里查找卡表线索：具体卡名、class 名、archetype 链接。
// 用法：node tools/_probe-gwtab.js <gamewithURL>
const url = process.argv[2];

const html = await (
  await fetch(url, {
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'accept-language': 'ja,en;q=0.9',
    },
  })
).text();

console.log(`HTML ${html.length} 字符\n`);

console.log('已知卡名出现次数:');
for (const p of ['旧き天槍', '大遊戯世界', '緑風のレイピア使い', 'ダストデイズ', '離合の有終']) {
  console.log(`  ${p}: ${html.split(p).length - 1}`);
}

const cls = new Map();
for (const m of html.matchAll(/class=['"]([^'"]+)['"]/g)) {
  for (const c of m[1].split(/\s+/)) {
    if (/deck|card|recipe|list|tab|accordion|modal/i.test(c)) cls.set(c, (cls.get(c) ?? 0) + 1);
  }
}
console.log('\n相关 class 频次:');
console.log(
  [...cls]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([k, v]) => `  ${k}: ${v}`)
    .join('\n'),
);

const seen = new Set();
const rows = [];
for (const m of html.matchAll(
  /href=['"](https?:\/\/gamewith\.jp\/shadowverse-wb\/(\d+))['"][^>]*>([\s\S]{0,90}?)<\/a>/g,
)) {
  const t = m[3]
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || seen.has(m[2])) continue;
  seen.add(m[2]);
  rows.push(`  ${m[2]}  ${t}`);
}
console.log('\n指向 shadowverse-wb 页面的链接:');
console.log(rows.join('\n'));
