// 探针：在**真实对局**（adapter/mock-game.js）里验证【爆能强化_N】。
//
// 与 test/smoke.js 的 [17k] 分工：那边测 core/legality.js 的浅模拟与纯函数，
// 这边测对局侧。mock-game 里 expandEffects 有三个调用点（伤害 / 召唤 / 检索），
// 漏传 enhance 任意一处，都会让爆能段「付了 N 却不结算」。
//
// 两条绝对判据（不依赖两个局面是否相同）：
//   1. 付了多少 PP：触发时必须恰好是 N，未触发时必须恰好是卡面费用。
//      —— 这是以前的**真错误**：引擎按卡面费用扣，露莉亚 2 费打出却该付 8。
//   2. 触发的样本必须比未触发的样本多结算出东西（召唤/身材）。
//
// 触发与不触发由**剩余 PP** 决定（规则写的是「PP 为 N 或以上」），
// 所以同一张卡在不同回合天然分成两组，不需要人为改状态。

import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';

const ruleset = await loadRuleset('svwb');
const cards = await loadCards();
const decks = await loadDecks();

const all = cards.cards ?? cards;
const enhCards = new Map();
for (const c of all) {
  const cost = Number(c.effects?.enhance?.cost);
  if (Number.isFinite(cost) && cost > 0) {
    // hasOps：爆能段真的提出了可结算内容。只有这些卡能验证「追加结算」，
    // 光是费用的那些（23 张）只能验费用链。
    enhCards.set(c.name, { cost, hasOps: Boolean(c.effects.enhance.onPlay) });
  }
}
console.log(
  `卡库内含【爆能强化】的卡：${enhCards.size} 张`
    + `（其中 ${[...enhCards.values()].filter((e) => e.hasOps).length} 张提得出效果）`,
);

const deckList = Array.isArray(decks) ? decks : (decks.decks ?? []);
// 挑爆能卡最多的那套卡组：样本最容易摸到。
const mine = deckList
  .map((d) => ({ d, n: (d.cards ?? []).filter((e) => enhCards.has(e.name)).length }))
  .sort((a, b) => b.n - a.n)[0]?.d;
if (!mine) {
  console.log('没有卡组用到爆能强化卡，探针无法进行');
  process.exit(0);
}
const usedNames = (mine.cards ?? []).filter((e) => enhCards.has(e.name)).map((e) => e.name);
console.log(`选用我方卡组：${mine.name ?? mine.id}（含 ${usedNames.join('、')}）`);
const opp = deckList.find((d) => d !== mine && d.class === mine.class) ?? deckList.find((d) => d !== mine);

const snap = (st) => ({
  pp: st.me.resource,
  board: st.me.board.length,
  stats: st.me.board.reduce((a, u) => a + u.attack + u.health, 0),
});

const row = [];

// 两批样本，靠 seed 交替切换：
//   批 A（wantEnhanced=false）——PP 还不到 N 时打出，采「未触发」样本；
//   批 B（wantEnhanced=true）——一直结束回合等到 PP ≥ N 再打出，采「触发」样本。
// 单批只采一种，否则探针永远在手牌一出现时就把卡打掉，PP 从来不够 N。
const seeds = [3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41];

