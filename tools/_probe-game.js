// 临时探针：打印一局自对弈的每回合局面，用来定位对局为什么拖到 30+ 回合。
// 用完可删。

import { createMockAdapter } from '../src/adapter/mock-game.js';
import { assertNoHiddenInfo } from '../src/adapter/index.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { runTurn, endedTurn } from '../src/loop/game-loop.js';
import { loadLessons } from '../src/memory/store.js';

const ruleset = await loadRuleset();
const cards = loadCards();
const lib = loadDecks();
const lessonLib = loadLessons();
const pool = lib.decks.filter((d) => (d.cards ?? []).reduce((n, c) => n + (c.count ?? 0), 0) === 40);

const seed = Number(process.argv[2] ?? 1);
const adapter = createMockAdapter({
  ruleset, cards, decks: [pool[1], pool[4]], seed, mySeat: 'first',
});

const fmt = (b) =>
  b.length
    ? b.map((u) => `${u.name}(${u.attack}/${u.health}${u.grants.length ? ':' + u.grants.join('+') : ''})`).join(' ')
    : '空';

console.log(`我方: ${pool[1].name}(${pool[1].class})  对手: ${pool[4].name}(${pool[4].class})`);

let turns = 0;
while (!adapter.isOver() && turns < 60) {
  turns += 1;
  let s = assertNoHiddenInfo(await adapter.readState());
  console.log(`\n[T${s.turn}] 我 ${s.me.health}HP pp=${s.me.resource}/${s.me.maxResource} 手${s.me.hand.length} | ${fmt(s.me.board)}`);
  console.log(`        敌 ${s.opponent.health}HP pp=${s.opponent.resource}/${s.opponent.maxResource} 手${s.opponent.handCount} | ${fmt(s.opponent.board)}`);

  const acts = [];
  let ended = false;
  while (!ended && !adapter.isOver()) {
    s = assertNoHiddenInfo(await adapter.readState());
    const r = await runTurn(s, { adapter, memory: null, dry: true, ruleset, lessonLib });
    const label = (id) => r.candidates.find((c) => c.id === id)?.summary ?? id;
    // 降级路径没有正分动作时会退到 END_TURN——那一步已经结束了回合，不能再补一次
    if (endedTurn(r)) {
      ended = true;
      acts.push(`${label(r.executed[r.executed.length - 1])} [结束回合]`);
      break;
    }
    acts.push(label(r.executed[0]));
    if (r.execution?.[r.executed[0]] !== 'ok') {
      acts.push(`EXEC_FAIL(${r.execution?.[r.executed[0]]})`);
      break;
    }
    const chosen = r.candidates.find((c) => c.id === r.executed[0]) ?? null;
    if (!chosen || (chosen.score ?? 0) <= 0) break;
  }
  console.log(`        我方: ${acts.join(' → ')}`);
  if (!ended && !adapter.isOver()) await adapter.doAction({ type: 'END_TURN' });
}

console.log('\n结果:', JSON.stringify(adapter.result()));
