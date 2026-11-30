// 验证 10131320 暴风破 的三处修复：
//   A 空场时不可打出（legality：声明了取值区却无合法目标 ⇒ 该模式不可用）
//   B 对手有随从时可打出，且带 targetIndex（数据补丁：onPlay.damage enemyFollowerChosen）
//   C 打出后伤害 = X = 2 + 【魔力增幅】次数（damage.js：法术的 cardX 回退到 cardXValue）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects, effectsOf } from '../../src/core/effects.js';
import { enumerateActions } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();
const STORM = '10131320';
const BOOST_SPELL = '10031310'; // 智慧光辉 1 费法术，用来堆【魔力增幅】

const lc = lib.byId(STORM);
console.log('暴风破 effects =', JSON.stringify(lc?.effects ?? null));

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};

const makeAd = () =>
  createMockAdapter({
    ruleset: RULESET,
    cards: lib,
    decks: [decks.decks[63] ?? decks.decks[0], decks.decks[0]],
    seed: 'storm',
    gameId: 'storm',
  });

const stormActions = (state) =>
  enumerateActions(state, RULESET).filter(
    (a) => a.type === 'PLAY_CARD' && String(a.cardId) === STORM,
  );

// ── A 空场：不能打出 ────────────────────────────────────────
{
  const ad = makeAd();
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', STORM);
  const st = await ad.readState();
  const acts = stormActions(st);
  check('A1 空场候选数', acts.length, 0);
  // 对照：同一张牌在「有目标」时必须出现在候选里，否则 A1 通过也可能只是枚举坏了
  ad.putUnit('opponent', '10731120'); // 小型怪兽 2/2
  const st2 = await ad.readState();
  const acts2 = stormActions(st2);
  check('A2 有目标时候选数', acts2.length, 1);
  check('A2 带目标下标', acts2[0]?.targetIndex, 0);
  // 对照：随从的【入场曲】「选择对手的随从，破坏该随从」在对手空场时**仍可打出**
  // （入场曲落空，随从照样下场）。守卫若一刀切，这类出牌会整片消失。
  const FROST = '10112110'; // 霜寒冰晶·艾琳 7费，入场曲破坏对手1个随从
  ad.setResourceTo('me', 10);
  ad.putInHand('me', FROST);
  const st3 = await ad.readState();
  const frostActs = enumerateActions(st3, RULESET).filter(
    (a) => a.type === 'PLAY_CARD' && String(a.cardId) === FROST,
  );
  check('A3 对手空场时随从入场曲卡仍可打出', frostActs.length >= 1, true);
}

// ── B 伤害 = X（无增幅时 X=2） ─────────────────────────────
{
  const ad = makeAd();
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', STORM);
  ad.putUnit('opponent', '10731120'); // 2/2，X=2 正好打死
  const before = await ad.readState();
  const hp0 = before.opponent.board[0]?.health;
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: 0, cardId: STORM, targetIndex: 0 });
  const after = await ad.readState();
  const hp1 = after.opponent.board[0]?.health;
  console.log(`   doAction ok=${r?.ok} note=${r?.note ?? ''} | 对手随从 ${hp0} → ${hp1 ?? '(已退场)'}`);
  check('B1 打出成功', r?.ok, true);
  check('B2 伤害为 2（X=2）', hp1 ?? 0, 0); // 2/2 受到 2 点伤害 ⇒ 退场
}

// ── C 增幅后 X 增长 ───────────────────────────────────────
{
  const ad = makeAd();
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 40);
  // 【魔力增幅】是**每张手牌卡各自的计数**（ruleset inc.to='hand'），所以暴风破必须先躺在手里
  ad.putInHand('me', STORM);
  // 再打 2 张法术 ⇒ 手里这张暴风破的增幅 +2
  for (let i = 0; i < 2; i += 1) {
    ad.putInHand('me', BOOST_SPELL);
    const s = await ad.readState();
    const idx = s.me.hand.findIndex((h) => String(h.cardId) === BOOST_SPELL);
    const rr = await ad.doAction({ type: 'PLAY_CARD', handIndex: idx, cardId: BOOST_SPELL });
    if (!rr?.ok) console.log(`   堆增幅失败：${rr?.note ?? ''}`);
  }
  const mid = await ad.readState();
  const stormCard = mid.me.hand.find((h) => String(h.cardId) === STORM);
  const boost = Number(stormCard?.counters?.spellboost ?? 0);
  console.log(`   暴风破【魔力增幅】计数 = ${boost}`);
  check('C0 增幅确实累加到手牌卡上', boost, 2);
  // 放一个 4/4，X 应等于 2 + boost
  ad.putUnit('opponent', '11034110'); // 迷歌侦探 4费 2/4
  const s = await ad.readState();
  const idx = s.me.hand.findIndex((h) => String(h.cardId) === STORM);
  const hp0 = s.opponent.board[0]?.health;
  const r = await ad.doAction({ type: 'PLAY_CARD', handIndex: idx, cardId: STORM, targetIndex: 0 });
  const after = await ad.readState();
  const hp1 = after.opponent.board[0]?.health ?? 0;
  const dealt = hp0 - hp1;
  console.log(`   doAction ok=${r?.ok} | 目标 ${hp0} → ${hp1}，实伤 ${dealt}，期望 ${2 + boost}`);
  check('C1 打出成功', r?.ok, true);
  check('C2 伤害 = 2+增幅', dealt, 2 + boost);
}

console.log(`\n${fail === 0 ? '全部通过' : '有失败'}：pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
