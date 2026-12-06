// 【A7】枚举「回合结束局面」：本回合所有可达终局面 → 打分 → 反推首步。
//
// 这是用户架构的**直接实现**：
//   「回合开始抽完牌后，枚举所有动作，按结束局面打分，点击回合结束也当作一个动作。」
// 与 A6(`deepsearch.js`) 差别的重点不在 DFS 本身，而在**能不能解完**——
// 实测（--deep-diag 2 采样，30 个 PP≥7 决策点）：
//   中位首步分支 12（PLAY 8~15 + ACTIVATE 1~3 + 偶发 ATTACK/USE_EXTRA_PP），
//   24/30 在 20 万节点内**仍解不完**，DFS 直线走要 1.9~2.4 s。
// 三根杠杆，按用户指定的顺序实装：**① 剪枝 ② 去重 ③ 枚举**。
//
//   ① 剪枝：这套卡组高回合的语义是「花最少代价解场回血，剩余费用过牌找 key」。
//      所以首步只在「必须解场」时收窄到解场/回血；过牌只在解场达成后才展开，
//      且最多连续 2 次。分类不做卡牌文本解析，而是**用浅模拟差分实测**——
//      apply 本来就要做，差分是搭便车，零额外展开。
//   ② 去重：终局面 canonical hash。出牌顺序的置换（A→B ≡ B→A）在这步被合并；
//      实测该局面 137,468 节点 → 976 节点（140×）。
//   ③ 枚举：预算内精确求解；超预算时返回 `exact:false`，调用方必须降级到 A4。
//
// 分工纪律：本文件是**新增**的决策路径，不改 `heuristic.js` / `rollout.js` / `deck-phi.js`
// 的任何既有行为；不调用本文件时 A0~A6 逐位不变。

import { enumerateActions, applyActionLocally } from '../core/legality.js';
import { positionValue } from './heuristic.js';
import { opponentSwing } from './search.js';

/** 默认预算。去重后实测复杂局面只需要 300~1,700 节点，所以 4,000 有充足余量。 */
export const TURN_ENDS = {
  nodeCap: 4000,
  maxMoves: 20, // 单条路径最多走多少个动作（PP 10 + 攻击/进化，留余量）
  // 终局面的对手反击折扣。**不能是 0**：A4 的叶值一直是
  // `ensembleValue − opponentSwing.gain × 0.5`，而「回合末局面」恰恰是手上没 PP、
  // 对面还完整站着随从的时刻——不加这一项，枚举就会系统性偏好「留下最大场面、
  // 完全不考虑下回合被打多少」的首步。bench 实测这条缺失值 20.8 pp。
  threatWeight: 0.5,
  lethal: 1000,
  prune: 1, // ① 剪枝开关（用户要求默认开）
  dedupe: 1, // ② 去重开关
  drawCap: 2, // 解场达成后最多连续过牌次数
  pruneBoard: 0, // ①-b：必解时首步禁铺场（默认关，见该分支注释）
  clearGuard: 0.5, // 威胁 ≥ 我方 HP×0.5 且 turn≥clearTurn ⇒ 视为「必须解场」
  clearTurn: 4,
  snapshot: 1, // 入口深快照。见 snapshotState 的注释：这不是可选的优化。
};

/**
 * 入口深快照。
 *
 * 实测（tools/train/tmp_ends_pollute.mjs）：**同一 state 连续两次同配置调用结果不同**
 * （12 个决策点里只有 6 个一致，且后一次总是值更高、节点更多）。原因不是本文件不纯，
 * 而是 `applyActionLocally` 的 fork 只覆盖了它自己会就地写的字段；结算链里任何新增的
 * 嵌套就地写都会穿透回调用方的状态（`forkForSim` 的注释里点名的同一个坑）。
 *
 * 所以在这里把根状态整棵拷一份：本次调用之后一切派生自副本，穿透污染被关在副本里，
 * 于是「调用前 state → 结果」成为纯函数，重复调用逐位一致。
 */
export function snapshotState(st) {
  try {
    return JSON.parse(JSON.stringify(st));
  } catch {
    return st;
  }
}

const END_TYPES = new Set(['END_TURN']);

const alive = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);
const sumAtk = (b) => alive(b).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const sigilOf = (p) => (Array.isArray(p?.amulets) ? p.amulets : []).reduce((s, a) => s + Math.max(0, Number(a?.stack) || 0), 0);
/** 当前剩余 PP。资源账本剪枝全靠它，取不到就按 0（= 没有富余，不剪）。 */
const ppOf = (st) => Math.max(0, Number(st?.me?.resource) || 0);

/**
 * 终局面 canonical hash。
 *
 * 只放**会影响后续合法动作或评分**的可观察量。缺一项就会把两个不同局面并成一棵，
 * 静默丢掉最优线；所以宁可多放字段（哈希冲突的代价是漏解，太贵）。
 * 顺序无关的量（手牌、随从）一律排序后拼接。
 */
