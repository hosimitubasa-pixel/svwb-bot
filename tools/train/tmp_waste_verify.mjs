// 验证「刷空气」惩罚（rollout.js 的 isWastePlay / opts.wastePenalty）：
//   A 满血用只回血的法术 ⇒ 被扣分，且落到 END_TURN 之下
//   B 有收益的伤害法术 ⇒ 不扣分（Φ 涨了）
//   C 抽牌类法术 ⇒ 不扣分（手牌没有净减少）
//   D 手里有吃【魔力增幅】的卡时，打法术涨计数 ⇒ 不扣分
//   E 默认口径（不传 wastePenalty）与显式 0 逐位相同 ⇒ 默认路径零影响
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const DECK = decks.decks[63] ?? decks.decks[0];

const HEAL = '90034320'; // 伟大之术 1费 巫师，只回血
const STORM = '10131320'; // 暴风破 2+X 费，打对手随从
const DRAW = '10031310'; // 智慧光辉，抽牌 + 堆增幅
const PAYOFF = '10534120'; // deck63 key 牌（吃增幅）
const FODDER = '10731120'; // 对手 2/2

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

const basePhi = resolvePhi(DECK);
const optsFor = (wastePenalty) => {
  const weights = wastePenalty === null ? basePhi : { ...basePhi, wastePenalty };
  return { weights, keywords: KEYWORD_VALUE, endTurnNoApply: true, evolveBias: 6 };
};

const makeAd = () =>
  createMockAdapter({
    ruleset: RULESET,
    cards: lib,
    decks: [DECK, decks.decks[0]],
    seed: 'waste',
    gameId: 'waste',
  });

/** 清场清手、满血、给资源，再按需摆牌。 */
async function setup({ hand = [], oppUnits = [], myUnits = [], resource = 20 } = {}) {
  const ad = makeAd();
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', resource);
  for (const id of hand) ad.putInHand('me', id);
  for (const id of myUnits) ad.putUnit('me', id);
  for (const id of oppUnits) ad.putUnit('opponent', id);
  return { ad, st: await ad.readState() };
}

/** 找到某个 PLAY_CARD 候选的分数（按 cardId 过滤，取第一条）。 */
function scoreOf(res, cardId) {
  for (let i = 0; i < res.actions.length; i += 1) {
    const a = res.actions[i];
    if (a?.type === 'PLAY_CARD' && String(a.cardId) === String(cardId)) return res.scores[i];
  }
  return null;
}

function endScoreOf(res) {
  for (let i = 0; i < res.actions.length; i += 1) {
    if (res.actions[i]?.type === 'END_TURN') return res.scores[i];
  }
  return null;
}

// ── A 满血打只回血的法术 ─────────────────────────────────────
{
  const { st } = await setup({ hand: [HEAL] });
  const r0 = scoreCandidatesRollout(st, RULESET, optsFor(null));
  const r1 = scoreCandidatesRollout(st, RULESET, optsFor(40));
  const a0 = scoreOf(r0, HEAL);
  const a1 = scoreOf(r1, HEAL);
  const e1 = endScoreOf(r1);
  check('A0 满血回血候选存在', a0 !== null, true);
  check('A1 扣分额 = 40', a1 === null || a0 === null ? null : Number((a0 - a1).toFixed(6)), 40);
  check('A2 扣分后低于 END_TURN', a1 !== null && e1 !== null && a1 < e1, true);
  console.log(`    满血回血: w0=${a0?.toFixed(2)} w40=${a1?.toFixed(2)} END(w40)=${e1?.toFixed(2)}`);
}

// ── B 有收益的伤害法术不该被扣分 ─────────────────────────────
{
  const { st } = await setup({ hand: [STORM], oppUnits: [FODDER] });
  const r0 = scoreCandidatesRollout(st, RULESET, optsFor(null));
  const r1 = scoreCandidatesRollout(st, RULESET, optsFor(40));
  const b0 = scoreOf(r0, STORM);
  const b1 = scoreOf(r1, STORM);
  check('B0 暴风破候选存在', b0 !== null, true);
  check('B1 有收益 ⇒ 不扣分', b1 !== null && b0 !== null && Number((b0 - b1).toFixed(6)), 0);
  console.log(`    暴风破: w0=${b0?.toFixed(2)} w40=${b1?.toFixed(2)}`);
}

// ── C 抽牌法术（手牌不净减少）不该被扣分 ─────────────────────
{
  const { st } = await setup({ hand: [DRAW] });
  const r0 = scoreCandidatesRollout(st, RULESET, optsFor(null));
  const r1 = scoreCandidatesRollout(st, RULESET, optsFor(40));
  const c0 = scoreOf(r0, DRAW);
  const c1 = scoreOf(r1, DRAW);
  if (c0 === null) {
    console.log('    抽牌卡在此局面不可打出（跳过 C）');
  } else {
    check('C1 抽牌 ⇒ 不扣分', Number((c0 - c1).toFixed(6)), 0);
    console.log(`    智慧光辉: w0=${c0.toFixed(2)} w40=${c1.toFixed(2)}`);
  }
}

// ── D 手里有吃增幅的卡 ⇒ 打法术涨计数不算刷空气 ──────────────
{
  const { st } = await setup({ hand: [HEAL, PAYOFF] });
  const r0 = scoreCandidatesRollout(st, RULESET, optsFor(null));
  const r1 = scoreCandidatesRollout(st, RULESET, optsFor(40));
  const d0 = scoreOf(r0, HEAL);
  const d1 = scoreOf(r1, HEAL);
  check('D0 有增幅收益卡时回血候选存在', d0 !== null, true);
  check('D1 豁免 ⇒ 不扣分', d1 !== null && d0 !== null && Number((d0 - d1).toFixed(6)), 0);
  console.log(`    回血(带收益卡): w0=${d0?.toFixed(2)} w40=${d1?.toFixed(2)}`);
}

// ── E 默认口径零影响 ────────────────────────────────────────
{
  const { st } = await setup({ hand: [HEAL, STORM], oppUnits: [FODDER] });
  const a = scoreCandidatesRollout(st, RULESET, optsFor(null));
  const b = scoreCandidatesRollout(st, RULESET, optsFor(0));
  check('E1 不传 vs 显式 0：动作序列一致', JSON.stringify(a.actions) === JSON.stringify(b.actions), true);
  check('E2 不传 vs 显式 0：分数逐位一致', JSON.stringify(a.scores) === JSON.stringify(b.scores), true);
}

console.log(`\n${pass}/${pass + fail} PASS`);
process.exit(fail === 0 ? 0 : 1);
