// 领域模型定义。这是引擎无关性的契约——本文件不得 import 任何引擎相关模块，
// 也不得出现某一具体游戏的专名（taunt / divineShield / heroPower 之类都不行）。
//
// 方案 B 的边界：
//   - 本文件只定义「具名资源池 + 数值属性 + 关键词标签」的通用形状
//   - 动作类型（ActionType）的取值范围由 ruleset.actionTypes 声明，不在这里枚举
//   - 场面效果一律用 ruleset 的 grant 标记表达（guard / rush / barrier / ...），
//     adapter 负责把具体游戏的关键词翻译成 grant
//   - 具体数值（资源上限、卡组张数、进化回合）一律来自 ruleset，不写死在 core

/**
 * 动作。所有引擎的丰富操作都必须归约成这几种通用形状。
 *
 * type 的取值由 ruleset.actionTypes 声明，本文件不枚举具体值。
 * 约定：任何 ruleset 都必须声明一个「结束回合」类动作，且它永远合法。
 *
 * @typedef {Object} Action
 * @property {string}   id             渲染用编号 'A1'..'An'（每回合从 A1 重新开始）
 * @property {string}   type
 * @property {number}  [handIndex]     打出卡牌类动作用：手牌索引
 * @property {string}  [cardId]
 * @property {number}  [attackerIndex] 攻击/变形类动作用：我方场面位置索引
 * @property {number}  [amuletIndex]   【启动】用：我方护符区索引（与随从索引是两套坐标）
 * @property {number}  [boardIndex]    卡牌落位（仅供本地模拟参考）
 * @property {string}  [mode]          变形类动作的形态名（普通 / 强化）
 * @property {number}  [materialIndex] 融合类动作用：作为材料被消耗掉的那张手牌索引
 * @property {string}  [targetKind]    'UNIT' | 'LEADER'
 * @property {number}  [targetIndex]   目标位置索引（targetKind=UNIT 时指战场，否则指 targetZone 那个数组）
 * @property {string}  [targetZone]    targetIndex 指哪个区：'foe'（缺省，对手随从）/ 'own'（自己随从）
 * @property {number}  [score]         启发式评分，由 decide/heuristic.js 填入
 * @property {string}  [summary]       净效果摘要，本地计算后填入
 */

/**
 * 场面单位实例（不是卡牌定义）
 * @typedef {Object} Unit
 * @property {string}   uid
 * @property {string}   cardId
 * @property {string}   name
 * @property {number}   attack
 * @property {number}   health        当前血量
 * @property {number}   maxHealth
 * @property {boolean}  canAttack     当前是否可以攻击（含召唤失调、已攻击判定）
 * @property {boolean}  hasAttackedThisTurn
 * @property {string[]} grants        场面效果标记，由 ruleset 关键词映射而来
 * @property {string[]} [keywords]    原始关键词，供决策层参考（不影响合法性）
 * @property {boolean}  [evolved]     是否已变形
 * @property {boolean}  [hasActivatedThisTurn] 本回合是否已用过【启动】（每卡每回合一次）
 */

/**
 * 手牌中的卡（只有我方可见）
 * @typedef {Object} HandCard
 * @property {string} cardId
 * @property {string} name
 * @property {number} cost
 * @property {string} type            取值来自 ruleset.cardTypes
 * @property {number} [attack]
 * @property {number} [health]
 * @property {string} [text]
 * @property {string[]} [keywords]
 * @property {string} [cls]           职业名。【融合】的「精灵·卡牌」按职业判定
 * @property {string[]} [tribe]       种族/类型标签。【融合】的「财宝/创造物·卡牌」按它判定
 * @property {number} [fused]         本卡已被融合进来的次数（收益在打出时兑现）
 * @property {boolean} [fusedThisTurn] 本回合是否已融合过（每张卡每回合一次）
 */