export function hashState(st, opts) {
  const me = st?.me ?? {};
  const op = st?.opponent ?? {};
  const cardKey = (c) => {
    const sb = Number(c?.counters?.spellboost) || 0;
    return `${c?.id ?? c?.cardId ?? '?'}:${Number(c?.cost ?? 0)}:${Number(c?.attack ?? 0)}:${Number(c?.health ?? 0)}${sb ? `:sb${sb}` : ''}`;
  };
  const hand = (me.hand ?? []).map(cardKey).sort().join(',');
  // ⚠️ 攻击标记有两个层级：单位级 `hasAttackedThisTurn`（真引擎 mock-game L2264 就是这么算
  // `canAttack` 的）、玩家级 `attackedThisTurn`。这里原写作 `u?.attacked`，两个引擎都没有
  // 这个字段 ⇒ 该位恒为 0，「本回合已攻击」从来没进过状态指纹。三个名字都认。
  const unit = (u) =>
    `${u?.id ?? u?.cardId ?? '?'}:${Number(u?.attack ?? 0)}:${Number(u?.health ?? 0)}:` +
    `${u?.canAttack === false ? 0 : 1}:${u?.hasAttackedThisTurn === true || u?.attackedThisTurn === true || u?.attacked === true ? 1 : 0}:${u?.evolved ? 1 : 0}:${u?.superEvolved ? 1 : 0}`;
  const mine = alive(me.board).map(unit).sort().join('|');
  const foe = alive(op.board).map(unit).sort().join('|');
  const amu = (Array.isArray(me.amulets) ? me.amulets : [])
    .map((a) => `${a?.id ?? a?.cardId ?? '?'}:${Math.max(0, Number(a?.stack) || 0)}:${Number(a?.health ?? -1)}:${Number(a?.countdown ?? -1)}:${a?.hasActivatedThisTurn ? 1 : 0}`)
    .sort()
    .join('|');
  const famu = (Array.isArray(op.amulets) ? op.amulets : [])
    .map((a) => `${a?.id ?? a?.cardId ?? '?'}:${Math.max(0, Number(a?.stack) || 0)}:${Number(a?.health ?? -1)}:${Number(a?.countdown ?? -1)}`)
    .sort()
    .join('|');
  const emb = (Array.isArray(me.emblems) ? me.emblems : [])
    .filter((e) => e && !e.expired)
    .map((e) => `${e?.name ?? e?.id ?? '?'}:${Number(e?.countdown ?? -1)}:${Array.isArray(e?.unfired) ? e.unfired.join(',') : ''}:${e?.simFired ? Object.keys(e.simFired).filter((k) => e.simFired[k]).sort().join(',') : ''}`)
    .sort()
    .join('|');
  return [
    Number(me.resource) || 0,
    Number(me.maxResource) || 0,
    Number(me.health) || 0,
    Number(op.health) || 0,
    Number(op.maxHealth ?? 20) || 0,
    // 真实字段是 epRemaining / sepRemaining；旧版写 me.ep / me.sep 恒为 0。
    Number(me.epRemaining ?? me.ep ?? me.evolvePoints) || 0,
    Number(me.sepRemaining ?? me.sep ?? me.superEvolvePoints) || 0,
    me.evolvedThisTurn === true ? 1 : 0,
    Number(me.extraPp?.uses ?? 0) || 0,
    // 浅模拟抽牌不假造手牌、只扣 deckCount；缺这一项会让先抽 1 与后抽 3 哈希碰撞被去重剪掉。
    Number.isFinite(Number(me.deckCount)) ? Number(me.deckCount) : -1,
    hand,
    mine,
    foe,
    amu,
    famu,
    emb,
    Number(me.graveyard?.length ?? me.discard?.length ?? 0),
    Number(op.graveyard?.length ?? op.discard?.length ?? 0),
    Array.isArray(me.activatedTribesThisTurn) ? [...me.activatedTribesThisTurn].sort().join(',') : '',
    // 连击数是真实状态量；开 comboNeedOf 或 hashCombo 时纳入指纹，防不同连击路线冲突。
    ...(opts?.hashCombo || opts?.comboNeedOf ? [Number(me.counters?.combo) || 0] : []),
  ].join('#');
}

/** 动作签名：与 core/types.js 同口径，必须包含 modeIndex/modeIndexes/playMode/materialIndex，
 * 否则多模式卡（虫风花·魅禄回2PP vs 分配3伤、暴食的零嘴攒4土 vs 扫2）在 topIndex 与深层去重中会互相覆盖/剪枝。 */
export function actionKey(a) {
  return [
    a?.type ?? '?',
    a?.handIndex ?? a?.amuletIndex ?? a?.attackerIndex ?? '',
    a?.targetKind ?? '',
    a?.targetIndex ?? a?.targetHandIndex ?? '',
    a?.targetZone ?? '',
    a?.mode ?? '',
    a?.playMode ?? '',
    a?.modeIndex !== undefined ? a.modeIndex : '',
    Array.isArray(a?.modeIndexes) ? a.modeIndexes.join(',') : '',
    a?.materialIndex !== undefined ? a.materialIndex : '',
    a?.cardId ?? '',
  ].join(':');
}

/** 场面单位内容指纹：用于同层等价攻击/目标去重（不依赖数组下标）。 */
function unitSig(u) {
  if (!u) return 'null';
  const g = Array.isArray(u.grants) ? u.grants.slice().sort().join(',') : '';
  const tg = Array.isArray(u.tempGrants) ? u.tempGrants.slice().sort().join(',') : '';
  return [
    u.cardId ?? u.id ?? '',
    Number(u.attack ?? 0),
    Number(u.health ?? 0),
    Number(u.maxHealth ?? 0),
    u.evolved ? 1 : 0,
    u.superEvolved ? 1 : 0,
    u.canAttack === false ? 0 : 1,
    u.hasAttackedThisTurn ? 1 : 0,
    u.silenced ? 1 : 0,
    Number(u.attacksLeft ?? ''),
    g,
    tg,
  ].join('|');
}

/** 动作目标的同质签名（无损合并对完全同质敌/友随从的重复指定，例如 4 只 1/1 骑士）。 */
function targetSig(a, st) {
  if (a?.targetIndex == null) return `${a?.targetKind ?? ''}:${a?.targetHandIndex ?? ''}:${a?.targetZone ?? ''}`;
  const zone = a?.targetZone;
  if (zone === 'foeLeader') return 'foeLeader';
  if (zone === 'own') return `own:${unitSig(st?.me?.board?.[a.targetIndex])}`;
  if (zone === 'ownAmulet') return `ownAmu:${st?.me?.amulets?.[a.targetIndex]?.cardId ?? a.targetIndex}`;
  if (zone === 'foeAmulet') return `foeAmu:${st?.opponent?.amulets?.[a.targetIndex]?.cardId ?? a.targetIndex}`;
  if (a?.targetKind === 'LEADER') return 'LEADER';
  return `foe:${unitSig(st?.opponent?.board?.[a.targetIndex])}`;
}

/** 同层等价动作去重键（严格数学同构，零信息损失）：
 *  1. PLAY_CARD：同质手牌 × 同质目标 × 同模式只展开第一张（消除双妖精/双奥秘/双赛德斯同构树）；
 *  2. ATTACK：同质攻击者 × 同质目标只展开第一对（消除满场 1/1 骑士 × 多妖精的阶乘爆炸）；
 *  3. EVOLVE：同质进化者 × 同质目标 × 同模式只展开第一个。 */
