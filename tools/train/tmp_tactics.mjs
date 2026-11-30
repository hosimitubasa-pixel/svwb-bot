// 战术正确性检查：**不看胜率**，只看「手上伤害够的时候，到底有没有解场」。
//
// 做法：用生产策略跑局，在每个我方回合记录两样东西：
//   ① 回合**起点**的局面（第一个决策点）；
//   ② 我方打出 END_TURN 之后、`applyActionLocally` 结算出来的回合末局面。
// 只要回合末敌方还留着单位，就把这个起点局面送进 `enumerateTurnEnds`（`trackClear=1`，
// 叶值恒 0 ⇒ 纯枚举、不掺任何估值），求出**本回合可达的最小敌方残留场攻**。
//
// 判据只有一条：`clearAtk === 0`（本回合物理上能清干净）而实际回合末还留着怪 ⇒ **漏解**。
// 这正是用户那三条复盘指向的东西，而且它不会像胜率那样被几十个无关决策平均掉。
//
// 用法：
//   node tools/train/tmp_tactics.mjs --deck 142 --opp-deck 39 --seed 20260101 --games 4
//   node tools/train/tmp_tactics.mjs --deck 142 --opp-deck 39 --seeds 20260201,20260202 --games 120
//   --node-cap 20000   枚举节点预算（被截断的回合标记为「不可判定」，不计入漏解）
//   --max-analysis 120 最多分析多少个回合（从前往后）
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel, resolveDeployModelPath } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { enumerateTurnEnds, assessThreat } from '../../src/decide/turn-ends.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { applyActionLocally, enumerateActions } from '../../src/core/legality.js';
import { reachDamageUpperBound } from '../../src/decide/rollout.js';
import { writeFileSync } from 'node:fs';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const GAMES = Number(arg('games', 4));
const MAXT = Number(arg('max-turns', 40));
const NODE_CAP = Number(arg('node-cap', 20000));
const MAX_ANALYSIS = Number(arg('max-analysis', 120));
const dumpPath = arg('dump', null); // 把漏解场景导出成 JSON fixture，供 tmp_scene.mjs 复现打分
// `--tuning key=v,key=v` 直接覆盖 rollout opts（buildDeployOpts 已把 deck 的 actionTuning 展平进来，
// 这里只是再压一层，用于「同一套场景、换一组旋钮」逐档对比漏解率）。
const TUNING = String(arg('tuning', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [k, v] = s.split('=');
    return [k.trim(), Number(v)];
  })
  .filter(([k, v]) => k && Number.isFinite(v));
const SEEDS = String(arg('seeds', arg('seed', 20260101)))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

// 我方 = 生产口径（deploy 路径）。对手 = 与 `--opp heur` 同源的启发式。
let model = null;
try {
  // loadDeployModel 返回 { path, model }；buildDeployOpts 要的是里面的 model。
  model = loadDeployModel(MAIN).model;
} catch {
  model = null;
}
const opts = buildDeployOpts(deck, model);
if (TUNING.length) {
  for (const [k, v] of TUNING) opts[k] = v;
  console.log(`旋钮覆盖：${TUNING.map(([k, v]) => `${k}=${v}`).join(' ')}`);
}
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
// `--a7 <残留场攻罚分>` 把决策器整体换成 A7（回合末枚举）。用途是回答
// 「同一批回合、换 A7 之后漏解率降到多少」；不给则走生产 A4。`--a7-l0` 关掉 λV。
const A7_ARG = arg('a7', null);
const A7_PENALTY = A7_ARG == null ? null : Number(A7_ARG);
const A7_L0 = process.argv.includes('--a7-l0');
const A7_DRAW_CAP = Number(arg('a7-drawcap', 2));
const a7Opts = A7_PENALTY == null ? null : {
  valueFn: A7_L0 ? (s) => positionValue(s, {}) : opts.valueFn,
  nodeCap: NODE_CAP,
  maxMoves: 20,
  prune: 0,
  dedupe: 1,
  drawCap: A7_DRAW_CAP,
  // 默认 1.0 会用 opponentSwing.gain（场攻×1.1）罚一遍，再叠 oppBoardAtkPenalty 就是重复计费。
  threatWeight: 0,
  oppBoardAtkPenalty: A7_PENALTY,
};
const pickA7 = (st) => {
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) return { action: all[r.index] };
  }
  return pickDeployAction(st, ruleset, opts);
};
const oppDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const sumAtk = (b) => (Array.isArray(b) ? b : []).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const aliveN = (b) => (Array.isArray(b) ? b : []).filter((u) => (u?.health ?? 0) > 0).length;
const liveU = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);

