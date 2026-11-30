// A7 的枚举预算到底够不够：`maxMoves`（20 步）vs `nodeCap`（20000 节点）谁是天花板。
//
// 做法：用生产策略跑真实对局，在**每个我方回合起点**跑一遍 `enumerateTurnEnds`
// （叶值用生产口径，不影响搜索形状），把返回的 `nodes / depth / ends / exact`
// 与当时的 PP、手牌数一起记下来，按 PP 分桶统计。
//
// 要回答的问题：
//   ① 8 PP 的回合，DFS 实际能走多深（depth）？
//   ② 是 `maxMoves` 先撞上，还是 `nodeCap` 先撞上（`exact=false`）？
//   ③ 每个回合能枚举出多少个候选终局面（ends）？
//
// 用法：
//   node tools/train/tmp_ends_budget.mjs --deck 142 --opp-deck 39 --games 4 --seeds 20260201,20260202
//   --node-cap 20000   节点预算
//   --max-moves 20     步数上限（默认走 TURN_ENDS 默认值）
//   --turns 20         只统计前 N 个我方回合
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel, resolveDeployModelPath } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const GAMES = Number(arg('games', 4));
const MAXT = Number(arg('max-turns', 40));
const NODE_CAP = Number(arg('node-cap', 20000));
const MAX_MOVES = Number(arg('max-moves', 0)) || undefined;
const TURNS = Number(arg('turns', 20));
const SEEDS = String(arg('seeds', '20260201'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));
const LAMBDA = Number(arg('mix-lambda', NaN));

const ruleset = await loadRuleset();
const cards = loadCards();
const decks = loadDecks();
const deck = decks.decks?.[MAIN] ?? decks[MAIN];
const oppDeck = decks.decks?.[OPP] ?? decks[OPP];
if (!deck) throw new Error(`找不到 deck ${MAIN}`);
const cardIdx = buildCardIndex(cards.cards);
const model = loadDeployModel(MAIN).model;
const opts = buildDeployOpts(deck, model, Number.isFinite(LAMBDA) ? { mixLambda: LAMBDA } : {});
const oppDecide = (st) => pickDeployAction(st, ruleset, buildDeployOpts(oppDeck, null, {}));

console.log(`deck ${MAIN} vs ${OPP}｜seeds ${SEEDS.join(',')}｜每 seed ${GAMES} 局`);
console.log(`nodeCap ${NODE_CAP}｜maxMoves ${MAX_MOVES ?? '(TURN_ENDS 默认)'}｜V 表 ${resolveDeployModelPath(MAIN) ?? '(无)'}\n`);

const rows = [];
for (const SEED of SEEDS) {
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed: SEED,
    maxTurns: MAXT,
    deckMode: 'vsPool',
    seatMode: 'alternate',
    opponentDecider: oppDecide,
  });
  await env.observe();
  let done = 0;
  let turnKey = null;
  let seenTurn = false;
  for (let step = 0; done < GAMES && step < 400000; step += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      await env.observe();
      continue;
    }
    // 我方回合起点：acts 为空时已在上面 continue ⇒ 走到这里必然是我方回合。
    // 同一 turn 只跑一次 DFS（turn 号即 key）。
    if (turnKey !== st.turn && st.turn <= TURNS) {
      turnKey = st.turn;
      const pp = Number(st?.me?.resource ?? 0) || 0;
      const hand = (st?.me?.hand ?? []).length;
      const t0 = Date.now();
      let res = null;
      try {
        res = enumerateTurnEnds(st, ruleset, {
          nodeCap: NODE_CAP,
          ...(MAX_MOVES ? { maxMoves: MAX_MOVES } : {}),
        });
      } catch {
        res = null;
      }
      const ms = Date.now() - t0;
      if (res) {
        rows.push({
          seed: SEED,
          turn: st.turn,
          pp,
          hand,
          nodes: res.nodes,
          depth: res.depth,
          ends: res.ends,
          exact: res.exact,
          deduped: res.deduped,
          pruned: res.pruned,
          ms,
          foeUnits: (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length,
        });
        // 实时输出：DFS 在大 PP 回合可能几十秒，看不到进度就无法判断是不是卡死。
        console.log(
          `  s${SEED} T${String(st.turn).padStart(2)} pp=${pp} hand=${hand} ` +
            `nodes=${String(res.nodes).padStart(5)} depth=${String(res.depth).padStart(2)} ` +
            `ends=${String(res.ends).padStart(5)} ${res.exact ? 'exact' : 'CAPPED'} ${ms}ms`,
        );
      }
    }
    const pick = pickDeployAction(st, ruleset, opts);
    const picked = pick?.action ?? { type: 'END_TURN' };
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) {
      const e = acts.findIndex((x) => x?.type === 'END_TURN');
      a = e >= 0 ? e : acts.length - 1;
    }
    const r = await env.step([a]);
    if (Array.isArray(r?.dones) ? r.dones[0] : false) done += 1;
  }
}

