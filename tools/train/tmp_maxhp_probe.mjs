// 浅模拟（legality.applyActionLocally）是否跟踪「主战者生命值上限」？
// 出愚者（10534110）→ 纹章 onUnitEnter → enemyLeader maxHealth -2。
// 若浅模拟不更新 opp.maxHealth，A4 的 leaf 对愚者恒为 0 分差。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadEmblems } from '../../src/knowledge/emblems.js';
import { rememberEffects } from '../../src/core/effects.js';
import { applyActionLocally } from '../../src/core/legality.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const emblemsLib = await loadEmblems();
console.log(`[emblems] loaded=${!!emblemsLib} fool=${JSON.stringify(
  (emblemsLib?.emblems ?? emblemsLib?.list ?? []).find?.((e) => String(e?.name ?? '').includes('愚者'))?.effects ?? null,
)?.slice(0, 200)}`);
const arr = Array.isArray(lib) ? lib : (lib.cards ?? lib.list ?? []);
const fool = arr.find((c) => String(c.id) === '10534110');
if (!fool) throw new Error('愚者卡未找到');

// 手牌实体形状：与 adapter 的 makeHandCard 近似（applyActionLocally 只读这些字段）
const handCard = {
  cardId: String(fool.id),
  id: String(fool.id),
  name: fool.name,
  cls: fool.cls,
  type: fool.type === 'minion' ? 'follower' : fool.type,
  cost: fool.cost,
  attack: fool.atk ?? fool.attack,
  health: fool.life ?? fool.health,
  keywords: fool.keywords ?? [],
  text: fool.text,
  effects: fool.effects,
};

function mkState(oppHp) {
  return {
    turn: 6,
    activePlayer: 'me',
    me: {
      name: 'me', health: 20, maxHealth: 20, resource: 10, maxResource: 10,
      hand: [{ ...handCard }], handCount: 1, board: [], amulets: [], emblems: [],
      deckCount: 20, cemetery: [], epRemaining: 2, sepRemaining: 2,
      evolvedThisTurn: false, attackedThisTurn: false, superEvolveUnlocked: true,
    },
    opponent: {
      name: 'opp', health: oppHp, maxHealth: 20, board: [], amulets: [], emblems: [],
      deckCount: 20, cemetery: [],
    },
  };
}

for (const oppHp of [20, 17]) {
  const s0 = mkState(oppHp);
  const s1 = applyActionLocally(s0, { type: 'PLAY_CARD', handIndex: 0 }, RULESET);
  const emb = (s1.me.emblems ?? []).map((e) => e?.name ?? e?.cardName ?? String(e)).join(',') || '（无）';
  console.log(
    `对方初始 health=${oppHp} maxHealth=20`
    + ` → 浅模拟后 health=${s1.opponent.health} maxHealth=${s1.opponent.maxHealth}`
    + ` | 我方纹章=${emb} | 我场=${(s1.me.board ?? []).length}`,
  );
}

// 对照：真实引擎（mock adapter）
const { createMockAdapter } = await import('../../src/adapter/mock-game.js');
const { loadDecks } = await import('../../src/knowledge/decks.js');
const decks = loadDecks();
const deck = decks[64] ?? decks[0];
const ad = await createMockAdapter({
  ruleset: RULESET, cards: lib, decks: [deck, deck], seed: 1, gameId: 'maxhp-probe', mySeat: 0, maxTurns: 40,
});
const st = await ad.readState();
console.log(`\n[mock] 初始 me.maxHealth=${st.me.maxHealth} opp.maxHealth=${st.opponent.maxHealth}`);
