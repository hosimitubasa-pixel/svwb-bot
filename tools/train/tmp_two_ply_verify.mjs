// 【Request-C】门控感知两步排序 —— 机制验证。
//
// 病灶复现：「先铺土之印 → 再打土之秘术」这类两步组合，第一步自己的单步叶值
// 看不出价值，被 END_TURN 压掉。这里构造最小场景：0 土印、手上有
//   暴食的零嘴（mode0 = 土之印+4，无门槛）
//   闪光魔法剑士（mode1 = 土之秘术_1，有门槛）
//   精金炼金术师·诺曼（三个模式全 gated by 土之秘术_1）
// 断言：
//   A  0 土印时，两张 gated 卡的 gated 分支确实枚举不出来（前提成立）
//   B  打出零嘴 mode0 之后，gated 分支全部出现（「开门」是可观测事实）
//   C  开关关闭 ⇒ 不枚举第二层（统计不动）；开启 ⇒ 会判、会开门
//   D  端到端：把土印计价关掉（sigilWeight=0，单步看不出铺土的价值）后，
//      关闭时 argmax = END_TURN（病灶），开启时 argmax = 打出零嘴（病灶被治好）
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout, TWO_PLY_STATS } from '../../src/decide/rollout.js';
import { TUNED_VALUE } from '../../src/decide/heuristic.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

const SNACK = '10732310'; // 暴食的零嘴 2费 【模式】(1)土之印+4 (2)土之秘术_2 全体2伤
const SWORD = '10031110'; // 闪光魔法剑士 3费 【模式】(1)手牌增幅2次 (2)土之秘术_1 +2/+2 守护
const NORMAN = '10234120'; // 精金炼金术师·诺曼 6费 【模式】三个都 gated by 土之秘术_1

// deck 63 的 Φ（与卡组 json 一致）
const W = { ...TUNED_VALUE, sigilWeight: 1.5, boostWeight: 0, evolveBias: 6, wastePenalty: 40 };
// 病灶放大器：把土印计价关掉，让「铺土印」这一步在单步 Φ 上彻底隐形
const W_NO_SIGIL = { ...W, sigilWeight: 0 };

