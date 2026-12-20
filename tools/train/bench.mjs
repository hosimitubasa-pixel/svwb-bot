// R0：固定尺子 —— 4 seed 配对胜率 + 配对 SE。
//
// 为什么必须先有这个：现有胜率几乎都是「单 seed 单次」，同一配置换 seed 能差 3pp，
// 而目标改动（Φ 加项、V 换叶值）的预期增益恰好在 2-8pp 量级。没有配对 SE，
// 每一次「涨了」都可能是抽签。所以这个脚本不是分析工具，是**尺子**：
// 后面每一步的准入判断都读它，读错了整条路线都白跑。
//
// == 配对设计 ==
// `VectorEnv` 每局的种子只由 (seed, 局号, 座位) 决定，所以**同一 seed 下所有臂面对
// 同一组开局**。于是：
//   · 每 seed 的胜率差 d_s = p_arm(s) − p_base(s) 是配对的；
//   · 差值 SE = sd(d_s)/√S，比独立 SE 小得多；
//   · 均值胜率的 SE 仍按 seed 间方差算（那才是「换 seed 有多飘」）。
// 两个都报，因为它们是不同的问题：前者判「改动是否有效」，后者判「这个结论能推多广」。
//
// == 三档权重（复现已有数字）==
//   base  = VALUE        目标 57.98%
//   tuned = TUNED_VALUE  目标 61.27%
//   phi   = resolvePhi(deck) = TUNED + 卡组覆盖（土法 sigilWeight=1.5）  目标 69.45%
// 这三档与 Φ 的 AUC 三档（0.6430/0.6530/0.6694）是同一组对照，别只报最高的那个。
//
// 用法：
//   node tools/train/bench.mjs --deck-index 63 --arms r12base,r12tuned,r12phi
//   node tools/train/bench.mjs --deck-index 63 --arms heur --opp heur   # 自检应 48~50%
//
// 输出末行固定为 `BENCH<TAB>...`，方便直接喂给后续脚本 / 两次运行 diff。

import { performance } from 'node:perf_hooks';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, scoreCandidatesBeam, rolloutTo, WASTE_STATS, TWO_PLY_STATS, BEAM_STATS, MIX_GATE_STATS } from '../../src/decide/rollout.js';
import { solveTurn } from '../../src/decide/deepsearch.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { assessThreat } from '../../src/decide/turn-ends.js';
import { buildTeLeaf, boardThreat } from '../../src/decide/te-leaf.js';
import { teProfileForDeck } from './te-defaults.mjs';
import { makeComboNeedOf, makeComboBonusOf } from '../../src/decide/combo-gate.js';
import { makeMulligan } from '../../src/decide/mulligan.js';
import { makeLeaderHealNames } from '../../src/decide/evolve-target.js';
import { inLethalRange } from '../../src/decide/lethal.js';
import { enumerateActions, applyActionLocally, canHitLeader } from '../../src/core/legality.js';
import { planClear } from '../../src/decide/clear-plan.js';
import { VALUE, TUNED_VALUE, KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, hasDeckPhi, describeDeckPhi, resolvePhiKeyCards, deckEndTurnNoApply, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { PHI_VECTOR_NAMES } from '../../src/decide/phi-vector.js';
import { actionKey } from '../../src/core/types.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

// ---- 臂表。`table` 决定 Φ 表；`steps` 只对 rollout 有效。 ----
const ARMS = {
  heur: { kind: 'heur', label: 'A0 单步 heuristic' },
  // 【PLAN 臂】整回合「解场 + 连击」规划器（src/decide/clear-plan.js 的 planClear）。
  // 与 A7/ends 的差别：叶值换成 clear-plan 的复合打分（连击门槛达成 fired、清场、不多交
  // kitWaste、解一半罚分、留 1 攻杂鱼），并在 perFirst 结果上再做一次「出牌顺序校验」
  // 二次排序，最后仍只回 `enumerateActions` 的同一个 index —— 与 A7 的纪律一致。
  // 每一步动作都**重新规划**（不跨步缓存队列）∶手牌/场面每步都在变，缓存 moves 里的
  // handIndex 会失效，重规划的代价换来的是「计划永远基于当前真实局面」。
  // `nodeCap` 决定速度：12k 与 tmp_clearplan.mjs 的全精度口径一致，3k 用于速度冒烟。
  pc: { kind: 'plan', plan: { nodeCap: 12000 }, label: 'PLAN 解场+连击（12k，每步重规划）' },
  pcf: { kind: 'plan', plan: { nodeCap: 3000 }, label: 'PLAN 快速版（3k）' },
  // 【斩杀窗口 A/B】同 PLAN，只是把叶值的斩杀项打开：回合起点 `inLethalRange` 判定
  // 「这回合有可能打死」，进窗口后 `opponent.health <= 0` 由 +5000 压过 clearBonus(500)。
  // 窗口外 `ctx.lethalWindow` 恒 false ⇒ 那两项分支都不进 ⇒ 与 `pc`/`pcf` **逐位相同**，
  // 所以这两个臂的差值只来自窗口内的局面（实测 286 局面里 29 个，10.1%）。
  pcl: {
    kind: 'plan',
    plan: { nodeCap: 12000, lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 0 },
    label: 'PLAN + 斩杀窗口（12k）',
  },
  pcfl: {
    kind: 'plan',
    plan: { nodeCap: 3000, lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 0 },
    label: 'PLAN 快速版 + 斩杀窗口（3k）',
  },
  // 【Request-B】更硬的对手 yardstick：同一套 A0 单步决策，只把权重表换成
  // TUNED_VALUE（hpWeight 0.5→0.7、faceDamage 0.8→1.35）。动机：`--opp heur` 用的是
  // 默认 VALUE，对这套牌打出来的上限偏高（我方 84%），1~2pp 的改动全被 seed 噪声埋掉。
  // heuristic.js 的注释记录过「两套 A0 配 tuned 表能到 69.6% / 64.5%」（默认表约 51~53%）
  // ⇒ A0 形态下 tuned 表确实更凶（更爱推进斩杀），预期会把 floor 压下来、把分辨率拉开。
  // 注意：这不是「更强的搜索」，只是同一搜索换一张价值取向 ⇒ 用作 yardstick 才可比。
  heurTuned: { kind: 'heur', table: 'tuned', label: 'A0 单步 heuristic（TUNED 表）' },
  search: { kind: 'search', label: 'A3 search(1-ply)' },
  deep: { kind: 'deep', label: 'A6 solveTurn' },
  r4: { kind: 'rollout', steps: 4, label: 'A4 rollout 4 步' },
  r8: { kind: 'rollout', steps: 8, label: 'A4 rollout 8 步' },
  r12: { kind: 'rollout', steps: 12, label: 'A4 rollout 12 步（VALUE）' },
  r12base: { kind: 'rollout', steps: 12, table: 'base', label: 'A4 12 步 + VALUE' },
  r12tuned: { kind: 'rollout', steps: 12, table: 'tuned', label: 'A4 12 步 + TUNED' },
  r12phi: { kind: 'rollout', steps: 12, table: 'phi', label: 'A4 12 步 + 卡组 Φ' },
  // R3：终局估值换成学到的 V(PhiVec)。rollout 内部策略仍是 heuristic，只有
  // 叶子打了分——这样与 r12phi 的差异只来自估值函数，单变量可比。
  r12learned: { kind: 'rollout', steps: 12, table: 'phi', learned: true,
    label: 'A4 12 步 + V(PhiVec) 线性' },
  // R3 诊断臂：Φ + λ·V。若 λ>0 能超过 r12phi，说明 V 携带了 Φ 没有的增量信息
  // （只是单独用不够）；若最优 λ≈0，则 V 在候选排序上没有增量，R3b 必须换目标函数。
  r12mix: { kind: 'rollout', steps: 12, table: 'phi', mix: true,
    label: 'A4 12 步 + Φ + λ·V(PhiVec)' },
  // λ 扫描臂：V 已被缩放到与 Φ 同尺度（pairwise 训练导出时做的），所以默认
  // 100 的 λ 会把 V 放大到压死 positionValue。这三个臂用来重新标定。
  r12mix01: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 0.1,
    label: 'A4 12 步 + Φ + 0.1·V' },
  r12mix03: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 0.3,
    label: 'A4 12 步 + Φ + 0.3·V' },
  r12mix1: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    label: 'A4 12 步 + Φ + 1·V' },
  // λ 峰位细化（deck 142，64 seeds，vs heur，同 run 配对）：
  //   0.1 → 86.00   0.3 → 86.99   1 → **89.71**   3 → 87.89（Δ −1.82±0.44）
  // 0.3→1 之间陡升，所以补 0.6/0.8 与 1.5/2 两侧，确认峰是否正好在 1。
  r12mix06: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 0.6,
    label: 'A4 12 步 + Φ + 0.6·V' },
  r12mix08: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 0.8,
    label: 'A4 12 步 + Φ + 0.8·V' },
  r12mix15: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1.5,
    label: 'A4 12 步 + Φ + 1.5·V' },
  r12mix2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 2,
    label: 'A4 12 步 + Φ + 2·V' },
  // 纹章连击达标臂（`emblemComboBias`）：叶面补「回合末 combo>=3 且我方有安娜/鹿王纹章」。
  // 缺口来自用户点出的 T7 打法错误：6 费单张鹿王只贡献 **1** 点连击，凑不到 3 ⇒ 纹章整回合白丢，
  // 而叶面上它的场攻远高于「大游戏世界(1) → 天使(2) → 虫风花(3)」这条 3 张牌 = 3 连击的线。
  // `comboFiredBias` 覆盖不到，因为它要求场上有 COMBO_GATE_CARDS 的兑现随从，纹章触发不需要。
  r12mix1ec20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1, emblemComboBias: 20,
    label: 'A4 + Φ + 1·V + 纹章连击 20' },
  // 对照组：卡组 JSON 已带 dose 50，A/B 时必须能从臂上把它压回 0。
  r12mix1ec0: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1, emblemComboBias: 0,
    label: 'A4 + Φ + 1·V + 纹章连击 0（对照）' },
  r12mix1ec50: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1, emblemComboBias: 50,
    label: 'A4 + Φ + 1·V + 纹章连击 50' },
  r12mix1ec120: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1, emblemComboBias: 120,
    label: 'A4 + Φ + 1·V + 纹章连击 120' },
  r12mix3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    label: 'A4 12 步 + Φ + 3·V' },
  // 致死地平线臂：`opponentSwing` 只看一回合，快攻「两回合后打死我」它看不见。
  // 只在 `myHp <= 对手场攻 × N` 时把 threatWeight 乘 `boost`，半径外与原基线逐位相同。
  r12mix1dh2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    deathHorizon: 2, label: 'A4 + Φ + 1·V + 致死地平线 N=2 ×2' },
  r12mix1dh2b3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    deathHorizon: 2, deathHorizonBoost: 3, label: 'A4 + Φ + 1·V + 致死地平线 N=2 ×3' },
  r12mix1dh3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    deathHorizon: 3, label: 'A4 + Φ + 1·V + 致死地平线 N=3 ×2' },
  // 目标选择 / 白送 / 濒死解场（三个新动作层旋钮，见 rollout.js 的 `threatOfFoe` 注释）。
  //
  // 全部源于用户 20260101 vs39 复盘的三条口径，探针 tools/train/tmp_probe_turn.mjs 已逐点确认能翻转：
  //   · T3 「解不掉就不要出妖精…或者出随从不送」—— 妖精撞带【屏障】的露莉亚（屏障完全抵消一次伤害），
  //     旧打分 sc −41.97 > 结束回合 −49.60，即引擎认为**白送反而赚 8 分**；`futileBarrierPenalty` 修它。
  //   · T5 安娜入场曲该打米乌 5/7 却打了古老的创造物 3/1（差 3.5 分）；
  //     T7 赛德斯入场曲该破坏米莉亚姆 5/5 却破坏 4/2（**只差 0.39 分**）⇒ `threatTargetBias` 修它。
  //   · T7 「有鹿王，需要解场，不要超进化塞德斯」—— 我方 7 血、敌方场攻 11，仍抢脸被反杀
  //     （超进化后打脸 −97.35 完胜打米莉亚姆 −124.95）⇒ `mustClearBias` 修它。
  r12mix1tt2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    threatTargetBias: 2, label: 'A4 + Φ + 1·V + 目标威胁度 2' },
  r12mix1tt3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    threatTargetBias: 3, label: 'A4 + Φ + 1·V + 目标威胁度 3' },
  r12mix1tt5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    threatTargetBias: 5, label: 'A4 + Φ + 1·V + 目标威胁度 5' },
  r12mix1fb8: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    futileBarrierPenalty: 8, label: 'A4 + Φ + 1·V + 屏障白送罚 8' },
  r12mix1fb15: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    futileBarrierPenalty: 15, label: 'A4 + Φ + 1·V + 屏障白送罚 15' },
  r12mix1mc25: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    mustClearBias: 25, label: 'A4 + Φ + 1·V + 濒死必须解场 25' },
  r12mix1mc50: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    mustClearBias: 50, label: 'A4 + Φ + 1·V + 濒死必须解场 50' },
  // 三者合体（各自取探针已验证的最小有效剂量）。
  r12mix1cmp: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    threatTargetBias: 3, futileBarrierPenalty: 8, mustClearBias: 25,
    label: 'A4 + Φ + 1·V + 威胁度3 + 屏障罚8 + 解场25' },
  // 可解性门控（`reachDamageUpperBound`）：替代已被否决的 `threatTargetBias` /
  // `mustClearBias` —— 那两把刀是「无差别给大怪加权」，方向错在**动作层**；
  // 这一把是「先判本回合抢不抢得掉，再决定要不要强制动手」，判据在决策点。
  // 探针 seed 20260101 T5：打米乌 −41.23 反超打 3/1 −133.72（原 −137.23 vs −37.72）。
  r12mix1rv3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 8, unresolvedThreatPenalty: 3, halfResolvedThreatPenalty: 3,
    label: 'A4 + Φ + 1·V + 可解性门控 3' },
  r12mix1rv6: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 8, unresolvedThreatPenalty: 6, halfResolvedThreatPenalty: 6,
    label: 'A4 + Φ + 1·V + 可解性门控 6' },
  r12mix1rv12: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 8, unresolvedThreatPenalty: 12, halfResolvedThreatPenalty: 12,
    label: 'A4 + Φ + 1·V + 可解性门控 12' },
  // 剂量扫描结论（vs39，32 seeds×120）：w3 −1.98±0.49 / w6 −2.31 / w12 −2.52 ——
  // 越小越好，单调指向 0，说明**覆盖面太宽**：`resolveThreatMin: 8` 把 threat=8~12 的
  // 中型随从也纳入了强制解场，而 vs39 是疾走 AF，掉节奏就等于掉血线。收窄到只覆盖
  // 真正压死人的巨怪（米乌 evolved threat=16、米莉亚姆 8/6 threat≈17）。
  r12mix1r14a3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 14, unresolvedThreatPenalty: 3,
    label: 'A4 + Φ + 1·V + 解场罚 3（仅 threat≥14）' },
  r12mix1r14a6: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 14, unresolvedThreatPenalty: 6,
    label: 'A4 + Φ + 1·V + 解场罚 6（仅 threat≥14）' },
  r12mix1r16a3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    resolveThreatMin: 16, unresolvedThreatPenalty: 3,
    label: 'A4 + Φ + 1·V + 解场罚 3（仅 threat≥16）' },
  // 回合末投影臂：与 r12mix1 只差 `turnEndSwing`。让叶面先补上回合末结算再判威胁，
  // 修的是「靠回合末 AOE 解场的候选被判成必死吃 −1000」这条结构性错误。
  r12mix1te1: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    turnEndSwing: 1,
    label: 'A4 + Φ + 1·V + 回合末投影（叶面判威胁前补结算）' },
  // 【A7 复活组】依据 40 个实测漏解场景的叶值定标（tools/train/tmp_leafrank.mjs）：
  //   仅 Φ 叶面：清场局面不是最优的占 72.5%，正 gap 平均 3.42；
  //   Φ + 1·V：占 67.5%，正 gap 平均 9.98（λV 把定价误差放大近 3 倍）；
  //   Φ + 1·V + 残留场攻罚 10/点：只剩 2.5%，最大 gap 0.8。
  // ⇒ A7 此前崩掉真因是「真终局面上没给敌方残留场攻定价」，不是搜索形状。
  // 三臂拆开两个变量：罚项（10 / 6）与 λV（1 / 0）。
  // `threatWeight: 0` 是必须的：默认 1.0 的 `opponentSwing.gain` 已经按场攻×1.1 罚过一遍，
  // 再叠 `oppBoardAtkPenalty` 就是重复计费。定标实验（tmp_leafrank）用的正是 threatWeight=0。
  te1a10: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1, oppBoardAtkPenalty: 10, threatWeight: 0,
    label: 'A7 回合末枚举 + Φ + 1·V + 残留场攻罚 10' },
  te0a10: { kind: 'ends', table: 'phi', mix: true, mixLambda: 0, oppBoardAtkPenalty: 10, threatWeight: 0,
    label: 'A7 回合末枚举 + 仅 Φ + 残留场攻罚 10（无 λV）' },
  te0a6: { kind: 'ends', table: 'phi', mix: true, mixLambda: 0, oppBoardAtkPenalty: 6, threatWeight: 0,
    label: 'A7 回合末枚举 + 仅 Φ + 残留场攻罚 6（无 λV，弱罚）' },
  // 场攻差门控臂：不满足「敌方场攻 − 我方场攻 ≥ gateGapMin」就直接走 A4（不跑 DFS）。
  // 这是「直接算场攻、差得太多才判需要解场，用 A4 等算法加速」的落地口径。
  // 定标（tmp_leafrank，40 个漏解场景）：
  //   无条件罚10 → 漏解 2.5%（但 bench 胜率 −13.6pp）
  //   gapmin=1  → 漏解 12.5%，门控开 82.5%
  //   gapmin=3  → 漏解 35.0%，门控开 47.5%
  //   gapmin=5  → 漏解 47.5%，门控开 27.5%
  // 所以先测 1 与 3 两档：1 是「战术尽量不退」，3 是「省一半 DFS」。
  te1g1: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1, oppBoardAtkPenalty: 10, threatWeight: 0,
    penaltyGapMin: 1, gateGapMin: 1,
    label: 'A7+Φ+1·V+罚10｜场攻差≥1 才跑枚举，否则 A4' },
  te1g3: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1, oppBoardAtkPenalty: 10, threatWeight: 0,
    penaltyGapMin: 3, gateGapMin: 3,
    label: 'A7+Φ+1·V+罚10｜场攻差≥3 才跑枚举，否则 A4' },
  // 【perfirst】A4 候选集 + 全枚举续演。唯一「候选集严格包含 A4」的 A7 家族形态。
  // 战术定标见 `kind === 'perfirst'` 分支顶部的注释（48 漏解局面：敌场攻 2.42 vs 4.63，31:1）。
  // 生产默认旋钮与 `te` 完全一致（同一 teOpts 口径），差别只在候选粒度与叶值来源。
  pfmix1: { kind: 'perfirst', table: 'phi', mix: true, mixLambda: 1,
    label: 'perfirst：A4 全部首步 + 全枚举最优叶端 + 12 步 rollout 精排' },
  // 省成本版：nodeCap 压到 3000（生产 48 局面里 96% 的树 ≤ 8000 节点）。
  pfmix1c: { kind: 'perfirst', table: 'phi', mix: true, mixLambda: 1, nodeCap: 3000,
    label: 'perfirst（nodeCap 3000）：同 pfmix1，截断就回落 A4' },
  // P0 验证臂：**不用**本文件那套 opts 组装，改用 src/decide/deploy.js 的
  // buildDeployOpts（生产路径唯一口径）。目的只有一个：确认 deploy 复刻出来的 opts
  // 能逐位复现 r12mix 的胜率。若这一臂 ≈ r12mix，说明生产接线用的是同一套口径；
  // 若不等，说明 deploy.js 有漂移，必须回去对齐 bench 的 L800-1020 再谈收尾。
  deploy: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    label: 'P0 deploy（生产 opts 口径）' },
  // P3 差距门控：只在 top1−top2 的**纯 Φ** 分差 < mixGate 时才咨询 λ·V。
  // 依据是 λ 的作用单峰（λ3 最优、λ30 掉回）⇒ V 有时帮忙有时添乱；
  // 而「Φ 自己已经分得很开」的决策点最可能是 V 噪声打翻正确选择的地方。
  // 三档梯度按**实测**分差分布定（deck130 vs 11：p25=0.0 p50=0.0 p75=0.2 p90=2.2）——
  // 纯 Φ 下大量候选并列，所以门限不在 3~20 这个量级，得往 0.001~3 压。
  r12mix3g001: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, mixGate: 0.001,
    label: 'A4 12 步 + Φ + 3·V（门控 τ=0.001，仅在完全并列时咨询 V）' },
  r12mix3g05: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, mixGate: 0.5,
    label: 'A4 12 步 + Φ + 3·V（门控 τ=0.5）' },
  r12mix3g3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, mixGate: 3,
    label: 'A4 12 步 + Φ + 3·V（门控 τ=3）' },
  r12mix3g20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, mixGate: 20,
    label: 'A4 12 步 + Φ + 3·V（门控 τ=20，几乎全触发）' },
  // 敌方小随从容忍（heuristic.js 的 VALUE.oppTolerate*，默认 0 ⇒ 既有基线逐位不变）。
  // 用户口径：「进化回合前，如果不好解，可以留场面 2 攻以下；进化回合后可以留 1 攻或 1 只怪。」
  // 进化回合读 state.mySeat ⇒ 先手 5 / 后手 4，与 data/rulesets/svwb.json 一致。
  r12mixT211: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    oppTol: { atk: 2, atkAfter: 1, countAfter: 1 },
    label: '小随从容忍：进pre≤2 / 进后≤1 / 进后≤1只全免' },
  r12mixT22: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    oppTol: { atk: 2, atkAfter: 2, countAfter: 0 },
    label: '小随从容忍：全程≤2 攻免（不区分进化回合）' },
  r12mixT0c: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    oppTol: { atk: 0, atkAfter: 0, countAfter: 1 },
    label: '小随从容忍：仅「进后只留 1 只免」' },
  // 连击兑现（combo >= 3 的门槛收益）：两层偏置同开，见 rollout.js 的
  // `comboCrossBias` / `comboFiredBias` 注释与本文件 L935 的说明。
  // 触发场景：seed 20307615 的 t5，手牌 6 张含安娜(4費) + 发芽(1費) + 魅禄(3費 模式2 回2費)，
  // 起点 combo 0。基线打分 魅禄模式2 −25.8 > 发芽 −29.8 ⇒ 打魅禄；用户要求的是
  // 「安娜 → 发芽」（安娜自带连击 +1 ⇒ 打安娜后 combo 2，再打发芽自身 +1 ⇒ combo 3，
  // 发芽的 onPlay.draw 门槛刚好触发）。内层 60 + 叶面 5 时该点改成选中安娜(手0)，
  // 而它的 12 步前瞻叶面正是 [安娜(5/2) 发芽(1/1)]。
  r12mixC5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 60, comboFiredBias: 5,
    label: '连击兑现 内60+叶5' },
  r12mixC8: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 60, comboFiredBias: 8,
    label: '连击兑现 内60+叶8' },
  r12mixC12: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 60, comboFiredBias: 12,
    label: '连击兑现 内60+叶12' },
  r12mixC18: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 60, comboFiredBias: 18,
    label: '连击兑现 内60+叶18' },
  r12mixCf5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    comboFiredBias: 5,
    label: '连击兑现 只开叶5（对照：顺序会反）' },
  r12mixCi60: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 60,
    label: '连击兑现 只开内60（对照：路线对但没选中）' },
  // 落地后的「关掉卡组默认值」对照臂：deck 130 的 `actionTuning` 现在自带
  // innerComboBias=60 / comboFiredBias=12，于是 `r12mix` 默认就是「开」的状态。
  // 要复现落地前的行为必须显式写 0 —— arm 值优先于卡组默认值（见 tune 阶段注释）。
  // 期望：`r12mix` 与 `r12mixC12` 逐位相同（都读到卡组默认值），本臂比它们低约 1.2pp。
  r12mixC0: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3,
    innerComboBias: 0, comboPayoffBias: 0, comboFiredBias: 0,
    label: '连击兑现 全关（落地前基线）' },
  // 【进化回合前的攻击力交换净值】剂量扫。
  //
  // 用户口径：「特指进化回合前，2攻能打脸 +2分，如果换敌方2攻怪，平，换1攻怪，-1，
  // 如果换不掉自杀，-2。同理31换11也是-2。」
  // 这五条是同一个公式：`敌方损失攻击力 − 我方损失攻击力`（打脸时敌方损失按攻击力计），
  // 见 src/decide/heuristic.js 的 `earlyAtkTradeWeight` 分支（只在 turn < 进化回合时生效）。
  //
  // w=1 就是用户字面口径（1 点攻击力 = 1 分）。但单步评分整体尺度是几十量级
  // （实测候选分差 -20 ~ -30），1 分会被淹没，故同一起跑线上扫 1/3/8/20 四级，
  // 找「够大到能改变选择、又没大到压死 Φ+λV」的位置。
  // 与 `r12mix` 除这一个旋钮外逐位相同 ⇒ 同 run 配对可比。
  r12mixAT1: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 1,
    label: '攻击交换净值 w1（用户字面口径）' },
  r12mixAT3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 3,
    label: '攻击交换净值 w3' },
  r12mixAT8: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 8,
    label: '攻击交换净值 w8' },
  r12mixAT20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 20,
    label: '攻击交换净值 w20' },
  // 落地后的「关掉卡组默认值」对照臂：deck 130 的 `actionTuning` 现在自带
  // `earlyAtkTradeWeight: 8`，于是 `r12mix` 默认就是「开」的状态。
  // 臂里的 0 是有限数 ⇒ `Number.isFinite(0)` 为真 ⇒ 会盖掉卡组默认值，
  // 且 heuristic 侧 `W.x` 拿到的是 0（不是 nullish，不会回落到 opts 顶层）。
  // 期望：`r12mix` ≈ `r12mixAT8`，且本臂比它们低约 1.2pp。
  r12mixAT0: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    label: '攻击交换净值 全关（落地前基线）' },
  // 「莫埃尔负保护名单」：冰界鹿王 `10714120` 永不塞回牌库。
  // 动机：鹿王既非疾驰也非虹吸 ⇒ 旧三层机制里恒 tier 0 ⇒ 与其它 tier 0 的牌同分，
  // argmax「取最低下标」时会被随机选中；48 seed 实测 T7–T11 误塞 4~5 局。
  r12mixAT0nv: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    moelReturnNeverCards: ['10714120'], label: 'AT0 + 鹿王永不被塞回（负保护）' },
  // 「rollout 深度」：此前**所有 rollout 臂都是 steps:12**，更深的一档从未被测过。
  // 12 步在 turn-crossing 模型下大约只覆盖 1~2 个回合，叶子值仍偏短视；加深能让叶值
  // 更接近「这局打下去会怎样」。代价是时间线性上涨（steps 越界由 rollout 自己兜住）。
  r12mixAT0s20: { kind: 'rollout', steps: 20, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    label: 'AT0 + rollout 20 步' },
  r12mixAT0s30: { kind: 'rollout', steps: 30, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    label: 'AT0 + rollout 30 步' },
  // 「V 表可信度」剂量：λ 是叶子值里 Φ 的放大倍数（leaf = positionValue + λ·V）。
  // §10 把 `x.myHp` 从 −0.137 修到 +2.5 之后，V 的**绝对尺度**变大（myHp 这一项的贡献
  // 从 ≈0 变成 3×2.5 = 7.5 点/HP），同等 λ 下 V 相对 positionValue 的发言权比修复前更强。
  // 所以 λ=3 这个在旧表上扫出来的平台值必须在新表上重扫：若 V 真变准了，最优 λ 应当上移。
  // 注意臂内的 mixLambda 优先级高于全局 `--mix-lambda`（L1139/L1439 是 `??`），
  // 所以改 λ 只能靠新臂，不能靠命令行参数。
  r12mixAT0L05: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 0.5,
    earlyAtkTradeWeight: 0, label: 'AT0 + λ=0.5' },
  r12mixAT0L1: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyAtkTradeWeight: 0, label: 'AT0 + λ=1' },
  r12mixAT0L6: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 6,
    earlyAtkTradeWeight: 0, label: 'AT0 + λ=6' },
  r12mixAT0L10: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 10,
    earlyAtkTradeWeight: 0, label: 'AT0 + λ=10' },
  r12mixAT0L20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 20,
    earlyAtkTradeWeight: 0, label: 'AT0 + λ=20' },
  // 「留场面折价」在 AT0 基线形态上的三个剂量（与 r12mixAT0 只差 endTurnBiasPerAtk）。
  //
  // 动机（tools/train/tmp_trade_probe.mjs 离线复现）：deck130 的 A–G 七个换场场景全部
  // argmax 到 END_TURN，即「妖精从不参与交换」。逐层排查后确认病灶**不在 V**：
  //   · 缩放 x.oppBoardAtk（α=1→0.45）：决策恒定，分数平滑下移 ⇒ 单系数无效；
  //   · 翻转 x.oppBoardHp / x.oppBoardAtk 符号：只有「全空过/全攻击」两态，没有中间档
  //     ——因为 A(2妖杀不死3/3) 与 E(3妖能杀3/3) 的**单步**收益完全相同，差别只在
  //     第三步能否击杀，而单步线性 Φ 在结构上表达不了这件事；
  //   · oppBoardAtkPenalty（叶面残留敌场攻罚项）：同样只平移，因为 12 步贪心走不到击杀，
  //     叶面敌场攻根本没变 ⇒ 罚项对候选恒等。
  // 真正的病灶是 rollout 的**回合跨越模型**（见 rollout.js L405-415）：12 步续线跨进
  // 「对手回合」时浅模拟恒作用在我方，于是对手的反击在模拟里不存在，END_TURN 系统性
  // 白拿一个回合 ⇒「留场面」是免费的。endTurnBiasPerAtk 正是按敌方场面攻击力给收手
  // 定价的那一项。离线实测：−8 起 A/C/E/F/G 全部转为 ATTACK，且 F（3妖 vs 2/2+3/3）
  // 正确选中 3/3 —— 与「3 妖精应该换 33」的人工判断一致。
  r12mixAT0e5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    endTurnBiasPerAtk: -5, label: 'AT0 + 留场面折价 5×敌场攻' },
  r12mixAT0e8: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    endTurnBiasPerAtk: -8, label: 'AT0 + 留场面折价 8×敌场攻' },
  r12mixAT0e12: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    endTurnBiasPerAtk: -12, label: 'AT0 + 留场面折价 12×敌场攻' },
  // ============================================================
  // 【已否决旋钮总表】deck 142 / 32 seeds × 120 局 / k=36 / 对手 heur 的近邻基线
  // = r12mix1 = **88.98**。下表全部已实测，**别再重跑**（每条都给出实测值或论文级理由）：
  //
  //  旋钮                                  结论
  //  ------------------------------------  ------------------------------------------------
  //  killBonus 2/5/10                     87.21 / 87.29 / 86.70  ⇒ 全负，二值效应撬不动
  //  rushIdlePenalty 20/200/600/2000      600 饱和，Δ −0.33±0.44；**卡牌门控版 Δ −0.00±0.04**
  //                                       （只罚发芽组员时惩罚一次都没触发：它要么已攻击，
  //                                        要么 `keywords` 里根本没有「突进」，见下注）
  //  earlyAtkTradeWeight 1/3/8/20 (+0.3/0.6/1.0)  48-seed 四档全负；子 1 档同样无意义
  //  anathemaEvoComboGate                 与基线**逐位相同** ⇒ 进化时点连击从不等于 2
  //  idleAttackPenalty                    32-seed Δ +0.14±0.08（CI 跨 0），VS-19 +0.17±0.19 ⇒ 空
  //  anathemaPlayAnaMinTurn 4             逐位相同（安娜 4 费，T1–T3 根本打不出）
  //  anathemaPlayAnaMinTurn **5**         **已采纳**：Δ +0.71±0.29（t≈2.45）⇒ 现基线 88.98
  //  bulletNoAnaEmbPenalty 60/150/400     **判据写反的第一版**（罚「凑不到 3 还在垫」）
  //                                       vs19 三档全负且 CI 不含 0（−0.41±0.26 / −0.38±0.25）
  //                                       —— 那时森林的奥秘恰恰是全套牌最便宜的垫子
  //  bulletNoAnaEmbPenalty 60/150/400     **改正后的判据**（罚「连击已溢出 3 还在烧」）
  //                                       vs19 −0.21/−0.08/−0.08（跨 0 或近 0），
  //                                       32-seed 全局 −0.27±0.11 / −0.30±0.11 / −0.30±0.11
  //                                       ⇒ 机制确实命中（20260101 T9 帧 comboPre=6、纹章仅
  //                                       [冰界鹿王]，两个条件都满足），但**胜率反而是负的**。
  //                                       原因：森林的奥秘是 0 费，罚它等于放弃一次免费手牌利用，
  //                                       节奏代价大于「净零资源」那点收益。
  //  killBonus / rushIdlePenalty / rushIdlePenaltyCards / earlyAtkTradeWeight /
  //  anathemaEvoComboGate / idleAttackPenalty / bulletNoAnaEmbPenalty
  //                                        ⇒ 全部保持默认 0，不得改。
  //
  //  earlyFaceUntil/Scale 3×2 / 4×0.5        全局 **88.56 / 88.38**（Δ −0.42±0.26 / −0.60±0.30）
  //  faceFloorAt/Scale 8×0.3                 全局 **88.69**（Δ −0.30±0.22）
  //                                        ⇒ 三档全负、CI 均不含 0。但**对打脸龙局部是正的**：
  //                                        80.79 → 81.19(ef4s05) / 80.99(ff8s03)，只是 CI 跨 0
  //                                        ⇒ 定向收益确实存在，但被其它 144 个对位的代价吃掉。
  //                                        这也是「按对手类型切节奏」这条路唯一的正面证据；
  //                                        若将来要做对手分类门控，从这里出发，别再从零扫。
  //
  //  开局换牌（--mulligan-*）               见文件头 L884 之后的长注释：用户口径三档
  //                                        82.18 / 78.45 / 83.93 vs 不换牌 88.98 ⇒ 全负。
  //
  //  ===== 训练路线（V 表本身）=====
  //  这一条最容易反复重来，必须写清：deck 142 一直没有专属 V 表，走的是 L554 的默认
  //  data/phi-learned-d11-blend-pw.json（deck 11 的表）。看起来「换个专属表」该有增益，
  //  实测没有：
  //    d142 专属表（tmp_d142_pool.ps1：8 分片 × 150 局，对手池 = 142 的 12 个真实短板
  //      2/86/125/87/81/11/80/129/19/63/10/93，17623 样本 / 1200 局）
  //      离线 holdout pair-acc **0.5485 vs 纯 Φ 0.5233（+2.5pp，离线确实学到了东西）**，
  //      但在线 32-seed 胜率 **87.77 vs 88.98（−1.21）** ⇒ 典型 offline/online gap。
  //    与 d11 表按权重插值（tmp_blend.mjs，并按 anchor 标定 v 的均值/标准差）：
  //      t=0.2 → 32seeds 89.51 / **64seeds 89.98**（基线 64seeds 89.71 ⇒ +0.27，
  //              SE≈0.34 ⇒ **不显著**；32seeds 那个 +0.53 是噪声）
  //      t=0.28 → 64seeds 89.68（−0.03）   t=0.4 → 88.73   t=0.6 → 88.89   t=1.0 → 87.77
  //  ⇒ 结论：**d11 表是通用甜点，专属表/融合表都不显著更好，不采纳**。
  //  要再试必须先用 64 seeds 以上（32 seeds 的 SE 0.48 会把 ±0.5 全淹没），
  //  且离线 pair-acc 提升**不足以**当采纳依据——上面就是反例。
  //  注：data/phi-learned-d142-pw.json 保留作训练留档，但 **不要** 用 --phi-model auto
  //  让它被自动挑中（PHI_AUTO_CANDIDATES 第 1 候选就是它，而它实测更差）。
  //
  // ⚠ 注：`keywords` 里没有「突进」是常态 —— 突进是**本回合限时**授予，走
  // `core/legality.js` L1505/L1513 与 `core/dynamic.js` L1153 的 `tempGrants`，
  // 回合末被 `revertTempBuffs` 收回，所以超进化/进化给的突进永远不会出现在快照
  // `keywords` 里。凡是想「按突进筛单位」的旋钮，在一半以上的帧上会筛到空集。
  // ============================================================
  // 击杀奖励（非线性指示项），第三个形状。
  //
  // 前两个形状的结论（都记在这里，别再重试）：
  //   · `AT0e5/e8/e12`（按敌场攻给「收手」折价）：离线 A–G 全部转成 ATTACK、F 正确选中
  //     3/3 —— 行为修好了，但 48-seed 配对只有 +0.68±0.50 / +0.54±0.56 / +0.59±0.57，
  //     CI 全跨 0 且三个剂量数值重合 ⇒ 二值效应，撬不动胜率；
  //   · `attackPlanBias`（把 `allocator.js` 的一步最优分配叠到候选上）：6 seed×30 局实测，
  //     无限制双向加罚 bias=60 是 −20.65±4.29(t−4.82)；收窄成「纯攻击回合才生效」后与
  //     基线逐位相同（真实对局几乎总有牌可出）；再收窄成「只对齐打随从的目标」仍是
  //     bias=60 → −12.30±4.64(t−2.65)。结论：一步战术解覆盖不了 rollout 的十二步选择。
  // 本项只取 `allocator.js` 论证出来的那一点——`killGain` 的非线性——做成纯加分项：
  // `killBonus × 敌攻 × [本步打死]`，不扣分、不改变任何候选的可达性、不覆盖 rollout。
  r12mixAT0k2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    killBonus: 2, label: 'AT0 + 击杀奖励 2×敌攻' },
  r12mixAT0k5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    killBonus: 5, label: 'AT0 + 击杀奖励 5×敌攻' },
  r12mixAT0k10: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    killBonus: 10, label: 'AT0 + 击杀奖励 10×敌攻' },
  // 闲置突进罚分（`rushIdlePenalty`）。λ 显式钉成 1 与 `r12mix1` 对齐，免得与 λ 混淆。
  //
  // 由来：用户报的 t5（发芽组员 1/1 可攻未攻，对面纪律间谍 1/1 站场）与 t8
  // （冰界鹿王超进化 8/8 可攻未攻，下一回合被 9/6 白吃）都发生在**对面空场或只剩
  // 小随从**的场合 —— 而 `endTurnBiasPerAtk` 恰好只在敌方有场攻时才发力。
  // 剂量按 `endTurnBiasPerAtk = -8 / 点场攻` 的量级标定：一只突进单位约合 1 点场攻。
  r12mix1ri20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 20, label: '闲置突进 20/只' },
  r12mix1ri200: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 200, label: '闲置突进 200/只' },
  r12mix1ri600: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 600, label: '闲置突进 600/只' },
  r12mix1ri2000: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 2000, label: '闲置突进 2000/只' },
  // 闲置突进罚分 + **卡牌门**（只罚发芽组员 10911110）。
  // 旧的全量档（20/200/600/2000）失败的原因就是连根延潜伏者的妖精 token 一起罚了，
  // 而那些 token 是用户点名要保留的「单解 + 连击子弹」。门控后只罚卡面点名的发芽组员
  // —— 用户 20260101 的 t5 正是它面对纪律间谍 1/1 不换、被白吃。
  r12mix1ri200gc: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 200, rushIdlePenaltyCards: ['10911110'], label: '闲置突进 200/只（仅发芽组员）' },
  r12mix1ri800gc: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    rushIdlePenalty: 800, rushIdlePenaltyCards: ['10911110'], label: '闲置突进 800/只（仅发芽组员）' },
  // 无安娜纹章时烧「森林的奥秘」垫连击的扣分（用户 20260101 T9 的直接落地）。
  // 剂量对齐 `innerComboBias`(60)：垫一颗子弹本身值这个量级，罚到同量级即可抵消；
  // 150 是「确定压过」档，400 是「近乎硬禁」档。
  r12mix1be60: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 60, label: '无安娜纹章烧奥秘 60' },
  r12mix1be150: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 150, label: '无安娜纹章烧奥秘 150' },
  r12mix1be400: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 400, label: '无安娜纹章烧奥秘 400' },
  // ⚠ 上面 be60/be150/be400 那三档（第一版）是**判据写反**的产物：它们罚的是
  // 「凑不到连击 3 还在烧」，而那时森林的奥秘恰恰是全套牌最便宜的垫子。
  // 实测 vs19 三档全负且 CI 不含 0（−0.41±0.26 / −0.38±0.25 / −0.38±0.25）。
  // 保留它们只为记录「方向反了会怎样」，不是可采纳方向。
  // 下面 bd* 才是用户 T9 的口径：**连击已溢出 3 还在烧**。
  r12mix1bd60: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 60, label: '连击溢出仍烧奥秘 60' },
  r12mix1bd150: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 150, label: '连击溢出仍烧奥秘 150' },
  r12mix1bd400: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    bulletNoAnaEmbPenalty: 400, label: '连击溢出仍烧奥秘 400' },
  // 【早期打脸节奏】`earlyFaceUntil/earlyFaceScale` 与 `faceFloorAt/faceFloorScale`。
  //
  // 动机：全卡组交叉对战暴露出来的真短板不是 deck 19，而是**快攻** ——
  // 打脸龙 77.24、焦灼炎将·玛尔斯 77.70、フェイスドラゴン 80.83、战车 83.97、
  // 无音的包围 84.55、连击妖内镜 85.42。这些对局输在前期血量被抢死，
  // 而此前所有换场/闲置/罚分类旋钮（killBonus、rushIdlePenalty、badTradePenalty、
  // oppBoardAtkPenalty、idleAttackPenalty…）全部无效 ⇒ 问题不在单步选点，
  // 在**整局的攻守节奏**。这两组键恰好就是节奏旋钮，且此前从未在 deck 142 上试过。
  //   ef3s2  = 前 3 回合脸伤价值 ×2 → 抢速（对快攻抢先手）
  //   ef4s05 = 前 4 回合脸伤价值 ×0.5 → 更守（对快攻先换场）
  //   ff8s03 = 对手血量 ≤8 时脸伤价值 ×0.3 → 不为一两点血放弃场面
  r12mix1ef3s2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyFaceUntil: 3, earlyFaceScale: 2, label: '前 3 回合脸伤 ×2（抢速）' },
  r12mix1ef4s05: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyFaceUntil: 4, earlyFaceScale: 0.5, label: '前 4 回合脸伤 ×0.5（更守）' },
  r12mix1ff8s03: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    faceFloorAt: 8, faceFloorScale: 0.3, label: '敌 ≤8 血时脸伤 ×0.3' },
  r12mix1ag2: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    anathemaEvoComboGate: 2, label: '安娜进化门 combo≥2' },
  r12mix1ag3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    anathemaEvoComboGate: 3, label: '安娜进化门 combo≥3' },
  r12mix1ia8: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    idleAttackPenalty: 8, label: '闲置可攻 8/攻' },
  r12mix1ia20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    idleAttackPenalty: 20, label: '闲置可攻 20/攻' },
  r12mix1ia50: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    idleAttackPenalty: 50, label: '闲置可攻 50/攻' },
  r12mix1am4: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    anathemaPlayAnaMinTurn: 4, label: '安娜落地≥T4' },
  r12mix1am5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    anathemaPlayAnaMinTurn: 5, label: '安娜落地≥T5' },
  // 「早期攻击换场权重」（`earlyAtkTradeWeight`）。deck 142 当前把它钉成 0，而
  // 全卡组交叉对战（`tmp_sweep_opps.ps1`，12 局/对筛选口径）显示最弱的七个对局是
  // 2 打脸龙 77.24 / 86 焦灼炎将·玛尔斯 77.70 / 125 フェイスドラゴン 80.83 /
  // 87 威猛的《战车》83.97 / 81 无音的包围 84.55 / 11 连击妖 85.42 / 80 梦魇 86.56
  // ⇒ 短板是**快攻抢血**，不是连击兑现。用户口径「打脸1和解1攻在血量分上应该相等，
  // 对面随从数-1 也算分，所以解1更好」正是这一项要表达的：早期用一个随从换掉对面
  // 一个随从是划算的。剂量按 heuristic.js 的 `atkWeight` 量级标定（1 攻 ≈ 1.5 分），
  // 所以 0.3/0.6/1.0 分别约等于「换场算 0.45/0.9/1.5 分的额外收益」。
  r12mix1at3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyAtkTradeWeight: 0.3, label: '早期换场 0.3' },
  r12mix1at6: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyAtkTradeWeight: 0.6, label: '早期换场 0.6' },
  r12mix1at10: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    earlyAtkTradeWeight: 1.0, label: '早期换场 1.0' },
  // 显式把 e 归零，用作「deck 默认已带 endTurnBiasPerAtk」时的对照组。
  // 不加这一臂就没法在同一批 seed 上量出「写进卡组」到底动了多少。
  r12mixAT0e0: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    endTurnBiasPerAtk: 0, label: 'AT0 + 显式关掉留场面折价（deck 默认 -8 的对照）' },
  // 解场分配：只有「枚举出的最优攻击序列确实打死了对方随从」时才采纳它的首步。
  r12mixAT0p10: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 10, label: 'AT0 + 解场分配首步 10' },
  r12mixAT0p25: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 25, label: 'AT0 + 解场分配首步 25' },
  r12mixAT0p60: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 60, label: 'AT0 + 解场分配首步 60' },
  // 接管式接入：bias 推到远大于任何叶值差，等价于「只要 allocator 枚举出的序列真能打死
  // 随从，就直接执行它的首步，不再让 rollout 的十二步打分参与这个选择」。
  // 这是「温和加罚不显著 ⇒ 干脆接管」那一档的终点。
  r12mixAT0pT: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 1000000, label: 'AT0 + 解场分配直接接管首步' },
  // 加上「击杀目标够值」门（`allocMinKillAtk`）：只有被击杀随从开局攻击力之和 ≥ 3 才接管。
  // 这条门是唯一能分开「2 只妖精换 2/2（亏，烧连击材料）」与「3 只妖精换 3/3（值）」的东西，
  // 离线 A–G 七场景在这一档首次全对。三档强度：温和 10 / 25，和接管 1e6。
  r12mixAT0p10m3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 10, allocMinKillAtk: 3, label: 'AT0 + 分配首步 10（仅击杀 ≥3 攻）' },
  r12mixAT0p25m3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 25, allocMinKillAtk: 3, label: 'AT0 + 分配首步 25（仅击杀 ≥3 攻）' },
  r12mixAT0pTm3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 1000000, allocMinKillAtk: 3, label: 'AT0 + 分配接管（仅击杀 ≥3 攻）' },
  // 门阈值扫描：把触发条件收紧到「击杀 ≥4 / ≥5 攻」。若胜率随触发变少而单调趋近基线，
  // 就证明 allocator 每次真正发言时的净贡献是负的（而非「门没调好」）。
  r12mixAT0p10m4: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 10, allocMinKillAtk: 4, label: 'AT0 + 分配首步 10（仅击杀 ≥4 攻）' },
  r12mixAT0p10m5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, earlyAtkTradeWeight: 0,
    attackPlanBias: 10, allocMinKillAtk: 5, label: 'AT0 + 分配首步 10（仅击杀 ≥5 攻）' },
  // SEP 白名单落实：deck130 的 `actionTuning.evolveKeyCards` 只给了「鹿王 10714120 / 曲千代
  // 10914110」，也就是 `superKeyBias=10` 只对这两张**加分**，却对赛德斯等非白名单目标
  // 毫无抑制 —— 实测 30 局里赛德斯吃掉 26 次 SEP。`superOtherBias` 是这条规则的**排除面**
  // （rollout.js L1495）：非白名单目标的超进化直接罚分。白名单复用 deck 自带的
  // `evolveKeyCards`（bench L949 注入 opts.keyCards），故此处只扫罚分强度。
  r12mixSO15: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superOtherBias: -15,
    label: 'SEP 只给鹿王/曲千代（非白名单超进化 −15）' },
  r12mixSO40: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superOtherBias: -40,
    label: 'SEP 只给鹿王/曲千代（非白名单超进化 −40）' },
  r12mixSO80: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superOtherBias: -80,
    label: 'SEP 只给鹿王/曲千代（非白名单超进化 −80）' },
  r12mixSO160: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superOtherBias: -160,
    label: 'SEP 只给鹿王/曲千代（非白名单超进化 −160，近似禁止）' },
  // 「优先」的**正当**做法：白名单加分买不到优先权，才轮到排除面（上面那四个臂）。SEP
  // 基础分差远小于 15（−15 已把 SEP 压成近乎不用 ⇒ 31%），所以正确单变量是抬白名单：
  // deck 自带 `superKeyBias=10`，这里扫 20/40/80，其余一律不动。
  r12mixSK20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superKeyBias: 20,
    label: 'SEP 优先鹿王/曲千代（白名单 +20）' },
  r12mixSK40: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superKeyBias: 40,
    label: 'SEP 优先鹿王/曲千代（白名单 +40）' },
  r12mixSK80: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superKeyBias: 80,
    label: 'SEP 优先鹿王/曲千代（白名单 +80）' },
  // 温和排除面：只比白名单加分弱一档，用来确认「优先」与「禁止」之间的边界在哪。
  r12mixSO5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 3, superOtherBias: -5,
    label: 'SEP 优先鹿王/曲千代（非白名单 −5）' },
  // 「对手回合不模拟」：END_TURN 候选是唯一会走进对手回合的候选，而浅模拟的
  // applyActionLocalally 恒作用在 me 上 ⇒ 模拟里的对手在替我方出牌，END_TURN 被
  // 系统性高估（logs/tmp_endturn_probe3.txt：叶值 −27.8 → −64.2）。这一臂把它修掉，
  // 其余一切不变，用于单变量对照 r12mix1。
  r12mix1f: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    stopAtFoeTurn: true, label: 'A4 12 步 + Φ + 1·V（对手回合不模拟）' },
  // 「进化倾向」臂：EVOLVE 候选按次加固定分，与 r12mix1 只差 evolveBias。
  // 动机见 rollout.js 里 evolveBias 的注释：叶值对「这一步进不进化」不敏感
  // （12 步走完时进化存量、EP 消耗在两条分支里都一样，实测加权重只让所有候选
  // 同额上涨），只能在动作层加价。bias 必须大于 bestEVOLVE 落后 argmax 的均差
  // （deck62 上 10.2 分、deck0 上 3.0 分）才咬得住，故取 6/12 两档扫。
  r12mix1e3: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    evolveBias: 3, label: 'A4 12 步 + Φ + 1·V（进化 +3）' },
  r12mix1e6: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    evolveBias: 6, label: 'A4 12 步 + Φ + 1·V（进化 +6）' },
  r12mix1e12: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    evolveBias: 12, label: 'A4 12 步 + Φ + 1·V（进化 +12）' },
  // 「收手折价」臂：END_TURN 候选按次减固定分。只写在臂里（不读全局 --end-turn-bias），
  // 这样镜像对局里对手不受影响，测的是「我方更愿意解场」的净效果。
  r12mix1n20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBias: -20, label: 'A4 12 步 + Φ + 1·V（收手 −20）' },
  r12mix1n40: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBias: -40, label: 'A4 12 步 + Φ + 1·V（收手 −40）' },
  // 「留场面折价」：只按敌方场面攻击力扣分，敌场空时不扣 ⇒ 攒牌节奏不受影响。
  r12mix1a5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasPerAtk: -5, label: 'A4 12 步 + Φ + 1·V（收手 −5×敌场攻）' },
  r12mix1a10: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasPerAtk: -10, label: 'A4 12 步 + Φ + 1·V（收手 −10×敌场攻）' },
  r12mix1a20: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasPerAtk: -20, label: 'A4 12 步 + Φ + 1·V（收手 −20×敌场攻）' },
  // 「前期收手折价」：只在 turn ≤ 5 给 END_TURN 扣分，6 回合起完全放开（攒 OTK 的节奏不动）。
  r12mix1e20t5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasEarly: -20, endTurnBiasEarlyTurns: 5, label: 'A4 12 步 + Φ + 1·V（前 5 回合收手 −20）' },
  r12mix1e40t5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasEarly: -40, endTurnBiasEarlyTurns: 5, label: 'A4 12 步 + Φ + 1·V（前 5 回合收手 −40）' },
  r12mix1e60t5: { kind: 'rollout', steps: 12, table: 'phi', mix: true, mixLambda: 1,
    endTurnBiasEarly: -60, endTurnBiasEarlyTurns: 5, label: 'A4 12 步 + Φ + 1·V（前 5 回合收手 −60）' },
  // R4 gate：本回合穷举（solveTurn）。注意**不能**靠 scoreCandidates 的 mode 分支——
  // 那里的 mode 只有 'heuristic'|'search'，传 'deep' 会静默退化成 heuristic（测出来
  // 是个假 deep 臂）。故 deciderFor 里单开一支直接调 solveTurn。
  rdeep: { kind: 'deep', table: 'phi',
    label: '本回合穷举 + Φ（nodeCap 800，无斩杀短路）' },
  rdeepL: { kind: 'deep', table: 'phi', lethalPlan: true,
    label: '本回合穷举 + Φ + 斩杀短路（nodeCap 800）' },
  // 叶值换成 Φ+λV，与 r12mix 同一口径、只差「本回合穷举 vs 12 步前瞻」。
  rdeepM: { kind: 'deep', table: 'phi', mix: true, lethalPlan: true,
    label: '本回合穷举 + Φ+λV + 斩杀短路（nodeCap 800）' },
  // R5/D：回合内束搜索。与 A4 只差「每个首步候选留几条续打前缀」。
  beam: { kind: 'beam', table: 'phi', mix: true, beamWidth: 4, beamDepth: 4,
    label: 'D 束搜索宽 4 深 4 + Φ+λV' },
  beam8: { kind: 'beam', table: 'phi', mix: true, beamWidth: 8, beamDepth: 4,
    label: 'D 束搜索宽 8 深 4 + Φ+λV' },
  beam16: { kind: 'beam', table: 'phi', mix: true, beamWidth: 16, beamDepth: 4,
    label: 'D 束搜索宽 16 深 4 + Φ+λV' },
  beam8d8: { kind: 'beam', table: 'phi', mix: true, beamWidth: 8, beamDepth: 8,
    label: 'D 束搜索宽 8 深 8 + Φ+λV' },
  beam32d4: { kind: 'beam', table: 'phi', mix: true, beamWidth: 32, beamDepth: 4,
    label: 'D 束搜索宽 32 深 4 + Φ+λV' },
  // A7：枚举「回合末可到达的全部局面」取最优首步，叶值与 r12mix1 完全同源
  // （Φ + λ·V），差别只在搜索形状：A4 是宽度 1 的贪心续线，这里是全宽 DFS + 去重。
  // 预算内 exact ⇒ 直接交首步；超预算/异常 ⇒ 回落 A4 的同一次候选打分。
  te: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1, label: 'A7 回合末枚举全宽 + Φ+λV' },
  // 对照臂：A7 + 用户要求的剪枝（必解时不许过牌）。用来量剪枝在胜率上的净效果。
  tep: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1, prune: 1,
    label: 'A7 回合末枚举 + 剪枝' },
  // 诊断臂：A7 的叶值只用 Φ，不叠 λ·V。现有 V 是在 A4「回合末再续 12 步」的叶上
  // 训练的；A7 的叶子正是「回合末」本身 ⇒ V 处在训练分布之外。若本臂明显好于
  // te，就说明缺的不是搜索形状，而是**要按回合末分布重训 V**。
  tePhi: { kind: 'ends', table: 'phi', label: 'A7 回合末枚举 + 纯 Φ（无 V）' },
  // 【A7 + 斩杀窗口】与 te / tePhi 只差 `lethalMode/lethalWinBonus/lethalFaceWeight`。
  // 窗口外 `lwActive` 恒 false、且 `leafFnWrapped === leafFn` ⇒ 臂间差值就是斩杀窗口的净影响。
  // `lethalFaceWeight` 必须 >0 才有意义：A7 的「打死」已由 `positionValue` 的绝对值
  // 返回兜满，缺的是「窗口内没打死也该往脸上打」。
  tel: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1,
    lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 20, lethalMargin: 0,
    label: 'A7 + Φ+λV + 斩杀窗口' },
  telp: { kind: 'ends', table: 'phi',
    lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 20, lethalMargin: 0,
    label: 'A7 + 纯 Φ + 斩杀窗口' },
  // 敏感性臂：`tel` 实测与 `te` 逐局完全相同（+0.00±0.00）。要么窗口没触发，要么
  // 20/血点被 Φ+λV 的量纲淹没。`faceWeight` 抬到 200 才能分辨是哪一种。
  tel2: { kind: 'ends', table: 'phi', mix: true, mixLambda: 1,
    lethalMode: 1, lethalWinBonus: 5000, lethalFaceWeight: 200, lethalMargin: 0,
    label: 'A7 + Φ+λV + 斩杀窗口（重权重 200）' },
};

