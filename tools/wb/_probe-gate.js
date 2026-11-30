// 探针：按权重统计「门槛条件」卡（连击_N / 土之秘术_N / 觉醒 / 复仇 …），
// 看把 gate 建起来能真实覆盖多少权重。数字全部来自实跑。
import { loadCards } from '../../src/knowledge/cards.js';
import fs from 'node:fs';
import path from 'node:path';

const lib = await loadCards();
const byName = new Map(lib.cards.map((c) => [c.name, c]));

const dir = 'data/decks';
const index = JSON.parse(fs.readFileSync(path.join(dir, '_index.json'), 'utf8'));
const weight = new Map();
for (const meta of index) {
  const file = path.join(dir, meta.file);
  if (!fs.existsSync(file)) continue;
  const deck = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const it of deck.cards ?? []) {
    weight.set(it.name, (weight.get(it.name) ?? 0) + Number(meta.prior) * Number(it.count));
  }
}

const gates = [
  [/【连击_(\d+)】/g, 'combo'],
  [/【土之秘术_(\d+)】/g, 'earthRite'],
  [/【唤灵_(\d+)】/g, 'necromancy'],
  [/【觉醒】/g, 'awaken'],
  [/【复仇】/g, 'vengeance'],
  [/【狂乱】/g, 'fury'],
  [/【真伪的逆转】/g, 'reversal'],
];

const rows = [];
for (const [name, w] of weight) {
  const c = byName.get(name);
  if (!c) continue;
  const text = c.text ?? '';
  const hits = [];
  for (const [re, tag] of gates) {
    const m = [...text.matchAll(re)].map((x) => ({ tag, n: Number(x[1] ?? 0) }));
    hits.push(...m);
  }
  if (hits.length === 0) continue;
  rows.push({
    name,
    w,
    covered: Boolean(c.effects && Object.keys(c.effects).length),
    gates: [...new Set(hits.map((h) => `${h.tag}${h.n ? `_${h.n}` : ''}`))].join('+'),
    text: text.replace(/\s+/g, ' ').slice(0, 90),
  });
}

rows.sort((a, b) => b.w - a.w);
const sum = (rs) => rs.reduce((a, r) => a + r.w, 0);
const total = [...weight.values()].reduce((a, b) => a + b, 0);

console.log(`加权总权重 ${total.toFixed(3)}，含门槛标记的卡 ${rows.length} 张（权重 ${sum(rows).toFixed(3)}）`);
const byGate = new Map();
for (const r of rows) {
  const k = r.gates;
  const cur = byGate.get(k) ?? { n: 0, w: 0, unc: 0, wu: 0 };
  cur.n += 1;
  cur.w += r.w;
  if (!r.covered) {
    cur.unc += 1;
    cur.wu += r.w;
  }
  byGate.set(k, cur);
}
console.log('\n门槛形态                     卡数   权重    未覆盖  未覆盖权重');
for (const [k, v] of [...byGate].sort((a, b) => b[1].wu - a[1].wu)) {
  console.log(`${k.padEnd(28)} ${String(v.n).padStart(3)}  ${v.w.toFixed(3).padStart(6)}  ${String(v.unc).padStart(4)}  ${v.wu.toFixed(3).padStart(7)}`);
}

console.log('\n--- 未覆盖的 Top 15 ---');
for (const r of rows.filter((x) => !x.covered).slice(0, 15)) {
  console.log(`${r.w.toFixed(3).padStart(6)}  [${r.gates}] ${r.name}\n        ${r.text}`);
}
