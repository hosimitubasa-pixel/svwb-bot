// 把 tmp_replay.mjs 产出的 JSON 快照灌进 replay-template.html，生成可离线双击打开的回放页。
//
// 用法：node tools/train/mkreplay.mjs tmp_replay_130v11.json [输出.html]
// 不给输出名时落 logs/replays/replay_<快照名>.html（回放专用目录，见根目录 AGENTS.md）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve, extname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const src = process.argv[2];
if (!src) {
  console.error('用法: node tools/train/mkreplay.mjs <快照.json> [输出.html]');
  process.exit(1);
}
// 默认落到回放专用目录：logs/replays/replay_<快照名>.html
const stem = basename(src, extname(src)).replace(/^tmp_replay_?/, 'replay_');
const out = process.argv[3] ?? join(ROOT, 'logs/replays', `${stem}.html`);
mkdirSync(dirname(resolve(out)), { recursive: true });

const payload = JSON.parse(readFileSync(resolve(src), 'utf8'));
const tpl = readFileSync(join(here, 'replay-template.html'), 'utf8');

// 内联进 <script> 的 JSON 必须转义 <，否则卡名/文本里出现 </script> 会提前闭合标签。
const json = JSON.stringify(payload).replace(/</g, '\\u003c');
const html = tpl.replace('/*__PAYLOAD__*/null', json);

writeFileSync(resolve(out), html, 'utf8');
const games = Array.isArray(payload.games) ? payload.games.length : 0;
const frames = (payload.games ?? []).reduce((n, g) => n + (g.steps?.length ?? 0), 0);
console.log(`已生成 ${out}：${games} 局 / ${frames} 帧 / ${(html.length / 1024).toFixed(1)} KB`);
