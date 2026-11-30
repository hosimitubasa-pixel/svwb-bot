// 量级探针（shaping-4）：用户新口径的两个量在真实对局里到底有多大、有没有区分度。
//
//   A. 「尽快找到一张安娜提玛」= p = 剩余张数 / deckCount。
//      要知道：无安娜提玛时的过牌机会有多少次、p 的实际区间，以及命中概率型加价
//      的量级（p 只有 0.08~0.2，所以系数必须放大一个量级才有作用）。
//   B. 「身材 × 疾驰/守护」叶值项的 spread。
//      **加在叶值上唯一有意义的条件是：同一决策点内不同候选的 bodyScore 不同。**
//      若 spread≈0（像 v3 的牌库增长维那样），剂量再大也改不了选择。
//      这里用一步浅模拟（applyActionLocally）保守估计 spread；真实 12 步 rollout 只会更大。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}
const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 8));
const MAX_TURNS = Number(arg('--max-turns', 40));
const MAX_STEPS = 400;
const ANA_ID = '10714110';
const ANA_TOTAL = 3;
const MAX_TRIG = 3;
const RESOURCE_TEXT = /抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/;

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

function handHasAna(st) {
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  return hand.some((c) => String(c?.cardId ?? '') === ANA_ID);
}
function emblemTrig(st) {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
  let trig = 0;
  for (const e of zone) {
    if (String(e?.grantCardId ?? e?.cardId ?? '') !== ANA_ID) continue;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd)) trig += Math.max(0, MAX_TRIG - cd);
  }
  return trig;
}
function hitProb(st) {
  let seen = 0;
  for (const zone of [st?.me?.hand, st?.me?.board, st?.me?.cemetery?.entries]) {
    if (!Array.isArray(zone)) continue;
    for (const u of zone) if (String(u?.cardId ?? '') === ANA_ID) seen += 1;
  }
  const dc = Number(st?.me?.deckCount ?? 0) || 0;
  const rem = Math.max(0, ANA_TOTAL - seen);
  return dc > 0 && rem > 0 ? rem / dc : 0;
}
function bodyScore(st) {
  let s = 0;
  const board = Array.isArray(st?.me?.board) ? st.me.board : [];
  for (const u of board) {
    const hp = Number(u?.health ?? u?.maxHealth ?? 0) || 0;
    const atk = Number(u?.attack ?? 0) || 0;
    if (hp <= 0) continue;
    const gr = Array.isArray(u?.grants) ? u.grants : [];
    const kw = Array.isArray(u?.keywords) ? u.keywords : [];
    const storm = gr.includes('canHitLeader') || kw.includes('疾驰');
    const ward = gr.includes('ward') || kw.includes('守护');
    if (!storm && !ward) continue;
    s += (atk + hp) * ((storm ? 1 : 0) + (ward ? 1 : 0));
  }
  return s;
}

