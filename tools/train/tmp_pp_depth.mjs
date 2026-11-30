// A7 枚举预算实测：`maxMoves`（默认 20 步）还是 `nodeCap` 先成为天花板？
//
// 输入用 `logs/scenes_vs39.json` 里的**真实回合起点局面**（每个元素带完整 state），
// 对每个局面跑一遍 `enumerateTurnEnds`（生产叶值口径），按 PP 分组统计
// `nodes / depth / ends / exact / ms`。
//
//   node tools/train/tmp_pp_depth.mjs --min-pp 5 --limit 30 --node-cap 20000
//   --max-moves 20   覆盖 maxMoves（不传则用 TURN_ENDS 默认）
import { readFileSync } from 'node:fs';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { positionValue, KEYWORD_VALUE } from '../../src/decide/heuristic.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { rolloutTo, scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const FILE = String(arg('file', 'logs/scenes_vs39.json'));
const MIN_PP = Number(arg('min-pp', 0));
const MAX_PP = Number(arg('max-pp', 99));
const LIMIT = Number(arg('limit', 30));
const NODE_CAP = Number(arg('node-cap', 20000));
const MAX_MOVES = Number(arg('max-moves', 0)) || undefined;
const MIN_STOP = Number(arg('min-stop', 0));
// `--sweep 0,1,2,3`：对每个局面跑多档 minStopDepth，输出配对对比（看 index 到底会不会变）。
const SWEEP = String(arg('sweep', ''))
  .split(',')
  .map((x) => Number(x.trim()))
  .filter((x) => Number.isFinite(x));
// `--top-k N`：额外统计叶值 top-K 相邻间隙（赢家诅咒判据）。默认 0 = 不收集。
const TOP_K = Number(arg('top-k', 0));
// `--tie-break first|deeper|clear|clear-deeper`：并列叶值的次生判据。默认 first。
const TIE_BREAK = String(arg('tie-break', 'first'));
// `--tb-sweep a,b,c`：对 tie-break 做配对扫描。
const TB_SWEEP = String(arg('tb-sweep', ''))
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean);
// `--sol-sweep 0,1`：对 `stopOnlyLeaf`（强制打满）做配对扫描。
const SOL_SWEEP = String(arg('sol-sweep', ''))
  .split(',')
  .map((x) => Number(x.trim()))
  .filter((x) => Number.isFinite(x));
// `--perfirst 1`：**混合形态**（A4 候选集 + 全枚举续演）。
// 动机：A7 按首步聚合后候选集 == A4，所以 A7 单跑恒输；A4 的弱点是每个首步之后只有
// **一条**贪心续演。混合 = 保留 A4 的全部首步，但每个首步取其子树里 Φ 最优的叶端，
// 再用真引擎 rollout 打分 ⇒ 解空间严格包含 A4，且下一步仍然是候选集内的最优。
// 判据：首步与 A4 的差异率、以及（人工）叶值是否更高。
const PERFIRST = Number(arg('perfirst', 0)) !== 0;

// `--hybrid K`：A7 找候选 + 真引擎 rollout 精排。
// 机制：A7 的候选按首步聚合后是 A4 的子集，所以只有当**叶值比 A4 的 12 步贪心更准**
// 时全枚举才有增量。做法=取 Φ 前 K 个叶端，各自 `rolloutTo` 到跨回合终点再打分，
// 取最高者。若这条路也 0 变化，A7 的决策就对叶语义免疫，整条路线可以收档。
const HYBRID = Number(arg('hybrid', 0));
const HY_STEPS = Number(arg('hy-steps', 12));

// `--mix <λ>`：用 A7 `te` 臂的**真实叶值**（Φ + λ·V）重跑，默认 -1 = 只用纯 Φ。
// 为什么必须有这个开关：纯 Φ 口径下限制收手深度**一个 index 都没改**，
// 但 A7 的 `tePhi`（纯 Φ）臂本身就掉 16pp ⇒ 掉分不来自收手深度。
// 唯一还没排除的是 λ·V 那一项——V 表是在 A4 的 12 步叶上采样的，
// 「手牌多、PP 剩」这类状态对它可能天然偏正，从而抬高浅层收手点。
const MIX = Number(arg('mix', -1));
const DECK_FILE = String(arg('deck-file', 'data/decks/svwb-龟-连击妖-10.json'));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json'));
let valueOpts = {};
if (MIX >= 0) {
  const dj = JSON.parse(readFileSync(DECK_FILE, 'utf8'));
  const deck = dj?.deck ?? dj;
  const w = resolvePhi(deck);
  const keyCards = resolvePhiKeyCards(deck);
  const model = loadPhiModel(PHI_PATH);
  const leafOpts = { weights: w, keywords: KEYWORD_VALUE };
  valueOpts = {
    valueFn: (st) => {
      const v = learnedPhiValue(st, { weights: w, keyCards }, model);
      // 终局硬夹不能被 λ 缩放或稀释，与 bench.mjs L1841 完全一致。
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(st, leafOpts) + MIX * v;
    },
  };
}