// 零搜索的清场能力上界（与 tmp_cheap.mjs 同一套口径）：
// 场上攻击力 + 一次进化加成 + 手牌突进/疾驰随从的攻击力 + reachDamageUpperBound 里的减血项。
// 关键补丁是 `handRush`：`reachDamageUpperBound` 只认「入场曲减敌方血」，完全不算
// 「打低费突进随从去换怪」，而后者才是连击妖真正的解场手段。
const RUSH_KW2 = new Set(['rush', '突进', 'storm', 'charge', '疾驰']);
const kwOf2 = (c) => {
  const card = cards?.byId?.[String(c?.cardId ?? c?.id ?? '')];
  return [...(Array.isArray(c?.keywords) ? c.keywords : []), ...(Array.isArray(card?.keywords) ? card.keywords : [])];
};
function handRushAtk2(st) {
  const pp = Number(st?.me?.resource ?? 0) || 0;
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  const cands = [];
  for (const c of hand) {
    if (!c) continue;
    const cost = Number(c.cost ?? 0) || 0;
    if (cost > pp) continue;
    if (!kwOf2(c).some((k) => RUSH_KW2.has(String(k)))) continue;
    const card = cards?.byId?.[String(c?.cardId ?? c?.id ?? '')];
    const atk = Number(c.attack ?? c.atk ?? card?.atk ?? 0) || 0;
    if (atk > 0) cands.push({ cost, atk });
  }
  cands.sort((a, b) => b.atk / Math.max(1, a.cost) - a.atk / Math.max(1, b.cost));
  let bud = pp;
  let out = 0;
  for (const o of cands) {
    if (o.cost <= bud) {
      bud -= o.cost;
      out += o.atk;
    }
  }
  return out;
}
function clearBound(st) {
  const foe = liveU(st?.opponent?.board);
  if (!foe.length) return 0;
  const mine = liveU(st?.me?.board);
  const myAtk = sumAtk(mine);
  const sep = Number(st?.me?.sepRemaining ?? 0) || 0;
  const ep = Number(st?.me?.epRemaining ?? 0) || 0;
  const evo = mine.length ? (sep > 0 ? 3 : ep > 0 ? 2 : 0) : 0;
  let reduce = 0;
  try {
    reduce = Math.max(0, reachDamageUpperBound(st, 0) - myAtk - evo);
  } catch {
    reduce = 0;
  }
  return myAtk + evo + reduce + handRushAtk2(st);
}
const boardStr = (b) =>
  (Array.isArray(b) ? b : [])
    .filter((u) => (u?.health ?? 0) > 0)
    .map((u) => `${u.name ?? u.cardId}(${u.attack}/${u.health})${(u.grants ?? []).length ? `[${u.grants.join('|')}]` : ''}`)
    .join(' , ') || '(空)';
const handStr = (h) =>
  (Array.isArray(h) ? h : []).map((c) => `${c.name ?? c.cardId}(${c.cost})`).join(' , ') || '(空)';
const moveStr = (m) =>
  !m || !m.length
    ? 'END_TURN'
    : m
        .map((a) => {
          const t = String(a?.type ?? '?');
          const c = a?.cardId ? `#${a.cardId}` : '';
          const tg = a?.targetIndex != null ? `>t${a.targetIndex}` : '';
          return `${t}${c}${tg}`;
        })
        .join(' → ');

