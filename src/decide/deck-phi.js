// 每套卡组一套 Φ（价值表覆盖）——解析器。
//
// 背景：Φ 是「叶子节点定价」，`heuristic.js` 里 positionValue / boardValue / scoreAction
// 都从 opts.weights 读表。此前整条链路只有一张全局表（VALUE → TUNED_VALUE），
// 因为全池配对扫描显示绝大多数旋钮是平的。唯一例外是 `sigilWeight`：
// 土之印护符的 stack 根本不在 `board`/`health` 里，旧 Φ 把它当 0 定价。
// 打通之后（土之秘术巫师）实测 A4 形态 61.27% → 69.45%（4 seed 均值，+8.18 pp）。
//
// 这件事的结构含义是：**Φ 该不该加一项，取决于卡组的机制，不取决于调参运气。**
// 所以这里的规则是「结构性判定」而不是「按胜率挑表」：
//   · 卡组 json 里可选一个 `phi` 字段，存**相对 TUNED_VALUE 的覆盖项**（只写差异）；
//   · 覆盖项的取值由 tools/wb/fit-deck-phi.mjs 按卡组构成机械算出，
//     每一条都带 phiSource 说明依据，可审计、可复算。
//
// 设计约束：
//   1. 默认关闭 —— 没有 `phi` 字段的卡组直接拿 base 表，行为与今日完全一致；
//   2. base 可传 —— 底表将来升级（TUNED_VALUE → 下一代）时，覆盖项自动继承；
//   3. 不静默吞脏数据 —— 未知键/非有限值一律跳过并回落到 base 的同名项，
//      不写 0、不抛错（卡组 json 是数据，不该让一次手改把整条链路炸掉）。
import { TUNED_VALUE, VALUE } from './heuristic.js';
import { effectsFor, expandEffects } from '../core/effects.js';

/** 允许被 per-deck 覆盖的键：只认 Φ 表里真实存在的旋钮。 */
const ALLOWED = new Set(Object.keys(VALUE));

/**
 * 卡组自带「回复进化点」时，进化定价的放大倍数。
 *
 * 1.5 是**保守起点**，不是调出来的最优值：它的含义只是「EP 半可再生 ⇒ 进化贵不到
 * 原来那个价」，量级上等价于把 2 点 EP 的机会成本摊薄三分之一。真要精调应该
 * 按卡组实际回复张数算（3 张回复类 ≈ 每局多 1~2 点），那属于 fit-deck-phi 的活。
 */
export const EP_REFUND_EVOLVE_MULT = 1.5;

// 只接受「真的写了数字」的值。
// 不能直接 Number(x)：Number(null) === 0、Number('') === 0、Number(false) === 0，
// 那样一个手滑写成 null 的旋钮会静默变成 0 —— 而 0 在很多旋钮上是「关掉某项定价」，
// 正是最难被察觉的那类错误。所以类型先卡死，再卡有限性。
const toNum = (raw) => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
};

/**
 * 把卡组自带的 `phi` 覆盖项合到 base 表上。
 * @param {object|null} deck  卡组对象（loadDecks() 的产物，可能没有 phi 字段）
 * @param {object} [base]     底表，默认 TUNED_VALUE
 * @returns {object}          新的权重表（不改动 base，也不改动 deck.phi）
 */
export function resolvePhi(deck, base = TUNED_VALUE) {
  const out = { ...base };
  const ov = deck?.phi;
  if (!ov || typeof ov !== 'object' || Array.isArray(ov)) return out;
  for (const [k, raw] of Object.entries(ov)) {
    if (!ALLOWED.has(k)) continue;
    const n = toNum(raw);
    if (n === null) continue;
    out[k] = n;
  }
  // 带「回复进化点」的卡组：进化点的稀缺性下降，同一个「已进化」定价应该更值钱。
  // 只在卡组**显式开启**了进化定价（> 0）时才放大 —— 默认 0 的卡组一律不受影响，
  // 不能因为「这套牌有回 EP 的卡」就凭空给所有卡组加一项新定价。
  //
  // `evolveBias` 也走同一条放大规则：它是唯一实测能真正改变进化频率的键
  // （见 heuristic.js VALUE 里的长注释），而「回 EP 的卡越多 ⇒ 该更频繁进化」
  // 正是用户明确要求的。按倍数放大即可，不引入新阈值。
  const EVO_KEYS = ['evolvedUnitWeight', 'superEvolvedUnitWeight', 'evolveEffectWeight', 'evolveBias'];
  if (EVO_KEYS.some((k) => out[k] > 0)) {
    if (deckHasEpRefund(deck)) {
      for (const k of EVO_KEYS) {
        if (out[k] > 0) out[k] *= EP_REFUND_EVOLVE_MULT;
      }
    }
  }
  return out;
}

