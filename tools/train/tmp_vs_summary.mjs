// Summarise logs/tmp_vs_<idx>.json: deck 129 (r12tuned) vs each opponent deck, grouped by class.
import { readdirSync, readFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';

const { decks } = await loadDecks();
const rows = [];
for (const f of readdirSync('logs')) {
  const m = /^tmp_vs_(\d+)\.json$/.exec(f);
  if (!m) continue;
  const idx = Number(m[1]);
  const j = JSON.parse(readFileSync(`logs/${f}`, 'utf8'));
  const s = Array.isArray(j.summary) ? j.summary.find((x) => x.arm === 'r12tuned') : null;
  if (!s) continue;
  rows.push({
    idx,
    cls: String(decks[idx]?.class ?? '?'),
    name: String(decks[idx]?.name ?? j.oppDeckName ?? '?'),
    mean: Number(s.mean ?? 0),
    games: Number(j.games ?? 0) * (Array.isArray(j.seeds) ? j.seeds.length : 1),
    per: Array.isArray(s.perSeed) ? s.perSeed : [],
  });
}

const byCls = new Map();
for (const r of rows) {
  if (!byCls.has(r.cls)) byCls.set(r.cls, []);
  byCls.get(r.cls).push(r);
}

const ORDER = ['精灵', '皇家', '巫师', '龙', '梦魇', '主教', '复仇者'];
const keys = [...byCls.keys()].sort((a, b) => {
  const ia = ORDER.indexOf(a);
  const ib = ORDER.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
});

const pad = (s, n) => {
  const w = [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return String(s) + ' '.repeat(Math.max(0, n - w));
};

console.log('deck 129 証拠ロイヤル(gamewith)  r12tuned  对手 = 各职业卡组 + heur 打法');
console.log(`${pad('职业', 10)} ${pad('卡组', 40)} 胜率    局数  每seed`);
for (const cls of keys) {
  const list = byCls.get(cls).sort((a, b) => b.mean - a.mean);
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i];
    const per = r.per.map((v) => Number(v).toFixed(0)).join('/');
    console.log(
      `${pad(i === 0 ? cls : '', 10)} ${pad(r.name, 40)} ${r.mean.toFixed(2).padStart(6)}  ${String(r.games).padStart(5)}  ${per}`,
    );
  }
  const gm = list.reduce((a, r) => a + r.mean, 0) / list.length;
  const tot = list.reduce((a, r) => a + r.games, 0);
  console.log(`${pad('', 10)} ${pad('— 职业均值', 40)} ${gm.toFixed(2).padStart(6)}  ${String(tot).padStart(5)}`);
  console.log('');
}

const gm = rows.reduce((a, r) => a + r.mean, 0) / Math.max(1, rows.length);
console.log(`全部 ${rows.length} 套 / ${rows.reduce((a, r) => a + r.games, 0)} 局：简单均值 ${gm.toFixed(2)}`);
