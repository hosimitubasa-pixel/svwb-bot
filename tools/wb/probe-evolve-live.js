// 探针：真引擎（mock-game）里【进化时】效果到底有没有被执行。
//
// 只看提取器产物会自欺——卡片带 onEvolve 字段，不等于对局里跑到了结算分支。
// 这里跑 N 局 selfplay，统计 EVOLVE 动作数与 EVOLVE_EFFECT 事件数：
// 后者是 resolveEvolveOps 真正落地时才写的事件。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const pool = (deckLib.decks ?? deckLib).slice(0, 24);

const N = Number(process.argv[2] ?? 60);
let evolves = 0;
let evoEffects = 0;
let plays = 0;
let dmgToLeader = 0;
let dmgToUnit = 0;
const hitsByCard = new Map();

function rngFrom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

for (let gi = 0; gi < N; gi += 1) {
  const rng = rngFrom(gi * 7919 + 13);
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [pool[gi % pool.length], pool[(gi * 3 + 1) % pool.length]],
    seed: gi + 1,
    gameId: `evo-probe-${gi}`,
  });

  let turns = 0;
  while (!ad.isOver() && turns < 40) {
    turns += 1;
    // events 是「本回合增量」，END_TURN 时被清空（mock-game 里 g.events = []），
    // 所以游标必须每回合归零，跨回合沿用会永远读不到新事件。
    let seen = 0;
    for (let k = 0; k < 8; k += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const all = enumerateActions(st, ruleset).filter((x) => x.type !== 'END_TURN');
      if (!all.length) break;

      // events 是累积的，用 seen 游标只读新增部分
      for (let i = seen; i < st.events.length; i += 1) {
        const e = st.events[i];
        if (e.kind === 'EVOLVE_EFFECT') {
          evoEffects += 1;
          hitsByCard.set(e.unit, (hitsByCard.get(e.unit) ?? 0) + 1);
        }
        if (e.kind === 'DAMAGE') {
          if (e.to === 'leader') dmgToLeader += e.amount ?? 0;
          else dmgToUnit += e.amount ?? 0;
        }
      }
      seen = st.events.length;

      const pick = all[Math.floor(rng() * all.length)];
      if (pick.type === 'EVOLVE') evolves += 1;
      if (pick.type === 'PLAY_CARD') plays += 1;
      const r = await ad.doAction(pick);
      if (!r.ok) break;
    }
    if (ad.isOver()) break;
    await ad.doAction({ type: 'END_TURN' });
  }
}

console.log(`局数 ${N} | PLAY_CARD ${plays} | EVOLVE ${evolves} | EVOLVE_EFFECT ${evoEffects}`);
console.log(
  `进化学里带回可结算进化时效果的比例 ${(evoEffects / Math.max(1, evolves) * 100).toFixed(1)}%`,
);
console.log('--- 触发最多的卡 ---');
for (const [name, n] of [...hitsByCard].sort((x, y) => y[1] - x[1]).slice(0, 10)) {
  console.log(`  ${name}  ${n} 次`);
}