console.log(`deck ${MAIN} vs ${OPP}｜seeds ${SEEDS.join(',')}｜每 seed ${GAMES} 局｜nodeCap ${NODE_CAP}`);
console.log(`V 表：${(() => { try { return resolveDeployModelPath(MAIN) ?? '(无, 纯 Φ)'; } catch { return '(解析失败)'; } })()}`);
console.log(`生产 opts：steps=${opts.steps} endTurnNoApply=${opts.endTurnNoApply ?? 0} valueFn=${typeof opts.valueFn}`);

const rows = []; // { seed, turn, startState, foeBefore, foeAtkAfter, foeUnitsAfter, myActs }
let gamesDone = 0;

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
  let startState = null;
  let myActs = [];
  for (let step = 0; done < GAMES && step < 400000; step += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      await env.observe();
      continue;
    }
    const key = `${st.turn}`;
    if (turnKey !== key) {
      turnKey = key;
      startState = JSON.parse(JSON.stringify(st));
      myActs = [];
    }
    const pick = a7Opts ? pickA7(st) : pickDeployAction(st, ruleset, opts);
    const picked = pick?.action ?? { type: 'END_TURN' };
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) {
      const e = acts.findIndex((x) => x?.type === 'END_TURN');
      a = e >= 0 ? e : acts.length - 1;
    }
    const act = acts[a];
    myActs.push(act);
    // 只有 END_TURN 才能得到「本回合真正的终局面」：其余的中间动作由策略自己继续走。
    let endState = null;
    if (act?.type === 'END_TURN') {
      try {
        endState = applyActionLocally(st, act, ruleset);
      } catch {
        endState = null;
      }
    }
    const res = await env.step([a]);
    if (endState && startState) {
      const th0 = assessThreat(startState);
      rows.push({
        seed: SEED,
        turn: st.turn,
        startState,
        foeBefore: th0.threatAtk,
        // 场攻差门控用的量：敌方场面攻击力 − 我方场面攻击力（零搜索，O(随从)）。
        gap0: (Number(th0.threatAtk) || 0) - (Number(th0.myBoardAtk) || 0),
        mustClear: th0.mustClear === true,
        threat0: Number(th0.threatAtk) || 0,
        myBoardAtk0: Number(th0.myBoardAtk) || 0,
        oppUnits0: Number(th0.oppUnits) || 0,
        myHp0: Number(th0.myHp) || 0,
        lethal0: th0.lethal === true,
        // 零搜索清场能力上界 vs 敌方场上总血：缺口 <= 0 表示「廉价上界认为清得掉」。
        foeLife0: liveU(endState ? startState.opponent?.board : null).reduce((s, u) => s + (Number(u?.health) || 0), 0),
        cbound0: clearBound(startState),
        foeAtkAfter: sumAtk(endState.opponent?.board),
        foeUnitsAfter: aliveN(endState.opponent?.board),
        myActs: myActs.slice(0, -1), // 不含 END_TURN 本身
      });
      startState = null;
      turnKey = null;
    }
    if (res.termReason[0] !== null) {
      done += 1;
      gamesDone += 1;
      turnKey = null;
      startState = null;
    }
    await env.observe();
  }
}

console.log(`\n跑完 ${gamesDone} 局，共 ${rows.length} 个我方回合有完整终局面记录`);

// 只分析「回合末敌方还留着单位」的回合，且限制总次数。
const targets = rows.filter((r) => r.foeUnitsAfter > 0).slice(0, MAX_ANALYSIS);
console.log(`回合末敌方仍有场面：${rows.filter((r) => r.foeUnitsAfter > 0).length} 个，本次分析前 ${targets.length} 个`);

let exact = 0;
let truncated = 0;
let miss = 0;
const misses = [];
for (const r of targets) {
  let res = null;
  try {
    res = enumerateTurnEnds(r.startState, ruleset, {
      valueFn: () => 0, // 纯枚举：不掺任何估值，只问「能不能清」
      threatWeight: 0,
      nodeCap: NODE_CAP,
      maxMoves: 20,
      dedupe: 1,
      trackClear: 1,
    });
  } catch {
    res = null;
  }
  if (!res) {
    truncated += 1;
    continue;
  }
  if (!res.exact) {
    truncated += 1;
    continue;
  }
  exact += 1;
  r.clearAtk = res.clearAtk;
  r.clearMoves = res.clearMoves;
  r.ends = res.ends;
  if (res.clearAtk === 0 && r.foeUnitsAfter > 0) {
    miss += 1;
    misses.push(r);
  }
}

