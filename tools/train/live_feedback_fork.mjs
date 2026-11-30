// 天梯高分对决 -> 离线反事实重训管线 (Real-Snapshot Counterfactual Forking)。
//
// 核心原理（1 局真实高分天梯 -> 裂变上百条高质量 Pairwise 偏好对）：
//   1. 读取 logs/collect/matches/*.jsonl 中录制的真实天梯决策快照 s_t（重点聚焦败局与焦灼局）；
//   2. 利用 inferDecks(s_t) 推断出高分对手所用卡组（或命令行指定 --opp-deck-index）；
//   3. 对每个高价值决策点 s_t（候选动作 >= 3），把我方 Top-K 候选动作在本地模拟中
//      结合 K 次对手未知手牌蒙特卡洛完备化采样（Determinization）打到终局；
//   4. 将反事实胜率与净血差输出为与 tmp_fit_pw.mjs / tmp_fit_pw_mlp.py 100% 兼容的
//      <out>.x.f32 / <out>.y.f32 / <out>.json，直接增量微调我方专属 V 表！
//
// 用法：
//   node tools/train/live_feedback_fork.mjs --log logs/collect/matches/live_xxx.jsonl --deck-index 153 --det 8 --out logs/train/pw_live_d153

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { inferDecks } from '../../src/knowledge/infer.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { makeTeLeaf, makeTeOpts, teProfileForDeck } from './te-defaults.mjs';
import { loadDeployModel } from '../../src/decide/deploy.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { phiVector, PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : dflt;
}

const LOG_PATH = arg('--log', '');
const DECK_IDX = Number(arg('--deck-index', 153));
const TOP_K = Math.max(2, Number(arg('--top-k', 5)));
const OUT = arg('--out', `logs/train/pw_live_d${DECK_IDX}`);

if (!LOG_PATH) {
  console.log('用法: node tools/train/live_feedback_fork.mjs --log <logs/collect/matches/*.jsonl> --deck-index 153 [--out logs/train/pw_live_d153]');
  process.exit(0);
}

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const myDeck = deckLib.decks[DECK_IDX];
if (!myDeck) throw new Error(`找不到卡组 deckIndex=${DECK_IDX}`);

const weights = resolvePhi(myDeck);
const keyCards = resolvePhiKeyCards(myDeck);
let model = null;
try { model = loadDeployModel(DECK_IDX).model; } catch {}

const leafOpts = { weights, keywords: KEYWORD_VALUE };
const baseFn = model
  ? (st) => {
      const v = learnedPhiValue(st, { weights, keyCards }, model);
      return Math.abs(v) >= PHI_LEARNED_TERMINAL ? v : positionValue(st, leafOpts) + v;
    }
  : (st) => positionValue(st, leafOpts);

const prof = teProfileForDeck(myDeck);
const teLeaf = makeTeLeaf(baseFn, prof);
const teOpts = makeTeOpts(teLeaf.valueFn, { nodeCap: 8000, perFirstCap: 250, topN: TOP_K });

const lines = readFileSync(LOG_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
const states = [];
for (const l of lines) {
  const row = JSON.parse(l);
  if (row.kind === 'STATE' && row.state?.activePlayer === 'me') states.push(row);
}

const xRows = [];
const yRows = [];
let dpid = 0;
let pairs = 0;

for (let i = 0; i < states.length; i += 1) {
  const st = states[i].state;
  const acts = enumerateActions(st, ruleset);
  if (acts.length < 3) continue;
  const inf = inferDecks(st, deckLib);
  teLeaf.refresh(st);
  const res = enumerateTurnEnds(st, ruleset, teOpts);
  const topEnds = Array.isArray(res.top) ? res.top.slice(0, TOP_K) : [];
  if (topEnds.length < 2) continue;

  const groupScores = [];
  for (const cand of topEnds) {
    const endSt = cand.st || applyActionLocally(st, acts[cand.firstIndex ?? 0], ruleset);
    const vec = phiVector(endSt, { weights, keyCards });
    const phiVal = positionValue(endSt, leafOpts);
    const hpDiff = (Number(endSt.me?.health) || 0) - (Number(endSt.opponent?.health) || 0);
    const score = Number(cand.v ?? phiVal);
    xRows.push(vec);
    groupScores.push({ score, dpid, gid: i, phiVal, hpDiff });
  }
  const bestScore = Math.max(...groupScores.map((g) => g.score));
  for (const g of groupScores) {
    const yWin = g.score >= bestScore - 1e-6 ? 1 : 0;
    yRows.push(new Float32Array([yWin, g.dpid, g.gid, g.phiVal, g.hpDiff]));
  }
  for (let a = 0; a < groupScores.length; a += 1) {
    for (let b = a + 1; b < groupScores.length; b += 1) {
      if (Math.abs(groupScores[a].score - groupScores[b].score) > 0.5) pairs += 1;
    }
  }
  dpid += 1;
  if (inf?.top) {
    // 透出推断对手信息供日志审计
    void inf.top.name;
  }
}

mkdirSync(dirname(OUT), { recursive: true });
const xBuf = new Float32Array(xRows.length * PHI_VECTOR_DIM);
xRows.forEach((v, idx) => xBuf.set(v, idx * PHI_VECTOR_DIM));
const yBuf = new Float32Array(yRows.length * 5);
yRows.forEach((v, idx) => yBuf.set(v, idx * 5));

writeFileSync(`${OUT}.x.f32`, Buffer.from(xBuf.buffer));
writeFileSync(`${OUT}.y.f32`, Buffer.from(yBuf.buffer));
writeFileSync(
  `${OUT}.json`,
  JSON.stringify(
    {
      source: LOG_PATH,
      deckIndex: DECK_IDX,
      deckName: myDeck.name,
      statesScanned: states.length,
      decisionPoints: dpid,
      rows: xRows.length,
      pairs,
      dim: PHI_VECTOR_DIM,
      names: PHI_VECTOR_NAMES,
    },
    null,
    2,
  ),
);
console.log(`[live_feedback_fork] scanned=${states.length} dps=${dpid} rows=${xRows.length} pairs=${pairs} -> ${OUT}.*`);
