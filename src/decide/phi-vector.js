// ΦVec：把「手写的局面势能 Φ」拆成**向量**，作为 V(s) 的输入起点。
//
// 为什么要这个文件（用户的设计）：
//   「然后是 Φ，除了基础的之外，再加上卡组特征…… 然后学出来 V(s')，输入从 Φ 的特征起步」
//
// 现状的浪费：V 的输入是 `encodeStep` 出来的 532 维原始 obs，里面**没有 Φ 的任何语义**
// （没有 boardValue、没有「土之印值多少分」这种已经被手工标定过的知识）。
// 而实测 Φ 在早期局面上的排序能力比 V 强（AUC 0.5667 vs 0.5380），
// 说明这部分知识是 V 自己从 raw 里学不出来的。所以不是「V 取代 Φ」，是「V 吃 Φ」。
//
// 设计约束（两条，都是为了不制造隐性漂移）：
//
//   1. **分项必须与 `positionValue` 同源。** 权重表从 `weightsOf(opts)` 取、场面定价
//      调 `boardValue`、手牌项调 `handValue`/`boostHandValue`，一个数字都不在本文件里重抄。
//      本文件只负责「拆开累加」这一步，并在 `phiVectorCheck()` 里断言
//      `A 段之和 === positionValue()`。这条断言挂在测试里，不成立就说明有人改了一处忘另一处。
//
//   2. **本函数不改任何既有行为。** 它只是一个纯读取器：不写 state、不回给决策层。
//      既有基线（A0~A6）走的是 `positionValue`，与这里是否被调用无关。
//
// 维度约定见 `PHI_VECTOR_NAMES`，改顺序 = 改 checkpoint 语义，必须同步加版本号。
//
// == R3e 变更（版本仍为 1，向后兼容）==
// `x.facePotential` / `x.lethalLine` 过去只在传 `opts.actions` 时才有值，而部署用的
// pairwise 采集器没传 ⇒ 这两维在 7802 条训练数据里**非零率 0.0%**，等于白占两维，
// 斩杀死活完全没进 V 的视野。现在不传 actions 时改用 `leaderFaceDamage(state)` 求
// 保守下界（同源判据、不含法术直伤），于是两条路径都有值。
// 不升版本的理由：旧表在这两维上的权重本来就是 0（训练时恒 0 ⇒ 梯度恒 0），
// 新值乘 0 仍是 0，**旧 checkpoint 的分数逐位不变**；要吃到新信号必须重训。

import { boardValue, handValue, boostHandValue, weightsOf } from './heuristic.js';
// 只为 D 段的「key 牌现在打不打得出来」取**实际要付的费**（见下方 x.keyReady）。
// dynamic.js 只 import effects.js，与本文件无循环依赖。
import { effectiveCost } from '../core/dynamic.js';
import { effectsOf } from '../core/effects.js';

/**
 * 分项表。改这个数组等于改 V 的输入语义 ⇒ `PHI_VECTOR_VERSION` 必须一起改，
 * 否则旧 checkpoint 会被新顺序静默喂错位置。
 */