/** 该卡组是否有自己的 Φ 覆盖（用于日志/表格里区分「专属」与「基线」）。 */
export function hasDeckPhi(deck) {
  const ov = deck?.phi;
  if (!ov || typeof ov !== 'object' || Array.isArray(ov)) return false;
  return Object.entries(ov).some(([k, v]) => ALLOWED.has(k) && toNum(v) !== null);
}

/** 覆盖项的可读摘要，例如 `sigilWeight=1.5`；无覆盖时返回 `baseline`。 */
export function describeDeckPhi(deck) {
  const ov = deck?.phi;
  if (!ov || typeof ov !== 'object' || Array.isArray(ov)) return 'baseline';
  const parts = Object.entries(ov)
    .filter(([k, v]) => ALLOWED.has(k) && toNum(v) !== null)
    .map(([k, v]) => `${k}=${toNum(v)}`);
  return parts.length ? parts.join(',') : 'baseline';
}

/**
 * 卡组的 key 牌（制胜牌）cardId 列表，喂给 `phiVector` 的 `opts.keyCards`。
 *
 * 为什么单独一个函数而不是并进 `phi`：`phi` 的契约是「VALUE 里同名旋钮的数值覆盖」，
 * 有 `ALLOWED` 白名单和 `toNum` 类型卡口，数组进去只会被静默跳过。key 牌不是旋钮、
 * 是卡组构成，所以放卡组顶层的 `phiKeyCards`，语义不混淆。
 *
 * 设计约束与 `resolvePhi` 一致：没有该字段 ⇒ 返回 []（默认关闭，行为不变）；
 * 脏数据（非数组/非整数/非正数）逐项跳过，不抛错。
 * @param {object|null} deck
 * @returns {string[]} 去重后的 cardId 字符串数组
 */
export function resolvePhiKeyCards(deck) {
  const raw = deck?.phiKeyCards;
  if (!Array.isArray(raw)) return [];
  const out = new Set();
  for (const v of raw) {
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) out.add(String(v));
    else if (typeof v === 'string' && /^\d+$/.test(v.trim())) out.add(v.trim());
  }
  return [...out];
}

/**
 * 这套卡组是否要把 END_TURN 候选当成「我方收手那一刻」来评估（`opts.endTurnNoApply`）。
 *
 * 为什么是卡组顶层键而不是 `phi` 里的旋钮：`phi` 的契约是「VALUE 里同名旋钮的数值覆盖」，
 * 有 `ALLOWED` 白名单和 `toNum` 类型卡口，布尔开关进去只会被静默跳过。这个开关改的是
 * **rollout 的语义**（END_TURN 要不要 apply、要不要继续 rollout），不是任何一个权重数值，
 * 所以和 `phiKeyCards` 一样放卡组顶层。
 *
 * 为什么必须能按卡组开而不是改全局默认：历史上全池的 `phi` 数值都是在「END_TURN 跨进
 * 对手回合」的错误口径下调出来的，且 `boostWeight` 之类的项正是那个虚构收益的配平项
 * （实测 deck 63 只关跨回合 81.76→70.00，只把 boostWeight 归 0 而不关跨回合 81.76→73.26）。
 * 改全局默认会让 126 套卡组同时塌掉，所以在各自重扫 `phi` 之前必须保持隔离。
 * 语义与 `resolvePhi` 一致：没有该字段 ⇒ false（历史行为不变）；只认显式 `true`。
 * @param {object|null} deck
 * @returns {boolean}
 */
export function deckEndTurnNoApply(deck) {
  return deck?.phiEndTurnNoApply === true;
}

/**
 * 动作层旋钮（`opts.activateBias` / `siphonBias` / `hasteBias` / `reserveSuperBias` /
 * `playBias` 一族，定义见 `rollout.js`）的按卡组默认值，取自卡组顶层的 `actionTuning`。
 *
 * 为什么要这条通道：这三条规则（见 rollout.js 里 deck129 的注释）**不是权重**，
 * 是「动作该不该现在做 / 做成哪种形态」的语义规则，`phi` 的 `ALLOWED` 白名单 +
 * `toNum` 类型卡口会把它们全部静默跳过，数组型的卡 id 列表更是直接丢弃。
 * 而它们又必须和卡组绑死 —— 同样的 `-10/18` 加到别的卡组上就是在罚人家启动护符。
 * 所以和 `phiKeyCards` / `phiEndTurnNoApply` 一样放卡组顶层。
 *
 * 契约：没有该字段或有脏数据 ⇒ 返回 `{}`（不注入任何键，历史口径逐位不变）；
 * 数值键必须是有限实数，卡 id 列表只收整数字面量，逐项跳过不抛错。
 * @param {object|null} deck
 * @returns {object} 可直接 spread 进 `scoreCandidatesRollout` 的 opts 片段
 */
