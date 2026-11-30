/**
 * 败局归因：A4（部署口径 r12mix1）对 heur 到底死在哪。
 *
 * 目的不是再调一个旋钮，而是找出「下一条该改什么」的事实依据。每条记录：
 *   - 谁赢、第几回合结束
 *   - 终局双方 HP / 场攻 / 场怪数 / 手牌 / 牌库 / PP
 *   - 我方「最后一帧」：死前那一回合开始时，我方 HP、敌方场攻、我方手牌张数、
 *     我方是否有可用的解场动作（enumerateActions 里能降敌场攻的）
 *
 * 分桶口径：
 *   ① win                      我方赢
 *   ② loss_lethal_no_clear     输，且死前那一帧**存在**解场动作却没解住（决策错）
 *   ③ loss_lethal_no_answer    输，且死前那一帧**没有任何**动作能降敌方场攻（牌/费不够）
 *   ④ loss_fatigue             输且我方牌库已空（抽空/疲劳）
 *   ⑤ loss_other               其它
 *
 * 用法：node tools/train/tmp_loss_diag.mjs --games 24 --seeds 20260101,20260102
 */
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { earthSigilTotal, earthSigilKeyword } from '../../src/core/dynamic.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);
const str = (k, d) => (argv.includes(k) ? String(argv[argv.indexOf(k) + 1]) : d);
const GAMES = num('--games', 24);
const MAX_TURNS = num('--max-turns', 40);
const SEEDS = str('--seeds', '20260101').split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
// 对手卡组：默认 -1 = 镜像（与 bench 的默认口径一致）
const OPP_DECK_INDEX = num('--opp-deck', -1);
// 我方卡组与 V 表混合系数（默认按 deck 130 的部署口径：pairwise 表 + λ=3）
const DECK_INDEX = num('--deck-index', 130);
const LAM = num('--lam', 3);
const PHI_MODEL_PATH = str('--phi-model', 'data/phi-learned-d130-pw.json');

const ruleset = await loadRuleset();
const cards = loadCards();
rememberEffects(cards);
const deckLib = loadDecks();
const deck = deckLib.decks[DECK_INDEX];
const w = resolvePhi(deck);
const KEY_CARDS = resolvePhiKeyCards(deck);
const leafOpts = { weights: w, keywords: KEYWORD_VALUE };

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();
// 土之印关键字（与奇美拉判据同源，不能靠猜 stack）
const SIGIL_KW = earthSigilKeyword(ruleset);

// ── 我方 = 部署口径（rollout + phi 表 + mix λ + steps 12 + wastePenalty 40）
const PHI_MODEL = LAM === 0 ? null : loadPhiModel(PHI_MODEL_PATH);
const leafFn = (st) => {
  if (LAM === 0) return positionValue(st, leafOpts);
  const v = learnedPhiValue(st, { weights: w, keyCards: KEY_CARDS }, PHI_MODEL);
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, leafOpts) + LAM * v;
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
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

// ── 对手 = bench 的 heur
const foeDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const byClass = new Map();
for (const d of deckLib.decks) if (d.class && !byClass.has(d.class)) byClass.set(d.class, d);
const foePool = OPP_DECK_INDEX >= 0 ? [deckLib.decks[OPP_DECK_INDEX]] : [deck];

const aliveList = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const sumAtk = (b) => aliveList(b).reduce((s, u) => s + (Number(u?.attack ?? u?.atk) || 0), 0);

/** 这一帧有没有「单个动作能降低敌方场攻/场怪数」。 */
function clearOptions(st) {
  const baseAtk = sumAtk(st?.opponent?.board);
  const baseN = aliveList(st?.opponent?.board).length;
  let n = 0;
  for (const a of enumerateActions(st, ruleset)) {
    if (a.type === endTurnName) continue;
    let ns = null;
    try { ns = applyActionLocally(st, a, ruleset); } catch { ns = null; }
    if (!ns) continue;
    if (sumAtk(ns?.opponent?.board) < baseAtk || aliveList(ns?.opponent?.board).length < baseN) n += 1;
  }
  return n;
}

/** 死前手牌画像：费用分布、能不能打出来、组合进度（土片数 / 增幅计数）。 */
function handProfile(st) {
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  const pp = Math.max(0, Number(st?.me?.resource) || 0);
  const items = hand.map((h) => `${Number(h?.cost) || 0}:${h?.name ?? '?'}`);
  const playable = hand.filter((h) => (Number(h?.cost) || 0) <= pp).length;
  const sigil = earthSigilTotal(st?.me, SIGIL_KW);
  const sb = hand.reduce((s, h) => s + (Number(h?.counters?.spellboost) || 0), 0);
  return { pp, n: hand.length, playable, sigil, sb, items };
}

