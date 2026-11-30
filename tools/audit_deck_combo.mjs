// deck 130 里「能凑 combo 的牌」与「过牌」的实际分布，用于判断「先过牌」是否可行。
// 注意：data/decks/*.json 的 cards[] 只带 nameJa/count，不带卡号 ⇒ 必须按 nameJa 关联卡库。
import { loadDecks } from '../src/knowledge/decks.js';
import fs from 'node:fs';

const decks = await loadDecks();
const list = decks.decks ?? decks;
const d130 = list[130];
console.log('牌组:', d130.name, '|', d130.nameJa, '|', d130.class, d130.archetype ?? '');

const j = JSON.parse(fs.readFileSync('data/cards/sv-cards.json', 'utf8'));
const arr = Array.isArray(j) ? j : j.cards;
const byJa = new Map();
for (const c of arr) if (c.nameJa) { if (!byJa.has(c.nameJa)) byJa.set(c.nameJa, []); byJa.get(c.nameJa).push(c); }

function collectComboOps(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) collectComboOps(x, out); return out; }
  if (node.name === 'combo' && Number.isFinite(Number(node.amount))) out.push(Number(node.amount));
  for (const v of Object.values(node)) collectComboOps(v, out);
  return out;
}
function collectTokens(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const x of node) collectTokens(x, out); return out; }
  if (node.cardId) out.push({ id: String(node.cardId), count: Number(node.count ?? 1) });
  for (const v of Object.values(node)) collectTokens(v, out);
  return out;
}

const byId = new Map(arr.map((c) => [String(c.id), c]));
console.log('\ncost | x张 | 卡名 | combo供给/张 | token | 抽牌门控');
console.log('-'.repeat(100));
let totalCombo = 0, totalCheapCombo = 0;
for (const ent of d130.cards) {
  const cands = byJa.get(ent.nameJa) ?? [];
  const c = cands[0];
  if (!c) { console.log(`  ?  | ${ent.count} | ${ent.nameJa} | NOT IN LIBRARY`); continue; }
  const ops = collectComboOps(c.effects ?? {}).reduce((s, x) => s + x, 0);
  const toks = collectTokens(c.effects ?? {});
  const tokTxt = toks.length ? toks.map((t) => `${byId.get(t.id)?.nameJa ?? t.id}x${t.count}`).join(' ') : '-';
  const effS = JSON.stringify(c.effects ?? {});
  const gates = effS.match(/"gate":\{[^}]*"combo"[^}]*\}/g) ?? [];
  const specs = effS.match(/"countSpec":\{[^}]*"combo"[^}]*\}/g) ?? [];
  const drawTxt = effS.includes('"draw"')
    ? `抽牌 ${[...gates, ...specs].join(' ') || '（无条件）'}`
    : '-';
  const gain = 1 + ops + toks.reduce((s, t) => s + t.count, 0);
  totalCombo += gain * ent.count;
  if (Number(c.cost) <= 3) totalCheapCombo += gain * ent.count;
  console.log(`${String(c.cost).padStart(4)} | ${String(ent.count).padStart(3)} | ${c.nameJa} | ${gain} | ${tokTxt} | ${drawTxt}`);
}
console.log(`\n全场 combo 供给（含 token 自身）= ${totalCombo}；其中 ≤3 费部分 = ${totalCheapCombo}`);
