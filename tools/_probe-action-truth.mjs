// 探针：动作级排序的「真值」一致率——Φ 给同一局面下的候选动作排序，排得对不对？
//
// 为什么要这个：上一轮测出 Φ 的局面级 AUC 只有 0.62~0.63，而一个单变量
// （主战者血量差）就有 0.675。但局面级 AUC 不是决策质量：它被大量「怎么打
// 都赢 / 怎么打都输」的平庸局面主导，而胜率只由「同一局面下选对动作」决定。
// 更硬的证据是 tuned 表：AUC 只涨 0.8 pp，对局胜率却涨 4.47 pp——两者弱相关
// 且不成比例。所以真正要测的量是**动作级**的。
//
// 真值怎么来：整条链路（发牌、抽牌、效果抽样）都只由 seed 决定的 makeRng 推进，
// 且双方策略都是确定性的 ⇒ **同 seed 重放前缀必然复现同一局面**。于是可以不碰
// 引擎、不加 clone 接口：
//     新建同 seed 对局 → 重放 prefix → 执行候选动作 a → 双方 A4 打到终局 → 记胜负
// 这个胜负就是「在那一瞬间选 a」的硬标签，没有采样噪声（确定性）。
//
// 口径：
//  1) 只在「轮到我方」的决策点分叉——readState() 只在此时返回，视角天然统一。
//  2) 标签 = mySeat 最终是否获胜。draw / 重放失败一律丢弃。
//  3) 只在**真值有分化**的动作对上计分。全体候选都赢或都输的局面不含信息，
//     计进去只会把一致率稀释到 50% 附近，看不出差别。
//  4) 预测器两个：Φ（1-ply heuristic）与 A4（12 步 rollout）。后者是当前的
//     最强评估器，它自己的动作级一致率就是「这条路的实际天花板参照」。
//
// 用法：
//   node tools/_probe-action-truth.mjs --games 8
//   node tools/_probe-action-truth.mjs --games 40 --fork-turns 1,4,7,10

import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../src/decide/search.js';
import { scoreCandidatesRollout } from '../src/decide/rollout.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}
const sarg = (name, dflt) => String(arg(name, dflt));

const GAMES = Number(arg('--games', 8));
const SEED = Number(arg('--seed', 31337));
const DECK_POOL = sarg('--deck-pool', 'first');
const STEPS = Number(arg('--steps', 12));
const MAXTURNS = Number(arg('--max-turns', 40));
const FORK_TURNS = sarg('--fork-turns', '1,4,7,10')
  .split(',')
  .map((x) => Number(x.trim()))
  .filter((x) => Number.isFinite(x));
const AFTER = sarg('--after', 'a4');

if (!Number.isFinite(GAMES) || GAMES <= 0) {
  process.stderr.write(`--games 必须是正整数（收到 ${arg('--games', '')}）\n`);
  process.exit(4);
}
if (!FORK_TURNS.length) {
  process.stderr.write('--fork-turns 至少要给一个回合号\n');
  process.exit(4);
}
if (DECK_POOL !== 'first' && DECK_POOL !== 'all') {
  process.stderr.write(`未知 --deck-pool ${DECK_POOL}（可选 first|all）\n`);
  process.exit(4);
}
if (AFTER !== 'a4' && AFTER !== 'heuristic') {
  process.stderr.write(`未知 --after ${AFTER}（可选 a4|heuristic）\n`);
  process.exit(4);
}

// 卡组/卡库不匹配的告警会刷屏，吞掉但留计数（与其它 runner 同做法）
const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();

const byClass = new Map();
for (const d of deckLib.decks) if (!byClass.has(d.class)) byClass.set(d.class, d);
const deckPool = DECK_POOL === 'all' ? deckLib.decks.slice() : [...byClass.values()];

/** A4 决策（与 search_arms / phi_maximin 的 a4 臂完全同参）。 */
const decideA4 = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, { steps: STEPS });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

/** A0 决策（纯 1-ply 静态评估，即 heuristic 臂）。 */
const decideHeur = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

/**
 * 收官器：fork 之后双方怎么把剩下的仗打完。
 *
 * 这决定了「真值」到底在测什么。默认 a4 时，后续双方都是强纠错器，一步走偏会被
 * 后面的搜索补回来——单步差异被抹平，真值对动作本身不敏感，所有预测器都被压向 50%。
 * 换成 heuristic 后没人纠错，这一步的好坏才能直接反映到最终胜负上。
 */
const finishDecide = (st) => (AFTER === 'heuristic' ? decideHeur(st) : decideA4(st));

function newAdapter(seed, deck, mySeat, oppDecider = (st) => decideA4(st)) {
  return createMockAdapter({
    ruleset,
    cards,
    decks: [deck, deck],
    seed,
    mySeat,
    maxTurns: MAXTURNS,
    opponentDecider: oppDecider,
  });
}

