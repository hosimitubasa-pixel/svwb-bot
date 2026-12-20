// 【A7 叶值加法层】：在既有叶值外面叠「解场 / 斩杀 / 过牌 / 超进化」几项修正。
//
// 为什么单独一个文件、而不是改 `heuristic.js` 或 `turn-ends.js` 的默认值：
//   这些项对应的既有旋钮（`emblemWeight` / `oppBoardAtkPenalty` / `handWeight`）都是
//   **A4/A7 共用**的。`heuristic.js:163` 的 `handWeight: 0` 与 `emblemWeight: 0` 一旦
//   在默认层改掉，`deploy.js:114` 那个 `leafOpts` 闭包会同时改掉 A4 的 `r12mix1` 口径
//   —— 而 `r12mix1` 是 32 seeds × 120 games 的官方基线（88.98），不能被顺手带偏。
//   所以本文件只由 A7（`bench.mjs` 的 `arm.kind === 'ends'` 分支）挂载，
//   默认参数全 0 ⇒ `buildTeLeaf` 直接返回 `baseFn` 本体（同一个函数引用，不是等价实现）
//   ⇒ A7 历史行为逐位不变。
//
// 语义按用户逐字给的口径实现（2026-11-23 改版：解场不再是「health>=5 一刀切」，
// 改成**按场面威胁度排序**）：
//   「解场调整，按场面威胁度排。如果有在场会有效果的（鹿王），超进化
//     （免疫伤害和破坏），也要算入权重，其它优先解高攻」
//
//   ① 解场：残留的敌方单位按**威胁度**加权求和，威胁度从高到低是
//        · 在场会持续生效果的（`onTurnEnd` / `onAttack` / 谢幕曲…）—— 鹿王的回合末分配伤害
//          就属于这一类，留着它下回合还要再吃一次 ⇒ `persistMul` 倍；
//        · 带威胁异能的（毁灭 / 必杀 / 剧毒 / 吸血 / 守护 / 疾驰 / 突进）⇒ `scaryMul` 倍；
//        · 高攻单位：在 `atk + 0.5*hp` 之上再加 `highAtkW × (atk − highAtkFrom)`
//          —— 用户要的「其它优先解高攻」，超线性才能让 8/8 排在 4/4 前面；
//        · 1 攻杂鱼：`trashMul` 折扣 —— 用户原话「1 攻杂鱼怪可以适当留」。
//      低于 `minThreat`（默认 6 ≈ 4/4）的单位**不进罚分**，于是杂鱼天然可以留、不多交。
//      「解一半」：起点有被罚单位、现在还残留 ⇒ 追加 `halfClearW`。必须靠**回合起点**的
//      威胁快照（`root.bigCount()`，每决策刷新）——叶面自己看不见起点。
//
//   ② 斩杀：本回合打掉敌方主战者的每点生命值钱（`faceW`），且把敌血压到
//      斩杀线以内（`nearLethalHp`）再加固定奖励（`nearLethalBonus`）。
//      「打死」这一支**不需要**这里补：`positionValue` 对 `oppHp<=0` 是绝对值返回
//      （VALUE.lethal=1000），`turn-ends.js:199` 的硬夹也不会削它。
//      A7 真正缺的是「没打死时，往脸上打 5 点」不如「清一个 2/2」——这就是 `faceW`。
//
//   ③ 过牌：用**本回合净摸牌数**（回合末手牌 − 回合起点手牌 **+ 本回合打出张数**）给分。
//      不用绝对手牌数——那会奖励「不出牌」，把「留着不打」当成过牌，方向反了；
//      也不能只用净增手牌——「出护符再启动摸牌」的净增恒为 0（`神域的物证`），看不见的。
//      权重分档：手牌 < `lowHand`（默认 5）用 `drawLowW`，够多时用 `drawW`。
//      用户原话：「不过牌。简单判断，手牌小于 5 就要过牌」。
//
//   ⑤ 连击（`comboW`）：回合末 `me.counters.combo` 就是本回合打出张数，线性给价。
//      `positionValue` 对它零计价，导致 A7「能连击但没打」（用户实测 T8）。
//
//   ⑥ 突进保值（`rushKeepW`）：我方存活的 1 攻【突进】/【疾驰】单位每个给分。
//      用户原话：「妖精是突进，[是]解场牌，不随便卖」。
//
//   ④ 超进化保值（`superEffW`）：我方场上「已超进化 且 带持续时点效果」的单位给奖励。
//      超进化的价值是**当回合免伤 + 免破坏**（`SVWB_NO_SUPER_IMMUNE`），对鹿王这种
//      「回合末按自身攻击力分配伤害」的单位来说，等于「这一轮效果一定打得出来」。
//      叶值看不见回合末结算，所以只能用「这个超进化还在场上」当代理信号。
//
// 纪律：本文件只依赖 `core/effects.js` 的卡面查询（不是决策模块），只做叶值算术；
// 不读环境变量；不改任何既有导出。

import { effectsOf } from '../core/effects.js';
import {
  EVOLVE_TARGET_DEFAULTS,
  evolveTargetQuality,
  foeHealScore,
} from './evolve-target.js';

const alive = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const sumAtk = (b) => alive(b).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const atkOf = (u) => Number(u?.attack ?? u?.atk) || 0;
const hpOf = (u) => Number(u?.health ?? u?.life) || 0;
const kwsOf = (u) => (Array.isArray(u?.keywords) ? u.keywords : []);

/** 「回合末持续产出」的时点：留着它，下回合还会再产出一次（鹿王的分配伤害就在这里）。 */
const TURN_END_TIMINGS = ['onTurnEnd', 'onAllyTurnEnd', 'onMyTurnEnd', 'onEnemyTurnEnd'];
/** 「攻击时」的时点：它主动进攻时才会再生效。 */
const ATTACK_TIMINGS = ['onAttack', 'onAllyAttack'];
/** 「谢幕曲」：打死它有额外代价，但留着它本身不生价值 ⇒ 只小幅加权。 */
const LAST_WORDS_TIMINGS = ['lastWords', 'onDeath', 'onAllyDeath'];
const ALL_TIMINGS = [...TURN_END_TIMINGS, ...ATTACK_TIMINGS, ...LAST_WORDS_TIMINGS];

/** 有威胁的异能：不处理就会直接输或换亏。 */
const SCARY_KEYWORDS = ['毁灭', '必杀', '剧毒', '吸血', '守护', '疾驰', '突进'];

/** 我方「可当解场牌用」的进攻性异能（妖精是 1/1【突进】，见 ⑥ 保值项）。 */
const RUSH_KEYWORDS = ['突进', '疾驰'];

/** 单位带哪些「在场会生效果」的时点（空格分隔；空串=没有）。 */
export function persistentKinds(unit) {
  let fx;
  try {
    fx = effectsOf(unit);
  } catch {
    return '';
  }
  if (!fx || typeof fx !== 'object') return '';
  return ALL_TIMINGS.filter((k) => fx[k]).join(' ');
}

/** 单位是否带「在场会生效果」的能力（任一持续时点）。 */
export function hasPersistentEffect(unit) {
  return persistentKinds(unit) !== '';
}

/**
 * 纹章是否带「回合末连击门槛」效果（如安娜提玛 / 鹿王都是 onTurnEnd + gate combo min:3）。
 * 返回所需最小连击数；无此门槛返回 null。
 */
export function emblemComboGateOf(emblem) {
  const ote = emblem?.effects?.onTurnEnd;
  if (!ote || typeof ote !== 'object') return null;
  let need = null;
  const scan = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const v of o) scan(v);
      return;
    }
    const g = o.gate;
    if (g && g.src === 'counter' && g.key === 'combo' && typeof g.min === 'number') {
      need = Math.max(need ?? 0, g.min);
    }
    for (const v of Object.values(o)) scan(v);
  };
  scan(ote);
  return need;
}

const hasMark = (u, mark) =>
  (u?.grants ?? []).includes(mark) || (u?.tempGrants ?? []).includes(mark);

/** 我方单位是否值得为它花超进化点：已超进化 + 带持续时点效果 + 还活着。 */
function worthSuperKeep(unit) {
  if (unit?.superEvolved !== true) return false;
  if (hpOf(unit) <= 0) return false;
  return hasPersistentEffect(unit);
}

/** 威胁度参数默认值。全部可被 cfg 覆盖，方便单变量 A/B。 */
export const THREAT_DEFAULTS = Object.freeze({
  persistMul: 3, // 回合末持续产出的倍数（鹿王级）
  attackMul: 1.5, // 攻击时生效的倍数
  lastWordsMul: 1.2, // 谢幕曲（打死有代价）的倍数
  scaryMul: 1.5, // 威胁异能倍数
  superMul: 1.5, // 已超进化的倍数（体型更大，且其控制者回合免伤免破坏）
  immuneMul: 0.3, // 免伤+免破坏同时挂着（本回合解不掉）的折扣
  trashMul: 0.35, // 1 攻杂鱼折扣（「可以适当留」）
  highAtkFrom: 5, // 从几攻开始算「高攻」
  highAtkW: 1, // 高攻加码权重：t += highAtkW × (atk − highAtkFrom)
  minThreat: 6, // 低于这个威胁度的单位不进解场罚分（≈ 4/4）
});

/**
 * 合并威胁度参数。
 * **必须忽略 undefined**：`buildTeLeaf` 会把一整排 `cfg.xxx` 原样搬进 `threatCfg`，
 * 调用方没给的那些是 `undefined`——直接展开会把默认值覆盖成 undefined，于是
 * `t >= p.minThreat` 永远为假、解场罚分静默归零（这个坑踩过一次）。
 */
function withDefaults(cfg) {
  const p = { ...THREAT_DEFAULTS };
  for (const [k, v] of Object.entries(cfg ?? {})) {
    if (v === undefined || v === null) continue;
    const n = Number(v);
    if (Number.isFinite(n)) p[k] = n;
  }
  return p;
}

/**
 * 高攻单位的威胁度地板：攻击力 ≥ 这条线就算「残血也必须解」。
 *
 * 为什么要有：`minThreat` 是一道硬门槛（≈4/4 = 6.0），4/5 的剑王被打成 4/3 后
 * 威胁度 4+1.5 = 5.5 < 6 直接掉成 0 分，与 3/3 士兵（4.5）在叶面上无法区分
 * ⇒ 「已经打残的大怪」不再值得继续处理，解一半反而成了最优。
 */
export const THREAT_FLOOR_ATK = 4;
/** 「价值引擎」（每回合持续铺崽 / 持续回血）的额外威胁乘数。 */
export const THREAT_VALUE_ENGINE_MUL = 1.35;
/** 剑王·罗德诺艾尔四世：每回合持续铺 2/2 突进毁灭衍生，本身是价值引擎。 */
export const SWORD_KING_CARD_ID = 10624110;
/** 吸血 / 虹吸：每脚都在替对手回血。 */
export const THREAT_DRAIN_BONUS = 0.75;

/** 单位卡面是否带「给我方主战者回血」（每回合白赚血 ⇒ 优先解）。 */
function healsSelfLeader(unit) {
  if (unit?.silenced === true) return false;
  let fx;
  try {
    fx = effectsOf(unit);
  } catch {
    return false;
  }
  const heal = fx?.heal;
  if (!Array.isArray(heal)) return false;
  return heal.some((h) => h && (h.to === 'selfLeader' || h.to === 'allyLeader'));
}

/** 单个单位的威胁度（血量可被外部覆盖，供回合末伤害投影使用）。 */
function unitThreatHp(unit, hpRaw, p) {
  const hp = Number(hpRaw) || 0;
  if (hp <= 0 || hpOf(unit) <= 0) return 0;
  const atk = atkOf(unit);
  let t = atk + 0.5 * hp;

  // 「在场会有效果的」——用户点名的鹿王（onTurnEnd 按自身攻击力分配伤害）权重最高。
  const kinds = persistentKinds(unit);
  if (kinds) {
    if (TURN_END_TIMINGS.some((k) => kinds.includes(k))) t *= p.persistMul;
    else if (ATTACK_TIMINGS.some((k) => kinds.includes(k))) t *= p.attackMul;
    else t *= p.lastWordsMul;
  }
  // 已超进化：体型已被强化、且在其控制者回合免伤免破坏，处理成本明显更高。
  // （实测 286 个真实局面 / 448 个敌方单位里有 61 个已超进化。）
  if (unit?.superEvolved === true) t *= p.superMul;
  // 免伤 + 免破坏同时挂着 ⇒ 本回合**解不掉**，罚它等于逼 A7 白交牌。
  // 注：在「我方回合开始」的状态里这条分支实测不可达（`revertTempBuffs` 在他们各自
  // 回合末就把标记清了），保留是为了回合中途的推演里不会误罚。
  const bothImmune = hasMark(unit, 'immuneDamage') && hasMark(unit, 'immuneDestroy');
  if (bothImmune) t *= p.immuneMul;

  // 威胁异能。
  const kws = kwsOf(unit);
  const scary = kws.some((k) => SCARY_KEYWORDS.includes(k));
  if (scary) t *= p.scaryMul;
  // 1 攻杂鱼：没有威胁异能就打折 —— 用户明说这类可以留。
  if (atk <= 1 && !scary) t *= p.trashMul;
  // 「其它优先解高攻」：按超过门槛的攻击力再线性加码，8/8 才能排到 4/4 前面。
  if (atk > p.highAtkFrom) t += p.highAtkW * (atk - p.highAtkFrom);

  // 吸血/虹吸：场攻相同但净收益高出一整段。
  const drain = hasMark(unit, 'drain') || kws.includes('吸血') || kws.includes('虹吸');
  if (drain) t += THREAT_DRAIN_BONUS * atk;
  // 持续产出的价值引擎（剑王 / 每回合给我方主战者回血）：
  // 留着它不只是这点身材，而是每回合再赚一次。
  if (Number(unit?.cardId ?? unit?.id) === SWORD_KING_CARD_ID || healsSelfLeader(unit)) {
    t *= THREAT_VALUE_ENGINE_MUL;
  }

  // 高攻残血单位不低于门槛。免伤 + 免破坏（根本解不掉）不适用。
  if (atk >= THREAT_FLOOR_ATK && !bothImmune) t = Math.max(t, p.minThreat);
  return t;
}

/** 单个单位的威胁度。数值本身无单位，只用来排序和加权求和。 */
export function unitThreat(unit, cfg = {}) {
  return unitThreatHp(unit, hpOf(unit), withDefaults(cfg));
}

// =========================================================================
// 回合末伤害投影：冰界鹿王 `onTurnEnd`（`enemyFollowerAll` + `distribute`，
// `amountSpec = selfAttack`）。纯读投影，不跑 `END_TURN`（那会真的翻回合）。
//
// 口径与 `src/core/damage.js` 的 `distributeDamage` 逐点对齐：
//   · 按登场顺序取第一个活着的敌方单位，每次扣 1 点；
//   · 【屏障】白挡一次（消耗 1 点），之后照常扣；
//   · 【免伤】打不进去，但仍然消耗伤害（它永远占着「第一个活着的位置」）
//     ⇒ 整池伤害被吞掉；
//   · 打空全场的余量不转移给主战者（`to: enemyFollowerAll`）。
// =========================================================================

/** 冰界鹿王：回合末按自身攻击力对敌方全体随从分配伤害。 */
export const DEER_KING_CARD_ID = 10714120;

/** 我方回合末鹿王将要打出的伤害总量（存活、未沉默的鹿王攻击力之和）。 */
export function deerEotPool(meBoard) {
  return alive(meBoard)
    .filter((u) => u?.silenced !== true && Number(u?.cardId ?? u?.id) === DEER_KING_CARD_ID)
    .reduce((s, u) => s + Math.max(0, atkOf(u)), 0);
}

/** 把 `pool` 点回合末伤害投影到敌方随从血量上；无伤害/空场返回 null。 */
export function projectEotFoeHealth(foeBoard, pool) {
  const board = Array.isArray(foeBoard) ? foeBoard : [];
  const total = Math.max(0, Number(pool) || 0);
  if (total <= 0 || board.length === 0) return null;
  const hp = board.map((u) => hpOf(u));
  if (!hp.some((h) => h > 0)) return null;
  let rem = total;
  for (let i = 0; i < board.length; i += 1) {
    if (rem <= 0) break;
    const u = board[i];
    if (hp[i] <= 0) continue;
    if (hasMark(u, 'immuneDamage')) break;
    if (hasMark(u, 'barrier')) {
      rem -= 1;
      if (rem <= 0) break;
    }
    const d = Math.min(rem, Math.max(0, hp[i]));
    hp[i] -= d;
    rem -= d;
  }
  return hp;
}

/** 我方回合末投影后的敌方总场攻（⑬ 用）。 */
export function projectedFoeAtk(foeBoard, pool) {
  const board = Array.isArray(foeBoard) ? foeBoard : [];
  const hp = projectEotFoeHealth(board, pool);
  if (!hp) return alive(board).reduce((s, u) => s + atkOf(u), 0);
  return board.reduce((s, u, i) => (hp[i] > 0 ? s + atkOf(u) : s), 0);
}

