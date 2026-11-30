// 真引擎里计数器到底有没有在动？
//
// smoke 测的是「声明接线」；这里跑真对局，验证 mock-game 真的调了 bumpCounters。
// 声明了却没人 bump 的话，计数器会静默停在 0——不报错，只有跑真对局才看得见。
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();

const GAMES = Number(process.argv[2] ?? 3);
const TURNS = Number(process.argv[3] ?? 12);
const totals = {};
const seen = new Set();
const counted = { plays: 0, evolves: 0, deaths: 0 };

for (let i = 0; i < GAMES; i += 1) {
  const a = createMockAdapter({
    ruleset,
    cards,
    decks: [
      deckLib.decks[i % deckLib.decks.length],
      deckLib.decks[(i * 7 + 3) % deckLib.decks.length],
    ],
    seed: i + 1,
  });

  for (let t = 0; t < TURNS && !a.isOver(); t += 1) {
    // 把手牌里打得动的从者/法术都打出来
    for (let guard = 0; guard < 12; guard += 1) {
      const st = await a.readState();
      const j = st.me.hand.findIndex((c) => c.cost <= st.me.resource);
      if (j < 0) break;
      const r = await a.doAction({
        type: 'PLAY_CARD', handIndex: j, cardId: st.me.hand[j].cardId,
      });
      if (!r.ok) break;
      counted.plays += 1;
    }

    // 进化一次（进化点够且已开放的话）
    const st2 = await a.readState();
    if (st2.me.board.length > 0 && (st2.me.epRemaining ?? 0) > 0) {
      const r = await a.doAction({ type: 'EVOLVE', attackerIndex: 0, mode: 'normal' });
      if (r.ok) counted.evolves += 1;
    }

    // 所有随从打脸，逼出对手反击与交换死亡
    const st3 = await a.readState();
    for (let k = 0; k < st3.me.board.length; k += 1) {
      await a.doAction({ type: 'ATTACK', attackerIndex: k, targetKind: 'LEADER' });
    }

    await a.doAction({ type: 'END_TURN' });
  }

  const fin = a.snapshot();
  for (const [k, v] of Object.entries(fin.me.counters ?? {})) {
    totals[k] = (totals[k] ?? 0) + (v ?? 0);
    if (v > 0) seen.add(k);
  }
  if ((fin.me.counters?.shadow ?? 0) > 0) counted.deaths += 1;
}

console.log(`跑了 ${GAMES} 局 × 最多 ${TURNS} 回合：打出 ${counted.plays} 张、进化 ${counted.evolves} 次`);
console.log('我方计数器累计：', JSON.stringify(totals));
console.log('曾经动过的计数器：', [...seen].join(', ') || '(无)');
console.log(`有随从进墓地的对局：${counted.deaths}/${GAMES}`);
