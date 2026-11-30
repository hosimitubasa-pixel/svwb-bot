// 探针：在**真实对局**（adapter/mock-game.js）里验证【模式】分支真的按选择结算。
//
// 与 test/smoke.js 的 [17j] 分工：那边测 core/legality.js 的浅模拟，这边测对局侧。
// mock-game 里 expandEffects 有三个调用点（伤害 / 召唤 / 检索），任何一处漏传
// modeIndex 都会永远按第 0 个分支结算，而合法动作枚举一侧看起来完全正常。
//
// 判据：同一张模式卡、不同 modeIndex 打出，场上与血量的变化必须**不同**。
// 若两个分支打出后状态变化一模一样，说明 modeIndex 没接进结算链。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();

const all = cards.cards ?? cards;
const modeCards = new Map();
for (const c of all) {
  const modes = c.effects?.onPlay?.modes;
  if (Array.isArray(modes) && modes.length >= 2) modeCards.set(c.name, modes);
}
console.log(`卡库内含【模式】分支的卡：${modeCards.size} 张`);

const deckList = Array.isArray(decks) ? decks : (decks.decks ?? []);
const mine = deckList.find((d) => (d.cards ?? []).some((e) => modeCards.has(e.name)));
if (!mine) {
  console.log('没有卡组用到模式卡，探针无法进行');
  process.exit(0);
}
const usedNames = (mine.cards ?? []).filter((e) => modeCards.has(e.name)).map((e) => e.name);
console.log(`选用我方卡组：${mine.name ?? mine.id}（含 ${usedNames.join('、')}）`);
const opp = deckList.find((d) => d !== mine && d.class === mine.class) ?? deckList.find((d) => d !== mine);

const snapshot = (st) => ({
  oppLeader: st.opponent.health,
  oppBoard: st.opponent.board.reduce((a, u) => a + u.health, 0),
  myLeader: st.me.health,
  myBoard: st.me.board.reduce((a, u) => a + u.health, 0),
  // 手牌必须进快照：模式分支里最常见的是「检索A」vs「检索B」，
  // 只看血量的话两个分支看起来一模一样，会误判成没接线。
  hand: st.me.hand.map((c) => c.name).sort().join(','),
  handCount: st.me.hand.length,
});

const diff = (before, after) => ({
  dOppLeader: after.oppLeader - before.oppLeader,
  dOppBoard: after.oppBoard - before.oppBoard,
  dMyLeader: after.myLeader - before.myLeader,
  dMyBoard: after.myBoard - before.myBoard,
  dHand: after.hand === before.hand ? '' : `[${after.hand}]`,
});

const row = [];

for (const seed of [3, 5, 7, 11, 13, 17, 19, 23, 29, 31]) {
  const ad = createMockAdapter({ ruleset, cards, decks: [mine, opp], seed, maxTurns: 20 });
  // 前序动作要记下来：不同分支必须在**完全相同**的局面下打出，
  // 否则「结果不同」可能只是局面不同，证明不了 modeIndex 生效。
  const history = [];

  for (let step = 0; step < 300; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    if (st.activePlayer !== 'me') break;

    const idx = st.me.hand.findIndex((c) => modeCards.has(c.name) && c.cost <= st.me.resource);
    if (idx < 0) {
      const r = await ad.doAction({ type: 'END_TURN' });
      if (!r.ok) break;
      history.push({ type: 'END_TURN' });
      continue;
    }

    const card = st.me.hand[idx];
    const modes = modeCards.get(card.name);
    // 每个分支：重开同一 seed 的局、重放同一段历史，只改 modeIndex。
    for (let modeIndex = 0; modeIndex < modes.length; modeIndex += 1) {
      const ad2 = createMockAdapter({ ruleset, cards, decks: [mine, opp], seed, maxTurns: 20 });
      let replayed = true;
      for (const h of history) {
        const rr = await ad2.doAction(h);
        if (!rr.ok) {
          replayed = false;
          break;
        }
      }
      if (!replayed) {
        row.push({ card: card.name, modeIndex, note: '历史重放失败' });
        continue;
      }
      const before = snapshot(await ad2.readState());
      const r = await ad2.doAction({ type: 'PLAY_CARD', handIndex: idx, cardId: card.cardId, modeIndex });
      if (!r.ok) {
        row.push({ card: card.name, modeIndex, note: `打出失败：${r.note}` });
        continue;
      }
      const after = snapshot(await ad2.readState());
      row.push({ card: card.name, modeIndex, ...diff(before, after) });
    }
    break;
  }
}

for (const r of row) {
  if (r.note) {
    console.log(`  「${r.card}」[${r.modeIndex}] ${r.note}`);
    continue;
  }
  console.log(
    `  「${r.card}」[${r.modeIndex}] 对手主战者${r.dOppLeader} 对手场面${r.dOppBoard}`
      + ` 自己主战者${r.dMyLeader} 自己场面${r.dMyBoard} 手牌${r.dHand || '未变'}`,
  );
}

// 判据：同一张卡的多个分支，结算结果不能全都一样。
const byCard = new Map();
for (const r of row) {
  if (r.note) continue;
  const k = r.card;
  const sig = `${r.dOppLeader}|${r.dOppBoard}|${r.dMyLeader}|${r.dMyBoard}|${r.dHand}`;
  if (!byCard.has(k)) byCard.set(k, new Set());
  byCard.get(k).add(sig);
}

if (row.length === 0) {
  console.log('⚠ 本组 seed 没摸到模式卡，探针未覆盖对局侧结算（换 seed）');
} else if ([...byCard.values()].some((s) => s.size > 1)) {
  console.log('\n✓ 对局侧按 modeIndex 分出不同结算');
} else if ([...byCard.values()].every((s) => s.size <= 1)) {
  console.log('\n✗ 不同 modeIndex 的结算结果完全相同——modeIndex 没接进结算链');
}
