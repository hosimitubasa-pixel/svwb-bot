// 下载 SWB-RL 的 SQLite 卡牌数据库（脚本运行所需）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RAW = 'https://raw.githubusercontent.com/jacklee12312/SWB-RL/main/';
const rootDir = fileURLToPath(new URL('../data/cards/raw/swb-rl/src/', import.meta.url));

for (const t of ['data/reports/rule_coverage.json']) {
  try {
    const r = await fetch(RAW + t, { headers: { 'user-agent': UA } });
    if (!r.ok) {
      console.log(`✗ HTTP ${r.status}  ${t}`);
      continue;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const dest = path.join(rootDir, t);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    console.log(`✓ ${(buf.length / 1048576).toFixed(2)} MB  ${t}`);
  } catch (e) {
    console.log(`✗ ${t}: ${e.message}`);
  }
}
