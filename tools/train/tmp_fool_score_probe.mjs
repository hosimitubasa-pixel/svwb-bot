// 【诊断】为什么新卡组（愚者增幅，deck 64）的 rollout 臂全线弱于 heur？
//
// bench 事实（1 seed × 40，镜像对 heur）：
//   heur 50.00 / r12base 32.50 / r12tuned 37.50 / r12phi 37.50 / r12learned 25.58 / r12mix1 27.50
// 连不依赖 learned 表的 r12base/r12tuned 都不到 heur 的 3/4 ⇒ 不是 V 表失配，
// 是**位置评分函数本身看不见这套卡组的收益**。
//
// 用户口径（verbatim）：
//   「不断出愚者，减对方血量上限，然后用655疾驰，明月花等斩杀。传承的意志可以复活愚者，
//     也可以解场，加攻。超进化要留给愚者，超进化后积极过牌，找愚者减上限。超进化前划水解场为主。」
//
// 本探针只做一件事：把三张关键牌的候选分数打印出来，和「结束回合」直接对比。
// 若「出愚者」的叶值低于「空过」，就坐实了病根——Φ 里没有任何"对手血量上限"维度，
// 1/1 的身材在 unitWeight/atkWeight/hpWeight 下几乎是零分甚至负分，
// 而它真正的价值（对手上限 −2、永久不可恢复）在 32 维特征里**完全不可见**。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const deckLib = loadDecks();
const DECK_INDEX = Number(process.env.PROBE_DECK ?? 64);
const deck = deckLib.decks[DECK_INDEX];

const CARDS = Array.isArray(lib) ? lib : (lib.cards ?? lib.list ?? []);
const nameOf = (id) => {
  const c = CARDS.find((x) => String(x?.id) === String(id));
  return c?.name ?? String(id);
};

const FOOL = '10503210'; // 大游戏世界（顺带看护符）
const FOOL2 = '10534110'; // 漫步的《愚者》·琳库露 1费 1/1
const HASTE = '10834110'; // 恩爱的大地·坦忒拉&拉缇卡 6费 5/5 疾驰
const ARO = '10534120'; // 明越花·阿罗 10费 4/4
const WILL = '10803310'; // 传承的意志 2费

const W = resolvePhi(deck);
// 对方生命值上限损失计价：PROBE_MAXHP 覆盖（默认不设 ⇒ 用卡组 phi / VALUE 默认 0）。
// 用来验证「愚者上限-2」在评分里是否真的产生了分差（改前恒为 0 分）。
const MAXHP_W = process.env.PROBE_MAXHP === undefined ? null : Number(process.env.PROBE_MAXHP);
if (MAXHP_W !== null && Number.isFinite(MAXHP_W)) W.oppMaxHpWeight = MAXHP_W;
// 前期打脸折价：PROBE_EARLY_UNTIL / PROBE_EARLY_SCALE 覆盖（默认不设 ⇒ 关闭）。
// 用来验证「前期不抢血」是否真的把 T4 那次打脸换成了解场/铺场。
const EARLY_UNTIL = process.env.PROBE_EARLY_UNTIL === undefined ? null : Number(process.env.PROBE_EARLY_UNTIL);
if (EARLY_UNTIL !== null && Number.isFinite(EARLY_UNTIL)) W.earlyFaceUntil = EARLY_UNTIL;
const EARLY_SCALE = process.env.PROBE_EARLY_SCALE === undefined ? null : Number(process.env.PROBE_EARLY_SCALE);
if (EARLY_SCALE !== null && Number.isFinite(EARLY_SCALE)) W.earlyFaceScale = EARLY_SCALE;
const KEY = resolvePhiKeyCards(deck);

/** A4 叶值：phi = positionValue(W)；mix1 = positionValue(W) + learnedPhiValue */
function mkOpts(mix, extra = {}) {
  const LEAF = { weights: W, keywords: KEYWORD_VALUE };
  // PROBE_OPPATK：叶值「敌方场面残留」罚项（rollout.js oppBoardAtkPenalty）。
  // 用来验证「解场溢出、不留场面」这条打法是否真的把回合末残留压下去。
  const oppAtk = process.env.PROBE_OPPATK === undefined ? null : Number(process.env.PROBE_OPPATK);
  return {
    keywords: KEYWORD_VALUE,
    weights: W,
    steps: Number(process.env.PROBE_STEPS ?? 12),
    ...(oppAtk !== null && Number.isFinite(oppAtk) ? { oppBoardAtkPenalty: oppAtk } : {}),
    ...extra,
    valueFn: (s) => {
      const v = learnedPhiValue(s, { weights: W, keyCards: KEY }, null);
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(s, LEAF) + mix * v;
    },
  };
}

