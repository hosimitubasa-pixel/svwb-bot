// 离线自对弈：用有状态的 mock-game 适配器跑完整对局，产出原始对战日志。
//
// 用途是给经验挖掘（src/memory/lessons.js）攒原料，不是评估强度：
// mock-game 的「身材白板模拟」意味着这些对局的胜负不能用来评价卡组或单卡。
//
// 两条必须知道的失真（都源于白板模拟，不是本脚本的 bug）：
//   1. 对局长度约 17~30 个我方回合，真实对局只有 8~12 —— 因为法术与入场曲全无效果，
//      伤害只能靠从者慢慢蹭。日志里的「第几回合」不能映射到真实对局的同一阶段。
//   2. 由此推出的经验只对「局面类型」可信（守护打不打得穿、斩杀线够不够），
//      对「时间压力」不可信。
//
// 决策走纯启发式（等价于 --dry），不调 LLM —— 自对弈要跑几百局，逐回合调 API 没有意义。
// 每局每回合的记录默认落盘到 logs/<gameId>.jsonl（用 --no-log 关掉）。

import { pathToFileURL } from 'node:url';

import { createMockAdapter } from '../src/adapter/mock-game.js';
import { assertNoHiddenInfo } from '../src/adapter/index.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadDecks } from '../src/knowledge/decks.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { runTurn, endedTurn } from '../src/loop/game-loop.js';
import { MatchMemory, loadLessons } from '../src/memory/store.js';

function argNum(flag, def) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}

/** 跑完一整局。返回结果与过程统计。 */
async function playOne({ ruleset, cards, decks, seed, lessonLib, noLog, mySeat }) {
  const adapter = createMockAdapter({ ruleset, cards, decks, seed, mySeat });
  // 自对弈没有 LLM 参与，rendered 没有追溯价值，只会让日志膨胀约 30 倍。
  // 但 state 必须留：这些日志的用途是当离线经验挖掘的局面样本，
  // 没有 state 就无法重放 mineFromTurn 的判据。
  const memory = new MatchMemory(`selfplay-${String(seed).padStart(3, '0')}`, {
    compact: true,
    snapshot: true,
  });
  const record = noLog ? null : memory;
  let decisions = 0;
  let turnsPlayed = 0;
  let actions = 0;

  // 外层 = 每个我方回合；内层 = 该回合内的连续决策。
  // 内层循环是必须的：启发式的降级路径一次只给一个最优动作，一回合只做一件事会把对局
  // 拖到 40 回合以上（真实对局 8~12 回合），那样挖出来的节奏经验就是假的。
  while (!adapter.isOver() && turnsPlayed < 200) {
    turnsPlayed += 1;
    let ended = false;
    while (!ended && !adapter.isOver()) {
      const state = assertNoHiddenInfo(await adapter.readState());
      if (state.activePlayer !== 'me') {
        throw new Error(`readState 返回了非我方回合（activePlayer=${state.activePlayer}），mock-game 的回合推进有 bug`);
      }
      memory.sync(state);

      const r = await runTurn(state, { adapter, memory: record, dry: true, ruleset, lessonLib });
      decisions += 1;

      // 执行失败必须立刻收手：状态没变，再决策一次还会选出同一个动作，内层循环就转死了
      if (r.execution?.[r.executed[0]] !== 'ok') break;
      // 降级路径在没有正分动作时会退到 END_TURN —— 那一步已经结束了回合，不能再补一次。
      if (endedTurn(r)) {
        ended = true;
        break;
      }
      // fallbackPlan 取的是「第一个非 END_TURN 候选」，即启发式排在最前的那个
      const chosen = r.candidates.find((c) => c.id === r.executed[0]) ?? null;
      // 没有正收益动作就收手——这既是真实打法，也是「不为了花光 PP 而打负收益牌」的纪律
      if (!chosen || (chosen.score ?? 0) <= 0) break;
      actions += 1;
    }
    if (!ended && !adapter.isOver()) await adapter.doAction({ type: 'END_TURN' });
  }

  const result = adapter.result();
  return {
    gameId: memory.gameId,
    result,
    decisions,
    turnsPlayed,
    actions,
    // 牌库抽干之后才分胜负 = 这局的中后期在真实对局里根本不存在，挖掘时要能识别出来
    fatigued: (result?.fatigue?.me ?? 0) > 0 || (result?.fatigue?.opponent ?? 0) > 0,
    diagnostics: adapter.diagnostics(),
  };
}

