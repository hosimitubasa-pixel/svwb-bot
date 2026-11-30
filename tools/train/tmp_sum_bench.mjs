// 扫描 logs/bench_*.json，汇总「臂 × 卡组 × 对手」的胜率，找最高。
import { readdirSync, readFileSync } from 'node:fs';

const dir = 'logs';
const files = readdirSync(dir).filter((f) => /^bench_.*\.json$/.test(f));
const rows = [];
for (const f of files) {
  let j;
  try { j = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')); } catch { continue; }
  const sum = Array.isArray(j.summary) ? j.summary : (j.summary ? [j.summary] : []);
  const meta = j.meta ?? j.config ?? {};
  for (const s of sum) {
    if (!s || typeof s.mean !== 'number') continue;
    rows.push({
      file: f.replace(/^bench_|\.json$/g, ''),
      arm: s.arm ?? s.name ?? meta.arm ?? '?',
      deck: meta.deckIndex ?? meta.deck ?? j.deckIndex ?? '?',
      opp: meta.opp ?? j.opp ?? '?',
      games: s.games ?? s.n ?? meta.games ?? '?',
      mean: s.mean,
      se: s.se ?? null,
      turns: s.meanTurns ?? s.turns ?? null,
    });
  }
}
rows.sort((a, b) => b.mean - a.mean);
console.log(`共 ${rows.length} 条臂记录（来自 ${files.length} 个文件）\n`);
console.log('=== 胜率最高的 25 条 ===');
for (const r of rows.slice(0, 25)) {
  const se = r.se == null ? '   —  ' : `±${Number(r.se).toFixed(2)}`;
  const tn = r.turns == null ? '  — ' : Number(r.turns).toFixed(2);
  console.log(`${r.mean.toFixed(2).padStart(6)} ${se.padStart(7)} | 回合 ${tn.padStart(5)} | ${String(r.arm).padEnd(14)} | deck ${String(r.deck).padEnd(4)} | opp ${String(r.opp).padEnd(10)} | ${r.file}`);
}
console.log('\n=== 每个对手口径下的最高 ===');
const best = new Map();
for (const r of rows) {
  const k = String(r.opp);
  if (!best.has(k) || best.get(k).mean < r.mean) best.set(k, r);
}
for (const [k, r] of [...best.entries()].sort((a, b) => b[1].mean - a[1].mean)) {
  console.log(`opp ${k.padEnd(10)} → ${r.mean.toFixed(2)} (${r.arm}, deck ${r.deck}, ${r.file})`);
}
