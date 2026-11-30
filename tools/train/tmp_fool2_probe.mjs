// 验证「愚者第 1 张不减上限，第 2 张才开始减」这条规则在引擎里的实际行为。
// 卡面：【入场曲】使自己获得『纹章：漫步的《愚者》·琳库露』。
//   纹章效果（data/emblems.json）= onUnitEnter.ally.leaderMaxHealth delta -2。
//   第 1 张愚者是在入场曲里才拿到纹章 ⇒ 它自己的 onUnitEnter 已经结算完 ⇒ 不减。
//   第 2 张入场时纹章已在 ⇒ -2。所以 N 张 ⇒ 上限 20 - 2(N-1)。
// 本探针连续打 3 张，逐张打印 opp.maxHealth / health / 我方纹章数。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadEmblems } from '../../src/knowledge/emblems.js';
import { rememberEffects } from '../../src/core/effects.js';
import { applyActionLocally } from '../../src/core/legality.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
await loadEmblems(); // 必须：否则 emblem 静默失效（lesson 44）

const arr = Array.isArray(lib) ? lib : (lib.cards ?? lib.list ?? []);
const fool = arr.find((c) => String(c.id) === '10534110');
if (!fool) throw new Error('愚者卡未找到');

const handCard = {
  cardId: String(fool.id),
  id: String(fool.id),
  name: fool.name,
  cls: fool.cls,
  type: 'follower',
  cost: fool.cost,
  attack: fool.atk ?? fool.attack,
  health: fool.life ?? fool.health,
  keywords: fool.keywords ?? [],
  text: fool.text,
  effects: fool.effects,
};

function mkState(nHand, oppHp) {
  return {
    turn: 6,
    activePlayer: 'me',
    me: {
      name: 'me', health: 20, maxHealth: 20, resource: 10, maxResource: 10,
      hand: Array.from({ length: nHand }, () => ({ ...handCard })),
      handCount: nHand, board: [], amulets: [], emblems: [],
      deckCount: 20, cemetery: [], epRemaining: 2, sepRemaining: 2,
      evolvedThisTurn: false, attackedThisTurn: false, superEvolveUnlocked: true,
    },
    opponent: {
      name: 'opp', health: oppHp, maxHealth: 20, board: [], amulets: [], emblems: [],
      deckCount: 20, cemetery: [],
    },
  };
}

console.log('=== 连续打 3 张愚者（对手初始 20/20）===');
let s = mkState(3, 20);
const dump = (tag) => {
  const emb = (s.me.emblems ?? []).map((e) => e?.name ?? e?.cardName ?? String(e)).join(',') || '（无）';
  console.log(
    `${tag} opp.health=${s.opponent.health} opp.maxHealth=${s.opponent.maxHealth}`
    + ` | 纹章=${emb} | 我场=${(s.me.board ?? []).length} | deck=${s.me.deckCount}`,
  );
};
dump('第 0 张');

for (let i = 1; i <= 3; i += 1) {
  const idx = (s.me.hand ?? []).findIndex((c) => String(c.cardId ?? c.id) === '10534110');
  if (idx < 0) { console.log(`第 ${i} 张：手牌没有愚者了`); break; }
  const before = s.opponent.maxHealth;
  s = applyActionLocally(s, { type: 'PLAY_CARD', handIndex: idx }, RULESET);
  const delta = (s.opponent.maxHealth ?? 20) - before;
  dump(`第 ${i} 张（Δmax=${delta}）`);
}

// 验证：health 是否被自动拉到上限（这正是「前期打脸无价值」的机制）
console.log('\n=== 对手被打到 17 血后再出愚者：health 会不会被上限拉下去 ===');
let s2 = mkState(2, 17);
console.log(`起始 health=${s2.opponent.health} maxHealth=${s2.opponent.maxHealth}`);
for (let i = 1; i <= 2; i += 1) {
  const idx = (s2.me.hand ?? []).findIndex((c) => String(c.cardId ?? c.id) === '10534110');
  if (idx < 0) break;
  s2 = applyActionLocally(s2, { type: 'PLAY_CARD', handIndex: idx }, RULESET);
  console.log(`第 ${i} 张后 health=${s2.opponent.health} maxHealth=${s2.opponent.maxHealth}`);
}
