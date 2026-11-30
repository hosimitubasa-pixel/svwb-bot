// 列出卡组池：index / 职业 / 名称 / 张数，用于挑选对位对手。
import { loadDecks } from '../../src/knowledge/decks.js';

const { decks: pool } = loadDecks();
const rows = pool.map((d, i) => {
  const tot = (d?.cards ?? []).reduce((s, c) => s + (Number(c.count) || 0), 0);
  const cls = String(d?.class ?? d?.cls ?? '?');
  return { i, cls, name: String(d?.name ?? '?'), tot };
});
const want = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n));
const out = want.length ? rows.filter((r) => want.includes(r.i)) : rows;
for (const r of out) console.log(`${r.i}\t${r.cls}\t${r.tot}\t${r.name}`);