/**
 * 从 prefix 重放到分叉点，执行 fork，然后双方都用 A4 打到终局。
 * 返回 1（我胜）/ 0（我负）/ 'draw' / null（重放失败）。
 *
 * prefix 里的动作必须与原始对局逐字相同，否则 rng 消耗顺序变了，局面就不是同一个。
 */
async function playFrom(seed, deck, mySeat, prefix, fork) {
  // prefix 阶段对手必须仍用 A4：原局的对手就是 A4，换了决策器 rng 消耗顺序就变，
  // 重放出来的根本不是同一个局面。fork 之后才切到收官器。
  let after = false;
  const ad = newAdapter(seed, deck, mySeat, (st) => (after ? finishDecide(st) : decideA4(st)));
  for (const a of prefix) {
    if (ad.isOver()) return null;
    const r = await ad.doAction(a);
    if (!r.ok) return null;
  }
  if (ad.isOver()) return null;
  const rf = await ad.doAction(fork);
  if (!rf.ok) return null;
  after = true;
  let guard = 0;
  while (!ad.isOver()) {
    if (guard++ > 5000) return null;
    const st = await ad.readState();
    const r = await ad.doAction(finishDecide(st));
    if (!r.ok) return null;
  }
  const res = ad.result();
  if (!res) return null;
  if (res.winner === 'draw') return 'draw';
  return res.winner === 'me' ? 1 : 0;
}

/** 局面指纹：同 seed 重放必须逐字复现，任何一项不同就说明分叉不再同一个决策点。 */
function fpOf(s) {
  // 投影里的场攻/场血字段名是 attack/health（不是 atk/hp）：早先按 atk/hp 拼指纹，
  // 两端全是 undefined，整块场地等于没参与比对，指纹形同虚设。
  const bd = (b) =>
    (b ?? [])
      .map((u) => {
        const a = u?.attack ?? u?.atk;
        const h = u?.health ?? u?.hp;
        return `${u?.cardId}:${a}/${h}${u?.canAttack ? '*' : ''}`;
      })
      .join(',');
  return [
    s?.turn,
    s?.me?.health,
    s?.opponent?.health,
    s?.me?.resource,
    bd(s?.me?.board),
    bd(s?.opponent?.board),
    // 手牌必须比 cost 和魔力增幅计数：减费读的是 card.counters.spellboost，
    // 只看 cardId/cost 看不出「同一张牌更便宜了」。
    (s?.me?.hand ?? [])
      .map((c) => `${c?.cardId}:${c?.cost}:${c?.counters?.spellboost ?? 0}`)
      .join('/'),
  ].join('|');
}

/**
 * 给评分函数用的独立副本。
 *
 * 评分（1-ply 浅模拟 / rollout 推演）会**就地改写**它拿到的 state：模拟打出一张
 * 法术时 ruleset.counters 的 to:'hand' 计数（【魔力增幅】）会累加到那张手牌上。
 * 于是同一个 st 被评分两次，第二次看到的是「被第一次改写过的局面」——
 * 候选分数因此建立在假局面之上（费用被凭空降低）。每处评分各拿一份副本。
 */
function cloneForSim(s) {
  const cl = (o) => ({ ...o, counters: { ...(o?.counters ?? {}) } });
  const side = (p) => ({
    ...p,
    hand: (p?.hand ?? []).map(cl),
    board: (p?.board ?? []).map(cl),
    amulets: (p?.amulets ?? []).map(cl),
    emblems: (p?.emblems ?? []).map((e) => ({ ...e })),
  });
  return { ...s, me: side(s?.me), opponent: side(s?.opponent) };
}

// ── 累计器 ────────────────────────────────────────────────────────────
const acc = {
  statesAll: 0, // 分叉过的局面数
  statesSignal: 0, // 真值有分化的局面数
  statesAllDraw: 0, // 全部候选都输
  statesAllWin: 0, // 全部候选都赢
  replayChk: { n: 0, ok: 0 }, // 「同 seed 重放能复现同一局面」的自检
  replayBad: new Map(), // 失败原因计数
  replaySample: [], // 前几条失败样例
  divergedAt: new Map(), // prefix 第几步开始发散
  replayDetail: [], // 失败现场
  prefixMutated: 0, // playFrom 把 prefix 里的动作对象改掉了？
  phi: { c: 0, n: 0 },
  a4: { c: 0, n: 0 },
  top1: { phiHit: 0, a4Hit: 0, n: 0 }, // 唯一最优动作被预测器排第一的次数
};
const perTurn = new Map(); // turn -> {states, signal, phi:{c,n}, a4:{c,n}}

