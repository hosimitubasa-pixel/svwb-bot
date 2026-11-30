// 统计 gamewith 文章页内嵌的卡组（data-deck 属性）并抽取上下文卡组名。
// 用法：node tools/_probe-gwdecks.js <gamewith文章URL>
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

console.log(`HTML ${html.length} 字符`);

const all = [...html.matchAll(/data-deck="([^"]*)"/g)];
console.log(`data-deck 出现 ${all.length} 次，去重后 ${new Set(all.map((m) => m[1])).size} 套\n`);

// 每套卡组：抽 data-deck 之前最近的标题文本
for (const m of all.slice(0, 8)) {
  const i = m.index;
  const before = html.slice(Math.max(0, i - 2000), i);
  const heads = [...before.matchAll(/<h([2-5])[^>]*>([\s\S]*?)<\/h\1>/g)]
    .map((x) => x[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const cards = m[1].split(',').length;
  console.log(`[${cards} 张] ${m[1].slice(0, 50)}…`);
  console.log(`   最近标题: ${heads.slice(-3).join('  >>  ') || '(无)'}`);
}

// 文章里出现的「XXデッキ」词频，用于理解命名体系
const names = [...html.matchAll(/([ァ-ヶーA-Za-z]{2,12}デッキ|[\u4e00-\u9fff]{1,6}デッキ)/g)].map((x) => x[1]);
const freq = new Map();
for (const n of names) freq.set(n, (freq.get(n) ?? 0) + 1);
console.log('\n命名词频 top20:');
console.log(
  [...freq]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([k, v]) => `${k}:${v}`)
    .join('  '),
);
