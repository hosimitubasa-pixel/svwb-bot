// 列出 gamewith 文章页里指向「详情页」的链接及其锚文本。
// 用法：node tools/_probe-gwlinks.js <gamewith文章URL> [过滤正则]
const url = process.argv[2];
const filter = process.argv[3] ? new RegExp(process.argv[3]) : null;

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

const RE = /<a[^>]*href=['"](https?:\/\/gamewith\.jp\/shadowverse-wb\/(\d+)[^'"]*)['"][^>]*>([\s\S]*?)<\/a>/g;
const seen = new Map();
for (const m of html.matchAll(RE)) {
  const id = m[2];
  const text = m[3]
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cur = seen.get(id);
  if (!cur) seen.set(id, { id, text, href: m[1] });
  else if (!cur.text && text) cur.text = text;
}

// 正文中裸写的卡组名（含「デッキ」或片假名职业），单独统计
const list = [...seen.values()].filter((v) => (filter ? filter.test(`${v.id} ${v.text}`) : true));
for (const v of list) console.log(`${v.id}  ${v.text.slice(0, 70)}`);
console.log(`\n共 ${seen.size} 个 gamewith 链接，显示 ${list.length} 个`);
