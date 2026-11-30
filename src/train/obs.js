// 观测编码器：把 `readState()` 的 GameState + `enumerateActions()` 的合法动作表
// 压成定长 Float32 段（布局见 schema.js）。
//
// 三条硬约束，写在这里免得后人改错：
//   1. **不越权读隐藏信息**。对手 hand 在投影里恒为 null，这里只编码张数；
//      对手牌库只编码张数。任何「顺手把对手手牌也编进去」的改动都会让训练
//      学到现实中拿不到的信息，评估阶段一上真人就崩——而且训练曲线会好看得多，
//      属于自己骗自己。
//   2. **不分配新数组**。每步要编 2000 多个数，如果每次都 new 一个数组，
//      GC 会把吞吐拉回去（docs/performance.md：GC 已占 2.8%）。
//      所以全部写进调用方给的预分配缓冲。
//   3. **归一化分母是常数，不是本步最大值**。按 max 归一化会让同一个数值
//      在不同局面下含义不同，网络无从学起。

import {
  G_DIM,
  HAND_SLOTS,
  HAND_DIM,
  UNIT_SLOTS,
  UNIT_DIM,
  AMULET_SLOTS,
  CAND_SLOTS,
  CAND_DIM,
  CAND_OFFSET,
  NORM,
  OBS_DIM,
  ACTION_TYPES,
} from './schema.js';

/** 关键词/授权名的中英别名。卡库 keywords 是中文，grants 是英文 key，两边都要认。 */
const TAG_ALIAS = {
  guard: ['guard', '守护'],
  rush: ['rush', '突进'],
  storm: ['storm', '疾走'],
  drain: ['drain', '吸血'],
  ward: ['ward', '抗性'],
  stealth: ['stealth', '潜行'],
  ignoreGuard: ['ignoreGuard'],
  bane: ['bane', '必杀'],
};

const hasTag = (u, tag) => {
  const names = TAG_ALIAS[tag];
  const grants = u.grants;
  const kws = u.keywords;
  for (let i = 0; i < names.length; i += 1) {
    const n = names[i];
    if (grants && grants.indexOf(n) >= 0) return 1;
    if (kws && kws.indexOf(n) >= 0) return 1;
  }
  return 0;
};

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const div = (v, d) => num(v) / d;

/**
 * 建 cardId → 序号表。
 *
 * 序号只是**类别 id**，不表意：Python 侧把它当 embedding 下标用。
 * 按 id 升序定序号是为了跨进程可复现（Map 插入序依赖加载顺序，不可靠）。
 */
export function buildCardIndex(cards) {
  const ids = [...new Set((cards ?? []).map((c) => String(c.id)))].sort();
  const map = new Map();
  for (let i = 0; i < ids.length; i += 1) map.set(ids[i], i + 1); // 0 留给「无」
  return map;
}

const cardIdxOf = (map, cardId) => map.get(String(cardId)) ?? 0;

/** 编码全局标量段（写满 G_DIM 个数）。 */
function encodeGlobal(st, out, o) {
  const me = st.me;
  const op = st.opponent;
  const c = me.counters ?? {};
  out[o + 0] = div(st.turn, NORM.turn);
  out[o + 1] = st.mySeat === 'second' ? 1 : 0;
  out[o + 2] = div(me.resource, NORM.resource);
  out[o + 3] = div(me.maxResource, NORM.resource);
  out[o + 4] = div(me.epRemaining, 3);
  out[o + 5] = div(me.sepRemaining, 2);
  out[o + 6] = div(me.health, NORM.health);
  out[o + 7] = div(op.health, NORM.health);
  out[o + 8] = div(me.maxHealth, NORM.health);
  out[o + 9] = div(op.maxHealth, NORM.health);
  out[o + 10] = div(me.deckCount, NORM.count);
  out[o + 11] = div(op.deckCount, NORM.count);
  out[o + 12] = div(me.handCount, NORM.hand);
  out[o + 13] = div(op.handCount, NORM.hand);
  out[o + 14] = div(me.board.length, UNIT_SLOTS);
  out[o + 15] = div(op.board.length, UNIT_SLOTS);
  out[o + 16] = div(me.amulets?.length ?? 0, AMULET_SLOTS);
  out[o + 17] = div(op.amulets?.length ?? 0, AMULET_SLOTS);
  out[o + 18] = div(me.fatigue, 5);
  out[o + 19] = div(op.fatigue, 5);
  // 连击 / 魔力增幅：不同规则集里键名不同，按最常见的几个探。
  out[o + 20] = div(c.combo ?? c.chain ?? c['连击'], 10);
  out[o + 21] = div(c.spellcast ?? c.spellCast ?? c['魔力增幅'], 10);
  out[o + 22] = me.attackedThisTurn ? 1 : 0;
  out[o + 23] = me.evolvedThisTurn ? 1 : 0;
  // 后攻补偿「透支 PP」（ruleset.extraPp）。四位分开编码而不是只给一个「还剩几次」：
  //   pending   —— 当前那 1 点已到账但还没被花掉，回合结束时会被收回（决定「现在必须花掉」）
  //   available —— 手上还有一把钥匙，可以在此刻启用（决定「能不能点这个动作」）
  //   usedThisTurn —— 本回合已经启用过，不许再来一次
  //   usesLeft  —— 这局还剩几次真正可花的额度（一局 2 次，用尽后整局无此机制）
  // 只编码我方：对手侧投影是 null（隐藏信息），退化成 0。
  // 先攻方虽然也有 extraPp 侧状态，但投影里 total 为 0（它根本不能透支），
  // 于是 usesLeft 位自然落在 0——「这条机制对我不存在」不需要编码端再判一次座位。
  const x = me.extraPp ?? null;
  out[o + 24] = x && x.pending === true ? 1 : 0;
  out[o + 25] = x && x.available === true ? 1 : 0;
  out[o + 26] = x && x.usedThisTurn === true ? 1 : 0;
  out[o + 27] = x ? div(Math.max(0, (x.total ?? 0) - (x.uses ?? 0)), 2) : 0;
}

