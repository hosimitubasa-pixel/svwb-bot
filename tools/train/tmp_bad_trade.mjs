// 探针：生产决策路径（scoreCandidatesRollout）里是否会出现「劣势交换」。
//
// 判定口径（严格版，只统计**真的有得选**的场合）：
//   1. 选中的动作是 ATTACK，且目标是敌方随从（不是主战者）；
//   2. 同一个 attackerIndex **同时存在** targetKind==='LEADER' 的候选
//      —— 否则那个随从是突进/不能打脸，根本谈不上「该打脸却打了怪」；
//   3. 再按「目标是否被打死」分层。没打死 = 白送伤害 + 浪费脸伤，是纯亏。
//
// 输出每个案例的分数对比：如果打脸项分数更高却被选中随从攻击，那是排序 bug；
// 如果随从项分数本来就更高，那是权重/boardValue 的定价问题。两者处置完全不同。
//
// 用法：node tools/train/tmp_bad_trade.mjs --games 10 --deck 130 --opp-deck 0
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { KEYWORD_VALUE, positionValue, boardValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 10));
const SEED0 = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const SHOW = Number(arg('show', 12));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const TUNE = { ...resolveActionTuning(deck) };
const KC_EV = Array.isArray(TUNE.evolveKeyCards) && TUNE.evolveKeyCards.length ? TUNE.evolveKeyCards : null;
delete TUNE.evolveKeyCards;
const LAM = Number(deck?.phiMixLambda ?? 1) || 1;

const pvOf = (st) => positionValue(st, { weights: W, keywords: KEYWORD_VALUE });
const lvOf = (st) => learnedPhiValue(st, { weights: W, keyCards: KC }, MODEL);
const OPTS = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  ...(KC_EV ? { keyCards: KC_EV } : {}),
  ...TUNE,
  valueFn: (st) => {
    const v = lvOf(st);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return pvOf(st) + LAM * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const uS = (u) => `${u.name ?? u.cardId}(${u.atk ?? u.attack}/${u.hp ?? u.health})`;
const bS = (b) => (Array.isArray(b) && b.length ? b.map(uS).join(' ') : '-');
const hS = (h) => (Array.isArray(h) && h.length ? h.map((c) => `${c.name ?? c.cardId}(${c.cost})`).join(' ') : '-');

const isAtk = (x) => x?.type === 'ATTACK';
const nAtk = { total: 0, leaderAvail: 0, pickedFollower: 0, killed: 0, notKilled: 0 };
const cases = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (SEED0 + g) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
    numEnvs: 1, seed, maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  for (let guard = 0; guard < 6000; guard += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0] ?? [];
    if (!st || !acts.length) break;
    const mine = st.activePlayer === 'me';
    let want = null;
    if (mine) {
      want = scoreCandidatesRollout(st, ruleset, OPTS);
      const bi = argmaxIndex(want.scores);
      const pick = want.actions[bi];
      // ── 统计 ──
      if (isAtk(pick) && pick.targetKind !== 'LEADER') {
        const canFace = want.actions.some((x) => isAtk(x) && x.targetKind === 'LEADER'
          && x.attackerIndex === pick.attackerIndex);
        if (canFace) {
          nAtk.total += 1;
          const target = st.opponent.board[pick.targetIndex];
          const nx = applyActionLocally(st, pick, ruleset);
          const still = nx.opponent.board.find((u) => u.uid === target?.uid);
          const faceIdx = want.actions.findIndex((x) => isAtk(x) && x.targetKind === 'LEADER'
            && x.attackerIndex === pick.attackerIndex);
          const faceScore = faceIdx >= 0 ? want.scores[faceIdx] : null;
          const myAfter = nx.me.board.find((u) => u.uid === st.me.board[pick.attackerIndex]?.uid);
          const killed = !still;
          if (killed) nAtk.killed += 1; else nAtk.notKilled += 1;
          if (!killed || cases.length < SHOW) {
            cases.push({
              seed, turn: st.turn, killed,
              my: uS(st.me.board[pick.attackerIndex]),
              tgt: target ? uS(target) : '?',
              myAfter: myAfter ? uS(myAfter) : '我方被破坏',
              tgtAfter: still ? uS(still) : '被破坏',
              pickScore: want.scores[bi], faceScore,
              myHp: st.me.health, oppHp: st.opponent.health,
              board: bS(st.me.board), oboard: bS(st.opponent.board), hand: hS(st.me.hand),
              res: `${st.me.resource}/${st.me.maxResource}`,
              oppBoardVal: boardValue(st.opponent.board, { weights: W, keywords: KEYWORD_VALUE }).toFixed(2),
            });
          }
        }
      }
    }
    const wa = want ? want.actions[argmaxIndex(want.scores)] : heurDecide(st);
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(wa));
    if (a < 0) { const e = acts.findIndex((x) => x?.type === 'END_TURN'); a = e >= 0 ? e : acts.length - 1; }
    const res = await env.step([a]);
    if (res?.termReason?.[0] != null) break;
    await env.observe();
  }
}

console.log(`\n=== 统计（${GAMES} 局，deck ${MAIN} vs deck ${OPP}，λ=${LAM}）===`);
console.log(`同一 attacker 有打脸选项、却选中「打随从」：${nAtk.total} 次`);
console.log(`  ├ 目标被破坏（有效交换）：${nAtk.killed}`);
console.log(`  └ 目标没打死（白送伤害）：${nAtk.notKilled}`);
console.log(`\n=== 案例（最多显示 ${SHOW} 条，未打死的全部显示）===`);
for (const c of cases) {
  const flag = c.killed ? '换掉' : '★没打死';
  const cmp = c.faceScore == null ? 'n/a' : (c.pickScore >= c.faceScore ? `随从分更高 +${(c.pickScore - c.faceScore).toFixed(2)}` : `打脸分更高 +${(c.faceScore - c.pickScore).toFixed(2)} ←排序异常`);
  console.log(`\n[${flag}] seed ${c.seed} t${c.turn}  HP 我${c.myHp} 敌${c.oppHp}  PP ${c.res}`);
  console.log(`  手[${c.hand}]`);
  console.log(`  我场[${c.board}]`);
  console.log(`  敌场[${c.oboard}] (boardValue=${c.oppBoardVal})`);
  console.log(`  选中：${c.my} → ${c.tgt}  ⇒  我${c.myAfter} / 敌${c.tgtAfter}`);
  console.log(`  分数：随从 ${c.pickScore.toFixed(2)} / 打脸 ${c.faceScore == null ? 'n/a' : c.faceScore.toFixed(2)}  【${cmp}】`);
}