const DECK_INDEX = Number(arg('--deck-index', 63));
const GAMES = Number(arg('--games', 360));
const K = Number(arg('--k', 36));
const MAX_TURNS = Number(arg('--max-turns', 40));
const SEED_LIST = String(arg('--seeds', '20260101,20260102,20260103,20260104'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));
const ARM_NAMES = String(arg('--arms', 'heur,r12base,r12tuned,r12phi'))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const OPP_NAME = String(arg('--opp', 'heur'));
// 可选：让对手用**另一套卡组**（不给则 mirror = 双方同一套）。池子只放两套时
// `vsPool` 下对手卡组恒为 pool[1]（`(seed>>>11) % (n-1)` 的 n-1 是 1），归因干净。
// 用来测「我方这套卡组对各个对位卡组的胜率」，即绝对强度，而不是同策略自博弈。
const OPP_DECK_RAW = String(arg('--opp-deck', '')).trim();
// 可选：换一张 V(PhiVec) 权重表（对比不同训练口径）。不给就用 data/ 下的默认表。
// `--phi-model auto`：按卡组号自动挑专属 V 表，找不到就回落到默认表（即返回 null）。
// 只做「有就用、没有就不变」的加法：不给 --phi-model 时行为与以前完全一致。
// 候选命名按训练脚本的实际产出约定，先精确后宽松。
// 候选命名按「越新越优先」排列：标准命名 > 大数据重训 > 早期 pool 表。
const PHI_AUTO_CANDIDATES = (idx) =>
  [
    // ⚠ 命名优先级是「越新越优先」，但**新不等于好**：deck 142 的这份专属表离线
    // holdout pair-acc 0.5485 > 纯 Φ 0.5233 却在线 −1.21（见下方【已否决旋钮总表】的
    // 训练路线条目）。auto 只做「有就用」，胜负由使用者自己验。
    `data/phi-learned-d${idx}-pw.json`,
    `data/phi-learned-d${idx}big-pw.json`,
    `data/phi-learned-d${idx}pool-pw.json`,
  ].filter((f) => {
    try {
      return existsSync(f);
    } catch {
      return false;
    }
  });

const PHI_MODEL = (() => {
  let p = String(arg('--phi-model', '')).trim();
  if (p === 'auto') {
    const cand = PHI_AUTO_CANDIDATES(DECK_INDEX);
    if (!cand.length) {
      process.stdout.write(`  [V 表] auto：deck ${DECK_INDEX} 无专属表，用默认表\n`);
      return null;
    }
    p = cand[0];
    process.stdout.write(`  [V 表] auto -> ${p}\n`);
  }
  if (!p) {
    // 不传 --phi-model 时的默认表：旧日志（bench_d130_fuel25 等）打印的就是这一张。
    // 这里若直接 return null，leaf = positionValue + λ·0 ⇒ V 项整段消失，
    // 决策退化成纯 Φ（实测 deck 130 会从 ~78 掉到 ~41），是静默的严重跑偏。
    p = 'data/phi-learned-d11-blend-pw.json';
    if (!existsSync(p)) return null;
  }
  const m = loadPhiModel(p);
  process.stdout.write(`  [V 表] ${p}\n`);
  // 诊断用：翻转指定 Φ 维度的 V 系数符号（如 --flip-dims 0,1 翻 myBoard/oppBoard）。
  const flip = String(arg('--flip-dims', '')).trim();
  if (flip && Array.isArray(m.a)) {
    m.a = m.a.slice();
    const hit = [];
    for (const s of flip.split(',')) {
      const i = Number(s);
      if (Number.isInteger(i) && i >= 0 && i < m.a.length) {
        m.a[i] = -m.a[i];
        hit.push(i);
      }
    }
    process.stdout.write(`  [V 表] 翻转维度 ${hit.join(',')}\n`);
  }
  // 诊断用：按名字覆盖 V 系数（比 --flip-dims 的索引更好读、也能归零）。
  // 例：--set-dims x.oppBoardAtk=-3.1016,x.oppBoardHp=-1.9607
  // 动机：实测 ΔV 证明 x.oppBoardAtk/Hp 是正系数 ⇒ V 认为敌方随从越强越好，
  // 与 A 段 w.oppBoard(-2.339) 几乎完全抵消，等于 V 看不见敌方场面。
  const setDims = String(arg('--set-dims', '')).trim();
  if (setDims && Array.isArray(m.a)) {
    m.a = m.a.slice();
    const done = [];
    for (const spec of setDims.split(',')) {
      const eq = spec.indexOf('=');
      if (eq < 0) continue;
      const name = spec.slice(0, eq).trim();
      const val = Number(spec.slice(eq + 1));
      const i = PHI_VECTOR_NAMES.indexOf(name);
      if (i < 0) {
        process.stdout.write(`  [V 表] !! 未知维度 ${name}\n`);
        continue;
      }
      if (!Number.isFinite(val)) {
        process.stdout.write(`  [V 表] !! 非法值 ${spec}\n`);
        continue;
      }
      const before = m.a[i];
      m.a[i] = val;
      done.push(`${name}:${before.toFixed(4)}->${val}`);
    }
    process.stdout.write(`  [V 表] 覆盖 ${done.join(' ')}\n`);
  }
  return m;
})();
const OUT = String(arg('--out', ''));
// r12mix 的 λ。注：V 表在导出时已被缩放到与 Φ 同量级（实测 positionValue≈-7..-47，
// V≈-7..-67，比值 0.6~1.2），所以 λ 也应 ~O(0.1..1)。早先默认 100 是按「V 还是原始
// logit（候选间差 ~0.05）」估的，那个尺度早已不成立，100 会把 V 放大百倍压死 Φ
// （实测 mirror −9.54pp）。
// 旧 V 表（pw_d63，16 种卡）：λ∈[0.1,0.3] 是平台，λ=1 的 mirror CI 跨 0，故曾取 0.1。
// 新 V 表（pw_d63v2，14 种卡）重扫后两 yardstick 首次一致：λ=0.1/0.3/1/∞ 在 vs heur 上
// 是 73.04/73.52/74.56/71.50，在 mirror 上是 53.45/53.86/55.84/50.28，λ=1 双指标同高，
// 且 λ=1−λ=0.3 的 mirror 配对差 +1.99±0.67 (t=2.97) 不跨 0。原因是新表纯 V 由 45.58 提到
// 50.28（不再自伤），可以承受更大 λ。故默认改为 1。
// 卡组可以在自己的 JSON 里用 `phiMixLambda` 推荐一个 λ（见下方 deck 加载后的覆盖）：
// 不同卡组的最优 λ 差一个量级 —— deck 63 是 1，deck 130 实测要 λ=3 才到平台
// （0.3 在两个 seed 组上是 +5.25 / +0.62，不稳定；10 / 30 回落到 +3.73 / +1.43）。
// 显式 --mix-lambda 永远优先，没配 `phiMixLambda` 的卡组行为不变。
const MIX_LAMBDA_ARG = arg('--mix-lambda', '');
let MIX_LAMBDA = Number(MIX_LAMBDA_ARG === '' ? 1 : MIX_LAMBDA_ARG);
const END_TURN_BIAS = Number(arg('--end-turn-bias', 0)) || 0;
// 「空过税」：每剩余 1 点 PP 就收手，候选分扣这么多。0 = 关闭（默认，旧行为）。
// 用来验证「PP 满却空过」是不是 deck 63 输给快攻/打脸龙的可修原因。
const IDLE_PENALTY = Number(arg('--idle-penalty', 0));
if (!Number.isFinite(IDLE_PENALTY) || IDLE_PENALTY < 0) {
  process.stderr.write(`--idle-penalty 必须 ≥ 0（收到 ${arg('--idle-penalty', '')}）\n`);
  process.exit(4);
}
// 「增幅留牌权重」覆盖：把 resolvePhi 出来的 boostWeight 换成指定值，只对本进程生效
// （不改任何 deck json）。动机见 logs/tmp_idle_diag.txt：deck63 收手胜出的**全部** Φ 差
// 都来自 w.boost 这一维（ΔΦ = +4 / +10 / +72.5，其余 31 维 ΔΦ = 0），而学到的 V 里
// a[w.boost] = 0（训练认定它无预测力）⇒ 这个偏好是纯手写先验，且方向是「手牌越多越好」。
// 不传 = 完全按 deck 的 phi 设置，行为与历史一致。
const BOOST_WEIGHT = arg('--boost-weight', undefined);
const BW = BOOST_WEIGHT === undefined ? null : Number(BOOST_WEIGHT);
if (BOOST_WEIGHT !== undefined && !Number.isFinite(BW)) {
  process.stderr.write(`--boost-weight 必须是数字（收到 ${BOOST_WEIGHT}）\n`);
  process.exit(4);
}
// 「土印权重」覆盖：只对本进程生效，不改 deck json。
// 动机：core 的 addEarthSigil 修复后，「土之印+N」在场上没有载体时会**真的生成**
// 一张土之印护符（用户裁定），而护符与随从共享 5 格场地 ⇒ deck 63 的 sigilWeight=1.5
// 是在旧「空操作」口径下调出来的，必须重扫一遍才知道该值还成不成立。
const SIGIL_WEIGHT = arg('--sigil-weight', undefined);
const SW = SIGIL_WEIGHT === undefined ? null : Number(SIGIL_WEIGHT);
if (SIGIL_WEIGHT !== undefined && !Number.isFinite(SW)) {
  process.stderr.write(`--sigil-weight 必须是数字（收到 ${SIGIL_WEIGHT}）\n`);
  process.exit(4);
}
// 纹章静态计价覆盖（见 heuristic.js 的 VALUE.emblemWeight 大段注释）。
// 不传 = 走卡组 phi / VALUE 默认 0（逐位不变）。只对本进程生效，不改 deck json。
const EMBLEM_WEIGHT = arg('--emblem-weight', undefined);
const EW = EMBLEM_WEIGHT === undefined ? null : Number(EMBLEM_WEIGHT);
if (EMBLEM_WEIGHT !== undefined && !Number.isFinite(EW)) {
  process.stderr.write(`--emblem-weight 必须是数字（收到 ${EMBLEM_WEIGHT}）\n`);
  process.exit(4);
}
// 「刷空气」惩罚覆盖（见 rollout.js 的 isWastePlay 与 heuristic.js 的 wastePenalty）。
// 不传 = 走卡组 phi / VALUE 默认 0（逐位不变）。只对本进程生效，不改 deck json。
const WASTE_PENALTY_RAW = arg('--waste-penalty', undefined);
const WP = WASTE_PENALTY_RAW === undefined ? null : Number(WASTE_PENALTY_RAW);
if (WASTE_PENALTY_RAW !== undefined && (!Number.isFinite(WP) || WP < 0)) {
  process.stderr.write(`--waste-penalty 必须是 ≥0 的数字（收到 ${WASTE_PENALTY_RAW}）\n`);
  process.exit(4);
}
// 【证据】护符计价覆盖（deck 129 証拠ロイヤル）。不传 = 走 VALUE 默认 0（逐位不变）。
const EVIDENCE_W_RAW = arg('--evidence-weight', undefined);
const EVIDW = EVIDENCE_W_RAW === undefined ? null : Number(EVIDENCE_W_RAW);
if (EVIDENCE_W_RAW !== undefined && !Number.isFinite(EVIDW)) {
  process.stderr.write(`--evidence-weight 必须是数字（收到 ${EVIDENCE_W_RAW}）\n`);
  process.exit(4);
}
// 【协作_N】计数计价覆盖。不传 = 走 VALUE 默认 0（逐位不变）。
const COLLAB_W_RAW = arg('--collab-weight', undefined);
const COLLABW = COLLAB_W_RAW === undefined ? null : Number(COLLAB_W_RAW);
if (COLLAB_W_RAW !== undefined && !Number.isFinite(COLLABW)) {
  process.stderr.write(`--collab-weight 必须是数字（收到 ${COLLAB_W_RAW}）\n`);
  process.exit(4);
}
// 「斩杀范围内优先打脸」（默认关 ⇒ 逐位不变）。
//   --lethal-mode on|1   落进斩杀上界范围时，给「让对手掉血」的候选叠 +LETHAL_BONUS
//   --lethal-margin N    安全余量，提前 N 点进入斩杀模式（默认 0）
//   --lethal-bonus N     硬优先级加价（默认 5000，与 SEARCH.lethalPlanBonus 同量级，
//                        远大于 Φ 典型的几十~几百，等价于「先打脸再说」）
//
// 判定用 src/decide/lethal.js 的**上界**（未知项一律按「能打脸」算）：高估只多花
// 搜索时间，低估才会漏杀。掉血看浅模拟的实测血量差——伤害结算浅模拟做了，可靠；
// 而「疾驰从哪来」浅模拟不做，所以绝不能用它去穷举击杀线（第一版 A7 全枚举
// 51.95% vs 基线 52.47%，就是踩了这个坑）。
const LETHAL_MODE_RAW = arg('--lethal-mode', undefined);
const LETHAL_MODE = LETHAL_MODE_RAW === undefined
  ? false
  : !['0', 'off', 'false', 'no'].includes(String(LETHAL_MODE_RAW).toLowerCase());