/** 编码一方的手牌槽。`hand` 为 null（对手）时整段清零，只留 handCount 已在全局段。 */
function encodeHand(hand, out, o, cardIdx) {
  const n = hand ? Math.min(hand.length, HAND_SLOTS) : 0;
  for (let i = 0; i < HAND_SLOTS; i += 1) {
    const b = o + i * HAND_DIM;
    if (i >= n) {
      for (let k = 0; k < HAND_DIM; k += 1) out[b + k] = 0;
      continue;
    }
    const c = hand[i];
    const kws = c.keywords ?? [];
    out[b + 0] = div(cardIdxOf(cardIdx, c.cardId), NORM.cardId);
    out[b + 1] = div(c.cost, NORM.resource);
    out[b + 2] = div(c.attack, NORM.resource);
    out[b + 3] = div(c.health, NORM.unitStat);
    out[b + 4] = c.type === 'follower' || c.type === 'minion' ? 1 : 0;
    out[b + 5] = c.type === 'spell' ? 1 : 0;
    out[b + 6] = c.type === 'amulet' ? 1 : 0;
    // 三种打出模式是否存在：走 keywords（中文），与 legality 的 playModesOf 同源。
    out[b + 7] = hasKw(kws, '爆能强化');
    out[b + 8] = hasKw(kws, '激奏');
    out[b + 9] = hasKw(kws, '结晶');
    out[b + 10] = div(kws.length, 4);
    out[b + 11] = c.fusedThisTurn ? 1 : 0;
  }
}

function hasKw(kws, name) {
  for (let i = 0; i < kws.length; i += 1) if (String(kws[i]).indexOf(name) >= 0) return 1;
  return 0;
}

/** 编码一方的随从/护符槽。 */
function encodeUnits(units, out, o, cardIdx) {
  const n = units ? Math.min(units.length, UNIT_SLOTS) : 0;
  for (let i = 0; i < UNIT_SLOTS; i += 1) {
    const b = o + i * UNIT_DIM;
    if (i >= n) {
      for (let k = 0; k < UNIT_DIM; k += 1) out[b + k] = 0;
      continue;
    }
    const u = units[i];
    const kws = u.keywords ?? [];
    out[b + 0] = div(cardIdxOf(cardIdx, u.cardId), NORM.cardId);
    out[b + 1] = div(u.attack, NORM.resource);
    out[b + 2] = div(u.health, NORM.unitStat);
    out[b + 3] = div(u.maxHealth ?? u.health, NORM.unitStat);
    out[b + 4] = u.evolved ? 1 : 0;
    out[b + 5] = u.canAttack ? 1 : 0;
    out[b + 6] = div(u.attacksRemaining ?? 1, 3);
    out[b + 7] = hasTag(u, 'guard');
    out[b + 8] = Math.max(hasTag(u, 'rush'), hasTag(u, 'storm'));
    out[b + 9] = hasTag(u, 'drain');
    out[b + 10] = hasTag(u, 'ward');
    out[b + 11] = hasTag(u, 'stealth');
    out[b + 12] = div(u.countdown, 6);
    out[b + 13] = u.cardType === 'amulet' ? 1 : 0;
    out[b + 14] = div(kws.length, 4);
    out[b + 15] = u.attackedThisTurn ? 1 : 0;
  }
}

/**
 * 编码候选动作段。
 *
 * 超出 CAND_SLOTS 的动作被**截断**——这会丢掉合法选择，所以调用方必须把
 * 截断次数记进诊断（vec_env 会做）。宁可看见计数，也不要静默少一半动作。
 * @returns {number} 实际写入的候选个数
 */
