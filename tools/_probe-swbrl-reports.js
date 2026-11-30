// 窥探 SWB-RL 报告结构，判断是否含逐局对战记录（而非仅聚合指标）。
import fs from 'node:fs';

const dir = new URL('../data/cards/raw/swb-rl/src/data/reports/', import.meta.url);

const walk = (o, depth, prefix, maxDepth) => {
  if (depth > maxDepth || o === null || typeof o !== 'object') return;
  if (Array.isArray(o)) {
    console.log(`${prefix}[数组 ${o.length} 项]`);
    if (o.length) walk(o[0], depth + 1, `${prefix}  `, maxDepth);
    return;
  }
  for (const [k, v] of Object.entries(o).slice(0, 30)) {
    if (v === null || typeof v !== 'object') {
      const s = JSON.stringify(v);
      console.log(`${prefix}${k}: ${s && s.length > 90 ? s.slice(0, 90) + '…' : s}`);
    } else {
      console.log(`${prefix}${k}:`);
      walk(v, depth + 1, `${prefix}  `, maxDepth);
    }
  }
};

for (const [rel, depth] of [
  ['card_bug_audit/repros/SWB-CARD-0008.json', 3],
  ['official_self_play_acceptance.json', 2],
  ['evolve_haven_vector_rollout.json', 3],
  ['rl_environment_benchmark_v4_1.json', 2],
]) {
  try {
    const j = JSON.parse(fs.readFileSync(new URL(rel, dir), 'utf8'));
    console.log(`\n===== ${rel} =====`);
    walk(j, 0, '  ', depth);
  } catch (e) {
    console.log(`\n===== ${rel} ===== 读取失败: ${e.message}`);
  }
}