export const PHI_VECTOR_NAMES = [
  // ---- A 段：与 Φ 完全同源的加权分项（7）。A 段求和 === positionValue（非终局） ----
  'w.myBoard', // boardValue(我方活着的随从) * unitWeight
  'w.oppBoard', // boardValue(对方活着的随从) * unitWeight * oppUnitDiscount
  'w.oppHp', // oppHp * faceDamage
  'w.myHp', // myHp * selfDamage
  'w.sigil', // (我方土印 - 对方土印 * oppUnitDiscount) * sigilWeight，sigilWeight=0 时恒 0
  'w.hand', // handValue(我方手牌) * handWeight，handWeight=0 时恒 0
  'w.boost', // 魔力增幅计数 × boostWeight，boostWeight=0 时恒 0
  // ---- B 段：**未加权**的原始场面量（14）。
  //      加权分项是「已经有人替网络拍过板」的版本；原始量让网络有机会推翻那个板。
  //      两者同时给，是因为没法预先知道哪个更好——这是 R2 要量的东西之一。
  'x.myHp',
  'x.oppHp',
  'x.myBoardAtk',
  'x.myBoardHp',
  'x.oppBoardAtk',
  'x.oppBoardHp',
  'x.myBoardCount',
  'x.oppBoardCount',
  'x.myHandCount',
  'x.oppHandCount',
  'x.myDeckCount',
  'x.oppDeckCount',
  'x.myAmuletCount',
  'x.oppAmuletCount',
  // ---- C 段：资源与节奏（6）。Φ 完全没有这些量，但「第几回合」决定了
  //      「8 费奇美拉还能不能等到」这类问题，A 段表达不了。
  'x.turn',
  'x.myResource',
  'x.maxResource',
  'x.epRemaining', // 普通进化点余额
  'x.sepRemaining', // 超进化点余额
  'x.earthRiteFired', // 【土之秘术】已发动次数
  // ---- D 段：卡组制胜条件（5） ----
  'x.mySigil', // 我方土印原始数（不加权），制胜手段的直接观测量
  'x.oppSigil',
  // 卡组 key 牌在手张数（由 `opts.keyCards` 指定；不传则恒 0，等价于这两维不存在）。
  // 这是**卡组特征**而不是通用价值：土法的制胜手段是 8 费劫焰奇美拉，
  // 「手上还剩几张」直接决定这条路通不通，而 A/B/C 段全是从场面推的，看不见它。
  //
  // 这两维原本是 `x.facePotential` / `x.lethalLine`（本回合至多打多少脸 / 距斩杀多远）。
  // R3e 实测它们在「按回合结束局面打分」这个口径下**结构性恒 0**，不是接线 bug：
  // rollout 是贪心的（攻击得分高会先打完），回合末还留着 canAttack 的随从几乎都是
  // rush，而 rush 按规则不打脸（`canHitLeader` 全程为 0）；对方有活 guard 的样本只占
  // 5%，排除守护也救不回来。既然口径就是「回合结束后」，这个量在架构里没有位置。
  'x.keyInHand',
  // 其中「真正打得出来」的张数（cost <= 当前 maxResource）。
  // 8 费奇美拉在第 6 回合手上和第 8 回合手上含义完全不同，光数在手张数会丢掉这个差别。
  'x.keyReady',
  // +1 我赢 / -1 我输 / 0 未终局。终局时 A 段的加权和不再等于 positionValue
  // （后者会早退返回 ±lethal），所以这一维是给网络区分「正常的低分」和「已经输了」用的。
  'x.terminal',
  // ---- E 段：末尾追加 4 维（旧 32 维 V 表由 loadPhiModel 自动末尾补 0，逐位等价零回归）----
  'x.oppMaxHp', // 对手主战者生命值上限（愚者琳库露削上限主轴核心观测量）
  'x.myEmblemCount', // 我方活跃纹章数（琳库露/审讯/拉拉/安娜等永久引擎）
  'x.handSpellboostSum', // 我方手牌总魔力增幅层数（小憩/萨米/余韵/坦忒拉/阿罗蓄力）
  'x.myBigDrawHeld', // 我方手牌保留的大过牌弹药数（小憩/萨米/余韵/转变），刻画洗前留牌 vs 洗后倾泻节拍
  // ---- F 段：末尾追加 8 维（先后手与额外 PP、对手进化点与纹章、双方有效守护数）----
  'x.isSecond', // 我方是否后手（1=后手, 0=先手）
  'x.extraPpAvail', // 后手额外 PP 本回合是否可启用（0/1）
  'x.extraPpLeft', // 后手额外 PP 剩余可用次数（先手恒 0，后手 0..2）
  'x.oppEpRemaining', // 对手剩余普通进化点
  'x.oppSepRemaining', // 对手剩余超进化点
  'x.oppEmblemCount', // 对手活跃纹章加权数（同 x.myEmblemCount 口径）
  'x.myGuardCount', // 我方场上有效【守护】随从数（不含潜行遮蔽）
  'x.oppGuardCount', // 对手场上有效【守护】随从数（不含潜行遮蔽）
  // ---- G 段：对手 7 职业 One-Hot（7 维，零维护）----
  'x.oppClsElf',
  'x.oppClsRoyal',
  'x.oppClsWitch',
  'x.oppClsDragon',
  'x.oppClsNightmare',
  'x.oppClsBishop',
  'x.oppClsNemesis',
  // ---- H 段：全 7 职业原生核心资源与公开状态（9 维）----
  'x.myShadow',
  'x.myCollab',
  'x.myEvolvedTotal',
  'x.myCombo',
  'x.myArtifactTypes',
  'x.myAttackedFace',
  'x.myEvidenceStack',
  'x.myLastWordsCount',
  'x.myStormHandCount',
  // ---- I 段：全触发点兼容（入场曲/进化/超进/谢幕曲/爆能）手牌与纹章语义桶（6 维）----
  'x.myCheapHandCount',
  'x.myCoreEmblemInHand',
  'x.myEvoEngineInHand',
  'x.mySevoCoreInHand',
  'x.myHighImpactInHand',
  'x.myPermEmblemCount',
  // v5 schema for Rust checkpoint validation. Values are computed by cardbot-core.
  'x.myTimedOffense',
  'x.myTimedResources',
  'x.myEventOffense',
  'x.myEventResources',
  'x.myLastWordsOffense',
  'x.myLastWordsResources',
  'x.oppTimedOffense',
  'x.oppEventOffense',
  'x.oppEmblemResources',
  'x.myMaxUnitAtk',
  'x.myMaxUnitHp',
  'x.oppMaxUnitAtk',
  'x.oppMaxUnitHp',
  'x.mySuperEvoOnBoard',
  'x.oppSuperEvoOnBoard',
  'x.myMinAmuletCd',
  'x.oppMinAmuletCd',
  'x.oppAmuletCd1Count',
  'x.myHandStatBuffSum',
  'x.myStormHandAtk',
  'x.myDeckBuffCount',
  'x.myPlayableNextTurnCount',
  'x.oppShadow',
  'x.oppEvolvedTotal',
  'x.oppEvidenceStack',
  'x.oppHiddenLethalProb',
  'x.oppExpectedBurst',
];

