// 量级探针（shaping-6）：期数项「本回合末这一次纹章触发」到底有没有决策点内方差。
//
// 判据来自前两轮的教训：附五里 7 个加价项全部无效，其中 `combo3Bias` 的失败原因是
// 「同一回合内所有已达标候选拿到同一个常数」⇒ 改不动它们彼此的排序。所以任何新项
// 在上 bench 之前必须先回答一件事：**同一决策点内不同候选拿到的值是否不同**。
// 若 spread≈0（像 Φ v3 的牌库增长维那样 0.0%），剂量再大也无效。
//
// 这里测的项：
//   expectTrig = 本回合末会不会兑现一次纹章触发
//                · countdown 在 rolled.state 上变小 ⇒ 已兑现，1
//                · 否则看 counters.combo（turn 作用域）是否 ≥ 门槛 ⇒ 收手就会兑现
//   value      = expectTrig × deckCount      （bias 吸收随从占比与「抽到才用得上」的折扣）
//
// rollout 用 `rolloutTo`（steps=12，内层 heuristic），与 bench 的 r12mix1 同结构。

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
const GAMES = Number(arg('--games', 4));
const MAX_TURNS = Number(arg('--max-turns', 40));
const MAX_STEPS = 400;
const STEPS = Number(arg('--steps', 12));
const ANA_ID = '10714110';
const MAX_TRIG = 3;
const COMBO_MIN = Number(arg('--combo-min', 3));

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
  let trig = 0;
  for (const e of zone) {
    if (String(e?.grantCardId ?? e?.cardId ?? '') !== ANA_ID) continue;
    count += 1;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd)) trig += Math.max(0, MAX_TRIG - cd);
  }
  return { count, trig };
}
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const deckOf = (st) => Number(st?.me?.deckCount ?? 0) || 0;

const S = {
  games: 0, decisions: 0, turns: 0,
  embPos: 0,          // 纹章在场的决策点
  embPosLive: 0,      // 其中仍有剩余吟唱
  spreadNonZero: 0,   // expectTrig 在候选间有差异的点
  spreadSamples: [],
  trigValSamples: [], // 有差异点时，1 与 0 的候选各占多少
  deckSamples: [],
  endTrigOnes: 0, endTrigZeros: 0, endN: 0,
  otherTrigOnes: 0, otherTrigZeros: 0, otherN: 0,
  leftTrigs: [],
  noneLeft: 0,
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260109 + gid * 7919,
    gameId: `probe-s6-${gid}`,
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

    const before = emblemState(st);
    if (before.count > 0) {
      S.embPos += 1;
      const leftBefore = Math.max(0, MAX_TRIG - before.trig);
      S.leftTrigs.push(leftBefore);
      if (leftBefore > 0) {
        S.embPosLive += 1;
        const vals = [];
        const deckNs = [];
        for (const a of acts) {
          let nx = null;
          try { nx = applyActionLocally(st, a, ruleset); } catch { nx = null; }
          if (!nx) continue;
          let rolled;
          try { rolled = rolloutTo(nx, ruleset, { steps: STEPS }); } catch { rolled = { state: nx }; }
          const after = emblemState(rolled.state);
          const leftAfter = Math.max(0, MAX_TRIG - after.trig);
          let et = 0;
          if (leftAfter > 0) {
            if (after.trig > before.trig) et = 1;
            else if (comboOf(rolled.state) >= COMBO_MIN) et = 1;
          }
          vals.push(et);
          deckNs.push(deckOf(rolled.state));
          const isEnd = String(a?.type ?? '').includes('END') || String(a?.type ?? '') === 'END_TURN';
          if (isEnd) { S.endN += 1; if (et) S.endTrigOnes += 1; else S.endTrigZeros += 1; }
          else { S.otherN += 1; if (et) S.otherTrigOnes += 1; else S.otherTrigZeros += 1; }
        }
        if (vals.length) {
          const ones = vals.reduce((x, v) => x + v, 0);
          const zeros = vals.length - ones;
          const sp = (ones > 0 && zeros > 0) ? 1 : 0;
          S.spreadSamples.push(sp);
          if (sp) S.spreadNonZero += 1;
          if (sp) S.trigValSamples.push(`${ones}/${vals.length}`);
          for (const d of deckNs) if (d > 0) S.deckSamples.push(d);
        }
      } else {
        S.noneLeft += 1;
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
console.log(`纹章在场决策点 ${S.embPos}（${(S.embPos / Math.max(1, S.games)).toFixed(2)}/局），其中仍有剩余吟唱 ${S.embPosLive}，已到期 ${S.noneLeft}`);
console.log(`剩余吟唱分布：p50 ${q(S.leftTrigs, 0.5)}  p90 ${q(S.leftTrigs, 0.9)}  max ${q(S.leftTrigs, 1)}`);
console.log(`\n[判据] 同决策点内 expectTrig 有差异的比例：${(100 * S.spreadNonZero / Math.max(1, S.spreadSamples.length)).toFixed(1)}%  (n=${S.spreadSamples.length})`);
console.log(`  有差异的点里 (触发候选数/候选总数)：${S.trigValSamples.slice(0, 12).join(' ')}`);
console.log(`\n  END_TURN 候选：${S.endN} 个，其中 expectTrig=1 的 ${S.endTrigOnes}（${(100 * S.endTrigOnes / Math.max(1, S.endN)).toFixed(1)}%）`);
console.log(`  其它候选：${S.otherN} 个，其中 expectTrig=1 的 ${S.otherTrigOnes}（${(100 * S.otherTrigOnes / Math.max(1, S.otherN)).toFixed(1)}%）`);
console.log(`\ndeckCount（叶值处）：mean ${mean(S.deckSamples).toFixed(1)}  p10 ${q(S.deckSamples, 0.1)}  p50 ${q(S.deckSamples, 0.5)}  p90 ${q(S.deckSamples, 0.9)}`);
console.log('  ⇒ 该项的加价幅度 = bias × deckCount；与 Φ 典型差分（数十~数百）对比决定 bias 量级。');