for (const [i, seed] of seeds.entries()) {
  const wantEnhanced = i % 2 === 1;
  const ad = createMockAdapter({ ruleset, cards, decks: [mine, opp], seed, maxTurns: 20 });

  for (let step = 0; step < 200; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    if (st.activePlayer !== 'me') break;

    // 优先挑「爆能段真有内容」的卡：只有费用的卡强化后什么都没变，
    // 用它验「追加结算」等于什么都没验。
    const pick = (pred) => {
      const withOps = st.me.hand.findIndex((c) => enhCards.get(c.name)?.hasOps && pred(c));
      return withOps >= 0 ? withOps : st.me.hand.findIndex(pred);
    };
    const idx = pick((c) => {
      const e = enhCards.get(c.name);
      if (!e || c.cost > st.me.resource) return false;
      // 批 B 只在这次打出会真的触发时才动手，否则继续等 PP。
      return wantEnhanced ? st.me.resource >= e.cost : st.me.resource < e.cost;
    });
    const card = idx >= 0 ? st.me.hand[idx] : null;
    // 从者牌要留出召唤空位，否则「场上多了几个」这条判据会被 boardMax 截断。
    const playable = card && card.type !== 'follower'
      ? true
      : card && st.me.board.length <= ruleset.boardMax - 3;

    if (!playable) {
      const r = await ad.doAction({ type: 'END_TURN' });
      if (!r.ok) break;
      continue;
    }

    const { cost: n } = enhCards.get(card.name);
    const enhanced = st.me.resource >= n;
    const before = snap(st);
    const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: idx, cardId: card.cardId });
    if (!r.ok) {
      row.push({ card: card.name, n, note: `打出失败：${r.note}` });
      continue;
    }
    const after = snap(await ad.readState());

    row.push({
      card: card.name,
      base: card.cost,
      n,
      enhanced,
      paid: before.pp - after.pp,
      dBoard: after.board - before.board,
      dStats: after.stats - before.stats,
    });
    break;
  }
}

for (const r of row) {
  if (r.note) {
    console.log(`  「${r.card}」${r.note}`);
    continue;
  }
  const tag = r.enhanced ? `强化(付${r.n})` : `普通(付${r.base})`;
  console.log(
    `  「${r.card}」卡面${r.base}费 爆能${r.n}费 → ${tag}`
      + ` 实付${r.paid} 场面${r.dBoard >= 0 ? '+' : ''}${r.dBoard} 身材${r.dStats >= 0 ? '+' : ''}${r.dStats}`,
  );
}

// 判据 1：实付 PP 必须与「触发/未触发」一致。
const badPay = row.filter((r) => !r.note && r.paid !== (r.enhanced ? r.n : r.base));
// 判据 2：**同一张卡**触发时必须有额外结算（与它未触发时的样本比）。
// 不同卡之间比没有意义：每张卡的入场曲本来就不同。
const enh = row.filter((r) => !r.note && r.enhanced);
const plain = row.filter((r) => !r.note && !r.enhanced);
const pairs = [...new Set(enh.filter((e) => enhCards.get(e.card)?.hasOps).map((e) => e.card))]
  .map((name) => ({ name, e: enh.find((x) => x.card === name), p: plain.find((x) => x.card === name) }))
  .filter((x) => x.e && x.p);
const noExtra = pairs.filter((x) => x.e.dBoard <= x.p.dBoard && x.e.dStats <= x.p.dStats);

if (row.length === 0) {
  console.log('⚠ 本组 seed 没摸到爆能强化卡，探针未覆盖对局侧结算（换 seed）');
} else {
  console.log(
    badPay.length === 0
      ? '\n✓ 实付 PP 与触发状态一致（强化付 N，未强化付卡面费用）'
      : `\n✗ ${badPay.length} 张实付 PP 与触发状态不符：${badPay.map((r) => `${r.card}(付${r.paid})`).join('、')}`,
  );
  for (const x of pairs) {
    const ok = x.e.dBoard > x.p.dBoard || x.e.dStats > x.p.dStats;
    console.log(
      `  ${ok ? '✓' : '✗'}「${x.name}」强化 场面${x.e.dBoard >= 0 ? '+' : ''}${x.e.dBoard}/身材${x.e.dStats >= 0 ? '+' : ''}${x.e.dStats}`
        + ` vs 普通 场面${x.p.dBoard >= 0 ? '+' : ''}${x.p.dBoard}/身材${x.p.dStats >= 0 ? '+' : ''}${x.p.dStats}`,
    );
  }
  if (enh.length === 0) {
    console.log('⚠ 没有采到触发样本（PP 一直不够 N），判据 2 未验证');
  } else if (pairs.length === 0) {
    console.log('⚠ 没采到「同一张卡两种状态」的成对样本，判据 2 未验证（换 seed）');
  } else if (noExtra.length > 0) {
    console.log(`✗ ${noExtra.length} 张卡触发了爆能强化却没有任何额外结算——enhance 没接进结算链`);
  } else {
    console.log('\n✓ 触发的同一张卡比普通打出多结算了内容');
  }
}
