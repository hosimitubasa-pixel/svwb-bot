// 收割 ΦVec 特征 + 终局标签，供 Python 侧量「这些手工特征本身有多少排序能力」。
//
// 这个脚本是 R1 的验收工具，不是产品代码。要回答两个问题：
//
//   1. **正确性**：`phiVectorScore(vec)` 是否逐位等于 `positionValue(state, opts)`。
//      不成立就直接退非 0 —— 那说明分项拆错了，后面训什么都不算数。
//   2. **信息量**：只用这 31 维训一个线性模型，AUC 能到多少。
//      对照 = 同一批决策点上 Φ 本体 0.6694 / V 0.7203。
//
// 口径刻意与 `tmp_auc_phi.mjs` 对齐（同 seed / 同 games / 同 k / 同教师分布 /
// 同 mirror+alternate），否则样本不是同一批，AUC 不可比。
//
// 输出（--out 前缀）：
//   <out>.x.f32   N × PHI_VECTOR_DIM
//   <out>.y.f32   N × 4，[y, frac, gid, phi]
//                 y∈{0,1}；frac = 步序/总步数；gid = 局序号（按局切 hold-out 用）；
//                 phi = 同一状态上的 positionValue 标量（与 ΦVec 严格同口径的对照）
//   <out>.json    元信息 + 校验统计
//
// 用法：
//   node tools/train/tmp_phi_vec.mjs --deck-index 63 --games 2000 --k 32

