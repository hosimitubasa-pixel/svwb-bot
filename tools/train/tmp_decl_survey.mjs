// 侦察：卡片数据结构 + deck142 卡面的效果 key 直方图。
// 目的：给「声明式推演器」定补丁清单——哪些效果是声明可算的、哪些是推演器覆盖不到的。
import { readFileSync, existsSync } from 'node:fs';

const CARDS_PATH = 'data/cards/sv-cards.json';
const DECK_PATH = process.argv[2] ?? 'data/decks/svwb-龟-连击妖-10.json';

const raw = JSON.parse(readFileSync(CARDS_PATH, 'utf8'));
console.log('cards 顶层:', Object.prototype.toString.call(raw), Array.isArray(raw) ? `len ${raw.length}` : `keys ${Object.keys(raw).slice(0, 8).join(',')}`);

// 扁平化：任何带 type/cost 的对象都算一张卡
const flat = [];
const seen = new Set();
const add = (v, depth = 0) => {
  if (!v || typeof v !== 'object' || depth > 4) return;
  if (Array.isArray(v)) { for (const x of v) add(x, depth + 1); return; }
  const id = v.cardId ?? v.id;
  if (id != null && (v.type || v.cost != null || v.name)) {
    const k = String(id);
    if (!seen.has(k)) { seen.add(k); flat.push({ ...v, cardId: k }); }
    return;
  }
  for (const x of Object.values(v)) add(x, depth + 1);
};
add(raw);
console.log('扁平卡数:', flat.length);

const byId = new Map(flat.map((c) => [String(c.cardId), c]));

const deckRaw = JSON.parse(readFileSync(DECK_PATH, 'utf8'));
console.log('deck 顶层 keys:', Object.keys(deckRaw).join(','));
console.log('deck cards[0]:', JSON.stringify(deckRaw.cards?.[0]));
const byName = new Map();
for (const c of flat) {
  const n = String(c.name ?? '');
  if (!n) continue;
  if (!byName.has(n)) byName.set(n, []);
  byName.get(n).push(c);
}
const dupNames = [...byName.entries()].filter(([, v]) => v.length > 1);
console.log('卡库重名:', dupNames.length, dupNames.slice(0, 5).map(([n, v]) => `${n}×${v.length}`).join(' '));
const ids = [];
const missing = [];
for (const e of deckRaw.cards ?? []) {
  const n = String(e?.name ?? '');
  const hit = byName.get(n);
  const cnt = Math.max(1, Number(e?.count ?? 1) || 1);
  if (!hit) { missing.push(n); continue; }
  for (let i = 0; i < cnt; i++) ids.push(String(hit[0].cardId));
}
if (missing.length) console.log('⚠️ deck 里查不到的名字:', missing.join(', '));
const uniq = [...new Set(ids)];
console.log('deck 卡 id 数:', ids.length, '唯一:', uniq.length, '命中卡库:', uniq.filter((i) => byId.has(i)).length);

// effects key 直方图
const hist = new Map();
const bump = (k) => hist.set(k, (hist.get(k) ?? 0) + 1);
const walkKeys = (o, prefix) => {
  if (!o || typeof o !== 'object') return;
  if (Array.isArray(o)) { for (const x of o) walkKeys(x, prefix); return; }
  for (const [k, v] of Object.entries(o)) {
    const p = prefix ? `${prefix}.${k}` : k;
    bump(p);
    walkKeys(v, p);
  }
};
for (const id of uniq) {
  const c = byId.get(id);
  if (!c) continue;
  walkKeys(c.effects, '');
  walkKeys(c.abilities, '');
}
const rows = [...hist.entries()].sort((a, b) => b[1] - a[1]);
console.log(`\n效果 key 直方图（${rows.length} 种）:`);
for (const [k, n] of rows) console.log(`  ${String(n).padStart(3)}  ${k}`);

// 逐卡简表
console.log('\n卡表:');
for (const id of uniq) {
  const c = byId.get(id);
  if (!c) { console.log(`  ${id}  ⚠️ 卡库缺失`); continue; }
  const eff = c.effects ? JSON.stringify(c.effects) : (c.abilities ? JSON.stringify(c.abilities) : '-');
  console.log(`  ${id} ${String(c.name ?? '?').padEnd(12)} c=${String(c.cost ?? '?').padStart(2)} ${String(c.type ?? '?').padEnd(8)} ${String(c.attack ?? '')}/${String(c.life ?? c.health ?? '')} kw=[${(c.keywords ?? []).join(',')}]`);
  if (eff !== '-') console.log(`       ${eff.length > 400 ? eff.slice(0, 400) + '…' : eff}`);
}
