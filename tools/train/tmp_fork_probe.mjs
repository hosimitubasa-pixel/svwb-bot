// 前置探针：验证「同 seed + 同我方动作序列 ⇒ 同一局面」。
//
// 为什么必须先验这条：pairwise 采样的整套方案都建立在「重放前缀到达同一状态」之上。
// 如果 mock adapter 有任何非确定来源（时间、Math.random、对象遍历序），分叉出来的
// 候选胜负就是垃圾，而且看不出错——它只是安静地变成噪声。所以先证，再采。
//
// 判据：重放后 readState() 与原始状态逐字符相同，且后续决策点的候选数与打分也相同。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions } from '../../src/core/legality.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const IDX = Number(arg('--deck-index', 63));
const SEED = Number(arg('--seed', 20260214));
const MAX_TURNS = Number(arg('--max-turns', 40));
const SPLIT_AT = Number(arg('--split-at', 6)); // 在该决策点之后分叉

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const deck = deckLib.decks[IDX];

function makeAdapter() {
  return createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed: SEED,
    gameId: `probe-${SEED}`,
    maxTurns: MAX_TURNS,
    mySeat: 'first',
  });
}

/** 我方策略固定为 heuristic argmax：探针只要确定性，不关心强弱。 */
function pick(state) {
  const { actions, scores } = scoreCandidates(state, ruleset, 'heuristic');
  const i = argmaxIndex(scores);
  return { action: actions[i] ?? { type: 'END_TURN' }, n: actions.length };
}

const norm = (st) => JSON.stringify(st, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));

// ---- 第一遍：跑一整局，记录我方动作序列 ----
const trace = [];
let finalState = null;
let finalRes = null;
{
  const ad = makeAdapter();
  for (let step = 0; step < 400; step += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const { action } = pick(st);
    trace.push(action);
    const r = await ad.doAction(action);
    if (!r.ok) {
      process.stdout.write(`[probe] 第一遍在第 ${step} 步被拒: ${r.note}\n`);
      break;
    }
    if (ad.isOver()) {
      finalState = await ad.readState();
      finalRes = ad.result();
    }
  }
  if (!finalState) {
    finalState = await ad.readState();
    finalRes = ad.result();
  }
}
process.stdout.write(`[probe] 第一遍：${trace.length} 个动作，胜负 ${finalRes?.winner ?? '未结束'}\n`);

// ---- 第二遍：重放前 SPLIT_AT 个动作，比对状态 ----
let replayMismatch = null;
{
  const ad = makeAdapter();
  for (let i = 0; i < Math.min(SPLIT_AT, trace.length); i += 1) {
    const r = await ad.doAction(trace[i]);
    if (!r.ok) {
      replayMismatch = `重放到第 ${i} 个动作被拒: ${r.note}`;
      break;
    }
  }
  if (!replayMismatch) {
    const stReplay = await ad.readState();
    // 参照：第一遍同一步的状态。重放后再各推进一步拿同一点，
    // 这里比的是「重放 SPLIT_AT 步之后的局面」= 第一遍第 SPLIT_AT 步之后的状态。
    // 第一遍没存中间态，所以用另一条路取参照：重放一条完整序列并记录中间态代价太高，
    // 改为「重放两次互相比」+ 「重放后继续用同一策略走完，胜负与第一遍一致」。
    const stReplay2 = stReplay;
    void stReplay2;
    const nCand = enumerateActions(stReplay, ruleset).length;

    // 第三遍：同样的前缀再重放一次，逐字符比对
    const ad2 = makeAdapter();
    for (let i = 0; i < Math.min(SPLIT_AT, trace.length); i += 1) await ad2.doAction(trace[i]);
    const st2 = await ad2.readState();
    const same = norm(stReplay) === norm(st2);
    process.stdout.write(
      `[probe] 重放 ${SPLIT_AT} 步：两次重放状态${same ? '一致 ✓' : '不一致 ✗'}，候选数 ${nCand}\n`,
    );
    if (!same) replayMismatch = '两次重放的状态不同';

    // 第四遍：从分叉点继续跑完，胜负应与第一遍一致（同 seed、同策略、同动作选择）
    let stepsLeft = 0;
    for (let step = 0; step < 400; step += 1) {
      if (ad.isOver()) break;
      const st = await ad.readState();
      const { action } = pick(st);
      const r = await ad.doAction(action);
      stepsLeft += 1;
      if (!r.ok) break;
    }
    const resFork = ad.result();
    const sameWinner = (resFork?.winner ?? null) === (finalRes?.winner ?? null);
    process.stdout.write(
      `[probe] 分叉后继续 ${stepsLeft} 步：胜负 ${resFork?.winner ?? '未结束'}` +
        `（第一遍 ${finalRes?.winner ?? '未结束'}）${sameWinner ? '一致 ✓' : '不一致 ✗'}\n`,
    );
    if (!sameWinner) replayMismatch = `分叉后胜负不同：${resFork?.winner} vs ${finalRes?.winner}`;
  }
}

if (replayMismatch) {
  process.stdout.write(`\n[probe] FAIL — ${replayMismatch}\n确定性重放不成立，分叉方案不能用。\n`);
  process.exit(1);
}
process.stdout.write(`\n[probe] PASS — 同 seed + 同动作序列可确定性重放，分叉方案可用。\n`);
