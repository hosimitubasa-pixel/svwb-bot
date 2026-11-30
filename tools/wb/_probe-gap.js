// 探针：把「未提取」的卡按原因分类，给 P2 一个终止判据。
// 目的不是把覆盖率刷到 100%，而是分清「我们漏了」和「按纪律本就该跳过」。
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
const all = Array.isArray(raw) ? raw : raw.cards;
const idx = JSON.parse(readFileSync('data/decks/_index.json', 'utf8'));

// ---- 卡组权重（prior×张数），决定哪张卡值得救
const prior = new Map();
for (const meta of idx) {
  let deck;
  try {
    deck = JSON.parse(readFileSync(`data/decks/${meta.file}`, 'utf8'));
  } catch {
    continue;
  }
  const w = Number(meta.prior ?? 0);
  for (const e of deck.cards ?? []) {
    prior.set(e.name, (prior.get(e.name) ?? 0) + w * Number(e.count ?? 1));
  }
}

const BUCKETS = {
  '纯关键词/无文本': (t) => t.replace(/【[^】]*】/g, '').replace(/\s/g, '').length === 0,
  '吟唱/倒计数': (t) => /【吟唱[_0-9]*】|倒计数/.test(t),
  '谢幕曲': (t) => /【谢幕曲】/.test(t),
  '模式选择': (t) => /【模式】|<ridx=/.test(t),
  '启动': (t) => /【启动】/.test(t),
  '爆能强化': (t) => /【爆能强化/.test(t),
  'X/计数依赖': (t) => /X为|X点|为X/.test(t),
  '条件句': (t) => /若|如果/.test(t),
  '能力文本(非入场曲)': (t) => /回合结束时|攻击时|交战时|进入战场时/.test(t),
};

const rows = [];
for (const [name, w] of prior.entries()) {
  const cards = all.filter((c) => c.name === name);
  if (cards.length === 0) continue;
  const covered = cards.some((c) => c.effects && Object.keys(c.effects).length > 0);
  if (covered) continue;
  const text = cards.map((c) => String(c.text ?? '')).join('\n');
  let bucket = '未能归类（值得检查）';
  for (const [label, test] of Object.entries(BUCKETS)) {
    if (test(text)) { bucket = label; break; }
  }
  rows.push({ name, w, bucket, text: text.slice(0, 70) });
}

const byBucket = new Map();
for (const r of rows) {
  const e = byBucket.get(r.bucket) ?? { n: 0, w: 0 };
  e.n += 1; e.w += r.w;
  byBucket.set(r.bucket, e);
}

console.log(`未覆盖卡名 ${rows.length} 个\n`);
console.log('原因                    卡数   权重和');
for (const [label, e] of [...byBucket.entries()].sort((a, b) => b[1].w - a[1].w)) {
  console.log(`${label.padEnd(22)} ${String(e.n).padStart(4)}  ${e.w.toFixed(3).padStart(6)}`);
}

const worth = rows.filter((r) => r.bucket === '未能归类（值得检查）').sort((a, b) => b.w - a.w);
console.log(`\n--- 值得检查 Top 12（权重降序）---`);
for (const r of worth.slice(0, 12)) console.log(`  ${r.w.toFixed(3)}  ${r.name} | ${r.text}`);
