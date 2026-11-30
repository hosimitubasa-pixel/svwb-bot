// 验证 11032110 无聊顾问（4费 2/3）的手牌被动：
//   数据：effects.handActive = { onAllyActivate: { cost: { delta: -1 } } }
//   卡面：「每当自己的护符或随从【启动】时，本卡牌的费用-1」这类
// 探针：手牌里放着它，场上放带【启动】的护符（大地之魔片），每启动一次读手牌费用。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects, effectsOf } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const DET = '11032110'; // 无聊顾问 4费 2/3
const SIGIL = '90031210'; // 大地之魔片，费用1【启动】土之印+1

const dc = lib.byId(DET);
console.log(`${dc.name} cost=${dc.cost} atk=${dc.atk} life=${dc.life}`);
console.log(`handActive = ${JSON.stringify(dc.effects?.handActive ?? null)}`);

const ad = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [decks.decks[63] ?? decks.decks[0], decks.decks[0]],
  seed: 'det',
  gameId: 'det',
});

ad.clearHand('me');
ad.clearHand('opponent');
ad.clearBoard('me');
ad.clearBoard('opponent');
ad.setResourceTo('me', 20);
ad.putInHand('me', DET);
ad.putAmulet('me', SIGIL);
ad.putAmulet('me', SIGIL);

const costOf = async () => {
  const s = await ad.readState();
  const h = s.me.hand.find((x) => String(x.cardId) === DET);
  return { cost: h?.cost, amulets: (s.me.amulets ?? s.me.sigils ?? []).length, pp: s.me.resource };
};

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

const before = await costOf();
console.log(`启动前：手牌费用=${before.cost} 护符数=${before.amulets} PP=${before.pp}`);
check('0 初始费用 4', before.cost, 4);

// 第一次启动（第一张护符）
const s1 = await ad.readState();
const amts = s1.me.amulets ?? [];
console.log(`护符区下标：${amts.map((a, i) => `${i}:${a.name}`).join(' ') || '(读不到，试 amuletIndex=0)'}`);
const r1 = await ad.doAction({ type: 'ACTIVATE', amuletIndex: 0, cardId: amts[0]?.cardId ?? SIGIL });
const after1 = await costOf();
console.log(`第1次启动 ok=${r1?.ok} note=${r1?.note ?? ''} ⇒ 手牌费用=${after1.cost} PP=${after1.pp}`);
check('1 启动一次后费用 -1', after1.cost, 3);

// 第二次启动（第二张护符）
const r2 = await ad.doAction({ type: 'ACTIVATE', amuletIndex: 1, cardId: amts[1]?.cardId ?? SIGIL });
const after2 = await costOf();
console.log(`第2次启动 ok=${r2?.ok} note=${r2?.note ?? ''} ⇒ 手牌费用=${after2.cost} PP=${after2.pp}`);
check('2 启动两次后费用 -2', after2.cost, 2);

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