const ruleset = await loadRuleset();
loadCards();
// 统一叶值口径：有 `--mix` 就用 bench 的真实叶值（Φ+λV，含终局硬夹），否则纯 Φ。
const leafFn = valueOpts.valueFn ?? ((s) => positionValue(s, { keywords: KEYWORD_VALUE }));
// A4 复现口径：`r12mix1` 臂 = steps 12 + table 'phi' + mix λ。opts 需要
// weights(Φ) + 卡组 actionTuning + 同一个 valueFn，否则比的不是生产 A4。
const A4_OPTS = (() => {
  const dj = JSON.parse(readFileSync(DECK_FILE, 'utf8'));
  const deck = dj?.deck ?? dj;
  const o = { keywords: KEYWORD_VALUE, steps: 12, maxActionsPerTurn: 24, ...resolveActionTuning(deck) };
  const w4 = resolvePhi(deck);
  if (w4) o.weights = w4;
  if (MIX >= 0) o.valueFn = leafFn;
  return o;
})();

const raw = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(raw) ? raw : (raw.scenes ?? raw.rows ?? []);
let items = arr
  .map((r) => ({ r, pp: Number(r?.state?.me?.resource ?? -1) }))
  .filter((x) => x.pp >= MIN_PP && x.pp <= MAX_PP && x.r?.state);
// 高 PP 优先，便于观察最贵的样本。
items.sort((a, b) => b.pp - a.pp);
items = items.slice(0, LIMIT);

console.log(
  `${FILE}｜共 ${arr.length} 局面，取 pp∈[${MIN_PP},${MAX_PP}] 的前 ${items.length} 个｜nodeCap ${NODE_CAP}｜maxMoves ${MAX_MOVES ?? '(默认 20)'}｜minStopDepth ${MIN_STOP}\n`,
);
console.log('  id                    pp hand 敌随从  nodes  depth   ends  stops  exact     ms  index  value');

const rows = [];