export function equivActionKey(a, st) {
  if (!a || !st) return actionKey(a);
  if (a.type === 'PLAY_CARD' && a.handIndex != null) {
    const c = st?.me?.hand?.[a.handIndex];
    if (!c) return actionKey(a);
    const cnt = c.counters ? Object.entries(c.counters).sort().map(([k, v]) => `${k}=${v}`).join(',') : '';
    const cardSig = `${c.cardId ?? c.id ?? ''}|${Number(c.cost ?? 0)}|${Number(c.attack ?? 0)}|${Number(c.health ?? 0)}|${Number(c.fused ?? 0)}|${cnt}`;
    return [
      'PLAY_EQ',
      cardSig,
      targetSig(a, st),
      a?.playMode ?? '',
      a?.modeIndex !== undefined ? a.modeIndex : '',
      Array.isArray(a?.modeIndexes) ? a.modeIndexes.join(',') : '',
    ].join(':');
  }
  if (a.type === 'ATTACK' && a.attackerIndex != null) {
    const att = st?.me?.board?.[a.attackerIndex];
    if (!att) return actionKey(a);
    return `ATK_EQ:${unitSig(att)}->${targetSig(a, st)}`;
  }
  if (a.type === 'EVOLVE' && a.attackerIndex != null) {
    const u = st?.me?.board?.[a.attackerIndex];
    if (!u) return actionKey(a);
    return [
      'EVO_EQ',
      unitSig(u),
      a?.mode ?? '',
      targetSig(a, st),
      a?.modeIndex !== undefined ? a.modeIndex : '',
      Array.isArray(a?.modeIndexes) ? a.modeIndexes.join(',') : '',
    ].join(':');
  }
  return actionKey(a);
}

/** 威胁评估：对方随从下回合能打多少脸（守护按规则仍可被攻击，此处只算攻击力总和）。 */
export function assessThreat(st) {
  const op = st?.opponent ?? {};
  const me = st?.me ?? {};
  const threatAtk = sumAtk(op.board);
  const myHp = Number(me.health) || 0;
  const turn = Number(st?.turn) || 0;
  const myBoardAtk = sumAtk(me.board);
  return {
    threatAtk,
    myHp,
    turn,
    myBoardAtk,
    oppUnits: alive(op.board).length,
    // 我方空场 + 对方有怪 = 用户点名的「基本需要解场」形态
    emptyVsBoard: alive(me.board).length === 0 && alive(op.board).length > 0,
    mustClear: threatAtk * 2 >= myHp && turn >= TURN_ENDS.clearTurn,
    lethal: threatAtk >= myHp,
  };
}

/**
 * 用**浅模拟差分**给一个子局面归类（搭 apply 的便车，不额外展开）。
 * 顺序即优先级：解场 > 回血 > 铺场 > 过牌 > 打脸。
 */
export function classifyChild(prev, next) {
  const dOppAtk = sumAtk(prev?.opponent?.board) - sumAtk(next?.opponent?.board);
  const dOppCount = alive(prev?.opponent?.board).length - alive(next?.opponent?.board).length;
  const dMyHp = (Number(next?.me?.health) || 0) - (Number(prev?.me?.health) || 0);
  const dOppHp = (Number(next?.opponent?.health) || 0) - (Number(prev?.opponent?.health) || 0);
  const dMyBoardAtk = sumAtk(next?.me?.board) - sumAtk(prev?.me?.board);
  const dHand = (next?.me?.hand ?? []).length - (prev?.me?.hand ?? []).length;
  const dSigil = sigilOf(next?.me) - sigilOf(prev?.me);

  if (dOppAtk > 0 || dOppCount > 0) return 'clear';
  if (dMyHp > 0) return 'heal';
  if (dMyBoardAtk > 0) return 'board';
  if (dHand > 0 || dSigil > 0) return 'draw';
  if (dOppHp < 0) return 'face';
  return 'other';
}

/**
 * 枚举本回合所有可达终局面并选首步。
 *
 * @returns {{ index:number|null, value:number, moves:Array, nodes:number, depth:number,
 *             exact:boolean, ms:number, ends:number, pruned:number, deduped:number }}
 */