/**
 * 敌方场面的威胁快照。
 * @param {Array} board 敌方场面
 * @param {Object} cfg 威胁度参数
 * @param {Array<number>} [hpOverlay] 逐位覆盖血量（回合末伤害投影用）
 * @returns {{ total: number, count: number, units: Array<{unit: object, threat: number}> }}
 *   `total` = 所有**达到 `minThreat` 门槛**的单位威胁之和；`count` = 这些单位的个数；
 *   `units` = 逐个明细（诊断用）。
 */
export function boardThreat(board, cfg = {}, hpOverlay = null) {
  const p = withDefaults(cfg);
  const units = [];
  let total = 0;
  let count = 0;
  const list = Array.isArray(board) ? board : [];
  for (let i = 0; i < list.length; i += 1) {
    const u = list[i];
    const hp = Array.isArray(hpOverlay) && hpOverlay[i] !== undefined ? hpOverlay[i] : hpOf(u);
    if (Number(hp) <= 0) continue;
    const t = unitThreatHp(u, hp, p);
    units.push({ unit: u, threat: t });
    if (t >= p.minThreat) {
      total += t;
      count += 1;
    }
  }
  units.sort((a, b) => b.threat - a.threat);
  return { total, count, units };
}

/** 场上符合「大怪」门槛（生命 ≥ minHp）的随从。旧的个数口径，保留给诊断脚本。 */
export function bigUnits(board, minHp) {
  const t = Number(minHp) || 0;
  return alive(board).filter((u) => hpOf(u) >= t);
}

/**
 * 造一个 A7 专用叶值函数。
 *
 * @param {Function} baseFn 既有叶值（A7 里是 `Φ + λV`，A4 同源）。
 * @param {Object} cfg
 * @param {number} [cfg.bigLeftW]   残留单位威胁罚分权重（0=关）
 * @param {number} [cfg.halfClearW] 「解一半」追加罚分（0=关）
 * @param {number} [cfg.superEffW]  我方「已超进化且带持续效果」单位的奖励（0=关）
 * @param {number} [cfg.drawW]      每张净摸牌的**罚分**（手牌已 ≥ `lowHand` 时的档位，0=关）
 * @param {number} [cfg.drawLowW]   手牌低于 `lowHand` 时每张净摸牌的奖励（0=关）
 * @param {number} [cfg.lowHand]    「手牌不足」阈值（默认 5）
 * @param {number} [cfg.comboW]     回合末连击数每点的分（0=关）
 * @param {number} [cfg.rushKeepW]  我方存活 1 攻突进/疾驰单位每个的分（0=关）
 * @param {number} [cfg.faceW]      本回合打掉敌方主战者生命的每点分（0=关）
 * @param {number} [cfg.nearLethalBonus] 敌血压进斩杀线的固定奖励（0=关）
 * @param {number} [cfg.nearLethalHp]   「斩杀线」血量上限
 * @param {number} [cfg.minThreat]   进解场罚分的威胁门槛（见 `THREAT_DEFAULTS`）
 * @param {number} [cfg.evolveWasteW] 本回合花掉进化机会却没换来任何留存收益的定额罚分（0=关）
 * @param {number} [cfg.emblemW]    我方每枚未过期纹章的奖励（进化安纳提玛的核心收益，0=关）
 * @param {number} [cfg.extraPpKeepW] 后手额外 PP 用满 `totalUses` 次的罚分（0=关）
 * @param {number} [cfg.extraPpTotal] 额外 PP 总次数，跟 `ruleset.extraPp.totalUses` 对齐（默认 2）
 * @param {number} [cfg.extraPpKeepTurn] 只在这个回合数以内罚（0=不限）
 * @param {number} [cfg.lethal=1000] 终局硬夹阈值，与 turn-ends 的 cfg.lethal 一致
 * @param {Object} [cfg.root]        回合起点的参照量，**必须是 getter/函数**：
 *         `{ threat(), bigCount(), hand(), foeHp(), emblems(), me: { deckCount() } }` ——
 *         每次决策会被重新赋值，不能在这里快照成数字，否则一次 bench 全程只拿到第一回合的值。
 * @returns {Function} 叶值函数；全参为 0 时原样返回 `baseFn`。
 */
