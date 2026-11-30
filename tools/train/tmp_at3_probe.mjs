// 探针：贝尔铁佐（10924120，attackTimes:3）上场后一回合到底能攻击几次？
//
// 用法：
//   node tools/train/tmp_at3_probe.mjs --games 20 --seed 77001 [--cost 3] [--evolve 1]
//
//   --cost N   内存里把贝尔铁佐的费用改成 N（不写文件），让它早点上场、便于观察。
//              缺省 3。传 --cost 0 表示不改（用真实 10 费）。
//   --evolve 1 场上有贝尔铁佐且还有超进化点时，强制先超进化它（默认 1）。
//
// 我方决策被强制成「贝尔铁佐优先」：能超进化就先超进化，能打就先打，
// 手里有就先出，其余交给 heuristic。目的是**测机制**，不是测强度。
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { TUNED_VALUE, KEYWORD_VALUE } from '../../src/decide/heuristic.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 20));
const SEED0 = Number(arg('seed', 77001));
const COST = Number(arg('cost', 3));
const DO_EVOLVE = Number(arg('evolve', 1)) !== 0;
const DI = Number(arg('deck', 129));
const MAX_TURNS = Number(arg('max-turns', 40));
const BEL = '10924120';

const { decks } = await loadDecks();
const deck = decks[DI];
if (!deck) throw new Error(`deck 缺失: ${DI}`);
const ruleset = await loadRuleset();
const cardsDb = await loadCards();
const IDX = new Map((cardsDb.cards ?? []).map((c) => [String(c.id), c]));
const nm = (id) => IDX.get(String(id))?.name ?? `#${id}`;

const bel = IDX.get(BEL);
if (!bel) throw new Error('卡库缺贝尔铁佐');
const realCost = Number(bel.cost);
if (COST > 0) bel.cost = COST;
console.log(`贝尔铁佐：真实费用 ${realCost}，本次用 ${COST > 0 ? COST : realCost}；attackTimes=${bel.attackTimes}`);

const isBel = (u) => String(u?.cardId) === BEL;
const POLICY = String(arg('policy', 'force'));
const pickForced = (st, tag) => {
  if (POLICY === 'rollout') {
    const board0 = st?.me?.board ?? [];
    const bi0 = board0.findIndex(isBel);
    if (bi0 >= 0) {
      sepSeen.push(Number(st?.me?.sepRemaining));
      const bu = board0[bi0];
      belFrames.push({ left: Number(bu?.attacksLeft ?? -1), per: Number(bu?.attacksPerTurn ?? -1), can: bu?.canAttack === true });
      if (!evoSample) {
        const evs0 = scoreCandidates(st, ruleset, 'heuristic').actions
          .filter((a) => /EVOLVE/.test(String(a.type)));
        if (evs0.length) evoSample = evs0.map((a) => JSON.stringify(a));
      }
    }
    const { actions: ra, scores: rs } = scoreCandidatesRollout(st, ruleset, {
      weights: TUNED_VALUE, keywords: KEYWORD_VALUE, steps: 12,
    });
    const p0 = ra?.length ? ra[argmaxIndex(rs)] : null;
    if (bi0 >= 0) {
      const atkAvail = (ra ?? []).filter((a) => a.type === 'ATTACK' && a.attackerIndex === bi0);
      belFrames[belFrames.length - 1].avail = atkAvail.length;
      belFrames[belFrames.length - 1].chosen = p0?.type === 'ATTACK' && p0?.attackerIndex === bi0;
    }
    return p0 ? { a: p0, why: 'rollout' } : null;
  }
  const { actions } = scoreCandidates(st, ruleset, 'heuristic');
  const board = st?.me?.board ?? [];
  const bi = board.findIndex(isBel);
  const idxOf = (a) => a.attackerIndex ?? a.index ?? a.unitIndex ?? a.targetIndex;
  if (bi >= 0) {
    sepSeen.push(Number(st?.me?.sepRemaining));
    if (!evoSample) {
      const evs = actions.filter((a) => /EVOLVE/.test(String(a.type)));
      if (evs.length) evoSample = evs.map((a) => JSON.stringify(a));
    }
  }
  if (bi >= 0 && DO_EVOLVE && (Number(st?.me?.sepRemaining) || 0) > 0) {
    const ev = actions.find((a) => (a.type === 'EVOLVE' || a.type === 'SUPER_EVOLVE')
      && idxOf(a) === bi && (a.mode === 'super' || a.type === 'SUPER_EVOLVE'));
    if (ev) return { a: ev, why: '超进化贝尔铁佐' };
  }
  if (bi >= 0) {
    const face = actions.find((a) => a.type === 'ATTACK' && a.attackerIndex === bi && a.targetKind === 'LEADER');
    if (face) return { a: face, why: '贝尔铁佐打脸' };
    const any = actions.find((a) => a.type === 'ATTACK' && a.attackerIndex === bi);
    if (any) return { a: any, why: '贝尔铁佐打随从' };
  }
  const play = actions.find((a) => a.type === 'PLAY_CARD' && String(a.cardId) === BEL);
  if (play) return { a: play, why: '出贝尔铁佐' };
  const { actions: acts, scores } = scoreCandidates(st, ruleset, 'heuristic');
  if (!acts?.length) return { a: { type: 'END_TURN' }, why: '结束' };
  return { a: acts[argmaxIndex(scores)] ?? { type: 'END_TURN' }, why: 'heuristic' };
};