function encodeCands(state, actions, out, o, cardIdx) {
  const n = Math.min(actions.length, CAND_SLOTS);
  const hand = state.me.hand ?? [];
  const meBoard = state.me.board ?? [];
  const opBoard = state.opponent.board ?? [];
  for (let i = 0; i < n; i += 1) {
    const a = actions[i];
    const b = o + i * CAND_DIM;
    for (let k = 0; k < CAND_DIM; k += 1) out[b + k] = 0;
    const ti = ACTION_TYPES.indexOf(a.type);
    if (ti >= 0) out[b + CAND_OFFSET.type + ti] = 1;
    if (a.handIndex != null) out[b + CAND_OFFSET.handIndex] = div(a.handIndex, NORM.handIdx);
    if (a.attackerIndex != null) out[b + CAND_OFFSET.attackerIndex] = div(a.attackerIndex, NORM.unitIdx);
    if (a.amuletIndex != null) out[b + CAND_OFFSET.amuletIndex] = div(a.amuletIndex, NORM.amuletIdx);
    if (a.targetIndex != null) out[b + CAND_OFFSET.targetIndex] = div(a.targetIndex, NORM.unitIdx);
    if (a.targetKind === 'UNIT') out[b + CAND_OFFSET.targetKindUnit] = 1;
    if (a.targetKind === 'LEADER') out[b + CAND_OFFSET.targetKindLeader] = 1;
    if (a.cardId != null) out[b + CAND_OFFSET.cardId] = div(cardIdxOf(cardIdx, a.cardId), NORM.cardId);
    // 出牌类动作带上那张牌的标量：同一个 handIndex 在不同局面里是不同卡，
    // 只给下标网络要靠手牌槽去对齐，多绕一层还容易学不到。
    const hc = a.handIndex != null ? hand[a.handIndex] : null;
    if (hc) {
      out[b + CAND_OFFSET.cost] = div(hc.cost, NORM.resource);
      out[b + CAND_OFFSET.atk] = div(hc.attack, NORM.resource);
      out[b + CAND_OFFSET.health] = div(hc.health, NORM.unitStat);
    }
    // 攻击/进化的目标标量：目标是谁的随从决定这次交换的性价比。
    if (a.targetKind === 'UNIT') {
      const pool = a.targetZone === 'own' ? meBoard : opBoard;
      const tu = pool[a.targetIndex];
      if (tu) {
        out[b + CAND_OFFSET.atk] = div(tu.attack, NORM.resource);
        out[b + CAND_OFFSET.health] = div(tu.health, NORM.unitStat);
      }
    }
    if (a.playMode === 'accelerate') out[b + CAND_OFFSET.modeAccel] = 1;
    if (a.playMode === 'crystallize') out[b + CAND_OFFSET.modeCrystal] = 1;
    if (a.modeIndex !== undefined) {
      out[b + CAND_OFFSET.hasModeIndex] = 1;
      out[b + CAND_OFFSET.modeIndex] = div(a.modeIndex, 3);
    }
    if (a.boardIndex != null) out[b + CAND_OFFSET.boardIndex] = div(a.boardIndex, NORM.unitIdx);
    if (a.materialIndex != null) out[b + CAND_OFFSET.materialIndex] = div(a.materialIndex, NORM.handIdx);
    if (a.targetHandIndex != null) out[b + CAND_OFFSET.targetHandIndex] = div(a.targetHandIndex, NORM.handIdx);
    out[b + CAND_OFFSET.bias] = 1;
  }
  // 未用到的槽清零（保持「槽全 0」= 无效，mask 也置 0）
  for (let i = n; i < CAND_SLOTS; i += 1) {
    const b = o + i * CAND_DIM;
    for (let k = 0; k < CAND_DIM; k += 1) out[b + k] = 0;
  }
  return n;
}

/**
 * 一步的完整编码：state 段 + 候选段，写进同一块缓冲。
 *
 * 布局：`[0, OBS_DIM)` 是 state 段，`[OBS_DIM, OBS_DIM + CAND_SLOTS*CAND_DIM)` 是候选段。
 * 两块连在一起是为了 IPC 只发一次连续内存。
 * @param {Float32Array} buf 长度必须是 OBS_DIM + CAND_SLOTS*CAND_DIM
 * @returns {number} 候选个数
 */
export function encodeStep(state, actions, buf, cardIdx, maskOut) {
  encodeGlobal(state, buf, 0);
  encodeHand(state.me.hand ?? null, buf, G_DIM, cardIdx);
  // 对手手牌是 null（信息分级），整段清零
  encodeHand(null, buf, G_DIM + HAND_SLOTS * HAND_DIM, cardIdx);
  let o = G_DIM + 2 * HAND_SLOTS * HAND_DIM;
  encodeUnits(state.me.board, buf, o, cardIdx);
  o += UNIT_SLOTS * UNIT_DIM;
  encodeUnits(state.opponent.board, buf, o, cardIdx);
  o += UNIT_SLOTS * UNIT_DIM;
  encodeUnits(state.me.amulets, buf, o, cardIdx);
  o += AMULET_SLOTS * UNIT_DIM;
  encodeUnits(state.opponent.amulets, buf, o, cardIdx);
  o += AMULET_SLOTS * UNIT_DIM;

  const n = encodeCands(state, actions, buf, OBS_DIM, cardIdx);
  if (maskOut) {
    for (let i = 0; i < CAND_SLOTS; i += 1) maskOut[i] = i < n ? 1 : 0;
  }
  return n;
}