export function buildTeLeaf(baseFn, cfg = {}) {
  const bigLeftW = Number(cfg.bigLeftW ?? 0) || 0;
  const halfClearW = Number(cfg.halfClearW ?? 0) || 0;
  const superEffW = Number(cfg.superEffW ?? 0) || 0;
  const drawW = Number(cfg.drawW ?? 0) || 0;
  const drawLowW = Number(cfg.drawLowW ?? 0) || 0;
  const lowHand = Number(cfg.lowHand ?? 0) || 0;
  // ㉝ 「神域的物证」`90001210`：1 费启动抽 1 + 自我消灭。它的补牌**不缩牌库**
  // （`deckCutTotal` 恒 0、净增手牌 = 0），③ 的低手牌档奖励完全看不见它
  // ⇒ 手牌不足时手里压着它等于白压一张。按张数给「本回合用掉」的奖励。
  const evidenceHoldPenalty = Number(cfg.evidenceHoldPenalty ?? 0) || 0;
  const EVIDENCE_CARD_ID = 90001210;
  const comboW = Number(cfg.comboW ?? 0) || 0;
  // ⑧ 连击门槛兑现：`comboGateW` 每「一次真的吃到自己门槛」的奖励分。
  // 查表钩子由调用方注入（`src/decide/combo-gate.js` 的 `makeComboNeedOf`），
  // 本文件不 import 卡表 —— 叶值只该看得见这一局，不该背全卡库。
  const comboGateW = Number(cfg.comboGateW ?? 0) || 0;
  const comboNeedOf = typeof cfg.comboNeedOf === 'function' ? cfg.comboNeedOf : null;
  const comboBonusOf = typeof cfg.comboBonusOf === 'function' ? cfg.comboBonusOf : null;
  const rushKeepW = Number(cfg.rushKeepW ?? 0) || 0;
  const faceW = Number(cfg.faceW ?? 0) || 0;
  // ②「进化回合前不抢血」：`faceW` 在 `turn < fromTurn[mySeat]` 时乘这个系数（默认 1 ⇒ 逐位不变）。
  // 0 = 进化回合前完全不奖励脸伤（用户口径本意），0.5 = 只压一半（若 0 太硬再退到这档）。
  const facePreEvoMulRaw = Number(cfg.facePreEvoMul ?? 1);
  const facePreEvoMul = Number.isFinite(facePreEvoMulRaw) ? facePreEvoMulRaw : 1;
  // 进化开放回合兜底（ruleset 里读不到时用）：与 `svwb.json` 的 `evolution.evolve.fromTurn` 一致。
  const evoFromTurnFallback = {
    first: Number(cfg.evoFromTurnFirst ?? 5) || 5,
    second: Number(cfg.evoFromTurnSecond ?? 4) || 4,
  };
  const nearLethalBonus = Number(cfg.nearLethalBonus ?? 0) || 0;
  const nearLethalHp = Number(cfg.nearLethalHp ?? 0) || 0;
  const evolveWasteW = Number(cfg.evolveWasteW ?? 0) || 0;
  const emblemW = Number(cfg.emblemW ?? 0) || 0;
  const interrogationEmblemMulRaw = Number(cfg.interrogationEmblemMul ?? 1);
  const interrogationEmblemMul = Number.isFinite(interrogationEmblemMulRaw) ? interrogationEmblemMulRaw : 1;
  const epOverflowW = Number(cfg.epOverflowW ?? 0) || 0;
  // 进化回合前（先手 T1~T4 / 后手 T1~T3）：若我方场面已有守护或场攻占优且敌方无高攻威胁(<=3攻)，
  // 手牌保留高攻突进解牌（如 3 费 4/2 突进迷人怪兽 10732110）留到进化回合解进化大怪。
  const preEvoHoldRushW = Number(cfg.preEvoHoldRushW ?? 0) || 0;
  // ⑭-b 纹章当回合触发纯正向奖励：每枚未过期纹章若带回合末连击门槛且本回合已达标，
  // 给予 +emblemTrigW（绝不倒罚未达标，避免像旧 ⑭ 那样惩罚进化安娜提玛本身）。
  const emblemTrigW = Number(cfg.emblemTrigW ?? 0) || 0;
  const extraPpKeepW = Number(cfg.extraPpKeepW ?? 0) || 0;
  const extraPpTotal = Number(cfg.extraPpTotal ?? 0) || 0;
  const extraPpKeepTurn = Number(cfg.extraPpKeepTurn ?? 0) || 0;
  // ⑧-b 额外 PP **早用**罚：每次「在 keepTurn 之前就花掉额外 PP」的罚分。
  const extraPpEarlyW = Number(cfg.extraPpEarlyW ?? 0) || 0;
  // ⑧-c 手握安娜提玛时在 T4 前花掉额外 PP 的追加罚分（保住 T1-T5 唯一一把钥匙打 4+1）。
  const extraPpEarlyAnaW = Number(cfg.extraPpEarlyAnaW ?? 0) || 0;
  const extraPpEarlyUntil = Number(cfg.extraPpEarlyUntil ?? 0) || 0;
  const lethal = Number(cfg.lethal ?? 1000) || 1000;
  // ⑪ 「不乱交 1 费」（默认 0 ⇒ 不进热路径；**负值才是本意**）。
  //
  // 用户口径原文：「不乱交 1 费，指的是妖精、天枪、发芽 —— 不需要解场就不出妖精，
  // 打不出连击就不出发芽。」补充：「发芽也不乱交，**它也有突进**。」
  // ⇒ 三张统一按「对手没有值得解的东西就不该出」判，只有这一条判据：
  //   · `90011110` 妖精 1 费 1/1 突进（本卡组唯一来源是「虫风花的飞翔」`10511310`）；
  //   · `10614120` 古旧天枪·萨莎妮德 1 费 1/1 虹吸（入场曲给『天枪深渊』）；
  //   · `10911110` 发芽组员 1 费 1/1 突进（卡面【入场曲】【连击_3】抽 1）。
  // 共同点：都是**1 费突进/补刀料**，价值在「换掉对手场上的东西」。对手场上没有值得解的
  // 目标时打出去 = 拿 1 费换一个站不住的 1/1，还烧掉一张下一回合的连击填充料。
  //
  // **为什么必须放在这里、用 `path`**：这不是终局面能看出来的量。「这张 1 费是哪一步交的」
  // 只存在于动作序列里，所以按 `path` 数 PLAY_CARD 命中白名单的次数，再看**终局面**的
  // 对手场面是否值得解。曾经误写在 `rollout.js` 的 `scoreCandidatesRollout`（A4 的打分器，
  // A7 的 `enumerateTurnEnds` 根本不调用），剂量 −8→−24 读数逐位不变（STATUS.md §8.41）。
  //
  // 与 `comboGateDrawWait`/`comboBlankPenalty` 的分工，两条**不重复**：
  //   · 那两条管「**连击门槛凑不到**」（看自己的 combo 与 PP 预算）—— 发芽的抽 1 会白扔；
  //   · 本条管「**对手没东西可解**」（看对手场面）—— 三张牌的解场价值为 0。
  // 判据正交，故意允许双罚：对手大随从但连击凑不到 ⇒ 只吃前者（该出发芽去换）；
  // 对手空场但连击够了 ⇒ 只吃本条；两者都成立 ⇒ 双罚（正是最该收手的时候）。
  const cheapNoClearHoldBias = Number(cfg.cheapNoClearHoldBias ?? 0) || 0;
  const cheapNoClearThreatMax = Number(cfg.cheapNoClearThreatMax ?? 2);
  const cheapNoClearMaxCost = Number(cfg.cheapNoClearMaxCost ?? 1);
  const cheapNoClearCardSet = (() => {
    const raw = cfg.cheapNoClearCards;
    if (Array.isArray(raw)) {
      const ids = raw.map(Number).filter(Number.isFinite);
      return ids.length ? new Set(ids) : null;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s === '' || s === '-') return null;
      const ids = s.split(',').map((x) => Number(x.trim())).filter(Number.isFinite);
      return ids.length ? new Set(ids) : null;
    }
    // 未注入 ⇒ 用用户点名的三张（与 bench 的 `--cheap-no-clear-cards` 默认一致）。
    return new Set([90011110, 10614120, 10911110]);
  })();
  // ⑫ 「超进化鹿王」（默认 0 ⇒ 不进热路径；**负值才是本意**）。
  //
  // 用户口径原文：「超进化鹿王，回血，连击，混回合。」⇒ `冰界鹿王 10714120`（6 费）是这套牌
  // 唯一能把「回血 + 连击 + 混回合」一次做齐的牌，属于四条硬约束之一。
  // 但 A7 的叶值里**没有任何一项**知道「场上有鹿王可打」——④ `superEffW` 只奖励
  // 「已超进化且带持续效果」的单位，而鹿王的价值在**触发**（超进化时的效果）不在持续，
  // 所以 `superEffW` 看不见它；`evolveTargetW`（⑨）默认还是 0。
  // 于是实测出现反例：T9 手牌同时有「冰界鹿王 + 操量安纳提玛」，A7 全体铺场、
  // 一张鹿王都没打（`logs\tmp_pairdiff_check.txt`）。
  //
  // 判据：**回合起点**同时满足
  //   · 手牌里有白名单牌（默认鹿王）；
  //   · 场上没有同名单位（否则「上回合已经打过了」不该重复要求）；
  //   · `me.resource >= kingPlayMinPp`（默认 6，即本回合真付得起）；
  // 而**本回合的动作序列** `path` 里没有打出它 ⇒ 罚 `|kingPlayW|`。
  // 与 ⑪ 一样必须读 `path`：终局面看不出「这张牌本回合有没有被考虑过」。
  const kingPlayW = Number(cfg.kingPlayW ?? 0) || 0;
  const sweetChainW = Number(cfg.sweetChainW ?? 0) || 0;
  const kingPlayMinPp = Number(cfg.kingPlayMinPp ?? 6) || 0;
  const kingPlayCardSet = (() => {
    const raw = cfg.kingPlayCards;
    // 约定：`null` = 显式关掉本项（bench 用 `--king-play-cards -` 传 null）；
    // `undefined` = 走默认名单。二者必须区分，否则「关掉」会静默退回默认白名单。
    if (raw === null) return null;
    const parse = (x) => {
      const id = Number(String(x).trim());
      return Number.isFinite(id) ? id : null;
    };
    if (Array.isArray(raw)) {
      const ids = raw.map(parse).filter((x) => x !== null);
      return ids.length ? new Set(ids) : null;
    }
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s === '' || s === '-') return null;
      const ids = s.split(',').map(parse).filter((x) => x !== null);
      return ids.length ? new Set(ids) : null;
    }
    return new Set([10714120]);
  })();

  // ⑬ 「没斩杀就必须清场」（默认 0 ⇒ 不进热路径）。
  //
  // 用户口径（2026-02，对着 g7/T6 的输局说的）：「没有斩杀却不清场，t6 用额外 pp 直接下赛德斯。」
  // 反例：我 8 血、敌 14 血，敌场 `过度守护者·莉欧娜 4/2` + `你的前辈·欧丝 2/2` +
  // `掌握天空命运的少女·露莉亚 1/1`（场攻 7）。A7 选择 `USE_EXTRA_PP → 离合有终·赛德斯&梅希亚`
  // 并只换掉两只小怪、留着 4/2，下一回合被压死。
  //
  // 根因不是「① 解场权重不够」，而是 ① **结构上看不见这一手**：
  //   `boardThreat` 只累计 `threat >= minThreat`（默认 **6**）的单位，
  //   而 4/2 ⇒ 4+0.5×2 = **5 < 6**、2/2 ⇒ 3、1/1 破鱼 ⇒ ≈0.5，**三只全部不进罚分**
  //   ⇒ 清小怪在叶面上收益恰好 0，而铺一只 7/7（威胁 10.5）在 Φ 里是几十点的正收益
  //   ⇒ A7 必然选「下赛德斯、不清场」。
  // 这和「解场率与胜率反相关」的历史结论不矛盾：那次是**高威胁**单位解不掉，
  // 这次是**低威胁但正压线**的一群小怪。判据不能只看单只威胁，必须看**总场攻与我血量的关系**。
  //
  // 判据（非斩杀局面，斩杀已被最上面的 `Math.abs(v) >= lethal` 硬夹拦掉）：
  //   `foeBoardAtk * mustClearHpMul >= myHp` ⇒ 这一波打我脸就要命/半条命，
  //   此时按**残留攻击力**直接罚 `mustClearAtkW × foeBoardAtk` —— 用攻击力而不是威胁度，
  //   因为致命的正是「每只小怪都能踢到脸上」这件事，与它有没有威胁异能无关。
  const mustClearAtkW = Number(cfg.mustClearAtkW ?? 0) || 0;
  const mustClearHpMul = Number(cfg.mustClearHpMul ?? 0) || 2;

  // ⑭ 「有纹章后，打 3 连击」（默认 0 ⇒ 不进热路径）。
  //
  // 用户口径（2026-02）：「有纹章后，打 3 连击优先级只排在斩杀后面。」
  // 纹章 = `操量的安纳提玛·达斯特迪兹`（10714110）进化时给的 `onEvolve.emblemGain`，
  // 是这套牌的**引擎开关**：纹章在场后，连击 3 才让 `发芽组员` / `枝叶大姐大` / `绿风细剑师`
  // 的门槛开始兑现（见 `combo-gate.js`、本文件 ⑧-pre）。而 ⑤ `comboW`（默认 3/点）把
  // 「打了几张」和「有没有到位」一视同仁，`comboGateW` 只奖励「真的兑现了门槛的那一张」，
  // 两者都不知道「纹章在场 ⇒ 3 连击是必须完成的动作」。
  // ⇒ 有未过期纹章、而回合末连击数不足 `emblemComboNeed`（默认 3）时，按缺口罚。
  // 权重需要明显大于 ⑤（3/点）与单张牌面收益，方向是「优先级仅次于斩杀」。
  const emblemComboW = Number(cfg.emblemComboW ?? 0) || 0;
  const emblemComboNeed = Number(cfg.emblemComboNeed ?? 0) || 3;

  // ⑮ 「尽早进化安娜提玛」：在进化回合（含）之前，终点手牌里**还留着**安娜提玛 ⇒ 按 `anaPlayW` 罚。
  //   卡片 id 走配置（默认 10714110 `操量的安纳提玛·达斯特迪兹`），`anaUntilTurn` 默认 5
  //   （先手进化回合是 5、后手是 4，取上界覆盖两者）。
  const anaPlayW = Number(cfg.anaPlayW ?? 0) || 0;
  const anaCardId = String(cfg.anaCardId ?? 10714110);
  const anaUntilTurn = Number(cfg.anaUntilTurn ?? 0) || 5;

  // ⑮-b 「进化回合当回合，安娜提玛在手就必须把它进化掉」。
  //   ⑮（`anaPlayW`）作为**叶面罚项**在 8 seed 全量上两档全负（12 ⇒ 84.19 / 20 ⇒ 83.40，
  //   基准 84.85），原因与 ⑫ 同源：它按「终点手牌里还有安娜提玛」计价，这个条件在
  //   T1–T3 也成立（PP 不够，所有候选同时被罚 = 常数项，不改排序），却在 T4/T5 把
  //   **已经打出但还没来得及进化** 的候选一起罚了，噪声压过信号。
  //   ⇒ ⑮-b 换成「只在进化回合当回合、且**起点手上真有**安娜提玛时才计价」，
  //   并且做成**对称奖惩**：终点场上有已进化的安娜提玛 ⇒ `d -= W`；
  //   没有 ⇒ `d += W`。这样「打出并进化」相对「没进化」有 2W 的净优势，
  //   而其他回合、其他局面一律不参与（不会压掉终局牌）。
  //   `evoTurn`：后手 4 / 先手 5，与 `data/rulesets/svwb.json` 的
  // ⑮-b 进化回合当回合把安娜提玛进化掉（对称奖惩，见 `te-leaf.js` 声明段）。
  const anaEvoW = Number(cfg.anaEvoW ?? 0) || 0;
  // ⑯ 进化前 1 回合（先手 T4 / 后手 T3）手握安娜提玛时，保留至少 1 张 ≤1 费弹药的奖励，
  //    确保下回合 4 费安娜进化后能接 1 费牌当回合触发纹章（连击_3）。默认 0 关。
  const anaHoldCheapW = Number(cfg.anaHoldCheapW ?? 0) || 0;
  // ⑰ 纹章防过冲省弹药罚：有纹章（或手握安娜）且无大怪威胁、非压斩杀线、非多门槛兑现时，
  //    回合末 endCombo > 3 且打出了纯低费弹药（奥秘/妖精/莫埃尔/天枪），按多余张数 min(k, endCombo-3) 扣分，
  //    把多余弹药省给下一回合继续触发纹章（与出牌顺序无关，不污染 hashState 去重）。默认 0 关。
  const emblemOverComboW = Number(cfg.emblemOverComboW ?? 0) || 0;
  const OVER_COMBO_AMMO_IDS = new Set([90011310, 90011110, 10811130, 10614120]);
  // ---- 土片巫师专有项（默认全 0 关，不影响连击妖及其他卡组）----
  // ⑱ A7 版防空打废法术：空场乱打随机单解/伤害法术（玛纳利亚魔弹/暴风破），或满血无增幅打纯回血（团聚）。
  const wasteSpellW = Number(cfg.wasteSpellW ?? 0) || 0;
  // ⑲ 断土预警 / 拉拉安瑟姆留土线：T4+ 手握秘术消费牌却 0 土（或握拉拉安瑟姆却 < 2 土）⇒ 扣分。
  const sigilReserveW = Number(cfg.sigilReserveW ?? 0) || 0;
  // ⑳ 先拍启动受益者再点启动：同回合先 ACTIVATE 再拍 迷歌侦探/审讯/歌剧助手/碎心勤务员 ⇒ 扣分（不罚无聊顾问，因手牌无聊顾问可先启动减费）。
  const activateOrderW = Number(cfg.activateOrderW ?? 0) || 0;
  // 土印软封顶：超过 12 层后抵消多余的 sigilWeight 虚高分，避免后期空场狂点炼金炉囤到 25+ 层土不拍随从。
  const sigilSoftCapW = Number(cfg.sigilSoftCapW ?? 0) || 0;
  const EARTH_CONSUMERS = new Set([10734110, 10732110, 10432120, 10733110, 10533110, 10234120]);
  const EARTH_BOOST_PAYOFFS = new Set([10534120, 10833310, 10131320, 10831310, 10832110, 10834110, 10532120, 10934120]);
  const ACTIVATE_FIRST_PLAY_BENEFICIARIES = new Set([11034110, 11033310, 11033110, 11031110]); // 迷歌侦探/审讯/歌剧助手/碎心勤务员
  // ---- 愚者增幅专有项（默认全 0 关，不影响任何既有卡组）----
  // ㉘ 首点超进化交给「漫步的《愚者》·琳库露 (10534110)」洗 10 张进牌库（补偿浅模拟不结算 deckAdd 的盲区）
  const foolSuperEvoW = Number(cfg.foolSuperEvoW ?? 0) || 0;
  // ㉙ 削减敌方最大生命值上限（琳库露纹章 / 传承的意志复活琳库露）的每点永久净收益奖励
  const foolMaxHpDropW = Number(cfg.foolMaxHpDropW ?? 0) || 0;
  // ㉚ 严禁非斩杀时裸拍未达 10 增幅的「恩爱的大地·坦忒拉&拉缇卡 (10834110)」白丢苍奏之四/宏大的回归
  const tatraHoldW = Number(cfg.tatraHoldW ?? 0) || 0;
  // ㉛ 琪可 (10833110) 必须先进化减费再打玛纳利亚魔弹 (90031310)
  const ticoEvoOrderW = Number(cfg.ticoEvoOrderW ?? 0) || 0;
  // ㉜ T1~T3 手握大游戏世界 (10503210) 且场上尚无时优先早拍吃满倒计数过牌
  const worldEarlyW = Number(cfg.worldEarlyW ?? 0) || 0;
  // ㉝ 未洗 10 张琳库露前、超进化解禁前（先手 T1~T6 / 后手 T1~T5），非致命威胁下留住至少 1 张琳库露用于超进化洗牌（手里有2+张时允许先拍1张挂纹章）
  const foolHoldForSuperW = Number(cfg.foolHoldForSuperW ?? 0) || 0;
  // ㉞ 尚未洗 10 张琳库露时，非致命威胁下严禁把超进化交给非琳库露随从（无论 2 点还是 1 点超进化）
  const foolReserveSuperW = Number(cfg.foolReserveSuperW ?? 0) || 0;
  // ㉟ 超进化洗牌前「适当划水，保留刷好增幅的大过牌」：无太大解场压力时憋住 钢铁的小憩/萨米&玛莉/余韵 等到洗 10 张后再爆发
  const foolPreWashHoldW = Number(cfg.foolPreWashHoldW ?? 0) || 0;
  // ㊱ 超进化洗 10 张琳库露后「猛过牌」：洗牌后（含本回合已超进化琳库露）每从牌库安全抽 1 张（不爆牌）大幅加分
  const foolPostWashDrawW = Number(cfg.foolPostWashDrawW ?? 0) || 0;
  // ㊲ 同回合顺序锁：若本回合超进化了琳库露，必须先超进化洗 10 张进牌库，再打大过牌/启动抽牌
  const foolSevoBeforeDrawW = Number(cfg.foolSevoBeforeDrawW ?? 0) || 0;
  // ㊳ 愚者普通进化分工：鼓励普通进化琪可 (10833110) 拿双 0 费魔弹解场刷增幅，非必死时禁止把普通进化浪费在琳库露 (10534110) 1/1 白板上
  const ticoEvoBonusW = Number(cfg.ticoEvoBonusW ?? 0) || 0;
  // ㊴ 钢铁的小憩 (10833310) 5 增幅门槛护栏：非必死且手牌 >= 3 时，禁止把未满 5 增幅的小憩当白板 3 费纯抽 2 打掉
  const foolRestGateW = Number(cfg.foolRestGateW ?? 0) || 0;
  // ㊵ 洗牌前后爆牌重罚：按浅模拟真实预计手牌 (handNow + deckCutTotal) 超过 9 的溢出张数重罚，防止烧掉洗入牌库的琳库露
  const foolOverdrawW = Number(cfg.foolOverdrawW ?? 0) || 0;
  // ㊶ 传承的意志 (10803310) 护栏：低压力时严禁把传承当 2 费打 3 空扔，留给墓地琳库露亡者召还削上限或斩杀加攻
  const foolInheritHoldW = Number(cfg.foolInheritHoldW ?? 0) || 0;
  // ㊷ 明越花·阿罗 (10534120) 斩杀组件保护：无大怪威胁且非斩杀时保留 1 张阿罗在手，留给斩杀回合 0 费落地进化点己方随从变 4/4 疾驰混斩
  const foolAroHoldW = Number(cfg.foolAroHoldW ?? 0) || 0;
  // ㊸ 仅憋大过牌开关（0=原规则同时憋小抽牌；1=只憋大过牌小憩/萨米/余韵，放行 1 费智慧光辉/物证/理想国前期滤薄牌库刷增幅）
  const foolHoldBigOnly = Number(cfg.foolHoldBigOnly ?? 0) || 0;
  // ㊹ 愚者反空过与费用利用率惩罚（严格大于憋牌罚分，禁止 T2–T5 有牌可打却白白空过）
  const foolPassPenaltyW = Number(cfg.foolPassPenaltyW ?? 0) || 0;
  // ㊺ 刷满增幅 0/1 费过牌（1 费小憩 / 0-1 费萨米&玛莉 / 0-1 费余韵）不爆牌规划使用奖励
  const foolCheapDrawPlanW = Number(cfg.foolCheapDrawPlanW ?? 0) || 0;
  // ㊻ 明越花·阿罗 (10534120) / 暴风破 (10831310 / 10131320) 点杀敌方大怪奖励
  const foolBigClearW = Number(cfg.foolBigClearW ?? 0) || 0;
  const FOOL_BIG_DRAW_IDS = new Set([10833310, 10832110, 10531310, 10532120]); // 钢铁的小憩 / 快乐绽花·萨米&玛莉 / 明越花的转变 / 余韵俳谐师
  const FOOL_ANY_DRAW_IDS = new Set([10833310, 10832110, 10531310, 10532120, 10031310]); // 另含 智慧光辉
  const FOOL_SPELL_IDS = new Set([10031310, 10831310, 11032310, 10803310, 10832310, 11033310, 10833310, 90031310, 90034340, 90034350, 10531310]);
  // ---- 证据皇家专有项（默认全 0 关）----
  // ㉑ 为武皇的变貌·贝尔铁佐（10924120）等多次攻击终结卡保留最后 1 点超进化（进化12伤/超进化15伤）
  const reserveSuperMultiW = Number(cfg.reserveSuperMultiW ?? 0) || 0;
  // ㉒ 偏控制回血与血线维持奖励（每净回复 1 点血量额外加分）
  const controlHealW = Number(cfg.controlHealW ?? 0) || 0;
  // ㉓ 诺·莱芙的问答（11023310）必须后于证据护符启动（先启动才额外召唤纯真卖报人）
  const activateBeforeQuestW = Number(cfg.activateBeforeQuestW ?? 0) || 0;
  // 证据皇家手牌成长（纯真卖报人/俏皮设计师/安逸爱好家/表里侦探·诺·莱芙 启动证据后攻血互换+1/+0）
  const handGrowW = Number(cfg.handGrowW ?? 0) || 0;
  const ROYAL_EVIDENCE_GROW_IDS = new Set([11021110, 11022110, 11023110, 11024110]);
  // ---- 兔教专有项（默认全 0 关）----
  // ㉔ 场上存活地害之兔（90061140）自带 3/3 突进 + 谢幕打脸 2 伤的额外高压估值
  const rabbitPressureW = Number(cfg.rabbitPressureW ?? 0) || 0;
  // ㉖ 替死鬼保护：防止召唤地害之兔把手里 ≥5 费核心牌（拉碧妲赫特/荒废繁殖/莉迪耶尔/地害矫正者）白白消失
  const rabbitFodderGuardW = Number(cfg.rabbitFodderGuardW ?? 0) || 0;
  const RABBIT_CORE_HIGH_IDS = new Set([11064110, 11062310, 10864120, 11063110]);
  // ㉗ 通用「余费抽牌信息期权」：浅模拟看不到新抽到的牌，若在留有余费时先触发真抽牌（如提前爆大游戏世界、
  // 启动理想国/物证），真实对局会立刻重搜并根据抽上的新牌调整余下 PP 的决策；给余费抽牌适当期权奖励。
  const drawOptionW = Number(cfg.drawOptionW ?? 0) || 0;
  // ㉘ 先抽牌期权偏置：终局面同分时把「先抽牌后打牌」排到最前面（如 T5 先拍炼金炉过牌再打解场），
  // 让实机执行完第一张抽牌动作后立即重搜。
  const drawFirstW = Number(cfg.drawFirstW ?? 0) || 0;
  // ㉙ 超进化点保值：己方尚有普通 EP 可用时，不对不带【超进化时】效果的单位（如仅带【进化时】的拉拉）浪费稀缺 SEP。
  const sepSaveW = Number(cfg.sepSaveW ?? 0) || 0;
  // ㉚ 拉拉土法缺核断资源态（T6+ 手牌无拉拉、无拉拉纹章、无 ≥5 费终端）：强化找核抽牌与新挂迷歌侦探续航纹章。
  const lalaLowResDrawW = Number(cfg.lalaLowResDrawW ?? 0) || 0;
  const lalaDetectiveEmbW = Number(cfg.lalaDetectiveEmbW ?? 0) || 0;
  // ㉛ 迷歌侦探纹章「本回合第一次启动护符 0 费白嫖」收益 & 审讯/能力净赚 EP 奖励
  const freeActivateW = Number(cfg.freeActivateW ?? 0) || 0;
  const epGainW = Number(cfg.epGainW ?? 0) || 0;

  // ⑨ 进化目标质量 + ⑩ 对手回血画像。
  // `evolveTargetW` 默认 0 ⇒ 整块不参与计算，A7 历史行为逐位不变。
  const evolveTargetW = Number(cfg.evolveTargetW ?? 0) || 0;
  const evoEffectW = Number(cfg.evoEffectW ?? EVOLVE_TARGET_DEFAULTS.evoEffectW);
  const superEffectW = Number(cfg.superEffectW ?? EVOLVE_TARGET_DEFAULTS.superEffectW);
  const chargeW = Number(cfg.chargeW ?? EVOLVE_TARGET_DEFAULTS.chargeW);
  const rushW = Number(cfg.rushW ?? EVOLVE_TARGET_DEFAULTS.rushW);
  const foeHealPivot = Number(cfg.foeHealPivot ?? EVOLVE_TARGET_DEFAULTS.foeHealPivot);
  // 「卡名 → 主战者回血权重」表，由调用方从卡表建好注入（叶值不背全卡库）。
  const foeHealNames = cfg.foeHealNames instanceof Map ? cfg.foeHealNames : null;
  const root = cfg.root ?? {};
  const threatCfg = {
    persistMul: cfg.persistMul,
    attackMul: cfg.attackMul,
    lastWordsMul: cfg.lastWordsMul,
    scaryMul: cfg.scaryMul,
    superMul: cfg.superMul,
    immuneMul: cfg.immuneMul,
    trashMul: cfg.trashMul,
    highAtkFrom: cfg.highAtkFrom,
    highAtkW: cfg.highAtkW,
    minThreat: cfg.minThreat,
  };

  const on = bigLeftW || halfClearW || superEffW || drawW || drawLowW || comboW
    || rushKeepW || faceW || nearLethalBonus || evolveWasteW || emblemW || emblemTrigW || extraPpKeepW || epOverflowW || preEvoHoldRushW
    || comboGateW || extraPpEarlyW || extraPpEarlyAnaW || evolveTargetW || cheapNoClearHoldBias || kingPlayW || sweetChainW
    || mustClearAtkW || emblemComboW || anaPlayW || anaEvoW || anaHoldCheapW || emblemOverComboW
    || wasteSpellW || sigilReserveW || activateOrderW || sigilSoftCapW
    || reserveSuperMultiW || controlHealW || activateBeforeQuestW || handGrowW
    || rabbitPressureW || rabbitFodderGuardW || drawOptionW || drawFirstW
    || sepSaveW || lalaLowResDrawW || lalaDetectiveEmbW || freeActivateW || epGainW
    || foolSuperEvoW || foolMaxHpDropW || tatraHoldW || ticoEvoOrderW || worldEarlyW
    || foolHoldForSuperW || foolReserveSuperW
    || foolPreWashHoldW || foolPostWashDrawW || foolSevoBeforeDrawW
    || ticoEvoBonusW || foolRestGateW || foolOverdrawW || foolInheritHoldW || foolAroHoldW
    || foolPassPenaltyW || foolCheapDrawPlanW || foolBigClearW
    || evidenceHoldPenalty
    || (faceW && facePreEvoMul !== 1);
  if (!on) return baseFn;

  const rootNum = (fn) => {
    try {
      const v = Number(fn());
      return Number.isFinite(v) ? v : 0;
    } catch {
      return 0;
    }
  };

  return (s, path) => {
    const v = baseFn(s);
    // 终局硬夹（这回合直接赢/输）是绝对信号，不加任何修正。
    if (Math.abs(v) >= lethal) return v;
    const me = s?.me ?? {};
    const foe = s?.opponent ?? {};
    let d = 0;

    // 回合末伤害投影：鹿王 10714120 的 `onTurnEnd`（按自身攻击力分配伤害）在
    // `END_TURN` 结算时才落地，而叶面停在「我方还在行动」的中间态。不投影的话
    // 「鹿王扫场后全清」的路线读到的是**满场**敌人 ⇒ ①/⑬ 照旧判罚、
    // `opponentSwing` 还可能直接判死（−1000）。已翻面（`activePlayer !== 'me'`）
    // 说明 END_TURN 早跑过，再投影等于重复结算。
    const eotPool = s?.activePlayer === 'me' ? deerEotPool(me?.board) : 0;

    // ① 解场：残留单位按威胁度加权求和 + 「解一半」追加罚。
    if (bigLeftW || halfClearW) {
      const t = boardThreat(foe.board, threatCfg, projectEotFoeHealth(foe.board, eotPool));
      if (bigLeftW && t.count > 0) d += bigLeftW * t.total;
      if (halfClearW && t.count > 0) {
        const rootCount = rootNum(root.bigCount);
        // 起点有 N 个够威胁的单位、现在还剩 1..N-1 个 ⇒ 解了一半。
        // 全清(count=0) 或一个没清(count>=N) 都不追加 —— 一个没清是「没动手」。
        if (rootCount > 0 && t.count < rootCount) d += halfClearW;
      }
    }

    // ⑬ 「没斩杀就必须清场」（见声明段的根因分析）。
    //   用**总场攻**而不是 `boardThreat`：致命性来自「每只小怪都能踢到脸上」，
    //   与它有没有威胁异能、够不够 `minThreat` 无关。斩杀局面已被上面的硬夹拦掉。
    //   有鹿王时看的是**回合末扫完之后**还压过来的场攻。
    if (mustClearAtkW) {
      const myHpNow = Number(me?.health) || 0;
      const foeAtk = eotPool > 0
        ? projectedFoeAtk(foe.board, eotPool)
        : alive(foe.board).reduce((a, u) => a + (atkOf(u) || 0), 0);
      if (myHpNow > 0 && foeAtk > 0 && foeAtk * mustClearHpMul >= myHpNow) {
        d += mustClearAtkW * foeAtk;
      }
    }

    // ⑭ 「有纹章后，打 3 连击」（优先级仅次于斩杀；斩杀已被硬夹拦掉）。
    //   口径来源：`data/emblems.json` 里 deck 142 能拿到的两个纹章
    //   （`冰界鹿王` / `操量的安纳提玛·达斯特迪兹`）都是 **【吟唱_3】+ 回合结束时【连击_3】**：
    //   回合末 `combo < 3` ⇒ 吟唱照减、效果不发生，纹章白掉。
    //   A4（`rollout.js` L1291 / L2257）早就在投影里实现这条门控，A7 一直完全盲
    //   ⇒ 这是「纹章在场上、A7 却打白板回合」的结构性成因。
    //   `me.counters.combo` 是**本回合累计**出牌数（ruleset scope=turn），与 ⑤ / ⑧-pre 同源。
    //
    //   缺口按「本回合补得上的张数」截断：`min(缺口, 终点手牌数)`。
    //   不截断会把「手牌已空 / PP 已烧完，物理上凑不到 3」的方案也罚满，
    //   那只是给所有候选加同一个常数（不改排序），却会把叶值整体压低、
    //   让 Φ 里「打出手牌」的边际收益被噪声盖住（实测 `emblemComboW 10` 8 seed −0.64）。
    if (emblemComboW) {
      const emblemsNow = Array.isArray(me?.emblems)
        ? me.emblems.filter((e) => e && !e.expired).length
        : 0;
      if (emblemsNow > 0) {
        const comboNow = Number(me?.counters?.combo) || 0;
        const handLeft = Array.isArray(me?.hand) ? me.hand.length : 0;
        const gap = Math.min(emblemComboNeed - comboNow, handLeft);
        if (gap > 0) d += emblemComboW * gap;
      }
    }

    // ⑮ 「尽早进化安娜提玛」——把 PP 留给 4 费的安娜提玛（§8.45）。
    //   证据（seed 20260206 局#7，后手）：T4 是后手进化回合，**手上就有** 安娜提玛（4 费、PP 4 点），
    //   A7 却把 4 点 PP 花成 `大游戏世界(1) + 发芽组员(1) + 根延潜伏者(2)`，然后 `进化[2]`
    //   进化了一只根延潜伏者；A4 同一局面是 `出安娜提玛 → 进化[2]`。
    //   ⑨ `evolveTargetW` 只管「已选定的进化目标质量」，管不到**该不该把 PP 留给安娜提玛**，
    //   所以这条硬约束一直是空的。
    //   判据刻意做成「终点手牌里安娜提玛还留着」：PP 不够时所有候选同时被罚，
    //   等于给叶值加同一个常数（不改排序），只有「本可以把 PP 留给安娜提玛却打满了」才真的被压。
    //   上限 `anaUntilTurn`（默认 5）覆盖先手 5 / 后手 4 两个进化回合，之后不再罚
    //   —— ⑫ 的教训（T6 罚「不打鹿王」反而压掉更急的 7 费终局牌）不能再犯。
    if (anaPlayW) {
      const turnNow = Number(s?.turn) || 0;
      if (turnNow > 0 && turnNow <= anaUntilTurn) {
        const handList = Array.isArray(me?.hand) ? me.hand : [];
        const anaStillInHand = handList.some(
          (c) => String(c?.cardId ?? '') === String(anaCardId),
        );
        if (anaStillInHand) d += anaPlayW;
      }
    }

    // ⑮-b 进化回合当回合把安娜提玛进化掉（对称奖惩，见声明段）。
    if (anaEvoW) {
      const turnNow = Number(s?.turn) || 0;
      const seatNow = String(s?.mySeat ?? '');
      const evoTurn = seatNow === 'second' ? 4 : 5;
      const hadAnaAtRoot = root.anaInHand?.() === true;
      if (hadAnaAtRoot && turnNow === evoTurn) {
        const gotEvolvedAna = alive(me.board).some(
          (u) => String(u?.cardId ?? u?.id ?? '') === String(anaCardId)
            && (u?.evolved === true || u?.superEvolved === true),
        );
        if (gotEvolvedAna) d -= anaEvoW;
        else d += anaEvoW;
      }
    }

    // ④ 超进化保值：我方「已超进化 + 带持续效果」的单位还在场 ⇒ 这一轮效果一定打得出来    // （超进化当回合免伤免破坏，鹿王式的回合末分配伤害不会被打断）。
    if (superEffW) {
      const kept = alive(me.board).filter(worthSuperKeep).length;
      if (kept > 0) d -= superEffW * kept;
    }

    // ⑦ 进化收益 / 浪费进化点。
    //   用户口径（两条新反馈）：
    //     「t4 进化天使，但没有需要解场，浪费一个进化点。t5 同样」
    //     「a7 忘掉之前的一个重要决策，就是进化安娜提玛（操量的安纳提玛·达斯特迪兹 10714110）」
    //   进化点（`me.epRemaining`）是**整局限量**的稀缺资源，所以判据不是「进化了没」，
    //   而是「花掉这一次有没有换来留下来的东西」。叶面能看到的留存证据只有两种：
    //     · 场上多了一个「已进化 + 带持续时点效果」的单位（进化后它对下回合继续产出）
    //     · 纹章数比回合起点多（安纳提玛的 `onEvolve.emblemGain` 走这条；纹章是永久物）
    //   两者皆无 ⇒ 白扔一次进化机会，定额罚。
    //   ⚠ 罚分必须**明显小于**解场收益（残留威胁 8~22），否则「为了解场而进化」会被这条压掉；
    //   同时必须大过「多出一张牌的连击奖励」（comboW=3/张），否则 A7 依旧选「多铺牌 + 进化杂鱼」。
    if (evolveWasteW || emblemW || emblemTrigW || epOverflowW || epGainW) {
      const activeEmblems = Array.isArray(me?.emblems)
        ? me.emblems.filter((e) => e && !e.expired)
        : [];
      const emblems = activeEmblems.length;
      if (emblemW && emblems > 0) {
        // 愚者增幅定位：琪可是解场+刷增幅（普通进化即可），不需要贪琪可超进化打脸纹章抢走琳库露的超进化；
        // 诺茵华薇儿的审讯为消耗型 2 费纹章（第 3 段回 EP 后自毁），支持通过 interrogationEmblemMul 降权，
        // 避免前期 2PP 面对 3/3 时裸挂审讯压过解场，也避免第 3 段回 EP 销毁纹章时被倒扣高额纹章分。
        let emblemScore = 0;
        for (const e of activeEmblems) {
          const ename = String(e?.name ?? '');
          if (foolSuperEvoW && ename.includes('琪可')) continue;
          if (interrogationEmblemMul !== 1 && ename.includes('审讯')) {
            emblemScore += emblemW * interrogationEmblemMul;
          } else {
            emblemScore += emblemW;
          }
        }
        if (emblemScore > 0) d -= emblemScore;
      }
      // 审讯回 EP 防溢出与积极进化：仅在真的触发审讯第 3 段回 EP 导致满 EP 溢出、
      // 或审讯已触发 2 段（e.unfired.length >= 2，下次启动必回 EP）且满 EP 未消耗 EP 时触发（含改用超进化绕过普通进化的情况），
      // 避免审讯刚挂上（第 1/2 段）就强逼 AI 空进化白板随从。
      if (epOverflowW) {
        const turnNow = Number(s?.turn) || 0;
        const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
        const evoTurn = Number(s?.ruleset?.evolution?.evolve?.fromTurn?.[seatNow] ?? evoFromTurnFallback[seatNow]);
        const epNow = Number(me?.epRemaining ?? 0) || 0;
        const sepNow = Number(me?.sepRemaining ?? me?.superEvolvePoints ?? 0) || 0;
        if (turnNow >= evoTurn && epNow >= 2) {
          const interrEmbs = activeEmblems.filter((e) => String(e?.name ?? '').includes('审讯'));
          const didActivate = Array.isArray(path) && path.some((a) => a?.type === 'ACTIVATE' || a?.type === 'ACTIVATE_AMULET');
          const hadInterrLost = me?.evolvedThisTurn !== true && interrEmbs.length === 0 && didActivate && rootNum(root.emblems) > emblems;
          const usedSepNotEp = me?.evolvedThisTurn === true && typeof root?.superEp === 'function' && sepNow < rootNum(root.superEp);
          if (hadInterrLost) {
            d += epOverflowW;
          } else if ((me?.evolvedThisTurn !== true || usedSepNotEp) && interrEmbs.some((e) => Array.isArray(e?.unfired) && e.unfired.length >= 2)) {
            const hasUnevolvedUnit = alive(me?.board).some((u) => u && u.evolved !== true);
            if (hasUnevolvedUnit || usedSepNotEp) {
              d += Math.round(epOverflowW * 0.5);
            }
          }
        }
      }
      // 审讯/能力净回复 EP 奖励：消耗进化后或通过第 3 段审讯实际净赚到 EP 时给予正向补偿（满 EP 溢出不给分）
      if (epGainW && typeof root?.ep === 'function') {
        const ep0 = rootNum(root.ep);
        const epNow = Number(me?.epRemaining ?? 0) || 0;
        const usedNormalEvo = Array.isArray(path) && path.some((a) => a?.type === 'EVOLVE' && a.mode !== 'super' && a.superEvolve !== true);
        const expectedEp = Math.max(0, ep0 - (usedNormalEvo ? 1 : 0));
        if (epNow > expectedEp) {
          d -= epGainW * (epNow - expectedEp);
        }
      }
      if (emblemTrigW && emblems > 0) {
        const comboNow = Number(me?.counters?.combo) || 0;
        let firedEmblems = 0;
        for (const e of activeEmblems) {
          const need = emblemComboGateOf(e);
          if (need && comboNow >= need) firedEmblems += 1;
        }
        if (firedEmblems > 0) d -= emblemTrigW * firedEmblems;
      }
      if (evolveWasteW && me?.evolvedThisTurn === true) {
        const keptEvo = alive(me.board).filter(
          (u) => u?.evolved === true && (hasPersistentEffect(u) || (ticoEvoBonusW > 0 && Number(u?.cardId ?? u?.id) === 10833110)),
        ).length;
        // `root.emblems` 缺失（老调用方没接 getter）时 `rootNum` 返回 0，
        // 等价于「任何纹章都算新增」——偏保守，只会少罚，不会误罚。
        const gained = emblems - rootNum(root.emblems);
        if (keptEvo === 0 && gained <= 0) d += evolveWasteW;
      }
    }

    // ⑨ 进化目标质量（`evolveTargetW`，默认 0 ⇒ 整块不参与计算）。
    //   用户口径（2026-02）：「进化尽量交给有进化、超进化效果、疾驰的随从。
    //   如果对手回血多，疾驰随从就不优先进化。」
    //
    //   ⑦ 判的是「这一次进化有没有换来留下来的东西」，对**目标是哪只**完全不敏感：
    //   在它眼里，进化 `操量的安纳提玛·达斯特迪兹`（3/3，`onEvolve` 换纹章）和进化
    //   `忧郁少女·莫埃尔`（1/1 白板）罚分/免罚的结果可以一样 —— 因为 `onEvolve` 是
    //   触发式效果，结算完就没了，`hasPersistentEffect` 看不见它。⑨ 补的就是这一点。
    //   质量分由 `evolve-target.js` 给（`onEvolve` / `onSuperEvolve` / 疾驰 / 突进 加权，
    //   且对手回血多时把疾驰/突进项清零），本文件只负责「把这次进化记到最好那只头上」。
    //
    //   怎么知道「这一回新增了哪只已进化单位」：`me.evolvedThisTurn` 只说明本回合进化过，
    //   而场上 `evolved === true` 的单位里还混着**上回合的存量**，必须与回合起点做差
    //   （`root.evolvedUnits`）。进化是原地置位（不换对象、不换 index），所以数量差 = 新增数。
    //   缺 getter 时 `rootNum` 返 0 ⇒ 退化成「场上有已进化单位就给分」，会对存量重复计价，
    //   所以调用方必须接上（`te-defaults.mjs` / `bench.mjs` 都已接）。
    //
    //   ⚠ 取 `evoNow` 里质量**最高**的一只，而不是「精确定位到本回合新增的那一只」：
    //   起点的已进化单位只有数量、没有名单，叶面无法把新增那一只从 `evoNow` 里摘出来。
    //   取最高是**上界**近似 —— 若本回合进化的恰好是白板、而场上另有一只上回合进化的
    //   高质量单位，这条会给出正向奖励（少罚）。方向是「宁可少罚、不乱罚」，与 ⑦ 一致。
    if (evolveTargetW && me?.evolvedThisTurn === true) {
      const evoNow = alive(me.board).filter((u) => u?.evolved === true);
      const gained = evoNow.length - rootNum(root.evolvedUnits);
      if (gained > 0) {
        const foeHeal = foeHealScore(foe, foeHealNames);
        const existingEmblems = typeof root?.emblemNames === 'function' ? root.emblemNames() : null;
        let best = 0;
        for (const u of evoNow) {
          const q = evolveTargetQuality(u, {
            evoEffectW,
            superEffectW,
            chargeW,
            rushW,
            foeHealPivot,
            foeHeal,
            existingEmblems,
          });
          if (q > best) best = q;
        }
        if (best > 0) d -= evolveTargetW * best;
      }
    }

    // ㉙ 超进化点保值：有普通 EP 可用时，不对不带【超进化时】效果的单位浪费稀缺 SEP
    if (sepSaveW && Array.isArray(path) && path.length) {
      const ep0 = typeof root?.ep === 'function' ? rootNum(root.ep) : 0;
      const sep0 = typeof root?.superEp === 'function' ? rootNum(root.superEp) : 0;
      const sepNow = Number(me?.sepRemaining ?? me?.superEvolvePoints ?? sep0);
      if (ep0 > 0 && sepNow < sep0) {
        const superMove = path.find((a) => a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true));
        if (superMove) {
          const superEffNow = alive(me?.board).filter((u) => {
            if (!u || u.superEvolved !== true) return false;
            try { return Boolean(effectsOf(u)?.onSuperEvolve); } catch { return false; }
          }).length;
          const superEff0 = typeof root?.superEvolvedEffectUnits === 'function' ? rootNum(root.superEvolvedEffectUnits) : 0;
          let fallbackMoveHasSuper = false;
          if (superEffNow <= superEff0 && superMove.cardId != null) {
            try { fallbackMoveHasSuper = Boolean(effectsOf({ cardId: superMove.cardId })?.onSuperEvolve); } catch {}
          }
          if (superEffNow <= superEff0 && !fallbackMoveHasSuper) {
            d += sepSaveW;
          }
        }
      }
    }

    // ⑧ 后手额外 PP 保值。
    //   用户口径：「如果是后手，第二个额外 pp 尽量保留。」
    //   规则侧（`data/rulesets/svwb.json`）：`extraPp = { side: 'second', perTurn: 1,
    //   totalUses: 2, refreshAtOwnTurn: 6 }` —— 后手专属、全局只有 **2** 次、
    //   第 6 个自己回合才刷新。用满就意味着把这张「提前一拍打出 combo / 提前进化」的
    //   钥匙花光，前中期不该这么干，罚分让它优先留到关键回合。
    if (extraPpKeepW) {
      const uses = Number(me?.extraPp?.uses) || 0;
      const total = extraPpTotal > 0 ? extraPpTotal : 2;
      const t = Number(s?.turn) || 0;
      if (uses >= total && (extraPpKeepTurn <= 0 || t <= extraPpKeepTurn)) d += extraPpKeepW;
    }

    // ⑧-b 额外 PP **早用**罚。用户口径：「后手，额外 pp 尽量留到 4t 用。如果有安娜提玛，
    //   就可以打 4+1，触发纹章。」
    //   为什么是 T4：安纳提玛（`操量的安纳提玛·达斯特迪兹` 10714110）是 4 费，4 费回合恰好是
    //   「4 费大牌 + 1 费弹药 = 5 费」的窗口 —— 额外 PP 补上那 1 点，一次出两张牌：既凑连击，
    //   又能进化换纹章。若这 1 次在 T1~T3 花在小牌上，`extraPp.totalUses` 只有 2、
    //   第 6 回合才 `refreshAtOwnTurn`，这个窗口就彻底没了。
    //   与 ⑧ 的分工：⑧ 罚「两次都用光」，这里罚「在 keepTurn 之前就动用任何 1 次」。
    //   `root.extraPpUses` 是**本回合起点**的用量；缺这个 getter 时 `rootNum` 返 0，
    //   退化口径是「只要第 keepTurn 回合前 uses > 0 就罚」—— 会误罚「上回合用过、本回合没用」，
    //   所以调用方必须接上 getter（`te-defaults.mjs` 与 `bench.mjs` 都已接）。
    if (extraPpEarlyW || extraPpEarlyAnaW) {
      const uses = Number(me?.extraPp?.uses) || 0;
      const r0 = rootNum(root.extraPpUses);
      const t = Number(s?.turn) || 0;
      // 「早」的边界单独给一个旋钮：用户口径是「留到 4t」，而 ⑧ 的 `extraPpKeepTurn` 默认 6，
      // 两者语义不同（6 是刷新回合，4 是安纳提玛的 4 费窗口）。缺省时取 min(4, keepTurn)。
      const until = extraPpEarlyUntil > 0 ? extraPpEarlyUntil : (extraPpKeepTurn > 0 ? Math.min(4, extraPpKeepTurn) : 4);
      if (uses > r0 && t < until) {
        if (extraPpEarlyW) d += extraPpEarlyW;
        if (extraPpEarlyAnaW && root?.anaInHand?.() === true) d += extraPpEarlyAnaW;
      }
    }

    // ③ 过牌：算**本回合净摸牌数**，而不是「净增手牌」。
    //   为什么必须换口径：`神域的物证`（90001210）的启动是「花 1PP 摸 1 张，然后消灭自己」，
    //   于是「出护符（手牌 −1）→ 启动（手牌 +1）」的净增恒等于 0 —— 旧口径下 A7 永远看不见
    //   这次过牌，实测一整局一次都不启动。真正的摸牌数得把打出的张数加回去：
    //     摸牌数 = 回合末手牌 − 回合起点手牌 + 本回合打出张数
    //   `me.counters.combo` 正是「本回合 PLAY_CARD 次数」（ruleset counters.combo scope=turn；
    //   攻击/进化/融合/启动都不计），与连击同源，可直接当「打出张数」用。
    //   权重分两档：手牌不足 `lowHand`（默认 5）时用 `drawLowW` —— 用户口径「手牌小于 5 就要过牌」；
    //   手牌已经够多时仍按 `drawW` 小幅计价，不再额外抬价（否则变成无脑囤牌）。
    // ⑧-pre 连击引擎计数（③ 需要，所以必须排在 ③ 之前）。
    //   用户第三条口径：「a7 也不能单纯看场面，卡组基本逻辑也要算上。」
    //   deck 142 的抽牌牌不是「多余的手牌」，而是**引擎**：`枝叶大姐大`（need 3, draw 2）、
    //   `发芽组员`（need 1, draw 1）、`绿风细剑师`（need 2, 自身疾驰）—— 它们靠「连击门槛兑现」
    //   换牌，换来的牌继续凑连击。而 ③ 的 `drawW` 在 `hand >= lowHand` 时把**所有**摸牌
    //   一律按每张罚分，于是兑现门槛变成**纯负收益**：枝叶大姐大兑现一次 ⇒ 摸 2 张 ⇒ 罚 12，
    //   `comboGateW` 只要小于 12 就永远打不过「不打」⇒ **连击代码是对的，A7 却结构上不可能打连击**。
    //   （这正是实测 `comboW` 3→80.67 / 6→81.00 / 9→80.75 全都拉不动的原因：
    //   ⑤ 只给「打了几张」定价，而兑现门槛的牌在 ③ 那边被按头罚。）
    //   修法：门槛兑现换来的牌不算浪费 —— ③ 里按 `drawCap` 上限抵扣，非引擎抽牌照旧罚。
    let gateFire = 0;
    if (comboNeedOf && Array.isArray(path) && path.length) {
      // 起点已有连击必须计入：A7 每走一步都会重新搜索，path 只含「本步之后」的动作。
      // 过去硬从 0 起算导致第 2/3 步重搜时 gateFire 归零，刚凑好 2 连击或刚开完额外 PP
      // 却放弃打出 3 连击兑现牌（−30 分断崖）。同时补上入场曲额外连击（安娜提玛 +1）。
      let n = typeof root?.combo === 'function' ? rootNum(root.combo) : 0;
      for (const a of path) {
        if (a?.type !== 'PLAY_CARD') continue;
        n += 1;
        const need = comboNeedOf(a.cardId);
        if (need && n >= need) gateFire += 1;
        if (comboBonusOf) n += Number(comboBonusOf(a.cardId)) || 0;
      }
    }

    const deckNowForDraw = Number(me?.deckCount);
    const hasDeckForDraw = Number.isFinite(deckNowForDraw) && typeof root?.me?.deckCount === 'function';
    const deckCutTotal = hasDeckForDraw ? Math.max(0, rootNum(root.me.deckCount) - deckNowForDraw) : 0;

    if (drawW || drawLowW || evidenceHoldPenalty) {
      const handNow = Array.isArray(me.hand) ? me.hand.length : 0;
      const rootHand = rootNum(root.hand);
      const hasDeck = hasDeckForDraw;
      const deckCut = deckCutTotal;
      const handGain = Math.max(0, handNow - rootHand);
      // ④ 被压场时「补牌」的边际价值必须压下来：手牌 7 时再 +4 张不如用 6/6 换掉
      // 对面的 4/5 剑王（Game 1 T9）。敌方场攻 ≥ 4 时把低手牌阈值从 `lowHand`
      // （连击妖档位 7）压到 5，多出来的两张按「过牌罚分」计价。
      const foeAtkNow = alive(foe.board).reduce((a, u) => a + (atkOf(u) || 0), 0);
      const lowHandEff = lowHand > 0 && foeAtkNow >= 4 ? Math.min(lowHand, 5) : lowHand;
      // 摸牌数：优先牌库减少量；无牌库减少时退回手牌净增（用于低手牌档奖励衍生弹药，以及无 deckCount 的合成单测）。
      const drawn = deckCut > 0 ? deckCut : handGain;
      if (drawn > 0) {
        // 两档口径修正：
        //   · 起点手牌 < lowHand（如 4→5 启动物证）或回合末手牌 < lowHand 都算低手牌补牌；
        //     若从低手牌一次抽超 lowHand（如 4→7），前 (lowHand - rootHand) 张按 lowTier 奖，
        //     超出部分再进高档判断。
        //   · 高手牌档（drawW 罚分）只罚**真正的牌库抽牌**（`hasDeck` 时取 `deckCut`），
        //     不罚鹿王给 2 张 0 费奥秘 / 魅禄给 2 张妖精这类衍生弹药生成（`deckCut === 0`）。
        const lowCap = drawLowW && lowHandEff > 0
          ? (handNow < lowHandEff
            ? drawn
            : (rootHand < lowHandEff ? Math.min(drawn, Math.max(1, lowHandEff - rootHand)) : 0))
          : 0;
        if (lowCap > 0) {
          d -= drawLowW * lowCap;
        }
        const highRaw = hasDeck ? Math.max(0, deckCut - lowCap) : Math.max(0, drawn - lowCap);
        if (highRaw > 0 && drawW) {
          // 引擎抽牌豁免：`gateFire` 次门槛兑现换来的牌是「卡组基本逻辑」在运转，不再是浪费。
          const exemptOn = Number(cfg.engineDrawExempt ?? 1) !== 0;
          const engineDrawn = exemptOn ? Math.min(highRaw, gateFire * (Number(cfg.drawCap ?? 0) || 2)) : 0;
          d += drawW * Math.max(0, highRaw - engineDrawn);
        }
      }

      // ㉝ 「神域的物证」补位：它的启动抽牌**不缩牌库**（`deckCut` 恒 0、净增手牌 = 0），
      // ③ 的低手牌档奖励完全看不见它 ⇒ 手牌不足时手里压着它等于白压一张。
      if (evidenceHoldPenalty && lowHandEff > 0 && handNow < lowHandEff) {
        const n = (Array.isArray(me.hand) ? me.hand : [])
          .filter((c) => Number(c?.cardId ?? c?.id) === EVIDENCE_CARD_ID).length;
        if (n > 0) d -= evidenceHoldPenalty * n;
      }
    }

    // ㉗ 余费抽牌信息期权：若本路线已从牌库摸到新牌且仍留有可用 PP，
    // 真实对局抽完牌后会立刻重搜并用剩余 PP 打出刚抽到的解牌/关键牌。
    if (drawOptionW && deckCutTotal > 0) {
      const remPp = Math.max(0, Number(me?.resource) || 0);
      const handNow = Array.isArray(me?.hand) ? me.hand.length : 0;
      if (remPp > 0 && handNow < 9) {
        d -= drawOptionW * Math.min(deckCutTotal, 2) * Math.min(remPp, 3);
      }
    }

    // ㉘ 先抽牌期权偏置：终局面分数相等或接近时，把真正触发牌库抽牌的动作排在动作序列最前
    if (drawFirstW && deckCutTotal > 0 && Array.isArray(path) && path.length >= 2) {
      let firstDrawIdx = -1;
      for (let pi = 0; pi < path.length; pi += 1) {
        const pa = path[pi];
        if (!pa || (pa.type !== 'PLAY_CARD' && pa.type !== 'ACTIVATE') || pa.cardId == null) continue;
        let fx = null;
        try { fx = effectsOf({ cardId: pa.cardId }); } catch { fx = null; }
        const drawsOnStep = pa.type === 'PLAY_CARD'
          ? Boolean(fx?.onPlay?.draw?.length)
          : Boolean(fx?.activate?.onActivate?.draw?.length);
        if (drawsOnStep) {
          firstDrawIdx = pi;
          break;
        }
      }
      if (firstDrawIdx === 0) d -= drawFirstW;
      else if (firstDrawIdx === 1 && path[0]?.type === 'USE_EXTRA_PP') d -= drawFirstW * 0.85;
    }

    // ㉛ 迷歌侦探纹章「本回合首次启动回 1 PP（免费白嫖）」兑现奖励
    if (freeActivateW && Array.isArray(path) && path.length > 0) {
      const hasDetectiveEnd = (Array.isArray(me?.emblems) ? me.emblems : [])
        .some((e) => e && !e.expired && String(e?.name ?? '').includes('迷歌侦探'));
      if (hasDetectiveEnd) {
        const hadDetectiveStart = typeof root?.emblemNames === 'function' && root.emblemNames().has('迷歌侦探·诺茵华薇儿');
        let gotFreeActivate = false;
        if (hadDetectiveStart) {
          gotFreeActivate = path.some((a) => a?.type === 'ACTIVATE' || a?.type === 'ACTIVATE_AMULET');
        } else {
          let seenEvo = false;
          for (const a of path) {
            if (a?.type === 'EVOLVE') seenEvo = true;
            else if (seenEvo && (a?.type === 'ACTIVATE' || a?.type === 'ACTIVATE_AMULET')) {
              gotFreeActivate = true;
              break;
            }
          }
        }
        const handLenEnd = Array.isArray(me?.hand) ? me.hand.length : 0;
        if (gotFreeActivate && !(deckCutTotal > 0 && handLenEnd >= 9)) {
          d -= freeActivateW;
          if (deckCutTotal > 0 && handLenEnd < 8) {
            d -= Math.round(freeActivateW * 0.35);
          }
        }
      }
    }

    // ㉚ 拉拉土法缺核断资源态（T6+ 手无拉拉、无拉拉纹章、无 ≥5 费终端）：强化找核抽牌与新挂迷歌侦探续航纹章
    if ((lalaLowResDrawW || lalaDetectiveEmbW) && root?.lalaLowResNoCore?.() === true) {
      if (lalaLowResDrawW && deckCutTotal > 0) {
        d -= lalaLowResDrawW * Math.min(deckCutTotal, 3);
      }
      if (lalaDetectiveEmbW) {
        const hadDetective = typeof root?.emblemNames === 'function' && root.emblemNames().has('迷歌侦探·诺茵华薇儿');
        const hasDetectiveNow = (Array.isArray(me?.emblems) ? me.emblems : [])
          .some((e) => e && !e.expired && String(e?.name ?? '').includes('迷歌侦探'));
        if (!hadDetective && hasDetectiveNow) {
          d -= lalaDetectiveEmbW;
        }
      }
    }

    // ⑤ 连击：回合末的连击数 = 本回合打出张数（scope=turn，回合结束才清零）。
    //   连击妖的所有门槛（连击 2 / 3 / 5…）都吃这个数，而 `positionValue` 对它
    //   **一分钱都不给**（`heuristic.js` 只计价 collab 与 spellboost，全文没有 counters.combo）。
    //   后果：A7 在「再出一张凑连击」与「立刻收手」之间永远选收手 —— 用户实测
    //   「T8 能连击但没打」。这里按点数线性给价，是否过高由 bench A/B 判定。
    if (comboW) {
      const combo = Number(me?.counters?.combo) || 0;
      if (combo > 0) d -= comboW * combo;
    }

    // ⑧ 连击**门槛兑现**（`comboGateW`，默认 0 ⇒ 一切行为不变）。
    //
    // ⑤ 只是「本回合打了几张」，对**顺序**完全不敏感：同样打 3 张牌，无论门槛牌落在
    // 第 1 张还是第 3 张，回合末 combo 都是 3、残局一模一样 ⇒ 叶值打平 ⇒ 搜索随便挑一个
    // （DFS 先展开的那个，也就是把手牌原序第一张先打）。实测 deck 142 的门槛牌
    // **84% 打在回合第 1 张**、真触发 A7 是 0/45 —— 不是权重不够，是叶面看不见顺序。
    //
    // 修法：把「到达本局面用过哪些动作」当第二参传进来（`turn-ends.js` 的 `walk` 本来
    // 就有 `moves`，零额外开销），自己数 PLAY_CARD 的 1-based 序号 n，与门槛 need 比：
    // 触发就奖励 `comboGateW`。**只奖触发、不罚白板** —— 白板门槛牌该不该打，
    // 由 Φ 的牌面价值决定（例如发芽组员抽 1 本身就有分），叶值不再插一脚。
    //
    // `n >= need` 的语义见 `combo-gate.js` 顶部：「本卡算进自己的连击」，
    // 第 3 张打出 need=3 的牌就是触发。
    // 计数已在 ③ 之前算好（`gateFire`）：③ 的抽牌豁免和这里的奖励必须同源，
    // 否则又会出现「叶值说兑现值 18 分、实际被 drawW 罚 12 分」的对冲。
    if (comboGateW && gateFire) d -= comboGateW * gateFire;

    // ⑥ 突进小随从保值：用户口径「妖精是突进，是解场牌，不随便卖」。
    //   妖精（90011110）是 1/1【突进】token：留着能解掉敌方一个 1 血单位，拿去打脸只有 1 点。
    //   叶面看不见「这一脚是妖精踢的」，只能给「它还活着」定价 —— 存活即资源，
    //   死掉（撞死换场）或没打出来都不给分。权重需压过 1 点脸伤（`faceW × 1`）。
    if (rushKeepW) {
      const keptUnits = alive(me.board).filter(
        (u) => atkOf(u) <= 1 && kwsOf(u).some((k) => RUSH_KEYWORDS.includes(k)),
      );
      // 留 1 攻突进是为了下回合还能换东西；但如果**现在**就能白换掉对面一只
      // ≥2 攻的单位（必杀/毁灭突进 1 换 N，或对面 4/1 这种残血大怪），「留着」
      // 反而是错的方向 —— Game 4 T4 的妖精就是这么被保下来的。
      const hasTrade = keptUnits.some((k) => {
        const bane = hasMark(k, 'bane') || hasMark(k, 'destroy')
          || kwsOf(k).some((kw) => kw === '必杀' || kw === '毁灭' || kw === '剧毒');
        return alive(foe.board).some((f) => atkOf(f) >= 2 && (bane || atkOf(k) >= hpOf(f)));
      });
      if (keptUnits.length > 0 && !hasTrade) d -= rushKeepW * keptUnits.length;
    }

    // ② 斩杀：本回合打掉的主战者生命 + 压进斩杀线的固定奖励。
    //   **进化回合前不抢血**（用户口径）：「进化回合前不需要抢血，通过正常场面交换混到进化。」
    //   这里不是删掉 faceW，而是给它乘一个 `facePreEvoMul`（默认 1 = 逐位不变）：
    //   `turn < fromTurn[mySeat]` 时有效权重 = `faceW * facePreEvoMul`。
    //   `fromTurn` 读 ruleset（`evolution.evolve.fromTurn`：先手 5 / 后手 4），
    //   与 `rollout.js` 里 `untilEvolve` 用的是同一个门槛，两处口径同源。
    //   为什么必须乘而不是减：这一项在进化回合前是**结构性**错误——那时抢血的收益
    //   远小于「留下解场料换场面」，但只要 faceW>0 就一直在鼓励它，属于 AGENTS.md
    //   「不能被局部收益压过去」的硬约束之一。
    if (faceW) {
      let faceEff = faceW;
      if (facePreEvoMul !== 1) {
        const seat = s?.mySeat === 'second' ? 'second' : 'first';
        const ft = Number(s?.ruleset?.evolution?.evolve?.fromTurn?.[seat] ?? evoFromTurnFallback[seat]);
        const turnNow = Number(s?.turn) || 0;
        if (Number.isFinite(ft) && ft > 0 && turnNow > 0 && turnNow < ft) faceEff = faceW * facePreEvoMul;
      }
      if (faceEff) {
        const foeHpNow = Number(foe.health) || 0;
        const drop = rootNum(root.foeHp) - foeHpNow;
        if (drop > 0) d -= faceEff * drop;
      }
    }
    if (nearLethalBonus && nearLethalHp > 0) {
      const foeHpNow = Number(foe.health) || 0;
      // 敌血已 ≤ 斩杀线，且这回合**确实**掉了血（排除「本来就残」的白拿）。
      if (foeHpNow > 0 && foeHpNow <= nearLethalHp && rootNum(root.foeHp) > foeHpNow) {
        d -= nearLethalBonus;
      }
    }

    // ⑪ 「不乱交 1 费」（见文件头 `cheapNoClearHoldBias` 声明处的长注释）。
    //
    // 判据只有一条：**这一局里交了白名单 1 费牌，而终局面对手场上没有一个值得解的单位**。
    // 「值得解」= 存在存活单位满足 `max(攻击, 生命) > cheapNoClearThreatMax`（默认 2，
    // 即连 2/2 都不值得用一张 1 费突进去换）。逐张累计 ⇒ 交两次罚两倍，剂量线性可扫。
    //
    // 只看**终局**对手场面而不是「出牌当时的场面」，有个已知偏差：先交妖精解掉唯一威胁、
    // 再被对手铺场，会被判成「无威胁裸出」。但叶值的职责是给「回合末世界」定价，而
    // A7 的候选本来就是整回合的方案（`enumerateTurnEnds` 枚举到回合末），回合末对手场上
    // 有没有东西，才是「我这回合的解场料有没有用掉价值」的最好代理。
    if (cheapNoClearHoldBias) {
      let cheapPlays = 0;
      if (Array.isArray(path) && path.length && cheapNoClearCardSet) {
        for (const a of path) {
          if (a?.type !== 'PLAY_CARD') continue;
          const id = Number(a.cardId ?? a.id);
          if (Number.isFinite(id) && cheapNoClearCardSet.has(id)) cheapPlays += 1;
        }
      }
      if (cheapPlays > 0) {
        // 必须看**决策起点**的敌方最大威胁（`root.foeTopThreat`），不能只看回合末敌方场面：
        // 过去只看终局面 `foe.board`，导致用妖精/发芽把对面大怪**解干净**后终局面为空
        // （topThreat=0 <= 2），反而倒扣 −8；未接 getter 时才回落终局面以保向后兼容。
        let topThreat = 0;
        if (typeof root?.foeTopThreat === 'function') {
          topThreat = rootNum(root.foeTopThreat);
        } else {
          const foeB = Array.isArray(foe?.board) ? foe.board : [];
          for (const u of foeB) {
            if (!u || !((Number(u.health) || 0) > 0)) continue;
            topThreat = Math.max(topThreat, atkOf(u), Number(u.health) || 0);
          }
        }
        // 若本次打出白名单 1 费牌触发了牌库抽牌（如提前爆大游戏世界抽 2 张），豁免「无威胁裸交」罚分。
        if (topThreat <= cheapNoClearThreatMax && deckCutTotal === 0) d -= cheapNoClearHoldBias * cheapPlays;
      }
    }

    // ⑫ 「超进化鹿王」（见文件头 `kingPlayW` 声明处的长注释）。
    //
    // 起点「手上有鹿王 + 场上还没有 + PP 够 6」而本回合 `path` 里没打出它 ⇒ 罚款。
    // `root.kingReady()` 由调用方的 `refresh()` 在**每个决策点**算好（起点手牌/场面/PP
    // 都在 `st` 上，叶面自己看不见起点）。缺这个 getter 时本项恒不成立 —— 与 §8.39/§8.41
    // 那两次「权重改了、读数逐位不变」是同一种失效方式，所以这里要求 getter 返回布尔。
    if (kingPlayW && kingPlayCardSet) {
      let ready = false;
      try {
        ready = root?.kingReady?.() === true;
      } catch {
        ready = false;
      }
      if (ready) {
        let played = false;
        if (Array.isArray(path)) {
          for (const a of path) {
            if (a?.type !== 'PLAY_CARD') continue;
            const id = Number(a.cardId ?? a.id);
            if (Number.isFinite(id) && kingPlayCardSet.has(id)) { played = true; break; }
          }
        }
        if (!played) d += kingPlayW;
      }
    }

    // 拉拉土：拉拉窗口后（先手 T8+ / 后手 T7+，或场上/纹章已有拉拉时）「甜美存在(10733110) / 可爱杰作(10734120)」连拍奖励；
    // 单回合双拍或超进化可爱杰作（额外召 1 个 4/8 守护+谢幕打3）给予额外加成。
    if (sweetChainW && Array.isArray(path)) {
      let nSweet = 0;
      let nMasterpiece = 0;
      let lalaInPath = false;
      let sevoMasterpiece = false;
      for (const a of path) {
        if (a?.type === 'PLAY_CARD') {
          const id = Number(a.cardId ?? a.id);
          if (id === 10733110) nSweet += 1;
          else if (id === 10734120) nMasterpiece += 1;
          else if (id === 10734110) lalaInPath = true;
        } else if (a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true)) {
          // 若本回合打出了可爱杰作且交了超进化，终局场上应有 superEvolved 的可爱杰作
          if (nMasterpiece > 0) sevoMasterpiece = true;
        }
      }
      const nChain = nSweet + nMasterpiece;
      if (nChain > 0) {
        const turnNow = Number(s?.turn) || 0;
        const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
        const afterLalaWindow = turnNow >= (seatNow === 'second' ? 8 : 9);
        const hasEmb = (Array.isArray(me?.emblems) ? me.emblems : [])
          .some((e) => e && !e.expired && String(e.name ?? '').includes('拉拉安瑟姆'));
        const hasLalaOnBoard = alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10734110);
        if (hasEmb || lalaInPath || hasLalaOnBoard || afterLalaWindow || nMasterpiece > 0) {
          let bonus = sweetChainW * Math.min(nChain, 3) + (nChain >= 2 ? Math.round(sweetChainW * 0.6) : 0);
          if (nMasterpiece > 0) bonus += Math.round(sweetChainW * 0.5) * nMasterpiece;
          if (sevoMasterpiece && alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10734120 && u.superEvolved)) {
            bonus += Math.round(sweetChainW * 0.9);
          }
          d -= bonus;
        }
      }
    }

    // 进化回合前保突进解牌：己方有守护或场面比对面大且敌方无 >=4 攻大威胁时，留住手里 4/2 突进迷人怪兽(10732110)到进化回合解大怪
    if (preEvoHoldRushW) {
      const turnNow = Number(s?.turn) || 0;
      const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
      const evoTurn = Number(s?.ruleset?.evolution?.evolve?.fromTurn?.[seatNow] ?? evoFromTurnFallback[seatNow]);
      if (turnNow > 0 && turnNow < evoTurn) {
        const myAlive = alive(me?.board);
        const foeAlive = alive(foe?.board);
        const hasGuard = myAlive.some((u) => hasGrant(u, 'guard') || (Array.isArray(u?.keywords) && u.keywords.includes('守护')));
        const myAtk = myAlive.reduce((a, u) => a + atkOf(u), 0);
        const foeAtk = foeAlive.reduce((a, u) => a + atkOf(u), 0);
        const foeMaxAtk = foeAlive.reduce((m, u) => Math.max(m, atkOf(u)), 0);
        if ((hasGuard || myAtk >= foeAtk) && foeMaxAtk <= 3) {
          const rushHeld = (Array.isArray(me?.hand) ? me.hand : [])
            .filter((c) => Number(c?.cardId ?? c?.id) === 10732110).length;
          if (rushHeld > 0) d -= preEvoHoldRushW * Math.min(rushHeld, 2);
        }
      }
    }

    // ⑯ 进化前 1 回合（先手 T4 / 后手 T3）手握安娜提玛时，手牌保留 ≥1 张 ≤1 费弹药的奖励。
    if (anaHoldCheapW) {
      const turnNow = Number(s?.turn) || 0;
      const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
      const evoTurn = Number(s?.ruleset?.evolution?.evolve?.fromTurn?.[seatNow] ?? evoFromTurnFallback[seatNow]);
      if (turnNow > 0 && evoTurn > 1 && turnNow === evoTurn - 1) {
        const handList = Array.isArray(me?.hand) ? me.hand : [];
        const wantAna = String(anaCardId);
        const hasAna = handList.some((c) => String(c?.cardId ?? c?.id ?? '') === wantAna);
        if (hasAna) {
          const hasCheap = handList.some((c) => {
            const cid = String(c?.cardId ?? c?.id ?? '');
            return cid !== wantAna && (Number(c?.cost ?? 99) <= 1);
          });
          if (hasCheap) d -= anaHoldCheapW;
        }
      }
    }

    // ⑰ 纹章防过冲省弹药：endCombo > 3 时，非清场/非压线/非多门槛兑现下多打的纯 0/1 费弹药扣分。
    if (emblemOverComboW && Array.isArray(path) && path.length) {
      const endCombo = Number(me?.counters?.combo) || 0;
      if (endCombo > 3) {
        const hasActiveEmblem = Array.isArray(me?.emblems)
          && me.emblems.some((e) => e && !e.expired && (emblemComboGateOf(e) ?? 0) > 0);
        const wantAna = String(anaCardId);
        const hasAnaNow = (Array.isArray(me?.hand) && me.hand.some((c) => String(c?.cardId ?? c?.id ?? '') === wantAna))
          || root.anaInHand?.() === true;
        const foeHpNow = Number(foe?.health) || 0;
        const notNearLethal = !(nearLethalHp > 0 && foeHpNow > 0 && foeHpNow <= nearLethalHp);
        const noBigThreat = rootNum(root.bigCount) === 0;
        const playedElegant = path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10513310);
        if ((hasActiveEmblem || hasAnaNow) && notNearLethal && noBigThreat && !playedElegant && gateFire <= 1) {
          let ammoPlayed = 0;
          for (const a of path) {
            if (a?.type !== 'PLAY_CARD') continue;
            const id = Number(a.cardId ?? a.id);
            if (Number.isFinite(id) && OVER_COMBO_AMMO_IDS.has(id)) ammoPlayed += 1;
          }
          const excess = Math.min(ammoPlayed, endCombo - 3);
          if (excess > 0) d += emblemOverComboW * excess;
        }
      }
    }

    // ⑱ 土法：A7 版防空打废法术（空场丢魔弹/暴风破、满血无增幅丢团聚）
    if (wasteSpellW && Array.isArray(path) && path.length) {
      const topThreat0 = typeof root?.foeTopThreat === 'function'
        ? rootNum(root.foeTopThreat)
        : alive(foe?.board).reduce((m, u) => Math.max(m, atkOf(u), hpOf(u)), 0);
      const myHp0 = typeof root?.myHp === 'function' ? rootNum(root.myHp) : (Number(me?.health) || 0);
      const maxHp0 = Number(me?.maxHealth ?? 20) || 20;
      const handList = Array.isArray(me?.hand) ? me.hand : [];
      const hasBoostPayoff = handList.some((c) => EARTH_BOOST_PAYOFFS.has(Number(c?.cardId ?? c?.id)));
      const hasTicoEmblem = Array.isArray(me?.emblems)
        && me.emblems.some((e) => e && !e.expired && String(e.name).includes('琪可'));
      for (const a of path) {
        if (a?.type !== 'PLAY_CARD') continue;
        const id = Number(a.cardId ?? a.id);
        if (id === 90031310) { // 玛纳利亚魔弹（随机敌怪打 3）
          if (topThreat0 === 0 && !hasTicoEmblem) {
            // 空场无琪可打脸纹章：无增幅牌时全额罚；有增幅牌时轻罚防随便甩 3 伤解场件
            d += hasBoostPayoff ? Math.round(wasteSpellW * 0.35) : wasteSpellW;
          }
        } else if (id === 10131320 || id === 10831310) { // 暴风破（1弹/8弹）
          if (topThreat0 === 0) d += wasteSpellW;
        } else if (id === 10832310) { // 其乐融融的团聚（回 2 血 + 全手牌增幅）
          if (myHp0 >= maxHp0 && !hasBoostPayoff) d += wasteSpellW;
        }
      }
    }

    // ⑲ 土法：断土预警 / 拉拉安瑟姆留土线 + 12 层土软封顶防后期空场囤土
    if (sigilReserveW || sigilSoftCapW) {
      const sigils = Array.isArray(me?.amulets)
        ? me.amulets.reduce((acc, a) => acc + Math.max(0, Number(a?.stack) || 0), 0)
        : 0;
      if (sigilReserveW) {
        const turnNow = Number(s?.turn) || 0;
        if (turnNow >= 4) {
          const handList = Array.isArray(me?.hand) ? me.hand : [];
          const hasLala = handList.some((c) => Number(c?.cardId ?? c?.id) === 10734110);
          const hasConsumer = hasLala || handList.some((c) => EARTH_CONSUMERS.has(Number(c?.cardId ?? c?.id)));
          if (hasLala && sigils < 2) d += sigilReserveW;
          else if (hasConsumer && sigils === 0) d += sigilReserveW;
        }
      }
      if (sigilSoftCapW && sigils > 12) {
        d += sigilSoftCapW * (sigils - 12);
      }
    }

    // ⑳ 土法：先拍启动受益者（迷歌侦探 / 审讯）再点启动
    if (activateOrderW && Array.isArray(path) && path.length >= 2) {
      let seenAct = false;
      for (const a of path) {
        if (a?.type === 'ACTIVATE') seenAct = true;
        else if (seenAct && a?.type === 'PLAY_CARD' && ACTIVATE_FIRST_PLAY_BENEFICIARIES.has(Number(a.cardId ?? a.id))) {
          d += activateOrderW;
        }
      }
    }

    // ㉑ 证据皇家：手握武皇（10924120）等多次攻击终结卡且仅剩 1 点超进化时，严禁把最后 1 点超进化交给其他单位
    if (reserveSuperMultiW && Array.isArray(path) && path.length) {
      const sep0 = typeof root?.superEp === 'function' ? rootNum(root.superEp) : null;
      const hasMulti0 = typeof root?.hasMultiAtk === 'function' ? root.hasMultiAtk() === true : false;
      const myHpNow = Number(me?.health ?? 20) || 20;
      const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
      const inDanger = foeAtkNow >= myHpNow;
      if (hasMulti0 && !inDanger && (sep0 === null || sep0 <= 1)) {
        for (const a of path) {
          if (a?.type === 'EVOLVE' && a.superEvolve === true) {
            const sepNow = Number(me?.superEvolvePoints ?? 0);
            const hasBeltezorOnBoard = alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10924120 && u.superEvolved);
            if (!hasBeltezorOnBoard && sepNow === 0) {
              d += reserveSuperMultiW;
            }
          }
        }
      }
    }

    // ㉒ 证据皇家：偏控制回血保血线奖励
    if (controlHealW) {
      const myHp0 = typeof root?.myHp === 'function' ? rootNum(root.myHp) : null;
      const myHpNow = Number(me?.health ?? 0) || 0;
      if (myHp0 !== null && myHpNow > myHp0) {
        // ㉒-b 高血线时「再回一点」几乎没有价值：Game 0 对手 T3 就是拿一次回血
        // 盖过了清场。血量已经 ≥16 且对面还有场面时，回血收益乘 0.25。
        const foeAtkNow = alive(foe.board).reduce((a, u) => a + (atkOf(u) || 0), 0);
        const healMul = myHp0 >= 16 && foeAtkNow >= 2 ? 0.25 : 1;
        d -= controlHealW * healMul * (myHpNow - myHp0);
      }
      // 血量偏低（<=12）时，每多保住 1 点血量额外加权，促使选择虹吸/回血路线
      if (myHp0 !== null && myHp0 <= 12 && myHpNow > myHp0) {
        d -= controlHealW * 0.5 * (myHpNow - myHp0);
      }
    }

    // ㉓ 先启动护符再打诺·莱芙的问答（11023310）或解谜旋律（11032310），否则白丢卖报人或 3 点随机伤害
    if (activateBeforeQuestW && Array.isArray(path) && path.length >= 2) {
      let seenQuestBeforeAct = false;
      let seenAct = false;
      for (const a of path) {
        if (a?.type === 'ACTIVATE') {
          seenAct = true;
        } else if (
          a?.type === 'PLAY_CARD' &&
          (Number(a.cardId ?? a.id) === 11023310 || Number(a.cardId ?? a.id) === 11032310) &&
          !seenAct
        ) {
          seenQuestBeforeAct = true;
        }
      }
      if (seenQuestBeforeAct && seenAct) d += activateBeforeQuestW;
    }

    // 证据皇家：手牌证据随从（纯真卖报人/俏皮设计师/安逸爱好家/诺·莱芙）通过启动成长的总身材净增奖励
    if (handGrowW) {
      const grow0 = typeof root?.handGrowSum === 'function' ? rootNum(root.handGrowSum) : null;
      if (grow0 !== null) {
        let grow1 = 0;
        for (const hc of (Array.isArray(me?.hand) ? me.hand : [])) {
          if (ROYAL_EVIDENCE_GROW_IDS.has(Number(hc?.cardId ?? hc?.id))) {
            grow1 += (Number(hc?.attack) || 0) + (Number(hc?.health) || 0);
          }
        }
        if (grow1 > grow0) d -= handGrowW * (grow1 - grow0);
      }
    }

    // ㉔ 兔教：场上存活的地害之兔（90061140）自带 3/3 突进 + 谢幕打脸 2 伤高压估值
    if (rabbitPressureW) {
      let rabbits = 0;
      for (const u of alive(me?.board)) {
        if (Number(u?.cardId ?? u?.id) === 90061140) rabbits += 1;
      }
      if (rabbits > 0) d -= rabbitPressureW * rabbits;
    }

    // ㉖ 兔教：替死鬼保护 —— 若本回合未打出高费核心牌却令手里 ≥5 费核心牌（拉碧妲赫特/荒废繁殖/莉迪耶尔/地害矫正者）消失，罚分
    if (rabbitFodderGuardW && Array.isArray(path) && path.length) {
      const high0 = typeof root?.highCoreCount === 'function' ? rootNum(root.highCoreCount) : null;
      if (high0 !== null && high0 > 0) {
        let playedHigh = 0;
        for (const a of path) {
          if (a?.type === 'PLAY_CARD' && RABBIT_CORE_HIGH_IDS.has(Number(a.cardId ?? a.id))) {
            playedHigh += 1;
          }
        }
        let high1 = 0;
        for (const hc of (Array.isArray(me?.hand) ? me.hand : [])) {
          if (RABBIT_CORE_HIGH_IDS.has(Number(hc?.cardId ?? hc?.id))) high1 += 1;
        }
        const vanishedHigh = high0 - playedHigh - high1;
        if (vanishedHigh > 0) d += rabbitFodderGuardW * vanishedHigh;
      }
    }

    // ㉘ 愚者增幅：两颗超进化均优先交给「漫步的《愚者》·琳库露 (10534110)」洗满 20 张进牌库（大幅拉高牌库愚者浓度冲刺 8~10T 斩杀；当回合可斩杀时终局 +1000 硬夹自动优先斩杀）
    if (foolSuperEvoW && Array.isArray(path) && path.length) {
      const superEvos = path.filter((a) => a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true));
      if (superEvos.length > 0) {
        const hasSuperFool = alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10534110 && u.superEvolved === true);
        const added0 = typeof root?.foolAddedCount === 'function'
          ? rootNum(root.foolAddedCount)
          : ((typeof root?.foolWashed === 'function' && root.foolWashed() === true) ? 10 : 0);
        if (hasSuperFool && added0 < 20) {
          d -= added0 < 10 ? foolSuperEvoW : Math.round(foolSuperEvoW * 0.9);
        }
      }
    }

    // ㉙ 愚者增幅：敌方生命值上限净削减奖励（永久不可回复，彻底激活后续琳库露与传承亡者召还线）
    if (foolMaxHpDropW) {
      const foeMax0 = typeof root?.foeMaxHp === 'function' ? rootNum(root.foeMaxHp) : 20;
      const foeMax1 = Number(foe?.maxHealth ?? 20) || 20;
      if (foeMax0 > foeMax1) {
        d -= foolMaxHpDropW * (foeMax0 - foeMax1);
      }
    }

    // ㉚ 愚者增幅：严禁非斩杀时把未满 10 增幅的「恩爱的大地·坦忒拉&拉缇卡 (10834110)」当白板裸拍
    //    但当对手血上限已压至 <= 10（进入直伤混斩射程）时自动解除限制，随时允许拍坦忒拉踢脸斩杀。
    if (tatraHoldW && Array.isArray(path) && path.length) {
      const playedTatra = path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10834110);
      const foeHp1 = Number(foe?.health ?? 20) || 20;
      const foeMax1 = Number(foe?.maxHealth ?? 20) || 20;
      if (playedTatra && foeHp1 > 0 && foeMax1 > 10) {
        const handIds = new Set((Array.isArray(me?.hand) ? me.hand : []).map((c) => Number(c?.cardId ?? c?.id)));
        const playedPayoff = path.some((a) => a?.type === 'PLAY_CARD' && (Number(a.cardId ?? a.id) === 90034340 || Number(a.cardId ?? a.id) === 90034350));
        const gotPayoff = handIds.has(90034340) || handIds.has(90034350) || playedPayoff;
        if (!gotPayoff) {
          d += tatraHoldW;
        }
      }
    }

    // ㉛ 愚者增幅：玛纳利亚文书官·琪可 (10833110) 同回合进化时必须先进化再打玛纳利亚魔弹 (90031310)
    if (ticoEvoOrderW && Array.isArray(path) && path.length >= 2) {
      let seenBoltBeforeEvo = false;
      let seenTicoEvo = false;
      const ticoOnBoard = alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10833110 && u.evolved === true);
      if (ticoOnBoard) {
        for (const a of path) {
          if (a?.type === 'EVOLVE') {
            seenTicoEvo = true;
          } else if (a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 90031310 && !seenTicoEvo) {
            seenBoltBeforeEvo = true;
          }
        }
        if (seenBoltBeforeEvo && seenTicoEvo) d += ticoEvoOrderW;
      }
    }

    // ㉜ 愚者增幅：T1~T3 手握大游戏世界 (10503210) 且场上还没有时优先早拍吃满倒计数
    if (worldEarlyW) {
      const turnNow = Number(s?.turn) || 0;
      if (turnNow >= 1 && turnNow <= 3) {
        const hasWorldHand = (Array.isArray(me?.hand) ? me.hand : []).some((c) => Number(c?.cardId ?? c?.id) === 10503210);
        const hasWorldBoard = (Array.isArray(me?.amulets) ? me.amulets : []).some((a) => Number(a?.cardId ?? a?.id) === 10503210);
        if (hasWorldHand && !hasWorldBoard) {
          d += worldEarlyW;
        }
      }
    }

    // ㉝ 愚者增幅：未洗 10 张前，在超进化解禁前（先手 T1~T6 / 后手 T1~T5）非致命威胁下留住至少 1 张琳库露给超进化
    //   （无论身上是否已有琳库露纹章；手里有 2+ 张时允许先拍 1 张挂纹章，但绝不把最后 1 张提前卖光）
    if (foolHoldForSuperW) {
      const alreadyWashed = typeof root?.foolWashed === 'function' ? root.foolWashed() === true : false;
      const hadFoolHand = typeof root?.foolInHand === 'function' ? rootNum(root.foolInHand) : 0;
      const turnNow = Number(s?.turn) || 0;
      const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
      const superTurn = seatNow === 'second' ? 6 : 7;
      if (!alreadyWashed && hadFoolHand > 0 && turnNow >= 1 && turnNow < superTurn) {
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        const foolHandNow = (Array.isArray(me?.hand) ? me.hand : []).filter((c) => Number(c?.cardId ?? c?.id) === 10534110).length;
        if (foeAtkNow < myHpNow && foolHandNow === 0) {
          d += foolHoldForSuperW;
        }
      }
    }

    // ㉞ 愚者增幅：两颗超进化均留给琳库露（洗满 20 张）；未洗满 20 张前，非致命威胁/非斩杀下严禁把超进化交给非琳库露单位
    if (foolReserveSuperW && Array.isArray(path) && path.length) {
      const added0 = typeof root?.foolAddedCount === 'function'
        ? rootNum(root.foolAddedCount)
        : ((typeof root?.foolWashed === 'function' && root.foolWashed() === true) ? 10 : 0);
      if (added0 < 20) {
        const usedSuper = path.some((a) => a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true));
        if (usedSuper) {
          const hasSuperFool = alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10534110 && u.superEvolved === true);
          const myHpNow = Number(me?.health ?? 20) || 20;
          const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
          const hadFoolHand = typeof root?.foolInHand === 'function' ? rootNum(root.foolInHand) : 0;
          if (!hasSuperFool && foeAtkNow < myHpNow) {
            // 手里明明握着琳库露还把超进化交给了别人 ⇒ 1.5 倍极重罚；手里暂时没琳库露也保留超进化给愚者洗牌
            d += hadFoolHand > 0 ? foolReserveSuperW * 1.5 : foolReserveSuperW;
          }
        }
      }
    }

    // ㊳ 愚者普通进化分工：优先普通进化琪可 (10833110) 换 2 张 0 费魔弹解场刷增幅；非必死时禁止普通进化琳库露 (10534110)
    if (ticoEvoBonusW && Array.isArray(path) && path.length) {
      const usedNormalEvo = path.some((a) => a?.type === 'EVOLVE' && a.mode !== 'super' && a.superEvolve !== true);
      if (usedNormalEvo) {
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        const ticoEvo0 = typeof root?.ticoNormalEvolved === 'function' ? rootNum(root.ticoNormalEvolved) : 0;
        const foolEvo0 = typeof root?.foolNormalEvolved === 'function' ? rootNum(root.foolNormalEvolved) : 0;
        const ticoEvoNow = alive(me?.board).filter((u) => Number(u?.cardId ?? u?.id) === 10833110 && u.evolved === true && u.superEvolved !== true).length;
        const foolEvoNow = alive(me?.board).filter((u) => Number(u?.cardId ?? u?.id) === 10534110 && u.evolved === true && u.superEvolved !== true).length;
        if (ticoEvoNow > ticoEvo0) d -= ticoEvoBonusW;
        if (foolEvoNow > foolEvo0 && foeAtkNow < myHpNow) d += ticoEvoBonusW;
      }
    }

    // ㊴ 钢铁的小憩 (10833310) 5 增幅护栏：非必死且手牌 >= 3 时，禁止把未达 5 增幅的小憩当白板 3 费纯抽 2 打掉
    if (foolRestGateW && Array.isArray(path) && path.length) {
      const playedRest = path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10833310);
      if (playedRest) {
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        const rootHand0 = rootNum(root.hand);
        const maxRestSb0 = typeof root?.restMaxSb === 'function' ? rootNum(root.restMaxSb) : null;
        if (maxRestSb0 !== null && maxRestSb0 >= 0 && foeAtkNow < myHpNow && rootHand0 >= 3) {
          let sbGained = 0;
          let rawRestCount = 0;
          for (const a of path) {
            if (a?.type !== 'PLAY_CARD') continue;
            const cid = Number(a.cardId ?? a.id);
            if (cid === 10833310) {
              if (maxRestSb0 + sbGained < 5) rawRestCount += 1;
              sbGained += 1;
            } else if (cid === 10832310) {
              // 其乐融融的团聚：法术本身 +1 且效果额外 +1
              sbGained += 2;
            } else if (FOOL_SPELL_IDS.has(cid)) {
              sbGained += 1;
            }
          }
          if (rawRestCount > 0) d += foolRestGateW * rawRestCount;
        }
      }
    }

    // ㊶ 传承的意志 (10803310) 护栏：低解场压力且未削减敌方血上限时，严禁把传承当 2 费打 3 空扔（留给亡者召还琳库露削 2 上限或斩杀全体 +1/+0）
    if (foolInheritHoldW && Array.isArray(path) && path.length) {
      const inheritPlays = path.filter((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10803310).length;
      if (inheritPlays > 0) {
        const foeMax0 = typeof root?.foeMaxHp === 'function' ? rootNum(root.foeMaxHp) : 20;
        const foeMax1 = Number(foe?.maxHealth ?? 20) || 20;
        const droppedMax = foeMax0 > foeMax1;
        const topThreat0 = typeof root?.foeTopThreat === 'function' ? rootNum(root.foeTopThreat) : 0;
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        // 若既没削上限（非亡者召还琳库露），又无实质敌怪威胁（<=2）且非致命压力 ⇒ 视为空扔传承
        if (!droppedMax && topThreat0 <= 2 && foeAtkNow * 2 < myHpNow) {
          d += foolInheritHoldW * inheritPlays;
        }
      }
    }

    // ㊷ 明越花·阿罗 (10534120) 斩杀组件保护：无敌方高威胁大怪（topThreat<=3）且非斩杀时，严禁把 0~2 费阿罗当 4/4 白板送掉，留给斩杀回合进化点己方变 4/4 疾驰
    if (foolAroHoldW && Array.isArray(path) && path.length) {
      const aroPlays = path.filter((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10534120).length;
      if (aroPlays > 0) {
        const topThreat0 = typeof root?.foeTopThreat === 'function' ? rootNum(root.foeTopThreat) : 0;
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        const handNow = Array.isArray(me?.hand) ? me.hand.length : 0;
        const aroLeftInHand = (Array.isArray(me?.hand) ? me.hand : []).filter((c) => Number(c?.cardId ?? c?.id) === 10534120).length;
        // 只要不是快爆手牌（<=7）且敌方无大怪要解（topThreat<=3）且非致命压力，若打光阿罗（手牌剩0张）⇒ 重罚
        if (topThreat0 <= 3 && foeAtkNow * 2 < myHpNow && handNow <= 7 && aroLeftInHand === 0) {
          d += foolAroHoldW * aroPlays;
        }
      }
    }

    // ㊻ 明越花·阿罗 / 暴风破 / 苍奏之四点杀或扫清敌方大怪正向奖励（attack>=4 或 health>=5）
    if (foolBigClearW && Array.isArray(path) && path.length) {
      const bigClearPlays = path.filter((a) => {
        if (a?.type !== 'PLAY_CARD') return false;
        const cid = Number(a.cardId ?? a.id);
        return cid === 10534120 || cid === 10831310 || cid === 10131320 || cid === 90034340;
      }).length;
      if (bigClearPlays > 0) {
        const isBigUnit = (u) => atkOf(u) >= 4 || (Number(u?.health) || 0) >= 5;
        const foeBig0 = typeof root?.foeBigUnits === 'function' ? rootNum(root.foeBigUnits) : 0;
        const foeBig1 = alive(foe?.board).filter(isBigUnit).length;
        const clearedBig = Math.max(0, foeBig0 - foeBig1);
        if (clearedBig > 0) {
          d -= foolBigClearW * Math.min(clearedBig, bigClearPlays);
        }
      }
    }

    // ㉟/㊱/㊲/㊵/㊹/㊺ 愚者增幅两阶段控牌节拍 + 爆牌护栏 + 反空过 + 0/1费满增幅过牌规划
    if (foolPreWashHoldW || foolPostWashDrawW || foolSevoBeforeDrawW || foolOverdrawW || foolPassPenaltyW || foolCheapDrawPlanW) {
      const alreadyWashed = typeof root?.foolWashed === 'function' ? root.foolWashed() === true : false;
      const didSuperFoolNow = Array.isArray(path) && path.some((a) => a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true))
        && alive(me?.board).some((u) => Number(u?.cardId ?? u?.id) === 10534110 && u.superEvolved === true);
      const washedEffective = alreadyWashed || didSuperFoolNow;
      const turnNow = Number(s?.turn) || 0;
      const seatNow = s?.mySeat === 'second' ? 'second' : 'first';
      const superTurn = seatNow === 'second' ? 6 : 7;
      const hadFoolHand = typeof root?.foolInHand === 'function' ? rootNum(root.foolInHand) > 0 : false;
      // 紧急寻愚者模式：已到超进化回合却既没洗 10 手里又没琳库露 ⇒ 不惜爆牌全力过牌/哲学家换手牌把琳库露捞出来！
      const urgentFindFool = !washedEffective && !hadFoolHand && turnNow >= superTurn;

      // ㊹ 空过惩罚（严格高于憋牌惩罚）：有可用费用且手上有可打动作时，禁止纯空过白挨打；同时轻罚严重闲置费用
      if (foolPassPenaltyW && turnNow >= 2) {
        const rootPp0 = typeof root?.pp === 'function' ? rootNum(root.pp) : (Number(me?.maxResource ?? 0) || 0);
        const hasPlayable0 = typeof root?.hasPlayable === 'function' ? root.hasPlayable() === true : false;
        const remPpNow = Number(me?.resource ?? 0) || 0;
        const foeCnt0 = typeof root?.foeBoardCount === 'function' ? rootNum(root.foeBoardCount) : alive(foe?.board).length;
        const hasTatraNow = (Array.isArray(me?.hand) ? me.hand : []).some((c) => Number(c?.cardId ?? c?.id) === 10834110);
        if (rootPp0 >= 2 && hasPlayable0) {
          if (!Array.isArray(path) || path.length === 0) {
            d += foolPassPenaltyW;
            if (foeCnt0 > 0 || alive(foe?.board).length > 0) {
              d += Math.round(foolPassPenaltyW * 0.35);
            }
          } else if (turnNow >= 3 && rootPp0 >= 3 && remPpNow >= 3 && !(washedEffective && remPpNow >= 6 && hasTatraNow)) {
            d += Math.round(foolPassPenaltyW * 0.12) * Math.min(4, remPpNow - 2);
          }
        }
      }

      // ㉟ 洗牌前憋过牌（钢铁的小憩 / 萨米&玛莉 / 余韵俳谐师 / 明越花的转变；以及高洁哲学家 10932120 严禁洗前把刷好增幅的牌洗回牌库）：
      if (foolPreWashHoldW && !washedEffective && !urgentFindFool && Array.isArray(path) && path.length) {
        const rootHand0 = rootNum(root.hand);
        const myHpNow = Number(me?.health ?? 20) || 20;
        const foeAtkNow = alive(foe?.board).reduce((acc, u) => acc + atkOf(u), 0);
        const lowPressure = foeAtkNow * 2 < myHpNow; // 无太大解场压力
        // 规则 A：大过牌（小憩/萨米/余韵）只要手握琳库露，或处于超进化前且手牌 >= 3（且手牌未濒临 8~9 张爆满），一律留到洗 10 后爆发！
        const holdBig = lowPressure && rootHand0 <= 7 && (hadFoolHand || (turnNow < superTurn && rootHand0 >= 3));
        if (holdBig) {
          const cheapRhymeReady = typeof root?.cheapRhyme === 'function' ? rootNum(root.cheapRhyme) : 0;
          const hasFoeUnit = alive(foe?.board).length > 0 || (typeof root?.foeBoardCount === 'function' && rootNum(root.foeBoardCount) > 0);
          let rhymeDiscountUsed = 0;
          let fullHoldCount = 0;
          let halfHoldCount = 0;
          for (const a of path) {
            if (a?.type === 'PLAY_CARD' && FOOL_BIG_DRAW_IDS.has(Number(a.cardId ?? a.id))) {
              const cid = Number(a.cardId ?? a.id);
              if (cid === 10532120 && rhymeDiscountUsed < cheapRhymeReady && (hasFoeUnit || rootHand0 >= 7)) {
                halfHoldCount += 1;
                rhymeDiscountUsed += 1;
              } else {
                fullHoldCount += 1;
              }
            }
          }
          if (fullHoldCount > 0) d += foolPreWashHoldW * fullHoldCount;
          if (halfHoldCount > 0) d += Math.round(foolPreWashHoldW * 0.4) * halfHoldCount;
        }
        // 高洁哲学家 (10932120)：超进化前打出会把手里刷好增幅的小憩/萨米/余韵/坦忒拉与琳库露全洗回牌库清零，非必死时严禁提前打出
        if (lowPressure) {
          const philEarly = path.filter((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10932120).length;
          if (philEarly > 0) d += Math.round(foolPreWashHoldW * 1.4) * philEarly;
        }
        // 规则 B：已握有琳库露且就在超进化前 1~2 回合（先手 T5~T6 / 后手 T4~T5），手牌未濒临爆满（<=7）且无解场压力时，
        //        连纯抽牌（智慧光辉 / 启动物证 / 启动理想国）也留到超进化洗 10 后再抽，直接吃 33%~47% 愚者浓度！
        if (!foolHoldBigOnly && lowPressure && hadFoolHand && turnNow >= superTurn - 2 && turnNow < superTurn && rootHand0 <= 7) {
          let spentSmallDraw = 0;
          for (const a of path) {
            if (a?.type === 'ACTIVATE') spentSmallDraw += 1;
            else if (a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10031310) spentSmallDraw += 1;
          }
          if (spentSmallDraw > 0) d += Math.round(foolPreWashHoldW * 0.55) * spentSmallDraw;
        }
      }

      // ㊱/㊵ 浅模拟抽牌不往 me.hand 落卡，真实预计手牌 = handNow + deckCutTotal；
      //       溢出超过 9 张上限的抽牌属于真实爆牌（会烧掉洗进去的琳库露！），不给奖励且重罚。
      //       同时无条件检测回合末手牌 + 下回合自然抽 1 + countdown===1 大游戏世界炸开抽 2 的必爆张数，彻底根治爆牌！
      const handNow = Array.isArray(me?.hand) ? me.hand.length : 0;
      const estHand = handNow + deckCutTotal;
      const overdrawNow = Math.max(0, estHand - 9);
      const safeDraw = Math.max(0, deckCutTotal - overdrawNow);
      const worldPopNext = (Array.isArray(me?.amulets) ? me.amulets : [])
        .filter((a) => Number(a?.cardId ?? a?.id) === 10503210 && Number(a?.countdown) === 1).length;
      const nextTurnEst = Math.min(9, estHand) + 1 + worldPopNext * 2;
      const overdrawNext = Math.max(0, nextTurnEst - 9);

      // ㊺ 刷满增幅 0/1 费过牌规划使用奖励（洗牌后且严格不爆牌时，优先用完 1 费小憩 / 0-1 费萨米 / 0-1 费余韵）
      if (foolCheapDrawPlanW && washedEffective && !urgentFindFool && overdrawNow === 0 && overdrawNext === 0 && Array.isArray(path) && path.length) {
        const usedMap = new Map();
        let cheapUsed = 0;
        for (const a of path) {
          if (a?.type !== 'PLAY_CARD') continue;
          const cid = Number(a.cardId ?? a.id);
          if (cid !== 10832110 && cid !== 10532120 && cid !== 10833310) continue;
          const readyCnt = typeof root?.cheapBoostDrawReady === 'function' ? rootNum(() => root.cheapBoostDrawReady(cid)) : 0;
          const curUsed = usedMap.get(cid) ?? 0;
          if (curUsed < readyCnt) {
            usedMap.set(cid, curUsed + 1);
            cheapUsed += 1;
          }
        }
        if (cheapUsed > 0) d -= foolCheapDrawPlanW * cheapUsed;
      }

      if (foolPostWashDrawW && (washedEffective || urgentFindFool)) {
        if (urgentFindFool) {
          // 紧急捞琳库露：只要真从牌库抽牌（即便手牌满需爆 1 张）或打高洁哲学家重抽整手牌，全部高额奖励！
          if (deckCutTotal > 0) d -= Math.round(foolPostWashDrawW * 0.9) * deckCutTotal;
          if (Array.isArray(path) && path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10932120) && handNow >= 3) {
            d -= Math.round(foolPostWashDrawW * 0.6 * Math.min(handNow, 6));
          }
        } else if (safeDraw > 0) {
          d -= foolPostWashDrawW * safeDraw;
        }
        // 高洁哲学家 (10932120) 浅模拟不扣 deckCount：洗满 20 张后，先把手里 1 费琳库露、传承(能拉)、已减至低费的大过牌打完，
        // 剩下的非核心杂牌（>=3张）直接用 3 费高洁哲学家一次性换抽 X 张（按 45% 浓度立刻新摸 2~3 张 1 费琳库露！）
        if (!urgentFindFool && Array.isArray(path) && path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10932120)) {
          const handAfter = Array.isArray(me?.hand) ? me.hand : [];
          const foeMax1 = Number(foe?.maxHealth ?? 20) || 20;
          const foolsKept = handAfter.filter((c) => Number(c?.cardId ?? c?.id) === 10534110).length;
          const cheapBigDrawKept = handAfter.filter((c) => {
            const id = Number(c?.cardId ?? c?.id);
            const sb = Number(c?.counters?.spellboost ?? 0) || 0;
            if (id === 10833310) return sb >= 5;
            if (id === 10832110) return sb >= 3;
            if (id === 10532120) return sb >= 4;
            return false;
          }).length;
          const tatraNearKill = foeMax1 <= 10 && handAfter.some((c) => Number(c?.cardId ?? c?.id) === 10834110);
          const added0 = typeof root?.foolAddedCount === 'function' ? rootNum(root.foolAddedCount) : 10;
          if (foolsKept > 0 || cheapBigDrawKept > 0 || tatraNearKill) {
            d += Math.round(foolPostWashDrawW * 1.15);
          } else if (added0 >= 20 && handNow >= 3) {
            // 洗满 20 张后每洗换 1 张杂牌 ≈ 高质量新抽 0.52 张（直接把琳库露抽上手当回合拍出！）
            d -= Math.round(foolPostWashDrawW * 0.52 * Math.min(handNow, 6));
          } else if (added0 >= 10 && handNow >= 4 && Number(me?.sepRemaining ?? 0) === 0) {
            d -= Math.round(foolPostWashDrawW * 0.35 * Math.min(handNow, 6));
          }
        }
      }
      // ㊹ 坦忒拉斩杀窗口温和留 6 PP 期权 + T9+ 不白拍炸不开的大游戏世界 + 5 格满场防卡死护栏
      if (foolPostWashDrawW && washedEffective) {
        const foeMax1 = Number(foe?.maxHealth ?? 20) || 20;
        const remPp = Number(me?.resource ?? 0) || 0;
        const rootPp0 = typeof root?.pp === 'function' ? rootNum(root.pp) : (Number(me?.maxResource ?? 0) || 0);
        const epLeft = Number(me?.epRemaining ?? 0) || 0;
        const handAfter = Array.isArray(me?.hand) ? me.hand : [];
        const hasTatraNow = handAfter.some((c) => Number(c?.cardId ?? c?.id) === 10834110);
        const inTatraWindow = foeMax1 <= (epLeft > 0 ? 14 : 12);
        if (inTatraWindow && hasTatraNow && rootPp0 >= 6 && deckCutTotal > 0 && remPp >= 6) {
          d -= Math.round(foolPostWashDrawW * 1.15);
        }
        // T8+ 已洗牌后拍新的 1 费大游戏世界(吟唱5)根本活不到炸开，纯占格子浪费费用（除非场上已有大游戏世界靠 1 费加速炸开）
        if (turnNow >= 8 && Array.isArray(path) && path.some((a) => a?.type === 'PLAY_CARD' && Number(a.cardId ?? a.id) === 10503210)) {
          const poppedWorld = deckCutTotal >= 2;
          if (!poppedWorld) d += Math.round(foolPostWashDrawW * 0.65);
        }
        // ㊺ 满场 5 格防卡死护栏：洗牌后若己方 5 个随从格子已满且手里还有 1 费琳库露或可拍核心随从，
        //    重罚逼 AI 把 1/1 突进琳库露/余韵撞敌怪送掉腾格子（同时送琳库露进墓地给传承召还！）
        const myBoardCnt = alive(me?.board).length;
        if (myBoardCnt >= 5 && remPp >= 1) {
          const blockedFools = handAfter.filter((c) => Number(c?.cardId ?? c?.id) === 10534110).length;
          const blockedTatra = remPp >= 6 && handAfter.some((c) => Number(c?.cardId ?? c?.id) === 10834110) ? 1 : 0;
          if (blockedFools > 0 || blockedTatra > 0) {
            d += Math.round(foolPostWashDrawW * 1.1) * (blockedFools + blockedTatra);
          }
        }
      }
      if (foolOverdrawW && !urgentFindFool) {
        if (overdrawNow > 0) {
          d += Math.round(foolOverdrawW * (washedEffective ? 1.0 : 0.90)) * overdrawNow;
        }
        // 预判下回合开始时的自然抽 1 + 场上 countdown===1 大游戏世界炸开抽 2，防止回合末停在 7~9 张导致下回合必烧牌
        if (overdrawNext > 0) {
          d += Math.round(foolOverdrawW * 0.55) * overdrawNext;
        }
      }

      // ㊲ 同回合顺序锁：第 1 次或第 2 次超进化琳库露的当回合，必须先 SEVO(琳库露) 洗 10 张进牌库，再打抽牌法术/启动护符抽牌
      if (foolSevoBeforeDrawW && didSuperFoolNow && Array.isArray(path) && path.length >= 2) {
        let seenSevo = false;
        let earlyDraws = 0;
        for (const a of path) {
          if (a?.type === 'EVOLVE' && (a.mode === 'super' || a.superEvolve === true)) {
            seenSevo = true;
          } else if (!seenSevo) {
            if (a?.type === 'ACTIVATE') earlyDraws += 1;
            else if (a?.type === 'PLAY_CARD' && FOOL_ANY_DRAW_IDS.has(Number(a.cardId ?? a.id))) earlyDraws += 1;
          }
        }
        if (earlyDraws > 0) d += foolSevoBeforeDrawW * earlyDraws;
      }
    }

    return d === 0 ? v : v - d;
  };
}

/** 该终局面的敌方残留场攻（诊断/日志用，与 turn-ends 内部 `sumAtk` 同口径）。 */
export function foeBoardAtk(s) {
  return sumAtk(s?.opponent?.board);
}
