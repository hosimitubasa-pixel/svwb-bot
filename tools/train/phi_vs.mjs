// 我方卡组 × 对手卡组 的 Φ 交互效应诊断（异卡组对局）。
//
// 要回答的唯一问题：**同一套我方卡组，对不同对手的「最优 Φ」是不是不一样？**
//   · 若每套对手上 sigilWeight=1.5 的增益都 ≈ +6~8 pp ⇒ Φ 不依赖对手，
//     用户设想的「对手 → 权重」矩阵没有信息空间，方向可以收工；
//   · 若显著分化（如对快攻 +10、对控制 −2）⇒ 矩阵有空间，且分化模式告诉我们
//     「该按对手的哪个特征分档」。
//
// 与 phi_perdeck.mjs 的分工：那边是 `deckMode: 'mirror'` + `deckPool: [单套]`，
// 测的是「这套卡组的内战里 Φ 值多少」；这里用 `deckMode: 'vsPool'` + 
// `deckPool: [我方, 对手]`，测的是「这套卡组打**那套**对手时 Φ 值多少」。
// 镜像对局里对手手里的牌和我方完全同构，天然测不出「对手依赖」—— 这正是本脚本存在的理由。
//
// 统计口径与 phi_perdeck 一致：同一对手内 tuned → tuned+sg 是同一组开局、同 seed / 同 K /
// 同座位交替，只换我方表，因此**差值可以按对看**；跨对手的绝对值不可比（那是卡组强弱差）。
//
// 用法：
//   node tools/train/phi_vs.mjs --deck-index 63 --opps 116,11,70,28 --games 800
//   node tools/train/phi_vs.mjs --deck-index 63 --opps 26 --games 2000 --steps 12

import { performance } from 'node:perf_hooks';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { VALUE, KEYWORD_VALUE, TUNED_VALUE } from '../../src/decide/heuristic.js';
import { resolvePhi, describeDeckPhi } from '../../src/decide/deck-phi.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

const GAMES = Number(arg('--games', 800));
const K = Number(arg('--k', 8));
const SEED = Number(arg('--seed', 20260101));
const STEPS = Number(arg('--steps', 12));
const IDX = Number(arg('--deck-index', -1));
// 我方对局形态：rollout = A4（与 phi_perdeck / phi_sweep 同口径）。
const ME = sarg('--me', 'rollout');
// 对手列表（全池 0 起索引，逗号分隔）。默认取 4 套费用曲线最极端的 ——
// 116 龙 2.13（最快）/ 11 精灵 2.65 / 70 梦魇 2.85 / 28 主教 5.88（最慢）。
// 选极端而不是随机，是为了最大化「风格差异 → Φ 最优值差异」的暴露概率。
const OPPS = sarg('--opps', '116,11,70,28')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n >= 0);

