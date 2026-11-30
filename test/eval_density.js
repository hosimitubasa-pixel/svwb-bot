// 决策密度评估：每局到底有多少个决策点、每回合枚举出多少候选。
// 用来回答「每局 23 个决策是否正常」——按动作类型和回合分解，而不是只看总数。

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { buildCandidates } from '../src/decide/heuristic.js';

const argv = process.argv.slice(2);
const N = Number(argv.includes('--n') ? argv[argv.indexOf('--n') + 1] : 60);
// --deck <n>：双方都用 decks[n] / decks[n+1]，用来定点观察某套卡组（例如带【融合】的那套）。
// 「每职业第一套」的组织方式覆盖不到融合（98 套里只有 3 套带融合卡），定点比随机更能看出动作空间变化。
const DECK_AT = argv.includes('--deck') ? Number(argv[argv.indexOf('--deck') + 1]) : null;

console.warn = () => {};

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool =
  DECK_AT === null
    ? [...byClass.values()]
    : [deckLib.decks[DECK_AT % deckLib.decks.length], deckLib.decks[(DECK_AT + 1) % deckLib.decks.length]];

const actByType = new Map();
const rawByType = new Map(); // enumerateActions 的原始类型分布（不受评分排序影响）
const candHist = new Map(); // 候选数 → 出现次数
const turnActs = []; // 每回合我方动作数
const oppNotes = [];
const lens = [];
let myTurnsTotal = 0;
let games = 0;

const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);

for (let gi = 0; gi < N; gi += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [pool[gi % pool.length], pool[(gi * 3 + 1) % pool.length]],
    seed: gi + 1,
    gameId: `dense-${gi}`,
  });

  let turns = 0;
  while (!ad.isOver() && turns < 40) {
    turns += 1;
    let actsThisTurn = 0;
    for (let k = 0; k < 10; k += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const cands = buildCandidates(st, ruleset);
      inc(candHist, Math.min(cands.length, 20));
      for (const a of enumerateActions(st, ruleset)) inc(rawByType, a.type);

      const nonEnd = cands.filter((c) => c.action.type !== 'END_TURN');
      if (nonEnd.length === 0) break;
      const pick = nonEnd[0];
      const r = await ad.doAction(pick.action);
      if (!r.ok) break;
      inc(actByType, pick.action.type);
      actsThisTurn += 1;
    }
    turnActs.push(actsThisTurn);
    if (ad.isOver()) break;
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r.ok) break;
    if (typeof r.note === 'string') oppNotes.push(r.note);
  }

  myTurnsTotal += turns;
  games += 1;
  const res = ad.result();
  if (res) lens.push(res.turns?.me ?? turns);
}

const sum = (a) => a.reduce((x, y) => x + y, 0);
const mean = (a) => (a.length ? sum(a) / a.length : 0);
const pctl = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

console.log('\n=== 决策密度 ===');
console.log(`  局数                  ${games}`);
console.log(`  我方回合/局           ${(myTurnsTotal / games).toFixed(1)}`);
console.log(`  我方动作/局           ${(sum(turnActs) / games).toFixed(1)}`);
console.log(`  我方动作/回合         ${mean(turnActs).toFixed(2)}`);
console.log(`  入场时 raw 动作数/回合 ${(mean(turnActs) + 0).toFixed(2)}  (含 END_TURN 则 +1)`);

console.log('\n--- 我方动作类型分布（实际执行的）---');
const totalActs = sum([...actByType.values()]);
[...actByType.entries()]
  .sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => console.log(`  ${String(k).padEnd(16)} ${String(v).padStart(5)}  ${((v / totalActs) * 100).toFixed(1)}%`));

console.log('\n--- 枚举原始类型分布（含未被选中的）---');
const totalRaw = sum([...rawByType.values()]);
[...rawByType.entries()]
  .sort((a, b) => b[1] - a[1])
  .forEach(([k, v]) => console.log(`  ${String(k).padEnd(16)} ${String(v).padStart(5)}  ${((v / totalRaw) * 100).toFixed(1)}%`));

console.log('\n--- 每回合候选数分布（buildCandidates 后，含 END_TURN）---');
[...candHist.entries()]
  .sort((a, b) => a[0] - b[0])
  .forEach(([k, v]) => console.log(`  ${String(k).padStart(2)} 个  ${String(v).padStart(5)} 次  ${((v / sum([...candHist.values()])) * 100).toFixed(1)}%`));

console.log('\n--- 每回合我方动作数分布 ---');
console.log(`  min ${Math.min(...turnActs)}  p25 ${pctl(turnActs, 25)}  median ${pctl(turnActs, 50)}  p75 ${pctl(turnActs, 75)}  p90 ${pctl(turnActs, 90)}  max ${Math.max(...turnActs)}`);

console.log('\n--- 对手回合内部动作数（mock-game 简化 AI）---');
const oppN = oppNotes.map((s) => Number((s.match(/(\d+)/) ?? [0, 0])[1])).filter((x) => x > 0);
if (oppN.length) {
  console.log(`  样本 ${oppN.length}  mean ${mean(oppN).toFixed(2)}  median ${pctl(oppN, 50)}  max ${Math.max(...oppN)}`);
  const hist = new Map();
  for (const n of oppN) inc(hist, Math.min(n, 10));
  [...hist.entries()].sort((a, b) => a[0] - b[0]).forEach(([k, v]) => console.log(`    ${k} 个动作: ${v} 次`));
} else {
  console.log('  （未捕获）');
}
