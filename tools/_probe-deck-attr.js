// 提取 gamewith 卡组页中的 data-deck / data-id，判断能否直接解析出卡组。
const url = process.argv[2];

const res = await fetch(url, {
  headers: {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'ja,en;q=0.9',
  },
});
const html = await res.text();

// 1. data-deck
console.log('=== data-deck ===');
const dm = html.match(/data-deck=["']([^"']*)["']/);
if (dm) {
  console.log(`值长度 ${dm[1].length}`);
  console.log(dm[1].slice(0, 2500));
} else {
  console.log('未找到');
}
const di = html.indexOf('data-deck');
if (di >= 0) {
  console.log('\n上下文:');
  console.log(html.slice(Math.max(0, di - 500), di + 1200).replace(/\s+/g, ' '));
}

// 2. data-id
console.log('\n\n=== data-id ===');
const ids = [...html.matchAll(/data-id=["']([^"']+)["']/g)].map((m) => m[1]);
console.log(`共 ${ids.length} 个，去重后 ${new Set(ids).size} 个`);
console.log(ids.join(', '));

const tag = html.match(/<[^>]*data-id=["'][^"']+["'][^>]*>/);
if (tag) console.log('\n样本标签:\n' + tag[0].slice(0, 600));

// 3. 内联 JSON 中的卡组关键字
console.log('\n\n=== 内联 JSON 线索 ===');
for (const key of ['"deck"', '"cards"', '"deckList"', 'card_id', 'cardId', 'card-list', 'deck-card']) {
  const n = html.split(key).length - 1;
  if (n) console.log(`  ${key}: ${n} 次`);
}