/**
 * 一方玩家
 *
 * 信息分级纪律（见 docs/state-format.md 第 1 节）：
 *   - 对手的 hand 必须为 null，绝不可填内容
 *   - 对手的当前资源属于隐藏信息，不要从引擎读取，用推断值
 *
 * @typedef {Object} PlayerState
 * @property {string} name
 * @property {string} heroClass
 * @property {number} health
 * @property {number} resource      当前资源（二代即 PP），池名由 ruleset.resource 声明
 * @property {number} maxResource
 * @property {number} deckCount
 * @property {number} handCount      对手的手牌数量
 * @property {HandCard[]|null} hand  仅我方有内容；对手为 null
 * @property {Unit[]} board
 * @property {number} [fatigue]      牌库耗尽后的累积伤害计数
 * @property {number} [epRemaining]  主进化点余额
 * @property {number} [sepRemaining] 强化进化点余额
 * @property {boolean} [evolvedThisTurn] 本回合是否已用掉变形机会
 * @property {Object} [extra]        规则集特有的公开数值（如先后攻），无则省略
 */

/**
 * 规范化对局状态。
 *
 * @typedef {Object} GameState
 * @property {string} gameId
 * @property {number} turn
 * @property {'me'|'opponent'} activePlayer
 * @property {'first'|'second'} [mySeat]  我方是先后攻，决定变形开放回合
 * @property {PlayerState} me
 * @property {PlayerState} opponent
 * @property {Object[]} events            本回合发生的增量事件
 * @property {string[]} playedByOpponent  对手累计打出的卡名（用于卡组推断）
 * @property {Object} [hidden]            严禁写入对手隐藏信息的哨兵位
 */

/** 动作唯一键，用于候选去重。与 ruleset 无关，只看通用形状。 */
export function actionKey(a) {
  // 直接拼串：这个函数在每个动作的去重里都被调用，数组 + join 的分配是白给的。
  let k = a?.type ?? 'UNKNOWN';
  if (a?.handIndex !== undefined) k += `:h${a.handIndex}`;
  if (a?.attackerIndex !== undefined) k += `:a${a.attackerIndex}`;
  // 【启动】的索引落在护符区，与随从索引是两套坐标：同一个数字在不同区指向不同卡，
  // 前缀必须区分，否则「启动第 1 个护符」和「攻击第 1 个随从」会撞键。
  if (a?.amuletIndex !== undefined) k += `:u${a.amuletIndex}`;
  if (a?.mode) k += `:m${a.mode}`;
  // 【模式】分支下标。不入键的话，同一张牌的「解场」和「抽牌」两个分支
  // 会被去重成一条，选择权又丢了。
  if (a?.modeIndex !== undefined) k += `:i${a.modeIndex}`;
  // 多选【模式】（「选择2个能力发动」）：具体选了哪一组同样是选择权的一部分。
  // 用大写 I 前缀与单选的 i 分开，两者不会出现在同一个动作上，分开只为可读。
  if (Array.isArray(a?.modeIndexes) && a.modeIndexes.length > 0) k += `:I${a.modeIndexes.join('+')}`;
  // 【融合】的材料是**具体的另一张手牌**，融掉哪张是完全不同的操作
  // （融掉「召 2 个实验体的心醉」和融掉「不产实验体的琪可」是两回事），
  // 不进键就会被去重成一条，材料的选择权又丢了。
  if (a?.materialIndex !== undefined) k += `:f${a.materialIndex}`;
  // 从**手牌列表**里挑一张（「选择自己手牌中的 1 张创造物·随从，召唤它的复制」）：
  // 挑哪张手牌是两个不同的动作，不进键就会被去重成一条。
  // 用大写 H 与打出位置的 h 区分：两者经常同时出现在同一个动作上
  //（打出 A 并挑手牌里的 B），小写 h 只能有一个。
  if (a?.targetHandIndex !== undefined) k += `:H${a.targetHandIndex}`;
  if (a?.targetKind) k += `:t${a.targetKind}${a.targetIndex ?? ''}`;
  // 打出类动作自身携带的目标选择（如「对对手 1 个随从造成 2 点伤害」打哪个）。
  // 不进键的话，同一个法术打不同随从会被去重成一条，选择权就丢了。
  // 取值区（对手 / 自己）也要进键：同一个「第 1 个」在两个区指的不是同一张卡，
  // 少了这一段，「选自己随从」和「选对手随从」会被去重成一条，其中一边直接消失。
  if (a?.targetIndex !== undefined && !a?.targetKind) {
    k += a?.targetZone && a.targetZone !== 'foe' ? `:x${a.targetZone}${a.targetIndex}` : `:x${a.targetIndex}`;
  }
  return k;
}

/** 深拷贝状态。本地模拟时用，避免污染真实状态。 */
export function cloneState(s) {
  return structuredClone(s);
}
