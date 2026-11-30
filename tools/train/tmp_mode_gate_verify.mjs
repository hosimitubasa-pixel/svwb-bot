// 验证【模式】分支门槛过滤：门槛不成立的分支不再进候选，门槛成立时照常进。
//   A 无土之印：暴食的零嘴只有 1 个候选（土之印+4），没有「全体2伤」
//   B 攒到 4 层土印后：2 个候选都出现
//   C 有土印 + 对手有随从：选「全体2伤」后随从确实掉血（没有被误杀）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const SNACK = '10732310'; // 暴食的零嘴 2费：【模式】(1)土之印+4 (2)【土之秘术_2】全体2伤

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

const mk = async () => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'mg', gameId: 'mg',
  });
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', SNACK);
  ad.putInHand('me', SNACK); // 第二张：第一张用来堆土印，第二张用来枚举
  return ad;
};

const snacks = (s) => enumerateActions(s, RULESET).filter(
  (a) => a.type === 'PLAY_CARD' && String(a.cardId) === SNACK,
);

// ── A 无土之印 ────────────────────────────────────────────
const ad = await mk();
const st = await ad.readState();
const acts = snacks(st);
check('A1 无土印：两张牌各 1 个候选', acts.map((a) => a.handIndex), [0, 1]);
check('A2 只剩土之印+4 分支', acts.map((a) => a.modeIndex), [0, 0]);

// ── B 攒到 4 层土印后 ─────────────────────────────────────
const after = applyActionLocally(st, acts[0], RULESET);
const stacks = (after.me.amulets ?? []).map((x) => x.stack ?? 0);
check('B0 土印层数', stacks, [4]);
const acts2 = snacks(after);
check('B1 有土印时候选数', acts2.length, 2);
check('B2 两个分支下标', acts2.map((a) => a.modeIndex), [0, 1]);
// ── C 有土印 + 对手随从：全体2伤要真的结算 ────────────────
const mk2 = await mk();
mk2.putUnit('opponent', '10731120'); // 2/2
const st3 = await mk2.readState();
const aoeAct = snacks(st3).find((a) => a.modeIndex === 0);
const withSigil = applyActionLocally(st3, aoeAct, RULESET);
const acts3 = snacks(withSigil);
const aoe = acts3.find((a) => a.modeIndex === 1);
check('C0 有随从+土印时全体2伤候选仍在', Boolean(aoe), true);
const nx = applyActionLocally(withSigil, aoe, RULESET);
const foes = (nx.opponent.board ?? []).filter((u) => (u.health ?? 0) > 0).map((u) => `${u.attack}/${u.health}`);
check('C1 全体2伤后对手随从存活(2/2 应死)', foes, []);
check('C2 土印被消耗', (nx.me.amulets ?? []).map((x) => x.stack ?? 0), [2]);

console.log(`\n${pass}/${pass + fail} PASS`);