function frame(st) {
  return {
    turn: Number(st?.turn) || 0,
    myHp: Number(st?.me?.health) || 0,
    oppHp: Number(st?.opponent?.health) || 0,
    oppAtk: sumAtk(st?.opponent?.board),
    oppN: aliveList(st?.opponent?.board).length,
    myAtk: sumAtk(st?.me?.board),
    myN: aliveList(st?.me?.board).length,
    hand: Number(st?.me?.handCount ?? (st?.me?.hand ?? []).length) || 0,
    deck: Number(st?.me?.deckCount) || 0,
    pp: Math.max(0, Number(st?.me?.resource) || 0),
  };
}

const bucket = { win: 0, lossClear: 0, lossNoAnswer: 0, lossFatigue: 0, lossOther: 0, draw: 0 };
const losses = [];
const wins = [];

async function runGame(gi, seed, seat, foeDeck) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, foeDeck], seed, mySeat: seat, maxTurns: MAX_TURNS, opponentDecider: foeDecider,
  });
  let prev = null;
  let guard = 0;
  // 土片轨迹：每个我方回合开始时记一次（同一 turn 只记第一次）
  const sigilTrack = new Map();
  while (!ad.isOver() && guard < 600) {
    guard += 1;
    const st = await ad.readState();
    const t = Number(st?.turn) || 0;
    if (!sigilTrack.has(t)) {
      sigilTrack.set(t, {
        sigil: earthSigilTotal(st?.me, SIGIL_KW),
        amu: (st?.me?.amulets ?? []).length,
        board: (st?.me?.board ?? []).length,
        hand: Number(st?.me?.handCount ?? (st?.me?.hand ?? []).length) || 0,
      });
    }
    const a = myDecider(st, ruleset);
    if (!a) break;
    prev = st;
    const r = await ad.doAction(a);
    if (!r?.ok) break;
  }
  const fin = await ad.readState();
  const f = frame(fin);
  const dead = f.myHp <= 0;
  const foeDead = f.oppHp <= 0;
  return {
    gi, seed, seat, foe: foeDeck?.name ?? foeDeck?.class ?? '?', f, prev, dead, foeDead,
    sigilTrack: Object.fromEntries(sigilTrack),
  };
}

for (const seed of SEEDS) {
  for (let gi = 0; gi < GAMES; gi += 1) {
    const seat = gi % 2 === 0 ? 'first' : 'second';
    const foeDeck = foePool[gi % foePool.length];
    // 每局派生独立 seed，否则同一 seed 会重放同一牌序（12 局 100% 全是同一局）
    const gseed = (((seed >>> 0) * 7919) + gi * 104729 + 13) >>> 0;
    let r;
    try {
      r = await runGame(gi, gseed, seat, foeDeck);
    } catch (e) {
      process.stdout.write(`  seed ${seed} game ${gi + 1}: 异常 ${e?.message ?? e}\n`);
      continue;
    }
    const pf = r.prev ? frame(r.prev) : null;
    let tag;
    if (r.foeDead && !r.dead) tag = 'win';
    else if (r.dead && r.foeDead) tag = 'draw';
    else if (r.dead) {
      if (pf && pf.deck === 0) tag = 'lossFatigue';
      else if (pf && clearOptions(r.prev) > 0) tag = 'lossClear';
      else if (pf) tag = 'lossNoAnswer';
      else tag = 'lossOther';
    } else if (r.f.turn >= MAX_TURNS) {
      // 超时按血量判，bench 记 draw
      tag = r.f.myHp > r.f.oppHp ? 'win' : 'draw';
    } else tag = 'lossOther';
    if (tag === 'win') bucket.win += 1;
    else if (tag === 'draw') bucket.draw += 1;
    else if (tag === 'lossClear') bucket.lossClear += 1;
    else if (tag === 'lossNoAnswer') bucket.lossNoAnswer += 1;
    else if (tag === 'lossFatigue') bucket.lossFatigue += 1;
    else bucket.lossOther += 1;

    if (tag !== 'win') {
      losses.push({
        tag, foe: r.foe, ...r.f, prev: pf, nClear: r.prev ? clearOptions(r.prev) : null,
        hp: r.prev ? handProfile(r.prev) : null, sigilTrack: r.sigilTrack,
      });
    } else {
      wins.push({ tag, foe: r.foe, ...r.f, sigilTrack: r.sigilTrack });
    }
    process.stdout.write(
      `  seed ${seed} g${String(gi + 1).padStart(2)} ${seat === 'first' ? '先' : '后'} vs ${r.foe}: `
      + `${tag}  t${r.f.turn} 我HP${r.f.myHp} 敌HP${r.f.oppHp} 我deck${r.f.deck}\n`,
    );
  }
}

const total = Object.values(bucket).reduce((a, b) => a + b, 0);
const pct = (n) => (total ? `${((n / total) * 100).toFixed(1)}%` : '-');
const played = bucket.win + bucket.lossClear + bucket.lossNoAnswer + bucket.lossFatigue + bucket.lossOther;
const wr = played ? ((bucket.win / played) * 100).toFixed(2) : '-';

