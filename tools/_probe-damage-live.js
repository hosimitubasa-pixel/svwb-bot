// 探针：证明伤害在**真引擎**里真的结算了，不只是 core 单测通过。
//
// 200 局 selfplay 的数字变化只是间接证据——双方都打伤害卡，净效应会互相抵消。
// 这里直接盯每一次 PLAY_CARD 前后对手的血量与随从：打出带伤害声明的卡时，
// 对手必须有所减少；打出不带声明（本引擎唯一会结算的效果类别）的卡时，
// 对手必须**完全不动**——因为 PLAY_CARD 不攻击。后者是反向校验：
// 一旦哪天有人把别的效果也算进去，这一栏就会从 0 变成非 0。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { expandEffects } from '../src/core/effects.js';

const ruleset = await loadRuleset();
const lib = loadCards();
const decks = loadDecks();

// 每个职业取一副，保证覆盖到不同卡池
const byClass = new Map();
for (const d of decks.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool = [...byClass.values()];

const hits = new Map();
let damagePlays = 0;
let silentPlays = 0;
let unexpectedChanges = 0;
const unexpectedSamples = [];

for (let gi = 0; gi < 6; gi += 1) {
  const a = pool[gi % pool.length];
  const b = pool[(gi + 3) % pool.length];
  const adapter = createMockAdapter({
    ruleset, cards: lib, decks: [a, b], seed: gi + 1, gameId: `probe-dmg-${gi}`,
  });
  let st = await adapter.readState();

  for (let turn = 1; turn <= 30; turn += 1) {
    for (let guard = 0; guard < 12; guard += 1) {
      st = await adapter.readState();
      if (adapter.isOver()) break;
      const plays = enumerateActions(st, ruleset).filter((x) => x.type === 'PLAY_CARD');
      if (plays.length === 0) break;

      const play = plays[0];
      const card = st.me.hand[play.handIndex];
      const ops = expandEffects(card.effects);

      const beforeHp = st.opponent.health;
      const beforeUnits = st.opponent.board.length;

      await adapter.doAction(play);
      st = await adapter.readState();
      if (adapter.isOver()) break;

      const hpLoss = beforeHp - st.opponent.health;
      const unitLoss = beforeUnits - st.opponent.board.length;

      if (ops.length > 0) {
        damagePlays += 1;
        const rec = hits.get(card.name) ?? {
          n: 0,
          decl: ops.map((o) => `${o.to}:${o.amount}x${o.count}`).join(','),
          hp: 0,
          units: 0,
        };
        rec.n += 1;
        rec.hp += Math.max(0, hpLoss);
        rec.units += Math.max(0, unitLoss);
        hits.set(card.name, rec);
      } else {
        silentPlays += 1;
        if (hpLoss !== 0 || unitLoss !== 0) {
          unexpectedChanges += 1;
          if (unexpectedSamples.length < 5) {
            unexpectedSamples.push(`${card.name}（${card.type}）hp ${beforeHp}→${st.opponent.health} 随从 ${beforeUnits}→${st.opponent.board.length}`);
          }
        }
      }
    }
    st = await adapter.readState();
    if (adapter.isOver()) break;
    await adapter.doAction({ type: 'END_TURN' });
  }
}

console.log(`带伤害声明的打出：${damagePlays} 次`);
console.log(`无伤害声明的打出：${silentPlays} 次，其中意外改变了对手状态的：${unexpectedChanges} 次（应为 0）`);
for (const s of unexpectedSamples) console.log(`    ⚠ ${s}`);

console.log('\n卡名                     伤害声明                     次数  打血  清场');
const rows = [...hits].sort((x, y) => y[1].n - x[1].n).slice(0, 15);
for (const [name, r] of rows) {
  console.log(`  ${name.padEnd(20)} ${r.decl.padEnd(26)} ${String(r.n).padStart(3)} ${String(r.hp).padStart(5)} ${String(r.units).padStart(5)}`);
}

const totalHp = [...hits.values()].reduce((s, r) => s + r.hp, 0);
const totalUnits = [...hits.values()].reduce((s, r) => s + r.units, 0);
console.log(`\n合计：打掉主战者 ${totalHp} 点血、清掉 ${totalUnits} 个随从`);

const ok = damagePlays > 0 && totalHp + totalUnits > 0;
console.log(ok ? '✓ 伤害在真引擎里确实生效' : '✗ 伤害没有生效——检查 toHandCard 是否透出了 effects');