const ACTION_TUNING_NUM = [
  'activateBias',
  'activateHotBias',
  'siphonBias',
  'hasteBias',
  'reserveSuperBias',
  'reserveSuperWhenLeft',
  'reserveSuperStructural',
  'superAtkTimesBias',
  'superOtherBias',
  'reserveSuperMinTurn',
  'evolveBias',
  'evolveNormalBias',
  'superHpHighAt',
  'superHpHighBias',
  'superHpLowAt',
  'superHpLowBias',
  'reserveLethalExempt',
  'reserveSuperHpAt',
  // 【纹章连击付款】叶面项：回合末 combo>=3 时，我方每有 1 个安娜/鹿王纹章加 dose 分。
  // 与下面 `comboFiredBias` 的区别：那个要求场上有连击兑现随从，纹章付款不需要兑现卡。
  // 注意这是**动作层**旋钮，必须列进本白名单才会从卡组 JSON 透传到 rollout。
  'emblemComboBias',
  // 【目标威胁度】出牌时选敌方随从的偏置，乘 `threatOfFoe(target) − 1`。
  // 修的是 T5/T7：安娜入场曲该打米乌 5/7、赛德斯入场曲该破坏米莉亚姆 5/5，
  // 而旧打分里这些目标之间只差 0.39~3.5 分。动作层旋钮，必须列进本白名单。
  'threatTargetBias',
  // 【打了也打不动】攻击带【屏障】的随从时的罚分（屏障完全抵消一次伤害）。
  // 修的是 T3：1/1 妖精撞 1/1 屏障露莉亚，妖精死、对方满血，旧打分却认为赚 8 分。
  'futileBarrierPenalty',
  // 【必须解场】敌方现有场攻 ≥ 我方血量时，打脸罚 `mustClearBias`、解随从按威胁度加分。
  // 修的是 T7「有鹿王，需要解场，不要超进化塞德斯」，以及同类的濒死抢脸问题。
  'mustClearBias',
  // 【解不掉别浪费】叶面项，口径由用户本轮直接给出：
  //   「t5 解法不应该是给大怪加权重，而是给解不掉大怪加罚分，解一半更要罚，
  //     因为浪费资源还留了对方场面。」
  // 决策点在场的大怪（威胁度 ≥ `resolveThreatMin`）先按**可解性**分类
  // （`rollout.js` 的 `reachDamageUpperBound`）：
  //   解得掉的 ⇒ 本回合同一个决策点里「没朝它动手」扣 `unresolvedThreatPenalty × 威胁度`；
  //   解不掉的 ⇒ 只在叶面「碰了但没解掉」时扣 `halfResolvedThreatPenalty × 威胁度`。
  // 三个都进白名单才会透传。
  'unresolvedThreatPenalty',
  'halfResolvedThreatPenalty',
  'resolveThreatMin',
  // 【回合末投影】叶面判威胁前先把回合末结算补上（1=开）。让「自己的回合结束时」
  // 这类时点效果（冰界鹿王的分配伤害）在叶面上生效，否则叶面停在回合中间，
  // 靠回合末 AOE 解场的候选会被 `opponentSwing` 判成必死、吃 −1000。
  'turnEndSwing',  // 【内层抢大怪】让 rollout 的内层贪心续手愿意去处理已在场的大怪
  // （`innerResolveBias` × 打掉的血量，打死的再加 `innerResolveKillExtra` 倍，
  // 威胁度低于 `innerResolveMinThreat` 的不算）。它不改外层候选打分，只把叶面
  // 从「续手随便走」变成「续手会把本回合走完」，这样基于叶面的判据才有分辨力。
  'innerResolveBias',
  'innerResolveMinThreat',
  'innerResolveKillExtra',
  'faceFloorAt',
  'faceFloorScale',
  'playBias',
  // 【进化回合前的攻击力交换净值】每 1 点「敌方损失攻击力 − 我方损失攻击力」值多少分。
  // 用户口径：2攻打脸 +2 / 换2攻 0 / 换1攻 −1 / 换不掉自杀 −2 / 3/1换1/1 −2
  // （即 weight=1 时单位就是「点数」）。默认 0 ⇒ 不启用。
  'earlyAtkTradeWeight',
  // 連撃妖（デッキ 130）専用の紋章/弾薬チューニング。
  // これらは **一緒に** 配備する必要がある（単独では意味を持たない組み合わせがある）：
  //   · anathemaFuelBias + anathemaCards … 燃料加算の強さと対象
  //   · anathemaFuelNoEmb=1 … 紋章が場に出る**前**にも燃料加算を効かせる（効果の本体）
  //   · anathemaDearPlayBias … 冰界鹿王 10714120 の単独押し上げ（燃料表と切り離す）
  // anathemaDearSuperEvoBias は実測で**単調に負**（+15 −1.44pp / +50 −2.74pp）なので既定では入れない。
  'anathemaFuelBias',
  'anathemaFuelNoEmb',
  'anathemaDearPlayBias',
  'anathemaDearSuperEvoBias',
  'anathemaDearSuperEvoCard',
  'anathemaDearSuperEvoNoEmb',
  'anathemaDearSuperEvoNeed',
  'anathemaPlayAnaBias',
  'anathemaEvoMissingBias',
  'anathemaMaxTrig',
  // 「超进化优先某两张牌」的加分强度。**必须**配 `evolveKeyCards` —— 单独给数值时
  // `keyCardSet` 为 null，`rollout.js` 里那条分支反而会把加分打到每一次超进化上。
  'superKeyBias',
  // 連撃の**窓をずらす**（牌序）チューニング。`anathemaCombo3Bias` が「動作後の combo」
  // を見るのに対し、こちらは「カード自身が combo gate を持つか」＋「動作前の combo」で
  // 判定するので、payoff を後ろへ回す順序そのものを動かせる。
  'comboWindowBias',
  'comboWindowMissBias',
  // 連撃の**兌現**（門檻収益）チューニング。`comboWindowBias` が「窓をずらす」のに対し、
  // こちらは「門檻を跨ぐ瞬間」と「跨いだ結果が盤面に残ったか」を直接評価する。
  // 三つは**組で**入れる前提（rollout.js の `comboCrossBias` / `comboFiredBias` 参照）：
  //   · `innerComboBias`   … 12 步前瞻の内側贪心に「門檻を跨ぐ」価値を教える
  //   · `comboPayoffBias`  … 候補スコアの側でも「跨ぐ一手」を加点する（前払いの層）
  //   · `comboFiredBias`   … 葉面で実際に兌現された線を加点する（事後の層）
  // 既定はすべて未設定＝0 で、過去の口径は逐位不変。
  'innerComboBias',
  'comboPayoffBias',
  'comboFiredBias',
  // END_TURN 按「当前敌方场面攻击力」扣分（`rollout.js` 的 `endTurnBiasPerAtk`）。
  // 用途是给「留场面」正确定价：12 步续线里对手回合变成我方白拿的出牌，收手的分数
  // 系统性虚高。离线 A–G 五个换场场景里，只有开了这一项才会全部转成 ATTACK，
  // 且 3 妖 vs 2/2+3/3 正确选中 3/3（与人工判断一致）。
  // 强度标定：48-seed × 60 局配对 e5 +0.68±0.50 / e8 +0.54±0.56 / e12 +0.59±0.57，
  // 三档数值重合 ⇒ 二值效应、胜率持平（CI 跨 0），所以卡组里取最小的 e8 级强度，
  // 只买行为修正，不宣称涨点。
  'endTurnBiasPerAtk',
  // 卡面自带【连击_N】门槛的过牌牌打早了、抽牌段整段不发动时的扣分（`rollout.js` 的
  // `comboGateDrawWait`）。只在本回合按 PP 预算还垫得起缺口时生效。
  // deck 130 实测：48-seed × 60 局配对 77.29% → 80.35%，配对 Δ +3.06 pp、SE 0.58、
  // t=5.32、95%CI [+1.94, +4.19]（改善 37 seed / 变差 10 / 持平 1）。剂量仅标定 25。
  'comboGateDrawWait',
  // 上面那项的**分档**版本：按「门槛差几张」给不同罚分，以及「差 1 张时跳过罚分」。
  // 48-seed 配对实测：`Skip1` 79.64%（Δ −0.71、CI[−1.57,+0.14]）、`PerDraw` 80.72%
  // （Δ +0.36、CI[−0.05,+0.78]）、两者叠加 79.89%（Δ −0.46）—— 全部跨 0，**未采纳**，
  // 但注册进白名单，免得下次在卡组 JSON 里配了却被静默丢弃。
  'comboGateDrawWaitPerDraw',
  'comboGateDrawWaitSkip1',
  // `comboGateDrawWait` 补上的另一半：**垫不齐门槛时也罚**（`rollout.js` 的
  // `comboBlankPenalty`，与前者 if/else 互斥）。上面 L226 那条只在 `fillNow >= missDraw`
  // 时生效，而早期低 PP 回合永远垫不齐 ⇒ 罰分一次都没落下，实测白打率 44.8%/42.9%。
  // 用户口径：「即使空过也不要卖枝叶，枝叶是2费13，不触发连击纯亏」
  //           「如果不需要解场，发芽，妖精也可以看情况不打」
  'comboBlankPenalty',
  // 回合结束**剩着没动的突进随从**罚分（`rollout.js` 的 `rushIdlePenalty`：每个未攻击的
  // 突进单位扣多少分）。默认 0 ⇒ 逐位不变。
  //
  // 为什么现有旋钮都盖不到：`endTurnBiasPerAtk` 按**敌方场面攻击力**折价，对面空场时
  // 恒为 0 —— 而「对面空场、我方突进站着不打」正是用户报的 t5 / t8（发芽组员 1/1 可攻
  // 未攻、冰界鹿王超进化 8/8 可攻未攻）。`idlePenalty` 罚的是**剩余 PP**（手上有牌不
  // 打），`killBonus` 只在「打死且自己不死」时给奖励 —— 1/1 换 1/1 这种双亡交换两头
  // 都不落。实测 wasted 口径：173 个我方回合里 47 个（27.2%）带着可攻单位收手，
  // 白丢 160 点攻击，其中 86 点来自突进单位（50/65，占浪费单位的 76%）。
  'rushIdlePenalty',
  // 安娜提玛**进化加价的连击门**（`rollout.js` 的 `anathemaEvoComboGate`）。
  // 0 = 不启用（历史行为逐位不变）；N = 只有本回合 combo ≥ N 时，`anathemaEvoMissingBias`
  // 才加到 EVOLVE 候选上。
  //
  // 为什么必须补：`anathemaEvoMissingBias` 是无条件常数加价，门控只判「纹章不在场」，
  // **完全不看 combo**。可纹章【吟唱_3】的兑现条件是回合末 `combo >= 3`（`data/emblems.json`
  // 的 `onTurnEnd.buff selfDeckFollowerAll` gate），于是「combo 1 就进化安娜」= 花掉这回合
  // 唯一的进化配额换一个**当回合无法兑现**的纹章，吟唱还剩 2 次机会。用户 20260101 审计
  // 第 1 条「T6 进化安娜但触发不够 3 次」就是这条缺失的直接后果。
  'anathemaEvoComboGate',
  // 回合结束**任意可攻单位**没动的罚分（`rollout.js` 的 `idleAttackPenalty`），按攻击力
  // 加权。`rushIdlePenalty` 只认卡面突进，抓不到用户 20260101 报的最大那一笔损失：
  // T8 冰界鹿王超进化 8/8、对面空场，一次都没打就收手。攻击不耗 PP ⇒ 不打只可能是
  // 「打了会亏」，叶值已能把那种候选压低，本项只是给「白白收手」定价。默认 0。
  'idleAttackPenalty',
  // 安娜提玛**落地加价的回合下限**（`rollout.js` 的 `anathemaPlayAnaMinTurn`）。
  // 0 = 不设限（历史行为）；N = 只有 `turn >= N` 时才给 PLAY_CARD 的安娜加价。
  // 拦的是「进化回合之前裸出安娜、当回合拿不到纹章」的纯烧费（用户 20260101 的 T4）。
  'anathemaPlayAnaMinTurn',
  // 后手专用的落地下限（`rollout.js` 的 `anathemaPlayAnaMinTurnSecond`）。
  // 0 = 退回上一项的单一值。用户口径：后手靠额外 PP 在「4+1」的回合进化，先手要 T5
  // ⇒ 后手该早一回合落地，不能和后手一起压到 T5。
  'anathemaPlayAnaMinTurnSecond',
  // **无安娜纹章时烧「森林的奥秘」垫连击**的扣分（`rollout.js` 的
  // `bulletNoAnaEmbPenalty`）。用户 20260101 复盘 T9：「不需要打连击，浪费一个奥秘。」
  //
  // 森林的奥秘（90011310）只有两个来源：冰界鹿王入场给的 2 张，以及冰界鹿王纹章的
  // 回合末结算（`combo>=3` 时**恰好还 1 张**）。所以只有鹿王纹章在场时，用一张奥秘
  // 垫 1 点连击让纹章多兑现一次，等于吃掉 1 张又拿回 1 张 —— 净资源不变，+1/+1 本来
  // 也已由纹章付过，边际收益为 0。真正的兑现是安娜提玛纹章（自己牌库全部随从 +1/+1），
  // 那种局面下垫子弹极值。故只在「无安娜纹章 且 打完仍凑不到连击 3」时罚。默认 0。
  'bulletNoAnaEmbPenalty',
  // 卡面 `onPlay.damage[*].gate`（连击门槛的**伤害**段，而不是过牌段）整段不发动时的扣分。
  // 同样只在本回合按 PP 预算还垫得起缺口时生效，是 `comboGateDrawWait` 的伤害版兄弟。
  // 24 局探针：曲千代打出 27 次、24 次（88.9%）连击不足；GDW=80 把白出率压到 64.0%
  // （连击 3 打出 0→2、连击 2 打出 3→7），但 48-seed 配对 Δ −0.53（CI[−1.43,+0.37]）跨 0
  // ⇒ 机制生效、**未采纳**。注册进白名单同样只为免于静默丢弃。
  'gateDmgWait',
  // 「选择自己的 1 张手牌返回牌组」的**目标选择**偏好（`rollout.js` 的
  // `moelReturnPreferBias` / `moelReturnPreferMaxTurn` / `moelReturnPreferMaxOppBoard`）。
  //
  // 由来（用户口径）：「莫埃尔优先塞疾驰，吸血回去」「1t 天枪有吸血，不该卖，应该莫埃尔
  // 把天枪塞回牌库。找安娜」。这条先是**引擎缺口**：`core/legality.js` 从来不枚举手牌目标，
  // adapter 一律 `ctx.rng` 随机抽一张，「塞哪张」在整条决策链里不可表达。补上枚举
  // （`returnHandChoicesOf`）后又发现浅模拟看不到牌库，塞回与抽牌都不结算，手牌张数净不变
  // ⇒ 同一张牌的各个目标变体在叶值上**完全同分**（seed 20394724 T1 实测 6 个变体全是
  // −113.26）。所以只能像 `anathema*` 那样在动作层定价。
  //
  // 剂量标定（48-seed × 60 局配对，`--opp-deck 11`）：
  //   · 无条件 +5 → 80.64（Δ −1.31、CI[−2.94,+0.32]），+12 → 80.36（Δ −1.60、CI[−3.09,−0.11]、
  //     **显著负**）⇒ 缺门控时中期会拿「换牌」换掉「发展场面」。
  //   · 加 `--moel-return-prefer-max-opp-board 0`（对面空场）→ 80.64，与无条件**逐位相同**
  //     ⇒ 打莫埃尔本来就只发生在对面空场时，负作用不来自「有场面还换牌」。
  //   · 加 `--moel-return-prefer-max-turn 2` → seed 组 a 82.04（Δ +0.08、CI[−1.41,+1.57]）、
  //     seed 组 b 82.01（Δ +0.03、CI[−0.60,+0.65]）、合并 96 seed Δ **+0.06**（CI[−0.75,+0.86]）。
  // ⇒ 胜率上**不可测**（CI 跨 0），采纳理由是「行为与用户口径对齐 + 代价为零」，
  //   不是胜率改进。窗口窄的根因：莫埃尔是 1 费，能用它的回合本来就只有开局几回合，
  //   48×60 局里落在窗口内的决策点太少。
  'moelReturnPreferBias',
  'moelReturnPreferMaxTurn',
  'moelReturnPreferMaxOppBoard',
  // 塞牌**优先序**（组内相对降分，`applyMoelReturnTiers`）。与上面三项是两个机制：
  // 上面是绝对加分（会抬「打不打莫埃尔」），这组只重排「塞哪张」，最高分不变。
  // 判据（高者优先被塞回去）：
  //   `moelReturnTierCards` 有序 cardId —— 第 0 位最优先，tier = 1 + (len - index)；
  //   tier 1 = 未被减费过的疾驰/虹吸；
  //   高费层 `cost > maxResource + gap` **仅在 gap >= 0 时启用**，deck 130 用 -1 关掉
  //   （旧口径 gap=3 实测在 T≥4 后恒不触发，也抓不到 3 费虫风花 ⇒ 换成本表）。
  'moelReturnTierPenalty',
  'moelReturnHighCostGap',
  'moelReturnSkipBuffed',
  'moelReturnTierUntilEvolve',
  'moelReturnForceMaxTurn',
  // 超进化 target 卡面**没有** `onSuperEvolve` 时的加分（负值＝罚）。
  // 48-seed 配对实测 −40 ⇒ 69.91%（Δ −10.44、t −14.28）显著负 ⇒ **不采纳**。
  // 记在这里是为了让下一个人不必再试一遍：超进化本身（+2/+2 且当回合可攻击）的价值
  // 远大于「有没有额外效果」，按卡面效果罚超进化是全局性的灾难。
  'superNoEffectBias',
  // 超进化**还没解锁**（`me.superEvolveUnlocked === false`）时打出 key 牌的加分（负值＝劝留）。
  // 48-seed 配对实测 −30 ⇒ 78.34%（Δ −2.01、CI[−3.47,−0.55]）、−80 ⇒ 77.61%（Δ −2.74）
  // 均**显著负** ⇒ 不采纳。原因：曲千代 3 费 3/3 带 4 点单体伤害，t3–t6 打出本身在清场，
  // 强行留到 t7 会白掉四回合节奏；而当前 V 的 `x.myHandCount` 系数是 −1.9172，
  // 留牌＝手牌多＝被 V 直接罚分，任何「留牌」类修复都在跟学到的系数对抗。
  'holdKeyUntilSuperBias',
  // 「打不死还主动撞」的惩罚（`rollout.js` 的 `badTradePenalty`）。罚分按净亏计价：
  // (目标剩余血量 − 我方攻击力) + (我方会被反杀时的自身血量)。
  // 由来：`tmp_std3.mjs` 探针 24 局，进化回合后 107 次交换中 26 次白送（24.3%），
  // 且 26/26 全部是「打不死还撞」（1/1 妖精撞 5/5 之类）。默认 0 ⇒ 逐位不变。
  'badTradePenalty',
  // 正向的「先垫连击」加分（`rollout.js` 的 `comboPrepBias`）：本手是便宜的非 payoff 牌、
  // 且垫完下一手 payoff 就能兑现时加分。与 `gateDmgWait`（事后罚白打）互补，这是事前排序。
  // 由来：同上探针，进化回合后连击卡触发率仅 45.0%（曲千代 16.7%）。
  'comboPrepBias',
  // 抽牌溢出防护（`rollout.js` 的 `overflowGuard`）：罚分 = 预测溢出张数 × W。
  // `ruleset.handMax = 9`。当前探针量到溢出 0 张 ⇒ 预防性条款，默认 0 ⇒ 逐位不变。
  'overflowGuard',
];
const ACTION_TUNING_CARDS = [
  'activateHotCards',
  'siphonCards',
  'reserveSuperCards',
  'playBiasCards',
  // 超进化目标白名单（`rollout.js` 的 `opts.keyCards`）。**故意不复用卡组顶层的
  // `phiKeyCards`**：那个是给 Φ/value_fn 用的（`bench.mjs` 通过 `learnedPhiValue`
  // 的独立参数传），两者语义不同，混用会让「进化谁」的调参顺手改掉价值函数。
  'evolveKeyCards',
  // 紋章カード集合（`10714110` など）。数値ではなく id 配列なのでこちら側。
  'anathemaCards',
  // 塞牌优先序的显式表：有序 cardId，第 0 位最优先塞。id 配列なのでこちら側。
  'moelReturnTierCards',
  // 塞牌的**无条件层**：`turn < moelReturnForceMaxTurn` 时这些 cardId 一律最优先。
  // `ForceUnbuffedCards` 同层但排在前面，且要求未被减费（cost >= originalCost）。
  'moelReturnForceCards',
  'moelReturnForceUnbuffedCards',
  // 塞牌的**负保护名单**：这些 cardId 永远不许被塞回牌库（压过上面所有层，且不受窗口
  // 限制）。冰界鹿王 `10714120` 既非疾驰也非虹吸，旧机制里恒为 tier 0 而与其它 tier 0
  // 的牌同分，48 seed 实测 T7–T11 被误塞 4~5 局。
  'moelReturnNeverCards',
];