export const PHI_VECTOR_DIM = PHI_VECTOR_NAMES.length;
export const PHI_VECTOR_VERSION = 5;

const IDX = Object.fromEntries(PHI_VECTOR_NAMES.map((n, i) => [n, i]));

/** A 段的 7 个索引，`phiVectorCheck` 与导出的求和都靠它，不写字面量。 */
const A_SECTION = PHI_VECTOR_NAMES.map((n, i) => (n.startsWith('w.') ? i : -1)).filter((i) => i >= 0);

const aliveBoard = (p) => {
  const b = Array.isArray(p?.board) ? p.board : [];
  return b.filter((u) => (u?.health ?? 0) > 0);
};

const sumAtk = (b) => b.reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const sumHp = (b) => b.reduce((s, u) => s + (Number(u?.health) || 0), 0);

/** 土印总数 = Σ `amulets[].stack`。普通护符没有 stack ⇒ 计 0（与 positionValue 同口径）。 */
function sigilCount(p) {
  const list = Array.isArray(p?.amulets) ? p.amulets : [];
  let s = 0;
  for (const u of list) s += Math.max(0, Number(u?.stack) || 0);
  return s;
}

/** 活跃纹章加权数（消耗型审讯记 0.25，避免兑现回 EP 时倒扣整枚纹章分）。 */
function emblemScore(p) {
  let embVal = 0;
  for (const e of Array.isArray(p?.emblems) ? p.emblems : []) {
    if (!e || e.expired) continue;
    embVal += String(e.name ?? '').includes('审讯') ? 0.25 : 1;
  }
  return embVal;
}