function bucketOf(turn) {
  if (!perTurn.has(turn)) {
    perTurn.set(turn, {
      states: 0,
      signal: 0,
      phi: { c: 0, n: 0 },
      a4: { c: 0, n: 0 },
    });
  }
  return perTurn.get(turn);
}

/** 两两比较：只在真值不同的动作对上计分（平局预测算半分）。 */
function compare(scores, wins, target) {
  for (let i = 0; i < wins.length; i += 1) {
    if (wins[i] === null) continue;
    for (let j = i + 1; j < wins.length; j += 1) {
      if (wins[j] === null) continue;
      if (wins[i] === wins[j]) continue;
      const d = wins[i] - wins[j];
      const s = (scores[i] ?? 0) - (scores[j] ?? 0);
      target.n += 1;
      if (s === 0) target.c += 0.5;
      else if ((s > 0) === (d > 0)) target.c += 1;
    }
  }
}

async function forkAt(seed, deck, mySeat, prefix, st, turn, prefixFps) {
  // 指纹必须取「决策前」的那一份：prefixFps[prefix.length] 正是主循环在评分之前
  // 记下的权威快照。用评分后的 st 记指纹，重放出来的干净局面就永远对不上。
  const fpA = prefixFps[prefix.length] ?? fpOf(st);
  // 两次评分各用一份副本，否则第二次评分拿到的是被第一次改写过的局面。
  const { actions, scores: phiScores } = scoreCandidates(cloneForSim(st), ruleset, 'heuristic');
  if (!Array.isArray(actions) || actions.length < 2) return;
  const { scores: a4Scores } = scoreCandidatesRollout(cloneForSim(st), ruleset, { steps: STEPS });

  // 自检：同 seed 重放 prefix 必须复现同一局面，否则「每个候选动作的真值」
  // 根本不属于同一个决策点，整个实验作废。逐步比对，定位第一个分歧步。
  const chk = newAdapter(seed, deck, mySeat);
  let chkNote = null;
  let divAt = -1;
  for (let i = 0; i < prefix.length; i += 1) {
    if (chk.isOver()) {
      chkNote = 'replay_over';
      break;
    }
    const r = await chk.doAction(prefix[i]);
    if (!r?.ok) {
      chkNote = `replay_reject:${r?.note ?? '?'}`;
      divAt = i;
      if (acc.replayDetail.length < 3) {
        const cur = await chk.readState();
        acc.replayDetail.push(
          `    step${i}/${prefix.length} act=${JSON.stringify(prefix[i])}\n` +
            `      cur =${fpOf(cur)}\n` +
            `      want=${prefixFps[i]}\n` +
            `      next=${prefixFps[i + 1]}`,
        );
      }
      break;
    }
    const gs = await chk.readState();
    const wantFp = prefixFps[i + 1];
    if (wantFp !== undefined && fpOf(gs) !== wantFp) {
      chkNote = 'state_diff';
      divAt = i;
      break;
    }
  }
  acc.replayChk.n += 1;
  const fpB = chkNote === null ? fpOf(await chk.readState()) : '(diverged)';
  if (chkNote === null && fpA === fpB) acc.replayChk.ok += 1;
  else {
    const key = chkNote ?? 'fp';
    acc.replayBad.set(key, (acc.replayBad.get(key) ?? 0) + 1);
    acc.divergedAt.set(divAt, (acc.divergedAt.get(divAt) ?? 0) + 1);
    if (acc.replaySample.length < 5) {
      acc.replaySample.push(`[${key} @step ${divAt}] want=${fpA}  got=${fpB}`);
    }
  }

  const wins = new Array(actions.length).fill(null);
  const prefixSig = JSON.stringify(prefix);
  for (let i = 0; i < actions.length; i += 1) {
    const r = await playFrom(seed, deck, mySeat, prefix, actions[i]);
    wins[i] = r === 'draw' || r === null ? null : r;
  }
  if (JSON.stringify(prefix) !== prefixSig) acc.prefixMutated += 1;

  const b = bucketOf(turn);
  acc.statesAll += 1;
  b.states += 1;

  const usable = wins.filter((w) => w !== null);
  if (usable.length < 2) return;
  const hasWin = usable.some((w) => w === 1);
  const hasLoss = usable.some((w) => w === 0);
  if (!hasWin && !hasLoss) return;
  if (!hasWin) {
    acc.statesAllDraw += 1;
    return;
  }
  if (!hasLoss) {
    acc.statesAllWin += 1;
    return;
  }

  acc.statesSignal += 1;
  b.signal += 1;
  compare(phiScores, wins, acc.phi);
  compare(phiScores, wins, b.phi);
  compare(a4Scores, wins, acc.a4);
  compare(a4Scores, wins, b.a4);

  // top-1 命中：真值有唯一最优动作时（恰好一个 1），预测器是否把它排第一
  const winners = [];
  for (let i = 0; i < wins.length; i += 1) if (wins[i] === 1) winners.push(i);
  if (winners.length === 1) {
    acc.top1.n += 1;
    if (argmaxIndex(phiScores) === winners[0]) acc.top1.phiHit += 1;
    if (argmaxIndex(a4Scores) === winners[0]) acc.top1.a4Hit += 1;
  }
}

