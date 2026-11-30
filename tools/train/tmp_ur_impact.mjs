// 探针：找出所有「带【亡者召还】效果的卡」以及「卡组里含这些卡的卡组」。
// 用途：json 引擎（legality.js 的 undeadReturn 结算 + mock-game.js 的墓地身材投影）
// 是非加法改动，需要知道哪些卡组可能被影响——只有携带召还卡的卡组才可能变。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const cards = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cards', 'sv-cards.json'), 'utf8'));

const hasUR = (node) => {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(hasUR);
  if (node.op === 'undeadReturn') return true;
  // 数据里既有 {op:'undeadReturn'} 也有 {undeadReturn:[...]} 两种写法，都要认。
  if (Object.prototype.hasOwnProperty.call(node, 'undeadReturn')) return true;
  return Object.values(node).some(hasUR);
};

const list = Array.isArray(cards) ? cards : (cards.cards ?? Object.values(cards));
const hit = [];
for (const c of list) {
  if (!c) continue;
  if (hasUR(c)) {
    hit.push({ cardId: String(c.id ?? c.card_id ?? c.cardId ?? ''), name: c.name ?? c.name_chs, cost: c.cost, type: c.type });
  }
}
console.log(`带亡者召还的卡：${hit.length} 张`);
for (const h of hit) console.log(`  ${h.cardId}  ${h.name}  cost=${h.cost} type=${h.type}`);

const ids = new Set(hit.map((h) => h.cardId));
const { decks } = await import('../../src/knowledge/decks.js').then((m) => m.loadDecks());
const rows = [];
(decks ?? []).forEach((d, i) => {
  const cs = d?.cards ?? [];
  const used = cs.filter((x) => ids.has(String(x.cardId ?? x.id ?? '')));
  if (!used.length) return;
  const total = used.reduce((a, x) => a + (Number(x.count) || 1), 0);
  rows.push({ i, name: d?.name ?? '?', cards: used.map((x) => `${x.name ?? x.cardId}x${x.count ?? 1}`).join(','), total });
});
console.log(`\n含召还卡的卡组：${rows.length}`);
for (const r of rows) console.log(`  #${r.i}  ${r.name}  召还卡${r.total}张  [${r.cards}]`);