console.log(`可判定回合 ${exact}｜枚举被截断（不计入）${truncated}`);
console.log(`\n=== 漏解：本回合物理上能清干净，却留了怪 ===`);
console.log(`命中 ${miss} 个（占可判定 ${exact} 个的 ${exact ? ((miss / exact) * 100).toFixed(1) : '0.0'}%）`);

// 归因：漏解的这些回合，实际走法里「把攻击送给了脸」/「多进化了一次」各占多少。
const faceHits = (m) => (m ?? []).filter((a) => a?.type === 'ATTACK' && a?.targetIndex == null).length;
const evos = (m) => (m ?? []).filter((a) => String(a?.type ?? '').includes('EVOLVE')).length;
const nFace = misses.filter((m) => faceHits(m.myActs) > 0).length;
const nFaceAvoidable = misses.filter((m) => faceHits(m.myActs) > faceHits(m.clearMoves)).length;
const nEvoMore = misses.filter((m) => evos(m.myActs) > evos(m.clearMoves)).length;
console.log(`  其中 实际走法打了脸：${nFace}（比可清场走法多打脸：${nFaceAvoidable}）`);
console.log(`  其中 实际走法多进化了一次：${nEvoMore}`);

if (dumpPath) {
  const out = misses.map((m, i) => ({
    id: `${m.seed}_t${m.turn}_${i}`,
    seed: m.seed,
    turn: m.turn,
    expect: { clearAtk: 0, note: '本回合物理上可清空敌方场面' },
    got: { foeAtkAfter: m.foeAtkAfter, foeUnitsAfter: m.foeUnitsAfter, moves: m.myActs },
    clearMoves: m.clearMoves,
    state: m.startState,
  }));
  writeFileSync(dumpPath, JSON.stringify({ deck: MAIN, oppDeck: OPP, scenes: out }, null, 1), 'utf8');
  console.log(`\n场景已导出 ${out.length} 个 → ${dumpPath}`);
}

for (const m of misses.slice(0, 25)) {
  const t = assessThreat(m.startState);
  console.log(`\nseed ${m.seed} t${m.turn}｜起手敌场攻 ${m.foeBefore}｜回合末残留 ${m.foeAtkAfter}（${m.foeUnitsAfter} 个单位）`);
  console.log(`  我方 PP ${m.startState.me?.resource}/${m.startState.me?.maxResource} 血 ${m.startState.me?.health} 场 ${boardStr(m.startState.me?.board)}`);
  console.log(`  我方手牌 ${handStr(m.startState.me?.hand)}`);
  console.log(`  敌方场面 ${boardStr(m.startState.opponent?.board)}`);
  console.log(`  实际走法 ${moveStr(m.myActs)}`);
  console.log(`  可清场走法 ${moveStr(m.clearMoves)}`);
}