const LETHAL_MARGIN_RAW = arg('--lethal-margin', undefined);
const LETHAL_MARGIN = LETHAL_MARGIN_RAW === undefined ? 0 : Number(LETHAL_MARGIN_RAW);
if (LETHAL_MARGIN_RAW !== undefined && !Number.isFinite(LETHAL_MARGIN)) {
  process.stderr.write(`--lethal-margin 必须是数字（收到 ${LETHAL_MARGIN_RAW}）\n`);
  process.exit(4);
}
const LETHAL_BONUS_RAW = arg('--lethal-bonus', undefined);
const LETHAL_BONUS = LETHAL_BONUS_RAW === undefined ? 5000 : Number(LETHAL_BONUS_RAW);
if (LETHAL_BONUS_RAW !== undefined && !Number.isFinite(LETHAL_BONUS)) {
  process.stderr.write(`--lethal-bonus 必须是数字（收到 ${LETHAL_BONUS_RAW}）\n`);
  process.exit(4);
}
// 斩杀模式的运行时统计：不打印就看不出它到底触发了几次（lesson 51：静默的开关证明不了任何事）。
const LETHAL_STATS = { calls: 0, boosted: 0, fallback: 0 };
// --diag 1：每局终局快照（谁赢、第几回合、双方剩血/上限）。默认关。
// 只知道胜率是没法改进的——必须区分「输在被打死」和「输在打不死对面」。
const DIAG_ON = String(arg('--diag', '0')) !== '0';
/** --diag 1 的打法计数：跨 seed 累计，全局一份。 */
const DIAG_CNT = { fool: 0, wills: 0, willModes: Object.create(null), finisher: 0, sep: 0, sepFool: 0, sepOther: 0 };
/**
 * --will-mode N：传承的意志（10803310）的【模式】探针。
 * 只要候选里存在「这张牌 + 第 N 支」就强制选它，N=-1（默认）完全不动。
 *
 * 存在的原因：这张牌是 3 选 1（0=对对手随机 1 个随从 3 伤，1=亡者召还_2，
 * 2=自己全场 +1/+0），而 deck 64 唯一的减上限来源就是愚者——本体 3 张打完
 * 之后，只剩亡者召还_2 能再拉一张愚者出来（卡组里 ≤2 费随从只有愚者）。
 * 实测决策器 86% 把它当解场/加攻用掉，所以先用强制探针量出「复活优先」
 * 这条路线到底值多少分，再决定要不要写进策略。不改任何策略文件。
 */
