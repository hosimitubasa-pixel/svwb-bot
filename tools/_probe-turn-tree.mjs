// 探针：量「本回合搜索树」到底多大 —— 决定该穷举还是该上 MCTS。
//
// 只读、不改任何文件。做法：用 heuristic 自对弈跑若干局，在每局的若干决策点上
// 做一次纯 DFS 全展开（不打 END_TURN，与 rollout.js 的截断口径一致），只数
// 节点/叶子/深度，不做评分，避免把 scoreAction 的开销混进来。
import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { enumerateActions, applyActionLocally } from '../src/core/legality.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../src/decide/search.js';

const argv = process.argv.slice(2);
const num = (k, d) => (argv.includes(k) ? Number(argv[argv.indexOf(k) + 1]) : d);

const GAMES = num('--games', 40);
const SAMPLES_PER_GAME = num('--samples', 12);
const MAX_DEPTH = num('--depth', 12);
const NODE_CAP = num('--cap', 200000);
const SEED = num('--seed', 20260101);

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const pool = [...byClass.values()];

const endTurnName = (() => {
  for (const [k, v] of Object.entries(ruleset.raw?.actionTypes ?? {})) {
    if (!k.startsWith('_') && v?.alwaysLegal) return k;
  }
  return 'END_TURN';
})();

/** 纯 DFS 计数。返 {nodes, leaves, maxDepth, capped} */
function countTree(root) {
  let nodes = 0;
  let leaves = 0;
  let maxDepth = 0;
  let capped = false;
  const stack = [[root, 0]];
  while (stack.length) {
    if (nodes >= NODE_CAP) {
      capped = true;
      break;
    }
    const [s, d] = stack.pop();
    nodes += 1;
    if (d > maxDepth) maxDepth = d;
    if (d >= MAX_DEPTH || (s.opponent?.health ?? 1) <= 0 || (s.me?.health ?? 1) <= 0) {
      leaves += 1;
      continue;
    }
    const acts = enumerateActions(s, ruleset).filter((a) => a.type !== endTurnName);
    if (acts.length === 0) {
      leaves += 1;
      continue;
    }
    for (const a of acts) {
      let ns = null;
      try {
        ns = applyActionLocally(s, a, ruleset);
      } catch {
        ns = null;
      }
      if (!ns) {
        leaves += 1;
        continue;
      }
      stack.push([ns, d + 1]);
    }
  }
  return { nodes, leaves, maxDepth, capped };
}

const baseDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: endTurnName };
};

const rows = [];
const t0 = Date.now();
for (let gi = 0; gi < GAMES; gi += 1) {
  const seed = (SEED * 1000003 + gi * 7919) >>> 0;
  const mySeat = gi % 2 === 0 ? 'first' : 'second';
  const d0 = pool[gi % pool.length];
  const ad = createMockAdapter({
    ruleset,
    cards,
    decks: [d0, d0],
    seed,
    mySeat,
    maxTurns: 40,
    opponentDecider: baseDecider,
  });
  let guard = 0;
  let taken = 0;
  while (!ad.isOver() && guard < 400 && taken < SAMPLES_PER_GAME) {
    guard += 1;
    const state = await ad.readState();
    const acts = enumerateActions(state, ruleset);
    if (acts.length === 0) break;
    const { scores } = scoreCandidates(state, ruleset, 'heuristic');
    // 只采样「有真选择」的决策点：只有一个合法动作时树是单链，没有信息量
    if (acts.length >= 2 && guard % 3 === 0) {
      const c = countTree(state);
      rows.push({ gi, turn: state.turn ?? 0, branch: acts.length, ...c });
      taken += 1;
    }
    const i = argmaxIndex(scores);
    await ad.doAction(acts[Math.min(i, acts.length - 1)]);
  }
}

const q = (arr, p) => {
  if (arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};
const nodes = rows.map((r) => r.nodes);
const leaves = rows.map((r) => r.leaves);
const depths = rows.map((r) => r.maxDepth);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

console.log(`游戏 ${GAMES} 局，采样决策点 ${rows.length} 个（仅 ≥2 个合法动作），深度上限 ${MAX_DEPTH}`);
console.log(
  `节点    mean=${mean(nodes).toFixed(1)}  median=${q(nodes, 0.5)}  p90=${q(nodes, 0.9)}  p99=${q(nodes, 0.99)}  max=${q(nodes, 1)}`,
);
console.log(
  `叶子    mean=${mean(leaves).toFixed(1)}  median=${q(leaves, 0.5)}  p90=${q(leaves, 0.9)}  p99=${q(leaves, 0.99)}  max=${q(leaves, 1)}`,
);
console.log(
  `深度    mean=${mean(depths).toFixed(2)}  median=${q(depths, 0.5)}  p90=${q(depths, 0.9)}  max=${q(depths, 1)}`,
);
console.log(`触上限 ${rows.filter((r) => r.capped).length} 个（${NODE_CAP} 节点）`);
// 覆盖率：多少比例的决策点能在给定节点预算内被「完全穷举」
console.log(
  `穷举覆盖率 ${[200, 500, 900, 2000, 10000]
    .map((cap) => `≤${cap}:${(((rows.filter((r) => r.nodes <= cap).length / rows.length) * 100) | 0)}%`)
    .join('  ')}`,
);
const byBranch = new Map();
for (const r of rows) byBranch.set(r.branch, Math.max(byBranch.get(r.branch) ?? 0, r.nodes));
console.log(
  `分支数→最大节点数：${[...byBranch.entries()].sort((a, b) => a[0] - b[0]).map(([b, n]) => `${b}:${n}`).join('  ')}`,
);
console.log(`耗时 ${((Date.now() - t0) / 1000).toFixed(1)} s`);
