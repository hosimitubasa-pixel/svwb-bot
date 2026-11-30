// 查 SWB-RL 里上一轮漏下的目录（尤其 data/rules/ 卡牌规则）。
import fs from 'node:fs';

const tree = JSON.parse(
  fs.readFileSync(new URL('../data/cards/raw/swb-rl/tree.json', import.meta.url), 'utf8'),
);
const files = tree.filter((t) => t.type === 'blob');
const kb = (a) => (a.reduce((s, f) => s + f.size, 0) / 1024).toFixed(0);

for (const pref of ['data/reports/card_bug_audit/', 'data/rules/', 'data/audits/', 'releases/']) {
  const arr = files.filter((f) => f.path.startsWith(pref));
  console.log(`\n=== ${pref}  ${arr.length} 文件  ${kb(arr)} KB ===`);
  for (const f of arr.sort((a, b) => b.size - a.size).slice(0, 30)) {
    console.log(`  ${String(f.size).padStart(8)}  ${f.path}`);
  }
}

console.log('\n=== data/ 下所有二级目录 ===');
const dirs = {};
for (const f of files.filter((f) => f.path.startsWith('data/'))) {
  const d = f.path.split('/').slice(0, 2).join('/');
  (dirs[d] ??= []).push(f);
}
for (const [d, arr] of Object.entries(dirs).sort((a, b) => kb(b[1]) - kb(a[1]))) {
  console.log(`  ${d.padEnd(28)} ${String(arr.length).padStart(5)} 文件  ${kb(arr).padStart(7)} KB`);
}