process.stdout.write(`\n=== 败局归因（${total} 局，胜率 ${wr}%）===\n`);
process.stdout.write(`  ① 胜                                    ${String(bucket.win).padStart(3)}  ${pct(bucket.win)}\n`);
process.stdout.write(`  ② 负·死前有解场动作却没解住             ${String(bucket.lossClear).padStart(3)}  ${pct(bucket.lossClear)}\n`);
process.stdout.write(`  ③ 负·死前根本没有能降敌场攻的动作       ${String(bucket.lossNoAnswer).padStart(3)}  ${pct(bucket.lossNoAnswer)}\n`);
process.stdout.write(`  ④ 负·牌库抽空（疲劳）                   ${String(bucket.lossFatigue).padStart(3)}  ${pct(bucket.lossFatigue)}\n`);
process.stdout.write(`  ⑤ 负·其它                               ${String(bucket.lossOther).padStart(3)}  ${pct(bucket.lossOther)}\n`);
process.stdout.write(`  ⑥ 平/超时                               ${String(bucket.draw).padStart(3)}  ${pct(bucket.draw)}\n`);

if (losses.length) {
  const avg = (k, arr = losses) => (arr.length ? (arr.reduce((s, r) => s + (r[k] ?? 0), 0) / arr.length).toFixed(2) : '-');
  process.stdout.write(`\n  败局均值（${losses.length} 局）：终局 t${avg('turn')}  死前 我HP${avg('myHp')} 敌场攻${avg('oppAtk')}(怪${avg('oppN')}) 我手牌${avg('hand')} 我PP${avg('pp')} 我deck${avg('deck')}\n`);
  for (const tag of ['lossClear', 'lossNoAnswer', 'lossFatigue', 'lossOther']) {
    const arr = losses.filter((r) => r.tag === tag);
    if (!arr.length) continue;
    process.stdout.write(`    ${tag}: ${arr.length} 局  终局 t${avg('turn', arr)}  敌HP${avg('oppHp', arr)}  我场攻${avg('myAtk', arr)}  可解动作数${avg('nClear', arr)}\n`);
  }
  process.stdout.write(`\n  死前手牌画像（败局）：\n`);
  for (const r of losses) {
    const h = r.hp;
    if (!h) continue;
    process.stdout.write(
      `    t${String(r.turn).padStart(2)} ${r.tag.padEnd(13)} 我HP${String(r.myHp).padStart(3)} 敌HP${String(r.oppHp).padStart(3)} `
      + `pp${h.pp} 手${h.n}(可打${h.playable}) 土片${h.sigil} 增幅${h.sb}  ${h.items.join(' ')}\n`,
    );
  }
}

// ── 土片轨迹对照：胜局 vs 败局，按回合取均值
const turns = [4, 6, 8, 10, 12, 14, 16];
const meanOf = (arr, t, k) => {
  const v = arr.map((r) => r.sigilTrack?.[t]?.[k]).filter((x) => x !== undefined);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
process.stdout.write(`\n=== 场面容量轨迹（每个我方回合开始时；boardMax=5 且 场上=随从+护符）===\n`);
process.stdout.write(`  回合    胜:土片/护符/随从/手      败:土片/护符/随从/手\n`);
for (const t of turns) {
  const line = (arr) => {
    const s = meanOf(arr, t, 'sigil');
    if (s === null) return '      -        ';
    return `${s.toFixed(1).padStart(5)}/${meanOf(arr, t, 'amu').toFixed(1)}/${meanOf(arr, t, 'board').toFixed(1)}/${meanOf(arr, t, 'hand').toFixed(1)}`;
  };
  process.stdout.write(`  t${String(t).padStart(2)}    ${line(wins).padEnd(24)}${line(losses)}\n`);
}
// 「场上容量被护符占满」的回合占比 —— 此时 follower/amulet 一律不可打出
const satur = (arr) => {
  let sat = 0; let all = 0; let handLost = 0;
  for (const r of arr) {
    for (const [t, v] of Object.entries(r.sigilTrack ?? {})) {
      if (Number(t) < 4) continue;
      all += 1;
      if ((v.amu ?? 0) + (v.board ?? 0) >= 5) { sat += 1; handLost += Number(v.hand) || 0; }
    }
  }
  if (!all) return '-';
  const pct = ((sat / all) * 100).toFixed(1);
  return `${pct}% (${sat}/${all}) 满载时手牌均${sat ? (handLost / sat).toFixed(1) : 0}张`;
};
process.stdout.write(`  场上满载(随从+护符≥5)回合占比：\n`);
process.stdout.write(`    胜局 ${satur(wins)}\n    败局 ${satur(losses)}\n`);