const S = {
  games: 0, decisions: 0, turns: 0,
  // A：过牌找安娜提玛
  drawCandNoAna: 0, drawCandNoAnaP: [], drawPickNoAna: 0, drawPickNoAnaP: [],
  // B：身材×疾驰/守护 的 spread
  trigGe1Steps: 0, trigGe1BodyPos: 0, trigGe0BodyPos: 0,
  spreadSamples: [], spreadNonZero: 0, spreadMax: 0,
  bodyCandMean: [],
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260109 + gid * 7919,
    gameId: `probe-s4-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  let lastTurn = -1;
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const chosen = heuristicDecider(st, ruleset);
    const turn = Number(st?.turn) || 0;
    if (turn !== lastTurn) { S.turns += 1; lastTurn = turn; }
    S.decisions += 1;

    const hasAna = handHasAna(st);
    const trig = emblemTrig(st);
    const pNow = hitProb(st);
    if (trig >= 1) S.trigGe1Steps += 1;

    // 每个候选浅模拟一步后的 bodyScore（保守估计 spread）
    let bmin = Infinity;
    let bmax = -Infinity;
    for (const a of acts) {
      let nx = null;
      try { nx = applyActionLocally(st, a, ruleset); } catch { nx = null; }
      const b = nx ? bodyScore(nx) : bodyScore(st);
      if (b < bmin) bmin = b;
      if (b > bmax) bmax = b;
    }
    if (Number.isFinite(bmin) && Number.isFinite(bmax)) {
      const sp = bmax - bmin;
      S.spreadSamples.push(sp);
      if (sp > 0) S.spreadNonZero += 1;
      if (sp > S.spreadMax) S.spreadMax = sp;
      S.bodyCandMean.push((bmin + bmax) / 2);
    }
    const bNow = bodyScore(st);
    if (bNow > 0) { if (trig >= 1) S.trigGe1BodyPos += 1; else S.trigGe0BodyPos += 1; }

    // A：无安娜提玛时的过牌候选
    if (!hasAna) {
      for (const a of acts) {
        if (a?.type !== 'PLAY_CARD') continue;
        const hc = Array.isArray(st?.me?.hand) ? st.me.hand[Number(a?.handIndex)] : null;
        if (!hc || typeof hc.text !== 'string' || !RESOURCE_TEXT.test(hc.text)) continue;
        S.drawCandNoAna += 1;
        S.drawCandNoAnaP.push(pNow);
        const key = `${chosen?.type}|${chosen?.handIndex ?? ''}|${chosen?.cardId ?? ''}`;
        const akey = `${a?.type}|${a?.handIndex ?? ''}|${a?.cardId ?? ''}`;
        if (key === akey) { S.drawPickNoAna += 1; S.drawPickNoAnaP.push(pNow); }
      }
    }

    const r = await ad.doAction(chosen);
    if (!r.ok) break;
  }
  S.games += 1;
}

const q = (arr, p) => {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)))];
};
const mean = (arr) => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);

console.log(`\n=== 局数 ${S.games} / 决策点 ${S.decisions} / 我方回合 ${S.turns} ===`);
console.log('\n[A] 无安娜提玛时的过牌机会');
console.log(`  过牌候选 ${S.drawCandNoAna} 次（${(S.drawCandNoAna / Math.max(1, S.games)).toFixed(1)}/局），被选中 ${S.drawPickNoAna} 次`);
console.log(`  p 在已被选中的过牌上：mean ${mean(S.drawPickNoAnaP).toFixed(3)}  p10 ${q(S.drawPickNoAnaP, 0.1).toFixed(3)} / p50 ${q(S.drawPickNoAnaP, 0.5).toFixed(3)} / p90 ${q(S.drawPickNoAnaP, 0.9).toFixed(3)} / max ${q(S.drawPickNoAnaP, 1).toFixed(3)}`);
console.log(`  p 在全候选上：mean ${mean(S.drawCandNoAnaP).toFixed(3)}  min ${q(S.drawCandNoAnaP, 0).toFixed(3)} / max ${q(S.drawCandNoAnaP, 1).toFixed(3)}`);
console.log('  ⇒ 常数加价 drawBias 等价于 1.0×常数；概率加价系数 findBias 等价于 p×findBias，即 0.08~0.2×。');

console.log('\n[B] 身材×疾驰/守护');
console.log(`  纹章已激发≥1 的决策点 ${S.trigGe1Steps}（${(S.trigGe1Steps / Math.max(1, S.games)).toFixed(1)}/局），其中当前场面 bodyScore>0 的 ${S.trigGe1BodyPos}`);
console.log(`  纹章未激发但也 bodyScore>0 的决策点 ${S.trigGe0BodyPos}`);
console.log(`  同决策点内 bodyScore spread>0 的比例 ${(100 * S.spreadNonZero / Math.max(1, S.spreadSamples.length)).toFixed(1)}%  (n=${S.spreadSamples.length})`);
console.log(`  spread：mean ${mean(S.spreadSamples).toFixed(2)}  p50 ${q(S.spreadSamples, 0.5)}  p90 ${q(S.spreadSamples, 0.9)}  max ${S.spreadMax}`);
console.log(`  候选平均 bodyScore（bmin+bmax)/2：mean ${mean(S.bodyCandMean).toFixed(2)}`);
console.log('  ⇒ 系数 × spread 就是加价的实际摆动幅度；要与 Φ 的典型差分（数十~数百）同量级才改得动排序。');