const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  if (!actions?.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const belFrames = [];
const sepSeen = [];
let evoSample = null;
let played = 0;        // 出现过贝尔铁佐的对局
let superEvo = 0;      // 超进化次数
let everOnBoard = 0;   // 至少一次看到它在场
const perTurnAttacks = []; // 每个「我方回合」它的攻击次数
const attackLeftSeq = [];  // 每次攻击后的 attacksLeft
let maxAttacksOneTurn = 0;
const turnPlayed = [];
const wins = { win: 0, lose: 0, draw: 0 };

for (let gid = 0; gid < GAMES; gid += 1) {
  const seed = SEED0 + gid * 7919;
  const first = gid % 2 === 0;
  const ad = createMockAdapter({
    ruleset, cards: cardsDb, decks: [deck, deck], seed,
    gameId: `at3-${gid}`, maxTurns: MAX_TURNS, mySeat: first ? 'first' : 'second',
    opponentDecider: oppPick,
  });
  let st = await ad.readState();
  let guard = 0;
  let thisGameSawBel = false;
  let sawSuper = false;
  let curTurn = -1;
  let curAttacks = 0;
  const flushTurn = () => {
    if (curTurn >= 0 && thisGameSawBel) {
      perTurnAttacks.push(curAttacks);
      if (curAttacks > maxAttacksOneTurn) maxAttacksOneTurn = curAttacks;
    }
    curAttacks = 0;
  };
  while (!ad.isOver() && guard++ < 80) {
    // ---- 我方回合 ----
    for (let i = 0; i < 220; i += 1) {
      const live = st?.me?.board ?? [];
      const b = live.find(isBel);
      if (b) {
        if (!thisGameSawBel) { thisGameSawBel = true; played += 1; }
        if (curTurn < 0) { curTurn = Number(st.turn) || 0; turnPlayed.push(curTurn); }
        if (b.evolved && !sawSuper) { sawSuper = true; superEvo += 1; }
      }
      const { a, why } = pickForced(st, 'me');
      if (a?.type === 'END_TURN') break;
      const r = await ad.doAction(a);
      if (!r?.ok) {
        console.log(`  [${a?.type} 被拒 ${r?.note ?? ''}]`);
        await ad.doAction({ type: 'END_TURN' });
        break;
      }
      st = await ad.readState();
      const b2 = (st?.me?.board ?? []).find(isBel);
      if (b2 && why.startsWith('贝尔铁佐打')) {
        curAttacks += 1;
        attackLeftSeq.push(Number(b2.attacksLeft ?? -99));
      }
      if (ad.isOver()) break;
    }
    flushTurn();
    curTurn = -1;
    if (ad.isOver()) break;
    const r = await ad.doAction({ type: 'END_TURN' });
    if (!r?.ok) break;
    st = await ad.readState();
  }
  flushTurn();
  if (thisGameSawBel) everOnBoard += 1;
  const fin = await ad.readState().catch(() => null);
  const foe = fin?.opponent?.health ?? 1;
  const mine = fin?.me?.health ?? 1;
  if (foe <= 0) wins.win += 1; else if (mine <= 0) wins.lose += 1; else wins.draw += 1;
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
console.log('');
console.log(`对局 ${GAMES} 局`);
console.log(`出场对局 ${played}（${(played / GAMES * 100).toFixed(1)}%），真的上过场 ${everOnBoard}`);
console.log(`超进化次数 ${superEvo}（${(superEvo / Math.max(1, played)).toFixed(2)}/出场局）`);
console.log(`首次上场回合均值 ${avg(turnPlayed).toFixed(2)}（样本 ${turnPlayed.length}）`);
console.log(`我方回合攻击次数：均值 ${avg(perTurnAttacks).toFixed(2)}，最大 ${maxAttacksOneTurn}，样本 ${perTurnAttacks.length}`);
const dist = new Map();
for (const n of perTurnAttacks) dist.set(n, (dist.get(n) ?? 0) + 1);
console.log(`  分布 ${[...dist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}次:${v}`).join(' ')}`);
const ldist = new Map();
for (const n of attackLeftSeq) ldist.set(n, (ldist.get(n) ?? 0) + 1);
console.log(`  攻击后 attacksLeft 分布 ${[...ldist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
console.log(`结果 胜 ${wins.win} / 负 ${wins.lose} / 平 ${wins.draw}`);
const sdist = new Map();
for (const n of sepSeen) sdist.set(n, (sdist.get(n) ?? 0) + 1);
console.log(`它在场时的 sepRemaining 分布 ${[...sdist.entries()].sort((a, b) => a[0] - b[0]).map(([k, v]) => `${k}:${v}`).join(' ')}`);
const availN = belFrames.filter((f) => (f.avail ?? 0) > 0).length;
const chosenN = belFrames.filter((f) => f.chosen).length;
console.log(`rollout 下它在场帧 ${belFrames.length}：有攻击选项 ${availN}，真的选了攻击 ${chosenN}`);
console.log(`  在场帧样本 ${JSON.stringify(belFrames.slice(0, 6))}`);
console.log(`EVOLVE 动作示例 ${evoSample ? evoSample.slice(0, 4).join(' ') : '（从未出现）'}`);