// 场攻差门控的实际触发率：门控量 `gap0 = threatAtk - myBoardAtk` 是零搜索的整数，
// 用它决定「要不要跑昂贵的回合末枚举」。这里给出它在**全部我方回合**上的分布，
// 以及在**漏解回合**与**非漏解回合**上的分位，才知道阈值该取多少。
if (rows.length) {
  const q = (arr, p) => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * s.length)))];
  };
  const all = rows.map((r) => r.gap0 ?? 0);
  const missSet = new Set(misses.map((m) => m.startState));
  const missGaps = rows.filter((r) => missSet.has(r.startState)).map((r) => r.gap0 ?? 0);
  const okGaps = rows.filter((r) => !missSet.has(r.startState)).map((r) => r.gap0 ?? 0);
  console.log(`\n=== 场攻差门控（gap0 = 敌方场攻 − 我方场攻，零搜索）===`);
  console.log(`全部我方回合 ${all.length} 个：p10=${q(all, 0.1)} p25=${q(all, 0.25)} p50=${q(all, 0.5)} p75=${q(all, 0.75)} p90=${q(all, 0.9)}`);
  console.log(`  漏解回合 ${missGaps.length} 个：p10=${q(missGaps, 0.1)} p25=${q(missGaps, 0.25)} p50=${q(missGaps, 0.5)} p90=${q(missGaps, 0.9)}`);
  console.log(`  非漏解回合 ${okGaps.length} 个：p10=${q(okGaps, 0.1)} p50=${q(okGaps, 0.5)} p90=${q(okGaps, 0.9)}`);
  for (const tau of [1, 2, 3, 5, 8]) {
    const on = all.filter((g) => g >= tau).length;
    const missOn = missGaps.filter((g) => g >= tau).length;
    const okOn = okGaps.filter((g) => g >= tau).length;
    console.log(`  τ=${tau}: 触发 ${on}/${all.length}（${((on / all.length) * 100).toFixed(1)}%）｜覆盖漏解 ${missGaps.length ? ((missOn / missGaps.length) * 100).toFixed(1) : '—'}%｜非漏解误触发 ${okGaps.length ? ((okOn / okGaps.length) * 100).toFixed(1) : '—'}%`);
  }

  // 判别力表：门控量在「漏解回合」与「非漏解回合」上的命中差。
  // Lift = 门控开时漏解率 / 全局漏解率；Lift 越接近 1 越说明这个量对漏解没信息量。
  const baseRate = exact ? miss / exact : 0;
  const cands = [
    ['mustClear', (r) => r.mustClear === true],
    ['gap0>=1', (r) => (r.gap0 ?? 0) >= 1],
    ['gap0>=3', (r) => (r.gap0 ?? 0) >= 3],
    ['gap0>=5', (r) => (r.gap0 ?? 0) >= 5],
    ['threatAtk>=myHp', (r) => (r.threat0 ?? 0) >= (r.myHp0 ?? 0)],
    ['oppUnits>=2', (r) => (r.oppUnits0 ?? 0) >= 2],
    ['gap0>=1&mustClear', (r) => (r.gap0 ?? 0) >= 1 && r.mustClear === true],
    ['gap0>=3&mustClear', (r) => (r.gap0 ?? 0) >= 3 && r.mustClear === true],
    ['上界够清(缺口<=0)', (r) => (r.foeLife0 ?? 0) - (r.cbound0 ?? 0) <= 0],
    ['上界够清&gap0>=1', (r) => (r.foeLife0 ?? 0) - (r.cbound0 ?? 0) <= 0 && (r.gap0 ?? 0) >= 1],
    ['上界够清&敌场攻>=2', (r) => (r.foeLife0 ?? 0) - (r.cbound0 ?? 0) <= 0 && (r.threat0 ?? 0) >= 2],
  ];
  console.log(`\n=== 门控量判别力（全局漏解率 ${(baseRate * 100).toFixed(1)}%）===`);
  console.log(`  判据                  触发率   覆盖漏解   门控开时漏解率   Lift`);
  for (const [name, f] of cands) {
    const hitRows = rows.filter(f);
    if (!hitRows.length) {
      console.log(`  ${name.padEnd(22)} 0.0%     —          —               —`);
      continue;
    }
    const hitMiss = hitRows.filter((r) => missSet.has(r.startState)).length;
    const trig = (hitRows.length / rows.length) * 100;
    const cov = missGaps.length ? (hitMiss / missGaps.length) * 100 : 0;
    const rate = (hitMiss / hitRows.length) * 100;
    console.log(`  ${name.padEnd(22)} ${trig.toFixed(1).padStart(5)}%  ${cov.toFixed(1).padStart(7)}%  ${rate.toFixed(1).padStart(11)}%   ${(baseRate ? rate / (baseRate * 100) : 0).toFixed(2)}`);
  }
}
