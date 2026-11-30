// 打印 deck 130 的每张卡：id / 日文名 / 费用 / 身材 / effects（含纹章与连击门）。
// deck JSON 只存 nameJa 不存 id，所以要用 nameJa 反查卡库。
import fs from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';

const d = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const all = Array.isArray(d) ? d : (d.cards || Object.values(d));
const byJa = new Map();
for (const c of all) {
  const k = String(c.nameJa ?? '').trim();
  if (!k) continue;
  if (!byJa.has(k)) byJa.set(k, []);
  byJa.get(k).push(c);
}

const lib = loadDecks();
const deck = lib.decks[130];
const list = deck.cards ?? deck.list ?? [];
console.log(`deck 130 = ${deck.name}  共 ${list.length} 条目\n`);
const seen = new Set();
for (const e of list) {
  const ja = String(e.nameJa ?? '').trim();
  const cands = byJa.get(ja) ?? [];
  const c = cands.find((x) => Number(x.cost) === Number(e.cost)) ?? cands[0];
  if (!c) { console.log(`?? ${ja} (未在卡库找到)`); continue; }
  if (seen.has(c.id)) continue;
  seen.add(c.id);
  const eff = JSON.stringify(c.effects ?? {});
  const hasEmblem = /emblem|纹章/i.test(eff);
  const hasCombo = /combo/.test(eff);
  const flag = `${hasEmblem ? ' [纹章]' : ''}${hasCombo ? ' [连击]' : ''}`;
  const cnt = list.filter((x) => String(x.nameJa ?? '').trim() === ja).length;
  console.log(`x${cnt} ${c.id}  ${ja}  ${c.cost}費 ${c.atk}/${c.life}${flag}`);
  console.log(`    ${eff}`);
}
