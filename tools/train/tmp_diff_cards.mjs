// 比较 sv-cards.json 与备份：只报 effects / keywords / cost / atk / life 变化的卡。
// 用途：确认补 fx-overrides 后重建，产物里只有预期的那几张卡发生变化。
import fs from 'node:fs';

const NEW = 'data/cards/sv-cards.json';
const OLD = process.argv[2] ?? 'data/cards/sv-cards.json.bak-fx';

function load(p) {
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const arr = Array.isArray(raw) ? raw : (raw.cards ?? []);
  const m = new Map();
  for (const c of arr) m.set(String(c.id), c);
  return m;
}

const a = load(OLD);
const b = load(NEW);

const onlyOld = [...a.keys()].filter((k) => !b.has(k));
const onlyNew = [...b.keys()].filter((k) => !a.has(k));

const FIELDS = ['effects', 'keywords', 'cost', 'atk', 'life', 'text'];
const changed = [];
for (const [id, ca] of a) {
  const cb = b.get(id);
  if (!cb) continue;
  const diffs = [];
  for (const f of FIELDS) {
    const sa = JSON.stringify(ca[f] ?? null);
    const sb = JSON.stringify(cb[f] ?? null);
    if (sa !== sb) diffs.push(f);
  }
  if (diffs.length) changed.push({ id, name: ca.name, diffs });
}

console.log(`旧 ${a.size} 张 / 新 ${b.size} 张`);
console.log(`仅旧有: ${onlyOld.length ? onlyOld.join(',') : '无'}`);
console.log(`仅新有: ${onlyNew.length ? onlyNew.join(',') : '无'}`);
console.log(`字段变化: ${changed.length} 张`);
for (const c of changed) console.log(`  ${c.id} ${c.name}  [${c.diffs.join(',')}]`);

const show = process.argv[3] === 'detail' ? changed.slice(0, 4).map((c) => c.id) : [];
for (const id of show) {
  const tail = (o) => { const s = JSON.stringify(o ?? null); return s.length > 900 ? s.slice(0, 900) + '…' : s; };
  console.log(`\n---- ${id} ${a.get(id)?.name}`);
  console.log(`OLD ${tail(a.get(id)?.effects)}`);
  console.log(`NEW ${tail(b.get(id)?.effects)}`);
}

for (const id of ['11032110', '11034110', '10833310']) {
  const c = b.get(id);
  console.log(`\n== ${id} ${c?.name}`);
  console.log(JSON.stringify(c?.effects ?? null));
}