export function resolveActionTuning(deck) {
  const raw = deck?.actionTuning;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const k of ACTION_TUNING_NUM) {
    const v = Number(raw[k]);
    if (raw[k] != null && Number.isFinite(v)) out[k] = v;
  }
  for (const k of ACTION_TUNING_CARDS) {
    const list = raw[k];
    if (!Array.isArray(list)) continue;
    const ids = [];
    for (const v of list) {
      if (typeof v === 'number' && Number.isInteger(v) && v > 0) ids.push(String(v));
      else if (typeof v === 'string' && /^\d+$/.test(v.trim())) ids.push(v.trim());
    }
    if (ids.length) out[k] = [...new Set(ids)];
  }
  // 语义护栏：带「加价」的卡 id 列表必须配非零 bias，否则旋钮点了也不动，
  // 而「配了 bias 却没给卡 id」更糟 —— 会让 `rollout.js` 按 null 集合无条件放行。
  if (!out.activateHotCards) delete out.activateHotBias;
  if (!out.siphonCards) delete out.siphonBias;
  // 结构版保留（`reserveSuperStructural`）按 `attacksPerTurn` 判断，不需要卡 id；
  // 只有「靠卡 id 白名单」的老路径才必须配 `reserveSuperCards`。
  if (!out.reserveSuperCards && !out.reserveSuperStructural) {
    delete out.reserveSuperBias;
    delete out.reserveSuperWhenLeft;
  }
  if (!out.playBiasCards) delete out.playBias;
  // 同一条护栏：加分强度没有白名单就丢掉，否则 `keyCardSet` 为 null 时
  // `rollout.js` 的 `!keyCardSet` 分支会把加分对每一次超进化生效（退化成「一律超进化」）。
  if (!out.evolveKeyCards) delete out.superKeyBias;
  return out;
}

