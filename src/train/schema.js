// 训练用观测（obs）与动作候选（cand）的**布局常量**。
//
// 为什么单独一个文件：obs 的列含义是 JS 编码端与 Python 策略网之间的**跨进程契约**。
// 两边各写一份常量必然漂移，而漂移的表现是「训练不报错、只是学不动」，
// 那是最难查的一类失效。所以布局只在这里定义，`tools/train/export_schema.mjs`
// 把它导出成 JSON 给 Python 读，Python 侧不允许手写列号。
//
// 形态选择：全部是**定长扁平 Float32**，没有变长段、没有嵌套。
// 理由（见 docs/rl-human-level-plan.md 的 M1）：IPC 上每步要过几千个数，
// 定长才能用 `Buffer` 一次性 memcpy 过去，省掉序列化开销；
// 变长结构会把每步成本从微秒级推到毫秒级，直接吃掉 5000 步/s 的目标。

/** 全局标量段维数（+24..27 是后攻补偿「透支 PP」的 4 位，见 obs.js 的 encodeGlobal）。 */
export const G_DIM = 28;
/** 我方手牌槽数（超过的部分不编码——见 vec_env.js 的截断说明）。 */
export const HAND_SLOTS = 10;
export const HAND_DIM = 12;
/** 双方随从槽数（boardMax 是 5~7，取 7 留余量，超出即截断并计数）。 */
export const UNIT_SLOTS = 7;
export const UNIT_DIM = 16;
/** 双方护符槽数（护符与随从共享 boardMax，但单独一段便于网络区分）。 */
export const AMULET_SLOTS = 5;
/** 每步候选动作槽数。 */
export const CAND_SLOTS = 64;
export const CAND_DIM = 25;

/** 单步 obs 总维数。 */
export const OBS_DIM =
  G_DIM + HAND_SLOTS * HAND_DIM + 2 * UNIT_SLOTS * UNIT_DIM + 2 * AMULET_SLOTS * UNIT_DIM;

/** 单步候选张量总维数（不含 mask）。 */
export const CAND_TOTAL = CAND_SLOTS * CAND_DIM;

/**
 * 动作类型的 one-hot 槽位序号（与 CAND 段的 type 段一一对应）。
 *
 * 加一个动作类型就必须同时改三处：这里、`CAND_OFFSET.type` 的宽度、
 * `CAND_OFFSET.bias` 的偏移。漏改任何一处都不会报错，只会让 one-hot 错位一格 ——
 * 「训练不报错、只是学不动」，所以 version 也跟着升。
 */
export const ACTION_TYPES = [
  'PLAY_CARD',
  'ATTACK',
  'EVOLVE',
  'FUSION',
  'ACTIVATE',
  'END_TURN',
  // 后攻补偿：启用「透支 1 点当前 PP」。真实对局里多数启用都会被退还，
  // 所以它是独立动作而不是自动被动（见 src/core/legality.js 的同名说明）。
  'USE_EXTRA_PP',
];

/** 数值归一化的分母。取「训练分布里几乎不会越界」的常数，不是硬上限。 */
export const NORM = {
  turn: 40,
  resource: 10,
  health: 20,
  unitStat: 12,
  count: 40,
  hand: 10,
  handIdx: 9,
  unitIdx: 6,
  amuletIdx: 4,
  cardId: 1000,
};

/**
 * 每个候选动作槽的**槽内偏移**。Python 侧要按这些位置取特征做 embedding / mask，
 * 所以和 ACTION_TYPES 一样是契约的一部分。
 */
export const CAND_OFFSET = {
  type: 0, // +0..6  one-hot（宽度 = ACTION_TYPES.length）
  handIndex: 7,
  attackerIndex: 8,
  amuletIndex: 9,
  targetIndex: 10,
  targetKindUnit: 11,
  targetKindLeader: 12,
  cardId: 13,
  cost: 14,
  atk: 15,
  health: 16,
  modeAccel: 17,
  modeCrystal: 18,
  hasModeIndex: 19,
  modeIndex: 20,
  boardIndex: 21,
  materialIndex: 22,
  targetHandIndex: 23, // 「从手牌挑一张」的第二个决策维度（summonHandCopy 类）
  bias: 24, // 恒 1，给网络一个可学的基线项
};

/** 导出一份纯 JSON，供 Python 侧读取（不做手抄列号这件事）。 */
export function schemaJson() {
  return {
    // 2: ACTION_TYPES 加了 USE_EXTRA_PP，type one-hot 从 6 位变 7 位，
    // CAND_OFFSET 全体后移、G_DIM 24→28。旧版策略权重与旧版 BC 标签全部作废。
    version: 2,
    OBS_DIM,
    CAND_TOTAL,
    G_DIM,
    HAND_SLOTS,
    HAND_DIM,
    UNIT_SLOTS,
    UNIT_DIM,
    AMULET_SLOTS,
    CAND_SLOTS,
    CAND_DIM,
    ACTION_TYPES,
    NORM,
    CAND_OFFSET,
  };
}
