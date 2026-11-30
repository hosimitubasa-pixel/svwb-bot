// 一次性探针：从 `tmp_pairdiff.mjs --out` 的 JSON 里取指定局的逐步骤摘要，
// 用来给输局回放定位「A7 第一处明显走错」的步数 / 帧号（帧 = 步 + 1）。
// 用法：node tools/train/tmp_ke_steps.mjs <json> <k> [前几步]
import { readFileSync } from 'node:fs';

const file = process.argv[2] || 'logs/pairdiff_ke_204.json';
const k = Number(process.argv[3] ?? 58);
const lim = Number(process.argv[4] ?? 14);
const data = JSON.parse(readFileSync(file, 'utf8'));
const games = Array.isArray(data) ? data : (data.games || data.diffs || []);
const g = games.find((x) => Number(x?.k) === k) || games[k];
if (!g) {
  console.log(`没找到 k=${k}；可用 k：${games.map((x) => x?.k).slice(0, 20).join(',')}`);
  process.exit(0);
}
for (const arm of ['a7log', 'a4log', 'a7', 'a4', 'A7', 'A4']) {
  const rep = g[arm];
  if (!Array.isArray(rep)) continue;
  console.log(`=== ${arm} 共 ${rep.length} 步 ===`);
  for (let i = 0; i < Math.min(lim, rep.length); i += 1) {
    const s = rep[i] || {};
    const txt = s.actionText || s.text || s.action || s.line || JSON.stringify(s);
    console.log(`  步 ${i} / 帧 ${i + 1}｜T${s.turn ?? '?'}｜${String(txt).slice(0, 160)}`);
  }
  break;
}
