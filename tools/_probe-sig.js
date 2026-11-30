// 检查指定比赛卡组的非中立卡被几套卡组共享（诊断特征卡为 0 的原因）。
import fs from 'node:fs';

const inDir = new URL('../data/decks/tournament/', import.meta.url);
const files = fs.readdirSync(inDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
const raw = files.map((f) => JSON.parse(fs.readFileSync(new URL(f, inDir), 'utf8')));

const ap = new Map();
for (const d of raw) for (const n of new Set(d.decklist.map((x) => x.name))) ap.set(n, (ap.get(n) ?? 0) + 1);

for (const target of ['AFネメシス', '監獄ビショップ']) {
  const d = raw.find((x) => x.nameJa.startsWith(target));
  if (!d) { console.log(`找不到 ${target}`); continue; }
  console.log(`\n=== ${d.nameJa}  职业=${d.cls}  ${d.decklist.length}种 ===`);
  for (const c of d.decklist.filter((x) => x.cls !== '中立').sort((a, b) => a.cost - b.cost)) {
    console.log(`  ${String(c.cost).padStart(2)}费 ${c.name.padEnd(24)} ×${c.count}  被${ap.get(c.name)}套共享`);
  }
}
