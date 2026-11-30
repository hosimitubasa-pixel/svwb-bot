/**
 * 满场帧的场地成分 + 打脸行为归因。
 *
 * 问题（用户提出）：场上如果已经满格随从，为什么不直接打脸？
 * 这要求先拆清两件此前混在一起的事：
 *   ① 满场那 5 格到底是随从还是护符（土之印 / 神域的物证）
 *   ② 满场回合里，我方随从有没有真的在攻击主战者；没打是「不能打」还是「没选择打」
 *
 * 口径与 bench 的 r12mix1 一致（phi 表 + learned mix + steps 12 + waste40），
 * 对手默认 heur 镜像。
 *
 * 用法：node tools/train/tmp_field_probe.mjs --games 6 --seeds 20260101,20260102
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const str = (k, d) => (argv.includes(k) ? String(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 6);
const MAX_TURNS = num('--max-turns', 40);
const SEEDS = str('--seeds', '20260101').split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const OPP_DECK_INDEX = num('--opp-deck', -1);

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[63];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };

const CAP = Number(ruleset.boardMax ?? ruleset.raw?.board?.max ?? 5) || 5;
const CHIMERA = '11034120';
const EVIDENCE = '神域的物证';

const leafFn = (st) => {
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS });
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + v;
};
const myOpts = {
  weights: w,
  keywords: KEYWORD_VALUE,
  valueFn: leafFn,
  steps: 12,
  wastePenalty: 40,
  endTurnNoApply: deck?.phiEndTurnNoApply === true,
};
const myDecider = (state, rs) => {
  const { actions, scores } = scoreCandidatesRollout(state, rs, myOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const foeDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const foePool = OPP_DECK_INDEX >= 0 ? [deckLib.decks[OPP_DECK_INDEX]] : [deck];

// ---- 汇总
const S = {
  turns: 0, satTurns: 0, nearTurns: 0,
  satAttackers: 0, satAtkTotal: 0,
  satFaceAtkCount: 0, satFaceAtkDmg: 0, satUnitAtkCount: 0,
  satNoFaceAtk: 0,          // 有可攻击随从却一次脸都没打
  satChimeraInHand: 0, satNoFaceWithChimera: 0,
  satEndPP: 0, satEndPPSum: 0,
  evidenceSum: 0, activations: 0, atkSum: 0,
  actByName: new Map(),
  perTurn: new Map(),
  comp: new Map(),          // 满场格子的卡名计数
  compFollower: 0, compAmulet: 0,
  // 败局对照
  lossSatTurns: 0, lossSatNoFace: 0, lossSatAtkTotal: 0, lossSatEndPPSum: 0,
};
const samples = [];

const bump = (m, k, d = 1) => m.set(k, (m.get(k) ?? 0) + d);

function snapshot(st) {
  const board = Array.isArray(st?.me?.board) ? st.me.board : [];
  const amulets = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  const atkTotal = board.reduce((s, u) => s + (Number(u?.attack) || 0), 0);
  const attackers = board.filter((u) => (Number(u?.attack) || 0) > 0 && u?.attackedThisTurn !== true).length;
  return {
    turn: Number(st?.turn) || 0,
    field: board.length + amulets.length,
    board: board.map((u) => u?.name ?? '?'),
    amulets: amulets.map((u) => u?.name ?? '?'),
    evidence: amulets.filter((u) => String(u?.name ?? '') === EVIDENCE).length,
    attackerCount: attackers,
    atkTotal,
    chimera: hand.some((h) => String(h?.cardId) === CHIMERA),
  };
}

async function runGame(seed, seat, foeDeck) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foeDeck], seed, mySeat: seat, maxTurns: MAX_TURNS, opponentDecider: foeDecider,
  });
  const turns = [];
  let curTurn = null;
  let rec = null;
  let guard = 0;
  const flush = () => {
    if (rec) turns.push(rec);
    rec = null;
  };
  while (!ad.isOver() && guard < 800) {
    guard += 1;
    const st = await ad.readState();
    const t = Number(st?.turn) || 0;
    if (st?.activePlayer === 'me' && t !== curTurn) {
      flush();
      curTurn = t;
      rec = { ...snapshot(st), faceAtkCount: 0, faceAtkDmg: 0, unitAtkCount: 0, activations: 0, endPP: null, ended: false };
    }
    const a = myDecider(st, ruleset);
    if (!a) break;
    if (rec) {
      if (a.type === 'ATTACK') {
        const atk = Number(st?.me?.board?.[a.attackerIndex]?.attack) || 0;
        if (a.targetKind === 'LEADER') { rec.faceAtkCount += 1; rec.faceAtkDmg += atk; }
        else rec.unitAtkCount += 1;
      } else if (a.type === 'ACTIVATE') {
        rec.activations = (rec.activations ?? 0) + 1;
        const nm = st?.me?.amulets?.[a.amuletIndex]?.name ?? '?';
        S.actByName.set(nm, (S.actByName.get(nm) ?? 0) + 1);
      } else if (a.type === 'END_TURN') {
        rec.endPP = Number(st?.me?.resource) || 0;
        rec.ended = true;
      }
    }
    const r = await ad.doAction(a);
    if (!r?.ok) break;
  }
  flush();
  const fin = await ad.readState();
  return { turns, myHp: Number(fin?.me?.health) || 0, oppHp: Number(fin?.opponent?.health) || 0 };
}

const bucket = { win: 0, loss: 0, draw: 0 };
for (const seed of SEEDS) {
  for (let gi = 0; gi < GAMES; gi += 1) {
    const seat = gi % 2 === 0 ? 'first' : 'second';
    const foeDeck = foePool[gi % foePool.length];
    const gseed = (((seed >>> 0) * 7919) + gi * 104729 + 13) >>> 0;
    let r;
    try { r = await runGame(gseed, seat, foeDeck); } catch (e) {
      process.stdout.write(`  seed ${seed} g${gi + 1} 异常 ${e?.message ?? e}\n`);
      continue;
    }
    let key = null;
    if (r.myHp <= 0 && r.oppHp <= 0) key = null;
    else if (r.myHp <= 0) key = 'loss';
    else if (r.oppHp <= 0) key = 'win';
    if (!key) { bucket.draw += 1; continue; }
    bucket[key] += 1;
    const isLoss = key === 'loss';
    for (const t of r.turns) {
      S.turns += 1;
      S.evidenceSum += t.evidence;
      S.activations += t.activations ?? 0;
      S.atkSum += t.atkTotal;
      {
        const k = Math.min(18, Math.max(1, t.turn));
        const b = S.perTurn.get(k) ?? { n: 0, field: 0, sat: 0, board: 0, amulet: 0, ev: 0 };
        b.n += 1;
        b.field += t.field;
        b.board += t.board.length;
        b.amulet += t.amulets.length;
        b.ev += t.evidence;
        if (t.field >= CAP) b.sat += 1;
        S.perTurn.set(k, b);
      }
      if (t.field >= CAP - 1) S.nearTurns += 1;
      if (t.field < CAP) continue;
      S.satTurns += 1;
      S.satAttackers += t.attackerCount;
      S.satAtkTotal += t.atkTotal;
      S.satFaceAtkCount += t.faceAtkCount;
      S.satFaceAtkDmg += t.faceAtkDmg;
      S.satUnitAtkCount += t.unitAtkCount;
      if (t.ended) { S.satEndPP += 1; S.satEndPPSum += t.endPP ?? 0; }
      for (const n of t.board) { bump(S.comp, n); S.compFollower += 1; }
      for (const n of t.amulets) { bump(S.comp, n); S.compAmulet += 1; }
      if (t.chimera) {
        S.satChimeraInHand += 1;
        if (t.attackerCount > 0 && t.faceAtkCount === 0) S.satNoFaceWithChimera += 1;
      }
      if (t.attackerCount > 0 && t.faceAtkCount === 0) S.satNoFaceAtk += 1;
      if (isLoss) {
        S.lossSatTurns += 1;
        S.lossSatAtkTotal += t.atkTotal;
        if (t.ended) S.lossSatEndPPSum += t.endPP ?? 0;
        if (t.attackerCount > 0 && t.faceAtkCount === 0) S.lossSatNoFace += 1;
      }
      if (samples.length < 14) {
        samples.push(`  t${t.turn} 场${t.field}/${CAP} 攻${t.atkTotal}(可动${t.attackerCount})`
          + ` 打脸${t.faceAtkCount}次/${t.faceAtkDmg}伤 打怪${t.unitAtkCount} 余PP${t.endPP ?? '-'}`
          + ` 奇美拉${t.chimera ? 'Y' : '-'} | 随从[${t.board.join(',')}] 护符[${t.amulets.join(',')}]`);
      }
    }
    process.stdout.write(`\r  ${key} 已跑 ${bucket.win + bucket.loss} 局…`);
  }
}
process.stdout.write('\n\n');

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');
const avg = (a, b) => (b > 0 ? (a / b).toFixed(2) : '-');

console.log(`=== 满场帧（${bucket.win}胜/${bucket.loss}负/${bucket.draw}和）===`);
console.log(`  我方回合帧 ${S.turns}，满场帧 ${S.satTurns} (${pct(S.satTurns, S.turns)})，${CAP - 1} 格帧 ${S.nearTurns}`);
console.log(`  满场帧平均：场攻 ${avg(S.satAtkTotal, S.satTurns)}，可动随从 ${avg(S.satAttackers, S.satTurns)}，`
  + `打脸 ${avg(S.satFaceAtkCount, S.satTurns)} 次/${avg(S.satFaceAtkDmg, S.satTurns)} 伤，`
  + `打怪 ${avg(S.satUnitAtkCount, S.satTurns)} 次`);
console.log(`  满场帧里「有可动随从却一次脸也没打」：${S.satNoFaceAtk}/${S.satTurns} (${pct(S.satNoFaceAtk, S.satTurns)})`);
console.log(`  其中手上还有奇美拉：${S.satNoFaceWithChimera}/${S.satChimeraInHand} (${pct(S.satNoFaceWithChimera, S.satChimeraInHand)})`);
console.log(`  满场回合结束时剩余 PP 均值：${avg(S.satEndPPSum, S.satEndPP)}`);
console.log(`  败局满场帧 ${S.lossSatTurns}：场攻 ${avg(S.lossSatAtkTotal, S.lossSatTurns)}，`
  + `不打脸 ${S.lossSatNoFace} (${pct(S.lossSatNoFace, S.lossSatTurns)})，余PP ${avg(S.lossSatEndPPSum, S.lossSatTurns)}`);
console.log(`  满场格子成分：随从 ${S.compFollower} 格 / 护符 ${S.compAmulet} 格`);
console.log(`  全帧均值：我方场攻 ${avg(S.atkSum, S.turns)}，在场『神域的物证』${avg(S.evidenceSum, S.turns)} 张，`
  + `每回合【启动】${avg(S.activations, S.turns)} 次`);
const actTop = [...S.actByName.entries()].sort((a, b) => b[1] - a[1]);
const actSum = actTop.reduce((s, [, c]) => s + c, 0);
console.log('  【启动】按被启动的护符分类：');
for (const [n, c] of actTop) console.log(`    ${String(c).padStart(5)}  ${pct(c, actSum)}  ${n}`);

console.log('\n=== 按回合看我方场格占用（检验「8 费后对手会清我们的场」）===');
console.log('  回合   帧数   平均场格   随从格   护符格   满场率   在场证物');
for (const k of [...S.perTurn.keys()].sort((a, b) => a - b)) {
  const b = S.perTurn.get(k);
  if (b.n < 5) continue;
  console.log(`  t${String(k).padStart(2)}  ${String(b.n).padStart(5)}   `
    + `${(b.field / b.n).toFixed(2).padStart(7)}   ${(b.board / b.n).toFixed(2).padStart(6)}   `
    + `${(b.amulet / b.n).toFixed(2).padStart(6)}   ${pct(b.sat, b.n).padStart(6)}   ${(b.ev / b.n).toFixed(2).padStart(6)}`);
}
const top = [...S.comp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
for (const [n, c] of top) console.log(`    ${String(c).padStart(5)}  ${n}`);
console.log('\n=== 样例帧 ===');
for (const s of samples) console.log(s);