const WILL_MODE = (() => {
  const raw = arg('--will-mode', undefined);
  if (raw === undefined) return -1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < -1) {
    process.stderr.write(`--will-mode 必须是 ≥-1 的整数（收到 ${raw}）\n`);
    process.exit(4);
  }
  return Math.trunc(n);
})();
const WILL_STATS = { forced: 0 };
const safeCanHitLeader = (u) => {
  try { return canHitLeader(u); } catch { return false; }
};
// 叶值「敌方场面残留」罚项（A4/A6 口径；A7 用 --te-opp-atk）。// 不传 = 0（逐位不变）。数值含义：回合末敌方每点存活场攻扣多少分。
const OPP_ATK_RAW = arg('--opp-atk-penalty', undefined);
const OPP_ATK_PENALTY = OPP_ATK_RAW === undefined ? null : Number(OPP_ATK_RAW);
if (OPP_ATK_RAW !== undefined && (!Number.isFinite(OPP_ATK_PENALTY) || OPP_ATK_PENALTY < 0)) {
  process.stderr.write(`--opp-atk-penalty 必须是 ≥0 的数字（收到 ${OPP_ATK_RAW}）\n`);
  process.exit(4);
}
// 叶值「对方生命值上限损失」计价（见 heuristic.js 里 oppMaxHpWeight 的长注释）。
// 不传 = null ⇒ 走卡组 phi / VALUE 默认 0（逐位不变）。只对本进程生效，不改 deck json。
// 为什么需要：引擎 leaderMaxHealth 是 health = min(health, newMax)，当前血已低于新上限时
// 上限下降在 health 上完全不可见；而 positionValue 只累加 opp.health ⇒ deck 64
// （愚者增幅，整套打法建立在上限-2 上）的制胜手段对评分恒为 0 分。
const OPP_MAXHP_RAW = arg('--opp-maxhp-weight', undefined);
const OPP_MAXHP_W = OPP_MAXHP_RAW === undefined ? null : Number(OPP_MAXHP_RAW);
if (OPP_MAXHP_RAW !== undefined && (!Number.isFinite(OPP_MAXHP_W) || OPP_MAXHP_W < 0)) {
  process.stderr.write(`--opp-maxhp-weight 必须是 ≥0 的数字（收到 ${OPP_MAXHP_RAW}）\n`);
  process.exit(4);
}
// 前期打脸折价（见 heuristic.js positionValue 里 faceW 的注释与 VALUE 的 earlyFaceUntil）。
// 不传 = null ⇒ 走卡组 phi / VALUE 默认 0/1（关闭，逐位不变）。
// 用途：deck 64 的制胜手段是愚者压上限，前期抢血会把对手血打到上限以下、让 -2 兑现不了。
const EARLY_FACE_UNTIL_RAW = arg('--early-face-until', undefined);
const EARLY_FACE_UNTIL = EARLY_FACE_UNTIL_RAW === undefined ? null : Number(EARLY_FACE_UNTIL_RAW);
if (EARLY_FACE_UNTIL_RAW !== undefined && (!Number.isFinite(EARLY_FACE_UNTIL) || EARLY_FACE_UNTIL < 0)) {
  process.stderr.write(`--early-face-until 必须是 ≥0 的数字（收到 ${EARLY_FACE_UNTIL_RAW}）\n`);
  process.exit(4);
}
const FACE_FLOOR_AT = Number(arg('--face-floor-at', 0)) || 0;
const FACE_FLOOR_SCALE_RAW = arg('--face-floor-scale', undefined);
const FACE_FLOOR_SCALE = FACE_FLOOR_SCALE_RAW === undefined ? null : Number(FACE_FLOOR_SCALE_RAW);
const EARLY_FACE_SCALE_RAW = arg('--early-face-scale', undefined);
const EARLY_FACE_SCALE = EARLY_FACE_SCALE_RAW === undefined ? null : Number(EARLY_FACE_SCALE_RAW);
if (EARLY_FACE_SCALE_RAW !== undefined && (!Number.isFinite(EARLY_FACE_SCALE) || EARLY_FACE_SCALE < 0)) {
  process.stderr.write(`--early-face-scale 必须是 ≥0 的数字（收到 ${EARLY_FACE_SCALE_RAW}）\n`);
  process.exit(4);
}
// 【Request-C】门控感知两步排序开关（见 rollout.js 里 twoPlyUnlock 的注释）。
// 不传 = 关（逐位不变）；传 1 = 对「打开了新动作」的候选做一步续打前瞻并取 max。
const TWO_PLY_RAW = arg('--two-ply-unlock', undefined);
const TWO_PLY = TWO_PLY_RAW === undefined ? null : Number(TWO_PLY_RAW);
if (TWO_PLY_RAW !== undefined && TWO_PLY !== 0 && TWO_PLY !== 1) {
  process.stderr.write(`--two-ply-unlock 只能是 0 或 1（收到 ${TWO_PLY_RAW}）\n`);
  process.exit(4);
}
// 「增幅封顶衰减」：单张卡的增幅计数超过卡面封顶后，超出部分按这个系数计价。// 不传 = heuristic.js 默认 0（硬封顶）；0.25 / 0.5 用来在「无限线性 81.67」与
// 「硬封顶 59.24」之间取折中。`--boost-linear` 完全回到旧的无封顶口径。
const BOOST_DECAY_RAW = arg('--boost-decay', undefined);
const BOOST_DECAY = BOOST_DECAY_RAW === undefined ? null : Number(BOOST_DECAY_RAW);
if (BOOST_DECAY_RAW !== undefined && (!Number.isFinite(BOOST_DECAY) || BOOST_DECAY < 0)) {
  process.stderr.write(`--boost-decay 必须是 ≥0 的数字（收到 ${BOOST_DECAY_RAW}）\n`);
  process.exit(4);
}
const BOOST_LINEAR = process.argv.includes('--boost-linear');
// 同名卡增幅计数去重（只算每张卡种的最高计数）。默认关闭。
const BOOST_DEDUP = process.argv.includes('--boost-dedup');
// X 型（暴风破）没有阈值文本，用这个软上限当封顶。默认 8。
// 「续线长度」实验旋钮（默认不覆盖 ⇒ 各臂沿用自己声明的 steps）。
//
// 动机：A4 的贪心续线一旦跨进对手回合，`applyActionLocally` 仍硬编码作用在 `s.me`
// 上（见 rollout.js L250-259 的注释），于是"模拟里的对手"在替我出牌，叶值被系统性
// 污染。实测 deck64 探针：同一局面上「凭空多一只随从」的叶值比「收手」低 3.05 分，
// 而把续线截到 4 步或打开 stopAtFoeTurn 后，两者立刻拉开 30~44 分，且 T7 一回合
// 自然打出「愚者 → 超进化 → 解场 → 过牌」的完整组合。这两个旋钮用来在 bench 上
// 量化这段污染值多少 pp。
const STEPS_RAW = arg('--steps', undefined);
const STEPS_OVERRIDE = STEPS_RAW === undefined ? null : Number(STEPS_RAW);
if (STEPS_RAW !== undefined && (!Number.isFinite(STEPS_OVERRIDE) || STEPS_OVERRIDE < 0)) {
  process.stderr.write(`--steps 必须是 ≥0 的数字（收到 ${STEPS_RAW}）\n`);
  process.exit(4);
}
const STOP_FOE = Number(arg('--stop-at-foe-turn', 0)) === 1;
// 「定向进化」加价（默认 0 ⇒ 逐位不变）。见 rollout.js 的 superKeyBias 注释：
// 给「进化目标属于卡组 phiKeyCards」的候选加价，用来表达「超进化留给制胜牌」
// 这类跨十几个回合、12 步 rollout 与线性 Φ 都看不见的长期收益。
const SUPER_KEY_BIAS = Number(arg('--super-key-bias', 0)) || 0;
// `--super-no-effect-bias N` —— 超进化 target 卡面**没有 onSuperEvolve**时加的分（负值＝罚）。
// 24 局探针：超进化 46 次里 セタス＆メイシア（7 费、无超进化效果）独占 16 次（34.8%），
// 而曲千代（超进化给疾驰）5 次、鹿王（超进化给冰界鹿王纹章）3 次。用户口径「超进化优先 鹿王、曲千代」。
const SUPER_NO_EFFECT_BIAS = Number(arg('--super-no-effect-bias', 0)) || 0;
// `--hold-key-until-super-bias N` —— 超进化还没解锁时打出 key 牌（evolveKeyCards）的加价，
// 负值＝劝留。24 局探针：曲千代 27 次打出里 24 次（88.9%）连击不足、且在 t3–t6 就打光，
// 全部落在超进化解锁（t7）之前，之后被杀 ⇒ 3 费 3/3 白板 + 烧掉 t7 疾驰机会。
// 用户对局一复盘「t4 不要卖曲千代」。
const HOLD_KEY_UNTIL_SUPER_BIAS = Number(arg('--hold-key-until-super-bias', 0)) || 0;
// `--bad-trade-penalty W` —— 「打不死还主动撞」的惩罚强度（`rollout.js` 的 `badTradePenalty`）。
// 探针 `tmp_std3.mjs`（130 vs 11、24 局）：进化后 107 次交换里 26 次白送（24.3%），
// 26/26 全是「我方攻击力 < 目标剩余血量」，典型是 1/1 妖精撞 5/5。
const BAD_TRADE_PENALTY = Number(arg('--bad-trade-penalty', 0)) || 0;
// `--combo-prep-bias W` —— 正向「先垫连击」加分（`rollout.js` 的 `comboPrepBias`）。
// 同探针：进化后连击卡触发率 45.0%，曲千代仅 16.7%（3/18），22 次白打全在敌方有场面时。
const COMBO_PREP_BIAS = Number(arg('--combo-prep-bias', 0)) || 0;
// `--overflow-guard W` —— 抽牌溢出防护（`rollout.js` 的 `overflowGuard`）。当前溢出 0 张，预防性。
const OVERFLOW_GUARD = Number(arg('--overflow-guard', 0)) || 0;
// `--inner-combo-bias W` —— 覆盖 arm 里写死的 `innerComboBias`（默认 60）。
// 之前只能改 arm 定义，无法做剂量扫描；标准2 要把进化后连击触发率从 45% 推到 90%，
// 这个旋钮是现成的「前瞻内部走出 安娜→发芽」强度，先扫剂量再决定要不要改机制。
const INNER_COMBO_BIAS_RAW = arg('--inner-combo-bias', null);
const INNER_COMBO_BIAS = INNER_COMBO_BIAS_RAW === null ? null : (Number(INNER_COMBO_BIAS_RAW) || 0);
const EVOLVE_KEY_BIAS = Number(arg('--evolve-key-bias', 0)) || 0;
// 「定向进化」的目标牌 id 列表。**故意不复用卡组顶层的 `phiKeyCards`**：
// 那个字段会同时喂进 `phiVector` 的 `x.keyInHand`，而当前部署的 V 表是在 deck63
// 的卡 id 上训的，换成 deck64 的 id 会让输入分布错位——实测 deck64 r12mix1 镜像
// 48.57→43.04、对 deck50 53.63→48.54（即使 bias 全 0）。这条路径必须与 learned V 隔离。
const EVOLVE_KEY_CARDS = String(arg('--evolve-key-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
// ─────── deck129 三条动作层规则（默认全关 ⇒ 逐位不变），见 rollout.js 同名注释 ───────
const ACTIVATE_BIAS = Number(arg('--activate-bias', 0)) || 0;
const ACTIVATE_HOT_BIAS = Number(arg('--activate-hot-bias', 0)) || 0;
const ACTIVATE_HOT_CARDS = String(arg('--activate-hot-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const SIPHON_BIAS = Number(arg('--siphon-bias', 0)) || 0;
const SIPHON_CARDS = String(arg('--siphon-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const HASTE_BIAS = Number(arg('--haste-bias', 0)) || 0;
const RESERVE_SUPER_BIAS = Number(arg('--reserve-super-bias', 0)) || 0;
const RESERVE_SUPER_CARDS = String(arg('--reserve-super-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
const RESERVE_SUPER_LEFT = Number(arg('--reserve-super-left', 1)) || 1;
const RESERVE_SUPER_STRUCT = Number(arg('--reserve-super-structural', 0)) || 0;
const SUPER_ATK_TIMES_BIAS = Number(arg('--super-atk-times-bias', 0)) || 0;
const SUPER_OTHER_BIAS = Number(arg('--super-other-bias', 0)) || 0;
const EVOLVE_BIAS = Number(arg('--evolve-bias', 0)) || 0;
const EVOLVE_NORMAL_BIAS = Number(arg('--evolve-normal-bias', 0)) || 0;
const RESERVE_SUPER_MIN_TURN = Number(arg('--reserve-super-min-turn', 0)) || 0;
// 规则 6：白名单超进化按对手剩余血量分档 + 斩杀时不保留。
const SUPER_HP_HIGH_AT = Number(arg('--super-hp-high-at', 0)) || 0;
const SUPER_HP_HIGH_BIAS = Number(arg('--super-hp-high-bias', 0)) || 0;
const SUPER_HP_LOW_AT = Number(arg('--super-hp-low-at', 0)) || 0;
const SUPER_HP_LOW_BIAS = Number(arg('--super-hp-low-bias', 0)) || 0;
const RESERVE_LETHAL_EXEMPT = Number(arg('--reserve-lethal-exempt', 0)) || 0;
const RESERVE_SUPER_HP_AT = Number(arg('--reserve-super-hp-at', 0)) || 0;
const PLAY_BIAS = Number(arg('--play-bias', 0)) || 0;
const PLAY_BIAS_CARDS = String(arg('--play-bias-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
// ─────── 連撃妖（deck 11）四条条件化规则（默认全关 ⇒ 逐位不变），见 rollout.js 同名注释 ───────
//
// 这四项不是 Φ 的权重，而是**动作层的条件定价**：同一张过牌牌在「手上有/无安娜提玛」
// 两种局面下价值不同；连击 3 是纹章的阈值门控而不是「多多益善」；进化点的去向决定纹章
// 能不能续。叶值（Φ 与学到的 V）里这些都看不见，所以只能挂在这里。
const ANATHEMA_CARDS = String(arg('--anathema-cards', '') || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
// （1）手上没有安娜提玛时的过牌加价。
const ANATHEMA_DRAW_BIAS = Number(arg('--anathema-draw-bias', 0)) || 0;
// （4）纹章每已激发一次，过牌再加这么多。
const ANATHEMA_DRAW_TRIG_GAIN = Number(arg('--anathema-draw-trig-gain', 0)) || 0;
// （2）手上有安娜提玛时，连击达到门槛的加价 / 刚好跨过门槛的追加加价。
const ANATHEMA_COMBO3_BIAS = Number(arg('--anathema-combo3-bias', 0)) || 0;
const ANATHEMA_COMBO3_CROSS_BIAS = Number(arg('--anathema-combo3-cross-bias', 0)) || 0;
const ANATHEMA_COMBO_MIN = Number(arg('--anathema-combo-min', 0)) || 0;
// （2b）差 1~2 张就到门槛却要结束回合时的罚分（负值才有意义）。这是「3 连击权重」里
// **有区分度**的那个形态：`combo3Bias` 对同一回合内所有已达标候选加同一常数，改不动
// 它们彼此的排序（剂量 12/24 实测都测不动，配对 SE 只有 0.19/0.37）。
const ANATHEMA_COMBO3_END_BIAS = Number(arg('--anathema-combo3-end-bias', 0)) || 0;
// （2c）凑连击的可用形态：未达标窗口里按费用给分（负值 = 偏好低费）。乘以牌的当前费用。
const ANATHEMA_CHEAP_BIAS = Number(arg('--anathema-cheap-bias', 0)) || 0;
// 可行性判据：纹章在场且 combo 未达标时，只奖励「打完这张还剩够 PP 和手牌补满缺口」的路线。
// 与 cheap-bias 的差别是方向相反 —— 不压制贵牌（本套牌赢牌就是贵牌），只抬高可行路线。
const ANATHEMA_FEASIBLE_BIAS = Number(arg('--anathema-feasible-bias', 0)) || 0;
// 用户报评的三条通用评分修正（不绑安娜提玛，任何卡组可用）。默认全 0 ⇒ 逐位不变。
// 语义见 rollout.js 的同名 const 注释。
const ATTACK_OVERFLOW_PENALTY = Number(arg('--attack-overflow-penalty', 0)) || 0;
const COMBO_DRAW_WAIT_PENALTY = Number(arg('--combo-draw-wait-penalty', 0)) || 0;
// 连击窗口调度（牌序）：自带 combo gate 的牌，兑现（动作前 combo >= min）时加价、
// 打早（且本回合缺口还补得上）时扣分。语义见 rollout.js 同名 const 的注释。
const COMBO_WINDOW_BIAS = Number(arg('--window-bias', 0)) || 0;
const COMBO_WINDOW_MISS_BIAS = Number(arg('--window-miss', 0)) || 0;
const EMBLEM_SUPER_EVO_BIAS = Number(arg('--emblem-super-evo-bias', 0)) || 0;
// 默认开（rollout 侧默认 1）；显式传 `--combo-zero-skip 0` 才关，用来做回归对照。
const COMBO_ZERO_SKIP_RAW = arg('--combo-zero-skip', undefined);
const COMBO_ZERO_SKIP = COMBO_ZERO_SKIP_RAW === undefined
  ? undefined
  : (Number(COMBO_ZERO_SKIP_RAW) || 0);
// `--combo-draw-min-combo N` —— 「抽 X 张，X 为连击」的牌，打完至少要有 N 连击才许打。
// 【连击】含这张牌自身，所以 N=3 表示「打出前已出 2 张」（裸出＝1 连击＝抽 1 张，会被堵掉）。
// 默认 0＝关，交给 `/` 的 (b0) comboZeroSkip 走旧行为。
const COMBO_DRAW_MIN_COMBO = Number(arg('--combo-draw-min-combo', 0)) || 0;
// `--combo-gate-draw-wait D` —— 卡面自带「连击N」门槛的**过牌**牌（発芽の組員 抽1、枝葉の舎弟頭 抽2，
// 都是 N=3），打完连击不够时抽牌段整段不发动。D = 这种白打一手值多少分；只在本回合
// 「按 PP 预算还补得上缺口」时才扣（付不起就是唯一选择，扣它等于禁牌）。
// 实测十二局：这类牌打出 25 次、16 次没触发，应抽 39 张实抽 14 张 —— 缺牌的直接原因。
const COMBO_GATE_DRAW_WAIT = Number(arg('--combo-gate-draw-wait', 0)) || 0;
// `--combo-gate-draw-per-draw 1` —— 上面那笔罚分按「这一手本该抽几张」加权（抽1×1、抽2×2）。
// `--combo-gate-draw-skip-1 1` —— 只罚抽 ≥2 张的牌，抽 1 张的完全不罚。
// 两条对应口径「抽1可以卖，抽2尽量触发」。默认 0 ⇒ 等权 ×1，与已采用的 80.35% 基线逐位一致。
const COMBO_GATE_DRAW_PER_DRAW = Number(arg('--combo-gate-draw-per-draw', 0)) || 0;
const COMBO_GATE_DRAW_SKIP_1 = Number(arg('--combo-gate-draw-skip-1', 0)) || 0;
// `--combo-blank-penalty D` —— `--combo-gate-draw-wait` 补上的另一半：**垫不齐门槛时也罚**。
// 前者只在 `fillNow >= missDraw`（本回合 PP 补得上缺口）时生效，而早期低 PP 回合永远
// 补不上 ⇒ 白打一次都没被罚（实测 発芽 44.8%、枝葉 42.9%）。两者 if/else 互斥，不会双罚。
const COMBO_BLANK_PENALTY = Number(arg('--combo-blank-penalty', 0)) || 0;
// `--gate-dmg-wait D` —— 兄弟条款：卡面「连击N」门槛的**伤害**段没达标时，这一手值多少分。
// deck130 命中曲千代（全场 4 伤 gate combo>=3）。24 局探针：曲千代打出 27 次，24 次
// （88.9%）连击不够 ⇒ 近九成都只是 3 费 3/3 白板。默认 0 ⇒ 行为不变。
const GATE_DMG_WAIT = Number(arg('--gate-dmg-wait', 0)) || 0;
// （2d）达标之后把「连击填充弹」留住：`combo >= 3` 时压制 0/1 费牌的打出（**负值才是本意**）。
// 与 2c 门控互补，两条同开不冲突。剂量单位 = 「一张填充弹值多少分」。
const ANATHEMA_FILL_HOLD_BIAS = Number(arg('--anathema-fill-hold-bias', 0)) || 0;
// 填充弹的费用上限（默认 1 = 0 费与 1 费）。0 是合法值，故不能用 `|| 1` 兜底。
const ANATHEMA_FILL_MAX_COST_RAW = Number(arg('--anathema-fill-max-cost', NaN));
const ANATHEMA_FILL_MAX_COST = Number.isFinite(ANATHEMA_FILL_MAX_COST_RAW) ? ANATHEMA_FILL_MAX_COST_RAW : 1;
// 填充弹的精确卡号白名单（逗号分隔）。deck11 的真实填充弹只有两种 token：
//   90011110 妖精（1 费）、90011310 森林的奥秘（0 费，鹿王给）。给了白名单就不再看费用，
// 从而不误伤同档的 12 张 1 费引擎牌 —— 按费用压 1 费实测 −0.88pp。
const ANATHEMA_FILL_CARDS = (() => {
  const raw = String(arg('--anathema-fill-cards', '')).trim();
  return raw ? raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite) : null;
})();
// 「不需要解场就别花这 1 费」（**负值才是本意**；默认 0 ⇒ 逐位不变）。
//   用户口径原文：「不乱交 1 费，指的是妖精、天枪、发芽 —— 不需要解场就不出妖精，
//   打不出连击就不出发芽。」后续补充：「发芽也不乱交，**它也有突进**。」⇒ 三张统一按
//   「对手没东西可解就别出」判，白名单默认就是这三张。
//   发芽的「连击凑不到别打」由 `--combo-gate-draw-wait`/`--combo-blank-penalty` 另管，
//   两条判据正交（一个看自己的 combo、一个看对手场面），互不替代。
//   `--cheap-no-clear-cards` 传 `-` 可清空白名单、回落「原始费用 <= --cheap-no-clear-max-cost」粗判；
//   `--cheap-no-clear-threat-max` 是「对手没东西可解」的阈值（对手场上存活单位 max(攻,生命) <= 它，默认 2）。
// 「不乱交 1 费」（§8.41）：**默认 −8**。用户口径「妖精/天枪/发芽 —— 不需要解场就不出」是
// 硬约束；8 seed 全量 te=83.70（vs 基准 83.38，+0.32 = 噪声内），与 `facePreEvoMul 0`
// 叠加后 83.81（+0.43），两项线性可加 ⇒ 代价为 0，按策略意图开启。
// 注意：这个量必须写在 `src/decide/te-leaf.js` ⑪，**不能**写进 `scoreCandidatesRollout`。
const CHEAP_NO_CLEAR_HOLD_BIAS = Number(arg('--cheap-no-clear-hold-bias', -8)) || 0;
const CHEAP_NO_CLEAR_CARDS = (() => {
  const raw = String(arg('--cheap-no-clear-cards', '90011110,10614120,10911110')).trim();
  if (raw === '' || raw === '-') return null;
  return raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
})();
const CHEAP_NO_CLEAR_THREAT_MAX_RAW = Number(arg('--cheap-no-clear-threat-max', NaN));
const CHEAP_NO_CLEAR_THREAT_MAX = Number.isFinite(CHEAP_NO_CLEAR_THREAT_MAX_RAW) ? CHEAP_NO_CLEAR_THREAT_MAX_RAW : 2;
const CHEAP_NO_CLEAR_MAX_COST_RAW = Number(arg('--cheap-no-clear-max-cost', NaN));
const CHEAP_NO_CLEAR_MAX_COST = Number.isFinite(CHEAP_NO_CLEAR_MAX_COST_RAW) ? CHEAP_NO_CLEAR_MAX_COST_RAW : 1;
// ⑫ 「超进化鹿王」（§8.44）：起点手上有鹿王、场上还没有、PP 够（默认 6），本回合却没打出 ⇒ 罚。
// 用户口径：「超进化鹿王 → 回血 / 连击 / 混回合」，是四条硬约束之一。
// 先做成可选旋钮（默认 0 关），剂量扫完再决定要不要设默认。
// 同样**必须**写在 `src/decide/te-leaf.js` ⑫，不能写进 `scoreCandidatesRollout`。
const KING_PLAY_W = Number(arg('--king-play-w', 0)) || 0;
const KING_PLAY_MIN_PP_RAW = Number(arg('--king-play-min-pp', NaN));
const KING_PLAY_MIN_PP = Number.isFinite(KING_PLAY_MIN_PP_RAW) ? KING_PLAY_MIN_PP_RAW : 6;
const KING_PLAY_CARDS = (() => {
  const raw = String(arg('--king-play-cards', '10714120')).trim();
  if (raw === '' || raw === '-') return null;
  return raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
})();
// （0b）进化配额守门：纹章未得 + 场上存在可进化的安娜提玛时，压「进化别的随从」（**负值才是本意**）。
// 依据：core/legality.js L835 `!me.evolvedThisTurn` 每回合只允许进化一个单位，而 24 局时序诊断
// 显示「打出 → 进化」漏损 5/15 中 4 局是安娜提玛裸站一回合被解；EP 余额 3.40 不是约束。
const ANATHEMA_EVO_GUARD_BIAS = Number(arg('--anathema-evo-guard-bias', 0)) || 0;
// 开局换牌（只作用于我方）。引擎侧钩子在 src/adapter/mock-game.js，VectorEnv 之前没有透传，
// 所以**历史上所有 bench 读数都是在「不换牌」前提下产出的**。
//   --mulligan-ids 10714110,10514120   这些卡号必留（单层，历史口径）
//   --mulligan-tier1 10503210,11001110,10714110   无条件留
//   --mulligan-tier2 10514120,10912110            次选留
//   --mulligan-max-cost 3              费用 <= N 的也留（数字，0 合法）
// 以上全部**或**关系合并成一个 predicate；一个都没给 ⇒ null（不换牌），历史数字才可复现。
// 注意：tier1/tier2 目前只表示优先级，对保留结果**没有区别**（并集）。若「次选留」需要
// 附加门控（例如已握有 >= 2 张 tier1 时放弃 tier2），要在这里改 predicate，别只改 id 集合。
//
// ⚠ 实测结论：**换牌一律大亏，别再试**。deck 142、32 seeds × 120 局、k=36、r12mix1：
//   不换牌（基线）                      = 88.98
//   tier1 三张（= 用户口径无条件留）     = 82.18  ⇒ −6.80
//   tier2 两张（ミロク + 根延潜伏者）    = 78.45  ⇒ −10.53
//   tier1 + tier2 五张（= 用户口径全集） = 83.93  ⇒ −5.05
// 原因不是钩子有 bug（`ctx.hands.me` 只碰我方，换掉的牌洗回牌库、补牌抽牌库顶，都对），
// 而是**这套牌的低费连击垫子被一起换掉了**：发芽组员(1费)、枝叶大姐大(2费)、
// 虫风花的飞翔(2费) 都不在用户的保留名单里，而名单里的五张是「关键卡」而非「引擎卡」
// （大游戏世界 1 费、爱意天使 2 费、安娜 4 费、ミロク 3 费、根延潜伏者 2 费）。
// 人类玩家会按对局临时决定要不要保垫子，机械执行「其它全换」等于每局都拆引擎。
// 与 `tmp_paircalc.mjs` 早前的「换牌量越大越亏，单调」同向。默认必须保持不换牌。
const parseIdList = (flag) => {
  const raw = String(arg(flag, '')).trim();
  return raw ? new Set(raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)) : null;
};
const MULLIGAN_IDS = parseIdList('--mulligan-ids');
const MULLIGAN_TIER1 = parseIdList('--mulligan-tier1');
const MULLIGAN_TIER2 = parseIdList('--mulligan-tier2');
const MULLIGAN_KEEP_SET = new Set([
  ...(MULLIGAN_IDS ?? []), ...(MULLIGAN_TIER1 ?? []), ...(MULLIGAN_TIER2 ?? []),
]);
const MULLIGAN_MAX_COST_RAW = Number(arg('--mulligan-max-cost', NaN));
const MULLIGAN_MAX_COST = Number.isFinite(MULLIGAN_MAX_COST_RAW) ? MULLIGAN_MAX_COST_RAW : null;
// 预设（`src/decide/mulligan.js`）：把「留什么」从命令行 id 列表升级成可复现的口径。
//   user        口述原文（大游戏世界 / 安娜 / 爱意天使 / 根延潜伏者，其余全换）—— **现在的默认**
//   keepEngine  留 cost<=2 的垫子 + 安娜本体，只换 6/7 费终端与橙醉
//   anaOnly     只留安娜本体（最小干预对照臂）
//   none        显式关掉换牌（复现历史「不换牌」读数）
// 与上面四个 flag 是**或**关系，合并进同一个 predicate。
//
// 2026-XX 用户指令「起手留牌打开」⇒ 默认从「不换牌」改成 `user`（口述原文）。
// 注意：历史 −5.05 的读数是在**另一套口径**（32 seeds × 120 局、k=36、r12mix1）上量的，
// 与本 bench 的 8 seed × 60 局不可比；打开后必须重跑同口径，低于基准就按 AGENTS.md 交两局回放。
const MULLIGAN_PRESET_NAME = String(arg('--mulligan-preset', 'user')).trim();
// 换牌洗牌的派生常数（`mock-game.js` 默认 `0x9e3779b9`）。只为敏感性实验：同一换牌策略、
// 不同随机流，看绝对胜率会不会整体平移。平移 ⇒ 读数被伪随机相关污染，别跨口径比。
const MULLIGAN_RNG_XOR = (() => {
  const raw = String(arg('--mulligan-rng-xor', '')).trim();
  if (!raw) return 0x9e3779b9;
  const n = Number(raw.startsWith('0x') || raw.startsWith('0X') ? raw : `0x${raw}`);
  return Number.isFinite(n) ? (n >>> 0) : 0x9e3779b9;
})();
const MULLIGAN_SPEC = MULLIGAN_PRESET_NAME ? makeMulligan(MULLIGAN_PRESET_NAME) : null;
const MULLIGAN_KEEP = !MULLIGAN_KEEP_SET.size && MULLIGAN_MAX_COST === null && !MULLIGAN_SPEC
  ? null
  : (hc) => (MULLIGAN_SPEC ? MULLIGAN_SPEC.keep(hc) : false)
    || MULLIGAN_KEEP_SET.has(Number(hc?.cardId))
    || (MULLIGAN_MAX_COST !== null && Number(hc?.cost ?? 99) <= MULLIGAN_MAX_COST);
// （1'）「尽快找到一张安娜提玛」：按牌库命中概率给过牌定价（p = 剩余张数 / deckCount）。
// 量纲是「命中一次值多少分」，所以数值要比常数加价大一个量级（p 只有 0.08~0.2）。
const ANATHEMA_FIND_BIAS = Number(arg('--anathema-find-bias', 0)) || 0;
// 牌表里安娜提玛的总张数（连击妖 = 3），只用于算上面那个 p。
const ANATHEMA_ANA_TOTAL = Number(arg('--anathema-ana-total', 0)) || 0;
// （2'）叶值里的「身材 × 疾驰/守护 × 系数」项。用户口径：纹章触发过之后这类卡更值钱。
const ANATHEMA_BODY_BIAS = Number(arg('--anathema-body-bias', 0)) || 0;
// 每已激发一次，上面那一项再乘 (1 + trigGain × trig)。
const ANATHEMA_BODY_TRIG_GAIN = Number(arg('--anathema-body-trig-gain', 0)) || 0;
// 守护相对疾驰的权重（默认 1 = 等权）。
const ANATHEMA_BODY_WARD_W = Number(arg('--anathema-body-ward-w', 1));
// 手牌是否也计入身材分（默认 0 = 只算场上；手牌的 keywords 含条件性疾驰，会高估）。
const ANATHEMA_BODY_HAND_W = Number(arg('--anathema-body-hand-w', 0)) || 0;
// 纹章满吟唱值（该纹章为 3）。用于把剩余吟唱换算成已激发次数。
const ANATHEMA_MAX_TRIG = Number(arg('--anathema-max-trig', 0)) || 0;
// （5）期数项：本回合末这一次纹章触发值多少（× deckCount）。改时点信息而非权重。
const ANATHEMA_TURN_END_TRIG_BIAS = Number(arg('--anathema-turn-end-trig-bias', 0)) || 0;
// `deckCount` 乘子，默认 0（= 平坦期数项）。实测 v1 用 deckCount 当乘子会系统性反号：
// END_TURN 候选的叶值停在刚落完回合末（没抽下回合牌 ⇒ deckCount 大），其它候选多走
// 12 步会抽掉 1~2 张 ⇒ 该项实际在抬高「现在收手」，te025 即 −3.36pp。见 rollout.js RULE BODY。
const ANATHEMA_TURN_END_TRIG_DECK_W = Number(arg('--anathema-turn-end-trig-deck-w', 0)) || 0;
// 方向 2：跨回合 rollout 的次数。0 = 老行为（遇 END_TURN 停而不应用）。
// 1 = 每个候选都推进到「我方下一回合收手」，于是回合末的纹章触发第一次被真的模拟出来。
const CROSS_TURNS = Number(arg('--cross-turns', 0)) || 0;
// 座位分配。默认沿用 `alternate` = **按 seed 定一个座位**（整格同座位），历史胜率
// 全部建立在这个口径上，不能改默认值。`--seat-split` 改成格内各半：交叉对战
// （`--arms X --opp Y`，两边用不同臂直接对打）必须开它，否则 deck 142 镜像里
// 先手本身的劣势会让「双方胜率都 <50%」这种不可能的读法出现。
const SEAT_MODE = Number(arg('--seat-split', 0)) ? 'split' : 'alternate';
// （3）已有纹章时「第二张安娜提玛的进化」加价 / 把进化点花在别人身上的罚分。
const ANATHEMA_EVO2_BIAS = Number(arg('--anathema-evo2-bias', 0)) || 0;
const ANATHEMA_EVO_OTHER_PENALTY = Number(arg('--anathema-evo-other-penalty', 0)) || 0;
// 这条链的**入口**（纹章不在场时把安娜提玛打上场 / 进化它，不判第几张）。
// 老的四条规则都绕过了这两个动作本体，实测手牌持有 70.8% 却只打出 35.3%。
const ANATHEMA_PLAY_ANA_BIAS = Number(arg('--anathema-play-ana-bias', 0)) || 0;
const ANATHEMA_EVO_MISSING_BIAS = Number(arg('--anathema-evo-missing-bias', 0)) || 0;
// （2e）燃料牌加分：纹章在世且 combo<3 时，优先打出会生 token / 抽牌的牌。
const ANATHEMA_FUEL_BIAS = Number(arg('--anathema-fuel-bias', 0)) || 0;
const ANATHEMA_FUEL_CARDS = String(arg('--anathema-fuel-cards', '') || '').trim() || null;
// 入场回合门：安娜提玛的入场加价只在 turn <= N 生效（0 = 不限）。
const ANATHEMA_ANA_BY_TURN = Number(arg('--anathema-ana-by-turn', 0)) || 0;
// 2f 机会成本：纹章已在场 + combo 不足 + 手上有更便宜的 combo 牌时，
// 对「费/连击 > 3」的贵牌（安娜提玛 4.0、赛德斯 7.0）扣分。鹿王(2.0)及以下豁免。
const ANATHEMA_COST_EFF_BIAS = Number(arg('--anathema-cost-eff-bias', 0)) || 0;
// 纹章前置开关：1 = 燃料加分在安娜提玛纹章尚未建立时也生效（默认 0 保持历史行为）。
const ANATHEMA_FUEL_NO_EMB = Number(arg('--anathema-fuel-no-emb', 0)) === 1 ? 1 : 0;
// 超进化配额优先给冰界鹿王（默认 0 = 不加价，保持历史行为）。
const ANATHEMA_DEAR_SUPER_EVO_BIAS = Number(arg('--anathema-dear-super-evo-bias', 0)) || 0;
// 鹿王定向出牌加价（只作用于 10714120，与燃料表解耦）。
const ANATHEMA_DEAR_PLAY_BIAS = Number(arg('--anathema-dear-play-bias', 0)) || 0;
// 3c 门控：为 1 时 `--anathema-dear-super-evo-bias` 只在鹿王纹章**不在场**时生效
// （用户口径：没有纹章时才优先超进化鹿王；有纹章后鹿王只是普通解场卡）。
const ANATHEMA_DEAR_SUPER_EVO_NO_EMB = Number(arg('--anathema-dear-super-evo-no-emb', 0)) === 1 ? 1 : 0;
// 3d 门控（用户口径：「手牌弹药充足，并且不需要解场，可以不下鹿王超进化」）：
// 值 = 弹药阈值（手上 ≤2 费牌张数 ≥ 该值即视为弹药充足）。0 = 关闭。
// 门控语义：弹药充足且对面无 3 攻以上/2 张以上随从 ⇒ 不加价。
const ANATHEMA_DEAR_SUPER_EVO_NEED = Math.max(0, Number(arg('--anathema-dear-super-evo-need', 0)) || 0);
// 2e 的模式门：卡表里的卡只有打在指定【模式】下才真的产弹药（ミロク 只有模式 0 给妖精）。
const ANATHEMA_FUEL_MODE_STRICT = Number(arg('--anathema-fuel-mode-strict', 0)) === 1 ? 1 : 0;
// 弹药可行性门：这一回合凑不到 combo>=3 时，(2)/(2c) 不加分，让叶值按场面说话。
const ANATHEMA_AMMO_GATE = Number(arg('--anathema-ammo-gate', 0)) === 1 ? 1 : 0;
const ANATHEMA_AMMO_MAXCOST = Number(arg('--anathema-ammo-max-cost', 1));
// 「选择自己的 1 张手牌返回牌组」的目标偏好（莫埃尔 10811130）。
// 被塞的那张牌带【疾驰】/【虹吸】⇒ 加分，让「塞天枪、别塞安娜」这类选择可表达。
// **必须放在 `if (ANATHEMA_CARDS.length)` 块外**：deck 130 自带 anathemaCards 时
// 命令行仍要能覆盖，否则又是一个静默 no-op。
const MOEL_RETURN_PREFER_BIAS_RAW = arg('--moel-return-prefer-bias', null);
const MOEL_RETURN_PREFER_BIAS = MOEL_RETURN_PREFER_BIAS_RAW == null
  || String(MOEL_RETURN_PREFER_BIAS_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_PREFER_BIAS_RAW);
// 门控：只在「对面没有需要处理的场面」时给这一偏好加价（用户口径「如果不需要解场，
// 留资源」）。不加门控的实测是净负，见 rollout.js 里的注释。0 = 不设该门。
// 同样用 RAW：`--moel-return-prefer-max-turn 0` 要能显式清掉 deck 里的 2。
const MOEL_RETURN_PREFER_MAX_TURN_RAW = arg('--moel-return-prefer-max-turn', null);
const MOEL_RETURN_PREFER_MAX_TURN = MOEL_RETURN_PREFER_MAX_TURN_RAW == null
  || String(MOEL_RETURN_PREFER_MAX_TURN_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_PREFER_MAX_TURN_RAW);
// 注意 `arg(..., '')` + `Number('')` 会得到 0，那等于「强制要求对面空场」，把「没传参」
// 误读成「传了 0」。这里必须按「缺省 ⇒ undefined ⇒ rollout 侧回落 -1（不设门）」处理。
const MOEL_RETURN_PREFER_MAX_OPP_BOARD_RAW = arg('--moel-return-prefer-max-opp-board', null);
const MOEL_RETURN_PREFER_MAX_OPP_BOARD = MOEL_RETURN_PREFER_MAX_OPP_BOARD_RAW == null
  || String(MOEL_RETURN_PREFER_MAX_OPP_BOARD_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_PREFER_MAX_OPP_BOARD_RAW);
const MOEL_RETURN_PREFER_KEYWORDS_RAW = String(arg('--moel-return-prefer-keywords', '') || '').trim();
const MOEL_RETURN_PREFER_KEYWORDS = MOEL_RETURN_PREFER_KEYWORDS_RAW
  ? MOEL_RETURN_PREFER_KEYWORDS_RAW.split(',').map((s) => s.trim()).filter(Boolean)
  : null;
// ─── 塞牌的**优先序**（组内相对降分，与上面的绝对加分是两个机制）───
// 用 RAW 形式是为了让 `--moel-return-tier-penalty 0` 能**显式关掉** deck 里的默认值
// （`Number(...) || 0` 会把「没传」和「传 0」混为一谈，那样 deck 默认就再也关不掉了）。
const MOEL_RETURN_TIER_PENALTY_RAW = arg('--moel-return-tier-penalty', null);
const MOEL_RETURN_TIER_PENALTY = MOEL_RETURN_TIER_PENALTY_RAW == null
  || String(MOEL_RETURN_TIER_PENALTY_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_TIER_PENALTY_RAW);
// tier 2 的门槛：`cost > maxResource + gap`，gap=3 = 未来 3 回合 PP 上限。
const MOEL_RETURN_HIGH_COST_GAP_RAW = arg('--moel-return-high-cost-gap', null);
const MOEL_RETURN_HIGH_COST_GAP = MOEL_RETURN_HIGH_COST_GAP_RAW == null
  || String(MOEL_RETURN_HIGH_COST_GAP_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_HIGH_COST_GAP_RAW);
// 「被 buff 过」默认按减费认（`cost < originalCost`）；传 0 关掉这层过滤。
const MOEL_RETURN_SKIP_BUFFED_RAW = arg('--moel-return-skip-buffed', null);
const MOEL_RETURN_SKIP_BUFFED = MOEL_RETURN_SKIP_BUFFED_RAW == null
  || String(MOEL_RETURN_SKIP_BUFFED_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_SKIP_BUFFED_RAW) !== 0;
// 塞牌优先序的**显式表**：`--moel-return-tier-cards 10814110,10513310`，第 0 位最优先。
// 与 `--moel-return-high-cost-gap -1`（关掉旧的高费判据）配合，表达「进化回合前优先塞
// セタス，然后其它疾驰/虹吸，优雅的虫风花也可以塞回去」。
const MOEL_RETURN_TIER_CARDS_RAW = arg('--moel-return-tier-cards', null);
const MOEL_RETURN_TIER_CARDS = MOEL_RETURN_TIER_CARDS_RAW == null
  || String(MOEL_RETURN_TIER_CARDS_RAW).trim() === ''
  ? undefined
  : String(MOEL_RETURN_TIER_CARDS_RAW).split(',').map((s) => s.trim()).filter(Boolean);
// `--moel-return-tier-until-evolve 0` 关闭「只在进化回合前生效」，退回 `--moel-return-prefer-max-turn`。
const MOEL_RETURN_TIER_UNTIL_EVOLVE_RAW = arg('--moel-return-tier-until-evolve', null);
const MOEL_RETURN_TIER_UNTIL_EVOLVE = MOEL_RETURN_TIER_UNTIL_EVOLVE_RAW == null
  || String(MOEL_RETURN_TIER_UNTIL_EVOLVE_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_TIER_UNTIL_EVOLVE_RAW) !== 0;
// 塞牌**无条件层**：`--moel-return-force-cards 10513310 --moel-return-force-max-turn 5`
// ⇒ T<5 时这些 cardId 一律最优先塞回去（压过优先序表）。
const MOEL_RETURN_FORCE_CARDS_RAW = arg('--moel-return-force-cards', null);
const MOEL_RETURN_FORCE_CARDS = MOEL_RETURN_FORCE_CARDS_RAW == null
  || String(MOEL_RETURN_FORCE_CARDS_RAW).trim() === ''
  ? undefined
  : String(MOEL_RETURN_FORCE_CARDS_RAW).split(',').map((s) => s.trim()).filter(Boolean);
const MOEL_RETURN_FORCE_MAX_TURN_RAW = arg('--moel-return-force-max-turn', null);
const MOEL_RETURN_FORCE_MAX_TURN = MOEL_RETURN_FORCE_MAX_TURN_RAW == null
  || String(MOEL_RETURN_FORCE_MAX_TURN_RAW).trim() === ''
  ? undefined
  : Number(MOEL_RETURN_FORCE_MAX_TURN_RAW);
// 无条件层里「要求未被减费」的那一档（排在更前）：`--moel-return-force-unbuffed-cards 10814110`
const MOEL_RETURN_FORCE_UNBUFFED_CARDS_RAW = arg('--moel-return-force-unbuffed-cards', null);
const MOEL_RETURN_FORCE_UNBUFFED_CARDS = MOEL_RETURN_FORCE_UNBUFFED_CARDS_RAW == null
  || String(MOEL_RETURN_FORCE_UNBUFFED_CARDS_RAW).trim() === ''
  ? undefined
  : String(MOEL_RETURN_FORCE_UNBUFFED_CARDS_RAW).split(',').map((s) => s.trim()).filter(Boolean);
// 塞牌**负保护名单**：`--moel-return-never-cards 10714120`
// ⇒ 这些 cardId 永远不许被塞回牌库（压过优先序表与无条件层，且不受窗口限制）。
// 动机：冰界鹿王既非疾驰也非虹吸，旧机制里恒 tier 0 而与其它 tier 0 的牌同分，
// 48 seed 实测 T7–T11 被误塞 4~5 局。
const MOEL_RETURN_NEVER_CARDS_RAW = arg('--moel-return-never-cards', null);
const MOEL_RETURN_NEVER_CARDS = MOEL_RETURN_NEVER_CARDS_RAW == null
  || String(MOEL_RETURN_NEVER_CARDS_RAW).trim() === ''
  ? undefined
  : String(MOEL_RETURN_NEVER_CARDS_RAW).split(',').map((s) => s.trim()).filter(Boolean);
const BOOST_X_CAP_RAW = arg('--boost-x-cap', undefined);
const BOOST_X_CAP = BOOST_X_CAP_RAW === undefined ? null : Number(BOOST_X_CAP_RAW);
if (BOOST_X_CAP_RAW !== undefined && (!Number.isFinite(BOOST_X_CAP) || BOOST_X_CAP < 0)) {
  process.stderr.write(`--boost-x-cap 必须是 ≥0 的数字（收到 ${BOOST_X_CAP_RAW}）\n`);
  process.exit(4);
}
/** 把上面三个增幅口径旋钮拼进任何一份 opts。 */
function withBoostOpts(o) {
  if (BOOST_LINEAR) o.boostLinear = true;
  if (BOOST_DEDUP) o.boostDedup = true;
  if (BOOST_DECAY !== null) o.boostCapDecay = BOOST_DECAY;
  if (BOOST_X_CAP !== null) o.boostXCap = BOOST_X_CAP;
  if (MY_HP_GAIN) o.myHpGain = true;
  if (END_TURN_NO_APPLY || DECK_END_TURN_NO_APPLY) o.endTurnNoApply = true;
  if (STEPS_OVERRIDE !== null) o.steps = STEPS_OVERRIDE;
  if (STOP_FOE) o.stopAtFoeTurn = 1;

  if (BOOST_EFFECT) o.boostEffectWeight = BOOST_EFFECT_W;
  return o;
}
// 「增幅留牌折价」：敌场每 1 点攻击力，把增幅留牌的价值按 1/(1+k·敌场攻) 打折。
// 0 = 关闭（默认，旧行为）。归因见 logs/tmp_idle_diag.txt 与 heuristic.js 里该键的注释。
const BOOST_THREAT_RAW = arg('--boost-threat-weight', undefined);
const BOOST_THREAT = BOOST_THREAT_RAW === undefined ? null : Number(BOOST_THREAT_RAW);
if (BOOST_THREAT_RAW !== undefined && (!Number.isFinite(BOOST_THREAT) || BOOST_THREAT < 0)) {
  process.stderr.write(`--boost-threat-weight 必须是 ≥0 的数字（收到 ${BOOST_THREAT_RAW}）\n`);
  process.exit(4);
}
// deep 臂超预算时的回退目标。`value` = 用该臂自己的叶值做 1-ply 打分（默认，R4 修复）；
// `heuristic` = 裸 Φ 打分，复现修复前的行为，用来单独度量「回退目标选错」值多少 pp；
// `rollout` = 回退到 A4 的 12 步贪心 rollout（当前最强单步策略），度量「穷举解不动时
// 至少拿最强近似」值多少 pp。见 R5/D 路线：穷举的收益只在树小的决策点，剩下那部分
// 决策的质量完全由回退目标决定。
const DEEP_FALLBACK = arg('--deep-fallback', 'value');
// deep 臂的单次决策节点预算。默认走 DEEP.nodeCap（800）；CLI 覆盖用于度量
// 「预算太紧导致回退率过高」值多少 pp（R5/D 路线的第一嫌疑）。
// A7 回合末局面枚举（turn-ends）的预算。默认 20000：tmp_ends_verify2 实测这一档
// exact 率 100%、p50 5 ms / p90 ~102 ms；低于它就开始截断，截断点会回落 A4。
const TE_NODE_CAP = (() => {
  const v = Number(arg('--te-node-cap', 'NaN'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 20000;
})();
// A7 首步保底预算。`walk` 的 abort 是全局开关、顶层按枚举顺序展开，所以**排在前的首步
// 先吃光 nodeCap**，手牌靠后的牌可能一次都没被搜到（这就是「出牌顺序有问题」的真身）。
// 实测 seed 20260201 g4 T6：默认 0 时首步打「优雅的虫风花」（连击0 抽0张，叶值 −18.12），
// 给首步保底 600 后同预算（20001 节点）改成「USE_EXTRA_PP → 离合有终」叶值 +60.97。
// g4 T7：0 → 爱意天使 49.24，600 → 操量的安纳提玛 68.66（= nodeCap 200000 全解最优）。
// 0 = 关闭（旧行为，逐位一致）。建议 600。
// A7 首步保底预算（`turn-ends.js` 的 `perFirstCap`）。默认 **600 已开启**。
// 8 seed 摊平的实测是 `0 → 82.15 / 600 → 81.34 / 2000 → 81.61`（见 STATUS §8.32⑥），
// 单 seed 的 +3.08pp 是噪声；选 600 是因为它同时**更快**（节点/次 904 vs 925、单步 43.5 vs 55.1 ms），
// 2000 的 +0.27pp 在 SE 1.15 之内、却慢 11%。传 `--te-per-first-cap 0` 可退回旧行为。
const TE_PER_FIRST_CAP = (() => {
  const v = Number(arg('--te-per-first-cap', '600'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;
})();
// 开 `perFirstCap` 时是否仍把「截断(inexact)」的搜索结果交给执行。
// 默认 0 = 遵循「inexact 一律回落 A4」的旧纪律；1 = 只回落「真异常」。
const TE_PF_NOFALLBACK = Number(arg('--te-pf-nofallback', 0)) === 1;
// A7 剪枝开关。剪枝已从「清场时禁过牌」改为「PP 预算账本」：过牌后若剩余 PP
// 凑不出最便宜的解场就剪，否则放行（过牌摸到更便宜解场手段的路必须留着）。
// 改后 tmp_ends_verify2：漏解 0/48、首步一致 48/48（旧规则是 2/48、45/48）。
// 但剪枝只省 ~12% 节点（去重才是真正的压缩来源，16~24×），默认仍 0。
const TE_PRUNE = Number(arg('--te-prune', 0)) === 1;
// A7 叶值的「对手反击折扣」。A4 的叶是「12 步贪心续线后」的局面（敌方场面已被我方
// 后续动作处理过），A7 的叶是**真终局**（敌方整个场面完整留到对手回合），同一折扣
// 在 A7 上系统性偏乐观：tmp_a7_vs_a4 实测 A7 终局值高出 46 分，但敌场攻多 1.83、
// 打出牌更少 —— 它是靠「少解场、囤手囤土」骗叶值。故 A7 默认给满权重 1.0。
const TE_THREAT = (() => {
  const v = Number(arg('--te-threat', 'NaN'));
  return Number.isFinite(v) && v >= 0 ? v : 1.0;
})();
// 终局专用罚项（默认 0 ⇒ 行为不变）。见 turn-ends.js 里 oppAtkW/wastePpW 的注释：
// opponentSwing 的折扣只能平移叶值，这两项才能改排序。
const TE_OPP_ATK = (() => {
  const v = Number(arg('--te-opp-atk', 'NaN'));
  return Number.isFinite(v) && v >= 0 ? v : 0;
})();
const TE_WASTE_PP = (() => {
  const v = Number(arg('--te-waste-pp', 'NaN'));
  return Number.isFinite(v) && v >= 0 ? v : 0;
})();
const TE_DRAW_CAP = (() => {
  const v = Number(arg('--te-draw-cap', 'NaN'));
  return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 2;
})();
// 【A7 叶值加法层】解场 / 斩杀 / 过牌 / 超进化 / 连击 / 突进保值。
// 语义见 src/decide/te-leaf.js 顶部注释。
//   --te-big-left     残留单位威胁罚分权重（解不掉就罚，罚量按威胁度）
//   --te-half-clear   「解一半」追加罚分（起点有威胁单位、现在还剩一部分）
//   --te-super-eff    我方「已超进化 + 带持续效果」单位的奖励
//   --te-draw-w       本回合净摸牌每张的分（手牌已够多时的档位）
//   --te-draw-low-w   本回合净摸牌每张的分（手牌不足时的档位）
//   --te-low-hand     「手牌不足」阈值（默认 5）
//   --te-combo-w      回合末连击数每点的奖励
//   --te-rush-keep-w  我方存活 1 攻突进/疾驰单位每个的奖励（妖精＝解场牌，不随便卖）
//   --te-face-w       本回合打掉敌方主战者生命的每点分（斩杀/抢脸）
//   --te-near-lethal  敌血压进斩杀线的固定奖励
//   --te-near-hp      斩杀线血量上限
//   威胁度旋钮：--te-min-threat / --te-persist-mul / --te-attack-mul / --te-lastwords-mul
//               --te-super-mul / --te-immune-mul / --te-scary-mul / --te-trash-mul
//               --te-high-atk-from / --te-high-atk-w
//
// 默认值 = 2026-11-23 三轮 A/B 选出的组合（8 seed × 60 局 vs39，`te` 71.46 = 基线 68.68 + 2.78）：
//   解场 1/8 把「大怪清率」80.6% → 97.0%（121 个真实局面，只多花 0.03 张牌），胜率 −0.58（噪声级）；
//   斩杀 2/50/8 单独 +1.91；过牌 1 单独 −0.48。
// **要复现 2026-11-23 之前的老口径（全 0、逐位等于旧 A7），加 `--te-leaf-off 1`。**
const TE_LEAF_OFF = arg('--te-leaf-off', '0') === '1' || process.env.TE_LEAF_OFF === '1';
const numArg = (name, dflt) => {
  const v = Number(arg(name, 'NaN'));
  return Number.isFinite(v) && v >= 0 ? v : dflt;
};
// 解场改版（2026-11-24）：不再按「health≥5 一刀切」，改成**按场面威胁度排序**。
//   威胁度 = (atk + 0.5*hp)
//            × 在场持续效果倍数（回合末 / 攻击时 / 谢幕曲三档）
//            × 已超进化倍数 × 威胁异能倍数 × 1攻杂鱼折扣
//            + 高攻加码（超过 high-atk-from 的部分）
//   低于 `--te-min-threat` 的单位不进罚分 ⇒ 杂鱼天然可以留、不多交。
//   新增 `--te-super-eff`：我方「已超进化 + 带持续效果」的单位奖励（鹿王超进化保一轮效果）。
const TE_BIG_LEFT = TE_LEAF_OFF ? 0 : numArg('--te-big-left', 1);
const TE_HALF_CLEAR = TE_LEAF_OFF ? 0 : numArg('--te-half-clear', 8);
const TE_SUPER_EFF = TE_LEAF_OFF ? 0 : numArg('--te-super-eff', 8);
const TE_MIN_THREAT = numArg('--te-min-threat', 6);
const TE_PERSIST_MUL = numArg('--te-persist-mul', 3);
const TE_ATTACK_MUL = numArg('--te-attack-mul', 1.5);
const TE_LASTWORDS_MUL = numArg('--te-lastwords-mul', 1.2);
const TE_SUPER_MUL = numArg('--te-super-mul', 1.5);
const TE_IMMUNE_MUL = numArg('--te-immune-mul', 0.3);
const TE_SCARY_MUL = numArg('--te-scary-mul', 1.5);
const TE_TRASH_MUL = numArg('--te-trash-mul', 0.35);
const TE_HIGH_ATK_FROM = numArg('--te-high-atk-from', 5);
const TE_HIGH_ATK_W = numArg('--te-high-atk-w', 1);
const TE_THREAT_CFG = {
  persistMul: TE_PERSIST_MUL,
  attackMul: TE_ATTACK_MUL,
  lastWordsMul: TE_LASTWORDS_MUL,
  superMul: TE_SUPER_MUL,
  immuneMul: TE_IMMUNE_MUL,
  scaryMul: TE_SCARY_MUL,
  trashMul: TE_TRASH_MUL,
  highAtkFrom: TE_HIGH_ATK_FROM,
  highAtkW: TE_HIGH_ATK_W,
  minThreat: TE_MIN_THREAT,
};
// 2026-11-26：`--te-draw-w` 的**符号反了**。它现在是「手牌已 ≥ low-hand 时每张摸牌的罚分」，
// 不再是安慰奖。用户口径「虫风花类的抽牌，手牌 5 张以上就不用；这局 3 费才抽 2，亏本」——
// 原来的 +1/张 让 A7 在手牌 7 张时照打「优雅的虫风花 10513310」（3 费抽 combo 张）。
// 实测（seed 20260201 局#4，nodeCap 20000）：1 → A7 赢 43 帧；6 → 赢 44 帧；
// 15 → 负 55 帧（罚过头，连该抽的也不抽，还会连带打乱 combo 门槛链）。
const TE_DRAW_W = TE_LEAF_OFF ? 0 : numArg('--te-draw-w', 6);
// 2026-11-25：过牌口径改成「本回合净摸牌数」并把权重分档。
//   `--te-draw-low-w` 手牌低于 `--te-low-hand` 时每张摸牌的分（用户口径「手牌小于 5 就要过牌」）
//   `--te-low-hand`   手牌不足的阈值
// 旧口径是「回合末手牌 − 起点手牌」，于是「出护符再启动摸牌」（神域的物证 90001210：
// 1 费摸 1 张然后消灭自己）净增恒为 0，A7 一整局都不会启动它。
// 现行口径是**牌库实际减少量**（`src/decide/te-leaf.js` ③），实测 4 → 10 时
// A7 的配对差从 −0.98 翻到 +0.86（8 seed × 60 局，deck 142 vs 39，nodeCap 20000）。
const TE_DRAW_LOW_W = TE_LEAF_OFF ? 0 : numArg('--te-draw-low-w', 10);
const TE_LOW_HAND = TE_LEAF_OFF ? 0 : numArg('--te-low-hand', 5);
// ㉝ 「神域的物证」`90001210` 的补位奖励（见 `te-defaults.mjs` / `te-leaf.js` ③）。
// 它的启动抽牌**不缩牌库**（`deckCutTotal` 恒 0、净增手牌 = 0），③ 的低手牌档
// 奖励完全看不见它 ⇒ 手牌不足时手里每压着一张就白压一张。
const TE_EVIDENCE_HOLD_PENALTY = TE_LEAF_OFF ? 0 : numArg('--te-evidence-hold-penalty', 2.5);
// 2026-11-25：回合末连击数每点的分。`positionValue` 对 `counters.combo` 零计价，
// A7 因此「能连击但没打」。
const TE_COMBO_W = TE_LEAF_OFF ? 0 : numArg('--te-combo-w', 3);
// 2026-12-04：连击**门槛兑现**（牌序）。⑤ `--te-combo-w` 只数「本回合打了几张」，
// 对**顺序**完全不敏感：同样打 3 张，门槛牌落在第 1 张还是第 3 张，回合末 combo 都是 3、
// 残局一模一样 ⇒ 叶值打平 ⇒ DFS 先展开的那个赢（= 手牌原序先打）。
// 实测 deck 142 的门槛牌 84% 打在第 1 张、A7 真触发 0/45（`logs/tmp_comboover_v4.txt`）。
// 打开后叶值读第二参 `path`（`turn-ends.js` 的 `walk` 本来就在维护 `moves`），
// 数 PLAY_CARD 的 1-based 序号与门槛 need 比，触发就加 `--te-combo-gate-w` 分。
// **只奖触发、不罚白板**：白板门槛牌该不该打由 Φ 的牌面价值决定，叶值不再插一脚。
// 默认 18（§8.34）：搜索去重 key 补上 `gateFire` 后口径修正，8 seed 83.22% vs 81.34%。
// 传 0 可回到「叶值不看牌序」的旧口径（A/B 必须成对跑）。
const TE_COMBO_GATE_W = TE_LEAF_OFF ? 0 : numArg('--te-combo-gate-w', 18);
// ③ 过牌罚的「引擎抽牌」豁免开关：默认 1（开启，与当前基线同口径）。
// 置 0 ⇒ 回到「本回合所有过牌一律按 drawW 罚」的旧口径，只用于归因 A/B。
const TE_ENGINE_DRAW_EXEMPT = TE_LEAF_OFF ? 0 : numArg('--te-engine-draw-exempt', 1);
// ⑧ 的门槛查表器：惰性建（`cards` 在 L1556 才就绪，而本行更早；只有权重 > 0 时才真去建）。
const TE_COMBO_NEED_OF = (() => {
  let fn = null;
  return (cardId) => {
    if (!fn) fn = makeComboNeedOf(cards);
    return fn(cardId);
  };
})();
// 入场曲额外连击加值查表器（例如安娜提玛 10714110 给 +1 连击），与 `te-leaf.js` ⑧ 对齐。
const TE_COMBO_BONUS_OF = (() => {
  let fn = null;
  return (cardId) => {
    if (!fn) fn = makeComboBonusOf(cards);
    return fn(cardId);
  };
})();
// 2026-11-25：我方存活 1 攻突进/疾驰单位（妖精 90011110）每个的分。
// 用户口径「妖精是突进，是解场牌，不随便卖」。权重需压过 1 点脸伤（= face-w 2）。
const TE_RUSH_KEEP_W = TE_LEAF_OFF ? 0 : numArg('--te-rush-keep-w', 4);
// 2026-11-26：进化点计价（新用户反馈三条）。
//   `--te-evolve-waste-w` 本回合进化了但没换来留存收益（无「已进化 + 持续效果」单位、
//     纹章也没多）的罚分。用户口径「t4 进化天使，但没有需要解场，浪费一个进化点。t5 同样」。
//     必须压过「进化 +2/+2 身材」在 base valueFn 里白拿的分（5 压不过，A7 照样进化天使；
//     12 之后 T4 改成三张牌出完、进化点留 2），又要明显小于解场收益（鹿王单只威胁 22.5），
//     否则「为解场而进化」会被一起压掉。
//   `--te-emblem-w` 我方每枚未过期纹章的分。安纳提玛（10714110）的 `onEvolve.emblemGain`
//     是它进化的**唯一**理由，叶面不认纹章就等于让 A7 永远想不起来进化它。
const TE_EVOLVE_WASTE_W = TE_LEAF_OFF ? 0 : numArg('--te-evolve-waste-w', 12);
const TE_EMBLEM_W = TE_LEAF_OFF ? 0 : numArg('--te-emblem-w', 14);
// ⑭-b 纹章当回合触发纯正向奖励（带回合末连击门槛且本回合 combo 达标 ⇒ 奖励）
const TE_EMBLEM_TRIG_W = TE_LEAF_OFF ? 0 : numArg('--te-emblem-trig-w', 32);
// 2026-11-26：后手额外 PP 保值。用户口径「如果是后手，第二个额外 PP 尽量保留」。
//   规则侧 `ruleset.extraPp = { side:'second', totalUses:2, refreshAtOwnTurn:6 }`。
const TE_EXTRA_PP_KEEP_W = TE_LEAF_OFF ? 0 : numArg('--te-extra-pp-keep-w', 3);
const TE_EXTRA_PP_TOTAL = numArg('--te-extra-pp-total', 2);
const TE_EXTRA_PP_KEEP_TURN = numArg('--te-extra-pp-keep-turn', 6);
const TE_EXTRA_PP_EARLY_W = TE_LEAF_OFF ? 0 : numArg('--te-extra-pp-early-w', 12);
// ⑧-c 手握安娜提玛时在 T4 前烧掉额外 PP 的追加罚分（12+28=40 压过 T3 连击门槛诱惑）
const TE_EXTRA_PP_EARLY_ANA_W = TE_LEAF_OFF ? 0 : numArg('--te-extra-pp-early-ana-w', 28);
// ⑯ 进化前 1 回合握安娜留 ≤1 费弹药奖；⑰ 纹章防过冲省弹药罚
const TE_ANA_HOLD_CHEAP_W = TE_LEAF_OFF ? 0 : numArg('--te-ana-hold-cheap-w', 18);
const TE_EMBLEM_OVER_COMBO_W = TE_LEAF_OFF ? 0 : numArg('--te-emblem-over-combo-w', 6);
// ⑱-⑳ 土法专有项（默认 0 关；跑土法卡组时由 teProfileForDeck 自动激活，命令行显式覆盖优先）
const TE_WASTE_SPELL_W = TE_LEAF_OFF ? 0 : numArg('--te-waste-spell-w', 0);
const TE_SIGIL_RESERVE_W = TE_LEAF_OFF ? 0 : numArg('--te-sigil-reserve-w', 0);
const TE_ACTIVATE_ORDER_W = TE_LEAF_OFF ? 0 : numArg('--te-activate-order-w', 0);
// ⑧-b 的「早」以哪个回合为界：缺省沿用 `extraPpKeepTurn`（6），但用户口径是「留到 4t」，
//   所以未显式给 `--te-extra-pp-early-until` 时取 min(4, keepTurn)。
const TE_EXTRA_PP_EARLY_UNTIL = (() => {
  const v = Number(arg('--te-extra-pp-early-until', 'NaN'));
  if (Number.isFinite(v) && v > 0) return Math.trunc(v);
  return Math.min(4, TE_EXTRA_PP_KEEP_TURN || 4);
})();
// ⑬（2026-12）「没斩杀就必须清场」。用户口径（对着 g7/T6 输局）：「没有斩杀却不清场，
//   t6 用额外 pp 直接下赛德斯。」根因是 ① 只看**单只**威胁度且门槛 `minThreat=6`：
//   4/2 ⇒ 5、2/2 ⇒ 3、1/1 ⇒ ≈0.5，三只**全部进不了罚分** ⇒ 清场的叶面收益恰好 0；
//   而铺一只 7/7 在 Φ 里是几十点正收益 ⇒ A7 必然选择「下赛德斯、留场」。
//   本项改用**总场攻 vs 我血量**判致命性，命中就按残留攻击力罚。
//   §8.45 定档：8 seed `6` ⇒ 84.00（+0.19）/ `12` ⇒ 84.60（+0.79）；与 ⑧-b 3 叠乘 ⇒ 84.85（+1.04）
//   ⇒ 默认 **12**。
const TE_MUST_CLEAR_W = TE_LEAF_OFF ? 0 : numArg('--te-must-clear-w', 12);
// 致命判据：`foeBoardAtk * mul >= myHp`。缺省 2 = 与 `turn-ends.js` 的 `mustClear` 同口径
//   （场攻 ≥ 半血即可算「必须解」）；1 = 只有当场攻直接够斩杀时才罚。
const TE_MUST_CLEAR_HP_MUL = numArg('--te-must-clear-hp-mul', 2);
// ⑭（2026-12）「有纹章后，打 3 连击，优先级只排在斩杀后面」。用户口径原文照录。
//   口径更硬的一版（§8.45 查证）：deck 142 能拿到的两个纹章（`冰界鹿王` / `操量的安纳提玛·
//   达斯特迪兹`）在 `data/emblems.json` 里都是 **【吟唱_3】+ 回合结束时【连击_3】**——
//   回合末 `combo < 3` ⇒ 吟唱照减、效果不发生，纹章白掉。A4（`rollout.js` L1291/L2257）
//   早就在投影里实现这条门控，A7 一直完全盲。
//   §8.45 剂量：`10` ⇒ 83.17（−0.64）/ `12`（缺口按终点手牌数截断）⇒ 83.37（−0.44），
//   都在噪声内但方向为负 ⇒ 默认 **0（关）**，旋钮保留，要按策略意图强制就显式传 `--te-emblem-combo-w`。
const TE_EMBLEM_COMBO_W = TE_LEAF_OFF ? 0 : numArg('--te-emblem-combo-w', 0);
const TE_EMBLEM_COMBO_NEED = numArg('--te-emblem-combo-need', 3);
// ⑮（2026-12）「尽早进化安娜提玛」。用户口径原文：「尽早进化安娜提玛（如果手上没有就尽量过牌）」，
//   且属四条硬约束之一。实测缺口（seed 20260206 局#7 后手 T4）：PP 4 点花成
//   `大游戏世界(1)+发芽组员(1)+根延潜伏者(2)`，安娜提玛 4 费留手，`进化[2]` 进化了根延潜伏者。
//   判据 = 终点手牌里安娜提玛还在（PP 不够时为常数罚，不改排序），回合上限 `--te-ana-until-turn`。
const TE_ANA_PLAY_W = TE_LEAF_OFF ? 0 : numArg('--te-ana-play-w', 0);
const TE_ANA_CARD_ID = numArg('--te-ana-card-id', 10714110);
const TE_ANA_UNTIL_TURN = numArg('--te-ana-until-turn', 5);
// ⑮-b（2026-12）「进化回合当回合把安娜提玛进化掉」。⑮ 的叶面罚项两档全负（§8.45），
//   因为「终点手牌还有安娜提玛」在 T1–T3 也成立（常数项），T4/T5 又把「已打出未进化」一起罚。
//   ⑮-b 只在**进化回合当回合**、且 `root.anaInHand`（起点手上真有）时计价，且对称：
//   终点场上有已进化的安娜提玛 ⇒ 奖 `--te-ana-evo-w`，没有 ⇒ 罚同额（净差 2W）。
const TE_ANA_EVO_W = TE_LEAF_OFF ? 0 : numArg('--te-ana-evo-w', 0);
// 诊断：A7（`te` 系臂）实际提交 `USE_EXTRA_PP` 的次数。⑧ `extraPpKeepW` 与 ⑧-b
// `extraPpEarlyW` 都是**事后罚**——只有 A7 真的选了 USE_EXTRA_PP，叶项才可能触发。
// 这个计数恒 0 ⇒ 那两个旋钮结构性不可能生效（不是「生效了但没改变决策」）。
// 2026-11-28：`--te-extra-pp-early-w 8` 在 alternate 与 `--seat-split 1` 两套口径上
// 都逐位不变，正是靠这个计数来分清「A7 不烧 PP」和「叶项没接上」。
let TE_EXTRA_PP_USED = 0;
// 2026-11-27（⑨/⑩）：进化**目标质量** + 对手回血画像。
//   用户口径：「进化尽量交给有进化，超进化效果，疾驰的随从。如果对手回血多，
//   疾驰随从就不优先进化。之后会添加更多卡组，根据对手出卡判断是否有回血。」
//
//   ⑦（`--te-evolve-waste-w`）判的是「这一次进化有没有换来留下来的东西」，对**目标是哪只**
//   完全不敏感；而 deck 142 里 `操量的安纳提玛·达斯特迪兹`（`onEvolve` 换纹章）、
//   `烟管的罪人·曲千代`（疾驰 + `onSuperEvolve`）、`虫风花·魅禄`（进化时再发动入场曲）
//   的收益全是**触发式**的，结算完就没了，`hasPersistentEffect` 看不见它们 —— 于是
//   「进化安纳提玛」和「进化 1/1 白板莫埃尔」在 ⑦ 眼里几乎等价。
//   ⑨ 按 `evolve-target.js` 给的质量分奖励；⑩ 在对手已露出的回血足够多时把
//   「疾驰/突进」这一项清零（回血多 ⇒ 疾驰的一次性伤害被奶回来，不如换成触发式收益）。
//   **默认 0 ⇒ 与历史口径逐位一致**（改前改后必须成对跑）。
const TE_EVOLVE_TARGET_W = TE_LEAF_OFF ? 0 : numArg('--te-evolve-target-w', 3);
// ⑩ 的阈值：`foeHealScore` 累加值达到它就算「对手回血多」。缺省 2 ≈ 「已露出两次回血」。
const TE_FOE_HEAL_PIVOT = TE_LEAF_OFF ? 0 : numArg('--te-foe-heal-pivot', 2);
// 「卡名 → 主战者回血权重」表：惰性建（`cards` 在更晚才就绪，且只有 ⑨ 开着时才值得扫卡表）。
const TE_FOE_HEAL_NAMES = (() => {
  let m = null;
  return () => {
    if (!m) m = makeLeaderHealNames(cards);
    return m;
  };
})();
const TE_FACE_W = TE_LEAF_OFF ? 0 : numArg('--te-face-w', 2);
// 原「进化回合前不抢血」已移除（目的仅为不无视敌方场面强行抢血，由威胁度解场 + T5 承担）；
// 默认恢复为 1（不强行在进化前归零 faceW），保留命令行旋钮向后兼容。
const TE_FACE_PRE_EVO_MUL = TE_LEAF_OFF ? 1 : numArg('--te-face-pre-evo-mul', 1);
const TE_NEAR_LETHAL = TE_LEAF_OFF ? 0 : numArg('--te-near-lethal', 50);
const TE_NEAR_HP = (() => {
  if (TE_LEAF_OFF) return 0;
  const v = Number(arg('--te-near-hp', 'NaN'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : 8;
})();
const DEEP_NODE_CAP = (() => {
  const v = Number(arg('--deep-node-cap', 'NaN'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;
})();
// D 路线的束参数（只对 kind: 'beam' 的臂生效）。
const BEAM_WIDTH = (() => {
  const v = Number(arg('--beam-width', 'NaN'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;
})();
const BEAM_DEPTH = (() => {
  const v = Number(arg('--beam-depth', 'NaN'));
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : null;
})();
// 我方血量项符号对照实验：默认关闭（= `- myHp * selfDamage`，历史口径）。
// 打开后 positionValue 变成 `+ myHp * selfDamage`，即「HP 越高分越高」。
// 证据与推理见 heuristic.js 里该键的注释与 logs/tmp_endturn_diag.txt。
const MY_HP_GAIN = process.argv.includes('--my-hp-gain');
// 「收手不模拟」：END_TURN 候选不 apply、不 rollout，叶值取「我方收手那一刻」。
// 默认关（= 历史行为，END_TURN 会跨进对手回合由我方白拿一回合）。见 rollout.js 注释。
// 卡组顶层 `phiEndTurnNoApply: true` 也会打开它（见下方 DECK_END_TURN_NO_APPLY）——
// 因为全池 phi 都是在旧口径下调出来的，这个修正必须能按卡组隔离上线。
const END_TURN_NO_APPLY = process.argv.includes('--end-turn-no-apply');
// 「增幅按效果兑现」口径：手牌增幅牌只按此刻能兑现的收益计价（伤害型要有可击杀目标、
// 资源型留牌不计价、减费型按已省下的费）。见 heuristic.js 的 boostEffectValue。
const BOOST_EFFECT = process.argv.includes('--boost-effect');
const BOOST_EFFECT_W = (() => {
  const i = process.argv.indexOf('--boost-effect-weight');
  const v = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(v) ? v : 0.5;
})();

for (const [nm, v] of [['--games', GAMES], ['--k', K], ['--max-turns', MAX_TURNS]]) {
  if (!Number.isInteger(v) || v <= 0) {
    process.stderr.write(`${nm} 必须是正整数（收到 ${arg(nm, '')}）\n`);
    process.exit(4);
  }
}
if (SEED_LIST.length === 0) {
  process.stderr.write('--seeds 至少要一个整数种子\n');
  process.exit(4);
}
if (!['value', 'heuristic', 'rollout'].includes(DEEP_FALLBACK)) {
  process.stderr.write(`--deep-fallback 只能是 value|heuristic|rollout（收到 ${DEEP_FALLBACK}）\n`);
  process.exit(4);
}
for (const [tag, list] of [['--arms', ARM_NAMES], ['--opp', [OPP_NAME]]]) {
  const bad = list.filter((a) => !ARMS[a]);
  if (bad.length) {
    process.stderr.write(`未知 ${tag} ${bad.join(',')}（可选 ${Object.keys(ARMS).join('|')}）\n`);
    process.exit(4);
  }
}

const t0 = performance.now();
const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardIdx = buildCardIndex(cards.cards);
const pool = deckLib.decks.slice();
if (DECK_INDEX < 0 || DECK_INDEX >= pool.length) {
  process.stderr.write(`--deck-index ${DECK_INDEX} 越界（全池 ${pool.length} 套）\n`);
  process.exit(4);
}
const deck = pool[DECK_INDEX];
// 对手卡组（--opp-deck）。校验放在 pool 加载之后，这样报错信息能给出合法区间。
const OPP_DECK_INDEX = (() => {
  if (!OPP_DECK_RAW) return -1;
  const n = Number(OPP_DECK_RAW);
  if (!Number.isInteger(n) || n < 0 || n >= pool.length) {
    process.stderr.write(`--opp-deck ${OPP_DECK_RAW} 非法（需 0..${pool.length - 1} 的整数）\n`);
    process.exit(4);
  }
  return n;
})();
const oppDeck = OPP_DECK_INDEX >= 0 ? pool[OPP_DECK_INDEX] : deck;
if (OPP_DECK_INDEX >= 0) {
  const tot = (oppDeck?.cards ?? []).reduce((s, c) => s + (c.count || 0), 0);
  if (tot !== 40) {
    process.stderr.write(`[警告] 对手卡组 ${OPP_DECK_INDEX} 共 ${tot} 张（非 40），结果不可比\n`);
  }
}
const DECK_POOL = OPP_DECK_INDEX >= 0 ? [deck, oppDeck] : [deck];
const DECK_MODE = OPP_DECK_INDEX >= 0 ? 'vsPool' : 'mirror';
// 卡组 key 牌 → Φ 的 D 段两维（x.keyInHand / x.keyReady）。必须与采集/训练同口径，
// 否则 V 的输入分布错位（这两维训练时非零、推理时恒 0，权重就白学了）。
// `--phi-key-cards a,b,c` 覆盖卡组自带名单（逗号分隔的卡 id）。留空 = 沿用卡组。
// 为什么需要：Φ 的 D 段两维（x.keyInHand / x.keyReady）在 V 表里是第二、第三大权重，
// 而「哪些牌算关键牌」这份名单一直是手填、没做过对照实验——没有这个开关就只能改
// deck JSON 串行跑，四组名单要占四次独立运行。
const KEY_CARDS_OVERRIDE = String(arg('--phi-key-cards', '') || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s !== '');
const KEY_CARDS = KEY_CARDS_OVERRIDE.length ? KEY_CARDS_OVERRIDE : resolvePhiKeyCards(deck);
// 卡组推荐的混合系数（见文件上方 MIX_LAMBDA 注释）。命令行没显式给才生效。
if (MIX_LAMBDA_ARG === '') {
  const deckLam = Number(deck?.phiMixLambda);
  if (Number.isFinite(deckLam) && deckLam > 0) MIX_LAMBDA = deckLam;
}
// 卡组自带的「收手不模拟」开关（见 deck-phi.js 的 deckEndTurnNoApply）。与命令行的
// --end-turn-no-apply 是 OR 关系：命令行只管本次进程，卡组键管这套牌的部署口径。
const DECK_END_TURN_NO_APPLY = deckEndTurnNoApply(deck);
// 卡组自带的动作层旋钮（见 deck-phi.js 的 resolveActionTuning / rollout.js 的 deck129 注释）。
// 命令行显式值覆盖它，所以 A/B 仍然可以逐项改。
const DECK_TUNING = resolveActionTuning(deck);
// `--emblem-combo-bias`：显式覆盖（含用 0 关掉卡组自带的 dose）。缺省 ⇒ 用卡组值。
const EMBLEM_COMBO_BIAS_RAW = arg('--emblem-combo-bias', null);
const EMBLEM_COMBO_BIAS = EMBLEM_COMBO_BIAS_RAW == null || String(EMBLEM_COMBO_BIAS_RAW).trim() === ''
  ? undefined
  : Number(EMBLEM_COMBO_BIAS_RAW);

/** deep 臂的运行统计（每个 runCell 重置）。R4 的验收指标全在这里。 */
const deepStat = { calls: 0, aborted: 0, nodes: 0, depth: 0, ms: 0 };
/** A7 turn-ends 臂的运行统计（每个 runCell 重置）。 */
const teStat = { calls: 0, fallback: 0, inexact: 0, nodes: 0, ends: 0, ms: 0 };
// 「A6 到底被谁卡住」的 opt-in 诊断（--deep-diag 1）：按**决策时刻剩余 PP** 分组
// 统计 solveTurn 的深度/节点/超预算率，并把首步分支数一起记下来。
// 动机：`deepStat.depth` 是全回合所有决策点的平均，而本 bench 每提交一个动作就
// 决策一次——同一回合里 PP 从满到空，后段决策本来就只剩 1~2 层可展开。平均值因此
// 天然被后段拉低，不能直接读成「搜索只看了 2 层」。
const DEEP_DIAG = Number(arg('--deep-diag', 0)) >= 1;
const deepHist = new Map(); // resource -> { calls, aborted, nodes, depth, branch }
// --deep-diag 2：额外对「高 PP 决策点」做一次大预算纯计数搜索，量出**真实**树规模。
// 为什么必须用 valueFn=()=>0：solveTurn 对每个节点都算一次叶值，Φ+λV 约 0.1 ms/节点，
// 20 万节点会把测量本身变成几十秒；这里只要节点数，不要值。
const DEEP_SAMPLE = Number(arg('--deep-diag', 0)) >= 2 ? Math.max(1, Math.trunc(Number(arg('--deep-sample', 40)))) : 0;
const deepSamples = [];

/** PLAN 臂的运行时统计（`--arms pc` 时才有意义，其它臂恒为 0）。 */
const planStat = { calls: 0, ms: 0, nodes: 0, orderBad: 0, fallback: 0, err: 0, lastErr: null };

/** 臂 → 决策函数 (state, acts) → 动作 index。 */
function deciderFor(name) {
  const arm = ARMS[name];
  // P0：生产 opts 口径。必须**在**下面那套 opts 组装之前 return —— 本臂存在的意义
  // 就是绕开 bench 自己的组装逻辑，否则测的还是 bench 而不是 deploy.js。
  if (arm.deploy) {
    const { model, path } = loadDeployModel(DECK_INDEX);
    process.stdout.write(`  [P0] deploy 用的 V 表 ${path}\n`);
    const dopts = buildDeployOpts(deck, model, {
      lambda: arm.mixLambda ?? MIX_LAMBDA,
      steps: arm.steps,
    });
    return (state) => {
      const r = pickDeployAction(state, ruleset, dopts);
      return r ? r.index : 0;
    };
  }
  const tableOf = () => {
    if (arm.table === 'base') return VALUE;
    if (arm.table === 'tuned') return TUNED_VALUE;
    if (arm.table === 'phi') return resolvePhi(deck);
    return null; // 不传 = 走 positionValue 的默认 VALUE，与既有基线完全一致
  };
  const baseW = tableOf();
  // --boost-weight 覆盖（默认不生效）：只改这一维，其余权重原样保留。
  // 必须复制而不是就地改：resolvePhi 可能返回共享表，就地改会污染同进程其它臂。
  let w = baseW && BW !== null ? { ...baseW, boostWeight: BW } : baseW;
  // --sigil-weight 覆盖（默认不生效）：同上，必须复制，否则会污染共享的 Φ 表。
  if (w && SW !== null) w = { ...w, sigilWeight: SW };
  // --waste-penalty 覆盖（默认不生效）：同上，复制后改单键。
  if (w && WP !== null) w = { ...w, wastePenalty: WP };
  // --emblem-weight 覆盖（默认不生效）：纹章静态计价，见 heuristic.js 的 VALUE.emblemWeight。
  if (w && EW !== null) w = { ...w, emblemWeight: EW };
  // --opp-maxhp-weight 覆盖（默认不生效）：同上，复制后改单键。
  // 必须复制：resolvePhi 返回的是新表，但同一 deck 的其它臂共享 baseW 引用，
  // 就地赋值会污染同进程的其它臂（踩过这个坑，见 L484 注释）。
  if (w && OPP_MAXHP_W !== null) w = { ...w, oppMaxHpWeight: OPP_MAXHP_W };
  // 敌方小随从容忍（见 heuristic.js 的 VALUE.oppTolerate*）。必须并进 weights 而不是
  // opts 顶层：ensembleValue 的多表分支只透传 { weights, keywords }，顶层键会被丢弃。
  if (w && arm.oppTol) {
    w = {
      ...w,
      oppTolerateAtk: Number(arm.oppTol.atk ?? 0) || 0,
      oppTolerateAtkAfter: Number(arm.oppTol.atkAfter ?? 0) || 0,
      oppTolerateCountAfter: Number(arm.oppTol.countAfter ?? 0) || 0,
    };
  }
  // --early-face-until / --early-face-scale 覆盖（默认不生效）：同上，复制后改键。
  if (w && EARLY_FACE_UNTIL !== null) w = { ...w, earlyFaceUntil: EARLY_FACE_UNTIL };
  if (w && EARLY_FACE_SCALE !== null) w = { ...w, earlyFaceScale: EARLY_FACE_SCALE };
if (w && FACE_FLOOR_AT !== 0) w = { ...w, faceFloorAt: FACE_FLOOR_AT };
if (w && FACE_FLOOR_SCALE !== null) w = { ...w, faceFloorScale: FACE_FLOOR_SCALE };
  // 同上，但走 arm 字段（一个 run 内多臂并行比较用；CLI 版是全局的，一 run 只能一个值）。
  // 默认全 null ⇒ 不加任何键 ⇒ 既有基线逐位不变。
  if (w && Number.isFinite(arm.earlyFaceUntil)) w = { ...w, earlyFaceUntil: arm.earlyFaceUntil };
  if (w && Number.isFinite(arm.earlyFaceScale)) w = { ...w, earlyFaceScale: arm.earlyFaceScale };
  if (w && Number.isFinite(arm.faceFloorAt)) w = { ...w, faceFloorAt: arm.faceFloorAt };
  if (w && Number.isFinite(arm.faceFloorScale)) w = { ...w, faceFloorScale: arm.faceFloorScale };
  // 【进化回合前的攻击力交换净值】必须并进 weights：`heuristic.scoreAction` 用
  // `weightsOf(opts) = opts.weights ?? VALUE` 取 W，顶层键在这里读不到。
  // 这一项只作用于单步 `scoreAction`（rolloutTo 内部 12 步的每步选点），不在叶值里，
  // 所以不会被 `ensembleValue` 的 `tables[i]` 覆盖掉——与 L963 那两条是相反的情况。
  if (w && Number.isFinite(arm.earlyAtkTradeWeight)) {
    w = { ...w, earlyAtkTradeWeight: arm.earlyAtkTradeWeight };
  }
  // --boost-effect：改用「增幅按效果实时兑现」口径，并停用历史的计数器口径。
  // 必须把 boostWeight 归 0，否则两套口径会叠加，测出来的东西没法归因。
  if (BOOST_EFFECT && w) w.boostWeight = 0;
  // keywords 必须显式带上：A4 的既有基线就是在带 KEYWORD_VALUE 的口径下测的，
  // 漏掉它等于换了一张表，数字没法跟历史对照。
  const opts = { keywords: KEYWORD_VALUE };
  if (IDLE_PENALTY > 0) opts.idlePenalty = IDLE_PENALTY;
  if (w) opts.weights = w;
  // deck 129 的两个卡组特征项。必须放 opts **顶层**，不能塞进 opts.weights：
  // rollout 的 ensembleValue（rollout.js L407-411）会用 tables[i] 整个覆盖 weights，
  // 塞进 weights 的键在叶值里会被无声丢掉——实测 5/10/20/40 给出逐位相同的胜率，
  // 就是踩了这个坑。positionValue 侧按 `opts.x ?? W.x` 取值（与 oppBoardAtkPenalty
  // 同一套模式），所以顶层能生效，deck json 的 phi 块走 W 也能生效。
  if (EVIDW !== null) opts.evidenceWeight = EVIDW;
  if (COLLABW !== null) opts.collabWeight = COLLABW;
  if (TWO_PLY !== null) opts.twoPlyUnlock = TWO_PLY === 1;
  if (BOOST_THREAT !== null) opts.boostThreatWeight = BOOST_THREAT;
  withBoostOpts(opts);
  if (arm.steps && STEPS_OVERRIDE === null) opts.steps = arm.steps;
  // 叶值「敌方场面残留」罚项，默认 0 ⇒ 逐位不变。见 rollout.js 里 oppAtkW 注释。
  if (OPP_ATK_PENALTY !== null) opts.oppBoardAtkPenalty = OPP_ATK_PENALTY;
  // 斩杀模式不再往 opts 里塞任何东西：它是 decider 层「换一套搜索」的分支，
  // 不是 rollout 的评分参数（试过用 lethalMode 拉长 steps，实测逐位不变——
  // rolloutTo 遇到 END_TURN 就停，12 步早就把整回合走完了）。
  if (arm.stopAtFoeTurn) opts.stopAtFoeTurn = 1;
  // 跨回合 rollout（方向 2）：`--cross-turns N` 或臂里的 `crossTurns`。
  // 遇 END_TURN 真的应用（纹章 countdown 递减、回合末结算真的跑），再合成我方下一
  // 回合起点继续走 —— 这是唯一能把「下回合还能不能再触发一次纹章」带进搜索的改法。
  const ctN = Number.isFinite(arm.crossTurns) ? arm.crossTurns : CROSS_TURNS;
  if (ctN > 0) opts.crossTurns = ctN;
  if (Number.isFinite(arm.evolveBias)) opts.evolveBias = arm.evolveBias;
  // 连击兑现两件套（默认全 0 ⇒ 逐位不变）。见 rollout.js 里 `comboCrossBias` /
  // `comboFiredBias` 的注释：必须**两层同时开**才有效果 ——
  //   · `innerComboBias` 只让 12 步前瞻内部走出「安娜 → 发芽」，候选排序照旧按叶值；
  //   · `comboFiredBias` 才让「兑现过的叶面」在候选之间占优。
  // 单开前者：路线对了但没选中它；单开后者：会选成「发芽 → 安娜」，顺序反了、
  // 发芽在 combo 1 就被打掉，门槛根本没触发（实测 seed 20307615 的 t5 两者相差 5.0 分）。
  if (Number.isFinite(arm.innerComboBias)) opts.innerComboBias = arm.innerComboBias;
  if (Number.isFinite(arm.comboPayoffBias)) opts.comboPayoffBias = arm.comboPayoffBias;
  if (Number.isFinite(arm.comboFiredBias)) opts.comboFiredBias = arm.comboFiredBias;
  if (Number.isFinite(arm.emblemComboBias)) opts.emblemComboBias = arm.emblemComboBias;
  // 致死地平线（rollout.js 的 `deathHorizonN` / `deathHorizonBoost`）：
  // 只在「我方血量 ≤ 对手场攻 × N」时把 threatWeight 放大，半径外逐位不变。
  if (Number.isFinite(arm.deathHorizon)) opts.deathHorizon = arm.deathHorizon;
  if (Number.isFinite(arm.deathHorizonBoost)) opts.deathHorizonBoost = arm.deathHorizonBoost;
  // 目标选择 / 白送 / 濒死解场（rollout.js 的 `threatTargetBias` / `futileBarrierPenalty` /
  // `mustClearBias`）。三个都是动作层旋钮，且必须同时出现在 deck-phi.js 的
  // `ACTION_TUNING_NUM` 白名单里，否则卡组 JSON 里的值会被静默丢弃。
  if (Number.isFinite(arm.threatTargetBias)) opts.threatTargetBias = arm.threatTargetBias;
  if (Number.isFinite(arm.futileBarrierPenalty)) opts.futileBarrierPenalty = arm.futileBarrierPenalty;
  if (Number.isFinite(arm.mustClearBias)) opts.mustClearBias = arm.mustClearBias;
  // 可解性门控（rollout.js 的 `reachDamageUpperBound` + `resolveThreatTargets`）：
  // 在**决策点**算「本回合最多能对它打出多少伤害」，据此把敌方大怪分成两类：
  //   解得掉的 ⇒ 本回合每个决策点都必须「朝它动手」，否则按 `unresolvedThreatPenalty`
  //              乘以它的威胁度罚分；只罚「没动手」，不罚「没打死」——叶面由弱续手
  //              生成，用它判击杀会把「打了但续手没跟完」罚得比「完全不动」还重。
  //   解不掉的 ⇒ 只罚「碰了但没解掉」（`halfResolvedThreatPenalty`），不动则不罚，
  //              即用户那句「解不掉就解其他的、或者空过、或者出随从别送」。
  if (Number.isFinite(arm.resolveThreatMin)) opts.resolveThreatMin = arm.resolveThreatMin;
  if (Number.isFinite(arm.unresolvedThreatPenalty)) opts.unresolvedThreatPenalty = arm.unresolvedThreatPenalty;
  if (Number.isFinite(arm.halfResolvedThreatPenalty)) opts.halfResolvedThreatPenalty = arm.halfResolvedThreatPenalty;
  // 回合末投影（rollout.js 的 `projectTurnEndState`）：叶面判威胁前先把「回合末结算」补上。
  // rollout 的叶面常停在回合中间（内部贪心步数用尽），此时「自己的回合结束时」的时点效果
  // （冰界鹿王的分配伤害）还没结算，对手场面是满的 ⇒ `opponentSwing` 判必死 ⇒ 整个候选吃 −1000
  // ⇒「出鹿王解场」永远输给「找个守护硬挡」。默认 0 = 逐位不变。
  if (Number.isFinite(arm.turnEndSwing)) opts.turnEndSwing = arm.turnEndSwing;
  // CLI `--emblem-combo-bias`：卡组 JSON 现在自带 50（`actionTuning.emblemComboBias`），
  // 想 A/B 出「关掉它」的对照组就必须能从命令行把它压回 0 —— 而 0 是个合法值，
  // 不能用「非零才生效」那套约定，否则永远测不了对照。所以用 RAW 形式区分「没传」。
  if (EMBLEM_COMBO_BIAS !== undefined) opts.emblemComboBias = EMBLEM_COMBO_BIAS;
  // 「定向进化」：只在真的用到时才注入 keyCards，避免给历史口径多塞字段。
  const skb = Number.isFinite(arm.superKeyBias) ? arm.superKeyBias : SUPER_KEY_BIAS;
  const ekb = Number.isFinite(arm.evolveKeyBias) ? arm.evolveKeyBias : EVOLVE_KEY_BIAS;
  // `superOtherBias` 也必须在场：它对**非**白名单目标罚分，判定靠 `keyCardSet`。
  // 不把白名单一起注入，`keyCardSet` 就是 null，rollout 里的 `!keyCardSet` 分支会
  // 把罚分打到**每一次**超进化上 —— 那样拿到的不是「优先给这两张」，而是「不许超进化」。
  const sob = Number.isFinite(arm.superOtherBias) ? arm.superOtherBias : SUPER_OTHER_BIAS;
  const hpGate = SUPER_HP_HIGH_AT !== 0 || SUPER_HP_LOW_AT !== 0;
  if ((skb !== 0 || ekb !== 0 || hpGate || sob !== 0) && EVOLVE_KEY_CARDS.length) {
    opts.keyCards = EVOLVE_KEY_CARDS;
    if (skb !== 0) opts.superKeyBias = skb;
    if (ekb !== 0) opts.evolveKeyBias = ekb;
  }
  // deck129 三条动作层规则（默认全关 ⇒ 不进 opts，历史口径逐位不变）。
  //
  // 卡组顶层的 `actionTuning` 提供**默认值**，命令行显式给的非零值覆盖它 ——
  // 这样「卡组自带的打法」不用每次手打一串 --activate-bias，而做 A/B 时
  // 仍然能在命令行上把某一项单独改掉（含改回 0 之外的任何值）。
  // 卡组没有该字段 ⇒ DECK_TUNING 为 `{}`，下面的代码与以前逐字等价。
  const tune = { ...DECK_TUNING };
  if (ACTIVATE_BIAS !== 0) tune.activateBias = ACTIVATE_BIAS;
  if (ACTIVATE_HOT_BIAS !== 0 && ACTIVATE_HOT_CARDS.length) {
    tune.activateHotBias = ACTIVATE_HOT_BIAS;
    tune.activateHotCards = ACTIVATE_HOT_CARDS;
  }
  if (SIPHON_BIAS !== 0 && SIPHON_CARDS.length) {
    tune.siphonBias = SIPHON_BIAS;
    tune.siphonCards = SIPHON_CARDS;
  }
  if (HASTE_BIAS !== 0) tune.hasteBias = HASTE_BIAS;
  // 结构版（`--reserve-super-structural`）按 `attacksPerTurn` 判断，不需要卡 id 白名单；
  // 老的卡 id 白名单路径仍然要求两者同时给。`superAtkTimesBias` 完全独立，不依赖上面任一项。
  if (RESERVE_SUPER_BIAS !== 0 && (RESERVE_SUPER_CARDS.length || RESERVE_SUPER_STRUCT)) {
    tune.reserveSuperBias = RESERVE_SUPER_BIAS;
    if (RESERVE_SUPER_CARDS.length) tune.reserveSuperCards = RESERVE_SUPER_CARDS;
    tune.reserveSuperWhenLeft = RESERVE_SUPER_LEFT;
    if (RESERVE_SUPER_STRUCT) tune.reserveSuperStructural = RESERVE_SUPER_STRUCT;
  }
  if (SUPER_ATK_TIMES_BIAS !== 0) tune.superAtkTimesBias = SUPER_ATK_TIMES_BIAS;
if (SUPER_OTHER_BIAS !== 0) tune.superOtherBias = SUPER_OTHER_BIAS;
if (SUPER_NO_EFFECT_BIAS !== 0) tune.superNoEffectBias = SUPER_NO_EFFECT_BIAS;
if (HOLD_KEY_UNTIL_SUPER_BIAS !== 0) tune.holdKeyUntilSuperBias = HOLD_KEY_UNTIL_SUPER_BIAS;
if (BAD_TRADE_PENALTY !== 0) tune.badTradePenalty = BAD_TRADE_PENALTY;
if (COMBO_PREP_BIAS !== 0) tune.comboPrepBias = COMBO_PREP_BIAS;
if (OVERFLOW_GUARD !== 0) tune.overflowGuard = OVERFLOW_GUARD;
// 必须放在臂覆盖（L1227 附近）**之后**才是最终值 ⇒ 这里先写，臂覆盖在下面再覆盖回来，
// 因此把 CLI 版本放到臂覆盖之后再落地（见下方 `INNER_COMBO_BIAS` 的第二次赋值）。
// 臂里的 `superOtherBias` 优先（与 `superKeyBias`/`evolveKeyBias` 同一口径）。
if (Number.isFinite(arm.superOtherBias)) tune.superOtherBias = arm.superOtherBias;
// 臂里的 `superKeyBias` 也走 tune：上面 L896 那段只在**命令行**给了
// `--evolve-key-cards` 时注入 opts，臂级数值会在 `opts.keyCards` 已被 deck 自带
// `evolveKeyCards` 填上（L949）的情况下被静默丢弃。走 tune 才能让臂真正覆盖卡组默认值。
// 同理，**命令行 `--super-key-bias` 也必须走 tune**：L1140 那行被夹在
// `... && EVOLVE_KEY_CARDS.length` 里，没给 `--evolve-key-cards` 就整段跳过，
// 于是 CLI 值被 L1206 从卡组 `actionTuning.superKeyBias` 读回的 10 覆盖掉 ——
// 实测 `--super-key-bias 40` 与 `120` 跑出来都是 80.35%，与基线逐位相同，就是这个原因。
if (SUPER_KEY_BIAS !== 0) tune.superKeyBias = SUPER_KEY_BIAS;
if (Number.isFinite(arm.superKeyBias)) tune.superKeyBias = arm.superKeyBias;
if (EVOLVE_BIAS !== 0) tune.evolveBias = EVOLVE_BIAS;
if (EVOLVE_NORMAL_BIAS !== 0) tune.evolveNormalBias = EVOLVE_NORMAL_BIAS;
if (RESERVE_SUPER_MIN_TURN !== 0) tune.reserveSuperMinTurn = RESERVE_SUPER_MIN_TURN;
if (SUPER_HP_HIGH_AT !== 0 || SUPER_HP_LOW_AT !== 0) {
  if (SUPER_HP_HIGH_AT !== 0) tune.superHpHighAt = SUPER_HP_HIGH_AT;
  if (SUPER_HP_HIGH_BIAS !== 0) tune.superHpHighBias = SUPER_HP_HIGH_BIAS;
  if (SUPER_HP_LOW_AT !== 0) tune.superHpLowAt = SUPER_HP_LOW_AT;
  if (SUPER_HP_LOW_BIAS !== 0) tune.superHpLowBias = SUPER_HP_LOW_BIAS;
}
if (RESERVE_LETHAL_EXEMPT !== 0) tune.reserveLethalExempt = RESERVE_LETHAL_EXEMPT;
if (RESERVE_SUPER_HP_AT !== 0) tune.reserveSuperHpAt = RESERVE_SUPER_HP_AT;
// 连击窗口调度：卡组顶层 `actionTuning` 提供默认值，命令行非零值覆盖，臂优先。
if (COMBO_WINDOW_BIAS !== 0) tune.comboWindowBias = COMBO_WINDOW_BIAS;
if (COMBO_WINDOW_MISS_BIAS !== 0) tune.comboWindowMissBias = COMBO_WINDOW_MISS_BIAS;
if (Number.isFinite(arm.comboWindowBias)) tune.comboWindowBias = arm.comboWindowBias;
if (Number.isFinite(arm.comboWindowMissBias)) tune.comboWindowMissBias = arm.comboWindowMissBias;
  // 连击兑现两件套：与上面 `comboWindow*` 同一套优先级 —— 卡组 `actionTuning` 给默认值，
  // 臂显式给了就覆盖（`Number.isFinite(0)` 为真，所以臂可以用 0 把卡组默认值关掉）。
  // 没有这两行的话，L1102 那段「把 tune 铺进 opts」会把 L966-968 写进去的臂值盖掉，
  // 卡组一旦带上默认值，所有臂都会被静默绑成同一个配置，单变量对照失效。
  if (Number.isFinite(arm.innerComboBias)) tune.innerComboBias = arm.innerComboBias;
  if (Number.isFinite(arm.comboPayoffBias)) tune.comboPayoffBias = arm.comboPayoffBias;
  if (Number.isFinite(arm.comboFiredBias)) tune.comboFiredBias = arm.comboFiredBias;
  if (Number.isFinite(arm.emblemComboBias)) tune.emblemComboBias = arm.emblemComboBias;
  // CLI `--inner-combo-bias` 放这里：臂覆盖之后落地，命令行才真的能改掉 arm 里写死的 60。
  if (INNER_COMBO_BIAS !== null) tune.innerComboBias = INNER_COMBO_BIAS;
  // 卡组自带的「超进化优先某两张牌」默认值。CLI（`--evolve-key-cards`）显式给了白名单
  // 就以 CLI 为准，这里只补空缺 —— 否则卡组里的默认值会让每个 A/B 臂都被偷偷绑上同一
  // 组白名单，单变量对照立刻失效。
  if (!opts.keyCards && Array.isArray(tune.evolveKeyCards) && tune.evolveKeyCards.length) {
    opts.keyCards = tune.evolveKeyCards;
    const dskb = Number(tune.superKeyBias);
    if (Number.isFinite(dskb) && dskb !== 0) opts.superKeyBias = dskb;
  }
  if (PLAY_BIAS !== 0 && PLAY_BIAS_CARDS.length) {
    tune.playBias = PLAY_BIAS;
    tune.playBiasCards = PLAY_BIAS_CARDS;
  }
  // 連撃妖四条条件化规则：卡组顶层 `actionTuning` 提供默认值，命令行非零值覆盖，
  // 臂自带的 `anathema*` 键优先级最高 —— 这样一整组权重可以命名成一个臂做单变量对照，
  // 而不用每次手打一串 --anathema-* 。`anathemaCards` 为空时 rollout 侧整段不执行。
  if (ANATHEMA_CARDS.length) {
    tune.anathemaCards = ANATHEMA_CARDS;
    if (ANATHEMA_DRAW_BIAS !== 0) tune.anathemaDrawBias = ANATHEMA_DRAW_BIAS;
    if (ANATHEMA_DRAW_TRIG_GAIN !== 0) tune.anathemaDrawTrigGain = ANATHEMA_DRAW_TRIG_GAIN;
    if (ANATHEMA_COMBO3_BIAS !== 0) tune.anathemaCombo3Bias = ANATHEMA_COMBO3_BIAS;
    if (ANATHEMA_COMBO3_CROSS_BIAS !== 0) tune.anathemaCombo3CrossBias = ANATHEMA_COMBO3_CROSS_BIAS;
    if (ANATHEMA_COMBO_MIN !== 0) tune.anathemaComboMin = ANATHEMA_COMBO_MIN;
    if (ANATHEMA_COMBO3_END_BIAS !== 0) tune.anathemaCombo3EndBias = ANATHEMA_COMBO3_END_BIAS;
    if (ANATHEMA_CHEAP_BIAS !== 0) tune.anathemaCheapBias = ANATHEMA_CHEAP_BIAS;
    if (ANATHEMA_FEASIBLE_BIAS !== 0) tune.anathemaFeasibleBias = ANATHEMA_FEASIBLE_BIAS;
    if (ANATHEMA_FILL_HOLD_BIAS !== 0) {
      tune.anathemaFillHoldBias = ANATHEMA_FILL_HOLD_BIAS;
      tune.anathemaFillMaxCost = ANATHEMA_FILL_MAX_COST;
      if (ANATHEMA_FILL_CARDS !== null) tune.anathemaFillCards = ANATHEMA_FILL_CARDS;
    }
    if (CHEAP_NO_CLEAR_HOLD_BIAS !== 0) {
      tune.cheapNoClearHoldBias = CHEAP_NO_CLEAR_HOLD_BIAS;
      tune.cheapNoClearThreatMax = CHEAP_NO_CLEAR_THREAT_MAX;
      tune.cheapNoClearMaxCost = CHEAP_NO_CLEAR_MAX_COST;
      if (CHEAP_NO_CLEAR_CARDS !== null) tune.cheapNoClearCards = CHEAP_NO_CLEAR_CARDS;
    }
    if (ANATHEMA_MAX_TRIG !== 0) tune.anathemaMaxTrig = ANATHEMA_MAX_TRIG;
    if (ANATHEMA_EVO2_BIAS !== 0) tune.anathemaEvo2Bias = ANATHEMA_EVO2_BIAS;
    if (ANATHEMA_EVO_OTHER_PENALTY !== 0) tune.anathemaEvoOtherPenalty = ANATHEMA_EVO_OTHER_PENALTY;
    if (ANATHEMA_PLAY_ANA_BIAS !== 0) tune.anathemaPlayAnaBias = ANATHEMA_PLAY_ANA_BIAS;
    if (ANATHEMA_EVO_MISSING_BIAS !== 0) tune.anathemaEvoMissingBias = ANATHEMA_EVO_MISSING_BIAS;
    if (ANATHEMA_ANA_BY_TURN !== 0) tune.anathemaAnaByTurn = ANATHEMA_ANA_BY_TURN;
    if (ANATHEMA_COST_EFF_BIAS !== 0) tune.anathemaCostEffBias = ANATHEMA_COST_EFF_BIAS;
    if (ANATHEMA_FUEL_BIAS !== 0) {
      tune.anathemaFuelBias = ANATHEMA_FUEL_BIAS;
      if (ANATHEMA_FUEL_CARDS !== null) tune.anathemaFuelCards = ANATHEMA_FUEL_CARDS;
      if (ANATHEMA_FUEL_MODE_STRICT !== 0) tune.anathemaFuelModeStrict = ANATHEMA_FUEL_MODE_STRICT;
    }
    if (ANATHEMA_FUEL_NO_EMB !== 0) tune.anathemaFuelNoEmb = ANATHEMA_FUEL_NO_EMB;
    if (ANATHEMA_DEAR_SUPER_EVO_BIAS !== 0) tune.anathemaDearSuperEvoBias = ANATHEMA_DEAR_SUPER_EVO_BIAS;
    if (ANATHEMA_DEAR_SUPER_EVO_NO_EMB !== 0) tune.anathemaDearSuperEvoNoEmb = ANATHEMA_DEAR_SUPER_EVO_NO_EMB;
if (ANATHEMA_DEAR_SUPER_EVO_NEED !== 0) tune.anathemaDearSuperEvoNeed = ANATHEMA_DEAR_SUPER_EVO_NEED;
    if (ANATHEMA_DEAR_PLAY_BIAS !== 0) tune.anathemaDearPlayBias = ANATHEMA_DEAR_PLAY_BIAS;
    // 弹药可行性门独立于 fuel：它只改 (2)/(2c) 是否加分。
    if (ANATHEMA_AMMO_GATE !== 0) {
      tune.anathemaAmmoGate = ANATHEMA_AMMO_GATE;
      if (Number.isFinite(ANATHEMA_AMMO_MAXCOST)) tune.anathemaAmmoMaxCost = ANATHEMA_AMMO_MAXCOST;
    }
    if (ANATHEMA_EVO_GUARD_BIAS !== 0) tune.anathemaEvoGuardBias = ANATHEMA_EVO_GUARD_BIAS;
    if (ANATHEMA_FIND_BIAS !== 0) tune.anathemaFindBias = ANATHEMA_FIND_BIAS;
    if (ANATHEMA_ANA_TOTAL !== 0) tune.anathemaAnaTotal = ANATHEMA_ANA_TOTAL;
    if (ANATHEMA_BODY_BIAS !== 0) tune.anathemaBodyBias = ANATHEMA_BODY_BIAS;
    if (ANATHEMA_BODY_TRIG_GAIN !== 0) tune.anathemaBodyTrigGain = ANATHEMA_BODY_TRIG_GAIN;
    if (ANATHEMA_BODY_WARD_W !== 1) tune.anathemaBodyWardW = ANATHEMA_BODY_WARD_W;
    if (ANATHEMA_BODY_HAND_W !== 0) tune.anathemaBodyHandW = ANATHEMA_BODY_HAND_W;
    if (ANATHEMA_TURN_END_TRIG_BIAS !== 0) tune.anathemaTurnEndTrigBias = ANATHEMA_TURN_END_TRIG_BIAS;
    if (ANATHEMA_TURN_END_TRIG_DECK_W !== 0) tune.anathemaTurnEndTrigDeckW = ANATHEMA_TURN_END_TRIG_DECK_W;
  }
  // 用户报评的三条通用（非安娜提玛专属）评分修正，独立于 `anathemaCards` 生效。
  if (MOEL_RETURN_PREFER_BIAS !== undefined) {
    tune.moelReturnPreferBias = MOEL_RETURN_PREFER_BIAS;
    if (MOEL_RETURN_PREFER_KEYWORDS) tune.moelReturnPreferKeywords = MOEL_RETURN_PREFER_KEYWORDS;
    if (MOEL_RETURN_PREFER_MAX_TURN !== undefined) tune.moelReturnPreferMaxTurn = MOEL_RETURN_PREFER_MAX_TURN;
    if (MOEL_RETURN_PREFER_MAX_OPP_BOARD !== undefined) {
      tune.moelReturnPreferMaxOppBoard = MOEL_RETURN_PREFER_MAX_OPP_BOARD;
    }
  }
  // 塞牌优先序：这三个**不依赖** `MOEL_RETURN_PREFER_BIAS`，可以单独开。
  if (MOEL_RETURN_TIER_PENALTY !== undefined) {
    tune.moelReturnTierPenalty = MOEL_RETURN_TIER_PENALTY;
    if (MOEL_RETURN_PREFER_KEYWORDS) tune.moelReturnPreferKeywords = MOEL_RETURN_PREFER_KEYWORDS;
    if (MOEL_RETURN_PREFER_MAX_TURN !== undefined) tune.moelReturnPreferMaxTurn = MOEL_RETURN_PREFER_MAX_TURN;
    if (MOEL_RETURN_HIGH_COST_GAP !== undefined) tune.moelReturnHighCostGap = MOEL_RETURN_HIGH_COST_GAP;
    if (MOEL_RETURN_SKIP_BUFFED !== undefined) tune.moelReturnSkipBuffed = MOEL_RETURN_SKIP_BUFFED;
    if (MOEL_RETURN_TIER_UNTIL_EVOLVE !== undefined) tune.moelReturnTierUntilEvolve = MOEL_RETURN_TIER_UNTIL_EVOLVE;
    if (MOEL_RETURN_TIER_CARDS) tune.moelReturnTierCards = MOEL_RETURN_TIER_CARDS;
    if (MOEL_RETURN_FORCE_CARDS) tune.moelReturnForceCards = MOEL_RETURN_FORCE_CARDS;
    if (MOEL_RETURN_FORCE_UNBUFFED_CARDS) tune.moelReturnForceUnbuffedCards = MOEL_RETURN_FORCE_UNBUFFED_CARDS;
    if (MOEL_RETURN_FORCE_MAX_TURN !== undefined) tune.moelReturnForceMaxTurn = MOEL_RETURN_FORCE_MAX_TURN;
  }
  // 塞牌负保护名单：独立于 `MOEL_RETURN_TIER_PENALTY`，只要给了就生效（deck JSON 里本就
  // 有 `moelReturnTierPenalty: 8`，CLI 不给也能开）。
  if (MOEL_RETURN_NEVER_CARDS) tune.moelReturnNeverCards = MOEL_RETURN_NEVER_CARDS;
  if (ATTACK_OVERFLOW_PENALTY !== 0) tune.attackOverflowPenalty = ATTACK_OVERFLOW_PENALTY;
  if (COMBO_DRAW_WAIT_PENALTY !== 0) tune.comboDrawWaitPenalty = COMBO_DRAW_WAIT_PENALTY;
  if (EMBLEM_SUPER_EVO_BIAS !== 0) tune.emblemSuperEvoBias = EMBLEM_SUPER_EVO_BIAS;
  if (COMBO_ZERO_SKIP !== undefined) tune.comboZeroSkip = COMBO_ZERO_SKIP;
  if (COMBO_DRAW_MIN_COMBO !== 0) tune.comboDrawMinCombo = COMBO_DRAW_MIN_COMBO;
  if (COMBO_GATE_DRAW_WAIT !== 0) tune.comboGateDrawWait = COMBO_GATE_DRAW_WAIT;
  if (COMBO_GATE_DRAW_PER_DRAW !== 0) tune.comboGateDrawWaitPerDraw = COMBO_GATE_DRAW_PER_DRAW;
  if (COMBO_GATE_DRAW_SKIP_1 !== 0) tune.comboGateDrawWaitSkip1 = COMBO_GATE_DRAW_SKIP_1;
  if (COMBO_BLANK_PENALTY !== 0) tune.comboBlankPenalty = COMBO_BLANK_PENALTY;
  if (GATE_DMG_WAIT !== 0) tune.gateDmgWait = GATE_DMG_WAIT;
  for (const k of Object.keys(arm)) {
    if (k.startsWith('anathema') && arm[k] !== undefined) tune[k] = arm[k];
  }
  // 塞牌负保护名单：臂上给数组即可（`moelReturnNeverCards: ['10714120']`）。
  if (Array.isArray(arm.moelReturnNeverCards) && arm.moelReturnNeverCards.length) {
    tune.moelReturnNeverCards = arm.moelReturnNeverCards;
  }
  // 先铺默认，再铺命令行覆盖，最后只保留 rollout 认识的键。
  for (const [k, v] of Object.entries(tune)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v) && !v.length) continue;
    opts[k] = v;
  }
  // 「收手折价」，默认 0 ⇒ 行为不变；臂也可自带。见 rollout.js 里 endTurnBias 注释。
  const etb = Number.isFinite(arm.endTurnBias) ? arm.endTurnBias : END_TURN_BIAS;
  if (etb !== 0) opts.endTurnBias = etb;
  if (Number.isFinite(arm.endTurnBiasPerAtk)) opts.endTurnBiasPerAtk = arm.endTurnBiasPerAtk;
  // 攻击分配对齐（`src/decide/allocator.js`）。0/缺省 ⇒ 完全不进该分支，逐位不变。
  if (Number.isFinite(arm.attackPlanBias)) {
    opts.attackPlanBias = arm.attackPlanBias;
    if (Number.isFinite(arm.allocMinKillAtk)) opts.allocMinKillAtk = arm.allocMinKillAtk;
    if (Number.isFinite(arm.allocMyLossWeight)) opts.allocMyLossWeight = arm.allocMyLossWeight;
    if (Number.isFinite(arm.allocFaceWeight)) opts.allocFaceWeight = arm.allocFaceWeight;
    if (Number.isFinite(arm.allocMaxNodes)) opts.allocMaxNodes = arm.allocMaxNodes;
  }
  if (Number.isFinite(arm.endTurnBiasEarly)) {
    opts.endTurnBiasEarly = arm.endTurnBiasEarly;
    opts.endTurnBiasEarlyTurns = Number.isFinite(arm.endTurnBiasEarlyTurns) ? arm.endTurnBiasEarlyTurns : 5;
  }
  // 击杀奖励（非线性指示项）。0/缺省 ⇒ 不进该分支，逐位不变。
  if (Number.isFinite(arm.killBonus)) opts.killBonus = arm.killBonus;
  // 回合结束剩着没动的【突进】随从罚分。0/缺省 ⇒ 不进该分支，逐位不变。
  if (Number.isFinite(arm.rushIdlePenalty)) opts.rushIdlePenalty = arm.rushIdlePenalty;
  // 闲置突进罚分的卡牌门（数组）。缺省/空 ⇒ 不过滤，回落到旧的全量行为。
  if (Array.isArray(arm.rushIdlePenaltyCards)) opts.rushIdlePenaltyCards = arm.rushIdlePenaltyCards;
  // 安娜提玛进化加价的连击门（0/缺省 ⇒ 历史行为逐位不变）。
  if (Number.isFinite(arm.anathemaEvoComboGate)) opts.anathemaEvoComboGate = arm.anathemaEvoComboGate;
  // 回合结束任意可攻单位没动的罚分（按攻击力）。0/缺省 ⇒ 历史行为逐位不变。
  if (Number.isFinite(arm.idleAttackPenalty)) opts.idleAttackPenalty = arm.idleAttackPenalty;
  // 安娜落地加价的回合下限。0/缺省 ⇒ 历史行为逐位不变。
  if (Number.isFinite(arm.anathemaPlayAnaMinTurn)) opts.anathemaPlayAnaMinTurn = arm.anathemaPlayAnaMinTurn;
  // 无安娜纹章时烧「森林的奥秘」垫连击的扣分。0/缺省 ⇒ 历史行为逐位不变。
  if (Number.isFinite(arm.bulletNoAnaEmbPenalty)) opts.bulletNoAnaEmbPenalty = arm.bulletNoAnaEmbPenalty;

  // V(PhiVec) 只接管叶子估值。注意**故意不传 keywords**：采集 ΦVec 训练数据时
  // opts 里只有 weights，A 段的 7 维就是在「无 keywords」口径下生成的；
  // 这里若补上 keywords，输入分布与训练时不一致，权重表就错位了。
  if (arm.learned) opts.valueFn = (st) => learnedPhiValue(st, w ? { weights: w, keyCards: KEY_CARDS } : { keyCards: KEY_CARDS }, PHI_MODEL);
  if (arm.mix) {
    // 臂可自带 λ；不带才回落到全局 --mix-lambda
    const lam = arm.mixLambda ?? MIX_LAMBDA;
    // 叶子 positionValue 的 opts 是新对象，必须单独带上 --boost-threat-weight，
    // 否则 opts 上的设置传不进叶值（这是本文件里最容易漏的一处）。
    const leafOpts = { weights: w, keywords: KEYWORD_VALUE };
    if (BOOST_THREAT !== null) leafOpts.boostThreatWeight = BOOST_THREAT;
    withBoostOpts(leafOpts);
    opts.valueFn = (st) => {
      const v = learnedPhiValue(st, w ? { weights: w, keyCards: KEY_CARDS } : { keyCards: KEY_CARDS }, PHI_MODEL);
      // 终局硬夹是「这步直接赢/输」的绝对信号，不能被 λ 缩放或混合稀释。
      if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
      return positionValue(st, leafOpts) + lam * v;
    };
    // P3 差距门控：给出「同一叶子的纯 Φ 值」，rollout 只在 top1−top2 分差 < 门限时
    // 才把 `valueFn − valueFnPure`（＝λ·V）补给前 K 个候选。默认不带就不改变任何行为。
    if (Number.isFinite(arm.mixGate) && arm.mixGate > 0) {
      opts.mixGate = arm.mixGate;
      if (Number.isFinite(arm.mixTopK)) opts.mixTopK = arm.mixTopK;
      opts.valueFnPure = (st) => positionValue(st, leafOpts);
    }
  }

  // 统一返回**动作对象**：mock-game 的 opponentDecider 契约是 (state, ruleset) => 动作，
  // 返回下标会让对手每一步都打无效动作（表现为我方胜率莫名其妙地极低，
  // 而不是报错）。我方这边再由 actionKey 反查下标，两边共用同一份实现。
  if (arm.kind === 'rollout') {
    // 【斩杀模式】开关不开时走的是下面那条**逐位不变**的原实现。
    //
    // 动机：A4 的搜索形状是「枚举首步 + 每步 argmax 续演」，它答不上「这回合
    // 到底能不能打死」；`VALUE.lethal` 又只是终局标记（血量已 ≤0 才触发），
    // 单步的 Φ 差值看不见「再打 N 点就赢了」。于是手握斩杀线（655 疾驰 5 +
    // 明月花 4 + 超进化杀随从 1 = 10 点）时仍可能先去解场。
    //
    // **第一版走了弯路，记在这里免得重犯**：进范围就换 A7 回合末全枚举
    // （enumerateTurnEnds），实测 4×120 是 51.95% vs 基线 52.47%（−0.52pp）、
    // 多花 290s。原因是结构性的：浅模拟 `applyActionLocally` 不结算「赋予关键
    // 词」，超进化给的疾驰在里面走不动 ⇒ 真正的击杀线根本没被摊进终局里，
    // 全枚举只是在错的终局集合上挑最大值。**要判斩杀就不能依赖浅模拟。**
    //
    // 所以改成完全不依赖模拟结算的做法：
    //   1. `inLethalRange` 用上界判断「这回合有机会杀」（src/decide/lethal.js，
    //      未知项一律按能打脸算；高估只多花时间，低估才会漏杀）；
    //   2. 进范围就在 A4 原有分数上叠加一条硬优先级：**这一步让对手掉血的候选
    //      一律 +LETHAL_BONUS**。掉血看的是 nexts[i] 里对手血量的实测差值——
    //      伤害结算浅模拟是做了的（applyActionLocally 结算 damage），可靠的只是
    //      「打脸/直伤」这件事本身，不需要知道疾驰从哪来；
    //   3. 不在范围内 ⇒ 原样跑 A4，一个字节都不差。
    //
    // 这不改动作空间、不改叶值口径，只把「已经进斩杀窗口就该往脸上打」这条
    // 常识以外科手术的方式插进打分，所以范围外的一切历史口径都保持可比。
    if (LETHAL_MODE) {
      return (st) => {
        let inRange = false;
        try {
          inRange = inLethalRange(st, ruleset, LETHAL_MARGIN);
        } catch (e) {
          // 判据异常不该拖垮决策，但绝不静默：万一它一直抛，整个开关就是失效的。
          LETHAL_STATS.fallback += 1;
          if (LETHAL_STATS.fallback <= 3) process.stderr.write(`[lethal] 判据异常：${e && e.message}\n`);
        }
        const { actions, scores, nexts } = scoreCandidatesRollout(st, ruleset, opts);
        if (inRange) {
          LETHAL_STATS.calls += 1;
          const hp0 = st?.opponent?.health;
          // 斩杀不是单步动作，是一条多步序列（下 655 → 打脸 → 超进化 → 明月花）。
          // 所以单步加价不能只看「这一步掉血」，那只有序列最后几步吃得到；还要认
          // 「这一步把一只能立刻打脸的单位放上场」（疾驰落地当回合就能攻击 ⇒
          // canHitLeader 为 true，普通随从带召唤失调 ⇒ false，刚好能区分）。
          const boardBefore = st?.me?.board?.length ?? 0;
          for (let i = 0; i < actions.length; i++) {
            if (actions[i]?.type === 'END_TURN') continue; // 收手不算推进斩杀
            const nx = nexts?.[i];
            let bonus = 0;
            const hp1 = nx?.opponent?.health;
            if (Number.isFinite(hp0) && Number.isFinite(hp1) && hp1 < hp0) bonus = LETHAL_BONUS;
            if (bonus === 0) {
              // 新增单位一律 push 在尾部（legality.js `me.board.push`），所以按长度差取。
              const nb = nx?.me?.board ?? [];
              if (nb.length > boardBefore
                && nb.slice(boardBefore).some((u) => u && u.attack > 0 && safeCanHitLeader(u))) {
                bonus = LETHAL_BONUS * 0.9; // 疾驰落地：下一步就能换血
              }
            }
            if (bonus !== 0) {
              scores[i] += bonus;
              LETHAL_STATS.boosted += 1;
            }
          }
        }
        return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      };
    }
    return (st) => {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }
  // A7：回合末局面枚举。与 A4 的本质区别是**不再逐动作贪心续线**，而是把整回合
  // 可达终局铺开、按叶值挑最优首步（END_TURN 也是一个候选）。
  // 三条纪律：
  //  1) 叶值必须与对照臂同源，否则测到的是估值差异而不是搜索形状差异；
  //  2) `index` 是 `enumerateActions` 的下标，只能回同一个调用点的动作表去取，
  //     不能拿 A4 过滤后的候选表来索引（两者长度不同，历史上有过这个错）；
  //  3) exact=false 一律回落 A4——截断的 DFS 给出的首步没有语义保证。
  if (arm.kind === 'plan') {
    const a4 = (st) => {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
    // cardsById：`loadCards()` 返回的是**分组对象**而非扁平数组（模块里的 CARDS 常量
    // 在部分工具下是空的），所以先试分组展开、再退回裸 JSON，与 tmp_clearplan.mjs 同口径。
    let CARDS_BY_ID = null;
    const cardsOf = () => {
      if (CARDS_BY_ID) return CARDS_BY_ID;
      CARDS_BY_ID = new Map();
      const add = (arr) => {
        if (!Array.isArray(arr)) return;
        for (const c of arr) if (c && c.id != null) CARDS_BY_ID.set(String(c.id), c);
      };
      add(cards);
      if (CARDS_BY_ID.size === 0) for (const v of Object.values(cards ?? {})) add(v);
      if (CARDS_BY_ID.size === 0) {
        try {
          const j = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
          add(Array.isArray(j) ? j : (j.cards ?? Object.values(j)));
        } catch { /* 读不到就留空：checkComboOrder 会退回 defaultGate */ }
      }
      return CARDS_BY_ID;
    };
    return (st) => {
      let r = null;
      try {
        r = planClear(st, ruleset, { cardsById: cardsOf(), plan: arm.plan ?? {} });
      } catch (e) {
        // 规划器崩了绝不能拖死整局：记一次，然后走 A4。
        planStat.err += 1;
        planStat.lastErr = String((e && e.message) || e);
      }
      planStat.calls += 1;
      if (r) {
        planStat.ms += Number(r.ms) || 0;
        planStat.nodes += Number(r.nodes) || 0;
        planStat.orderBad += Number(r.orderBad) || 0;
      } else {
        planStat.fallback += 1;
        return a4(st);
      }
      if (Number.isInteger(r.index)) {
        const acts = enumerateActions(st, ruleset);
        const a = acts[r.index];
        if (a) return a;
      }
      planStat.fallback += 1;
      return a4(st);
    };
  }
  if (arm.kind === 'ends') {
    const leafFn = opts.valueFn ?? ((s) => positionValue(s, opts));
    // 【A7 斩杀窗口】用户口径：先判「这回合有没有机会打死」，进窗口后再 DFS。
    //
    // 为什么 A7 也需要这个：A7 的叶值是 `positionValue`（或 Φ+λV），而 `positionValue`
    // 对斩杀是**绝对值返回**（`oppHp<=0 → return VALUE.lethal=1000`），典型局面 Φ 只有
    // 几十 ⇒ 「打死」这一支早就拿满了，A7 **不缺**这一项。A7 缺的是相反那一半：
    // 窗口内**没打死**时，叶值里没有任何东西让「往脸上打 5 点」比「清一个 2/2」更值钱，
    // 于是 A7 会退回去解场。`lethalFaceWeight` 补的就是这一半。
    //
    // 窗口在**决策状态**上判一次（叶面已经打完了，答不出「有没有机会」）；
    // 叶面只做加减，与 `clear-plan.js` 的 `ctx.lethalWindow` 同构。
    //
    // `lethalMode` 默认 0 ⇒ `leafFnWrapped === leafFn`（同一个函数引用，不是等价实现）
    // ⇒ A7 历史行为逐位不变。
    const lethalMode = Number(arm.lethalMode ?? 0) ? 1 : 0;
    const lwWinBonus = Number(arm.lethalWinBonus ?? 0) || 0;
    const lwFaceWeight = Number(arm.lethalFaceWeight ?? 0) || 0;
    const lwMargin = Number(arm.lethalMargin ?? 0) || 0;
    let lwActive = false;   // 本次决策是否进窗口
    let lwStartHp = 0;      // 窗口起点敌血，用来算「本回合打掉的直伤」
    const leafFnWrapped = lethalMode
      ? (s) => {
          const v = leafFn(s);
          if (!lwActive) return v;
          const hp = Number(s?.opponent?.health ?? 0) || 0;
          if (hp <= 0) return v + lwWinBonus;
          if (lwFaceWeight) return v + (lwStartHp - hp) * lwFaceWeight;
          return v;
        }
      : leafFn;
    // 【A7 叶值加法层：解场 / 斩杀 / 过牌 / 超进化】见 src/decide/te-leaf.js。
    // `teRoot` 是**回合起点的参照量**，每个决策点重填一次（不能在这里快照成数字，
    // 否则整局只拿到第一回合的值）。默认参数全 0 ⇒ `teLeaf === leafFnWrapped`
    // （同一引用）⇒ A7 逐位不变。
    const teRoot = { bigCount: () => 0, hand: () => 0, foeHp: () => 0, emblems: () => 0, me: { deckCount: () => 0 } };
    let teRootBig = 0;
    let teRootHand = 0;
    let teRootFoeHp = 0;
    let teRootDeck = 0;
    let teRootEmblems = 0;
    let teRootExtraPp = 0;
    let teRootEvolved = 0;
    teRoot.bigCount = () => teRootBig;
    teRoot.hand = () => teRootHand;
    teRoot.foeHp = () => teRootFoeHp;
    // ⑦ 进化浪费罚的基准：纹章是永久物，「本来就有几枚」必须和「这次进化换来几枚」分开。
    teRoot.emblems = () => teRootEmblems;
    // ⑧-b 额外 PP 早用罚的基准：要分清「这一手花掉的是第 1 次还是第 2 次」。
    // 缺这个 getter 时 `rootNum` 返 0，任何 `uses > 0` 的终局面都会被当成「本回合刚花掉」而误罚。
    teRoot.extraPpUses = () => teRootExtraPp;
    // ⑨ 进化目标质量的基准：场上的 `evolved === true` 里混着**上回合的存量**，
    // 要和回合起点做差才能认出「这一回合新进化的那一只」。
    teRoot.evolvedUnits = () => teRootEvolved;
    // ③ 过牌项靠牌库变薄来认「真的多摸了一张」——没有这个 getter 时该项恒为 0（曾长期是死代码）。
    teRoot.me = { deckCount: () => teRootDeck };
    // ⑫ 超进化鹿王的判据：**布尔 getter**（`te-leaf.js` 走 `root.kingReady?.() === true`，
    // 不会经过会 `Number()` 的 `rootNum`）。默认 `KING_PLAY_W === 0` ⇒ 整块不读。
    let teRootKingReady = false;
    teRoot.kingReady = () => teRootKingReady;
    // ⑮-b 「进化回合当回合把安娜提玛进化掉」的判据：**决策起点**手上有没有安娜提玛。
    // 终点手牌看不出来（打出去就没了），而没有这个 getter 时 `root.anaInHand?.() === true`
    // 恒 false ⇒ ⑮-b 变成死开关（`--te-ana-evo-w 8` 曾把 8 seed 读数打成与基准**逐位相同**）。
    let teRootAnaInHand = false;
    teRoot.anaInHand = () => teRootAnaInHand;
    // ⑧ 门槛兑现的起点连击数（回合中第 2/3 步重搜时 path 只含剩余动作）
    let teRootCombo = 0;
    teRoot.combo = () => teRootCombo;
    // ⑪ 不乱交 1 费与 ⑱ 土法防空打法术的决策起点敌方最大威胁
    let teRootFoeTopThreat = 0;
    teRoot.foeTopThreat = () => teRootFoeTopThreat;
    let teRootMyHp = 20;
    teRoot.myHp = () => teRootMyHp;
    let teRootEmblemNames = new Set();
    teRoot.emblemNames = () => teRootEmblemNames;
    let teRootFoeMaxHp = 20;
    let teRootFoolWashed = false;
    let teRootFoolAddedCount = 0;
    let teRootFoolInHand = 0;
    let teRootPp = 0;
    let teRootEp = 2;
    let teRootSuperEp = 2;
    let teRootSuperEffUnits = 0;
    let teRootLalaLowResNoCore = false;
    let teRootTicoNormalEvo = 0;
    let teRootFoolNormalEvo = 0;
    let teRootRestMaxSb = -1;
    teRoot.foeMaxHp = () => teRootFoeMaxHp;
    teRoot.foolWashed = () => teRootFoolWashed;
    teRoot.foolAddedCount = () => teRootFoolAddedCount;
    teRoot.foolInHand = () => teRootFoolInHand;
    teRoot.pp = () => teRootPp;
    teRoot.ep = () => teRootEp;
    teRoot.superEp = () => teRootSuperEp;
    teRoot.superEvolvedEffectUnits = () => teRootSuperEffUnits;
    teRoot.lalaLowResNoCore = () => teRootLalaLowResNoCore;
    teRoot.ticoNormalEvolved = () => teRootTicoNormalEvo;
    teRoot.foolNormalEvolved = () => teRootFoolNormalEvo;
    teRoot.restMaxSb = () => teRootRestMaxSb;
    // 土法等非连击妖卡组在未传 --te-leaf-off 时自动采用 teProfileForDeck(deck) 隔离专有项；
    // 命令行显式传参仍覆盖 Profile，且 deck 142 连击妖与原有口径逐位一致。
    const deckProf = TE_LEAF_OFF ? null : teProfileForDeck(deck);
    const hasCli = (flag) => process.argv.includes(flag);
    const pickProf = (flag, cliVal, key) => (!TE_LEAF_OFF && deckProf && !hasCli(flag) && deckProf[key] !== undefined ? deckProf[key] : cliVal);
    const teLeaf = buildTeLeaf(leafFnWrapped, {
      bigLeftW: pickProf('--te-big-left', TE_BIG_LEFT, 'bigLeftW'),
      halfClearW: TE_HALF_CLEAR,
      superEffW: pickProf('--te-super-eff', TE_SUPER_EFF, 'superEffW'),
      drawW: pickProf('--te-draw-w', TE_DRAW_W, 'drawW'),
      drawLowW: pickProf('--te-draw-low-w', TE_DRAW_LOW_W, 'drawLowW'),
      lowHand: pickProf('--te-low-hand', TE_LOW_HAND, 'lowHand'),
      evidenceHoldPenalty: pickProf('--te-evidence-hold-penalty', TE_EVIDENCE_HOLD_PENALTY, 'evidenceHoldPenalty'),
      comboW: pickProf('--te-combo-w', TE_COMBO_W, 'comboW'),
      // ⑧ 连击门槛兑现（牌序）：权重 0 时连查表都不建，保证默认口径零开销零行为变化。
      comboGateW: pickProf('--te-combo-gate-w', TE_COMBO_GATE_W, 'comboGateW'),
      comboNeedOf: pickProf('--te-combo-gate-w', TE_COMBO_GATE_W, 'comboGateW') ? TE_COMBO_NEED_OF : null,
      comboBonusOf: pickProf('--te-combo-gate-w', TE_COMBO_GATE_W, 'comboGateW') ? TE_COMBO_BONUS_OF : null,
      engineDrawExempt: TE_ENGINE_DRAW_EXEMPT,
      rushKeepW: pickProf('--te-rush-keep-w', TE_RUSH_KEEP_W, 'rushKeepW'),
      cheapNoClearHoldBias: pickProf('--cheap-no-clear-bias', CHEAP_NO_CLEAR_HOLD_BIAS, 'cheapNoClearHoldBias'),
      cheapNoClearThreatMax: CHEAP_NO_CLEAR_THREAT_MAX,
      cheapNoClearMaxCost: CHEAP_NO_CLEAR_MAX_COST,
      cheapNoClearCards: CHEAP_NO_CLEAR_CARDS,
      kingPlayW: KING_PLAY_W,
      kingPlayMinPp: KING_PLAY_MIN_PP,
      kingPlayCards: KING_PLAY_CARDS,
      faceW: TE_FACE_W,
      facePreEvoMul: TE_FACE_PRE_EVO_MUL,
      nearLethalBonus: TE_NEAR_LETHAL,
      nearLethalHp: TE_NEAR_HP,
      evolveWasteW: pickProf('--te-evolve-waste-w', TE_EVOLVE_WASTE_W, 'evolveWasteW'),
      emblemW: pickProf('--te-emblem-w', TE_EMBLEM_W, 'emblemW'),
      emblemTrigW: pickProf('--te-emblem-trig-w', TE_EMBLEM_TRIG_W, 'emblemTrigW'),
      extraPpKeepW: TE_EXTRA_PP_KEEP_W,
      extraPpTotal: TE_EXTRA_PP_TOTAL,
      extraPpKeepTurn: TE_EXTRA_PP_KEEP_TURN,
      extraPpEarlyW: pickProf('--te-extra-pp-early-w', TE_EXTRA_PP_EARLY_W, 'extraPpEarlyW'),
      extraPpEarlyAnaW: pickProf('--te-extra-pp-early-ana-w', TE_EXTRA_PP_EARLY_ANA_W, 'extraPpEarlyAnaW'),
      extraPpEarlyUntil: pickProf('--te-extra-pp-early-until', TE_EXTRA_PP_EARLY_UNTIL, 'extraPpEarlyUntil'),
      mustClearAtkW: TE_MUST_CLEAR_W,
      mustClearHpMul: TE_MUST_CLEAR_HP_MUL,
      emblemComboW: TE_EMBLEM_COMBO_W,
      emblemComboNeed: TE_EMBLEM_COMBO_NEED,
      anaPlayW: TE_ANA_PLAY_W,
      anaCardId: pickProf('--te-ana-card-id', TE_ANA_CARD_ID, 'anaCardId'),
      anaUntilTurn: TE_ANA_UNTIL_TURN,
      anaEvoW: TE_ANA_EVO_W,
      anaHoldCheapW: pickProf('--te-ana-hold-cheap-w', TE_ANA_HOLD_CHEAP_W, 'anaHoldCheapW'),
      emblemOverComboW: pickProf('--te-emblem-over-combo-w', TE_EMBLEM_OVER_COMBO_W, 'emblemOverComboW'),
      wasteSpellW: pickProf('--te-waste-spell-w', TE_WASTE_SPELL_W, 'wasteSpellW'),
      sigilReserveW: pickProf('--te-sigil-reserve-w', TE_SIGIL_RESERVE_W, 'sigilReserveW'),
      sigilSoftCapW: pickProf('--te-sigil-soft-cap-w', 0, 'sigilSoftCapW'),
      activateOrderW: pickProf('--te-activate-order-w', TE_ACTIVATE_ORDER_W, 'activateOrderW'),
      activateBeforeQuestW: pickProf('--te-activate-before-quest-w', 0, 'activateBeforeQuestW'),
      controlHealW: pickProf('--te-control-heal-w', 0, 'controlHealW'),
      drawFirstW: pickProf('--te-draw-first-w', 0, 'drawFirstW'),
      sepSaveW: pickProf('--te-sep-save-w', 0, 'sepSaveW'),
      lalaLowResDrawW: pickProf('--te-lala-low-res-draw-w', 0, 'lalaLowResDrawW'),
      lalaDetectiveEmbW: pickProf('--te-lala-detective-emb-w', 0, 'lalaDetectiveEmbW'),
      freeActivateW: pickProf('--te-free-activate-w', 0, 'freeActivateW'),
      epGainW: pickProf('--te-ep-gain-w', 0, 'epGainW'),
      foolSuperEvoW: pickProf('--te-fool-super-evo-w', 0, 'foolSuperEvoW'),
      foolMaxHpDropW: pickProf('--te-fool-max-hp-drop-w', 0, 'foolMaxHpDropW'),
      tatraHoldW: pickProf('--te-tatra-hold-w', 0, 'tatraHoldW'),
      ticoEvoOrderW: pickProf('--te-tico-evo-order-w', 0, 'ticoEvoOrderW'),
      worldEarlyW: pickProf('--te-world-early-w', 0, 'worldEarlyW'),
      foolHoldForSuperW: pickProf('--te-fool-hold-for-super-w', 0, 'foolHoldForSuperW'),
      foolReserveSuperW: pickProf('--te-fool-reserve-super-w', 0, 'foolReserveSuperW'),
      foolPreWashHoldW: pickProf('--te-fool-pre-wash-hold-w', 0, 'foolPreWashHoldW'),
      foolPostWashDrawW: pickProf('--te-fool-post-wash-draw-w', 0, 'foolPostWashDrawW'),
      foolSevoBeforeDrawW: pickProf('--te-fool-sevo-before-draw-w', 0, 'foolSevoBeforeDrawW'),
      ticoEvoBonusW: pickProf('--te-tico-evo-bonus-w', 0, 'ticoEvoBonusW'),
      foolRestGateW: pickProf('--te-fool-rest-gate-w', 0, 'foolRestGateW'),
      foolOverdrawW: pickProf('--te-fool-overdraw-w', 0, 'foolOverdrawW'),
      foolInheritHoldW: pickProf('--te-fool-inherit-hold-w', 0, 'foolInheritHoldW'),
      foolAroHoldW: pickProf('--te-fool-aro-hold-w', 0, 'foolAroHoldW'),
      foolHoldBigOnly: pickProf('--te-fool-hold-big-only', 0, 'foolHoldBigOnly'),
      evolveTargetW: pickProf('--te-evolve-target-w', TE_EVOLVE_TARGET_W, 'evolveTargetW'),
      foeHealPivot: TE_FOE_HEAL_PIVOT,
      foeHealNames: TE_EVOLVE_TARGET_W ? TE_FOE_HEAL_NAMES() : null,
      minThreat: TE_MIN_THREAT,
      persistMul: TE_PERSIST_MUL,
      attackMul: TE_ATTACK_MUL,
      lastWordsMul: TE_LASTWORDS_MUL,
      superMul: TE_SUPER_MUL,
      immuneMul: TE_IMMUNE_MUL,
      scaryMul: TE_SCARY_MUL,
      trashMul: TE_TRASH_MUL,
      highAtkFrom: TE_HIGH_ATK_FROM,
      highAtkW: TE_HIGH_ATK_W,
      lethal: 1000,
      root: teRoot,
    });
    const teOpts = {
      valueFn: teLeaf,
      nodeCap: TE_NODE_CAP,
      ...(pickProf('--te-fool-sevo-before-draw-w', 0, 'foolSevoBeforeDrawW') ? { trackSevoOrder: true } : {}),
      perFirstCap: Number.isFinite(arm.perFirstCap) ? arm.perFirstCap : TE_PER_FIRST_CAP,
      maxMoves: 20,
      prune: Number.isFinite(arm.prune) ? arm.prune : (TE_PRUNE ? 1 : 0),
      dedupe: 1,
      drawCap: TE_DRAW_CAP,
      threatWeight: Number.isFinite(arm.threatWeight) ? arm.threatWeight : TE_THREAT,
      oppBoardAtkPenalty: Number.isFinite(arm.oppBoardAtkPenalty) ? arm.oppBoardAtkPenalty : TE_OPP_ATK,
      wastePpPenalty: Number.isFinite(arm.wastePpPenalty) ? arm.wastePpPenalty : TE_WASTE_PP,
      penaltyGapMin: Number.isFinite(arm.penaltyGapMin) ? arm.penaltyGapMin : 0,
      penaltyOnMustClear: arm.penaltyOnMustClear ? 1 : 0,
      // ⑧ 开启时叶值依赖「门槛兑现计数」（`gateFire`，扫 moves 数出来的、纯顺序依赖），
      // 去重 key 必须同源带上它，否则「枝叶@3」这类高分线会被当成已访问状态剪掉（§8.34）。
      comboNeedOf: TE_COMBO_GATE_W ? TE_COMBO_NEED_OF : null,
    };
    // 廉价门控（`arm.gateGapMin>0` 时才启用）：先用零搜索的场攻差判断「这回合到底
    // 扛不扛得住」，不扛不住才去跑枚举。
    //
    // 这是用户要的「不 DFS，直接算场攻，差得太多才判定需要解场」：
    // - 门控量 = `assessThreat(st).threatAtk - myBoardAtk`（敌方场面攻击力减我方场面攻击力），
    //   纯整数算术，O(场上随从)，比 enumerateTurnEnds 便宜四五个数量级；
    // - 不开门 ⇒ 直接走 A4（生产口径），既省掉 DFS，也避免了「无条件强制解场」
    //   在抢脸/囤资源回合掉 13.6pp 的老问题。
    const gateGapMin = Number.isFinite(arm.gateGapMin) ? arm.gateGapMin : 0;
    const gateMustClear = arm.gateMustClear ? 1 : 0;
    const a4 = (st) => {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
    return (st) => {
      // 回合起点参照量：解场罚的「解一半」分母、过牌罚的净增基线、斩杀罚的直伤起点。
      // 每次决策重填——叶值是整棵枚举树共用同一个函数，靠这三个可变变量拿到「本次决策的起点」。
      if (TE_BIG_LEFT || TE_HALF_CLEAR || TE_EMBLEM_OVER_COMBO_W)
        teRootBig = boardThreat(st?.opponent?.board, TE_THREAT_CFG).count;
      if (TE_DRAW_W || TE_DRAW_LOW_W) teRootHand = Array.isArray(st?.me?.hand) ? st.me.hand.length : 0;
      if (TE_DRAW_W || TE_DRAW_LOW_W) teRootDeck = Number(st?.me?.deckCount ?? 0) || 0;
      if (TE_EVOLVE_WASTE_W || TE_EMBLEM_W || TE_EVOLVE_TARGET_W) {
        const em = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
        const activeEm = em.filter((e) => e && !e.expired);
        teRootEmblems = activeEm.length;
        teRootEmblemNames = new Set(activeEm.map((e) => String(e.name ?? '')).filter(Boolean));
      }
      if (TE_FACE_W || TE_NEAR_LETHAL) teRootFoeHp = Number(st?.opponent?.health ?? 0) || 0;
      // ⑧-b / ⑧-c 额外 PP 早用罚的起点：本决策点已经花掉的额外 PP 次数。
      if (TE_EXTRA_PP_KEEP_W || TE_EXTRA_PP_EARLY_W || TE_EXTRA_PP_EARLY_ANA_W)
        teRootExtraPp = Number(st?.me?.extraPp?.uses ?? 0) || 0;
      // ⑨ 的起点：本决策点场上**已进化**的存活单位数（进化是原地置位，数量差 = 本次新增）。
      if (TE_EVOLVE_TARGET_W) {
        const b = Array.isArray(st?.me?.board) ? st.me.board : [];
        teRootEvolved = b.filter((u) => u && (Number(u.health) || 0) > 0 && u.evolved === true).length;
      }
      // ⑫ 的起点：手上有白名单牌（默认鹿王）、场上还没有、PP 够打 ⇒ 本回合「该打」。
      // 因为是每个决策点重算，真的打出之后手牌里就没了、本项自动转 false，
      // 所以只会对「整回合都没打」的方案发罚，不会对「已经打了」的再罚一次。
      if (KING_PLAY_W && KING_PLAY_CARDS) {
        const ids = new Set(KING_PLAY_CARDS);
        const idOf = (x) => Number(x?.cardId ?? x?.id);
        const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
        const board = Array.isArray(st?.me?.board) ? st.me.board : [];
        const handHas = hand.some((c) => ids.has(idOf(c)));
        const boardHas = board.some((u) => u && (Number(u.health) || 0) > 0 && ids.has(idOf(u)));
        const pp = Number(st?.me?.resource ?? 0) || 0;
        teRootKingReady = handHas && !boardHas && pp >= KING_PLAY_MIN_PP;
      }
      // ⑮-b / ⑧-c 的起点：决策这一刻手上有没有安娜提玛（`--te-ana-card-id`，默认 10714110）。
      if (TE_ANA_EVO_W || TE_EXTRA_PP_EARLY_ANA_W || TE_EMBLEM_OVER_COMBO_W || (deckProf?.extraPpEarlyAnaW > 0)) {
        const wantId = String(pickProf('--te-ana-card-id', TE_ANA_CARD_ID, 'anaCardId'));
        const hand0 = Array.isArray(st?.me?.hand) ? st.me.hand : [];
        teRootAnaInHand = hand0.some((c) => String(c?.cardId ?? c?.id ?? '') === wantId);
      }
      // ⑧ 门槛兑现的起点连击数（回合中重搜必须保留前面已打出的连击计数）。
      if (TE_COMBO_GATE_W) {
        teRootCombo = Number(st?.me?.counters?.combo ?? 0) || 0;
      }
      // ⑪ 不乱交 1 费与 ⑱ 土法防空打法术的起点敌方最大威胁与我血。
      {
        let top = 0;
        for (const u of Array.isArray(st?.opponent?.board) ? st.opponent.board : []) {
          if (!u || !((Number(u.health) || 0) > 0)) continue;
          top = Math.max(top, Number(u.attack ?? u.atk) || 0, Number(u.health) || 0);
        }
        teRootFoeTopThreat = top;
        teRootMyHp = Number(st?.me?.health ?? 20) || 0;
        teRootFoeMaxHp = Number(st?.opponent?.maxHealth ?? 20) || 20;
        teRootFoolAddedCount = Number(st?.me?.deckAddedCount ?? 0) || 0;
        teRootFoolWashed = teRootFoolAddedCount >= 10;
        const handListF = Array.isArray(st?.me?.hand) ? st.me.hand : [];
        teRootFoolInHand = handListF.filter((c) => Number(c?.cardId ?? c?.id) === 10534110).length;
        teRootPp = Number(st?.me?.resource ?? 0) || 0;
        teRootEp = Number(st?.me?.epRemaining ?? st?.me?.evolvePoints ?? 0) || 0;
        teRootSuperEp = Number(st?.me?.sepRemaining ?? st?.me?.superEvolvePoints ?? 2);
        teRootSuperEffUnits = (Array.isArray(st?.me?.board) ? st.me.board : [])
          .filter((u) => {
            if (!u || !((Number(u.health) || 0) > 0) || u.superEvolved !== true) return false;
            try { return Boolean(effectsOf(u)?.onSuperEvolve); } catch { return false; }
          }).length;
        {
          const turnB = Number(st?.turn) || 0;
          const hasLalaHand = handListF.some((c) => Number(c?.cardId ?? c?.id) === 10734110);
          const hasHighCard = handListF.some((c) => (Number(c?.cost ?? 0) || 0) >= 5);
          const embListB = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
          const hasLalaEmb = embListB.some((e) => e && !e.expired && String(e.name ?? '').includes('拉拉安瑟姆'));
          teRootLalaLowResNoCore = turnB >= 6 && !hasLalaHand && !hasLalaEmb && !hasHighCard;
        }
        let maxRest = -1;
        for (const c of handListF) {
          if (Number(c?.cardId ?? c?.id) === 10833310) {
            maxRest = Math.max(maxRest, Number(c?.counters?.spellboost ?? 0) || 0);
          }
        }
        teRootRestMaxSb = maxRest;
        const bF = Array.isArray(st?.me?.board) ? st.me.board : [];
        teRootTicoNormalEvo = bF.filter((u) => u && (Number(u.health) || 0) > 0 && Number(u.cardId ?? u.id) === 10833110 && u.evolved === true && u.superEvolved !== true).length;
        teRootFoolNormalEvo = bF.filter((u) => u && (Number(u.health) || 0) > 0 && Number(u.cardId ?? u.id) === 10534110 && u.evolved === true && u.superEvolved !== true).length;
      }
      // 窗口必须在枚举前、按**决策状态**判一次。`lethalMode=0` 时整段跳过。
      if (lethalMode) {
        lwStartHp = Number(st?.opponent?.health ?? 0) || 0;
        try {
          lwActive = inLethalRange(st, ruleset, lwMargin) === true;
        } catch {
          lwActive = false;
        }
        if (lwActive) teStat.lwOn = (teStat.lwOn ?? 0) + 1;
      }
      if (gateGapMin > 0 || gateMustClear) {
        const th = assessThreat(st);
        const gap0 = (Number(th.threatAtk) || 0) - (Number(th.myBoardAtk) || 0);
        const open = gateMustClear ? th.mustClear === true && gap0 >= (gateGapMin || 0) : gap0 >= gateGapMin;
        if (!open) {
          teStat.gatedOut = (teStat.gatedOut ?? 0) + 1;
          return a4(st);
        }
      }
      const t0 = performance.now();
      const r = enumerateTurnEnds(st, ruleset, teOpts);
      teStat.ms += performance.now() - t0;
      teStat.calls += 1;
      teStat.nodes += r.nodes;
      teStat.ends += r.ends;
      if (!r.exact) teStat.inexact += 1;
      // `perFirstCap > 0` 时截断只影响「每个首步扫多深」，不再影响「扫不扫」——
      // 旧行为下被饿死的首步现在一定被评估过，首步可信度与 exact 不是同一件事。
      // 因此开 `--te-pf-nofallback` 时把截断结果也交出去（默认仍遵循纪律 3）。
      if ((r.exact || TE_PF_NOFALLBACK) && r.index != null) {
        const acts = enumerateActions(st, ruleset);
        const a = acts[r.index];
        if (a) return a;
      }
      teStat.fallback += 1;
      return a4(st);
    };
  }
  // 【perfirst —— A4 候选集 + 全枚举续演】这是 A7 家族里唯一**候选集严格包含 A4** 的形态。
  //
  // 结构诊断（48 个 vs39 漏解局面，`tmp_pp_depth.mjs --perfirst`）：
  //   · A7 单独跑：首步与 A4 分歧 34/48（71%），但 A7 的候选取「全集叶端」、按首步聚合后
  //     与 A4 等价，叶值却更浅 —— 所以 §8.5 的 −16/−21pp 是结构性的，调参救不了；
  //   · 把 A7 的叶值换成真引擎 rollout 精排（`--hybrid 8`）只修好 2 个（71%→67%），
  //     ⇒ 病根不是叶值语义，是搜索形状；
  //   · perfirst（保留 A4 的全部首步，只把「首步之后」从贪心换成全枚举最优叶端）
  //     仍然是 67% 分歧，但**用同一个 12 步 rollout 终局面做纯战术对比**时：
  //       我方场攻 5.96 vs A4 3.33；敌方场攻 2.42 vs A4 4.63；敌场攻更低 31:1。
  //     这条是唯一不依赖 Φ 口径的证据链（A7/A4 的分数不同尺度，不可直接比）。
  //
  // 三条纪律与 A7 相同：叶值同源、`index` 只回 `enumerateActions` 的同一张表、
  // `exact=false` 一律回落 A4。
  if (arm.kind === 'perfirst') {
    const leafFn = opts.valueFn ?? ((s) => positionValue(s, opts));
    const pfSteps = Number.isFinite(arm.rolloutSteps) ? arm.rolloutSteps : (Number.isFinite(opts.steps) ? opts.steps : 12);
    const pfOpts = {
      valueFn: leafFn,
      nodeCap: Number.isFinite(arm.nodeCap) ? arm.nodeCap : TE_NODE_CAP,
      maxMoves: 20,
      prune: Number.isFinite(arm.prune) ? arm.prune : (TE_PRUNE ? 1 : 0),
      dedupe: 1,
      drawCap: TE_DRAW_CAP,
      threatWeight: Number.isFinite(arm.threatWeight) ? arm.threatWeight : TE_THREAT,
      oppBoardAtkPenalty: Number.isFinite(arm.oppBoardAtkPenalty) ? arm.oppBoardAtkPenalty : TE_OPP_ATK,
      wastePpPenalty: Number.isFinite(arm.wastePpPenalty) ? arm.wastePpPenalty : TE_WASTE_PP,
      penaltyGapMin: Number.isFinite(arm.penaltyGapMin) ? arm.penaltyGapMin : 0,
      penaltyOnMustClear: arm.penaltyOnMustClear ? 1 : 0,
      perFirst: 1,
      // 同 teOpts：⑧ 开时去重 key 必须带上 `gateFire`（§8.34）。
      comboNeedOf: TE_COMBO_GATE_W ? TE_COMBO_NEED_OF : null,
    };
    const a4pf = (st) => {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
    return (st) => {
      const t0 = performance.now();
      const r = enumerateTurnEnds(st, ruleset, pfOpts);
      teStat.ms += performance.now() - t0;
      teStat.calls += 1;
      teStat.nodes += r.nodes;
      teStat.ends += r.ends;
      if (!r.exact) teStat.inexact += 1;
      if (!r.exact || !r.perFirst || !r.perFirst.size) {
        teStat.fallback += 1;
        return a4pf(st);
      }
      let bestK = null;
      let bestV = -Infinity;
      for (const [k, e] of r.perFirst) {
        let v = -Infinity;
        try {
          v = leafFn(rolloutTo(e.st, ruleset, { ...opts, steps: pfSteps }).state);
        } catch (err) {
          v = -Infinity;
        }
        if (v > bestV) {
          bestV = v;
          bestK = k;
        }
      }
      if (bestK === -1) return { type: 'END_TURN' };
      const acts = enumerateActions(st, ruleset);
      const a = bestK == null ? null : acts[bestK];
      if (a) return a;
      teStat.fallback += 1;
      return a4pf(st);
    };
  }
  // 回合内束搜索（R5/D）：每个首步候选保留 width 条前缀，叶值与 A4 同源。
  // width=1 ≈ A4 的贪心口径（可用来验证实现自洽），width 越大越接近穷举。
  if (arm.kind === 'beam') {
    const beamOpts = { ...opts };
    if (BEAM_WIDTH !== null) beamOpts.beamWidth = BEAM_WIDTH;
    else if (Number.isFinite(arm.beamWidth)) beamOpts.beamWidth = arm.beamWidth;
    if (BEAM_DEPTH !== null) beamOpts.beamDepth = BEAM_DEPTH;
    else if (Number.isFinite(arm.beamDepth)) beamOpts.beamDepth = arm.beamDepth;
    return (st) => {
      const { actions, scores } = scoreCandidatesBeam(st, ruleset, beamOpts);
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    };
  }
  // 本回合穷举（solveTurn）。**必须单开一支**：scoreCandidates 的 mode 只有
  // 'heuristic'|'search'，传 'deep' 会走进 `mode !== 'search'` 的裸 heuristic 分支，
  // 静默退化成 heuristic——历史上 ARMS.deep 就是这么一直没真正搜过的。
  if (arm.kind === 'deep') {
    const nodeCap = DEEP_NODE_CAP ?? (Number.isFinite(arm.nodeCap) ? arm.nodeCap : undefined);
    return (st) => {
      const t0 = performance.now();
      const r = solveTurn(st, ruleset, {
        ...opts,
        ...(nodeCap ? { nodeCap } : {}),
        lethalPlan: !!arm.lethalPlan,
      });
      deepStat.ms += performance.now() - t0;
      deepStat.calls += 1;
      // opt-in：按剩余 PP 分组，记录这一档的平均深度/节点数与超预算率。
      let bucket = null;
      if (DEEP_DIAG) {
        const res = Number(st?.me?.resource) || 0;
        bucket = deepHist.get(res);
        if (!bucket) {
          bucket = { calls: 0, aborted: 0, nodes: 0, depth: 0, branch: 0 };
          deepHist.set(res, bucket);
        }
        bucket.calls += 1;
        bucket.branch += enumerateActions(st, ruleset).filter((a) => a?.type !== 'END_TURN').length;
        if (r.aborted) bucket.aborted += 1;
        else {
          bucket.nodes += r.nodes;
          bucket.depth += r.depth;
        }
        // 高 PP 档采样：这些正是「覆盖不到」的决策点，量出它们到底多大。
        if (DEEP_SAMPLE && (Number(st?.me?.resource) || 0) >= 7 && deepSamples.length < DEEP_SAMPLE) {
          const acts0 = enumerateActions(st, ruleset);
          const kinds = {};
          for (const a of acts0) {
            const k = a?.type ?? '?';
            kinds[k] = (kinds[k] ?? 0) + 1;
          }
          const t1 = performance.now();
          const big = solveTurn(st, ruleset, { ...opts, valueFn: () => 0, nodeCap: 200000, lethalPlan: !!arm.lethalPlan });
          deepSamples.push({
            res: Number(st?.me?.resource) || 0,
            hand: (st?.me?.hand ?? []).length,
            myUnits: (st?.me?.board ?? []).length,
            oppUnits: (st?.opponent?.board ?? []).length,
            myAmulets: (st?.me?.amulets ?? []).length,
            branch: acts0.length,
            kinds,
            nodes: big.nodes,
            depth: big.depth,
            capped: big.aborted,
            ms: performance.now() - t1,
          });
        }
      }
      if (r.aborted || !(r.index >= 0)) {
        // 预算耗尽的回退目标必须与搜索用**同一张叶值**。回退到裸 heuristic 等于把
        // 那部分决策从 Φ+λV 直接降级成纯 Φ：r12mix1 有 76.9%，纯 Φ 只有 64.4%，
        // 23% 的超预算率乘上这个落差就是 3pp 起步的白送。所以这里默认按 valueFn
        // （即 λ 混合后的 Φ+λV）做 1-ply 静态打分，等价于「这步不搜，但仍用最好的
        // 那张表」。`--deep-fallback heuristic` 可复现旧行为做对照。
        deepStat.aborted += 1;
        const acts = enumerateActions(st, ruleset);
        if (DEEP_FALLBACK === 'rollout') {
          // 回退到 A4（12 步贪心 rollout，叶值与该臂同一张表/同一量纲）。
          const { actions: racts, scores: rscores } = scoreCandidatesRollout(st, ruleset, opts);
          const picked = racts[argmaxIndex(rscores)];
          if (picked) return picked;
        }
        if (DEEP_FALLBACK === 'value') {
          const val = (nx) => (typeof opts.valueFn === 'function' ? opts.valueFn(nx) : positionValue(nx, opts));
          let bi = -1;
          let bv = -Infinity;
          for (let i = 0; i < acts.length; i += 1) {
            let nx;
            try {
              nx = applyActionLocally(st, acts[i], ruleset);
            } catch {
              nx = st;
            }
            const v = val(nx ?? st);
            if (v > bv) {
              bv = v;
              bi = i;
            }
          }
          if (bi >= 0) return acts[bi];
        }
        const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', opts);
        return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
      }
      deepStat.nodes += r.nodes;
      deepStat.depth += r.depth;
      // solveTurn 只返回下标（相对它自己那次 enumerateActions 的顺序）。同输入同顺序
      // 是本 bench 全程依赖的前提，故这里重枚举一次取回动作对象。
      const acts = enumerateActions(st, ruleset);
      return acts[r.index] ?? { type: 'END_TURN' };
    };
  }

  // heur / search 走 scoreCandidates 的 mode 分支，表通过 opts 透传
  const mode = arm.kind === 'heur' ? 'heuristic' : arm.kind;
  return (st) => {
    const { actions, scores } = scoreCandidates(st, ruleset, mode, opts);
    return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  };
}

const oppDecider = deciderFor(OPP_NAME);

// ---- 诊断：我方决策是否真的被采纳 ----
// 「胜率异常低」在本项目里 90% 不是策略弱，是我方选择没被执行层接受
// （下标错位 / 枚举分叉 / 异常被吞）。这几个计数是唯一能区分二者的证据。
const diag = { picks: 0, fallback: 0, err: null };

/**
 * 跑一个 (seed, arm) 格子。返回胜/负/平。
 *
 * `choice` 必须是**候选数组的下标**，而两个 decider 内部各自重新枚举了一遍动作。
 * 二者顺序一致是既有前提（`tmp_auc_phi` 等工具都这么用），但一旦不一致就会静默
 * 打错动作、胜率还看不出异常。所以下面加了下标越界就退回 END_TURN 的兜底。
 */
async function runCell(seed, armName) {
  diag.picks = 0;
  diag.fallback = 0;
  diag.err = null;
  deepStat.calls = 0;
  deepStat.aborted = 0;
  deepStat.nodes = 0;
  deepStat.depth = 0;
  deepStat.ms = 0;
  deepHist.clear();
  deepSamples.length = 0;
  BEAM_STATS.nodes = 0;
  BEAM_STATS.calls = 0;
  BEAM_STATS.ms = 0;
  teStat.calls = 0;
  teStat.fallback = 0;
  teStat.inexact = 0;
  teStat.nodes = 0;
  teStat.ends = 0;
  teStat.ms = 0;
  const mine = deciderFor(armName);
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: DECK_POOL,
    cardIdx,
    numEnvs: K,
    seed,
    maxTurns: MAX_TURNS,
    deckMode: DECK_MODE,
    seatMode: SEAT_MODE,
    opponentDecider: oppDecider,
    mulligan: MULLIGAN_KEEP ? { keep: MULLIGAN_KEEP, rngXor: MULLIGAN_RNG_XOR } : null,
  });
  let w = 0;
  let l = 0;
  let d = 0;
  let bad = 0;
  const endSamples = [];
  const guard = Math.ceil((GAMES * 200) / K) + 200;
  for (let s = 0; s < guard && w + l + d < GAMES; s += 1) {
    // observe() 必须在每轮开头：env 内部缓冲会被 step 覆写，读到过期帧会让动作
    // 被试算校验成批拒掉（表现为「平均 1.5 步/局」这种莫名其妙的结果）。
    await env.observe();
    const choice = new Int32Array(K);
    for (let i = 0; i < K; i += 1) {
      const st = env.stateAt[i];
      const acts = env.actions[i];
      if (!st || !Array.isArray(acts) || acts.length === 0) {
        choice[i] = -1;
        continue;
      }
      let a = -1;
      try {
        let picked = mine(st);
        if (WILL_MODE >= 0 && Array.isArray(acts)) {
          const forced = acts.find(
            (x) => x && x.type === 'PLAY_CARD' && Number(x.cardId) === 10803310
              && (Number.isInteger(x.modeIndex) ? x.modeIndex : -1) === WILL_MODE,
          );
          if (forced) {
            if (actionKey(forced) !== actionKey(picked)) WILL_STATS.forced += 1;
            picked = forced;
          }
        }
        // 打法级计数（--diag 1）：只回答「这张牌到底打没打、模式选的是哪一支」，
        // 不参与任何打分。愚者/传承的意志是 deck 64 唯一的减上限来源，
        // 光看终局血量上限只能反推张数，看不到「3 选 1 选了哪支」。
        if (DIAG_ON && picked && picked.type === 'PLAY_CARD') {
          const cid = Number(picked.cardId);
          if (cid === 10534110) DIAG_CNT.fool += 1;
          else if (cid === 10803310) {
            DIAG_CNT.wills += 1;
            const mi = Number.isInteger(picked.modeIndex) ? picked.modeIndex : -1;
            DIAG_CNT.willModes[mi] = (DIAG_CNT.willModes[mi] ?? 0) + 1;
          } else if (cid === 10834110 || cid === 10534120) DIAG_CNT.finisher += 1;
        }
        // 超进化去向（--diag 1）：deck 64 的超进化只有留给愚者才有意义
        // （愚者的【超进化时】往牌库塞 10 张愚者，是减上限的唯一可持续来源）。
        // 只统计，不参与打分；目标按 attackerIndex 回查当前场面。
        if (DIAG_ON && picked && picked.type === 'EVOLVE' && picked.mode === 'super') {
          DIAG_CNT.sep += 1;
          const bd0 = Array.isArray(st?.me?.board) ? st.me.board : [];
          const tg = bd0[Number(picked.attackerIndex)];
          if (Number(tg?.cardId) === 10534110) DIAG_CNT.sepFool += 1;
          else DIAG_CNT.sepOther += 1;
        }
        if (picked && acts) {
          // 用 actionKey 反查：不能假定「decider 内部重新枚举的顺序」与 env 暴露的
          // 候选顺序一致 —— 一旦不一致，按下标执行等于随机打牌，而且胜负看起来
          // 只是「策略变弱」，没有任何报错。
          const k = actionKey(picked);
          for (let j = 0; j < acts.length; j += 1) {
            if (actionKey(acts[j]) === k) {
              a = j;
              break;
            }
          }
        }
      } catch (e) {
        if (!diag.err) diag.err = `${e?.message ?? e}\n${String(e?.stack ?? '').split('\n').slice(1, 4).join('\n')}`;
        a = -1;
      }
      if (!Number.isInteger(a) || a < 0 || a >= acts.length) {
        diag.fallback += 1;
        const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
        a = endIdx >= 0 ? endIdx : acts.length - 1;
      }
      diag.picks += 1;
      // 只数 A7（`ends` 系）臂：heur 臂本来就爱烧额外 PP，混在一起就看不出是谁。
      // 用 `acts[a]` 而不是 `picked`：`picked` 只在 try 块内可见，且回落时也要算。
      if (acts?.[a]?.type === 'USE_EXTRA_PP' && ARMS[armName]?.kind === 'ends') {
        TE_EXTRA_PP_USED += 1;
        // 首次动用打一行诊断：座位口径是否真的按预期生效，只能靠这个数确认。
        if (TE_EXTRA_PP_USED === 1) {
          process.stdout.write(
            `  [diag] A7 首次 USE_EXTRA_PP：seed=${seed} 局内第 ${diag.picks} 决策点，`
            + `mySeat=${st?.mySeat} T${st?.turn} extraPp=${JSON.stringify(st?.me?.extraPp)}`
            + ` seatMode=${SEAT_MODE}\n`,
          );
        }
      }
      choice[i] = a;
    }
    const { termReason, termInfo } = await env.step(choice);
    for (let i = 0; i < K; i += 1) {
      const t = termReason[i];
      if (t === null) continue;
      if (t === 'me') w += 1;
      else if (t === 'opponent') l += 1;
      else if (t === 'draw') d += 1;
      else bad += 1;
      if (DIAG_ON) {
        // 必须用 termInfo（step 内 _resetOne 之前抓的），不能读 stateAt：
        // 那已经是重开后的新一局，胜局里会看到「对手还剩 3.5 血」这种鬼数据。
        const ti = termInfo?.[i];
        const h = ti?.health ?? null;
        endSamples.push({
          res: t,
          reason: ti?.reason ?? '',
          turn: Number(ti?.turns?.me ?? ti?.turns?.opponent ?? 0) || 0,
          myHp: Number(h?.me ?? NaN),
          oppHp: Number(h?.opponent ?? NaN),
          meMax: Number(h?.meMax ?? NaN),
          oppMax: Number(h?.opponentMax ?? NaN),
        });
      }
    }
  }
  if (DIAG_ON) {
    const avg = (xs, f) => (xs.length ? xs.reduce((a, b) => a + (Number.isFinite(f(b)) ? f(b) : 0), 0) / xs.length : NaN);
    const win = endSamples.filter((e) => e.res === 'me');
    const los = endSamples.filter((e) => e.res === 'opponent');
    const drw = endSamples.filter((e) => e.res !== 'me' && e.res !== 'opponent');
    process.stdout.write(
      `DIAG\t${armName}\tseed=${seed}\t`
        + `胜${win.length}(turn ${avg(win, (e) => e.turn).toFixed(1)}, 对手剩血 ${avg(win, (e) => e.oppHp).toFixed(1)})\t`
        + `负${los.length}(turn ${avg(los, (e) => e.turn).toFixed(1)}, 对手剩血 ${avg(los, (e) => e.oppHp).toFixed(1)}, `
        + `对手上限 ${avg(los, (e) => e.oppMax).toFixed(1)}, 我方剩血 ${avg(los, (e) => e.myHp).toFixed(1)})\t`
        + `平${drw.length}\t`
        + `回合耗尽${endSamples.filter((e) => e.reason === 'max_turns_reached').length}\t`
        + `对手上限(全部) ${avg(endSamples, (e) => e.oppMax).toFixed(1)}\n`,
    );
    {
      const per = (n) => (n / Math.max(1, endSamples.length)).toFixed(2);
      const modes = Object.entries(DIAG_CNT.willModes)
        .sort((a, b) => Number(a[0]) - Number(b[0]))
        .map(([k, v]) => `mode${k}=${v}`)
        .join(' ');
      process.stdout.write(
        `DIAGCNT\t${armName}\tseed=${seed}\t`
          + `愚者出场 ${DIAG_CNT.fool}(${per(DIAG_CNT.fool)}/局)\t`
          + `传承的意志 ${DIAG_CNT.wills}(${per(DIAG_CNT.wills)}/局) [${modes}]\t`
          + `终结牌 ${DIAG_CNT.finisher}(${per(DIAG_CNT.finisher)}/局)\t`
          + `超进化 ${DIAG_CNT.sep}(${per(DIAG_CNT.sep)}/局) [给愚者 ${DIAG_CNT.sepFool}, 给别的 ${DIAG_CNT.sepOther}]\n`,
      );
      // 每 seed 清一次：DIAG_CNT 是全局的，不清就会把上一个 seed 的量滚进本 seed 的均值。
      DIAG_CNT.fool = 0;
      DIAG_CNT.wills = 0;
      DIAG_CNT.finisher = 0;
      DIAG_CNT.sep = 0;
      DIAG_CNT.sepFool = 0;
      DIAG_CNT.sepOther = 0;
      DIAG_CNT.willModes = Object.create(null);
    }
  }
  if (WILL_MODE >= 0) {
    process.stdout.write(`WILL\t传承的意志强制 mode=${WILL_MODE}\t被改动决策 ${WILL_STATS.forced} 次\n`);
  }
  return {
    seed,
    arm: armName,
    w,
    l,
    d,
    bad,
    n: w + l + d,
    winRate: w / Math.max(1, w + l) * 100,
    fb: diag.fallback,
    picks: diag.picks,
    err: diag.err,
    rej: env.stats.rejected,
    badIdx: env.stats.badIndex,
    deep: deepStat.calls
      ? {
          calls: deepStat.calls,
          aborted: deepStat.aborted,
          abortRate: (deepStat.aborted / deepStat.calls) * 100,
          nodes: deepStat.nodes / Math.max(1, deepStat.calls - deepStat.aborted),
          depth: deepStat.depth / Math.max(1, deepStat.calls - deepStat.aborted),
          ms: deepStat.ms / Math.max(1, deepStat.calls),
        }
      : null,
    // 仅 --deep-diag 1 时有值：按剩余 PP 分档，回答「深度是被预算卡住还是被局面卡住」。
    te: teStat.calls
      ? {
          calls: teStat.calls,
          fallback: teStat.fallback,
          fallbackRate: (teStat.fallback / teStat.calls) * 100,
          inexact: teStat.inexact,
          nodes: teStat.nodes / teStat.calls,
          ends: teStat.ends / teStat.calls,
          ms: teStat.ms / teStat.calls,
        }
      : null,
    deepHist: DEEP_DIAG && deepHist.size
      ? [...deepHist.entries()]
          .sort((a, b) => b[0] - a[0])
          .map(([res, h]) => ({
            res,
            calls: h.calls,
            abortRate: (h.aborted / Math.max(1, h.calls)) * 100,
            branch: h.branch / Math.max(1, h.calls),
            nodes: h.nodes / Math.max(1, h.calls - h.aborted),
            depth: h.depth / Math.max(1, h.calls - h.aborted),
          }))
      : null,
    deepSamples: DEEP_SAMPLE && deepSamples.length ? deepSamples.map((s) => ({ ...s })) : null,
  };
}

// ---- 跑满 seed × arm ----
const table = new Map(); // arm -> [{seed, winRate}]
for (const arm of ARM_NAMES) table.set(arm, []);
process.stdout.write(
  `=== bench：deck ${DECK_INDEX} ${deck?.name ?? '?'}  对手 ${OPP_NAME}` +
    (OPP_DECK_INDEX >= 0
      ? ` × deck ${OPP_DECK_INDEX} ${oppDeck?.name ?? '?'}（异卡组对位）`
      : '  镜像') +
    // 原来这里硬写「两座位各半」，但 `alternate` 其实只按 seed 定一个座位 ——
    // 日志撒谎会让「双方都 <50%」这种不可能的结果看起来正常。打真实座位。
    ` / 座位 ${SEAT_MODE === 'split' ? '格内各半' : `按 seed 固定（${((SEED_LIST[0] >>> 17) & 1) ? 'second' : 'first'} 起）`} ===\n` +
    `  每格 ${GAMES} 局，K=${K}，seed ${SEED_LIST.join('/')}\n`,
);
for (const seed of SEED_LIST) {
  for (const arm of ARM_NAMES) {
    const cell = await runCell(seed, arm);
    table.get(arm).push(cell);
    process.stdout.write(
      `  seed ${seed}  ${arm.padEnd(10)} 胜 ${cell.w} / 负 ${cell.l} / 平 ${cell.d}` +
        `${cell.bad ? ` / 异常 ${cell.bad}` : ''}  胜率 ${cell.winRate.toFixed(2)}%` +
        `  [决策 ${cell.picks} 次，兜底 ${cell.fb}，执行拒绝 ${cell.rej}，坏下标 ${cell.badIdx}]\n`,
    );
    if (cell.err) process.stdout.write(`    !! 决策异常：${cell.err.replace(/\n/g, ' | ')}\n`);
    if (cell.deep) {
      const d = cell.deep;
      process.stdout.write(
        `    [deep 调用 ${d.calls} 次，超预算 ${d.aborted}（${d.abortRate.toFixed(1)}%）` +
          `，可用步均 nodes ${d.nodes.toFixed(0)} / depth ${d.depth.toFixed(1)}` +
          `，单步 ${d.ms.toFixed(1)} ms]\n`,
      );
      if (cell.deepHist) {
        process.stdout.write('    剩余PP  决策   首步分支  超预算%   可用步 nodes  depth\n');
        for (const h of cell.deepHist) {
          process.stdout.write(
            `    ${String(h.res).padStart(6)}  ${String(h.calls).padStart(5)}  ` +
              `${h.branch.toFixed(1).padStart(8)}  ${h.abortRate.toFixed(1).padStart(7)}%  ` +
              `${h.nodes.toFixed(0).padStart(12)}  ${h.depth.toFixed(1).padStart(5)}\n`,
          );
        }
      }
      if (cell.deepSamples) {
        // 高 PP 决策点采样：分支构成 + 解完这棵树真实需要多少节点。
        process.stdout.write('    [高PP采样] PP 手 我场 敌场 我护符 首步分支 | 动作构成 | 全解 nodes depth 超20万? ms\n');
        for (const s of cell.deepSamples) {
          const kinds = Object.entries(s.kinds)
            .sort((a, b) => b[1] - a[1])
            .map(([k, v]) => `${k}${v}`)
            .join(' ');
          process.stdout.write(
            `      ${String(s.res).padStart(2)}  ${String(s.hand).padStart(2)}  ${String(s.myUnits).padStart(3)}  ` +
              `${String(s.oppUnits).padStart(3)}  ${String(s.myAmulets).padStart(5)}  ${String(s.branch).padStart(7)} | ` +
              `${kinds.padEnd(40)} | ${String(s.nodes).padStart(8)} ${String(s.depth).padStart(5)}  ` +
              `${String(s.capped).padEnd(6)} ${s.ms.toFixed(0)} ms\n`,
          );
        }
        const capped = cell.deepSamples.filter((s) => s.capped).length;
        process.stdout.write(
          `      样本 ${cell.deepSamples.length} 个，其中 ${capped} 个在 20 万节点内**仍解不完**` +
            `（中位分支 ${cell.deepSamples.map((s) => s.branch).sort((a, b) => a - b)[(cell.deepSamples.length - 1) >> 1]}）\n`,
        );
      }
    }
  }
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const sd = (xs) => {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
// 小样本 t 双侧 0.975 临界值；S>11 用 1.96 近似（那时已经够多 seed 了）
const T975 = [NaN, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228];
const tCrit = (df) => (df >= 1 && df < T975.length ? T975[df] : 1.96);

process.stdout.write(`\n=== 各臂胜率（S=${SEED_LIST.length} seed）===\n`);
process.stdout.write(`  ${'arm'.padEnd(10)} ${'均值'.padStart(7)} ${'SD(seed)'.padStart(9)} ${'SE'.padStart(6)} ${'min'.padStart(7)} ${'max'.padStart(7)} ${'极差'.padStart(6)}\n`);
const summary = [];
for (const arm of ARM_NAMES) {
  const rs = table.get(arm).map((c) => c.winRate);
  const m = mean(rs);
  const s = sd(rs);
  const se = Number.isFinite(s) ? s / Math.sqrt(rs.length) : NaN;
  const row = {
    arm,
    label: ARMS[arm].label,
    mean: m,
    sd: s,
    se,
    min: Math.min(...rs),
    max: Math.max(...rs),
    range: Math.max(...rs) - Math.min(...rs),
    perSeed: rs,
    deep: (() => {
      const ds = table.get(arm).map((c) => c.deep).filter(Boolean);
      if (!ds.length) return null;
      const mm = (k) => ds.reduce((a, b) => a + b[k], 0) / ds.length;
      return { abortRate: mm('abortRate'), nodes: mm('nodes'), depth: mm('depth'), ms: mm('ms'), calls: mm('calls') };
    })(),
  };
  summary.push(row);
  process.stdout.write(
    `  ${arm.padEnd(10)} ${m.toFixed(2).padStart(7)} ${(Number.isFinite(s) ? s : 0).toFixed(2).padStart(9)}` +
      ` ${(Number.isFinite(se) ? se : 0).toFixed(2).padStart(6)} ${row.min.toFixed(2).padStart(7)}` +
      ` ${row.max.toFixed(2).padStart(7)} ${row.range.toFixed(2).padStart(6)}\n`,
  );
}

// ---- 配对差值（相对第一个臂；第一个臂就是基线）----
const baseArm = ARM_NAMES[0];
const baseRates = table.get(baseArm).map((c) => c.winRate);
const paired = [];
if (ARM_NAMES.length > 1 && SEED_LIST.length >= 2) {
  process.stdout.write(`\n=== 配对差值 vs ${baseArm}（同一 seed = 同一组开局）===\n`);
  process.stdout.write(`  ${'arm'.padStart(10)}  ${'每 seed 差值'.padEnd(30)} ${'均值'.padStart(7)} ${'配对SE'.padStart(8)} ${'t'.padStart(6)}  95%CI\n`);
  for (const arm of ARM_NAMES.slice(1)) {
    const rs = table.get(arm).map((c) => c.winRate);
    const diffs = rs.map((v, i) => v - baseRates[i]);
    const md = mean(diffs);
    const sdd = sd(diffs);
    const sed = Number.isFinite(sdd) ? sdd / Math.sqrt(diffs.length) : NaN;
    const df = diffs.length - 1;
    const tc = tCrit(df);
    const tt = Number.isFinite(sed) && sed > 0 ? md / sed : NaN;
    const lo = md - tc * sed;
    const hi = md + tc * sed;
    paired.push({ arm, diffs, mean: md, se: sed, t: tt, ci: [lo, hi] });
    process.stdout.write(
      `  ${arm.padStart(10)}  ${diffs.map((x) => (x >= 0 ? '+' : '') + x.toFixed(2)).join(' ').padEnd(30)}` +
        ` ${(md >= 0 ? '+' : '') + md.toFixed(2)}`.padStart(8) +
        ` ${(Number.isFinite(sed) ? sed.toFixed(2) : '-').padStart(8)} ${(Number.isFinite(tt) ? tt.toFixed(2) : '-').padStart(6)}` +
        `  [${lo.toFixed(2)}, ${hi.toFixed(2)}]\n`,
    );
  }
  process.stdout.write('  （CI 跨 0 ⇒ 这个 seed 数分辨不出来，别当成涨跌）\n');
}

const secs = (performance.now() - t0) / 1000;
process.stdout.write(
  `\n卡组 Φ：${hasDeckPhi(deck) ? describeDeckPhi(deck) : '无覆盖（基线表）'}${BW !== null ? `   增幅权重覆盖 ${BW}` : ''}${BOOST_THREAT !== null ? `   增幅威胁折价 ${BOOST_THREAT}` : ''}   空过税 ${IDLE_PENALTY}   用时 ${secs.toFixed(0)} s\n`,
);
if (WASTE_STATS.hits > 0) {
  // 生效值优先取 CLI（--waste-penalty），否则取卡组 phi 里的 wastePenalty。
  const wpEff = WP !== null ? WP : Number(deck?.phi?.wastePenalty ?? 0) || 0;
  process.stdout.write(`  「刷空气」判定命中 ${WASTE_STATS.hits} 次${wpEff ? `（惩罚 ${wpEff}）` : '（判了但惩罚为 0）'}\n`);
  for (const s of WASTE_STATS.samples.slice(0, 8)) process.stdout.write(`    ${s}\n`);
}
if (TWO_PLY !== null && TWO_PLY === 1) {
  process.stdout.write(`  【C】两步前瞻：参与 ${TWO_PLY_STATS.eligible} 次，开门 ${TWO_PLY_STATS.unlocked} 次，改写分数 ${TWO_PLY_STATS.improved} 次\n`);
}
if (BEAM_STATS.calls > 0) {
  process.stdout.write(`  【D】束搜索：决策 ${BEAM_STATS.calls} 次，展开 ${BEAM_STATS.nodes} 节点，单步 ${(BEAM_STATS.ms / BEAM_STATS.calls).toFixed(1)} ms\n`);
}
if (MIX_GATE_STATS.points > 0) {
  const g = MIX_GATE_STATS.gaps.slice().sort((a, b) => a - b);
  const q = (p) => (g.length ? g[Math.min(g.length - 1, Math.floor(p * g.length))].toFixed(1) : 'n/a');
  process.stdout.write(`  【P3】差距门控：决策点 ${MIX_GATE_STATS.points}，触发 ${MIX_GATE_STATS.gated}（${(100 * MIX_GATE_STATS.gated / MIX_GATE_STATS.points).toFixed(1)}%），跳过 ${MIX_GATE_STATS.skipped}，补算 V ${MIX_GATE_STATS.consulted} 个候选\n`);
  process.stdout.write(`       纯 Φ 分差分布 p10=${q(0.1)} p25=${q(0.25)} p50=${q(0.5)} p75=${q(0.75)} p90=${q(0.9)}（n=${g.length}）\n`);
}
if (teStat.calls > 0) {
  process.stdout.write(
    `  【A7】回合末枚举：决策 ${teStat.calls} 次，节点/次 ${(teStat.nodes / teStat.calls).toFixed(0)}，`
    + `终局/次 ${(teStat.ends / teStat.calls).toFixed(1)}，回落 A4 ${teStat.fallback} 次`
    + `（截断 ${teStat.inexact}），单步 ${(teStat.ms / teStat.calls).toFixed(1)} ms`
    // 斩杀窗口命中次数。`lethalMode=0` 的臂这里是 0；开着的臂若也是 0，说明
    // 「臂间差值为 0」是**从未进窗口**，而不是「进了但没改变决策」——两者必须分开。
    + `${teStat.lwOn ? `，斩杀窗口命中 ${teStat.lwOn} 次` : ''}`
    // 后手额外 PP 的实际动用次数：⑧/⑧-b 两个叶项是事后罚，这个数是 0 就说明
    // 「旋钮不起作用」的原因是 A7 从不烧 PP，而不是罚分没接上。
    + `，额外PP动用 ${TE_EXTRA_PP_USED} 次\n`,
  );
}

if (OUT) {
  writeFileSync(
    OUT,
    JSON.stringify(
      { deckIndex: DECK_INDEX, deckName: deck?.name ?? null, oppDeckIndex: OPP_DECK_INDEX >= 0 ? OPP_DECK_INDEX : null, oppDeckName: OPP_DECK_INDEX >= 0 ? (oppDeck?.name ?? null) : null, games: GAMES, k: K, maxTurns: MAX_TURNS, seeds: SEED_LIST, opp: OPP_NAME, summary, paired, secs },
      null,
      2,
    ),
  );
  process.stdout.write(`  明细写入 ${OUT}\n`);
}

// 斩杀模式统计：只在开启时打印。没有这一行，「开关生效了吗」只能靠猜（lesson 51）。
if (LETHAL_MODE) {
  process.stdout.write(
    `LETHAL\t进入斩杀范围 ${LETHAL_STATS.calls} 次\t加价候选 ${LETHAL_STATS.boosted} 个\t`
      + `判据异常 ${LETHAL_STATS.fallback} 次\tmargin=${LETHAL_MARGIN}\tbonus=${LETHAL_BONUS}\n`,
  );
}

process.stdout.write(
  `BENCH\t${DECK_INDEX}\t${OPP_DECK_INDEX}\t${OPP_NAME}\t${GAMES}\t${SEED_LIST.join('+')}\t` +
    summary.map((r) => `${r.arm}=${r.mean.toFixed(2)}`).join('\t') +
    '\t' +
    paired.map((p) => `${p.arm}-${baseArm}=${p.mean >= 0 ? '+' : ''}${p.mean.toFixed(2)}±${(Number.isFinite(p.se) ? p.se : 0).toFixed(2)}`).join('\t') +
    '\n',
);