async function main() {
  const games = argNum('--games', 20);
  const seed0 = argNum('--seed', 1);
  const quiet = process.argv.includes('--quiet');
  const noLog = process.argv.includes('--no-log');

  const ruleset = await loadRuleset();
  const cards = loadCards();
  const lib = loadDecks();
  const lessonLib = loadLessons();

  // 只用 40 张的完整卡组，避免半成品污染对局
  const pool = lib.decks.filter((d) => (d.cards ?? []).reduce((n, c) => n + (c.count ?? 0), 0) === 40);
  if (pool.length < 2) throw new Error(`可用卡组不足：只有 ${pool.length} 套 40 张卡组`);

  const tally = { me: 0, opponent: 0, draw: 0 };
  const reasons = new Map();
  const turns = [];
  const decisionCounts = [];
  let totalActions = 0;
  let fatiguedGames = 0;
  const actionCounts = [];
  const allDiag = new Set();
  const t0 = Date.now();

  for (let i = 0; i < games; i += 1) {
    const ai = (seed0 + i) % pool.length;
    // 步长必须与 pool.length 互质，否则对手侧只会循环到少数几套。
    // 原来用 7，而 98 = 2×7²，gcd(7,98)=7 —— 200 局里对手只出现了 14 套卡组。
    let bi = (seed0 + i * 37 + 3) % pool.length;
    if (bi === ai) bi = (bi + 1) % pool.length;

    const seed = seed0 + i;
    // 先后攻必须交替，否则我方永远先攻，胜负统计毫无意义
    const mySeat = i % 2 === 0 ? 'first' : 'second';
    const r = await playOne({ ruleset, cards, decks: [pool[ai], pool[bi]], seed, lessonLib, noLog, mySeat });

    const w = r.result?.winner ?? 'draw';
    tally[w] = (tally[w] ?? 0) + 1;
    const reason = r.result?.reason ?? 'incomplete';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    if (r.result?.turns) turns.push(r.result.turns.me);
    decisionCounts.push(r.decisions);
    if (r.fatigued) fatiguedGames += 1;
    totalActions += r.actions;
    actionCounts.push(r.actions / Math.max(1, r.turnsPlayed)); // 每回合动作数，不是每局
    for (const d of r.diagnostics) allDiag.add(d);

    if (!quiet) {
      console.log(
        `#${String(i + 1).padStart(3)} ${pool[ai].name}(${pool[ai].class}) vs ${pool[bi].name}(${pool[bi].class})` +
          ` → ${w} / ${reason} / 我方回合 ${r.result?.turns?.me ?? '?'} / 决策 ${r.decisions}`,
      );
    }
  }

  const avg = (a) => (a.length ? (a.reduce((x, y) => x + y, 0) / a.length).toFixed(1) : '-');
  console.log('\n--- 自对弈汇总 ---');
  console.log(JSON.stringify({
    Games: games,
    Seed: seed0,
    Wins: tally,
    Reasons: Object.fromEntries(reasons),
    AvgMyTurns: avg(turns),
    MinMyTurns: turns.length ? Math.min(...turns) : null,
    MaxMyTurns: turns.length ? Math.max(...turns) : null,
    AvgDecisions: avg(decisionCounts),
    AvgActionsPerTurn: avg(actionCounts),
    TotalActions: totalActions,
    FatigueGames: fatiguedGames,
    DeckPool: pool.length,
    Logged: !noLog,
    ElapsedMs: Date.now() - t0,
  }, null, 2));

  if (allDiag.size) {
    console.log(`\n[诊断] ${allDiag.size} 类卡组/卡库不匹配：`);
    for (const d of allDiag) console.log(`  - ${d}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
