// 模拟器吞吐基准：mock-game 全对局，分阶段计时。
// 用途：回答「每秒能跑多少局」，并给出 RL 数据生成的时间下限。
//
// 注意口径：这里的策略是「随机合法动作」，代表模拟器的裸吞吐上限。
// 真实 RL 自对弈会在每个动作上叠加 policy forward / MCTS，那部分算力另计。

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { buildCandidates } from '../src/decide/heuristic.js';
import { prepareTurn } from '../src/loop/prepare.js';

const argv = process.argv.slice(2);
const N = Number(argv.includes('--n') ? argv[argv.indexOf('--n') + 1] : 100);
const MAX_ACTS = Number(argv.includes('--acts') ? argv[argv.indexOf('--acts') + 1] : 8);
// random    只枚举+随机选：模拟器裸吞吐上限
// heuristic 候选枚举+浅模拟+打分（不含卡组推断与渲染）
// prepare   完整决策前半段：卡组推断 + 克制 + 候选 + prompt 渲染
const POLICY = argv.includes('--policy') ? argv[argv.indexOf('--policy') + 1] : 'random';

// 卡组/卡库不匹配的告警会按局刷屏，把 warn 吞掉但留计数
const warns = [];
const origWarn = console.warn;
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const loadMs = performance.now() - t0;

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool = [...byClass.values()];

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const acc = { read: 0, enum: 0, act: 0, games: 0, acts: 0, turns: 0, wins: 0, losses: 0, draws: 0 };
const allT0 = performance.now();

for (let gi = 0; gi < N; gi += 1) {
  const rng = makeRng(gi * 7919 + 13);
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [pool[gi % pool.length], pool[(gi * 3 + 1) % pool.length]],
    seed: gi + 1,
    gameId: `bench-${gi}`,
  });

  let turns = 0;
  let acts = 0;
  while (!ad.isOver() && turns < 40) {
    turns += 1;
    for (let k = 0; k < MAX_ACTS; k += 1) {
      if (ad.isOver()) break;
      let t = performance.now();
      const st = await ad.readState();
      acc.read += performance.now() - t;

      t = performance.now();
      let pick;
      if (POLICY === 'random') {
        const all = enumerateActions(st, ruleset);
        const nonEnd = all.filter((x) => x.type !== 'END_TURN');
        if (nonEnd.length === 0) break;
        pick = nonEnd[Math.floor(rng() * nonEnd.length)];
      } else {
        const cands =
          POLICY === 'prepare' ? prepareTurn(st, ruleset, null).candidates : buildCandidates(st, ruleset);
        const nonEnd = cands.filter((c) => c.action.type !== 'END_TURN');
        if (nonEnd.length === 0) break;
        pick = nonEnd[0].action; // buildCandidates 已按 score 降序
      }
      acc.enum += performance.now() - t;

      t = performance.now();
      const r = await ad.doAction(pick);
      acc.act += performance.now() - t;
      acts += 1;
      if (!r.ok) break;
    }
    if (ad.isOver()) break;
    const t = performance.now();
    const r = await ad.doAction({ type: 'END_TURN' });
    acc.act += performance.now() - t;
    if (!r.ok) break;
  }

  acc.games += 1;
  acc.acts += acts;
  acc.turns += turns;
  const res = ad.result();
  if (res?.winner === 'draw') acc.draws += 1;
  else if (res?.winner === 'me') acc.wins += 1;
  else if (res?.winner === 'opponent') acc.losses += 1;
}

const wallMs = performance.now() - allT0;
console.warn = origWarn;

const gps = acc.games / (wallMs / 1000);
const line = (k, v) => `${k.padEnd(22)} ${v}`;
console.log('\n=== mock-game 吞吐基准 ===');
console.log(line('策略', POLICY));
console.log(line('局数', acc.games));
console.log(line('墙钟', `${(wallMs / 1000).toFixed(2)} s`));
console.log(line('加载 ruleset/cards', `${loadMs.toFixed(0)} ms`));
console.log(line('局/秒', gps.toFixed(2)));
console.log(line('ms/局', (wallMs / acc.games).toFixed(1)));
console.log(line('ms/动作', (wallMs / acc.acts).toFixed(3)));
console.log(line('ms/回合', (wallMs / acc.turns).toFixed(2)));
console.log(line('平均动作/局', (acc.acts / acc.games).toFixed(1)));
console.log(line('平均回合/局', (acc.turns / acc.games).toFixed(1)));
console.log('\n--- 时间分布 ---');
const pct = (v) => `${(v / 1000).toFixed(2)} s (${((v / wallMs) * 100).toFixed(1)}%)`;
console.log(line('readState', pct(acc.read)));
console.log(line('enumerateActions', pct(acc.enum)));
console.log(line('doAction(含对手)', pct(acc.act)));
console.log(line('未计入(建局等)', `${((wallMs - acc.read - acc.enum - acc.act) / 1000).toFixed(2)} s`));
console.log(`\n--- 结果分布（策略 ${POLICY}，仅作健全性检查）---`);
console.log(line('我胜/我负/平', `${acc.wins}/${acc.losses}/${acc.draws}`));
console.log(line('卡组告警条数', warns.length));