/**
 * 这套卡组里有没有「回复进化点」的卡（`op.what === 'ep' | 'sep'`，见 core/damage.js）。
 *
 * 为什么 Φ 需要知道这件事：进化点的稀缺性决定了进化的机会成本。卡组自带回复手段时，
 * EP 从「一局只有 2 点的一次性资源」变成可再生的，同一个 `evolvedUnitWeight`
 * 就应该更值钱 —— 否则模型会用「攒着的 EP 更保险」这个错误前提去评估进化。
 *
 * 判据只看卡面（effects 展开后有没有 ep/sep 的加量 op），不看场面，所以按卡组
 * 记忆化一次即可。**卡库未加载时不下结论也不缓存**——那时 `effectsFor` 全部返回
 * undefined，会把「查不到」误判成「没有」，而这个错误一旦进缓存就不会再纠正。
 */
const EP_REFUND_PHASES = [
  'onPlay',
  'onEvolve',
  'onSuperEvolve',
  'onTranscend',
  'onActivate',
  'onAllyActivate',
  'onDeath',
  'onAttack',
  'onClash',
  'onDamaged',
  'onTurnStart',
  'onTurnEnd',
  'onOpponentTurnEnd',
  'onUnitEnter',
  'onSpellCast',
  'onPlayMinion',
  'onEnhanceUse',
  'onDraw',
  'onFuse',
  'onVanish',
  'onLeaderHeal',
];

