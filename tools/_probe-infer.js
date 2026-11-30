// 临时探测：二代卡组的推断是否真的指向正确原型。
import fs from 'node:fs';
import { loadDecks } from '../src/knowledge/decks.js';
import { inferDecks, selectCounterplay } from '../src/knowledge/infer.js';

const lib = loadDecks();
const dir = new URL('../data/decks/', import.meta.url);

// 自识别上界：拿每个原型自己代表卡组的前 8 张当证据
let hit = 0;
let n = 0;
const misses = [];
for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('svwb-'))) {
  const deck = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  const played = deck.decklist.slice(0, 8).map((c) => c.name);
  const inf = inferDecks(
    { turn: 5, opponent: { heroClass: deck.class, hand: null }, playedByOpponent: played, events: [] },
    lib
  );
  n++;
  if (inf.top?.deckId === deck.id) hit++;
  else misses.push(`${deck.id} → ${inf.top?.deckId ?? 'null'} (${(inf.top?.confidence ?? 0).toFixed(2)})`);
}
console.log(`自识别命中 ${hit}/${n} = ${((hit / n) * 100).toFixed(1)}%`);
for (const m of misses.slice(0, 8)) console.log(`  ✗ ${m}`);

// 抽一个看细节
const dragon = JSON.parse(fs.readFileSync(new URL('svwb-龙-01.json', dir), 'utf8'));
const played = dragon.decklist.slice(0, 8).map((c) => c.name);
const inf = inferDecks(
  { turn: 5, opponent: { heroClass: '龙', hand: null }, playedByOpponent: played, events: [] },
  lib
);
console.log(`\n[龙-01 前 8 张] ${played.join(' / ')}`);
for (const c of inf.candidates.slice(0, 5)) {
  console.log(`  ${(c.confidence * 100).toFixed(1)}%  ${c.name}   ${c.evidence.join(' ')}`);
}
const cp = selectCounterplay(inf, lib);
console.log(`  应对(${cp.label}):`);
for (const l of cp.lines) console.log(`    - ${l}`);

// 未识别路径
const unk = inferDecks(
  { turn: 3, opponent: { heroClass: '不存在的职业', hand: null }, playedByOpponent: ['一张谁都不认识的卡'], events: [] },
  lib
);
const cp2 = selectCounterplay(unk, lib);
console.log(`\n[未识别] label=${cp2.label} lines=${cp2.lines.length}`);
for (const l of cp2.lines) console.log(`    - ${l}`);

console.log('\n[signature 重叠]');
const byClass = new Map();
for (const f of fs.readdirSync(dir).filter((x) => x.startsWith('svwb-'))) {
  const d = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8'));
  if (!byClass.has(d.class)) byClass.set(d.class, []);
  byClass.get(d.class).push(d);
}
for (const [cls, decks] of byClass) {
  const cnt = new Map();
  for (const d of decks) for (const s of d.signature) cnt.set(s, (cnt.get(s) ?? 0) + 1);
  const dup = [...cnt].filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]);
  console.log(`${cls}: ${decks.length} 原型 x 5 招牌位，唯一 ${cnt.size}，被多个原型共用 ${dup.length}`);
  for (const [n, c] of dup.slice(0, 4)) console.log(`    ×${c}  ${n}`);
}

// ---- 原型两两相似度：簇划分是否把同一原型切成了两半 ----
console.log('\n[原型两两 Jaccard（presence>=0.5 的卡集，>0.45 视为可能重复）]');
for (const [cls, decks] of byClass) {
  const sets = decks.map((d) => new Set(d.cards.filter((c) => c.presence >= 0.5).map((c) => c.name)));
  const pairs = [];
  for (let i = 0; i < decks.length; i++) {
    for (let j = i + 1; j < decks.length; j++) {
      const a = sets[i];
      const b = sets[j];
      const inter = [...a].filter((x) => b.has(x)).length;
      const uni = new Set([...a, ...b]).size;
      pairs.push([inter / uni, decks[i].id, decks[j].id, a.size, b.size]);
    }
  }
  pairs.sort((x, y) => y[0] - x[0]);
  const top = pairs.slice(0, 3).map((p) => `${p[1]}~${p[2]} ${p[0].toFixed(2)}(${p[3]}/${p[4]})`);
  console.log(`  ${cls}(${sets.map((s) => s.size).join(',')}): ${top.join('  ')}`);
}