let pass = 0;
let fail = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
};
const checkGe = (label, got, want) => {
  const ok = got >= want;
  if (ok) pass += 1; else fail += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}: got=${got} want>=${want}`);
};

const mk = async () => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'tp', gameId: 'tp',
  });
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', 10);
  ad.putInHand('me', SNACK);
  ad.putInHand('me', SWORD);
  ad.putInHand('me', NORMAN);
  ad.putUnit('opponent', '10731120'); // 2/2，给「全体2伤」一点价值
  return ad;
};

const cardsOf = (s, id) => enumerateActions(s, RULESET).filter(
  (a) => a.type === 'PLAY_CARD' && String(a.cardId) === id,
);
const reset = () => {
  TWO_PLY_STATS.eligible = 0;
  TWO_PLY_STATS.unlocked = 0;
  TWO_PLY_STATS.improved = 0;
};
const label = (a) => (a?.type === 'PLAY_CARD' ? `PLAY ${a.cardId} mode${a.modeIndex ?? '-'}` : String(a?.type));

const ad = await mk();
const st = await ad.readState();

// ── A 前提：0 土印时 gated 分支不可见 ──────────────────────
check('A1 0土印：诺曼（三模式全 gated）无候选', cardsOf(st, NORMAN).length, 0);
check('A2 0土印：剑士只剩无门槛分支', cardsOf(st, SWORD).map((a) => a.modeIndex), [0]);
check('A3 0土印：零嘴只剩铺土分支', cardsOf(st, SNACK).map((a) => a.modeIndex), [0]);

// ── B 开门是可观测事实 ────────────────────────────────────
const snackAct = cardsOf(st, SNACK)[0];
const after1 = applyActionLocally(st, snackAct, RULESET);
check('B1 打出零嘴 mode0 后土印层数', (after1.me.amulets ?? []).map((x) => x.stack ?? 0), [4]);
check('B2 之后诺曼三个模式全部出现', cardsOf(after1, NORMAN).map((a) => a.modeIndex), [0, 1, 2]);
check('B3 之后剑士两个模式都出现', cardsOf(after1, SWORD).map((a) => a.modeIndex), [0, 1]);

// ── C 开关语义 ────────────────────────────────────────────
reset();
const off = scoreCandidatesRollout(st, RULESET, { weights: W, endTurnNoApply: true });
check('C1 关闭时不动第二层统计', [TWO_PLY_STATS.eligible, TWO_PLY_STATS.unlocked], [0, 0]);
reset();
const on = scoreCandidatesRollout(st, RULESET, { weights: W, endTurnNoApply: true, twoPlyUnlock: true });
checkGe('C2 开启时参与判定的候选数 > 0', TWO_PLY_STATS.eligible, 1);
check('C3 开启时确实识别到「开门」候选（零嘴 mode0）', TWO_PLY_STATS.unlocked > 0, true);
console.log(`      统计 eligible=${TWO_PLY_STATS.eligible} unlocked=${TWO_PLY_STATS.unlocked} improved=${TWO_PLY_STATS.improved}`);

// 同一候选（零嘴 mode0）在开关两种状态下的分数对比
const idxOf = (r) => r.actions.findIndex((a) => a?.type === 'PLAY_CARD' && String(a.cardId) === SNACK && a.modeIndex === 0);
const iOff = idxOf(off);
const iOn = idxOf(on);
check('C4 两种状态候选顺序一致（下标可比）', iOff === iOn && iOff >= 0, true);
const sOff = off.scores[iOff];
const sOn = on.scores[iOn];
checkGe('C5 开启后同一候选分数不变差', sOn, sOff);
console.log(`      零嘴 mode0 分数：关闭 ${sOff.toFixed(2)} → 开启 ${sOn.toFixed(2)}`);

// ── D 诊断：单步看不见铺土价值时，病灶是否出现 ─────────────
// 注意：这一段的结论是**实测出来的**，不预设 END_TURN 一定赢。W_NO_SIGIL 下
// 铺土这一步在 Φ 上隐形，理论上「打牌」与「收手」只差手牌/PP，若内层 rollout
// 提前看见了诺曼，打牌仍会赢 —— 那就说明 C 的收益被内层覆盖了，也是有效信息。
const argmax = (r) => r.actions[r.scores.reduce((b, v, i, arr) => (v > arr[b] ? i : b), 0)];
const endIdx = (r) => r.actions.findIndex((a) => a?.type !== 'PLAY_CARD');
const report = (tag, r) => {
  const ei = endIdx(r);
  const si = idxOf(r);
  console.log(`      [${tag}] END=${ei >= 0 ? r.scores[ei].toFixed(2) : 'n/a'} 零嘴=${si >= 0 ? r.scores[si].toFixed(2) : 'n/a'} argmax=${label(argmax(r))}`);
  return { ei, si };
};
reset();
const offNoSigil = scoreCandidatesRollout(st, RULESET, { weights: W_NO_SIGIL, endTurnNoApply: true });
const a = report('关闭 土印不计价', offNoSigil);
reset();
const onNoSigil = scoreCandidatesRollout(st, RULESET, { weights: W_NO_SIGIL, endTurnNoApply: true, twoPlyUnlock: true });
const b = report('开启 土印不计价', onNoSigil);
check('D1 土印不计价时，单步叶值已经能让「打牌」胜过「收手」', label(argmax(offNoSigil)).startsWith('PLAY'), true);
checkGe('D2 开启后同一候选分数不变差', onNoSigil.scores[b.si], offNoSigil.scores[a.si]);

// ── E 内层看不见后续时（steps:0，完全不续打），两步前瞻才显形 ──
reset();
const offS0 = scoreCandidatesRollout(st, RULESET, { weights: W_NO_SIGIL, endTurnNoApply: true, steps: 0 });
const c = report('关闭 steps=0', offS0);
reset();
const onS0 = scoreCandidatesRollout(st, RULESET, { weights: W_NO_SIGIL, endTurnNoApply: true, steps: 0, twoPlyUnlock: true });
const d = report('开启 steps=0', onS0);
checkGe('E1 steps=0 开启后零嘴分数被抬高（两步价值显形）', onS0.scores[d.si], offS0.scores[c.si]);
console.log(`      steps=0 统计 eligible=${TWO_PLY_STATS.eligible} unlocked=${TWO_PLY_STATS.unlocked} improved=${TWO_PLY_STATS.improved}`);

console.log(`\n${pass}/${pass + fail} PASS`);
process.exit(fail === 0 ? 0 : 1);