export function enumerateTurnEnds(state0, ruleset, opts = {}) {
  const cfg = { ...TURN_ENDS, ...opts };
  // 【第二参 path】`valueFn(s, path)`：`path` 是「从本次决策起点走到 s 用过的动作序列」。
  // 默认的 `positionValue` 只吃第一参，多传一个被安静忽略；只有 A7 的叶值用得上它
  // （`te-leaf.js` ⑧ 连击门槛兑现要数「门槛牌是本回合第几张打出的」）。
  // `walk` 本来就在维护 `moves`（每个叶端都 `moves.slice()` 存一份），所以零额外开销。
  const rawFn = cfg.valueFn ?? ((s) => positionValue(s, cfg.leafOpts));
  const valueFn = cfg.threatWeight > 0
    ? (s, path) => {
        const v = rawFn(s, path);
        // 终局硬夹（这步直接赢/输）是绝对信号，不能再减反击折扣。
        if (Math.abs(v) >= cfg.lethal) return v;
        const sw = opponentSwing(s);
        return sw.lethal ? v - cfg.lethal : v - sw.gain * cfg.threatWeight;
      }
    : rawFn;
  // 终局专用校准（默认全 0 ⇒ 行为不变）。
  //
  // A4 的叶是「12 步贪心续线后」的局面，敌方场面已被我方后续动作处理过；A7 的叶是
  // **真终局**，敌方整个场面会完整砸下来。实测 `threatWeight`（opponentSwing 折扣）
  // 只能整体平移叶值、左右不了排序：候选间 gain 差只有 0~6 分，而 Φ 项差常 20+ 分，
  // 于是 A7 靠「少解场 + 囤手囤土」把叶值买高 46 分、胜率却低 14pp。
  // 这里补两个与 Φ 同尺度的显式罚项，直接作用在排序上：
  //   oppBoardAtkPenalty：终局残留的敌方随从攻击力（下回合砸到脸上的下界）。
  //   wastePpPenalty：终局剩着没花的 PP（资源腐烂，Φ 里没有这一项）。
  const oppAtkW = Number(cfg.oppBoardAtkPenalty ?? 0) || 0;
  const wastePpW = Number(cfg.wastePpPenalty ?? 0) || 0;
  // 罚项的**条件门控**（默认关 ⇒ 行为不变）。
  //
  // 无条件罚 10 的实测结果：漏解率从 67.5% 掉到 0~2.5%（战术全对），但 vs39 胜率
  // 78.80 → 65.18（-13.6pp）。原因是它在「本来就该抢脸 / 该囤资源」的回合也强制解场。
  // 所以罚分必须只在**真的扛不住**时才开：读回合起点的场攻差
  //   `threatAtk - myBoardAtk`（敌方场面攻击力减我方场面攻击力）。
  // `penaltyGapMin` 给阈值；`penaltyOnMustClear` 直接复用 assessThreat 的 mustClear。
  const gapMin = Number(cfg.penaltyGapMin ?? 0) || 0;
  const gateByMustClear = Number(cfg.penaltyOnMustClear ?? 0) !== 0;
  let penaltyOn = true;
  const adjFn = oppAtkW || wastePpW
    ? (s, path) => {
        const v = valueFn(s, path);
        if (!penaltyOn) return v;
        // 终局硬夹是绝对信号，不再加罚。
        if (Math.abs(v) >= cfg.lethal) return v;
        let d = 0;
        if (oppAtkW) d += sumAtk(s?.opponent?.board) * oppAtkW;
        if (wastePpW) d += Math.max(0, ppOf(s)) * wastePpW;
        return v - d;
      }
    : valueFn;
  const t0 = Date.now();
  const state = cfg.snapshot ? snapshotState(state0) : state0;
  const threatRoot = assessThreat(state);
  if ((oppAtkW || wastePpW) && (gapMin > 0 || gateByMustClear)) {
    const gap0 = (Number(threatRoot.threatAtk) || 0) - (Number(threatRoot.myBoardAtk) || 0);
    penaltyOn = gateByMustClear ? threatRoot.mustClear === true && gap0 >= gapMin : gap0 >= gapMin;
  }
  const penaltyGateOn = penaltyOn;

  let nodes = 0;
  let pruned = 0;
  let deduped = 0;
  let ends = 0;
  let deepest = 0;
  let aborted = false;
  // 【首步预算】`perFirstCap > 0` 时，节点预算改为「按首步分配」，而不是「先到先得」。
  //
  // 为什么需要：`walk` 的 `aborted` 是全局开关（见下方），顶层按 `orderedKids` 顺序
  // 逐个展开，于是**排在前的首步先吃光 nodeCap**，手牌靠后的牌可能一次都没被完整展开。
  // 实测 seed 20260201 g4 T7（PP 7、手牌 7 张）：nodeCap=20000 时首步选「爱意天使·
  // 艾克夏丝」(叶值 49.24)，加到 200000 变成「操量的安纳提玛·达斯特迪兹」(68.66)——
  // 20k 下那张牌根本没被搜到。g4 T6 更严重：20k 下首步打了「优雅的虫风花」（抽 X 张、
  // X=连击，combo=0 时抽 0 张、白扔 3 费），10× 预算后换成「爱意天使·艾克夏丝」，Δ17.5。
  //
  // 语义：每个首步先拿一份保底 `perFirstCap`（可以各搜各的、互不干扰），保底用不完的
  // 预算再按原顺序给后来者共享。总节点数上界仍是 `nodeCap`（保底总额按首步数切分）。
  // 默认 0 ⇒ 完全走旧路径，逐位等价。
  const perFirstCap = Number(cfg.perFirstCap ?? 0) || 0;
  let budget = Number(cfg.nodeCap) || Infinity;   // 当前生效的节点预算上限（`walk` 内比较用）
  let anyTrunc = false;    // 按首步分预算时，记录「是否曾有首步被截断」
  let bestVal = -Infinity;
  let bestIndex = null;
  let bestMoves = null;

  // 【最小收手深度】`minStopDepth > 0` 时，depth 小于该值的节点不允许把「现在收手」
  // 当成候选终局面。默认 0 ⇒ `depth >= 0` 恒真 ⇒ **逐位等价旧行为**。
  //
  // 为什么需要：A7 的候选集是**整棵决策树的每个节点**（每个节点都能收手），所以
  // 「打一张就收手」和「把整个回合打完」是在同一张叶值表上直接竞争。只要叶值对
  // 「手牌留着 / PP 留着」有一点正向偏好，搜索就会结构性地早停——这不是叶值算错，
  // 是搜索形状给浅层节点发了一张免费彩票。限制收手深度直接把这张票作废。
  const minStopDepth = Number(cfg.minStopDepth ?? 0) || 0;
  // 【强制打满】只允许在「真的没动作可做」的节点收手（见 walk 内注释）。默认 0 = 老行为。
  const stopOnlyLeaf = Number(cfg.stopOnlyLeaf ?? 0) !== 0;
  // 【并列叶值的次生判据】默认 'first' = 老行为（严格大于 ⇒ 保留最先遇到的）。
  //
  // 为什么必须有：实测 48 个真实回合起点局面里，**56% 的叶值 top1 与 top2 完全相等**
  // （中位间隙 0.000）。也就是说最优叶值往往是一大堆并列局面，`stopVal > bestVal`
  // 在这个并列集合里挑的是 **DFS 最先遇到的那个** —— 首步实际上由遍历顺序决定，
  // 叶值根本没起作用。这正是 A7 相对 A4 掉 16-21pp 的机制：A4 只有 ≤24 个首步候选，
  // A7 有上万个叶值并列的收手点，谁的遍历序靠前谁赢。
  //
  // 可选值：
  //   'first'        老行为，逐位不变
  //   'deeper'       并列时取打牌步数最多的终局面（「能打完就打完」）
  //   'clear'        并列时取敌方残留场攻最小的终局面（直接对应用户的漏解抱怨）
  //   'clear-deeper' 先比残留场攻，再比步数
  const tieBreak = String(cfg.tieBreak ?? 'first');
  const TIE_EPS = 1e-9;
  let bestDepth = -1;
  let bestFoeAtk = Infinity;
  const tieWins = (depth, foeAtk) => {
    if (tieBreak === 'deeper') return depth > bestDepth;
    if (tieBreak === 'clear') return foeAtk < bestFoeAtk;
    if (tieBreak === 'clear-deeper') {
      return foeAtk < bestFoeAtk || (foeAtk === bestFoeAtk && depth > bestDepth);
    }
    return false;
  };
  /** 是否比当前最优更好。`'first'` 分支与旧代码逐位一致（无 eps）。 */
  const isBetter = (val, depth, foeAtk) =>
    tieBreak === 'first'
      ? val > bestVal
      : val > bestVal + TIE_EPS || (val > bestVal - TIE_EPS && tieWins(depth, foeAtk));
  let stops = 0; // 实际参与的收手候选数（= ends 减去被 minStopDepth 挡掉的）
  let anyStop = false; // 有没有任何节点够深可收手
  // 兜底：全树若无一个节点够深（手牌/PP 打不出第二张），必须退回浅层最优，
  // 否则 index 为空、上层拿不到首步。
  let shallowVal = -Infinity;
  let shallowIndex = null;
  let shallowMoves = null;

  // 【叶值 top-K】诊断用：`topK>0` 时记录叶值最高的 K 个收手候选。
  // 目的是回答「A7 掉 16-21pp 是不是赢家诅咒」：候选集 ~1.2 万个局面一起做 argmax，
  // 只要每个叶值带一点噪声，max 就一定偏向噪声最大的方向（winner's curse）。
  // 判据：top1 与 top2 的间隙若远小于叶子噪声尺度，选择就是噪声驱动的。
  // 默认 0 ⇒ 完全不记录，逐位不影响既有行为。
  //
  // 每个元素带 `st` / `moves` / `index`：调用方可以拿这些终局面去做**精确叶值**
  // 重排（真引擎 rollout），这才是 A7 唯一可能超过 A4 的形态——A7 的候选按首步
  // 聚合后是 A4 的子集，只有叶值比 A4 的 12 步贪心更准时才有增量。
  const topK = Math.max(0, Number(cfg.topK ?? 0) | 0);
  const topVals = [];
  const pushTop = (v, depth, st, moves, index) => {
    if (topK <= 0 || !Number.isFinite(v)) return;
    if (topVals.length >= topK && v <= topVals[topVals.length - 1].v) return;
    topVals.push({ v, depth, st, moves: moves ? moves.slice() : [], index });
    let i = topVals.length - 1;
    while (i > 0 && topVals[i - 1].v < v) {
      const t = topVals[i - 1];
      topVals[i - 1] = topVals[i];
      topVals[i] = t;
      i -= 1;
    }
    if (topVals.length > topK) topVals.pop();
  };

  const seen = cfg.dedupe ? new Set() : null;

  // 【可达最小残留】`trackClear=1` 时额外跟踪：所有可达终局面里，敌方场攻**最小**的那个。
  // 为什么需要：`bestVal` 是按叶值挑的最优终局面，它不等于「最能解场」的那个终局面。
  // 要回答用户的「手上伤害够，看能否解场」，必须知道**本回合到底能不能清干净**，
  // 而不是「按当前叶值会不会清」。默认关闭 ⇒ 逐位不影响任何既有行为。
  const trackClear = Number(cfg.trackClear ?? 0) !== 0;
  let clearAtk = Infinity;
  let clearMoves = null;
  let clearIndex = null;
  // 同档残留里**叶值最高**的那个终局面。`value` 是全局最优终局面的叶值，
  // `clearBest` 是「最小残留档」内的最高叶值 ⇒ `value - clearBest` 就是
  // 「叶值为了别的收益，愿意多留多少敌方场攻」的定价，用于判断漏解是否叶值本身判错。
  let clearBest = null;
  const noteClear = (st, moves, idx) => {
    const a = sumAtk(st?.opponent?.board);
    if (a < clearAtk) {
      clearAtk = a;
      clearMoves = moves.slice();
      clearIndex = idx;
      clearBest = adjFn(st);
    } else if (a === clearAtk) {
      const v = adjFn(st);
      if (clearBest == null || v > clearBest) clearBest = v;
    }
  };

  /** 该节点是否属于「还在解场阶段」：威胁仍在且必须解场。 */
  const inClearPhase = (st) => {
    if (!cfg.prune) return false;
    const t = assessThreat(st);
    return t.mustClear && t.threatAtk > 0;
  };

  // 【按首步分组的最优叶端】`perFirst=1` 时，为每个顶层首步记录它自己子树里叶值最高的
  // 收手终局面。用途是给「A4 候选集 + 全枚举续演」这条混合路径供料：
  // A4 的弱点是每个首步之后只能走**一条贪心续演**，而 A7 的弱点是它的候选取全集叶端、
  // 按首步聚合后与 A4 等价（⇒ 单独永远赢不了 A4）。混合形态保留 A4 的全部首步候选、
  // 只把「首步之后」换成全枚举 ⇒ 严格包含 A4 的解空间。
  // 默认 0 ⇒ 不记录，逐位不影响既有行为。
  const perFirst = Number(cfg.perFirst ?? 0) !== 0;
  const perFirstBest = perFirst ? new Map() : null;
  const notePerFirst = (v, depth, st, moves, firstIndex) => {
    if (!perFirst || !Number.isFinite(v)) return;
    const k = firstIndex === null || firstIndex === undefined ? -1 : firstIndex;
    const cur = perFirstBest.get(k);
    if (!cur || v > cur.v) perFirstBest.set(k, { v, depth, st, moves: moves ? moves.slice() : [] });
  };

  // 【按首步分组的「到底能不能解」证据】`perFirstMinFoe=1` 时，除上面的「Φ 最优叶端」外，
  // 再为每个首步记录它子树里**敌方残留场攻最小**的那个叶端（并列取更深）。
  //
  // 为什么必须单独记：`perFirstBest` 存的是 **Φ 最优**叶端，回答的是「Φ 偏好哪条线」，
  // 不是「这条首步能不能把场解干净」。实测（286 个真实决策点、deck 142 vs 39）用
  // `perFirstBest` 对比「A4 首步组 vs perfirst 首步组」只得到 敌场攻 2.85 vs 2.71、
  // 打脸 2.01 vs 1.74 —— 这是**两边 Φ 的偏好差异**，不能据此说 A4「解不掉」。
  // 用户现在要的验收标准是**可达性**（"能解场"）：枚举里究竟存不存在解干净的叶端。
  // 若存在而 Φ 不选 ⇒ 评分/选择问题；若不存在 ⇒ 搜索预算或候选动作本身缺失。
  // 默认 0 ⇒ 不记录，逐位不影响既有行为。
  const perFirstMinFoe = perFirst && Number(cfg.perFirstMinFoe ?? 0) !== 0;
  const perFirstMin = perFirstMinFoe ? new Map() : null;
  const notePerFirstFoe = (st, depth, moves, firstIndex) => {
    if (!perFirstMin) return;
    const k = firstIndex === null || firstIndex === undefined ? -1 : firstIndex;
    const fa = sumAtk(st?.opponent?.board);
    const cur = perFirstMin.get(k);
    if (!cur || fa < cur.fa || (fa === cur.fa && depth > cur.depth)) {
      perFirstMin.set(k, { fa, depth, st, moves: moves ? moves.slice() : [] });
    }
  };

  // ⑧ 兼容：去重 key 必须带上「本回合门槛兑现计数」。
  // 叶值（`te-leaf.js` ⑧）只看 `gateFire` 这个**计数**（L441-450，`n` 从 1 起），
  // 而 gateFire 依赖出牌**顺序**：「枝叶@2（未达标）」与「奥秘→枝叶@3（达标）」的终局面
  // 可以除 combo 外全同，旧 key 把后者当成已访问状态剪掉 ⇒ 整条高分线在搜索里不存在。
  // 实测（seed 20260205 g19 T9）：「鹿王」首子树内部最优 49.68，外部同状态重放 69.68，
  // 两个终局面逐字段完全相同（PP 1/9、combo 4、血 11/6、手牌空、场面一致）——
  // 20 分差全部来自被剪掉的那次门槛兑现。所以 key 必须与叶值同源。
  // `cfg.comboNeedOf` 未提供时 gateInc 恒 0 ⇒ key 与旧行为逐位相同。
  const needOfFn = typeof cfg.comboNeedOf === 'function' ? cfg.comboNeedOf : null;
  const gateInc = (a, nPlay) => {
    if (!needOfFn || a?.type !== 'PLAY_CARD') return 0;
    const need = needOfFn(a.cardId);
    return need && nPlay >= need ? 1 : 0;
  };
  // 愚者增幅专用（默认关，零影响既有卡组）：区分「先超进化再抽牌」与「先抽牌再超进化」两条终局面同态但实局抽牌池不同的路线
  const trackSevoOrder = Boolean(cfg.trackSevoOrder);
  const FOOL_ORDER_DRAW_IDS = trackSevoOrder ? new Set([10833310, 10832110, 10531310, 10532120, 10031310]) : null;
  const sevoTagOf = (ms) => {
    if (!trackSevoOrder) return '';
    let seenSevo = false;
    let drawBefore = 0;
    let drawAfter = 0;
    for (const m of ms) {
      if (m?.type === 'EVOLVE' && (m.mode === 'super' || m.superEvolve === true)) {
        seenSevo = true;
      } else if (m?.type === 'ACTIVATE' || (m?.type === 'PLAY_CARD' && FOOL_ORDER_DRAW_IDS.has(Number(m.cardId ?? m.id)))) {
        if (seenSevo) drawAfter = 1;
        else drawBefore = 1;
      }
    }
    return seenSevo ? `#so${drawBefore}${drawAfter}` : '';
  };

  // 区分吃 activateBeforeQuestW / activateOrderW 罚分的违规顺序与合规顺序，防止去重碰撞误剪最优路线
  const ACT_QUEST_IDS = new Set([11023310, 11032310]);
  const ACT_BEN_IDS = new Set([11034110, 11033310, 11033110, 11031110]);
  const actOrderTagOf = (ms) => {
    let seenAct = false;
    let questBeforeAct = 0;
    let benAfterAct = 0;
    for (const m of ms) {
      if (m?.type === 'ACTIVATE') {
        seenAct = true;
      } else if (m?.type === 'PLAY_CARD') {
        const id = Number(m.cardId ?? m.id);
        if (!seenAct && ACT_QUEST_IDS.has(id)) questBeforeAct = 1;
        else if (seenAct && ACT_BEN_IDS.has(id)) benAfterAct = 1;
      }
    }
    return (questBeforeAct || benAfterAct) ? `#ao${questBeforeAct}${benAfterAct}` : '';
  };

  const walk = (st, depth, moves, draws, firstIndex, gateFire) => {
    nodes += 1;
    if (depth > deepest) deepest = depth;
    if (nodes > budget) {
      aborted = true;
      return;
    }

    // 「现在收手」= 打出 END_TURN。用户要求它也算一个动作。
    // `minStopDepth` 在这里生效：浅层节点照样算叶值（trackClear 要用），但不算候选。
    // 传 `moves` 让叶值看得见「本回合的出牌顺序」（A7 ⑧ 连击门槛兑现用）。
    const stopVal = adjFn(st, moves);
    ends += 1;
    if (trackClear) noteClear(st, moves, firstIndex);
    pushTop(stopVal, depth, st, moves, firstIndex);
    notePerFirst(stopVal, depth, st, moves, firstIndex);
    notePerFirstFoe(st, depth, moves, firstIndex);

    // 【强制打满】`stopOnlyLeaf=1` 时，只允许在**真的没有动作可做**的节点收手。
    // 为什么需要：§8.9 证明 A7 掉 16-21pp 不是「早停」也不是「并列破法」，
    // 那么唯一还没测的极值就是「一步都不许早停」—— 让候选集退化成真正的回合末局面，
    // 这样 A7 的叶语义才和 A4（12 步 rollout 终点）可比。
    // 动作为空 / 已达 maxMoves / 已分胜负，这三类都算「本回合到此为止」。
    const overMax = depth >= cfg.maxMoves;
    const decided = (Number(st?.opponent?.health) || 1) <= 0 || (Number(st?.me?.health) || 1) <= 0;
    let leafCands = null;
    if (stopOnlyLeaf && !overMax && !decided) {
      // 提前枚举（后面主循环本来也要枚举，缓存下来 ⇒ 零额外展开）。
      leafCands = enumerateActions(st, ruleset).filter((a) => !END_TYPES.has(a?.type));
    }
    const canStop = stopOnlyLeaf
      ? overMax || decided || (leafCands !== null && leafCands.length === 0)
      : depth >= minStopDepth;
    if (canStop) {
      anyStop = true;
      stops += 1;
      const foeAtk = tieBreak === 'first' ? 0 : sumAtk(st?.opponent?.board);
      if (isBetter(stopVal, depth, foeAtk)) {
        bestVal = stopVal;
        bestIndex = firstIndex;
        bestMoves = moves.slice();
        bestDepth = depth;
        // 记录**真实**残留场攻（`'first'` 时 foeAtk 恒 0 只用于比较，不能拿来记录）。
        bestFoeAtk = tieBreak === 'first' ? sumAtk(st?.opponent?.board) : foeAtk;
      }
    } else if (stopVal > shallowVal) {
      shallowVal = stopVal;
      shallowIndex = firstIndex;
      shallowMoves = moves.slice();
    }
    if (overMax) return;
    if (decided) return;

    // `leafCands` 已枚举过就直接用（`stopOnlyLeaf` 且非叶端），否则照旧现枚举。
    const raw = leafCands ?? enumerateActions(st, ruleset).filter((a) => !END_TYPES.has(a?.type));
    if (raw.length === 0) return;

    // 剪枝 ①-a：同一动作签名与同层等价手牌去重（含同质双妖精/双奥秘/双枝叶等）
    const byKey = new Map();
    for (const a of raw) {
      const k = equivActionKey(a, st);
      if (!byKey.has(k)) byKey.set(k, a);
      else pruned += 1;
    }

    const clearing = inClearPhase(st);
    // 先全部 apply 一遍（主循环本来也要做，零额外展开），顺手算出：
    //   minClearCost = 用**当前手牌**解掉对方场面所需的最少 PP。
    // 这就是用户要的「计算需要多少费解场」；过牌之后手牌变了，子节点会重新算。
    const pp0 = ppOf(st);
    const kids = [];
    let minClearCost = Infinity;
    for (const a of byKey.values()) {
      let ns = null;
      try {
        ns = applyActionLocally(st, a, ruleset);
      } catch {
        ns = null;
      }
      if (!ns) continue;
      const kind = classifyChild(st, ns);
      const cost = Math.max(0, pp0 - ppOf(ns));
      if (kind === 'clear') minClearCost = Math.min(minClearCost, cost);
      kids.push({ a, ns, kind, cost });
    }

    for (const { a, ns, kind, cost } of kids) {
      // 剪枝 ①-b：必须解场时首步不许「纯铺场」。
      // 实测默认关：铺土片本身能换来解场手段（土片法术），禁掉反而漏解。
      if (clearing && depth === 0 && cfg.pruneBoard && kind === 'board') {
        pruned += 1;
        continue;
      }
      // 剪枝 ①-c（资源账本，用户的原始表述）：
      //   「计算需要多少费解场，剩余费用先过牌——因为过牌可能上手增幅收益卡，
      //     可能有更好的解场手段。」
      // 所以这里**不是**「必解时禁过牌」，而是「只拿富余的钱过牌」：
      //   富余 = 当前 PP − 解场最少要花的费
      // 过牌本身优先且合法，唯一被剪的是「过完这张就凑不出解场钱」的那条路。
      // minClearCost=∞ 表示现在手上解不掉 ⇒ 正该靠过牌找解场手段，一律放行。
      if (clearing && cfg.prune && kind === 'draw' && minClearCost !== Infinity) {
        const room = pp0 - minClearCost - cost;
        if (room < 0) {
          pruned += 1;
          continue;
        }
      }
      // 剪枝 ①-d：连续过牌上限。这一步纯粹是节点预算，不是策略语义——
      // 去重之后它基本不再触发，留着防止「重复过牌但局面同构」的爆炸。
      if (cfg.prune && kind === 'draw' && draws >= cfg.drawCap) {
        pruned += 1;
        continue;
      }

      // ② 去重：key 必须带 firstIndex。同一终局面由不同首步到达时，两个首步各自需要
      // 自己的最优续线值；只按 state 合并会让「后到的首步」拿不到候选（实测首步一致率
      // 54%→修好后应接近 100%）。
      // key 还必须带 gateFire：叶值 ⑧ 依赖它，而它不体现在 state 里（见上方注释）。
      // 直接读当前状态 `st.me.counters.combo + 1`：天然包含回合起点已有连击（回合中重搜）
      // 与安娜提玛入场曲带来的额外 +1 连击，与 `te-leaf.js` ⑧ 同源对齐。
      const nPlayNow = a?.type === 'PLAY_CARD'
        ? (Number(st?.me?.counters?.combo) || 0) + 1
        : 0;
      const gNext = gateFire + gateInc(a, nPlayNow);
      const nextMoves = [...moves, a];
      if (seen) {
        const h = `${firstIndex}#${gNext}${sevoTagOf(nextMoves)}${actOrderTagOf(nextMoves)}#${hashState(ns, cfg)}`;
        if (seen.has(h)) {
          deduped += 1;
          continue;
        }
        seen.add(h);
      }

      walk(ns, depth + 1, nextMoves, kind === 'draw' ? draws + 1 : 0, firstIndex, gNext);
      if (aborted) return;
    }
  };

  // 顶层单独处理：需要把「首步」映射回 `enumerateActions` 的下标，供调用方提交。
  const topRaw = enumerateActions(state, ruleset);
  const topIndex = new Map();
  topRaw.forEach((a, i) => {
    if (!END_TYPES.has(a?.type)) topIndex.set(actionKey(a), i);
  });
  const endIdx = topRaw.findIndex((a) => END_TYPES.has(a?.type));

  const topClearing = inClearPhase(state);
  let topCount = 0;
  // 顶层也要算一次「解场最少要多少费」——首步就过牌是合法且被鼓励的，
  // 只要过完还凑得出解场钱。
  const topPp = ppOf(state);
  const topKids = [];
  let topMinClear = Infinity;
  const topEqSeen = new Set();
  for (const a of topRaw) {
    if (END_TYPES.has(a?.type)) continue;
    const eqk = equivActionKey(a, state);
    if (topEqSeen.has(eqk)) {
      pruned += 1;
      continue;
    }
    topEqSeen.add(eqk);
    let ns = null;
    try {
      ns = applyActionLocally(state, a, ruleset);
    } catch {
      ns = null;
    }
    if (!ns) continue;
    const kind = classifyChild(state, ns);
    const cost = Math.max(0, topPp - ppOf(ns));
    if (kind === 'clear') topMinClear = Math.min(topMinClear, cost);
    topKids.push({ a, ns, kind, cost });
  }
  // 【启动优先展开】`enumerateActions` 的产出顺序是 PLAY_CARD → ATTACK → EVOLVE →
  // ACTIVATE → END_TURN，而 DFS 是「按序展开、预算用完就 `aborted` 提前 return」。
  // 于是节点预算（nodeCap）总被前面的出牌/攻击首步吃光，排在最后的 ACTIVATE
  // **一次都没被展开过**——实测 nodeCap=3000 时随机抓一个「物证可选」局面，
  // `exact=false` 且 ACTIVATE 在候选表里根本不存在。这不是叶值给分不够的问题，
  // 而是可达性问题：动作枚举里有、搜索里没有。
  // 护符启动数量极少（≤ 场上护符数），挪到最前几乎不占预算，却能保证一定被扫到。
  // 用稳定排序，其余首步的展开顺序不变 ⇒ 原有去重/剪枝语义不动。
  const orderedKids = topKids
    .slice()
    .sort((x, y) => (x.a?.type === 'ACTIVATE' ? 0 : 1) - (y.a?.type === 'ACTIVATE' ? 0 : 1));
  for (let ki = 0; ki < orderedKids.length; ki += 1) {
    const { a, ns, kind, cost } = orderedKids[ki];
    if (topClearing && cfg.prune && kind === 'draw' && topMinClear !== Infinity) {
      const room = topPp - topMinClear - cost;
      if (room < 0) {
        pruned += 1;
        continue;
      }
    }
    if (cfg.prune && kind === 'draw' && cfg.drawCap <= 0) {
      pruned += 1;
      continue;
    }
    const idx = topIndex.get(actionKey(a)) ?? null;
    // 顶层首步读 `state.me.counters.combo + 1`：回合中第 2/3 步重搜时起点连击已 > 0，
    // 第 3 张门槛牌在这里就能直接触发 gateFire。
    const gTop = gateInc(a, (Number(state?.me?.counters?.combo) || 0) + 1);
    if (seen) {
      const h = `${idx}#${gTop}#${hashState(ns, cfg)}`;
      if (seen.has(h)) {
        deduped += 1;
        continue;
      }
      seen.add(h);
    }
    topCount += 1;
    // 首步预算：`perFirstCap > 0` 时给本首步一份独立预算，让每个首步都至少被完整
    // 扫一遍；扫完后若还有剩余总预算，后续首步继续共享。`perFirstCap === 0` 时
    // `budget` 恒为 `cfg.nodeCap`，与旧路径逐位一致。
    if (perFirstCap > 0) {
      const remainingKids = orderedKids.length - ki;
      const leftover = Math.max(0, cfg.nodeCap - nodes);
      const mine = Math.max(perFirstCap, Math.floor(leftover / remainingKids));
      budget = nodes + mine;
      aborted = false;   // 上一步的 abort 不传染到本首步
      walk(ns, 1, [a], kind === 'draw' ? 1 : 0, idx, gTop);
      if (aborted) anyTrunc = true;
      continue;
    }
    walk(ns, 1, [a], kind === 'draw' ? 1 : 0, idx, gTop);
    if (aborted) break;
  }
  // END_TURN 本身作为一个候选（endTurnNoApply ⇒ 值 = 当前局面）
  // 视作 depth 0，同样受 `minStopDepth` 管辖：设 ≥1 时「这一回合什么都不打」不再是候选。
  const endVal = adjFn(state);
  ends += 1;
  if (trackClear) noteClear(state, [], endIdx >= 0 ? endIdx : null);
  pushTop(endVal, 0, state, [], endIdx >= 0 ? endIdx : null);
  notePerFirst(endVal, 0, state, [], endIdx >= 0 ? endIdx : null);
  notePerFirstFoe(state, 0, [], endIdx >= 0 ? endIdx : null);
  if (0 >= minStopDepth) {
    anyStop = true;
    stops += 1;
    const endFoeAtk = tieBreak === 'first' ? 0 : sumAtk(state?.opponent?.board);
    if (isBetter(endVal, 0, endFoeAtk)) {
      bestVal = endVal;
      bestIndex = endIdx >= 0 ? endIdx : null;
      bestMoves = [];
      bestDepth = 0;
      bestFoeAtk = tieBreak === 'first' ? sumAtk(state?.opponent?.board) : endFoeAtk;
    }
  } else if (endVal > shallowVal) {
    shallowVal = endVal;
    shallowIndex = endIdx >= 0 ? endIdx : null;
    shallowMoves = [];
  }

  // 兜底落地：一个够深的收手点都没有（本回合最多只能打一张）⇒ 退回浅层最优。
  if (!anyStop && shallowMoves !== null) {
    bestVal = shallowVal;
    bestIndex = shallowIndex;
    bestMoves = shallowMoves;
  }


  return {
    index: bestIndex,
    value: bestVal,
    moves: bestMoves ?? [],
    nodes,
    depth: deepest,
    ends,
    // 实际参与竞争的收手候选数。`ends - stops` = 被 minStopDepth 挡掉的浅层收手点。
    stops,
    minStopDepth,
    stopOnlyLeaf,
    tieBreak,
    // 选中终局面的敌方残留场攻（`'first'` 时为最后更新最优时的真实值）。
    stopFoeAtk: bestFoeAtk,
    stopDepth: bestDepth,
    // 诊断用（`cfg.topK>0` 才有）：叶值最高的 K 个收手候选，降序，元素 `{v, depth}`。
    ...(topK > 0 ? { topVals } : {}),
    // 诊断用（`cfg.perFirst=1` 才有）：Map<顶层首步下标, {v, depth, st, moves}>。
    // `-1` 键 = 顶层 END_TURN（不该出现时说明 endIdx<0）。
    ...(perFirst ? { perFirst: perFirstBest } : {}),
    // 诊断用（`cfg.perFirstMinFoe=1` 才有）：Map<顶层首步下标, {fa, depth, st, moves}>，
    // 每组「可达的最小敌方残留场攻」。这是用户「能解场」这条验收的**唯一硬证据**：
    // 与上面的 `perFirst`（Φ 最优）不同，它不受 Φ 偏好影响。
    ...(perFirstMin ? { perFirstMin } : {}),
    pruned,
    deduped,
    exact: perFirstCap > 0 ? !anyTrunc : !aborted,
    top: topCount,
    ms: Date.now() - t0,
    // trackClear=1 才有意义：本回合可达的**最小**敌方残留场攻，Infinity 表示枚举被截断。
    clearAtk: trackClear && clearMoves ? clearAtk : null,
    clearMoves: trackClear ? clearMoves : null,
    clearIndex: trackClear ? clearIndex : null,
    // 「最小残留档」里的最高叶值。与 `value`（全局最优叶值）相减即「为别的东西多留场攻」的代价。
    clearBest: trackClear ? clearBest : null,
    // 条件罚项这次有没有真的开（默认恒 true ⇒ 老调用方看到的语义不变）。
    penaltyGateOn,
    // 门控依据：回合起点的场攻差（threatAtk - myBoardAtk）。
    threatGap: (Number(threatRoot.threatAtk) || 0) - (Number(threatRoot.myBoardAtk) || 0),
  };
}
