// 定位费用字段与官方 manaCurve 不符的卡。
//
// 思路：对每套卡组，官方曲线 O 与本地重算曲线 L 的差 D=O-L 可视为
// 「有若干张卡被本地算成了 c 费、官方算成 c' 费」。
// 若某套卡组里 cost==c 的卡恰好只有一种且张数等于 -D[c]，即可高置信度定位。
// 跨多套卡组投票，得票高的即为真凶。

import fs from 'node:fs';
import { loadCards } from '../src/knowledge/cards.js';

const lib = loadCards();
const raw = JSON.parse(fs.readFileSync(new URL('../data/cards/raw/sv-wb-decks-raw.json', import.meta.url), 'utf8'));

const votes = new Map(); // cardId -> Map("本地c->官方c'", count)
const addVote = (id, from, to) => {
  if (!votes.has(id)) votes.set(id, new Map());
  const m = votes.get(id);
  const k = `${from}->${to}`;
  m.set(k, (m.get(k) ?? 0) + 1);
};

let resolved = 0;
let unresolved = 0;

for (const d of raw.decks) {
  const official = d.manaCurve ?? {};
  const local = {};
  for (const [id, n] of Object.entries(d.deckCardNum)) {
    const c = lib.byId(id);
    if (c) local[c.cost] = (local[c.cost] ?? 0) + n;
  }
  const costs = new Set([...Object.keys(official), ...Object.keys(local)].map(Number));
  const D = {};
  let any = false;
  for (const c of costs) {
    const diff = (official[c] ?? 0) - (local[c] ?? 0);
    if (diff !== 0) { D[c] = diff; any = true; }
  }
  if (!any) continue;

  // 本地多算的费用（D<0）与官方多算的费用（D>0）配对
  const negs = Object.entries(D).filter(([, v]) => v < 0).map(([c, v]) => [Number(c), -v]);
  const poss = Object.entries(D).filter(([, v]) => v > 0).map(([c, v]) => [Number(c), v]);

  // 逐个负项找唯一候选
  let ok = true;
  for (const [c, n] of negs) {
    const cands = Object.entries(d.deckCardNum)
      .map(([id, cnt]) => [id, cnt, lib.byId(id)])
      .filter(([, , card]) => card && card.cost === c);
    const total = cands.reduce((s, [, cnt]) => s + cnt, 0);
    if (cands.length !== 1 || total !== n) { ok = false; break; }
    // 官方把这张卡算到哪个费用？取张数匹配的正项
    const target = poss.find(([, pn]) => pn === n);
    if (!target) { ok = false; break; }
    addVote(cands[0][0], c, target[0]);
  }
  if (ok) resolved++;
  else unresolved++;
}

console.log(`可唯一定位的卡组 ${resolved} 套，不能唯一确定 ${unresolved} 套\n`);
console.log('得票最高的嫌疑卡：');
const ranked = [...votes].sort((a, b) => {
  const sa = [...a[1].values()].reduce((x, y) => x + y, 0);
  const sb = [...b[1].values()].reduce((x, y) => x + y, 0);
  return sb - sa;
});
for (const [id, m] of ranked.slice(0, 20)) {
  const c = lib.byId(id);
  const detail = [...m].map(([k, v]) => `${k}(${v}票)`).join(' ');
  console.log(`  ${String(c?.name ?? '?').padEnd(24)} ${id}  本地${c?.cost}费  ${detail}`);
}
if (ranked.length === 0) console.log('  （无可唯一定位的案例——差异可能源于多张卡同时不符）');
