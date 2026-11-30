// 按名字片段在卡库里找卡，打印 id / 名字 / 费用 / 关键词。
// 用法：node tools/train/tmp_find_card.mjs 大游戏世界 [更多片段...]
//
// 存在的理由：`data/cards/sv-cards.json` 是几 MB 的单行 JSON，grep 在上面
// 只能返回「整行就是全文」的垃圾输出；用 node 提取才是唯一可读的办法。

import { readFileSync } from 'node:fs';

const file = process.argv[2] && process.argv[2].endsWith('.json')
  ? process.argv[2]
  : 'data/cards/sv-cards.json';
const needles = process.argv.slice(2).filter((a) => !a.endsWith('.json'));
if (needles.length === 0) {
  console.error('用法: node tools/train/tmp_find_card.mjs <名字片段> [<名字片段> ...]');
  process.exit(2);
}

const raw = JSON.parse(readFileSync(file, 'utf8'));
const list = Array.isArray(raw) ? raw : raw.cards ?? raw.data ?? Object.values(raw);
const cards = (Array.isArray(list) ? list : []).filter((c) => c && typeof c === 'object');

const rows = [];
for (const needle of needles) {
  const hit = cards.filter((c) => String(c.name ?? '').includes(needle));
  if (hit.length === 0) {
    rows.push({ needle, found: 0, cards: [] });
    continue;
  }
  rows.push({
    needle,
    found: hit.length,
    cards: hit.map((c) => ({
      id: String(c.id),
      name: c.name,
      cls: c.cls ?? '',
      cost: c.cost ?? 0,
      atk: c.atk ?? 0,
      life: c.life ?? 0,
      keywords: c.keywords ?? [],
    })),
  });
}

for (const r of rows) {
  console.log(`=== 「${r.needle}」命中 ${r.found} 张 ===`);
  for (const c of r.cards) {
    console.log(`  ${c.id}  ${c.name}  ${c.cls} ${c.cost} 费  ${c.atk}/${c.life}  [${c.keywords.join(',')}]`);
  }
  if (r.found === 0) console.log('  (无)');
}