const t0 = Date.now();
for (let gi = 0; gi < GAMES; gi += 1) {
  const deck = deckPool[gi % deckPool.length];
  const mySeat = gi % 2 === 0 ? 'first' : 'second';
  const seed = (SEED * 100003 + gi * 7919 + 104729) >>> 0;
  const ad = newAdapter(seed, deck, mySeat);
  const prefix = [];
  const prefixFps = [];
  const doneFork = new Set();
  let guard = 0;
  while (!ad.isOver() && guard++ < 5000) {
    const st = await ad.readState();
    const turn = st?.turn ?? 0;
    if (prefixFps.length === 0) prefixFps.push(fpOf(st));
    if (!doneFork.has(turn) && FORK_TURNS.includes(turn)) {
      doneFork.add(turn);
      await forkAt(seed, deck, mySeat, prefix, st, turn, prefixFps);
    }
    const a = decideA4(st);
    const r = await ad.doAction(a);
    if (!r.ok) break;
    prefix.push(a);
    prefixFps.push(fpOf(await ad.readState()));
  }
  process.stderr.write(`\r第 ${gi + 1}/${GAMES} 局  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
process.stderr.write('\n');

// ── 报告 ──────────────────────────────────────────────────────────────
const out = [];
const P = (s) => out.push(s);
const pct = (t) => (t.n ? ((t.c / t.n) * 100).toFixed(2) + '%' : '   n/a');
const secs = ((Date.now() - t0) / 1000).toFixed(1);

P(`动作级真值一致率  分叉回合 {${FORK_TURNS.join(',')}}  A4 深度 ${STEPS}  收官 ${AFTER}  ${GAMES} 局  用时 ${secs}s`);
P('');
P(
  `分叉局面 ${acc.statesAll} 个：真值有分化 ${acc.statesSignal}，全输 ${acc.statesAllDraw}，` +
    `全赢 ${acc.statesAllWin}`,
);
P(
  `有分化占比 ${acc.statesAll ? ((acc.statesSignal / acc.statesAll) * 100).toFixed(1) : '0'}%` +
    '  ← 这个比例低不是 bug：多数局面怎么打都输/都赢',
);
P(
  `重放自检  复现 ${acc.replayChk.ok}/${acc.replayChk.n}` +
    (acc.replayChk.n && acc.replayChk.ok === acc.replayChk.n ? '  ✓ 同一决策点' : '  ⚠️ 有不一致'),
);
if (acc.replayBad.size) {
  P(`  失败原因：${[...acc.replayBad].map(([k, v]) => `${k}×${v}`).join('  ')}`);
  P(
    `  起始发散步：${[...acc.divergedAt]
      .sort((a, b) => a[0] - b[0])
      .map(([k, v]) => `step${k}×${v}`)
      .join('  ')}`,
  );
  for (const s of acc.replaySample) P(`  ${s.slice(0, 240)}`);
  for (const s of acc.replayDetail) P(s);
}
P(`prefix 被改写的分叉点：${acc.prefixMutated}`);
P('');
P('预测器  一致率（只在真值分化的动作对上计分，平局预测算半分）');
P(`  Φ (1-ply)   ${pct(acc.phi)}   n=${acc.phi.n}`);
P(`  A4 (12步)   ${pct(acc.a4)}   n=${acc.a4.n}`);
P('');
P(
  `唯一最优动作 top-1 命中：Φ ${pct({ c: acc.top1.phiHit, n: acc.top1.n })}   ` +
    `A4 ${pct({ c: acc.top1.a4Hit, n: acc.top1.n })}   n=${acc.top1.n}`,
);
P('');

const turns = [...perTurn.keys()].sort((a, b) => a - b);
P('分回合：');
P('  回合  局面  有分化    Φ一致率      A4一致率');
for (const t of turns) {
  const b = perTurn.get(t);
  P(
    `  T${String(t).padStart(2)}  ${String(b.states).padStart(5)}  ${String(b.signal).padStart(5)}` +
      `   ${pct(b.phi).padStart(8)} n=${String(b.phi.n).padStart(5)}` +
      `   ${pct(b.a4).padStart(8)} n=${String(b.a4.n).padStart(5)}`,
  );
}

if (warns.length) P(`\n（吞掉 ${warns.length} 条卡组/卡库告警）`);
console.log(out.join('\n'));
