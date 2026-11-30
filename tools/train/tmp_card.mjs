// 通用卡面查看：node tools/train/tmp_card.mjs 离合有终 [更多关键字...]
import { loadCards } from '../../src/knowledge/cards.js';

const cards = loadCards();
const qs = process.argv.slice(2);
for (const q of qs) {
  const hits = cards.cards.filter((c) => String(c.name ?? '').includes(q) || String(c.id) === q);
  if (hits.length === 0) { console.log(`[${q}] 未找到`); continue; }
  for (const c of hits.slice(0, 6)) {
    console.log(`\n=== ${c.name}  id=${c.id} baseId=${c.baseId} cost=${c.cost} atk=${c.atk} life=${c.life} type=${c.type} cls=${c.cls}`);
    if (c.keywords?.length) console.log(`keywords: ${c.keywords.join(',')}`);
    if (c.keywordValues && Object.keys(c.keywordValues).length) console.log(`keywordValues: ${JSON.stringify(c.keywordValues)}`);
    if (c.evoKeywords?.length) console.log(`evoKeywords: ${c.evoKeywords.join(',')}`);
    if (c.text) console.log(`text: ${c.text}`);
    console.log(`effects: ${JSON.stringify(c.effects ?? null)}`);
    if (c.activate) console.log(`activate: ${JSON.stringify(c.activate)}`);
  }
}
