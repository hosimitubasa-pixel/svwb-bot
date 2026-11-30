// 打印某套卡组的完整牌表（按费用排序），用来核对「卡组构成」与机制假设是否一致。
// 数据来源：deck.decklist（40 张的完整清单，含 name）+ cards 索引（补 type/atk/life）。
// 用法：node tools/train/tmp_deck_comp.mjs [--deck 64]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const DI = Number(arg('deck', 64));

const decks = loadDecks().decks;
const d = decks[DI];
const cardDb = loadCards();
const byId = cardDb.byId;
const getCard = (id) => (typeof byId?.get === 'function' ? byId.get(String(id)) ?? byId.get(id) : byId?.[id] ?? byId?.[String(id)]);

// 数据来源优先级：`deck.cards`（带 count 的真实 40 张牌堆）> `deck.decklist`（1-of-each 的
// 先验清单，只有 15 条）。历史上这个脚本读 decklist，于是「每张都 x1、total=15」看起来
// 像牌表——实际牌堆是 cards 里 count 求和 40。两种编号不要混用（lesson 67）。
const pile = Array.isArray(d.cards) && d.cards.length ? d.cards : (d.decklist ?? []);
const src = Array.isArray(d.cards) && d.cards.length ? 'cards' : 'decklist';

const list = pile;
const cnt = new Map();
const nameOf = new Map();
for (const e of list) {
  // 分组键：有 id 用 id，否则用卡名。**不要**在两者间混用同一个 Map 的键空间——
  // deck 11 / deck 4 的 cards 条目只有 name（没有 id），按 id 分组会把 40 张牌
  // 全并成一条 `undefined`（lesson 67 的姊妹坑：字段名假设错了会造出假牌表）。
  const key = e.id != null ? String(e.id) : String(e.name ?? e.cardId ?? '?');
  const n = Math.max(1, Number(e.count ?? e.n ?? 1) || 1);
  cnt.set(key, (cnt.get(key) || 0) + n);
  if (e.name) nameOf.set(key, e.name);
}
const total = [...cnt.values()].reduce((a, b) => a + b, 0);
console.log(`deck ${DI}  ${d.name}  class=${d.class}  src=${src}  entries=${list.length}  total=${total}  distinct=${cnt.size}`);
const rows = [...cnt.entries()].map(([key, n]) => {
  const nm = nameOf.get(key);
  const c = getCard(key) ?? (nm ? (cardDb.byName?.(nm) ?? [])[0] : null);
  return {
    id: c?.id ?? key,
    n,
    name: c?.name ?? nm ?? '?',
    cost: Number(c?.cost ?? NaN),
    type: c?.type ?? '?',
    atk: c?.atk ?? '',
    life: c?.life ?? '',
  };
});
rows.sort((a, b) => (a.cost || 0) - (b.cost || 0) || String(a.name).localeCompare(String(b.name)));
for (const r of rows) {
  console.log(`${String(Number.isFinite(r.cost) ? r.cost : '?').padStart(2)}  x${r.n}  ${r.id}  ${String(r.type).padEnd(7)} ${r.atk}/${r.life}  ${r.name}`);
}
const fool = rows.filter((r) => /愚者|琳库露/.test(String(r.name)));
console.log('--- fool-ish:', fool.map((f) => `${f.name}x${f.n}`).join(', ') || '(none)');
