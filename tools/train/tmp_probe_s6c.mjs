// 冒烟探针（shaping-11 / 方向 2）：跨回合 rollout 是否真的跨了。
//
// 方向 1（期数项写进叶值）已用 8 个剂量、2 种实现测死（全 −3.4~−4.3pp，t≈−5）。
// 方向 2 改的是搜索边界而不是打分函数：遇 END_TURN 真的应用（于是纹章 countdown
// 递减、回合末结算真的跑），再合成我方下一回合起点继续走。
//
// 上 bench 之前必须先证明三件事，否则又是「开关打开但逐位不变」：
//   1. 叶值的 turn 真的推进了（+2 且手方回到 me）
//   2. 纹章的 countdown 真的变小了（回合末触发真的被模拟出来）
//   3. steps 真的变长了（不是提前 break）
//
// 同时必须检查一件反向风险：跨回合后叶值口径是否仍然同量纲 ——
// 非 END_TURN 候选靠自然打到 END_TURN 来跨，若它们来不及跨（步数耗尽），
// 就会退回「本回合中途」的老时点，与已跨的候选错位。所以这里单独统计
// 「跨成功的候选占比」。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { rolloutTo } from '../../src/decide/rollout.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}
const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 3));
const MAX_TURNS = Number(arg('--max-turns', 40));
const MAX_STEPS = 400;
const STEPS = Number(arg('--steps', 8));
const ANA_ID = '10714110';
const MAX_TRIG = 3;

const ruleset = await loadRuleset();
const cards = loadCards();
const deck = loadDecks().decks[IDX];

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

function emblemState(st) {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
  let count = 0;
  let cdMin = null;
  for (const e of zone) {
    if (String(e?.grantCardId ?? e?.cardId ?? '') !== ANA_ID) continue;
    count += 1;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd) && (cdMin === null || cd < cdMin)) cdMin = cd;
  }
  return { count, cdMin };
}

const S = {
  games: 0, decisions: 0, embPos: 0, cands: 0,
  turnedAhead: 0,       // cross=1 的 turn > cross=0 的 turn
  turnedSame: 0,
  cdSmaller: 0, cdSame: 0, cdUnknown: 0,
  stepsLonger: 0, stepsSame: 0,
  activeOpp: 0,         // cross=1 叶值手方仍是 opponent（= 跨失败）
  cross01: 0, cross11: 0, crossOther: 0,
  fuel: 0,              // cross=1 叶值处 PP
  samples: [],
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260109 + gid * 7919,
    gameId: `probe-s6c-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const chosen = heuristicDecider(st, ruleset);
    S.decisions += 1;

    if (emblemState(st).count > 0) {
      S.embPos += 1;
      for (const a of acts) {
        let nx = null;
        try { nx = applyActionLocally(st, a, ruleset); } catch { nx = null; }
        if (!nx) continue;
        let r0, r1;
        try { r0 = rolloutTo(nx, ruleset, { steps: STEPS }); } catch { continue; }
        try { r1 = rolloutTo(nx, ruleset, { steps: STEPS, crossTurns: 1 }); } catch { continue; }
        S.cands += 1;

        const t0 = Number(r0.state?.turn) || 0;
        const t1 = Number(r1.state?.turn) || 0;
        if (t1 > t0) S.turnedAhead += 1;
        else S.turnedSame += 1;

        const c0 = emblemState(r0.state);
        const c1 = emblemState(r1.state);
        if (c0.cdMin !== null && c1.cdMin !== null) {
          if (c1.cdMin < c0.cdMin) S.cdSmaller += 1;
          else S.cdSame += 1;
        } else S.cdUnknown += 1;

        if ((r1.crossed ?? 0) > (r0.crossed ?? 0)) S.cross1 += 1;
        else if ((r1.crossed ?? 0) === 0) S.cross01 += 1;
        else S.crossOther += 1;

        if (r1.steps > r0.steps) S.stepsLonger += 1;
        else S.stepsSame += 1;
        if (r1.state?.activePlayer === 'opponent') S.activeOpp += 1;

        const pp = Number(r1.state?.me?.resource);
        if (Number.isFinite(pp)) S.fuel += pp;

        if (S.samples.length < 10) {
          S.samples.push(
            `${String(a?.type ?? '?')} t${t0}->${t1} cd${c0.cdMin}->${c1.cdMin} ` +
            `steps${r0.steps}->${r1.steps} crossed${r1.crossed ?? 0}`,
          );
        }
      }
    }

    const r = await ad.doAction(chosen);
    if (!r.ok) break;
  }
  S.games += 1;
}

const pct = (n, d) => `${(100 * n / Math.max(1, d)).toFixed(1)}%`;
console.log(`\n=== 局数 ${S.games} / 决策点 ${S.decisions} / 纹章在场 ${S.embPos} / 候选 ${S.cands} ===`);
console.log(`\n[1] turn 推进：变晚 ${S.turnedAhead} (${pct(S.turnedAhead, S.cands)})  未变 ${S.turnedSame} (${pct(S.turnedSame, S.cands)})`);
console.log(`[2] countdown 变小：${S.cdSmaller} (${pct(S.cdSmaller, S.cdSmaller + S.cdSame)})  未变 ${S.cdSame}  不可比 ${S.cdUnknown}`);
console.log(`[3] steps 变长：${S.stepsLonger} (${pct(S.stepsLonger, S.cands)})  未变 ${S.stepsSame}`);
console.log(`[4] 跨回合次数 cross=1：${S.cross1} (${pct(S.cross1, S.cands)})  cross=0：${S.cross01} (${pct(S.cross01, S.cands)})  其它 ${S.crossOther}`);
console.log(`[5] 叶值手方仍是 opponent（跨失败/停在翻转态）：${S.activeOpp} (${pct(S.activeOpp, S.cands)})`);
console.log(`[6] cross=1 叶值平均 PP：${(S.fuel / Math.max(1, S.cands)).toFixed(2)}`);
console.log(`\n样例：`);
for (const x of S.samples) console.log('  ' + x);
