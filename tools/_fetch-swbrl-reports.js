// 下载 SWB-RL 里体量适中的 self-play / 对局记录报告，用于评估能否作为原始经验来源。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const RAW = 'https://raw.githubusercontent.com/jacklee12312/SWB-RL/main/';
const base = new URL('../data/cards/raw/swb-rl/', import.meta.url);
const rootDir = fileURLToPath(new URL('src/', base));

const targets = [
  'data/reports/official_self_play_acceptance.json',
  'data/reports/evolve_haven_vector_rollout.json',
  'data/reports/international_qr_forest_vector_rollout.json',
  'data/reports/rl_environment_benchmark_v4_1.json',
  'data/reports/ppo_evolve_haven_100k_vs_random_500.json',
  'data/reports/ppo_evolve_haven_baseline_500.json',
  'data/reports/ppo_evolve_haven_100k_vs_1k_500.json',
  'data/reports/card_bug_audit/repros/SWB-CARD-0008.json',
];

for (const t of targets) {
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
    console.log(`✓ ${(buf.length / 1024).toFixed(0).padStart(6)} KB  ${t}`);
  } catch (e) {
    console.log(`✗ ${t}: ${e.message}`);
  }
}
