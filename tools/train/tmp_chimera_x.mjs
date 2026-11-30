// 一次性实证：劫焰奇美拉（11034120）的 X 是否真的绑定到「场上土之印数」。
//
// 已确认的静态证据链：
//   卡面 effects.onPlay.damage[0].amountSpec = {ref:"earthSigil", keyword:"土之印"}
//   src/core/damage.js L118-120  raw = Math.max(0, earthSigilTotal(self, spec.keyword))
//   src/core/dynamic.js L451      earthSigilTotal = Σ 带该 keyword 的护符 .stack
//   卡 Q&A：「土之印为0时……不会分配」
// 本探针补运行时证据：对照组（0 土印）应 0 伤害，实验组（3 土印）应 ≥3 点分配。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';
import { earthSigilTotal } from '../../src/core/dynamic.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

const CHIMERA = '11034120';
const SIGIL_KW = '土之印';
const DECK_IDX = 63;

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const deck = deckLib.decks[DECK_IDX];
const byId = new Map(cards.cards.map((c) => [String(c.id), c]));

const oppDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'end_turn' };
};

const makeAd = () =>
  createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed: 424242,
    mySeat: 'first',
    maxTurns: 40,
    opponentDecider: oppDecider,
  });

// ---- 1. 从全卡库枚举护符，找出「入场即带土之印」的那些 ----
// 注意：63 号（土之秘术巫师）卡组里没有一张 type==='amulet' 的卡——
// 土之印是靠别的卡召唤出来的 token，所以不能只在卡组里找。
console.log(`卡库合计 ${cards.cards.length} 张；deck.cards[0] = ${JSON.stringify(deck.cards[0])}`);
const allAmulets = cards.cards.filter((c) => c.type === 'amulet');
console.log(`卡库护符 ${allAmulets.length} 张`);
const sigils = [];
for (const c of allAmulets) {
  const ad = makeAd();
  const nm = ad.putAmulet('me', c.id);
  if (nm == null) continue;
  const st = await ad.readState();
  const arr = st.me.amulets || [];
  const a = arr[arr.length - 1];
  if (a && Number(a.stack) > 0) sigils.push({ id: c.id, name: nm, stack: Number(a.stack) });
}
console.log(`其中带土之印 ${sigils.length} 张：`);
for (const s of sigils.slice(0, 12)) console.log(`  ${s.id}  ${s.name}  stack=${s.stack}`);

if (sigils.length === 0) {
  console.log('没找到土之印护符，无法继续');
  process.exit(2);
}
const SIGIL = sigils[0].id;

// ---- 2. 选一个高血量敌方随从，好看出「分配了几点」 ----
const tank = cards.cards.find(
  (c) => c.type === 'minion' && Number(c.life) >= 8 && Number(c.cost) <= 6,
);
console.log(`\n用作靶子的随从：${tank?.id} ${tank?.name} ${tank?.atk}/${tank?.life}`);

/** 对手侧总血量（主战者 + 场上随从），用「减少量」当伤害读数。 */
function oppHp(st) {
  const opp = st.opponent;
  const units = opp.board || opp.units || opp.minions || [];
  let sum = Number(opp.hp ?? opp.health ?? 0);
  for (const u of units) sum += Number(u.health ?? u.life ?? u.hp ?? 0);
  return { total: sum, hp: Number(opp.hp ?? opp.health ?? 0), units: units.length };
}

async function trial(nSigil) {
  const ad = makeAd();
  ad.setResourceTo('me', 10);
  ad.setResourceTo('opponent', 10);
  if (tank) ad.putUnit('opponent', tank.id);
  for (let i = 0; i < nSigil; i += 1) ad.putAmulet('me', SIGIL);
  ad.putInHand('me', CHIMERA);

  const st0 = await ad.readState();
  const sig = earthSigilTotal(st0.me, SIGIL_KW);
  const before = oppHp(st0);

  const acts = enumerateActions(st0, ruleset);
  const play = acts.find(
    (a) =>
      (a.type === 'play_card' || a.type === 'play' || a.type === 'PLAY_CARD') &&
      (a.cardId === CHIMERA ||
        a.card_id === CHIMERA ||
        String(a.handIndex ?? a.index ?? '') ===
          String((st0.me.hand || []).findIndex((h) => String(h.id ?? h.cardId) === CHIMERA))),
  );
  if (!play) {
    return { nSigil, sig, err: '未在合法动作里找到奇美拉', actTypes: [...new Set(acts.map((a) => a.type))] };
  }

  const r = await ad.doAction(play);
  const st1 = await ad.readState();
  const after = oppHp(st1);
  return {
    nSigil,
    sig,
    before,
    after,
    dealt: before.total - after.total,
    ok: r?.ok !== false,
    note: r?.note,
    chimeraOnBoard: (st1.me.board || st1.me.units || []).some((u) => String(u.id ?? '') === CHIMERA),
  };
}

console.log('\n--- 对照组：0 土之印 ---');
console.log(JSON.stringify(await trial(0), null, 2));
console.log('\n--- 实验组：3 土之印 ---');
console.log(JSON.stringify(await trial(3), null, 2));