if (!Number.isInteger(IDX) || IDX < 0) {
  process.stderr.write(`--deck-index 必须是 0 起的整数（收到 ${arg('--deck-index', '')}）\n`);
  process.exit(4);
}
if (OPPS.length === 0) {
  process.stderr.write(`--opps 至少给一个对手索引（收到 ${arg('--opps', '')}）\n`);
  process.exit(4);
}
if (ME !== 'rollout' && ME !== 'heuristic') {
  process.stderr.write(`未知 --me ${ME}（可选 rollout|heuristic）\n`);
  process.exit(4);
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const pool = deckLib.decks.slice(); // 对手与我都用全池索引，避免两套编号
if (IDX >= pool.length) {
  process.stderr.write(`--deck-index ${IDX} 越界（全池只有 ${pool.length} 套）\n`);
  process.exit(4);
}
const myDeck = pool[IDX];

// 两张表：tuned 为基线，tuned+sg 为本次要检验的「按卡组/按对手特化」假设。
// sg 的取值沿用 fit-deck-phi.mjs 的 SIGIL_WEIGHT，保持单一来源。
const TABLES = [
  { key: 'tuned', weights: TUNED_VALUE, handWeight: 0 },
  { key: 'tuned+sg1.5', weights: { ...TUNED_VALUE, sigilWeight: 1.5 }, handWeight: 0 },
];

/** 对手固定 A0 形态 + 默认表：与 phi_sweep 的 `--opp-me heuristic` 同一口径。 */
const oppDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

async function runCell(oppDeck, weights, handWeight = 0) {
  const env = new VectorEnv({
    ruleset,
    cards,
    // decks[0] 是我方、decks[1] 是对手（见 mock-game.js L3181），vsPool 据此固定我方
    deckPool: [myDeck, oppDeck],
    cardIdx,
    numEnvs: K,
    seed: SEED,
    maxTurns: 40,
    opponentDecider: oppDecider,
    seatMode: 'alternate',
    deckMode: 'vsPool',
  });
  const opts = { steps: STEPS, weights, keywords: KEYWORD_VALUE, handWeight, inner: 'heuristic' };
  const tally = { me: 0, opponent: 0, draw: 0, bad: 0 };
  const t = performance.now();
  const guard = Math.ceil((GAMES * 400) / K) + 1000;
  for (let s = 0; s < guard; s += 1) {
    if (env.stats.episodes >= GAMES) break;
    await env.observe();
    const choice = new Int32Array(K);
    for (let i = 0; i < K; i += 1) {
      const acts = env.actions[i];
      if (!acts || acts.length === 0) {
        choice[i] = -1;
        continue;
      }
      const st = env.stateAt[i];
      const a =
        ME === 'heuristic'
          ? argmaxIndex(scoreCandidates(st, ruleset, 'heuristic', opts).scores)
          : argmaxIndex(scoreCandidatesRollout(st, ruleset, opts).scores);
      choice[i] = Number.isInteger(a) && a >= 0 && a < acts.length ? a : -1;
    }
    const { termReason } = await env.step(choice);
    for (const w of termReason) {
      if (w === null) continue;
      if (w === 'me') tally.me += 1;
      else if (w === 'opponent') tally.opponent += 1;
      else if (w === 'draw') tally.draw += 1;
      else tally.bad += 1;
    }
  }
  const secs = (performance.now() - t) / 1000;
  const decided = tally.me + tally.opponent;
  return { ...tally, secs, winRate: decided > 0 ? tally.me / decided : NaN };
}

const myCards = Array.isArray(myDeck.cards) ? myDeck.cards : [];
const myN = myCards.reduce((s, c) => s + (c.count ?? 1), 0);
const loadMs = performance.now() - t0;

process.stderr.write(
  `[我方 ${IDX}] ${myDeck.class ?? '?'} / ${myDeck.name ?? '(无名)'}` +
    `（${myCards.length} 种 ${myN} 张）  ${GAMES} 局/格  K=${K}  me=${ME}` +
    `  Φ=${describeDeckPhi(myDeck)}\n`,
);

// 逐对手跑两格。汇总里只报「增益」（tuned+sg − tuned），不报跨对手绝对胜率差。
const summary = [];
for (const oi of OPPS) {
  const oppDeck = pool[oi];
  if (!oppDeck) {
    process.stderr.write(`跳过对手 ${oi}：全池没有这套\n`);
    continue;
  }
  const oppCards = Array.isArray(oppDeck.cards) ? oppDeck.cards : [];
  const oppN = oppCards.reduce((s, c) => s + (c.count ?? 1), 0);
  process.stderr.write(
    `\n  对手 ${oi} ${oppDeck.class ?? '?'} / ${oppDeck.name ?? '(无名)'}` +
      `（${oppCards.length} 种 ${oppN} 张，avgCost ${oppDeck.avgCost ?? '-'}）\n`,
  );
  const cells = {};
  for (const t of TABLES) {
    const cell = await runCell(oppDeck, t.weights, t.handWeight ?? 0);
    cells[t.key] = cell;
    const wr = (cell.winRate * 100).toFixed(2);
    console.log(
      `PHI_VS\t${IDX}\t${oi}\t${t.key}\t${wr}\t` +
        `${cell.me}\t${cell.opponent}\t${cell.draw}\t${cell.bad}\t${cell.secs.toFixed(1)}`,
    );
    process.stderr.write(
      `    ${t.key.padEnd(12)} ${wr}%  （${cell.me}胜 ${cell.opponent}负 ${cell.draw}平）` +
        `  ${cell.secs.toFixed(0)} s\n`,
    );
  }
  const gain = (cells['tuned+sg1.5'].winRate - cells['tuned'].winRate) * 100;
  summary.push({ oi, name: oppDeck.name, avgCost: oppDeck.avgCost, gain });
  console.log(
    `PHI_VS_GAIN\t${IDX}\t${oi}\t${gain.toFixed(2)}\t` +
      `${(cells['tuned'].winRate * 100).toFixed(2)}\t${(cells['tuned+sg1.5'].winRate * 100).toFixed(2)}`,
  );
}

// 汇总：增益的极差是「对手依赖」的直接度量。
if (summary.length > 0) {
  const gains = summary.map((s) => s.gain);
  const min = Math.min(...gains);
  const max = Math.max(...gains);
  const mean = gains.reduce((a, b) => a + b, 0) / gains.length;
  process.stderr.write(
    `\n[汇总] ${summary.length} 套对手的 sigil 增益：` +
      `min ${min.toFixed(2)} / mean ${mean.toFixed(2)} / max ${max.toFixed(2)} pp` +
      `  极差 ${(max - min).toFixed(2)} pp\n`,
  );
  for (const s of summary) {
    process.stderr.write(
      `  ${String(s.oi).padEnd(4)} ${String(s.avgCost ?? '-').padEnd(5)}` +
        ` ${(s.name ?? '').slice(0, 18).padEnd(20)} ${s.gain >= 0 ? '+' : ''}${s.gain.toFixed(2)} pp\n`,
    );
  }
  console.log(`PHI_VS_SPREAD\t${IDX}\t${min.toFixed(2)}\t${mean.toFixed(2)}\t${max.toFixed(2)}`);
}
process.stderr.write(`[总计] ${((performance.now() - t0) / 1000).toFixed(0)} s  加载 ${loadMs.toFixed(0)} ms\n`);