const oppDecider = (s) => {
  const { actions, scores } = scoreCandidates(s, RULESET, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const ad = createMockAdapter({
  ruleset: RULESET,
  cards: lib,
  decks: [deck, deck],
  seed: Number(process.env.PROBE_SEED ?? 20260101),
  mySeat: 'first',
  maxTurns: 40,
  opponentDecider: oppDecider,
});

const st = () => ad.readState();

const fmt = (a) => {
  const p = [a.type];
  if (a.cardId) p.push(nameOf(a.cardId));
  if (a.handIndex != null) p.push(`hi=${a.handIndex}`);
  if (a.attackerIndex != null) p.push(`ai=${a.attackerIndex}`);
  if (a.modeIndex != null) p.push(`mode=${a.modeIndex}`);
  if (a.targetKind === 'LEADER') p.push('→脸');
  else if (a.targetIndex != null) p.push(`tgt=${a.targetIndex}`);
  if (a.mode) p.push(`evolve=${a.mode}`);
  return p.join(' ');
};

async function show(label, opts) {
  const s0 = await st();
  if (!show.__dbg) {
    show.__dbg = 1;
    console.log('  [debug] state keys =', Object.keys(s0).join(','));
    console.log('  [debug] typeof me =', typeof s0.me, '| me keys =', s0.me ? Object.keys(s0.me).join(',') : '(none)');
  }
  const { actions, scores } = scoreCandidatesRollout(s0, RULESET, opts);
  const rows = actions.map((a, i) => ({ a, i, s: scores[i] }));
  rows.sort((x, y) => y.s - x.s);
  const best = rows[0];
  const endTurn = rows.find((r) => r.a.type === 'END_TURN');
  console.log(`  [${label}] 候选 ${rows.length}，最优=${fmt(best.a)} ${best.s.toFixed(2)}` +
    (endTurn ? `，END_TURN=${endTurn.s.toFixed(2)}，差 ${(best.s - endTurn.s).toFixed(2)}` : '，无 END_TURN'));
  for (const r of rows.slice(0, 6)) console.log(`      ${fmt(r.a).padEnd(38)} ${r.s.toFixed(2)}`);
  return rows;
}

async function setup(hand, oppBoard = []) {
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.clearHand('me');
  for (const id of hand) ad.putInHand('me', id);
  for (const id of oppBoard) ad.putUnit('opponent', id);
  const me = (await st()).me;
  ad.setResourceTo('me', Math.max(10, me.maxResource ?? 10));
}

const cases = [
  { label: '空场·手上愚者×3', hand: [FOOL2, FOOL2, FOOL2], opp: [] },
  { label: '空场·手上愚者+传承', hand: [FOOL2, WILL], opp: [] },
  { label: '空场·手上655疾驰', hand: [HASTE], opp: [] },
  { label: '空场·手上明越花阿罗', hand: [ARO], opp: [] },
  { label: '空场·手上大游戏世界', hand: [FOOL, FOOL, FOOL], opp: [] },
];

// ---- Φ 敏感性 ------------------------------------------------------------------
// 上面 rollout 的结论是「所有候选同分」。若 Φ 对场面根本不敏感，那整棵续线树就是
// 常数，换任何 V 都救不回来。这一节把 Φ 的原始读数单独打出来。
const LEAF = { weights: W, keywords: KEYWORD_VALUE };
const phiOf = async () => positionValue(await st(), LEAF);
async function phiSens() {
  ad.clearHand('me');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  const v0 = await phiOf();
  ad.putUnit('me', ARO); // 4/4
  const v1 = await phiOf();
  ad.putUnit('me', HASTE); // 5/5 疾驰
  const v2 = await phiOf();
  ad.putUnit('opponent', ARO);
  const v3 = await phiOf();
  ad.setLeaderHealth('opponent', 10);
  const v4 = await phiOf();
  console.log('\n=== Φ 敏感性（weights=resolvePhi(deck64)，keywords=KEYWORD_VALUE）===');
  console.log(`  空场              ${v0.toFixed(2)}`);
  console.log(`  我方 4/4          ${v1.toFixed(2)}   Δ=${(v1 - v0).toFixed(2)}`);
  console.log(`  +我方 5/5 疾驰    ${v2.toFixed(2)}   Δ=${(v2 - v1).toFixed(2)}`);
  console.log(`  +敌方 4/4         ${v3.toFixed(2)}   Δ=${(v3 - v2).toFixed(2)}`);
  console.log(`  敌方血 20→10      ${v4.toFixed(2)}   Δ=${(v4 - v3).toFixed(2)}`);
  const sNow = await st();
  console.log(`  learned(V) 同局面  ${learnedPhiValue(sNow, { weights: W, keyCards: KEY }, null).toFixed(2)}`);
  console.log(`  权重表 = ${JSON.stringify(W)}`);
}
await phiSens();

for (const c of cases) {
  await setup(c.hand, c.opp);
  const me = (await st()).me;
  console.log(`\n【${c.label}】手牌 ${me.hand.length}，PP ${me.resource}/${me.maxResource}，血 ${me.health}`);
  await show('phi', mkOpts(0));
  await show('mix1', mkOpts(1));
}

// 第二组：对面上场后，出愚者是否变得更有吸引力（应当更有，因为能撞）
console.log('\n\n=== 对手场上有 5/5 时 ===');
const oppUnit = CARDS.find((c) => c?.type === 'minion' && Number(c.cost) === 5 && Number(c.atk) === 5 && Number(c.life) === 5);
if (oppUnit) {
  for (const c of cases.slice(0, 4)) {
    await setup(c.hand, [oppUnit.id]);
    const me = (await st()).me;
    console.log(`\n【${c.label} + 对面 5/5 ${oppUnit.name}】PP ${me.resource}`);
    await show('phi', mkOpts(0));
    await show('mix1', mkOpts(1));
  }
} else {
  console.log('  (卡库里没找到 5/5 5 费随从，跳过)');
}

// ---- --play：让 rollout 真打一局，看它在同分局面里到底做什么 ---------------
if (process.argv.includes('--play')) {
  const MIX = Number(process.env.PROBE_MIX ?? 1);
  const ad2 = createMockAdapter({
    ruleset: RULESET,
    cards: lib,
    decks: [deck, deck],
    seed: Number(process.env.PROBE_SEED ?? 20260101),
    mySeat: 'first',
    maxTurns: 40,
    opponentDecider: oppDecider,
  });
  const opts = mkOpts(MIX, {
    ...(Number(process.env.PROBE_APPLY ?? 1) === 1 ? { endTurnNoApply: true } : {}),
    ...(Number(process.env.PROBE_STOP ?? 0) === 1 ? { stopAtFoeTurn: 1 } : {}),
  });
  console.log(`\n\n=== --play  mix=${MIX}  deck=${DECK_INDEX} ${deck.name ?? ''} ` +
    `steps=${opts.steps} noApply=${opts.endTurnNoApply === true} stopFoe=${opts.stopAtFoeTurn ?? 0} ===`);

  const s0 = await ad2.readState();
  console.log(`  (诊断) activePlayer=${JSON.stringify(s0.activePlayer)} mySeat=${JSON.stringify(s0.mySeat)} turn=${s0.turn}`);
  let n = 0;
  let endTurnPicked = 0;
  while (!ad2.isOver() && n < 120) {
    const s = await ad2.readState();
    if (ad2.isOver()) break;
    const { actions, scores } = scoreCandidatesRollout(s, RULESET, opts);
    const i = argmaxIndex(scores);
    const a = actions[i] ?? { type: 'END_TURN' };
    const et = actions.findIndex((x) => x.type === 'END_TURN');
    const etTxt = et >= 0 ? scores[et].toFixed(2) : 'n/a';
    // 同分时 argmax 取第一个下标，「END_TURN 排第一」就变成无条件空过。
    const tied = actions.filter((_, k) => Math.abs(scores[k] - scores[i]) < 1e-9).length;
    if (a.type === 'END_TURN') endTurnPicked++;
    const handTxt = (s.me.hand ?? []).map((c) => `${c?.name ?? c?.cardName ?? c?.cardId ?? c?.id}(${c?.cost ?? '?'})`).join(' ');
    const bdTxt = (s.me.board ?? []).map((u) => `${u?.attack}/${u?.health}${u?.canAttack ? '*' : ''}`).join(' ') || '空';
    const obTxt = (s.opponent.board ?? []).map((u) => `${u?.attack}/${u?.health}`).join(' ') || '空';
    console.log(`T${String(s.turn).padStart(2)} PP${s.me.resource} hp${s.me.health}/${s.opponent.health} ` +
      `选=${fmt(a)} [${scores[i].toFixed(2)}] ET=${etTxt} 并列=${tied}/${actions.length}`);
    console.log(`     手[${handTxt}]`);
    console.log(`     我场[${bdTxt}] 敌场[${obTxt}]`);
    // 前若干步额外打印 top3 候选，看区分度
    if (n < 14) {
      const order = Array.from({ length: scores.length }, (_, k) => [k, Number(scores[k])])
        .sort((p, q) => q[1] - p[1]).slice(0, 3);

      console.log('     top3 ' + order.map(([k, v]) => `${fmt(actions[k])}=${v.toFixed(2)}`).join(' | '));
    }
    const r = await ad2.doAction(a);
    if (!r.ok) {
      console.log(`   ! 拒绝 ${JSON.stringify(a)} : ${r.note ?? ''}`);
      break;
    }
    n++;
  }
  const res = ad2.result();
  console.log(`结局 = ${JSON.stringify(res)}`);
  console.log(`我方累计选择 END_TURN ${endTurnPicked} 次 / 共 ${n} 步`);
}

