// 按需下载 SWB-RL 的规则引擎源码、文档与报告（跳过 363 MB 训练数据）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RAW = 'https://raw.githubusercontent.com/jacklee12312/SWB-RL/main/';
const base = new URL('../data/cards/raw/swb-rl/', import.meta.url);
const rootDir = fileURLToPath(new URL('src/', base));

const tree = JSON.parse(fs.readFileSync(new URL('tree.json', base), 'utf8'));
const want = (p) =>
  p.startsWith('swb/') ||
  p.startsWith('docs/') ||
  p.startsWith('scripts/') ||
  p.startsWith('tests/') ||
  p.startsWith('simulator-ui/') ||
  p.startsWith('data/rules/') ||
  p.startsWith('data/audits/') ||
  p.startsWith('data/decks/') ||
  p.startsWith('data/tactical_scenarios/') ||
  ['shadowverse_cards.json', 'README.zh-CN.md', 'README.md', 'AGENTS.md', 'pyproject.toml'].includes(p) ||
  (p.startsWith('data/reports/') && p.endsWith('.md'));

const files = tree.filter((t) => t.type === 'blob' && want(t.path));
console.log(`选中 ${files.length} 个文件，${(files.reduce((s, f) => s + f.size, 0) / 1048576).toFixed(1)} MB`);

let ok = 0;
let fail = 0;
let bytes = 0;
const queue = [...files];
const worker = async () => {
  for (;;) {
    const f = queue.shift();
    if (!f) return;
    try {
      const r = await fetch(RAW + f.path, { headers: { 'user-agent': UA } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      const dest = path.join(rootDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, buf);
      ok += 1;
      bytes += buf.length;
    } catch (e) {
      fail += 1;
      console.log(`  ✗ ${f.path}: ${e.message}`);
    }
  }
};
await Promise.all(Array.from({ length: 6 }, worker));
console.log(`\n完成 ${ok} 个，失败 ${fail} 个，共 ${(bytes / 1048576).toFixed(1)} MB`);
console.log(`落地目录：${rootDir}`);