function isEpRefundOp(op) {
  return Boolean(op) && (op.what === 'ep' || op.what === 'sep') && Number(op.amount ?? 0) > 0;
}

// 记忆化写成一个**不可枚举**属性：卡组对象会被序列化进日志/哈希，
// 一个可枚举的 `__epRefund` 会悄悄改变卡组指纹。
function setMemo(deck, v) {
  try {
    Object.defineProperty(deck, '__epRefund', { value: v, writable: true, configurable: true, enumerable: false });
  } catch {
    /* 卡组被冻结：不缓存，每次重算，结果一样 */
  }
}

export function deckHasEpRefund(deck) {
  const list = deck?.decklist;
  if (!Array.isArray(list)) return false;
  const memo = deck.__epRefund;
  if (typeof memo === 'boolean') return memo;
  let resolved = 0;
  for (const entry of list) {
    const id = entry?.id ?? entry?.cardId;
    if (id == null) continue;
    const fx = effectsFor(id);
    if (!fx) continue; // 卡库未加载 / 这张卡没登记 ⇒ 不计入 resolved
    resolved += 1;
    for (const phase of EP_REFUND_PHASES) {
      let ops;
      try {
        ops = expandEffects(fx, { phase }) ?? [];
      } catch {
        continue;
      }
      if (ops.some(isEpRefundOp)) {
        setMemo(deck, true);
        return true;
      }
    }
  }
  if (resolved === 0) return false; // 一张都没解析出来 ⇒ 不下结论、不缓存
  setMemo(deck, false);
  return false;
}
