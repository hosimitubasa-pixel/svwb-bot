/**
 * 斩杀窗口探针：200 局面里有几个「这回合有可能打死」。
 *
 * 只读，跑 `inLethalRange` / `maxLethalUpper` / `leaderFaceDamage`，不做 DFS。
 * 目的是先确认「斩杀窗口」在这套牌的对局里到底是常见事件还是稀有事件——
 * 稀有的话，叶值里那两项的收益结构上就有限，不该拿它解释胜率。
 *
 * 用法：node tools/train/tmp_lethal_window.mjs [--file logs/scenes_all_vs39.json] [--margin 0]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { inLethalRange, maxLethalUpper } from '../../src/decide/lethal.js';
import { leaderFaceDamage, enumerateActions } from '../../src/core/legality.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const FILE = arg('file', 'logs/scenes_all_vs39.json');
const MARGIN = Number(arg('margin', 0)) || 0;

const ruleset = await loadRuleset();
const j = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(j) ? j : (j.scenes || j.items || []);
const items = arr.filter((x) => x?.state);
console.log(`局面 ${items.length}（${FILE}）margin=${MARGIN}`);

let win = 0;
let noAct = 0;
const byTurn = new Map();
const hit = [];
for (const it of items) {
  const st = it.state;
  const hp = Number(st?.opponent?.health ?? 0) || 0;
  let acts = 0;
  try { acts = enumerateActions(st, ruleset).length; } catch { acts = -1; }
  if (acts === 0) noAct += 1;
  const up = maxLethalUpper(st, ruleset);
  const inW = inLethalRange(st, ruleset, MARGIN);
  const face0 = leaderFaceDamage(st);
  const turn = Number(st?.turn ?? it?.turn ?? -1);
  const b = byTurn.get(turn) ?? { n: 0, w: 0 };
  b.n += 1;
  if (inW) {
    win += 1;
    b.w += 1;
    hit.push({ id: it.id, turn, hp, up, face0, acts, pp: Number(st?.me?.resource ?? 0) });
  }
  byTurn.set(turn, b);
}
console.log(`进窗口 ${win} / ${items.length} = ${((win / items.length) * 100).toFixed(1)}%`);
console.log('按回合：' + [...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([t, b]) => `t${t}:${b.w}/${b.n}`).join(' '));
console.log(`无可行动作的局面 ${noAct}`);
hit.sort((a, b) => a.hp - b.hp);
console.log('\n进窗口局面（前 25，按敌方血量升序）:');
for (const h of hit.slice(0, 25)) {
  console.log(`  ${String(h.id).padEnd(16)} t${h.turn} 敌血 ${String(h.hp).padStart(2)} 上界 ${String(h.up).padStart(3)} 场面打脸 ${String(h.face0).padStart(2)} pp ${h.pp} 动作 ${h.acts}`);
}
const gaps = hit.map((h) => h.hp - h.up).sort((a, b) => a - b);
if (gaps.length) {
  console.log(`\n敌方血量 - 上界 分布：min ${gaps[0]} / p50 ${gaps[Math.floor(gaps.length / 2)]} / max ${gaps[gaps.length - 1]}`);
}