function valueHasNonemptyKey(v, targetKey) {
  if (!v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some((x) => valueHasNonemptyKey(x, targetKey));
  if (Object.prototype.hasOwnProperty.call(v, targetKey)) {
    const sub = v[targetKey];
    if (sub != null && sub !== false) {
      if (Array.isArray(sub) ? sub.length > 0 : typeof sub === 'object' ? Object.keys(sub).length > 0 : true) {
        return true;
      }
    }
  }
  return Object.values(v).some((child) => valueHasNonemptyKey(child, targetKey));
}

/** 有效【守护】随从数（同时持有潜行或威慑时守护不生效）。 */
function guardCount(board) {
  let cnt = 0;
  for (const u of board) {
    const g = Array.isArray(u?.grants) ? u.grants : [];
    if (g.includes('guard') && !g.includes('stealth') && !g.includes('ward')) cnt += 1;
  }
  return cnt;
}

/**
 * 把状态编码成 ΦVec。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {{weights?: object, handWeight?: number, keyCards?: Array<string|number>}} [opts]
 *   `weights` 与 `handWeight` 的语义与 `positionValue` **完全一致**（直接透传），
 *   所以 `phiVector(s, o)` 和 `positionValue(s, o)` 永远在同一张尺度上。
 *   `keyCards` 可选：该卡组 key 牌的 cardId 列表，决定 D 段两维（`x.keyInHand` /
 *   `x.keyReady`）是否有值。不传则两维恒 0。
 * @returns {Float32Array} 长度 `PHI_VECTOR_DIM`；调用方负责拷贝（不共享缓冲，每次新建）
 */
export function phiVector(state, opts = {}) {
  const W = weightsOf(opts);
  const me = state?.me ?? {};
  const opp = state?.opponent ?? {};
  const out = new Float32Array(PHI_VECTOR_DIM);

  const myBoard = aliveBoard(me);
  const oppBoard = aliveBoard(opp);
  const oppHp = Number(opp.health) || 0;
  const myHp = Number(me.health) || 0;

  // ---- A 段：逐项照抄 positionValue 的累加式 ----
  const bMe = boardValue(myBoard, opts);
  const bOpp = boardValue(oppBoard, opts);
  out[IDX['w.myBoard']] = bMe * W.unitWeight;
  out[IDX['w.oppBoard']] = bOpp * W.unitWeight * W.oppUnitDiscount;
  out[IDX['w.oppHp']] = oppHp * W.faceDamage;
  out[IDX['w.myHp']] = myHp * W.selfDamage;

  const sigilW = Number(W.sigilWeight ?? 0) || 0;
  if (sigilW !== 0) {
    out[IDX['w.sigil']] = (sigilCount(me) - sigilCount(opp) * W.oppUnitDiscount) * sigilW;
  }
  const handWeight = Number(opts?.handWeight ?? W.handWeight ?? 0) || 0;
  if (handWeight !== 0) {
    out[IDX['w.hand']] = handValue(me.hand, opts) * handWeight;
  }
  // boost 项在 positionValue 里是**无条件**加上的（不受 handWeight 影响），这里照搬。
  out[IDX['w.boost']] = boostHandValue(me.hand, opts);

  // ---- B 段 ----
  out[IDX['x.myHp']] = myHp;
  out[IDX['x.oppHp']] = oppHp;
  out[IDX['x.myBoardAtk']] = sumAtk(myBoard);
  out[IDX['x.myBoardHp']] = sumHp(myBoard);
  out[IDX['x.oppBoardAtk']] = sumAtk(oppBoard);
  out[IDX['x.oppBoardHp']] = sumHp(oppBoard);
  out[IDX['x.myBoardCount']] = myBoard.length;
  out[IDX['x.oppBoardCount']] = oppBoard.length;
  // 手牌数用 handCount（对方 hand 为 null，投影里只有计数）
  out[IDX['x.myHandCount']] = Number(me.handCount ?? (Array.isArray(me.hand) ? me.hand.length : 0)) || 0;
  out[IDX['x.oppHandCount']] = Number(opp.handCount ?? 0) || 0;
  out[IDX['x.myDeckCount']] = Number(me.deckCount ?? 0) || 0;
  out[IDX['x.oppDeckCount']] = Number(opp.deckCount ?? 0) || 0;
  out[IDX['x.myAmuletCount']] = Array.isArray(me.amulets) ? me.amulets.length : 0;
  out[IDX['x.oppAmuletCount']] = Array.isArray(opp.amulets) ? opp.amulets.length : 0;

  // ---- C 段 ----
  out[IDX['x.turn']] = Number(state?.turn) || 0;
  out[IDX['x.myResource']] = Number(me.resource) || 0;
  out[IDX['x.maxResource']] = Number(me.maxResource) || 0;
  out[IDX['x.epRemaining']] = Number(me.epRemaining) || 0;
  out[IDX['x.sepRemaining']] = Number(me.sepRemaining) || 0;
  out[IDX['x.earthRiteFired']] = Number(me.earthRiteFired) || 0;

  // ---- D 段：卡组制胜条件 ----
  out[IDX['x.mySigil']] = sigilCount(me);
  out[IDX['x.oppSigil']] = sigilCount(opp);
  // key 牌由卡组自带（deck 的 `phiKeyCards`），不传就整段跳过、两维留 0。
  // 这样默认行为与改造前逐位一致：旧表在这两维的权重本来就是 0，0 × 任何值 = 0。
  const keyCards = Array.isArray(opts?.keyCards) ? opts.keyCards : null;
  if (keyCards && keyCards.length) {
    const want = new Set(keyCards.map(String));
    const maxRes = Number(me.maxResource) || 0;
    const hand = Array.isArray(me.hand) ? me.hand : [];
    let inHand = 0;
    let ready = 0;
    for (const c of hand) {
      if (!c) continue;
      if (!want.has(String(c.cardId ?? c.id ?? ''))) continue;
      inHand += 1;
      // 「打不打得出来」必须用**实际要付的费**，不能用投影里的 `c.cost`：
      // 明越花·阿罗 的 `effects.cost` 是【魔力增幅】每点 −1，而引擎只把它记在
      // `counters.spellboost` 上、从不回写 `c.cost` ⇒ 过去 sb3 + maxResource 9 时
      // 明明能落地（实付 7），这里却按牌面 10 判成打不出，于是「单解已就绪」这件事
      // 在 V 的输入里完全不存在。`effectiveCost` 正是 legality 真正扣 PP 用的同一个函数，
      // 「投影里的 c.cost」「tempCostBase」这类半成品字段它也会一并算上。
      const raw = Number(c.cost ?? c.originalCost) || 0;
      const pay = effectiveCost(c, me, null);
      if ((Number.isFinite(pay) ? pay : raw) <= maxRes) ready += 1;
    }
    out[IDX['x.keyInHand']] = inHand;
    out[IDX['x.keyReady']] = ready;
  }

  out[IDX['x.terminal']] = oppHp <= 0 ? 1 : myHp <= 0 ? -1 : 0;

  // ---- E 段：4 维末尾追加特征 ----
  out[IDX['x.oppMaxHp']] = Number(opp.maxHealth ?? 20) || 0;
  out[IDX['x.myEmblemCount']] = emblemScore(me);
  let sbSum = 0;
  let bigDrawHeld = 0;
  for (const c of Array.isArray(me.hand) ? me.hand : []) {
    if (!c) continue;
    sbSum += Math.max(0, Number(c?.counters?.spellboost) || 0);
    const cid = Number(c.cardId ?? c.id);
    if (cid === 10833310 || cid === 10832110 || cid === 10532120 || cid === 10531310) {
      bigDrawHeld += 1;
    }
  }
  out[IDX['x.handSpellboostSum']] = sbSum;
  out[IDX['x.myBigDrawHeld']] = bigDrawHeld;

  // ---- F 段：先后手 / 额外 PP / 对手进化与纹章 / 双方守护 ----
  const isSecond = state?.mySeat === 'second' ? 1 : 0;
  const xp = me?.extraPp;
  const xpAvail = xp?.available === true ? 1 : 0;
  const xpTotal = Number(xp?.total ?? (isSecond ? 2 : 0)) || 0;
  const xpUses = Number(xp?.uses ?? 0) || 0;
  out[IDX['x.isSecond']] = isSecond;
  out[IDX['x.extraPpAvail']] = xpAvail;
  out[IDX['x.extraPpLeft']] = isSecond && xp ? Math.max(0, xpTotal - xpUses) : 0;
  out[IDX['x.oppEpRemaining']] = Number(opp.epRemaining) || 0;
  out[IDX['x.oppSepRemaining']] = Number(opp.sepRemaining) || 0;
  out[IDX['x.oppEmblemCount']] = emblemScore(opp);
  out[IDX['x.myGuardCount']] = guardCount(myBoard);
  out[IDX['x.oppGuardCount']] = guardCount(oppBoard);

  // ---- G 段：对手 7 职业 One-Hot ----
  const oppCls = String(opp.heroClass ?? opp.cls ?? '');
  const oppClasses = ['精灵', '皇家', '巫师', '龙', '梦魇', '主教', '复仇者'];
  const gNames = ['x.oppClsElf', 'x.oppClsRoyal', 'x.oppClsWitch', 'x.oppClsDragon', 'x.oppClsNightmare', 'x.oppClsBishop', 'x.oppClsNemesis'];
  for (let i = 0; i < oppClasses.length; i += 1) {
    if (oppCls.includes(oppClasses[i])) out[IDX[gNames[i]]] = 1;
  }

  // ---- H / I 段 ----
  const ctrs = me.counters && typeof me.counters === 'object' ? me.counters : {};
  out[IDX['x.myShadow']] = Number(ctrs.shadow) || 0;
  out[IDX['x.myCollab']] = Number(ctrs.collab) || 0;
  out[IDX['x.myEvolvedTotal']] = Number(ctrs.evolved) || 0;
  out[IDX['x.myCombo']] = Number(ctrs.combo) || 0;
  const enterLog = me.enterLog && typeof me.enterLog === 'object' ? Object.values(me.enterLog) : [];
  out[IDX['x.myArtifactTypes']] = enterLog.filter((tr) => Array.isArray(tr) && tr.includes('创造物')).length;
  out[IDX['x.myAttackedFace']] = me.attackedLeaderThisTurn ? 1 : 0;

  let evidenceStack = 0;
  let lastWordsCnt = 0;
  for (const u of myBoard) {
    if (!u.silenced && !u.noLastWords) {
      const kws = Array.isArray(u.keywords) ? u.keywords : [];
      const eff = effectsOf(u);
      if (kws.includes('谢幕曲') || (eff?.lastWords && eff.lastWords !== false)) lastWordsCnt += 1;
    }
  }
  for (const a of Array.isArray(me.amulets) ? me.amulets : []) {
    if (!a || a.expired || a.destroyed) continue;
    const tr = Array.isArray(a.tribe) ? a.tribe : [];
    const kws = Array.isArray(a.keywords) ? a.keywords : [];
    if (tr.includes('证据') || kws.includes('证据')) {
      evidenceStack += Math.max(1, Number(a.stack) || 1);
    }
    if (!a.silenced && !a.noLastWords) {
      const eff = effectsOf(a);
      if (kws.includes('谢幕曲') || (eff?.lastWords && eff.lastWords !== false)) lastWordsCnt += 1;
    }
  }
  let stormHand = 0;
  let cheapHand = 0;
  let coreEmbHand = 0;
  let evoEngHand = 0;
  let sevoCoreHand = 0;
  let highImpHand = 0;
  for (const c of Array.isArray(me.hand) ? me.hand : []) {
    if (!c) continue;
    const rawCost = Number(c.originalCost ?? c.cost) || 0;
    const pay = effectiveCost(c, me, null);
    if ((Number.isFinite(pay) ? pay : Number(c.cost) || 0) <= 1) cheapHand += 1;
    if (c.silenced) continue;
    const kws = Array.isArray(c.keywords) ? c.keywords : [];
    const tr = Array.isArray(c.tribe) ? c.tribe : [];
    const eff = effectsOf(c);
    if (kws.includes('疾驰')) stormHand += 1;
    if (tr.includes('证据') || kws.includes('证据')) evidenceStack += 1;
    const hasCoreEmb = rawCost >= 4 && valueHasNonemptyKey(eff, 'emblemGain');
    const hasEvo = Boolean(eff?.onEvolve);
    const hasSevo = Boolean(eff?.onSuperEvolve);
    const enhCost = Number(eff?.enhance?.cost) || 0;
    if (hasCoreEmb) coreEmbHand += 1;
    else {
      if (hasEvo) evoEngHand += 1;
      if (hasSevo) sevoCoreHand += 1;
      if ((rawCost >= 6 || enhCost >= 6) && !hasEvo && !hasSevo && (eff?.onPlay || eff?.lastWords || eff?.enhance)) {
        highImpHand += 1;
      }
    }
  }
  out[IDX['x.myEvidenceStack']] = evidenceStack;
  out[IDX['x.myLastWordsCount']] = lastWordsCnt;
  out[IDX['x.myStormHandCount']] = stormHand;
  out[IDX['x.myCheapHandCount']] = cheapHand;
  out[IDX['x.myCoreEmblemInHand']] = coreEmbHand;
  out[IDX['x.myEvoEngineInHand']] = evoEngHand;
  out[IDX['x.mySevoCoreInHand']] = sevoCoreHand;
  out[IDX['x.myHighImpactInHand']] = highImpHand;
  let permEmb = 0;
  for (const e of Array.isArray(me.emblems) ? me.emblems : []) {
    if (!e || e.expired || e.countdown != null) continue;
    if (!String(e.name ?? '').includes('审讯')) permEmb += 1;
  }
  out[IDX['x.myPermEmblemCount']] = permEmb;

  return out;
}

/**
 * A 段之和（带符号）。非终局时应当**逐位等于** `positionValue(state, opts)`。
 *
 * 单独导出是因为它是这个文件唯一的正确性锚点：一处加号抄错、一处漏了
 * `oppUnitDiscount`，都会立刻在这一项上炸出来，而不是等到训完 V 才发现。
 */
export function phiVectorScore(vec) {
  let s = 0;
  for (const i of A_SECTION) {
    const n = PHI_VECTOR_NAMES[i];
    // myBoard 是加项，其余四项（oppBoard/oppHp/myHp）是减项，sigil/hand/boost 是加项。
    s += n === 'w.myBoard' || n === 'w.sigil' || n === 'w.hand' || n === 'w.boost' ? vec[i] : -vec[i];
  }
  return s;
}

/** 末维索引等常量，给下游（Python 导出 / 消融）用，避免各处硬编码 30。 */
export const PHI_VECTOR_IDX = IDX;
