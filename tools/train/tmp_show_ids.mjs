// 打印指定卡号的中文名（核对 mulligan 名单用）。
import fs from 'node:fs';
const ids = process.argv.slice(2).map(String);
const raw = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(raw) ? raw : Object.values(raw);
const idx = new Map();
const walk = (v) => {
  if (Array.isArray(v)) { v.forEach(walk); return; }
  if (v && typeof v === 'object') {
    const id = v.id ?? v.cardId ?? v.card_id;
    if (id != null && (v.name || v.nameShort)) idx.set(String(id), v);
    Object.values(v).forEach(walk);
  }
};
walk(arr);
for (const id of ids) {
  const c = idx.get(id);
  if (!c) { console.log(`${id}  (未找到)`); continue; }
  console.log(`${id}  cost=${c.cost}  atk=${c.attack}  hp=${c.health}  ${c.name ?? c.nameShort}`);
}
