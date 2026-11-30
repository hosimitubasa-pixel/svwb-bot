/**
 * 奇美拉结算验证：X 是否真的等于「我方场上土之印总数」。
 *
 * 背景：败局归因里出现「t18 我方 38 片土 + 2 张劫焰奇美拉 + 10 PP，敌 HP 还是满 20」，
 * 与卡面「分配 X 点伤害，X=土之印数」矛盾。必须先证引擎，再谈评分。
 *
 * 用法：node tools/train/tmp_chimera_probe.mjs
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { earthSigilTotal, earthSigilKeyword } from '../../src/core/dynamic.js';

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const KW = earthSigilKeyword(ruleset);

const CHIMERA = '11034120';
const SIGIL = '90031210';
const FILLER_UNIT = '10001110';
const OPP_FILLER = '10001110';

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

async function run(nSigil, nFoeUnits) {
  const foeDeck = deckLib.decks.find((d) => d.class && d.class !== deck.class) ?? deck;
  const m = createMockAdapter({
    ruleset, cards, decks: [deck, foeDeck], seed: 12345, mySeat: 'first', maxTurns: 40,
    opponentDecider: () => ({ type: endTurnName }),
  });
  m.clearHand('me');
  m.clearBoard('opponent');
  m.clearBoard('me');
  m.putInHand('me', CHIMERA);
  m.setResourceTo('me', 10);
  for (let i = 0; i < nSigil; i += 1) m.putAmulet('me', SIGIL);
  for (let i = 0; i < nFoeUnits; i += 1) m.putUnit('opponent', OPP_FILLER);

  const st = await m.readState();
  const mySigil = earthSigilTotal(st?.me, KW);
  const oppHp0 = Number(st?.opponent?.health);
  const foeAtk0 = (st?.opponent?.board ?? []).filter((u) => (Number(u?.health) || 0) > 0).length;

  const acts = enumerateActions(st, ruleset);
  const act = acts.find((a) => a.type === 'PLAY_CARD' && String(a.cardId) === CHIMERA);
  if (!act) {
    const hand = (st?.me?.hand ?? []).map((h) => `${h.id}:${h.name}:c${h.cost}`);
    return {
      nSigil, nFoeUnits, mySigil, oppHp0,
      err: `没有可打出的奇美拉动作 (pp=${st?.me?.resource}/${st?.me?.maxResource} 手=${hand.join('|') || '空'})`,
      acts: acts.map((a) => a.type),
    };
  }
  const after = applyActionLocally(st, act, ruleset);
  const oppHp1 = Number(after?.opponent?.health);
  const foeLeft = (after?.opponent?.board ?? []).filter((u) => (Number(u?.health) || 0) > 0).length;
  const mySigilAfter = earthSigilTotal(after?.me, KW);
  return {
    nSigil, nFoeUnits, mySigil, mySigilAfter, oppHp0, oppHp1, dealt: oppHp0 - oppHp1, foeAtk0, foeLeft,
  };
}

process.stdout.write(`土之印关键字：${KW}\n\n`);
process.stdout.write(`土片  敌怪  实际土印  敌HP前→后   打掉  敌怪前→后  土印前→后  判定\n`);
for (const [n, u] of [[1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [4, 1], [5, 1]]) {
  const r = await run(n, u);
  if (r.err) {
    process.stdout.write(`  ${String(n).padStart(2)}   ${u}   ${r.mySigil}  ${r.err}  动作=[${r.acts.join(',')}]\n`);
    continue;
  }
  const ok = r.oppHp0 - r.oppHp1 > 0 || r.mySigil === 0;
  process.stdout.write(
    `  ${String(n).padStart(2)}    ${u}      ${String(r.mySigil).padStart(2)}     `
    + `${String(r.oppHp0).padStart(2)}→${String(r.oppHp1).padStart(3)}   ${String(r.dealt).padStart(3)}    `
    + `${r.foeAtk0}→${r.foeLeft}      ${r.mySigil}→${r.mySigilAfter}   ${ok ? 'OK' : '**零伤害**'}\n`,
  );
}