import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { positionValue, VALUE, TUNED_VALUE, KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { phiVector, phiVectorScore, PHI_VECTOR_DIM, PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const GAMES = Number(arg('--games', 2000));
const K = Number(arg('--k', 32));
const SEED = Number(arg('--seed', 20260101));
const IDX = Number(arg('--deck-index', 63));
const MAX_TURNS = Number(arg('--max-turns', 40));
const WKIND = String(arg('--weights', 'sg')); // base | tuned | sg
// 采轨迹用的策略：必须与部署时一致（默认 rollout = A4 12 步）。
// 'heur' 只用于复现旧的错误口径做对照。
const SAMPLE = String(arg('--sample', 'rollout'));
// 对手分布。V 要学的是「这局面谁赢」，而这个概率**依赖于对手是谁**：
// 只在 heur 对手下采，学到的就是对 heur 的适配（镜像口径下增益会缩水，见 R3 实测）。
// mix50 = 一半局 vs heur、一半局 vs A4+Φ，用来学"通用强度"而不是"专打一个对手"。
const OPP = String(arg('--opp', 'heur')); // heur | phi | mix50
const OUT = String(arg('--out', `E:/dswork/cardbot/logs/train/phivec_d${IDX}`));

const WEIGHTS = WKIND === 'base' ? VALUE : WKIND === 'tuned' ? TUNED_VALUE : { ...TUNED_VALUE, sigilWeight: 1.5 };
const OPT = { weights: WEIGHTS };

if (!Number.isInteger(IDX) || IDX < 0) {
  process.stderr.write('--deck-index 必须是 0 起的整数\n');
  process.exit(4);
}

const warns = [];
console.warn = (...a) => warns.push(a.join(' '));

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const pool = deckLib.decks.slice();
if (IDX >= pool.length) {
  process.stderr.write(`--deck-index ${IDX} 越界（全池 ${pool.length} 套）\n`);
  process.exit(4);
}
const deck = pool[IDX];
// D 段两维（`x.keyInHand` / `x.keyReady`）要卡组的终结牌名单才有值。卡组顶层没配
// `phiKeyCards` 时这里拿到空数组，两维仍恒 0 —— 与旧行为逐位一致。
const KEY_CARDS = resolvePhiKeyCards(deck);
const OPTK = KEY_CARDS.length ? { ...OPT, keyCards: KEY_CARDS } : OPT;

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// A4+Φ 对手（与我方采样同一 rollout 口径，只是叶子估值用卡组 Φ）。
const OPP_PHI = resolvePhi(deck);
const phiDecider = (state, rs) => {
  const { actions, scores } = scoreCandidatesRollout(state, rs, { steps: 12, weights: OPP_PHI });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// 按局分配对手，局内固定（否则同一局内对手形态跳变，标签无意义）。
const oppByGame = new Map();
function opponentDecider(state, rs) {
  if (OPP === 'heur') return heuristicDecider(state, rs);
  if (OPP === 'phi') return phiDecider(state, rs);
  const key = String(state.gameId ?? '');
  let d = oppByGame.get(key);
  if (d === undefined) {
    d = oppByGame.size % 2 === 0 ? heuristicDecider : phiDecider;
    oppByGame.set(key, d);
  }
  return d(state, rs);
}

const env = new VectorEnv({
  ruleset,
  cards,
  deckPool: [deck],
  cardIdx,
  numEnvs: K,
  seed: SEED,
  maxTurns: MAX_TURNS,
  deckMode: 'mirror',
  seatMode: 'alternate',
  opponentDecider,
});

const DIM = PHI_VECTOR_DIM;
const pend = Array.from({ length: K }, () => []);
const xChunks = [];
const yChunks = [];
let w = 0;
let l = 0;
let dr = 0;
let nSample = 0;

// 局序号映射：`state.gameId` 是字符串，直接进 float32 会丢精度，
// 而且按局切 hold-out 只需要「同一局的样本拿到同一个整数」。
const gidMap = new Map();
const gidOf = (id) => {
  const k = String(id ?? '');
  let v = gidMap.get(k);
  if (v === undefined) {
    v = gidMap.size;
    gidMap.set(k, v);
  }
  return v;
};

// 校验统计：只在非终局点上比，因为 positionValue 在终局会早退返回 ±lethal。
let chk = 0;
let chkBad = 0;
let chkMax = 0;

const guard = Math.ceil((GAMES * 400) / K) + 1000;
for (let s = 0; s < guard && w + l + dr < GAMES; s += 1) {
  // observe() 必须在每轮开头（见 tmp_auc_phi.mjs 的说明：过期帧会让动作被资源校验拒绝）
  await env.observe();
  const choice = new Int32Array(K);
  for (let i = 0; i < K; i += 1) {
    const st = env.stateAt[i];
    const acts = env.actions[i];
    if (!st || !acts || acts.length === 0) {
      choice[i] = -1;
      continue;
    }
    const vec = phiVector(st, { ...OPTK, actions: acts });
    const o = { ...OPTK, actions: acts };

    // ---- 正确性校验：A 段之和 vs positionValue ----
    const term = vec[PHI_VECTOR_NAMES.indexOf('x.terminal')];
    if (term === 0) {
      const want = positionValue(st, o);
      const got = phiVectorScore(vec);
      const d = Math.abs(want - got);
      chk += 1;
      if (d > 1e-4 * Math.max(1, Math.abs(want))) {
        chkBad += 1;
        if (d > chkMax) chkMax = d;
        if (chkBad <= 3) {
          process.stderr.write(
            `[分项不一致] deck=${IDX} turn=${st.turn} want=${want} got=${got} diff=${d}\n`,
          );
        }
      }
    }

    pend[i].push({ x: Float32Array.from(vec), gid: gidOf(st.gameId), phi: positionValue(st, o) });
    // 采样策略必须与部署策略一致：V 是用来接管 **A4 12 步 rollout** 的叶子估值的，
    // 若这里用 A0 单步 heuristic 采轨迹，学到的就是「heur 对局里这局面谁赢」，
    // 而部署时要回答的是「r12phi 对 heur 的 rollout 走完之后这局面谁赢」——
    // 两者是不同的胜率函数，标签系统性偏移。所以这里也走 rollout。
    let a;
    if (SAMPLE === 'heur') {
      const sc = scoreCandidates(st, ruleset, 'heuristic');
      a = argmaxIndex(sc.scores);
    } else {
      const sc = scoreCandidatesRollout(st, ruleset, {
        steps: 12,
        weights: WEIGHTS,
        keywords: KEYWORD_VALUE,
      });
      a = argmaxIndex(sc.scores);
    }
    choice[i] = Number.isInteger(a) && a >= 0 && a < acts.length ? a : -1;
  }

  const { rewards, dones } = await env.step(choice);
  for (let i = 0; i < K; i += 1) {
    if (!dones[i]) continue;
    const r = Number(rewards[i]);
    const seq = pend[i];
    pend[i] = [];
    if (Math.abs(r) !== 1) {
      dr += 1;
      continue;
    }
    const y = r > 0 ? 1 : 0;
    if (y) w += 1;
    else l += 1;
    const T = seq.length;
    if (T === 0) continue;
    const xc = new Float32Array(T * DIM);
    const yc = new Float32Array(T * 4);
    for (let t = 0; t < T; t += 1) {
      xc.set(seq[t].x, t * DIM);
      const mo = t * 4;
      yc[mo] = y;
      yc[mo + 1] = t / Math.max(1, T - 1);
      yc[mo + 2] = seq[t].gid; // 按局切 hold-out 用的分组键
      yc[mo + 3] = seq[t].phi; // Φ 标量：与 ΦVec 严格同口径的对照
    }
    xChunks.push(xc);
    yChunks.push(yc);
    nSample += T;
  }
}

if (chkBad > 0) {
  process.stderr.write(
    `\n[FATAL] ΦVec 的 A 段之和与 positionValue 不一致：${chkBad}/${chk} 个点，最大偏差 ${chkMax}\n` +
      '  分项拆错了，先修 phi-vector.js 再看 AUC。\n',
  );
  process.exit(3);
}

const xAll = new Float32Array(nSample * DIM);
const yAll = new Float32Array(nSample * 4);
let oo = 0;
for (let c = 0; c < xChunks.length; c += 1) {
  xAll.set(xChunks[c], oo * DIM);
  yAll.set(yChunks[c], oo * 4);
  oo += xChunks[c].length / DIM;
}
writeFileSync(`${OUT}.x.f32`, Buffer.from(xAll.buffer, xAll.byteOffset, xAll.byteLength));
writeFileSync(`${OUT}.y.f32`, Buffer.from(yAll.buffer, yAll.byteOffset, yAll.byteLength));

const info = {
  deckIndex: IDX,
  deckName: deck?.name ?? null,
  weights: WKIND,
  games: w + l,
  win: w,
  loss: l,
  dropped: dr,
  samples: nSample,
  dim: DIM,
  names: PHI_VECTOR_NAMES,
  k: K,
  seed: SEED,
  maxTurns: MAX_TURNS,
  policy: 'heuristic-argmax(both)',
  deckMode: 'mirror',
  seatMode: 'alternate',
  check: { points: chk, bad: chkBad, maxDiff: chkMax },
  stats: env.stats,
  warns: warns.slice(0, 5),
  totalSec: Number(((performance.now() - t0) / 1000).toFixed(1)),
};
writeFileSync(`${OUT}.json`, JSON.stringify(info, null, 2));

process.stdout.write(
  `[导出] ${OUT}\n` +
    `  局 ${w + l}（胜 ${w} / 负 ${l} / 丢弃 ${dr}）  样本步 ${nSample}  维度 ${DIM}\n` +
    `  分项一致性：${chk} 个非终局点全部对齐 positionValue（0 偏差）\n` +
    `  用时 ${info.totalSec} s\n`,
);
