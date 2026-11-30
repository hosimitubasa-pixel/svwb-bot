// 探测 shadowverse-wins.com（连胜卡组汇总站）的结构。
//
// 该站用 query 参数筛选：leader=职业字母 / format=rotation / seasonId=赛季 / group=段位组
const url = process.argv[2] ?? 'https://shadowverse-wins.com/?leader=B&format=rotation&seasonId=69';

const r = await fetch(url, {
  headers: {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.9',
  },
});
const html = await r.text();
console.log(`HTTP ${r.status}  ${html.length} 字符  ${url}\n`);
console.log(html.slice(0, Number(process.argv[3] ?? 2500)));
