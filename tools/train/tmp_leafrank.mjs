// 叶值定标实验：对每个「本回合能清场却留了怪」的场景，用**生产的叶值函数**
// （positionValue + λ·V，与 decideRollout 同一套 opts）枚举该回合所有可达终局面，
// 然后回答一个问题：
//
//   叶值是把「清场终局面」排在第一位，还是宁可留场攻去换别的东西？
//
// 判据：`gap = value - clearBest`
//   gap <= 0  ⇒ 清场局面本来就是叶值最优 ⇒ 漏解是**执行层**没走到（搜索/续线问题）
//   gap  > 0  ⇒ 叶值明确认为「多留敌方场攻更值钱」⇒ 漏解是**评估层**判错，gap 就是定价
//
// 用法：
//   node tools/train/tmp_leafrank.mjs --file logs/scenes_vs39.json --limit 40
import { readFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildDeployOpts, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { applyActionLocally } from '../../src/core/legality.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const FILE = arg('file', 'logs/scenes_vs39.json');
const LIMIT = Number(arg('limit', 40));
const CAP = Number(arg('node-cap', 20000));
// `--no-v` ⇒ 只用 Φ（positionValue），把 λ·V 的贡献单独摘出来看。
const NO_V = process.argv.includes('--no-v');
// `--penalty w` ⇒ 临时给终局残留场攻加线性罚项，看要多大才能把清场项翻到第一。
const PENALTY = Number(arg('penalty', 0));
// `--gapmin τ` ⇒ 罚项只在「回合起点 threatAtk - myBoardAtk ≥ τ」时才开（条件罚）。
// `--must-clear` ⇒ 再加一层 assessThreat 的 mustClear 要求。
const GAPMIN = Number(arg('gapmin', 0));
const MUST_CLEAR = process.argv.includes('--must-clear');

const lib = loadDecks();
const ruleset = await loadRuleset();
const fixture = JSON.parse(readFileSync(FILE, 'utf8'));
const deck = lib.decks[Number(fixture.deck ?? 142)];

let baseOpts;
try {
  baseOpts = buildDeployOpts(deck, loadDeployModel(Number(fixture.deck ?? 142)).model);
} catch {
  baseOpts = buildDeployOpts(deck, null, { lambda: 0 });
}
const prodFn = baseOpts.valueFn ?? ((s) => positionValue(s, {}));
const valueFn = NO_V ? (s) => positionValue(s, {}) : prodFn;

const scenes = (fixture.scenes ?? []).slice(0, LIMIT);
console.log(`fixture ${FILE}｜deck ${fixture.deck}｜${NO_V ? '仅 Φ（无 λV）' : '生产叶值（Φ + λV）'}｜penalty=${PENALTY}｜gapmin=${GAPMIN}${MUST_CLEAR ? ' +mustClear' : ''}｜nodeCap=${CAP}`);
console.log(`场景数 ${scenes.length}\n`);

let bad = 0;
let exec = 0;
let truncated = 0;
let pickedLeft = 0;
let pickedN = 0;
let gateOn = 0;
const sumAtk = (b) => (Array.isArray(b) ? b : []).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const gaps = [];
const rows = [];

for (const sc of scenes) {
  const res = enumerateTurnEnds(sc.state, ruleset, {
    valueFn,
    threatWeight: 0,
    nodeCap: CAP,
    maxMoves: 20,
    dedupe: 1,
    trackClear: 1,
    ...(PENALTY ? { oppBoardAtkPenalty: PENALTY } : {}),
    ...(PENALTY && (GAPMIN > 0 || MUST_CLEAR) ? { penaltyGapMin: GAPMIN, ...(MUST_CLEAR ? { penaltyOnMustClear: 1 } : {}) } : {}),
  });
  if (!res.exact) {
    truncated += 1;
    continue;
  }
  if (res.penaltyGateOn) gateOn += 1;
  const value = res.value;
  const clearBest = res.clearBest ?? -Infinity;
  const gap = value - clearBest;
  gaps.push(gap);
  if (gap > 0.001) bad += 1;
  else exec += 1;
  // 把选中的终局面（bestMoves 是整条首步序列，不是单个动作）重放出来，
  // 才知道「这个叶值配置真按下去时，回合末到底留了多少场攻」。
  let pickedAtk = null;
  try {
    let cur = sc.state;
    for (const a of res.moves ?? []) {
      cur = applyActionLocally(cur, a, ruleset);
      if (!cur) break;
    }
    pickedAtk = sumAtk(cur?.opponent?.board);
  } catch {
    pickedAtk = null;
  }
  rows.push({ id: sc.id, turn: sc.turn, clearAtk: res.clearAtk, gap, ends: res.ends, pickedAtk });
  if (pickedAtk != null && res.clearAtk != null && pickedAtk > res.clearAtk) pickedLeft += 1;
  if (pickedAtk != null) pickedN += 1;
}

rows.sort((a, b) => b.gap - a.gap);
for (const r of rows.slice(0, 20)) {
  console.log(`  ${r.id.padEnd(22)} t${String(r.turn).padStart(2)}  可清到 ${String(r.clearAtk).padStart(2)}  终局面 ${String(r.ends).padStart(4)}  gap=${r.gap.toFixed(2).padStart(9)}`);
}
if (rows.length > 20) {
  const rest = rows.slice(20);
  const avg = rest.reduce((s, r) => s + r.gap, 0) / rest.length;
  console.log(`  …其余 ${rest.length} 个，平均 gap=${avg.toFixed(2)}`);
}

const n = gaps.length;
const mean = n ? gaps.reduce((s, g) => s + g, 0) / n : 0;
const pos = gaps.filter((g) => g > 0.001);
console.log(`\n可判定 ${n}｜截断 ${truncated}`);
console.log(`  叶值已把清场排在最优：${exec}（${n ? ((exec / n) * 100).toFixed(1) : 0}%）⇒ 漏解属执行层`);
console.log(`  叶值认为留场攻更值钱：${bad}（${n ? ((bad / n) * 100).toFixed(1) : 0}%）⇒ 漏解属评估层`);
console.log(`  gap 平均 ${mean.toFixed(2)}｜正 gap 平均 ${pos.length ? (pos.reduce((s, g) => s + g, 0) / pos.length).toFixed(2) : '—'}｜最大 ${n ? Math.max(...gaps).toFixed(1) : '—'}`);
if (pickedN) {
  console.log(`\n【按此叶值真按下去】${pickedN} 个场景，回合末残留仍高于可达最小值的：${pickedLeft}（${((pickedLeft / pickedN) * 100).toFixed(1)}%）`);
}
if (PENALTY && (GAPMIN > 0 || MUST_CLEAR)) {
  console.log(`【门控】条件罚真正生效的场景：${gateOn}/${n}（${n ? ((gateOn / n) * 100).toFixed(1) : 0}%）`);
}
