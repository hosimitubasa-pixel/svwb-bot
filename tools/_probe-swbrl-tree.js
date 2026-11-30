// 列出 SWB-RL 仓库中 swb/ 包与顶层文件的结构，决定按需下载哪些。
import fs from 'node:fs';

const tree = JSON.parse(
  fs.readFileSync(new URL('../data/cards/raw/swb-rl/tree.json', import.meta.url), 'utf8'),
);
const files = tree.filter((t) => t.type === 'blob');
const kb = (arr) => (arr.reduce((s, f) => s + (f.size || 0), 0) / 1024).toFixed(0);

console.log('顶层目录：');
const dirs = {};
for (const f of files) {
  const d = f.path.includes('/') ? f.path.split('/')[0] : '(根)';
  (dirs[d] ??= []).push(f);
}
for (const [d, arr] of Object.entries(dirs).sort((a, b) => kb(b[1]) - kb(a[1]))) {
  console.log(`  ${d.padEnd(14)} ${String(arr.length).padStart(5)} 个文件  ${kb(arr).padStart(7)} KB`);
}

const swb = files.filter((f) => f.path.startsWith('swb/'));
console.log(`\nswb/ 包：${swb.length} 个文件，${kb(swb)} KB`);
for (const f of swb.sort((a, b) => a.path.localeCompare(b.path))) {
  console.log(`  ${String(f.size).padStart(8)}  ${f.path}`);
}

console.log('\n根目录文件：');
for (const f of files.filter((f) => !f.path.includes('/')).sort((a, b) => a.path.localeCompare(b.path))) {
  console.log(`  ${String(f.size).padStart(8)}  ${f.path}`);
}

console.log('\ndata/reports 顶层（不含子目录）：');
for (const f of files
  .filter((f) => f.path.startsWith('data/reports/') && f.path.split('/').length === 3)
  .sort((a, b) => a.path.localeCompare(b.path))) {
  console.log(`  ${String(f.size).padStart(8)}  ${f.path}`);
}