// ===== perfirst 模式：A4 候选集 + 全枚举续演 =====
// 对每个顶层首步取「该首步子树里 Φ 最优的收手叶端」，再用真引擎 rollout(12) 打分。
// 这是唯一一个候选集**严格包含** A4 的形态，理论上界应 ≥ A4。
if (PERFIRST) {
  console.log(`\n=== perfirst：全枚举按首步分组 + rollout(${HY_STEPS}) 精排（叶值 ${MIX >= 0 ? `Φ+${MIX}·V` : '纯 Φ'}）===`);
  console.log(`  ${'id'.padEnd(20)} pp hand 敌  ends 首步数    A7    pf    A4      A7v     pfv      A4v`);
  let total = 0;
  let changed = 0;
  let pfNeA4 = 0;
  let a7NeA4 = 0;
  let pfBetter = 0;
  let pfWorse = 0;
  const cnt = { n: 0, foeAtkPf: 0, foeAtkA4: 0, myAtkPf: 0, myAtkA4: 0, foeBetter: 0, foeWorse: 0,
    dmgPf: 0, dmgA4: 0, clearN: 0, clearFa: 0, clearDmg: 0, heavy: 0, band: {} };
  // 可达性累加器（「能解场」这条验收的唯一硬证据）。
  const reach = { n: 0, foeNT: 0, canZero: 0, a4CanZero: 0, improv: 0, a4Improv: 0, sameBest: 0,
    bestAll: 0, bestA4: 0, foe0: 0, bestA4Worse: 0 };
  for (const { r, pp } of items) {
    const st = r.state;
    const hand = (st?.me?.hand ?? []).length;
    const foe = (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
    let res = null;
    try {
      res = enumerateTurnEnds(st, ruleset, { nodeCap: NODE_CAP, perFirst: 1, perFirstMinFoe: 1, ...valueOpts });
    } catch (e) {
      console.log(`  ${String(r.id).padEnd(20)} pp=${pp} ERROR ${String(e?.message ?? e)}`);
      continue;
    }
    const pf = res.perFirst;
    if (!pf || !pf.size) {
      console.log(`  ${String(r.id).padEnd(20)} pp=${pp} (无分组候选)`);
      continue;
    }
    // 每个首步 → 其最优叶端 → rollout 打分
    const rows = [];
    for (const [k, e] of pf) {
      let v = -Infinity;
      let end = null;
      try {
        end = rolloutTo(e.st, ruleset, { steps: HY_STEPS, maxActionsPerTurn: 24 }).state;
        v = leafFn(end);
      } catch (err) {
        v = -Infinity;
      }
      rows.push({ k, phiV: e.v, rv: v, end });
    }
    let bi = 0;
    for (let i = 1; i < rows.length; i += 1) if (rows[i].rv > rows[bi].rv) bi = i;
    const pfIdx = rows[bi].k === -1 ? null : rows[bi].k;
    // ===== A4 复现 =====
    let a4Idx = null;
    let a4Val = null;
    let a4Act = null;
    let a4Ok = false;
    try {
      const r4 = scoreCandidatesRollout(st, ruleset, A4_OPTS);
      const acts = r4?.actions ?? [];
      const scs = r4?.scores ?? [];
      let b4 = 0;
      for (let i = 1; i < scs.length; i += 1) if (scs[i] > scs[b4]) b4 = i;
      a4Idx = acts[b4] ? b4 : null;
      a4Val = scs[b4] ?? null;
      a4Act = acts[b4] ?? null;
      a4Ok = true;
    } catch (err) {
      a4Idx = null;
    }
    // 战术对比（**不依赖 Φ**）：打脸伤害 / 我方场攻 / 敌方场攻。
    // `dmg` = 敌方初始血 − 终局血量，即这条线的**输出**；`fa` = 敌方残留场攻，即**解场结果**。
    // 两者的权衡斜率就是「解多少」的定价依据：若某场景 `fa` 大降而 `dmg` 不掉 ⇒ 免费解场，
    // 该无条件解；若 `dmg` 掉得多 ⇒ 有代价，才需要「什么情况下解」的规则。
    //
    // ★ 同口径终点（踩过的坑，务必保留这段说明）：
    // `scoreCandidatesRollout` 返回的 `nexts[i]` 是**首步执行后**的状态
    // （rollout.js L1950 `nexts[i] = next`），12 步终点是它内部的局部量 `rolled.state`，没暴露。
    // 早先版本把 `nexts[b4]` 当 A4 叶、把 perfirst 的 A7 叶端再 rollout 当 perfirst 叶，
    // 两边起点根本不同（A4 侧首步后血量未动、敌方场面原样保留），于是得到
    // 「A4 打脸 0.04 vs perfirst 2.21」「敌场攻 5.24 vs 2.87」这类**假优势**。
    //
    // ★★ 正确口径（现在用的）：**同一套全枚举内的叶端对比**。
    // `perFirst` 本来就是「按首步分组 → 每组最优叶端」，所以可以**直接查 A4 首步那一组的叶端**，
    // 与 perfirst 首步那一组的叶端比。两者都来自同一棵树、同一套 Φ、同一个 maxMoves，
    // 唯一差异就是**首步**。而且叶端是「本回合打满」的局面，没有被跨回合 horizon 冲掉 ——
    // 这正好是用户要的「能解场」的粒度。
    // 12 步 rollout 口径（下面 `simAfter`）已降级为旁证：它跨 2 个回合，会把本回合的
    // 解场差异洗平（实测两边我方场攻 6.19 = 6.19，因为贪心 rollout 收敛到同一局面）。
    const fh0 = Number(st?.opponent?.health) || 0;
    const tat = (s) => ({
      ma: (s?.me?.board ?? []).reduce((a, u) => a + (Number(u?.attack) || 0), 0),
      fa: (s?.opponent?.board ?? []).reduce((a, u) => a + (Number(u?.attack) || 0), 0),
      mh: Number(s?.me?.health) || 0,
      fh: Number(s?.opponent?.health) || 0,
      dmg: fh0 - (Number(s?.opponent?.health) || 0),
    });
    const leafPf = pf.get(rows[bi].k)?.st ?? null;
    const leafA4 = a4Ok ? (pf.get(a4Idx ?? -1)?.st ?? null) : null;
    const tp = leafPf ? tat(leafPf) : null;
    const ta = leafA4 ? tat(leafA4) : null;
    if (tp && ta) {
      cnt.foeAtkPf += tp.fa;
      cnt.foeAtkA4 += ta.fa;
      cnt.myAtkPf += tp.ma;
      cnt.myAtkA4 += ta.ma;
      cnt.dmgPf += tp.dmg;
      cnt.dmgA4 += ta.dmg;
      cnt.n += 1;
      if (tp.fa < ta.fa) cnt.foeBetter += 1;
      else if (tp.fa > ta.fa) cnt.foeWorse += 1;
      // 解场代价分档：以 A4 为参照，看 perfirst 多解了多少场攻、少打了多少伤害。
      const dFa = tp.fa - ta.fa; // 负数 = 多解了
      const dDmg = tp.dmg - ta.dmg; // 负数 = 少打了
      const band = dFa >= 0
        ? 'no-clear' // perfirst 反而没多解
        : dDmg >= -1
          ? 'free' // 多解且几乎不牺牲输出
          : dDmg >= -3
            ? 'cheap' // 牺牲 ≤3 点输出
            : 'costly'; // 牺牲 >3 点输出
      cnt.band[band] = (cnt.band[band] ?? 0) + 1;
      // 只有「多解」的样本才计入代价斜率。
      if (dFa < 0) {
        cnt.clearN += 1;
        cnt.clearFa += -dFa;
        cnt.clearDmg += -dDmg;
        if (-dDmg > 3) cnt.heavy += 1;
      }
    }
    // ===== 可达性：枚举里到底能不能把场解掉（与 Φ 偏好无关）=====
    // 判据全部基于 `perFirstMin`（每个首步子树里敌方残留场攻最小的叶端），
    // 而 `perFirstBest` 是 Φ 最优叶端 —— 两者回答的问题不同，不能混用。
    const pfm = res.perFirstMin ?? null;
    if (pfm && pfm.size) {
      const foe0 = (st?.opponent?.board ?? []).reduce((a, u) => a + (Number(u?.attack) || 0), 0);
      const bestAll = Math.min(...[...pfm.values()].map((e) => e.fa));
      const bestA4 = a4Ok ? (pfm.get(a4Idx ?? -1)?.fa ?? Infinity) : Infinity;
      reach.n += 1;
      reach.foe0 += foe0;
      reach.bestAll += bestAll;
      reach.bestA4 += Number.isFinite(bestA4) ? bestA4 : foe0;
      if (foe0 > 0) {
        reach.foeNT += 1;
        if (bestAll === 0) reach.canZero += 1;
        if (bestA4 === 0) reach.a4CanZero += 1;
        if (bestAll < foe0) reach.improv += 1;
        if (bestA4 < foe0) reach.a4Improv += 1;
        if (bestA4 === bestAll) reach.sameBest += 1;
        if (bestA4 > bestAll) reach.bestA4Worse += 1;
      }
    }
    total += 1;
    if (res.index !== pfIdx) changed += 1;
    if (pfIdx !== a4Idx) pfNeA4 += 1;
    if (res.index !== a4Idx) a7NeA4 += 1;
    if (a4Val != null && Number.isFinite(rows[bi].rv)) {
      if (rows[bi].rv > a4Val + 1e-9) pfBetter += 1;
      else if (rows[bi].rv < a4Val - 1e-9) pfWorse += 1;
    }
    console.log(
      `  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)} ${String(hand).padStart(4)} ${String(foe).padStart(2)} ` +
        `${String(res.ends).padStart(6)} ${String(rows.length).padStart(6)} ${String(res.index ?? 'null').padStart(5)} ` +
        `${String(pfIdx ?? 'null').padStart(5)} ${String(a4Idx ?? 'null').padStart(5)} ` +
        `${Number(res.value).toFixed(2).padStart(7)} ${rows[bi].rv.toFixed(2).padStart(8)} ` +
        `${a4Val == null ? '     -  ' : a4Val.toFixed(2).padStart(8)}` +
        `${tp && ta ? `  dmg ${String(ta.dmg).padStart(2)}→${String(tp.dmg).padStart(2)}  fa ${String(ta.fa).padStart(2)}→${String(tp.fa).padStart(2)}` : ''}` +
        `${pfIdx !== a4Idx ? ' ←A4' : ''}`,
    );
  }
  const fy = (a) => (total ? Math.round((a / total) * 100) : 0);
  console.log(`\n  perfirst 首步 ≠ A7 默认：${changed}/${total}（${fy(changed)}%）`);
  console.log(`  perfirst 首步 ≠ A4：${pfNeA4}/${total}（${fy(pfNeA4)}%）`);
  console.log(`  A7 默认首步 ≠ A4：${a7NeA4}/${total}（${fy(a7NeA4)}%）`);
  console.log(`  perfirst 叶值 > A4 叶值：${pfBetter}/${total}；< A4：${pfWorse}/${total}`);
  if (cnt.n) {
    const d = (a) => (a / cnt.n).toFixed(2);
    console.log(`\n  —— 战术对比（同一棵枚举树的叶端：A4 首步组 vs perfirst 首步组，n=${cnt.n}）——`);
    console.log(`  我方场攻  perfirst ${d(cnt.myAtkPf)}  vs  A4 ${d(cnt.myAtkA4)}`);
    console.log(`  敌方场攻  perfirst ${d(cnt.foeAtkPf)}  vs  A4 ${d(cnt.foeAtkA4)}   ← 越低越好`);
    console.log(`  打脸伤害  perfirst ${d(cnt.dmgPf)}  vs  A4 ${d(cnt.dmgA4)}   ← 越高越好`);
    console.log(`  敌场攻更低 perfirst ${cnt.foeBetter} / A4 ${cnt.foeWorse} / 平 ${cnt.n - cnt.foeBetter - cnt.foeWorse}`);
    // ===== 解场代价分档：这是「什么情况下解、解多少」的定价基础 =====
    const b = cnt.band;
    console.log(`\n  —— 解场代价分档（以 A4 为参照，perfirst 多解的样本）——`);
    console.log(`  免费解场（Δ打脸 ≥ −1）      ${b.free ?? 0}  ← 应当无条件解`);
    console.log(`  便宜解场（Δ打脸 −1 ~ −3）   ${b.cheap ?? 0}`);
    console.log(`  昂贵解场（Δ打脸 < −3）      ${b.costly ?? 0}  ← 只有这些才需要「什么时候解」的规则`);
    console.log(`  反而没多解（Δ场攻 ≥ 0）      ${b['no-clear'] ?? 0}`);
    if (cnt.clearN) {
      console.log(`\n  多解样本 ${cnt.clearN} 个：共多解 ${cnt.clearFa.toFixed(0)} 点场攻，代价 ${cnt.clearDmg.toFixed(0)} 点打脸`);
      console.log(`  ⇒ 定价 = ${(cnt.clearDmg / cnt.clearFa).toFixed(2)} 点打脸 / 1 点敌场攻` +
        `（1 点场攻 ≈ 1 点血，比值 <1 就划算）`);
    }
  }
  if (reach.n) {
    const q = (a, b2) => (b2 ? `${a}/${b2}（${Math.round((a / b2) * 100)}%）` : `${a}/0`);
    const rn = reach.n;
    console.log(`\n  —— 可达性（每首步子树里「敌方残留场攻最小」的叶端；与 Φ 偏好无关，n=${rn}）——`);
    console.log(`  起点敌场攻合计 ${reach.foe0}，其中敌有场面的局面 ${reach.foeNT} 个`);
    console.log(`  全局最优可达敌场攻均值 ${(reach.bestAll / rn).toFixed(2)}    A4 首步组可达均值 ${(reach.bestA4 / rn).toFixed(2)}`);
    console.log(`  能完全解干净（可达 0）      全局 ${q(reach.canZero, reach.foeNT)}   A4 首步组 ${q(reach.a4CanZero, reach.foeNT)}`);
    console.log(`  能降低敌场攻                全局 ${q(reach.improv, reach.foeNT)}   A4 首步组 ${q(reach.a4Improv, reach.foeNT)}`);
    console.log(`  A4 首步组已是全局最优       ${q(reach.sameBest, reach.foeNT)}`);
    console.log(`  A4 首步组没达到全局最优     ${q(reach.bestA4Worse, reach.foeNT)}  ← 这些才是「首步选错」`);
  }
  process.exit(0);
}

// ===== hybrid 模式：A7 找候选 + 真引擎 rollout 精排 =====
// 这是 A7 唯一还有理论增量的形态。判据：leaf-top1（Φ 挑的）与 rollout-top1 是否同一个首步。
// 若两者总是一致 ⇒ 叶语义不是问题，A7 掉分来自全枚举本身；若大面积不一致 ⇒
// 应当把叶值换成 rollout，值得做成正式臂去 bench。
if (HYBRID > 0) {
  console.log(`\n=== hybrid：Φ 前 ${HYBRID} 叶端 × rollout(${HY_STEPS} 步) 精排（叶值 ${MIX >= 0 ? `Φ+${MIX}·V` : '纯 Φ'}）===`);
  console.log(`  ${'id'.padEnd(20)} pp hand 敌  ends    A7   hy    A4      A7v  精排v     A4v`);
  let flipped = 0;
  let total = 0;
  let idxChanged = 0;
  let a7vsA4 = 0;
  let hyvsA4 = 0;
  const rankMoves = [];
  for (const { r, pp } of items) {
    const st = r.state;
    const hand = (st?.me?.hand ?? []).length;
    const foe = (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
    let res = null;
    try {
      res = enumerateTurnEnds(st, ruleset, { nodeCap: NODE_CAP, topK: HYBRID, ...valueOpts });
    } catch (e) {
      console.log(`${String(r.id).padEnd(20)} pp=${pp} ERROR ${String(e?.message ?? e)}`);
      continue;
    }
    const tv = res.topVals ?? [];
    if (!tv.length) {
      console.log(`  ${String(r.id).padEnd(20)} pp=${pp} (无叶端候选)`);
      continue;
    }
    const scored = [];
    for (const e of tv) {
      let v = -Infinity;
      try {
        v = leafFn(rolloutTo(e.st, ruleset, { steps: HY_STEPS, maxActionsPerTurn: 24 }).state);
      } catch (err) {
        v = -Infinity;
      }
      scored.push({ phiV: e.v, rv: v, index: e.index, depth: e.depth });
    }
    // rollout 精排后的第一名（-Infinity 一律排后）
    let best = 0;
    for (let i = 1; i < scored.length; i += 1) if (scored[i].rv > scored[best].rv) best = i;
    // ===== A4 复现：枚举首步 + 12 步贪心 rollout + 同一叶值 =====
    // 用卡组自带的 actionTuning（deck 142: innerComboBias 60 / comboFiredBias 12 /
    // endTurnBiasPerAtk -8 …），否则复现的不是生产 A4。
    let a4Idx = null;
    let a4Val = null;
    try {
      const r4 = scoreCandidatesRollout(st, ruleset, A4_OPTS);
      const acts = r4?.actions ?? [];
      const scs = r4?.scores ?? [];
      let bi = 0;
      for (let i = 1; i < scs.length; i += 1) if (scs[i] > scs[bi]) bi = i;
      a4Idx = acts[bi] ? bi : null;
      a4Val = scs[bi] ?? null;
    } catch (err) {
      a4Idx = `ERR:${String(err?.message ?? err).slice(0, 24)}`;
    }
    total += 1;
    const flip = best !== 0;
    if (flip) flipped += 1;
    const defIdx = res.index;
    const hyIdx = scored[best].index;
    if (defIdx !== hyIdx) idxChanged += 1;
    if (defIdx !== a4Idx) a7vsA4 += 1;
    if (hyIdx !== a4Idx) hyvsA4 += 1;
    rankMoves.push(best);
    console.log(
      `  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)} ${String(hand).padStart(4)} ${String(foe).padStart(2)}  ${String(res.ends).padStart(6)}  ` +
        `${String(defIdx ?? 'null').padStart(7)}  ${String(hyIdx ?? 'null').padStart(5)}  ${String(a4Idx ?? 'null').padStart(7)}  ` +
        `${Number(res.value).toFixed(2).padStart(7)}  ${scored[best].rv.toFixed(2).padStart(9)}  ` +
        `${a4Val == null ? '    -    ' : a4Val.toFixed(2).padStart(8)}  ` +
        `${defIdx !== hyIdx ? ' ←hy' : '    '}${defIdx !== a4Idx ? ' ←A4' : ''}`,
    );
  }
  const fy = (a, f) => (total ? Math.round((a / total) * 100) : 0);
  console.log(`\n  Φ-top1 被 rollout 精排推翻：${flipped}/${total}（${fy(flipped)}%）`);
  console.log(`  首步 index 实际改变（A7 → hybrid）：${idxChanged}/${total}（${fy(idxChanged)}%）`);
  console.log(`  A7 首步 ≠ A4 首步：${a7vsA4}/${total}（${fy(a7vsA4)}%）`);
  console.log(`  hybrid 首步 ≠ A4 首步：${hyvsA4}/${total}（${fy(hyvsA4)}%）`);
  const deep = rankMoves.filter((x) => x > 0).length;
  console.log(`  Φ-top1 排在 rollout 第 2 名及以后：${deep}/${total}`);
  process.exit(0);
}

// ===== top-k 模式：赢家诅咒判据 =====
// A7 在 ~1.2 万个收手候选上做 argmax。若 top1 与 top2 的叶值间隙远小于
// 叶子估值的噪声尺度，则该 argmax 是被噪声驱动的 —— 候选越多越偏向噪声，
// 这就是 A7 掉 16-21pp 的机制。间隙越大越安全。
if (TOP_K > 0) {
  console.log(`\n=== 叶值 top-${TOP_K} 间隙（叶值 ${MIX >= 0 ? `Φ+${MIX}·V` : '纯 Φ'}）===`);
  console.log(`  ${'id'.padEnd(20)} pp hand 敌  ends  v1−v2   v1−v4   v1−v8  v1−v16  v1−vK  v1  d(v1)`);
  const gaps = { 2: [], 4: [], 8: [], 16: [], K: [] };
  for (const { r, pp } of items) {
    const st = r.state;
    const hand = (st?.me?.hand ?? []).length;
    const foe = (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
    let res = null;
    try {
      res = enumerateTurnEnds(st, ruleset, { nodeCap: NODE_CAP, topK: TOP_K, ...valueOpts });
    } catch (e) {
      console.log(`${String(r.id).padEnd(20)} pp=${pp} ERROR ${String(e?.message ?? e)}`);
      continue;
    }
    const tv = res.topVals ?? [];
    if (tv.length < 2) {
      console.log(`  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)} ${String(hand).padStart(4)} ${String(foe).padStart(2)}  ${String(res.ends).padStart(6)}  (候选不足)`);
      continue;
    }
    const g = (k) => (tv.length > k ? tv[0].v - tv[k].v : NaN);
    const gk = tv[0].v - tv[tv.length - 1].v;
    for (const k of [1, 3, 7, 15]) if (tv.length > k) gaps[{ 1: 2, 3: 4, 7: 8, 15: 16 }[k]].push(tv[0].v - tv[k].v);
    gaps.K.push(gk);
    console.log(
      `  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)} ${String(hand).padStart(4)} ${String(foe).padStart(2)}  ${String(res.ends).padStart(6)}  ` +
        [2, 4, 8, 16].map((k) => (Number.isNaN(g(k - 1)) ? '—' : g(k - 1).toFixed(2)).padStart(6)).join('  ') +
        ` ${gk.toFixed(2).padStart(6)}  ${tv[0].v.toFixed(2).padStart(7)}  ${String(tv[0].depth).padStart(4)}`,
    );
  }
  const md = (a) => {
    if (!a.length) return '—';
    const s = [...a].sort((x, y) => x - y);
    return s[Math.floor(s.length / 2)].toFixed(3);
  };
  console.log(`\n  间隙中位：v1−v2=${md(gaps[2])}  v1−v4=${md(gaps[4])}  v1−v8=${md(gaps[8])}  v1−v16=${md(gaps[16])}  v1−vK=${md(gaps.K)}`);
  const ties = gaps[2].filter((x) => Math.abs(x) < 0.01).length;
  console.log(`  top1≡top2（间隙 <0.01）：${ties}/${gaps[2].length}（${gaps[2].length ? Math.round((ties / gaps[2].length) * 100) : 0}%）`);
  process.exit(0);
}

// ===== sweep 模式：配对扫描 =====
// `--sweep` 扫 minStopDepth；`--tb-sweep` 扫 tie-break。两者互斥，后者优先。
if (SWEEP.length || TB_SWEEP.length || SOL_SWEEP.length) {
  const isSol = SOL_SWEEP.length > 0;
  const isTb = !isSol && TB_SWEEP.length > 0;
  const arms = isSol
    ? SOL_SWEEP.map((sol) => ({ sol }))
    : isTb
      ? TB_SWEEP.map((tb) => ({ tb }))
      : SWEEP.map((ms) => ({ ms }));
  const label = (a) => (isSol ? `leaf${a.sol}` : isTb ? a.tb : `d${a.ms}`);
  console.log(
    `\n=== 配对扫描（叶值 ${MIX >= 0 ? `Φ+${MIX}·V` : '纯 Φ'}）档位 ${arms.map(label).join(' / ')} ===`,
  );
  console.log(
    `  ${'id'.padEnd(20)} pp hand 敌  ${arms.map((a) => `idx@${label(a)}`.padStart(14)).join('')}  ` +
      `${arms.map((a) => `残攻@${label(a)}`.padStart(14)).join('')}  变化`,
  );
  let changed = 0;
  let total = 0;
  const improved = [];
  for (const { r, pp } of items) {
    const st = r.state;
    const hand = (st?.me?.hand ?? []).length;
    const foe = (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
    const out = [];
    for (const a of arms) {
      let res = null;
      try {
        res = enumerateTurnEnds(st, ruleset, {
          nodeCap: NODE_CAP,
          minStopDepth: isTb || isSol ? MIN_STOP : a.ms,
          tieBreak: isTb ? a.tb : TIE_BREAK,
          stopOnlyLeaf: isSol ? a.sol : 0,
          ...valueOpts,
          ...(MAX_MOVES ? { maxMoves: MAX_MOVES } : {}),
        });
      } catch (e) {
        console.log(`${String(r.id).padEnd(20)} pp=${pp} ERROR ${String(e?.message ?? e)}`);
        break;
      }
      out.push(res);
    }
    if (out.length !== arms.length) continue;
    total += 1;
    const idx = out.map((x) => x.index);
    const same = idx.every((v) => v === idx[0]);
    if (!same) changed += 1;
    const fa = out.map((x) => Number(x.stopFoeAtk ?? 0));
    improved.push({ foe0: fa[0], foeBest: Math.min(...fa), val0: out[0].value, valBest: out[out.length - 1].value });
    console.log(
      `  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)} ${String(hand).padStart(4)} ${String(foe).padStart(2)}  ` +
        idx.map((v) => String(v ?? 'null').padStart(14)).join('') +
        fa.map((v) => String(v).padStart(14)).join('') +
        `  ${same ? '' : '← 变'}`,
    );
  }
  const drop = improved.filter((x) => x.foeBest < x.foe0).length;
  console.log(`\n  首步发生变化：${changed}/${total}（${total ? Math.round((changed / total) * 100) : 0}%）`);
  console.log(`  残留场攻被压低：${drop}/${total}（${total ? Math.round((drop / total) * 100) : 0}%）`);
  // 叶值代价：tie-break 只应在**并列**时换手 ⇒ 叶值应基本不变。
  const valWorse = improved.filter((x) => x.valBest < x.val0 - 1e-6).length;
  console.log(`  叶值下降（不该发生，除非并列判定有误差）：${valWorse}/${total}`);
  process.exit(0);
}
for (const { r, pp } of items) {
  const st = r.state;
  const hand = (st?.me?.hand ?? []).length;
  const foe = (st?.opponent?.board ?? []).filter((u) => (u?.health ?? 0) > 0).length;
  const t0 = Date.now();
  let res = null;
  let err = '';
  try {
    res = enumerateTurnEnds(st, ruleset, {
      nodeCap: NODE_CAP,
      minStopDepth: MIN_STOP,
      tieBreak: TIE_BREAK,
      ...valueOpts,
      ...(MAX_MOVES ? { maxMoves: MAX_MOVES } : {}),
    });
  } catch (e) {
    err = String(e?.message ?? e);
  }
  const ms = Date.now() - t0;
  if (!res) {
    console.log(`${String(r.id).padEnd(22)} pp=${pp} ERROR ${err}`);
    continue;
  }
  rows.push({ pp, nodes: res.nodes, depth: res.depth, ends: res.ends, exact: res.exact, ms, hand, foe });
  console.log(
    `  ${String(r.id).padEnd(20)} ${String(pp).padStart(2)}  ${String(hand).padStart(3)}  ${String(foe).padStart(4)}  ` +
      `${String(res.nodes).padStart(6)} ${String(res.depth).padStart(5)} ${String(res.ends).padStart(6)} ` +
      `${String(res.stops ?? 0).padStart(6)}  ${res.exact ? 'exact ' : 'CAPPED'} ${String(ms).padStart(6)}ms  ` +
      `${String(res.index ?? 'null').padStart(5)} ${Number(res.value).toFixed(2)}`,
  );
}

if (!rows.length) process.exit(0);
const q = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
};
const pct = (a, b) => (b ? ((a / b) * 100).toFixed(0) : '—');

console.log('\n=== 按 PP 分桶 ===');
console.log('   PP  样本  CAPPED   depth(中位/最大)   nodes(中位)   ends(中位)   ms(中位/最大)');
for (const pp of [...new Set(rows.map((x) => x.pp))].sort((a, b) => b - a)) {
  const g = rows.filter((x) => x.pp === pp);
  const cap = g.filter((x) => !x.exact).length;
  console.log(
    `  ${String(pp).padStart(3)}  ${String(g.length).padStart(4)}  ${String(cap).padStart(6)}   ` +
      `${String(q(g.map((x) => x.depth), 0.5)).padStart(4)}/${String(Math.max(...g.map((x) => x.depth))).padEnd(4)}   ` +
      `${String(q(g.map((x) => x.nodes), 0.5)).padStart(9)}   ${String(q(g.map((x) => x.ends), 0.5)).padStart(9)}   ` +
      `${String(q(g.map((x) => x.ms), 0.5)).padStart(5)}/${String(Math.max(...g.map((x) => x.ms))).padEnd(6)}`,
  );
}

console.log('\n=== 谁是天花板 ===');
console.log(`  撞 nodeCap（exact=false）：${rows.filter((x) => !x.exact).length}/${rows.length}（${pct(rows.filter((x) => !x.exact).length, rows.length)}%）`);
const mm = MAX_MOVES ?? 20;
console.log(`  depth 触及 maxMoves(${mm})：${rows.filter((x) => x.depth >= mm).length}/${rows.length}`);
console.log(`  depth 全局：p50=${q(rows.map((x) => x.depth), 0.5)} p90=${q(rows.map((x) => x.depth), 0.9)} max=${Math.max(...rows.map((x) => x.depth))}`);
console.log(`  nodes 全局：p50=${q(rows.map((x) => x.nodes), 0.5)} p90=${q(rows.map((x) => x.nodes), 0.9)} max=${Math.max(...rows.map((x) => x.nodes))}`);
console.log('\n=== 8 PP 的理论动作数（与搜索无关）===');
console.log('  1 费突进随从：出牌 1 步 + 攻击 1 步 = 2 步/张');
console.log('  8 PP 全打 1 费 ⇒ 8 出 + 8 攻 = 16 步；+1 进化 = 17；+1 超进化 = 18');
console.log('  混 2 费（2 费随从只能 出+攻 2 步）⇒ 4 张 = 8 步；实测量级见上表 depth 列');