const n = rows.length;
if (!n) {
  console.log('没采到样本');
  process.exit(0);
}
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(0) : '—');
const q = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};

console.log(`样本 ${n} 个我方回合（seeds ${SEEDS.join(',')} × ${GAMES} 局）\n`);

// ① 全局：步数 vs 节点，谁先撞
const truncated = rows.filter((r) => !r.exact);
const hitMoves = rows.filter((r) => r.exact && r.depth >= (MAX_MOVES ?? 20));
console.log('=== 谁是天花板 ===');
console.log(`  撞 nodeCap（exact=false）: ${truncated.length}/${n}（${pct(truncated.length, n)}%）`);
console.log(`  depth 触及 maxMoves:      ${hitMoves.length}/${n}（${pct(hitMoves.length, n)}%）`);
console.log(`  depth 分布: p50=${q(rows.map((r) => r.depth), 0.5)} p90=${q(rows.map((r) => r.depth), 0.9)} max=${Math.max(...rows.map((r) => r.depth))}`);
console.log(`  nodes 分布: p50=${q(rows.map((r) => r.nodes), 0.5)} p90=${q(rows.map((r) => r.nodes), 0.9)} max=${Math.max(...rows.map((r) => r.nodes))}`);
console.log(`  ends（候选终局面数）分布: p50=${q(rows.map((r) => r.ends), 0.5)} p90=${q(rows.map((r) => r.ends), 0.9)}`);
console.log(`  单次耗时 ms: p50=${q(rows.map((r) => r.ms), 0.5)} p90=${q(rows.map((r) => r.ms), 0.9)} max=${Math.max(...rows.map((r) => r.ms))}\n`);

// ② 按 PP 分桶 —— 回答「8 PP 能模拟到哪」
console.log('=== 按 PP 分桶 ===');
console.log('  PP  样本  撞截断   depth(p50/max)   nodes(p50)   ends(p50)   手牌(p50)');
const buckets = [...new Set(rows.map((r) => r.pp))].sort((a, b) => a - b);
for (const pp of buckets) {
  const g = rows.filter((r) => r.pp === pp);
  if (!g.length) continue;
  const tr = g.filter((r) => !r.exact).length;
  console.log(
    `  ${String(pp).padStart(2)}  ${String(g.length).padStart(4)}  ${String(tr).padStart(6)}   ${String(q(g.map((r) => r.depth), 0.5)).padStart(4)}/${String(Math.max(...g.map((r) => r.depth))).padEnd(4)}      ${String(q(g.map((r) => r.nodes), 0.5)).padStart(6)}      ${String(q(g.map((r) => r.ends), 0.5)).padStart(5)}      ${String(q(g.map((r) => r.hand), 0.5)).padStart(4)}`,
  );
}

// ③ 8PP 上限推演：理论动作数 = 出牌 + 攻击 + 进化
console.log('\n=== 8 PP 的理论动作数（不依赖搜索）===');
console.log('  1 费突进随从：出牌 1 步 + 攻击 1 步 = 每张 2 步');
console.log('  8 PP 全打 1 费 ⇒ 8 出牌 + 8 攻击 = 16 步；+1 普通进化 = 17；+1 超进化 = 18');
console.log('  ⇒ maxMoves=20 对 8 PP 刚好够，但只要多一张 0 费牌/护符触发就会顶到 20');
