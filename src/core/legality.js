// 合法动作枚举 + 校验 + 本地浅模拟。
//
// 不变量 I2 的实现点：LLM 只能从 enumerateActions 的产物里选，非法动作在结构上不可能出现。
// 接真实引擎时，若引擎已提供合法动作列表，可让 adapter 直接给出，本文件只做二次校验。
//
// 方案 B：本文件不 import 任何具体游戏的模块。ruleset 由调用方（game-loop）注入，
// 动作类型、资源池名、进化回合门槛全部读自它。core 只认 grants 标记，不认关键词字面。

import { actionKey } from './types.js';
import { playCost, usesEnhance, activeEnhanceCost, effectiveCost, projectUnit, resetTurnCounters, bumpCounters, addCounter, fusionMaterialOk, initEarthSigil, playModesOf, playAsCard, summonHandCopyPool, gatePasses, unitGrantsFor } from './dynamic.js';
import { expandEffects, evolutionPhases, rememberEffects, effectsFor, effectsOf } from './effects.js';
import { damageUnit, applyDamageOps, revertTempBuffs, entrantMatches, expireMarkedDeaths, hurtLeader } from './damage.js';
import { applySummonOps } from './summon.js';
import { applyToHandOps } from './tohand.js';
import { simulateDrawCounts, fatigueDamageSum } from './draw.js';
import { tickEmblems, emblemStatics } from './emblem.js';
import { resolveUnfiredOps } from './unfired.js';
import { resolveRandomPickOps } from './randompick.js';
import { attackPolicyOf, cannotAttackAtAll, hasLastWords, turnEndHurtOf, SUPER_EVOLVE_IMMUNE, SUPER_EVOLVE_ATTACK_DAMAGE } from './states.js';

// 回归对照口（只给 bench A/B 用）：=1 时进化这一下不带模式分支，
// 退回「EVOLVE 恒取第 0 支」的旧形状。默认关，不影响生产。
const EVOLVE_MODES_DISABLED = process.env.SVBW_NO_EVOLVE_MODES === '1';

/**
 * 进化时重放入场曲的卡（数据里 `onEvolve`/`onSuperEvolve` 带 `replayOnPlay`）如果入场曲带
 * 【模式】，进化这一下**同样要选分支**。少了这一维，`expandEffects` 会按「不传 modeIndex
 * 取第 0 支」处理，虫风花进化就只能加 2 张妖精，永远选不到「回复自己 2 点能量点」。
 * 判定与分支表都读 `effectsFor(cardId)`：进化时阶段用的就是本体面（见 evolutionPhases）。
 * 不重放入场曲的卡返回 `[undefined]`，候选形状与改动前逐位一致。
 */
function evolveReplayModes(cardId, mode) {
  const fx = effectsFor(cardId);
  const replay = mode === 'super'
    ? (fx?.onSuperEvolve?.replayOnPlay === true || fx?.onEvolve?.replayOnPlay === true)
    : fx?.onEvolve?.replayOnPlay === true;
  if (!replay) return [undefined];
  return modeSelectionsOf({ cardId });
}

/**
 * 浅模拟里的抽牌：只推算数量与疲劳伤害，不落卡。
 *
 * 浅模拟看不到牌库内容（project 只透出 deckCount），所以不能凭数量假造手牌——
 * 那样枚举层会多出一堆打不出的假动作。抽牌的真实收益由评分层单独补偿，
 * 详见 core/draw.js 头部。
 *
 * 已知偏差：因此「抽到费用为奇/偶数的卡牌时…」（雾卷花·茎白纹章）这一支在浅模拟里
 * **不结算**——不知道抽到什么，就不知道往哪边召唤。真引擎在 drawCard 里用
 * settleDrawTriggers 结算（core/summon.js 的 collapseRandomSummons 负责随机择一）。
 * 方向上属于低估自身收益，可接受；等 project 能透出牌库费用分布时再补。
 */
function simToHand(player, ops, ruleset, opts) {
  if (!player || !Array.isArray(player.hand)) return [];
  const added = applyToHandOps(player.hand, ops, ruleset, opts);
  player.handCount = player.hand.length;
  return added;
}

function simDraw(side, ops, ruleset, opts = {}) {
  if (!Array.isArray(ops) || ops.length === 0) return;
  // self 传 side 自己：动态张数（`draw.countSpec`）靠它读计数器（【连击】等）。
  // 漏传不会报错，只会让浅模拟把「抽 X 张」算成 1 张，AI 于是低估自己的手牌与疲劳。
  const r = simulateDrawCounts(side.deckCount, side.hand?.length ?? 0, ops, ruleset, {
    self: side,
    ...(opts.spent ? { spent: opts.spent } : {}),
  });
  // 牌库张数**必须**跟着扣：手牌内容仍然不假造（抽到什么不可见），但如果不扣 deckCount，
  // 「启动：抽 1 张」这类动作在浅模拟里就等于什么都没发生——枚举层看到的只有「付费用 +
  // 护符消失/变灰」，于是 A7 把启动物证算成纯亏，整局一次都不会启动（STATUS §8.25）。
  // 只动计数不动手牌：`enumerateActions` 因此不会凭空多出可打出的牌。
  if (r.drawn > 0) {
    const deck = Number(side.deckCount);
    if (Number.isFinite(deck)) side.deckCount = Math.max(0, deck - r.drawn);
  }
  if (r.fatigue > 0) {
    side.health -= fatigueDamageSum(side.fatigue ?? 0, r.fatigue);
    side.fatigue = (side.fatigue ?? 0) + r.fatigue;
  }
}

/** 场面标记判定。grants 是 adapter 依据 ruleset 关键词映射填好的『 */
const has = (u, g) =>
  (Array.isArray(u?.grants) && u.grants.includes(g)) ||
  // tempGrants：带时限的授予（「对手的回合结束前，使其获得…」）。判定只看「此刻有没有」，
  // 到期用 revertTempBuffs 在持有者回合结束时清空，所以这里与 grants 一视同仁。
  (Array.isArray(u?.tempGrants) && u.tempGrants.includes(g));

/**
 * 浅模拟里的【谢幕曲】（`effects.lastWords`）。
 *
 * 上 adapter 的 resolveLastWords 同一条语义，但受浅模拟的信息限制，
 *   - 不落抽到的卡，只算疲劳（同 simDraw）；
 *   - 对手手牌在 project 里是 null，检索类效果对对手只可能跳过。
 *
 * 为什么必须补：谢幕曲是卡组覆盖数最大的缺口， 8 套卡组 222 套次），而它的
 * 典型收益是「解场 / 打脸 / 抽牌」。评分若只看见随从死亡，就会把「换掉对方的
 * 谢幕曲随从」当成纯赚——实际上等于替对手触发一次效果。
 *
 * 死者阵营作为 `self` 传入：谢幕曲回血回的是死者自己的主战者，写反了不会报错，
 * 只会让对手的谢幕曲给我方回血。深度上限与 adapter 一致，防幽冥中尉式自召唤。
 */
function simLastWords(me, opp, deaths, ruleset, depth = 0) {
  if (!deaths || depth >= 2) return;
  // 「自己的随从受到伤害且没被破坏时」：不 adapter 同一套——受伤者归哪边就扫哪边。
  simSettleDamagedWatchers(me, opp, deaths.damaged, ruleset);
  const groups = [
    { self: opp, foe: me, dead: deaths.foeDeaths ?? [] },
    { self: me, foe: opp, dead: deaths.selfDeaths ?? [] },
  ];
  for (const grp of groups) {
    for (const u of grp.dead) {
      // 被「消失」的单位不进墓地，谢幕曲也就不该响。
      if (u.vanished) continue;
      const ops = expandEffects(effectsOf(u), { phase: 'onDeath' });
      // 同 adapter：授予型谢幕曲（「召唤1个与本随从同名的随从」）不在卡库正文里，
      // 补成一条普通 summon 才能和真实谢幕曲共用下面的召唤结算。
      if (u.deathSummonSelf) ops.push({ op: 'summon', count: 1, ...u.deathSummonSelf });
      if (ops.length === 0) continue;
      const lwSpent = new Set();
      const sub = applyDamageOps(grp.self, grp.foe, ops, null, ruleset, { ctx: { spent: lwSpent } });
      const lwCtx = { self: grp.self, selfUnit: u, foe: grp.foe, spent: lwSpent };
      applySummonOps(grp.self, ops, ruleset, () => `sim-lw-${depth}-${grp.self.board.length}-${u.cardId}`, lwCtx);
      simToHand(grp.self, ops, ruleset, lwCtx);
      simDraw(grp.self, ops, ruleset, lwCtx);
      simLastWords(me, opp, sub, ruleset, depth + 1);
    }
  }
  // 自指形态（「本卡牌在战场上消失时」，11003210 理想国·涅格尔赫亚）：触发者就是刚消失
  // 的那张卡本身，两侧都要结算，而且没有「若为自己的回合」限定——与下面监听器广播的
  // 判据刻意不同。浅模拟不下沉死亡（当前正文只有回复类），与 adapter 同一取舍。
  for (const grp of groups) {
    for (const u of grp.dead) {
      if (!u || u.vanished !== true) continue;
      const ops = expandEffects(effectsOf(u), { phase: 'onVanish', who: 'self' });
      if (ops.length === 0) continue;
      const voSpent = new Set();
      applyDamageOps(grp.self, grp.foe, ops, null, ruleset, { ctx: { spent: voSpent } });
      const voCtx = { self: grp.self, selfUnit: u, foe: grp.foe, spent: voSpent };
      applySummonOps(grp.self, ops, ruleset, () => `sim-vo-${depth}-${grp.self.board.length}-${u.cardId}`, voCtx);
      simToHand(grp.self, ops, ruleset, voCtx);
      simDraw(grp.self, ops, ruleset, voCtx);
    }
  }
  // 「自己的卡牌在战场上消失时，若为自己的回合，则…」：浅模拟永远在模拟**我方**的回合，
  // 所以只有 `me` 侧的卡消失才满足「若为自己的回合」——`opp` 侧的卡在我方回合消失
  // 不触发它自己的监听器。与 adapter 的 g.activePlayer 判据同义。
  // 放在谢幕曲之后：消失的卡不进墓地，两者互补而非重叠。
  for (const u of deaths.selfDeaths ?? []) {
    if (!u || u.vanished !== true) continue;
    simSweepWatchers(me, opp, 'onVanish', ['ally'], null, ruleset);
  }
}

/**
 * 浅模拟侧的监听器广播（「自己的其他随从进入战场时，…」「自己使用法术时，…」）。
 *
 * 上 adapter/mock-game.js 的 sweepWatchers 同规则。浅模拟也必须走这一步：
 * 「清宵玉兔 + 法术」这类收益完全落在监听器上，少了它，评分会把这张卡
 * 当成白板，选择就会系统性避开它——不是漏算一点收益，而是选错动作。
 *
 * 上 adapter 的三条纪律完全一致：跳过入场者自己、监听者的「本随从」是监听者自己。
 * 每轮重新确认监听者还在场上。
 */
function simSweepWatchers(owner, foe, phaseKey, buckets, entrant, ruleset, extra = null) {
  const snapshot = [...(owner.board ?? []), ...(owner.amulets ?? []), ...(owner.emblems ?? [])];
  // 「自己的每回合中可触发 次」在浅模拟里的近似：只在**本次投影**内去重。
  // 浅模拟不维护跨动作历史（它连牌库顺序都看不到），跨回合复位本就无从判断；
  // 护 fired 写进 state 反而会让一次投影之后永久失效——那比去重不了更错。
  const firedNow = new Set();

  // 「入场前不存在、入场后才获得」的纹章不该回头对本次入场生效。愚者（10534110）是在
  // 自己的【入场曲】里才拿到纹章的，而本文件把 onUnitEnter 广播放在入场曲之后，不做这层
  // 过滤就会让它自己刚拿到的纹章立刻 -2，N 张愚者算成 20-2N；官方时序是 20-2(N-1)。
  // onlyEmblems 是「入场前就已在纹章区」的引用集合，不在其中的纹章本次不参与。
  const onlyEmblems = extra?.onlyEmblems instanceof Set ? extra.onlyEmblems : null;
  const emblemZone = owner.emblems ?? [];
  for (const w of snapshot) {
    if (w === entrant) continue;
    if (onlyEmblems && emblemZone.includes(w) && !onlyEmblems.has(w)) continue;
    const once = effectsOf(w)?.oncePerTurn === true;
    if (once && (firedNow.has(w) || w.simFired?.[phaseKey] === true)) continue;
    for (const who of buckets) {
      const alive =
        (owner.board ?? []).includes(w) ||
        (owner.amulets ?? []).includes(w) ||
        (owner.emblems ?? []).includes(w);
      if (!alive) break;
      const ops = expandEffects(effectsOf(w), { phase: phaseKey, who });
      if (ops.length === 0) continue;
      // 上 adapter 同一套入场者过滤（entrantMatches 单一真相）：
      // 本批全被 when 挡掉时不算触发过。
      const usable = ops.filter((o) => {
        if (!o.when) return true;
        if (!entrantMatches(o.when, entrant ?? null, ruleset)) return false;
        if (o.when.attackLeader != null) return o.when.attackLeader === (extra?.attackLeader === true);
        return true;
      });
      if (usable.length === 0) continue;
      // 召唤段交给 core/summon.js，其余交给 core/damage.js——与 adapter 同一套切段规则。
      simSettleWatcherOps(owner, foe, w, usable, entrant, ruleset);
      if (once) {
        firedNow.add(w);
        // 写入浅模拟拷贝实例的 simFired，防止同一回合枚举第 2/3 次 ACTIVATE 时重复白嫖
        // 「每回合限1次」纹章（如迷歌侦探·诺茵华薇儿回 1 PP）。
        w.simFired = { ...(w.simFired ?? {}), [phaseKey]: true };
      }
    }
  }
}

/** 浅模拟手牌被动（effects.handActive）：让手牌减费（无聊顾问 onAllyActivate、饕餮魔咒 onEarthRite）
 *  在 A7 回合末枚举里可见，与 mock-game.js 的 applyHandPassives 同源对齐。 */
function simApplyHandPassives(owner, foe, phase, entrant, ruleset) {
  const hand = owner?.hand;
  if (!Array.isArray(hand) || hand.length === 0) return;
  for (let i = 0; i < hand.length; i += 1) {
    const hc = hand[i];
    if (!hc || typeof hc !== 'object') continue;
    const ha = effectsOf(hc)?.handActive?.[phase];
    if (!ha || typeof ha !== 'object') continue;
    if (ha.when && !entrantMatches(ha.when, entrant ?? null, ruleset)) continue;
    let nextHc = null;
    if (ha.swapStats === true) {
      const atk = Number(hc.attack) || 0;
      const hlt = Number(hc.health) || 0;
      nextHc = { ...(nextHc ?? hc), attack: hlt, health: atk };
    }
    const ba = Number(ha.attackBuff ?? 0);
    const bh = Number(ha.healthBuff ?? 0);
    if (ba || bh) {
      const cur = nextHc ?? hc;
      nextHc = { ...cur, attack: (Number(cur.attack) || 0) + ba, health: (Number(cur.health) || 0) + bh };
    }
    const c = ha.cost;
    if (c && typeof c === 'object') {
      const cur = nextHc ?? hc;
      const now = Number(cur.cost) || 0;
      const setTo = Number(c.set);
      const delta = Number(c.delta);
      let next = null;
      if (Number.isFinite(setTo)) next = Math.max(0, setTo);
      else if (Number.isFinite(delta) && delta !== 0) next = Math.max(0, now + delta);
      if (next !== null && next !== now) {
        nextHc = { ...cur, cost: next };
      }
    }
    if (nextHc) hand[i] = nextHc;
  }
}

/**
 * 监听器 ops 的分段结算（不 adapter 的 settleWatcherOps 同规则）。
 *
 * 【召唤】不是 applyDamageOps 的能力，整段丢进去会被静默吞掉；按出现顺序切段，
 * 才不会把「先召唤再伤害」的顺序反过来。
 */
function simSettleWatcherOps(owner, foe, w, ops, entrant, ruleset) {
  ops = resolveUnfiredOps(ops, w);
  const optIn = { entrant: entrant ?? null };
  const summoned = [];
  let seg = [];
  const flush = () => {
    if (seg.length === 0) return;
    const deaths = applyDamageOps(owner, foe, seg, w, ruleset, optIn);
    simLastWords(owner, foe, deaths, ruleset);
    seg = [];
  };
  for (const op of ops) {
    // 【加入手牌】不是 applyDamageOps 的能力（纹章嘉尔缪就走这条）。
    // 手牌变身走同一个落地函数，混进伤害段会被当成无目标 op 丢掉。
    if (op.op === 'toHand' || op.op === 'transformHand') {
      flush();
      simToHand(owner, [op], ruleset, { self: owner, selfUnit: w, foe });
      continue;
    }
    if (op.op !== 'summon') {
      seg.push(op);
      continue;
    }
    flush();
    summoned.push(
      ...applySummonOps(owner, [op], ruleset, () => `sim-w-${owner.board.length}-${summoned.length}`, { foe }),
    );
  }
  flush();
  for (const u of summoned) {
    if (u.cardType === 'amulet') continue;
    simFireUnitEnter(owner, foe, u, ruleset);
  }
}

/**
 * 「自己的随从受到伤害且没被破坏时」：受伤单位归哪一边，就由哪一边的监听器响应。
 * 挨打的可能是对手的随从，所以不能像 simFireUnitEnter 那样一次扫两边。
 */
function simSettleDamagedWatchers(me, opp, damaged, ruleset) {
  if (!Array.isArray(damaged) || damaged.length === 0) return;
  for (const u of damaged) {
    if (!u || (Number(u.health) || 0) <= 0) continue;
    const own = (me.board ?? []).includes(u);
    simSweepWatchers(own ? me : opp, own ? opp : me, 'onDamaged', ['allyOther', 'ally'], u, ruleset);
  }
}

/** 随从进入战场：通知双方战场上的监听器（不 adapter 的 fireUnitEnter 同源）。 */
function simFireUnitEnter(me, opp, entrant, ruleset, extra = null) {
  simSweepWatchers(me, opp, 'onUnitEnter', ['allyOther', 'ally'], entrant, ruleset, extra);
  simSweepWatchers(opp, me, 'onUnitEnter', ['enemy'], entrant, ruleset, extra);
}

/**
 * 随从被 *使用**（从手牌打出）：通知双方「自己使用随从时，…」的监听器。
 * 召唤与【瞬念召唤】不算「使用」，所以与 onUnitEnter 必须分开两个时点。
 */
function simFirePlayMinion(me, opp, entrant, ruleset) {
  simSweepWatchers(me, opp, 'onPlayMinion', ['allyOther', 'ally'], entrant, ruleset);
  simSweepWatchers(opp, me, 'onPlayMinion', ['enemy'], entrant, ruleset);
}

/** 随从宣布攻击：通知双方战场上的监听器（不 adapter 的 fireAttackWatchers 同源）。 */
function simFireAttackWatchers(me, opp, attacker, ruleset, attackLeader = null) {
  const extra = { attackLeader };
  simSweepWatchers(me, opp, 'onAttack', ['allyOther', 'ally'], attacker, ruleset, extra);
  simSweepWatchers(opp, me, 'onAttack', ['enemy'], attacker, ruleset, extra);
}

/**
 * structuredClone 走通用反射，每个候选动作都要把整棵对象图过一遍。
 *
 * 这里只复制「模拟过程中会被写」的容器，其余（字符串、卡牌定义引用）共享只读，
 *   - PlayerState 本身、hand 数组（splice 掉打出的牌）、board 数组
 *   - 每个 Unit 对象（attack/health/canAttack/evolved 都就地改）
 *   - Unit.grants（applyGrantOp 会 push）、counters（bumpCounters 会写键）
 *
 * ⚠️ 纪律：以后若在结算链里新增「就地修改某个嵌套字段」的写法：
 * 必须同时在这里给它一份副本，否则会穿透回真实状态。
 */
function forkForSim(s) {
  return { ...s, me: forkSide(s.me), opponent: forkSide(s.opponent) };
}

/** 单侧拷贝。抽成模块级函数：以前写成内部闭包，每次 fork 都要新建一个函数对象。 */
function forkSide(p) {
  return {
    ...p,
    // 手牌对象本身也会被就地写：FUSION 在卡上打融合印记（fused / fusedThisTurn），
    // bumpCounters 会就地累加 c.counters.spellboost，applyHandKeyword 会改 keywords。
    // 必须深拷贝 c.counters 与 c.keywords，否则 A7 枚举树跨分支共享同一 counters 引用，
    // 导致手牌魔力增幅被跨分支反复累加至 50+，整棵搜索树产生严重幻觉（0费阿罗/20增幅拉缇卡）。
    hand: p.hand ? p.hand.map((c) => ({
      ...c,
      ...(c?.counters ? { counters: { ...c.counters } } : {}),
      ...(Array.isArray(c?.keywords) ? { keywords: c.keywords.slice() } : {}),
    })) : p.hand,
    // tempGrants 也要显式切片：进化授予的【突进】挂在它上面（见下方 EVOLVE 分支），
    // 而 `{...u}` 只会共享同一个数组引用——fork 出来的分支一旦 push 就穿透回真实状态。
    board: p.board.map((u) => ({
      ...u,
      grants: (u.grants ?? []).slice(),
      tempGrants: (u.tempGrants ?? []).slice(),
      ...(u?.counters ? { counters: { ...u.counters } } : {}),
    })),
    // 护符区同样要浅拷贝：ACTIVATE 会写 hasActivatedThisTurn、自毁会 splice。
    amulets: (p.amulets ?? []).map((u) => ({
      ...u,
      grants: (u.grants ?? []).slice(),
      tempGrants: (u.tempGrants ?? []).slice(),
      ...(u?.counters ? { counters: { ...u.counters } } : {}),
    })),
    // 纹章区：倒计数与 unfired 进度要就地维护，不拷贝会穿透回真实状态。
    emblems: (p.emblems ?? []).map((e) => ({
      ...e,
      ...(Array.isArray(e?.unfired) ? { unfired: e.unfired.slice() } : {}),
    })),
    counters: p.counters ? { ...p.counters } : p.counters,
    // 本回合启动过的护符类型：浅拷贝会让数组引用穿透回真实状态。
    // 目前写入方都是整数组赋值（不会 push），但一旦有人改成 push 就会静默污染，
    // 所以在这里显式切片，把风险挡住。
    activatedTribesThisTurn: Array.isArray(p.activatedTribesThisTurn)
      ? p.activatedTribesThisTurn.slice()
      : p.activatedTribesThisTurn,
    // 公开桌面历史：本局入场随从「卡名 → 种族数组」，供 enterTribeDistinct 门槛查询且隔离分支写入。
    enterLog: p.enterLog
      ? Object.fromEntries(Object.entries(p.enterLog).map(([k, v]) => [k, Array.isArray(v) ? [...v] : []]))
      : undefined,
  };
}

/**
 * 对手场上可被攻击的单位索引。
 *   - 存在守护（guard）时，只能攻击守护
 *   - 否则排除威慑（ward）与潜行（stealth）——它们无法被主动指定
 */
function attackableIndices(board, attacker) {
  // 攻击限制状态只封住「随从」这一维时，可选随从集合为空（「无法攻击随从」）。
  // 旧口径的 cannotAttack 场 states.js 里等价于两维皆封，这里一并落到空集。
  if (!attackPolicyOf(attacker).followers) return [];
  // 守护单位若同时带【潜行】，它既不可被主动指定，也不构成「必须先打守护」的约束
  // ——潜行是隐身状态，不参与守护。旧口径把这种单位直接塞进 guards 返回，导致枚举
  // 产出「攻击 过度守护者·莉欧娜(guard|stealth)」，执行层再按 stealth 拒绝
  // （`target_untargetable`），整局被判负重开：vs39 实测 120 个有效局外另有 26/60 次。
  const guards = board
    .map((m, i) => (has(m, 'guard') && !has(m, 'stealth') ? i : -1))
    .filter((i) => i >= 0);
  // 「可以无视【守护】进行攻击」：守护不再限制选择，威慑 潜行照旧无法被指定。
  if (guards.length > 0 && !has(attacker, 'ignoreGuard')) return guards;
  return board.map((_, i) => i).filter((i) => !has(board[i], 'ward') && !has(board[i], 'stealth'));
}

/** 我方单位能否攻击主战者：突进类（rush 但无 canHitLeader）只能打单位。 */
export function canHitLeader(unit) {
  if (!unit.canAttack || unit.attack <= 0) return false;
  if (!attackPolicyOf(unit).leader) return false;
  if (unit.summonedThisTurn !== false && has(unit, 'rush') && !has(unit, 'canHitLeader')) return false;
  return true;
}

/** 该单位能否发起攻击（任意目标）。 */
// 「本回合已攻击」有**两个不同层级**的字段，别混：
//   · 单位级 `hasAttackedThisTurn`：真引擎在 rush 单位重算处用它
//     （adapter/mock-game.js L2264 `u.canAttack = !u.hasAttackedThisTurn`）；
//   · 玩家级 `attackedThisTurn`：真引擎宣告攻击时置 true、resolveTurnEnd 清 false，
//     `noAttackThisTurn` 门读它（dynamic.js L811），obs.js L103 也喂给策略网络。
// 浅模拟以前**两个都没维护**，于是同一个单位在搜索里能无限次攻击——实测外部重放里
// 「攻击[3]」被连续采用 14 次，叶值被虚推到 99.13（而搜索内部同一首步只有 -9.65）。
// 这个虚高会一视同仁地偏袒「多留攻击者」，正是它把「留场等回合末效果」压了下去。
// 单位级写 `hasAttackedThisTurn`（真名）以便继承真状态；`attackedThisTurn` 也一并挡。
// 限制「一回合一次」必须落在 **attacksLeft** 上，不能落在「本回合已攻击过」这个
// 语义标记上：真引擎的 spendAttack（adapter/mock-game.js L248）是
// `attacksLeft-- ; hasAttackedThisTurn=true ; canAttack = left > 0`，
// 「1回合可以攻击N次」的卡（贝尔铁佐 attackTimes:3）左值仍有余额，能继续打。
// 这里曾经写成 `hasAttackedThisTurn !== true` 的一刀切，把 N 次攻击的卡一起锁死，
// 冒烟测试「1回合可以攻击3次」当场变红 —— 修的是错的层。
const canAttackAnything = (unit) => unit.canAttack && unit.attack > 0;

/**
 * 本回合「能直接打主战者的攻击力总和」——斩杀线的硬判据。
 *
 * 与 `enumerateActions` 里逐条 ATTACK/LEADER 汇总**同源同序**：`canHitLeader` 已经
 * 处理召唤失调、攻击政策、突进不可打脸；守护沿用同一套 guard + ignoreGuard 规则。
 * 区别只是它不需要候选列表，所以能在 rollout 叶子上廉价调用（R3e 的 Φ 维要用）。
 *
 * 它是**下界**：不含法术直伤与【土之秘术】伤害。返回 0 只表示「随从打不到脸」，
 * 不等于「这个回合打不出伤害」。
 *
 * @param {import('./types.js').GameState} state
 * @returns {number}
 */
export function leaderFaceDamage(state) {
  const me = state?.me ?? {};
  const opp = state?.opponent ?? {};
  const myBoard = Array.isArray(me.board) ? me.board : [];
  const oppBoard = Array.isArray(opp.board) ? opp.board : [];
  // 守护存在时只能攻击守护，除非某只打手带「可以无视【守护】进行攻击」。
  // 潜行单位不计入守护（与 `attackableIndices` 同口径）。
  const guarded = oppBoard.some((m) => (m?.health ?? 0) > 0 && has(m, 'guard') && !has(m, 'stealth'));
  if (guarded && !myBoard.some((u) => (u?.health ?? 0) > 0 && has(u, 'ignoreGuard'))) return 0;
  let face = 0;
  for (const u of myBoard) {
    if ((u?.health ?? 0) > 0 && canHitLeader(u)) {
      // 「1回合可以攻击N次」（贝尔铁佐 attackTimes:3 等）：斩杀线必须乘剩余次数，
      // 否则 3 次攻击只按 1 次攻击力计入，斩杀线被低估到 1/3，机器人永远看不到自己能斩。
      // 只剩 1 次的单位 times=1，与旧口径完全一致（无 attackTimes 的卡组逐位不变）。
      const times = Math.max(1, Number(u.attacksLeft ?? u.attacksPerTurn) || 1);
      face += (Number(u.attack) || 0) * times;
    }
  }
  return face;
}

/**
 * 消耗一次攻击机会（不 adapter/mock-game.js 的 spendAttack 同义）。
 * 「本回合已攻击过」是语义标记，「还能不能再攻击」看 attacksLeft——
 * 。 回合可以攻击N次」的卡 N>1，混成单个 canAttack=false 会少算斩杀。
 */
function spendAttack(unit) {
  const left = Math.max(0, (unit.attacksLeft ?? 1) - 1);
  unit.attacksLeft = left;
  unit.hasAttackedThisTurn = true;
  unit.canAttack = left > 0;
}

/**
 * 这张牌打出时可选的【模式】分支下标。
 *
 * 只在分支数 ≡ 2 时返回真实下标；否则返回 `[undefined]`，让动作保持原形状
 * （多一个恒为 0 的 modeIndex 字段只会污染去重键和日志）。
 * 分支是否已在卡库里提取出来完全由 effects 决定：提取器没抽出来的分支
 * 在这里不存在，因此不会出现「枚举了一个其实结算不了的模式」。
 */
function modeIndicesOf(card) {
  const modes = effectsOf(card)?.onPlay?.modes;
  if (!Array.isArray(modes) || modes.length < 2) return [undefined];
  // 空分支（提取器没抽出任何东西，比如依赖尚未建模的纹章）不枚举，
  // 多一个「打出去什么都不发生」的候选，评分器完全可能因费用模型误差选中它，
  // 等于白扔一张牌。分支下标本身不能重排——它要跟游戏 UI 的选项顺序对齐。
  const live = modes
    .map((_, i) => i)
    .filter((i) => {
      const m = modes[i];
      if (!m || typeof m !== 'object') return false;
      return Object.values(m).some((v) =>
        Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' && Object.keys(v).length > 0,
      );
    });
  return live.length ? live : [undefined];
}

/**
 * 【模式】的某个分支在此刻是否**有东西可结算**。
 *
 * 分支里的每条 op 都挂了门槛、而这些门槛一个都不成立时（最典型的例子：
 * 场上没有土之印却选了【土之秘术_2】的「全体2伤」分支），打出去只扣费、
 * 局面一动不动——这正是「刷空气」。这类分支不该进候选池。
 *
 * 只跳过「全部门槛都不成立」的分支：只要有一条 op 无条件、或任一条门槛成立，
 * 分支照常枚举。门槛判定本身有漏算风险，窄口径才不会误杀真能结算的分支。
 */
function modeBranchLive(mode, me, opp, ruleset) {
  if (!mode || typeof mode !== 'object') return true;
  let sawGate = false;
  let anyOk = false;
  for (const v of Object.values(mode)) {
    const list = Array.isArray(v) ? v : [];
    for (const op of list) {
      if (!op || typeof op !== 'object') continue;
      if (!op.gate) { anyOk = true; continue; }
      sawGate = true;
      if (gatePasses(op.gate, me, null, opp, { ruleset })) anyOk = true;
    }
  }
  return !sawGate || anyOk;
}

/** 一次【模式】选择（单选 `{modeIndex}` / 多选 `{modeIndexes}` / 无分支 undefined）是否可用。 */
function modeSelectionLive(sel, card, me, opp, ruleset) {
  // 仅供 A/B 复现：CARDBOT_NO_MODE_GATE=1 时退回「不按门槛过滤」的历史行为。
  if (typeof process !== 'undefined' && process.env?.CARDBOT_NO_MODE_GATE === '1') return true;
  if (sel === undefined) return true;
  const modes = effectsOf(card)?.onPlay?.modes;
  if (!Array.isArray(modes)) return true;
  const idxs = Array.isArray(sel.modeIndexes)
    ? sel.modeIndexes
    : (sel.modeIndex === undefined ? [] : [sel.modeIndex]);
  if (idxs.length === 0) return true;
  return idxs.every((i) => modeBranchLive(modes[i], me, opp, ruleset));
}

/** 组合数 C(n, k)。n 在这里最大是「模式」分支数（个位数），不担心性能【 */function binomial(n, k) {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i += 1) r = (r * (n - i)) / (i + 1);
  return Math.round(r);
}

/**
 * 所有「选 k 个」的下标组合（升序展开，字典序）。
 *
 * 生成的顺序固定（先固定低位、再动高位），组合的顺序不随调用次数变化——
 * 否则同一局面每次枚举出的候选编号会漂移，日志和回放都对不上。
 */
function combosOf(list, k) {
  const out = [];
  const walk = (start, acc) => {
    if (acc.length === k) {
      out.push(acc.slice());
      return;
    }
    for (let i = start; i < list.length; i += 1) {
      acc.push(list[i]);
      walk(i + 1, acc);
      acc.pop();
    }
  };
  walk(0, []);
  return out;
}

/**
 * 【模式】的**选择方案**列表：每一项是要塞进动作的选择（`{modeIndex}` 战
 * `{modeIndexes}`），无分支的卡返回 `[undefined]` 保持动作原形状。
 *
 * 单选（默认）：每个存活分支一个方案，与原实现完全一致。
 * 多选（卡面写「选择2个能力发动」，声明不 `modeCount: k`）：枚举 C(存活分支数  k)
 * 个组合。这是 *决策维度**，不能由引擎替玩家挑——选哪两个直接决定这张牌是解场。
 * 回血还是堆墓，「随机挑一对」等于把最容易出错的一步定死。
 */
function modeSelectionsOf(card, me = null) {
  const decl = effectsOf(card)?.onPlay;
  const single = modeIndicesOf(card);
  if (single.length === 1 && single[0] === undefined) return [undefined];
  const live = single;
  // 条件全选模式（如 10823310 相伴相随的日常：己方战场卡牌数 ≥ 2 时改为发动全部能力）
  const boardMin = Number(decl?.allWhen?.boardCardMin);
  if (me && Number.isFinite(boardMin) && boardMin > 0) {
    const onField = (Array.isArray(me.board) ? me.board.length : 0) + (Array.isArray(me.amulets) ? me.amulets.length : 0);
    if (onField >= boardMin) return [{ modeIndexes: live.slice() }];
  }
  const k = Number.isInteger(decl?.modeCount) ? decl.modeCount : 1;
  if (k <= 1) return live.map((modeIndex) => ({ modeIndex }));
  // 存活分支不够通 k 个时退回单选：卡面写着造 2 个，但提取器只抽出 1 支，
  // 这时候「只发动那 1 支」比「什么都不枚举」更接近真实（另一支还没建模）。
  if (k >= live.length) return [{ modeIndexes: live.slice() }];
  if (binomial(live.length, k) > 64) return live.map((modeIndex) => ({ modeIndex })); // 保险中
  return combosOf(live, k).map((modeIndexes) => ({ modeIndexes }));
}

/**
 * 可作为「能力指定目标」的对手单位索引。
 * 灵气（aura）与潜行（stealth）都不能被能力指定；威慑（ward）只挡攻击，能被指定。
 */
function selectableIndices(board) {
  return board.map((_, i) => i).filter((i) => !has(board[i], 'aura') && !has(board[i], 'stealth'));
}

/** 「指定目标」类效果可能落在哪几个区，按枚举顺序固定为 对手随从 → 对手主战者 → 自己随从 */
const CHOSEN_ZONE_ORDER = ['foe', 'foeLeader', 'own'];

/**
 * 把 target 词翻成取值区。
 *
 * 词表本身说明了两件事：这个词是不是「玩家指定」，以及它允许落在谁的场上。
 * `boardCardChosen` 是唯一敌我随从两边都合法的词；`enemyAnyChosen` 允许选敌方随从或敌方主战者。
 */
function zonesOfTarget(to, zones) {
  if (to === 'enemyFollowerChosen') zones.add('foe');
  else if (to === 'enemyAnyChosen') {
    zones.add('foe');
    zones.add('foeLeader');
  } else if (to === 'selfFollowerChosen') zones.add('own');
  else if (to === 'boardCardChosen') {
    zones.add('foe');
    zones.add('own');
  }
  return zones;
}

/** 从展开后的 op 列表里收集取值区（启动 入场曲共用）。 */
function zonesOfOps(ops) {
  const zones = new Set();
  for (const op of ops ?? []) zonesOfTarget(op?.to, zones);
  return zones;
}

/**
 * 这张随从 *进化时* 要不要玩家指定目标？只看 **transform 一族**。
 *
 * 为什么只挑这一族：伤害/破坏类 op 缺目标时 core/damage.js 会**自动降级**
 *（打它认为最优的那一个），所以「不带目标的 EVOLVE」照样能兑现；而
 * `applyTransformOp` 是「拿不到 chosenUnit 就整条不结算」（见 damage.js 注释
 * 「没指定目标就不变身」）。也就是说：不在这里把目标展开成候选，这条效果
 * 等于被静默吞掉——10534120 明越花·阿罗 就是这样一直变不出壮丽大神隼。
 *
 * 剩下的 48 张进化卡维持原来的降级口径：把它们的选目标也一起打开是**另一次改动**，
 * 会同时动到全部进化候选的规模，不能混在这一条修复里。
 *
 * 敌方与我方两侧都要留，但两侧的取舍方向相反（用户口径：
 * 「可以点对方大怪解场，也可以先下奇美拉再进化，把奇美拉变身。看场面大小」）：
 *   · 敌方：变身 = **解场**，但只在目标是「大怪」时成立。把敌方 2/2 变成 4/4
 *     【疾驰】是给对手送威胁，而评分层对敌方身材变化极迟钝（实测 2/2→4/4 与
 *     5/4→4/4 只差约 1 分，无法区分），所以按身材剪枝——只留变身会削弱的那些。
 *   · 我方：变身 = 用身材换【疾驰】，**大怪也可能划算**（奇美拉先打伤害、
 *     再变身拿 4 攻疾驰补脸），所以不做身材剪枝，只排除「点自己」。
 */
function transformBodyOf(ops) {
  let body = null;
  for (const op of ops) {
    if (op?.op !== 'transform') continue;
    const a = Number(op.attack);
    const h = Number(op.health);
    if (Number.isFinite(a) && Number.isFinite(h)) body = { attack: a, health: h };
  }
  return body;
}

function evolveTransformShape(cardId, mode) {
  // 默认**关闭**，`CARDBOT_EVO_TRANSFORM_TARGET=1` 打开。
  //
  // 功能本身已实现且规则正确（EVOLVE 能带目标、morphUnit 会按新关键词重算
  // `canAttack`，所以「变身为 4 攻疾驰」当回合就能打出去），但目前打开会**显著掉分**：
  // 对手不能变身的隔离口径（deck 50，16 seeds × 120 局配对）平均 −2.56 分，
  // 配对 t = −3.31（df=15, p≈0.005），12/16 seeds 变差；镜像口径因双方都能用，
  // 分差更大（82.99 → 69.02）。也就是说「点敌方大怪解场 / 变奇美拉拿疾驰」这套
  // 取舍现阶段 A4 的 Φ+V(s') 还算不准，不是引擎算错，而是估值还没学会。
  // 等 V(s') 把「身材换疾驰 / 换解场」这一项学进去之后再把默认打开。
  const off = { zones: new Set(), body: null };
  if (process.env.CARDBOT_EVO_TRANSFORM_TARGET !== '1') return off;
  const eff = effectsFor(cardId);
  if (!eff) return off;
  const zones = new Set();
  let body = null;
  for (const phase of evolutionPhases(eff, mode)) {
    const ops = expandEffects(eff, { phase });
    const sawTransform = ops.some((op) => op?.op === 'transform' || op?.op === 'transformRandom');
    if (!sawTransform) continue;
    for (const z of zonesOfOps(ops)) zones.add(z);
    body = transformBodyOf(ops) ?? body;
  }
  return { zones, body };
}

function evolveTransformZones(cardId, mode) {
  return evolveTransformShape(cardId, mode).zones;
}

// `grantDeathSummon`：「选择自己的1个随从，使其获得『【谢幕曲】召唤1个与本随从同名的随从』」
// （10953310 驱逐死神）——它也是一次**玩家指定**（to 用同一个词表），
// 漏在这里就等于让引擎替玩家挑一只，AI 永远不会主动挂给最值的那只。
const CHOSEN_FIELDS = ['damage', 'destroy', 'vanish', 'buff', 'grant', 'grantDeathSummon', 'transform', 'setHealth'];

/** 从一段 onPlay 形状的 *声明**里收集取值区（要覆盖 enhance 上 modes，故不展开 ops）。 */
function zonesOfDecl(decl, zones) {
  if (!decl || typeof decl !== 'object') return zones;
  for (const f of CHOSEN_FIELDS) {
    for (const d of [].concat(decl[f] ?? [])) zonesOfTarget(d?.to, zones);
  }
  return zones;
}

/**
 * 这张牌 *打出时 *需要玩家指定目标吗？可能落在哪些区，
 *
 * 必须把爆能段与各模式分支一起算：一张牌普通入场曲不选目标、爆能段选目标，
 * 那么「PP 够时打出去」同样是一次目标选择，漏掉它就等于让引擎替玩家挑。
 */
function playChosenZones(card) {
  const eff = effectsOf(card);
  const zones = new Set();
  zonesOfDecl(eff?.onPlay, zones);
  zonesOfDecl(eff?.enhance?.onPlay, zones);
  for (const m of [].concat(eff?.onPlay?.modes ?? [])) zonesOfDecl(m, zones);
  return zones;
}

/**
 * 把取值区展开成「可选目标」清单。
 *
 * 自己的随从不过滤灵气/潜行：这两个关键词挡的是**对手**的能力指定，
 * 对自己人没有限制，套用对手的过滤会把合法目标悄悄删掉。
 * 缺省区（'foe'）不写入 `targetZone`，动作形状与改动前完全一致。
 */
function targetChoicesOf(zones, me, opp) {
  const choices = [];
  for (const zone of CHOSEN_ZONE_ORDER) {
    if (!zones.has(zone)) continue;
    if (zone === 'foeLeader') {
      choices.push({ targetIndex: 0, targetZone: 'foeLeader' });
      continue;
    }
    const pool = (zone === 'own' ? me.board : opp.board) ?? [];
    const indices = zone === 'own' ? pool.map((_, i) => i) : selectableIndices(pool);
    for (const targetIndex of indices) {
      choices.push(zone === 'foe' ? { targetIndex } : { targetIndex, targetZone: zone });
    }
  }
  return choices;
}

/**
 * 融合材料是否合格。实现在 core/dynamic.js——真对局引擎（adapter/mock-game.js）
 * 也必须用同一份判定，否则候选里出现的融合和引擎认的融合会对不上。
 */

/**
 * 「从手牌/列表里挑一张」的候选（`summonHandCopy` 类效果）。
 *
 * 这同样是**决策维度**，而且比场上目标更容易被写死：同一个法术挑。  费创造物。
 * 还是挑。  费创造物」，召唤出来的复制完全不同。引擎原先一律自己挑最贵的那张
 * （core/dynamic.js 的 summonHandCopyPool 按费用降序），等于替玩家做了最关键的
 * 那一步——本函数把这个选择权交回枚举层。
 *
 * 判定口径必须与结算侧同源：池过滤（where）与排序都走 summonHandCopyPool，
 * 浅模拟只负责把手牌快照归一化成它要的条目形状。
 *
 * 手牌为空/无合格手牌时返回 []——退回不带 targetHandIndex 的动作，
 * 让引擎按默认口径挑（此时没有真正的选择，枚举层不该假造一个）。
 *
 * @returns {Array<{targetHandIndex:number}>}
 */
function handCopyChoicesOf(card, me) {
  // 只认 onPlay 上的声明：爆能段/模式分支里的手牌选择目前没有实例：
  // 与其写一条没被测过的路径，不如让它维持原状（引擎自选），
  // 等真出现这类卡再补——漏一个维度是已知偏差，编一个假维度是算错。
  const copies = [].concat(effectsOf(card)?.onPlay?.summonHandCopy ?? []);
  if (copies.length === 0) return [];
  const where = copies[0]?.where ?? {};
  const entries = (me.hand ?? []).map((c, handIndex) => ({
    handIndex,
    cost: Number(c?.cost ?? 0),
    tribe: c?.tribe,
    cls: c?.cls,
    // 随从判定读快照的 type：浅模拟不 import 具体游戏的类型表，
    // 计 'follower' 上 'minion' 两种写法（与 adapter 的 isFollower 口径一致）。
    follower: c?.type === 'follower' || c?.type === 'minion',
  }));
  return summonHandCopyPool(entries, where).map((e) => ({ targetHandIndex: e.handIndex }));
}

/**
 * 「选择自己的 1 张手牌，使其返回牌组」的候选（`returnHandToDeck` 类效果，
 * 例如 10811130 忧郁少女·莫埃尔）。
 *
 * 与 `summonHandCopy` 同族，但原先连维度都没有：adapter/mock-game.js 的
 * resolveReturnHandOps 一律用 `ctx.rng` 随机抽一张（那里写着「引擎不做策略优化」）。
 * 后果不是「稍差一点」——「把虹吸牌 / 高费关键牌塞回牌库换一手」这个动作
 * **根本无法表达**，评分器连选的机会都没有。同一个下标维度（targetHandIndex）
 * 已经在 schema/obs/types 里贯通，直接复用，动作形状对旧数据保持兼容。
 *
 * 只有「只返回 N 张」（N 为有限正整数）才构成选择维度：
 * 「使自己的所有手牌返回牌组」没有可挑的余地；手牌（含本体）不多于 N+1 张时
 * 同理——全都会被塞回去。两种情况都返回 []，让动作形状维持原样。
 *
 * @returns {Array<{targetHandIndex:number}>}
 */
function returnHandChoicesOf(card, me) {
  const decls = [].concat(effectsOf(card)?.onPlay?.returnHandToDeck ?? []);
  if (decls.length === 0) return [];
  let want = 0;
  for (const d of decls) {
    const n = Number(d?.count);
    if (Number.isFinite(n) && n > 0) want += Math.trunc(n);
  }
  if (want <= 0) return [];
  const hand = me.hand ?? [];
  // -1 是本体：打出后它就离手了，剩下的才是「可被塞回去的池子」。
  if (hand.length - 1 <= want) return [];
  return hand.map((_, handIndex) => ({ targetHandIndex: handIndex }));
}

/**
 * 「透支 PP」这个动作在这个规则集里叫什么名字。
 *
 * 名字由 ruleset.actionTypes 里声明 requiresExtraPp 的那一项给出，core 不硬编码：
 * 换一套规则集、换一个叫法，legality 不需要改一行。没有声明就返回 null ——
 * 此时该机制整体不产生候选（保守方向：宁可少一个动作，也不要造一个规则集不认的动作）。
 *
 * @returns {string|null}
 */
function extraPpActionType(ruleset) {
  const at = ruleset?.raw?.actionTypes;
  if (!at || typeof at !== 'object') return null;
  for (const [k, v] of Object.entries(at)) {
    if (k.startsWith('_')) continue;
    if (v && typeof v === 'object' && v.requiresExtraPp === true) return k;
  }
  return null;
}

/**
 * 枚举当前状态下我方的全部合法动作（未排序、未编号）。
 *
 * @param {import('./types.js').GameState} state
 * @param {object} ruleset  loadRuleset() 的产物。动作类型由它声明。
 * @returns {import('./types.js').Action[]}
 */
export function enumerateActions(state, ruleset) {
  if (!ruleset?.raw?.actionTypes) {
    throw new Error('enumerateActions 需要 ruleset：动作类型由规则集声明，core 不硬编码');
  }
  const me = state.me;
  const opp = state.opponent;
  const out = [];

  // 1. 打出卡牌
  // 场面上限是硬约束：漏掉它会让「场面已满时打出从者」被枚举成合法动作，
  // 于是 validateAction 放行、引擎拒绝，执行层就陷进「同一个动作反复失败」的死循环。
  // ， follower' 是 ruleset.cardTypes 声明的取值，不是本文件硬编码的游戏专名。）
  // 场地占用 = 随从 + 护符：两者共享同一个上限（护符不是「不占场地」的免费牌）。
  // 浅模拟把护符放在 me.amulets，若只数 me.board，「满场后再打护符」就会被判合法，
  // 者 adapter（mock-game.js：onField = board + amulets）会拒绝，两引擎的合法动作集当场分叉。
  const onField = me.board.length + (me.amulets?.length ?? 0);
  const boardFull = onField >= (ruleset.boardMax ?? Infinity);
  me.hand.forEach((card, handIndex) => {
    // 按「当前有效费用」判断，不能读卡面静态 cost：【魔力增幅时】能把费用一路降到 0，
    // 卡面写着高费的卡照样打得出去。
    // 用 playCost 而不是 effectiveCost：【爆能强化_N】触发时实付一 N，
    // 卡面 12 费、爆能 8 费而只有 8 PP 时这张牌确实打得出去。
    //
    // 【激奏_N】 【结晶_N】是**互斥的打出模式 *，不是同一手牌的附加项，
    // 付的钱不同、落场的东西不同（法术不进场 / 护符进场）、结算的内容也不同。
    // 所以每个模式各枚举一份动作，而不是把它们的费用折进 playCost。
    // 爆能强化不必走这条：它是强制的（见 dynamic.usesEnhance），没有第二个动作可选。
    for (const pm of playModesOf(card, me, ruleset)) {
      if (pm.cost > me.resource) continue;
      // 随从与护符都占场地；只有法术不留场，不受上限约束。
      // 判的是 *这个模式的落场类型 *：结晶打的是护符，场地满时它同样不能打。
      if (boardFull && (pm.cardType === 'follower' || pm.cardType === 'amulet')) continue;
      // 这个模式下实际生效的卡：类型与 effects 都已换成该模式的定义。
      // 目标枚举与分支枚举都必须读它，否则「普通打出要选目标、激奏是随机打」
      // 这类卡会枚举出对手根本不存在的选择。
      const asCard = playAsCard(card, pm.mode);
      const base = {
        type: 'PLAY_CARD',
        handIndex,
        cardId: card.cardId,
        // 落位：简化放在最右侧；真实引擎应按落位规则或让引擎决定
        boardIndex: pm.cardType === 'follower' ? me.board.length : undefined,
        // 普通模式不带这个字段：旧动作形状保持一字节不变，存档与日志仍可回放。
        ...(pm.mode === 'normal' ? {} : { playMode: pm.mode }),
      };
      // 「打哪个」本身是决策维度：同一个解场法术打 1/1 和打 5/5 是两种完全不同的打法。
      // 不枚举它，引擎只能用「打血最少的」替玩家决定，等于把最容易出错的那一步
      // 定死了。对手空场时法术拿不到合法目标，**该模式不可用**（见下方的 zones 判定）；
      // 随从/护符的入场曲没有目标则整段落空，但卡牌照常能打出。
      //
      // 【模式】同理且更硬：同一张牌的几个分支是**互斥**的，选哪个决定了这张牌
      // 是解场、是抽牌还是加buff。不枚举分支就等于替玩家提前砍掉一半可能性，
      // 而「先把所有可能性在本地过一遍」正是这套引擎的立身之本。
      // 无分支的卡走 modeIndex=undefined，动作形状与以前完全一致（向后兼容）。
      for (const sel of modeSelectionsOf(asCard, me)) {
        // 门槛全不成立的分支打出去只扣费不结算（见 modeBranchLive），不枚举。
        if (!modeSelectionLive(sel, asCard, me, opp, ruleset)) continue;
        const shaped = sel === undefined ? base : { ...base, ...sel };
        // 目标可能落在两个区：对手随从（「对对手的…」）与自己随从
        // （「选择自己战场上的 1 张卡」「选择战场上的 1 张卡使其变身」）。
        // 两边都枚举，才能让「变身打自己的残血随从还是打对手的大随从」留给评分器。
        const zones = playChosenZones(asCard);
        const choices = targetChoicesOf(zones, me, opp);
        // 卡面声明了取值区（「选择对手的战场上的1个随从」等），但此刻一个合法目标都没有。
        //
        // 这一条**只对法术生效**，因为随从/护符的这类目标写在【入场曲】里，而入场曲
        // 没有合法目标时**整段不结算、卡牌照样能打出**（真实规则）；把它们一起禁掉
        // 会让「对手空场时下 10112110 霜寒冰晶·艾琳」这种完全正常的出牌消失。
        // 法术不留场，主效果落空就是纯白扔一张牌+费用，真实规则里此时**不能使用**它。
        // 少了这一条，1 费单解会在对手空场时被当成空过打出去
        // （10131320 暴风破 在 t1 空场反复发生，正是这个漏洞）。
        //
        // 判 zones 而不是「choices 为空」：zones 为空说明这张牌本来就不取目标
        // （AOE / 抽牌 / 回血），那类法术空场照常可打，不能一起禁掉。
        const staysOnField = pm.cardType === 'follower' || pm.cardType === 'amulet';
        if (!staysOnField && zones.size > 0 && choices.length === 0) continue;
        // 「从手牌列表里挑一张」是与场上目标平行的第二个决策维度：
        // 挑哪张手牌，召唤出来的复制就完全不同（见 handCopyChoicesOf）。
        // 两个维度可以同时存在，所以走笛卡尔积；任一为空时退化成单维：
        // 两者都为空时动作形状与改动前完全一致（向后兼容）。
        // 同一维度的另一个来源：「选择自己的 1 张手牌，使其返回牌组」
        // （见 returnHandChoicesOf）。两者都写 targetHandIndex，但一张牌不会
        // 同时声明 summonHandCopy 与 returnHandToDeck，取其一即可。
        const copyChoices = handCopyChoicesOf(asCard, me);
        const handChoices = copyChoices.length > 0 ? copyChoices : returnHandChoicesOf(asCard, me);
        const shapes = choices.length === 0 ? [shaped] : choices.map((c) => ({ ...shaped, ...c }));
        if (handChoices.length === 0) {
          out.push(...shapes);
          continue;
        }
        for (const s of shapes) for (const hc of handChoices) out.push({ ...s, ...hc });
      }
    }
  });

  // 2. 融合：把另一张手牌融进手上带【融合】的卡。
  //
  // 三条硬约束都来自真实规则，
  //   1. 目标卡必须带【融合】（effects.fusion 存在）
  //   2. 材料必须符合卡面声明的类别（精灵职业 / 财宝 / 创造物 / 任意，
  //   3. 每张卡每回合只能融合一次
  // 材料**逐张**枚举：融掉哪张是决策，不是引擎该替玩家定的——
  // 「融掉召 2 个实验体的心醉」和「融掉不产实验体的琪可」是两件完全不同的事。
  me.hand.forEach((card, handIndex) => {
    const fus = effectsOf(card)?.fusion;
    if (!fus) return;
    if (Number(fus.cost ?? 0) > me.resource) return;
    if (card.fusedThisTurn === true) return;
    me.hand.forEach((mat, materialIndex) => {
      if (materialIndex === handIndex) return;
      if (!fusionMaterialOk(mat, fus.material)) return;
      out.push({ type: 'FUSION', handIndex, materialIndex, cardId: card.cardId });
    });
  });

  // 3. 启动：场上带【启动】的卡，付自己的费用换一次效果，每回合一次。
  // 「费用 【启动】」里的费用是额外代价，与卡的打出费用无关，欠费时不可启动。
  // 索引读护符区（amuletIndex）：护符不占随从索引，两类卡不能再共用 attackerIndex。
  (me.amulets ?? []).forEach((u, amuletIndex) => {
    const act = effectsOf(u)?.activate;
    if (!act) return;
    if (u.hasActivatedThisTurn === true) return;
    if (Number(act.cost ?? 0) > me.resource) return;
    const base = { type: 'ACTIVATE', amuletIndex, cardId: u.cardId };
    // 【启动】也常带「对对手的 1 个随从造成 N 点伤害」。不枚举目标的话，
    // 这类启动在模拟里永远落空，会被判成「白扔一张卡」而永远排在最后——
    // 等于把整类卡从对局里悄悄删掉。目标可指定性规则与打出法术完全一致。
    const choices = targetChoicesOf(zonesOfOps(expandEffects(effectsOf(u), { phase: 'onActivate' })), me, opp);
    // 没有可指定目标时效果落空，但启动本身仍合法（可以腾地方、触发离场）。
    if (choices.length === 0) {
      out.push(base);
      return;
    }
    // targetKind 保留 'UNIT'：ACTIVATE 的 targetIndex 从来只指随从，
    // 加区之后也只是多了 'own' 这一维，含义没有变成「随从或主战者」。
    for (const c of choices) out.push({ ...base, ...c, targetKind: 'UNIT' });
  });

  // 4. 单位攻击
  me.board.forEach((m, attackerIndex) => {
    if (!canAttackAnything(m)) return;
    const targets = attackableIndices(opp.board, m);
    for (const targetIndex of targets) {
      out.push({ type: 'ATTACK', attackerIndex, targetKind: 'UNIT', targetIndex });
    }
    // 守护封锁打脸；同时带【潜行】的守卫自己不可被指定，不构成封锁
    // （与 `leaderFaceDamage` / 结算层 `guard_blocks_leader` 同口径）。
    const leaderIsOpen =
      !opp.board.some((x) => has(x, 'guard') && !has(x, 'stealth')) || has(m, 'ignoreGuard');
    if (leaderIsOpen && canHitLeader(m)) {
      out.push({ type: 'ATTACK', attackerIndex, targetKind: 'LEADER' });
    }
  });

  // 5. 进化 / 超进化。门槛与点数余额全部来自 ruleset。
  const evo = ruleset.evolution;
  if (evo) {
    const seat = state.mySeat === 'second' ? 'second' : 'first';
    const turn = state.turn ?? 0;
    const normalOpen = turn >= (evo.evolve?.fromTurn?.[seat] ?? Infinity);
    const superOpen = turn >= (evo.superEvolve?.fromTurn?.[seat] ?? Infinity);
    const quotaLeft = !me.evolvedThisTurn;
    for (let i = 0; i < me.board.length; i += 1) {
      const u = me.board[i];
      if (u.evolved) continue; // 已变形过的单位不能再次变形
      const replayModeSels = (mode) => (EVOLVE_MODES_DISABLED ? [undefined] : evolveReplayModes(u.cardId, mode));
      // 进化时的目标选择：只有 transform 一族必须在这里展开（见 evolveTransformZones）。
      // 目标维与模式维做笛卡尔积；两者都为空时返回 [{}]，动作形状与改动前完全一致。
      const choicesOf = (mode) => {
        const { zones, body } = evolveTransformShape(u.cardId, mode);
        if (!zones.size) {
          const sels = replayModeSels(mode);
          return sels.length === 1 && sels[0] === undefined ? [{}] : sels;
        }
        // 排除「目标就是发动者自己」：卡面允许点自己，但实测这是纯亏——transform 会把
        // 进化后的身材整个覆盖掉（超进化 +2/+2 白给），还会让单位失去 keyCard 身份。
        // 用户给的连招口径是「点自己**一个随从**」（另一个）。
        // 敌方目标按身材剪枝：只在变身会**削弱**它时保留（点大怪解场）。敌方小怪变成
        // 4/4【疾驰】是给对手送威胁，而评分层对敌方身材变化不敏感，必须在枚举层剪掉。
        const ownSum = body ? body.attack + body.health : null;
        const sumOf = (t) => (Number(t?.attack) || 0) + (Number(t?.health) || 0);
        const choices = targetChoicesOf(zones, me, opp).filter((c) => {
          if (c.targetZone === 'own') {
            if (c.targetIndex === i) return false;
            // 我方只在「变身不亏身材」时保留。把 11/9 的奇美拉换成 4/4 通常净亏
            // （它下回合本来就能打 11 点），而这种「用身材换疾驰」的取舍评分层算不准，
            // 用户口径「看场面大小」正是要学的东西，先交给剪枝兜住下限。
            if (ownSum == null) return true;
            return sumOf(me.board?.[c.targetIndex]) <= ownSum;
          }
          const t = opp.board?.[c.targetIndex];
          return Boolean(t) && (ownSum == null || sumOf(t) > ownSum);
        });
        const tgt = choices.length ? choices : [{}];
        // 模式维为空时不复制动作：`[{}]` 原样返回，旧调用方的候选编号不漂移。
        const sels = replayModeSels(mode);
        if (sels.length === 1 && sels[0] === undefined) return tgt;
        const crossed = [];
        for (const t of tgt) for (const s of sels) crossed.push({ ...t, ...s });
        return crossed;
      };
      if (normalOpen && quotaLeft && (me.epRemaining ?? 0) > 0) {
        for (const c of choicesOf('normal')) out.push({ type: 'EVOLVE', attackerIndex: i, mode: 'normal', ...c });
      }
      if (superOpen && quotaLeft && (me.sepRemaining ?? 0) > 0) {
        for (const c of choicesOf('super')) out.push({ type: 'EVOLVE', attackerIndex: i, mode: 'super', ...c });
      }
    }
  }

  // 5.5 后攻补偿「透支 PP」。
  //
  // 这是一个**独立动作**，不是自动生效的被动：真实对局里 1077 次启用中有 728 次
  // 因为本回合没花掉而退还（docs/swb-rl-findings.md §1.1），也就是「什么时候启用」
  // 本身就是玩家的决策。自动启用等于把「先启用、后决定」这一步从决策空间里删掉，
  // 策略就永远学不到「留到关键回合再透支」。
  //
  // 动作类型名不在 core 硬编码：规则集在 actionTypes 里用 requiresExtraPp 声明它，
  // 这里只按声明取名字。「本规则集认可哪些动作原语」是规则集的事。
  const ppType = extraPpActionType(ruleset);
  const xp = ruleset.extraPp;
  if (ppType && xp && me.extraPp && state.mySeat === (xp.side ?? 'second')) {
    const x = me.extraPp;
    const total = Math.max(1, Math.trunc(Number(xp.totalUses ?? 1)));
    // 四个条件分别对应引擎的 _can_use_extra_pp：还有钥匙、没有悬着的透支、
    // 本回合没启用过、次数没用尽。任一不成立就不该出现候选——
    // 出现了会白白占掉一个候选槽（CAND_SLOTS 只有 64 个）。
    if (
      x.available === true &&
      x.pending !== true &&
      x.usedThisTurn !== true &&
      (Number(x.uses) || 0) < total
    ) {
      out.push({ type: ppType });
    }
  }

  // 6. 结束回合（永远是 ruleset 声明的那个 alwaysLegal 动作，必须存在）
  const endType =
    Object.entries(ruleset.raw.actionTypes).find(([k, v]) => !k.startsWith('_') && v.alwaysLegal)?.[0] ??
    'END_TURN';
  out.push({ type: endType });

  // 去重
  const seen = new Set();
  return out.filter((a) => {
    const k = actionKey(a);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * 校验单个动作是否合法。在执行前逐步重校验时调用（对应架构文档第 3 花 [7]）。
 * @returns {{ok: boolean, reason?: string}}
 */
export function validateAction(state, action, ruleset) {
  if (!action || typeof action !== 'object') return { ok: false, reason: 'malformed' };
  const legal = enumerateActions(state, ruleset);
  const k = actionKey(action);
  return legal.some((a) => actionKey(a) === k)
    ? { ok: true }
    : { ok: false, reason: 'illegal_stale_state' };
}

/**
 * 本地浅模拟：用于计算候选动作的净效果摘要。
 *
 * ⚠️ 这是近似。已结算：入场曲的攻防修正、有效费用、计数器、伤害、召唤
 * （伤害与真引擎同源，都走 core/effects.js + core/damage.js；召唤走 core/summon.js）。
 * 仍不结算：抽卡、赋予关键词、破坏、回复、光环、谢幕曲、任务后半句。
 * 它只服务于「给候选写一句净效果摘要」，绝不用于判断动作合法性（合法性以引擎为准）。
 *
 * @returns {import('./types.js').GameState} 新状态（不修改入参）
 */
export function applyActionLocally(state, action, ruleset) {
  const s = forkForSim(state);
  const me = s.me;
  const opp = s.opponent;

  // 后攻补偿「透支 PP」：浅模拟只做一件事——把到账的那 1 点写进模拟状态，
  // 让紧接着的候选评分看得见「现在多 1 点」。不在这里做 commit/退款记账：
  // 那是回合级的事，而浅模拟只有当前这一刻，没有第二个回合可以观察。
  // 按 ruleset 声明的名字判定，不写死 case 字面量（同 enumerateActions 的口径）。
  if (action.type === extraPpActionType(ruleset)) {
    if (me.extraPp) {
      me.resource = Math.max(0, Math.trunc(Number(me.resource) || 0)) + 1;
      // ★ 必须同时推进 `uses`：真实引擎 `applyUseExtraPp` 是在**动作当刻**就把
      //   `uses` 加一的（`mock-game.js` 的 applyUseExtraPp：`x.uses = min(total, uses+1)`）。
      //   旧写法只置 `pending/usedThisTurn`，于是 A7 的浅模拟里 `uses` 永远是决策点的值，
      //   凡是靠「本回合的用量差」判定的叶项（`te-leaf.js` ⑧ extraPpKeepW / ⑧-b
      //   extraPpEarlyW）在**枚举里恒不成立**，形同死代码。实测：`--te-extra-pp-early-w 8`
      //   在 alternate 与 `--seat-split 1` 两套口径上都逐位不变，而 A7 每 4 局其实会动用
      //   5 次额外 PP（bench 的「额外PP动用」计数）。补上这一行，两套口径才可能分开。
      const xTotal = Math.max(1, Math.trunc(Number(ruleset?.extraPp?.totalUses ?? 2)) || 2);
      const xUses = Math.min(xTotal, Math.max(0, Math.trunc(Number(me.extraPp.uses) || 0)) + 1);
      // 新建对象而不是原地改：浅模拟的 me 是 fork，但 extraPp 可能仍是共享引用。
      me.extraPp = { ...me.extraPp, uses: xUses, pending: true, available: false, usedThisTurn: true };
    }
    return s;
  }

  switch (action.type) {
    case 'PLAY_CARD': {
      const card = me.hand[action.handIndex];
      if (!card) break;
      // 【激奏_N】 【结晶_N】：这次打出走的是哪个模式。缺省 normal，
      // 旧动作形状（不带 playMode）因此仍然完全有效。
      const playMode = action.playMode ?? 'normal';
      // 折成「这次实际生效的卡」——双引擎共用 dynamic.playAsCard，不各写一套。
      // 少了它，激奏会被按本体随从落场、结晶会被按本体随从落场，
      // 而且两边都跑得通：不报错，只是结果全错。
      const asCard = playAsCard(card, playMode);
      // 【爆能强化_N】是强制的：PP 够就改付 N，并额外结算那一段。
      // 必须在扣费前判定——判定读的是「此前」的剩余 PP。
      // 激奏 结晶是另一条互斥的用法，不是「强化」，所以它们不叠加爆能强化。
      // 「自己的随从的【爆能强化】 【入场曲】不会发动」由纹章静态规则给出，
      // 词表中 adapter/mock-game.js 同源（core/emblem.js 的 STATIC_RULES）。
      const statics = emblemStatics(me);
      const muteFollower = asCard.type === 'follower';
      const noEnhance = muteFollower && statics.has('suppressEnhance');
      const noOnPlay = muteFollower && statics.has('suppressOnPlay');
      const enhanced = playMode === 'normal' && !noEnhance ? (activeEnhanceCost(card, me) || false) : false;
      // 实付费用：模式自己的 cost，缺省回落到 playCost（含爆能强化）。
      const pm = playModesOf(card, me, ruleset).find((m) => m.mode === playMode);
      const pay = noEnhance && playMode === 'normal'
        ? effectiveCost(card, me, ruleset)
        : (pm ? pm.cost : playCost(card, me, ruleset));
      me.resource -= pay;
      me.hand.splice(action.handIndex, 1);
      me.handCount = me.hand.length;
      // 计数器在**建单位之前**累加（同源：adapter/mock-game.js 的 PLAY_CARD 分支）。
      // 口径：打出第 N 张时，自己看到的就是 N —— 本卡算进自己的连击。
      // 为什么必须早到这一步：X 这类「X 为自己的【连击】」是在**建单位时**由
      // projectUnit 一次算定的（屠戮破魔虫 10113140 的入场曲 +X/+0），
      // 放在入场曲结算前都还太晚，攻击力会少 1 点。实测两条路都复现：
      //   comboBefore=0 → attack=0（应为 1）。
      // 副作用：`collab`（本局已打出随从数）也一并含本卡 —— 与 combo 同源同口径，
      // 官方对「协作10」的第 10 只随从同样是含自己。
      //   · 手牌已在上面 splice 过，`inc.to === 'hand'` 的计数（【魔力增幅】）
      //     遍历的是打完后的手牌，本卡不会给自己 +1，与真实对局一致。
      //   · 检索/抽牌仍排在效果结算**之后**（见下方 applyToHandOps 前的注释）：
      //     新进手牌是下一回合的资源，不能回头给本回合凑连击/增幅。
      //   · 用 asCard 而不是 card：激奏/结晶改变的是这张卡这一次的类型，
      //     激奏当法术用就不该涨【协作】（与 adapter 同源）。
      bumpCounters(me, 'PLAY_CARD', asCard, ruleset);

      let selfUnit = null;
      if (asCard.type === 'follower') {
        // 关键词 → 场面标记。**与 adapter/mock-game.js 的 grantsFor 同源**
        // （都调用 core/dynamic.js 的 unitGrantsFor）。两处若不一致，候选评分
        // 依据的模拟就会和真实对局算得不一样。
        //
        // 传 me：带 gate 的关键词（细剑「【连击_3】获得【疾驰】」）要按当时的
        // 连击数现算。这里已经在 bumpCounters(PLAY_CARD) 之后（见上），所以
        // combo 计数包含本张牌，与入场曲结算的时点一致。
        const marks = unitGrantsFor(card, ruleset, me);
        const body = projectUnit(asCard, me);
        selfUnit = {
          uid: `sim-${me.board.length}-${card.cardId}`,
          cardId: card.cardId,
          name: card.name,
          // 职业：监听句「自己的其他梦魇·随从进入战场时」按它过滤（同 adapter）。
          cls: card.cls,
          // 种族：enterLog（enterTribeDistinct）与入场监听器按种族过滤（同 adapter 的 makeUnit）。
          tribe: Array.isArray(card.tribe) ? [...card.tribe] : [],
          // 原始费用：卡面数字，「若战场上有原始费用为N的卡牌」这类门槛判它（同 adapter）。
          // 牌库被「费用变为一半」（10244120）改写过之后，手牌实体上的 cost 是半价，
          // 卡面数字只剩 originalCost 记着——优先取它。
          originalCost: Number(card.originalCost ?? card.cost) || 0,
          // 实际费用（可能被减费）：「若本卡牌的费用不为N」判它（同 adapter 的 makeUnit）。
          cost: Number(asCard?.cost ?? card.cost) || 0,
          attack: body.attack,
          health: body.health,
          maxHealth: body.health,
          x: body.x ?? 0,
          // 疾驰/突进：召唤当回合即可攻击。少了这一句，「入场曲涨攻 + 疾驰」的斩杀核心卡
          // 会被当成召唤失调，永远进不了本回合的斩杀计算。
          canAttack: marks.includes('rush') && body.attack > 0,
          summonedThisTurn: true,
          hasAttackedThisTurn: false,
          // 。 回合可以攻击N次」：卡库顶层 attackTimes，缺省 1（与 adapter 同源）。
          attacksPerTurn: Math.max(1, Number(card.attackTimes) || 1),
          attacksLeft: Math.max(1, Number(card.attackTimes) || 1),
          grants: marks,
          keywords: card.keywords ?? [],
          evolved: false,
        };
        // 「若本随从已与卡牌【融合】」：不 adapter 同一条口径——融合次数抄到单位实例上。
        // 浅模拟里也要有，否则同一张牌「真实对局能发动、候选评分算不到」，
        // 评分依据与对局结果会静默分叉。
        if (Number(card.fused) > 0) selfUnit.fusedCount = Number(card.fused);
        // 融合**种类**数（X 的一种来源，见 FUSION 分支的 fusedKinds 记账）。
        // 只有种类与张数不同时才需要，但两个字段一起抄，结算层就不必反查手牌。
        if (Array.isArray(card.fusedKinds) && card.fusedKinds.length > 0) {
          selfUnit.fusedKindCount = card.fusedKinds.length;
        }
        // 场面单位不挂 effects（克隆成本随场面线性膨胀），改登记到 cardId 表：
        // 之后的 EVOLVE 面 effectsFor(cardId) 取【进化时】效果。
        rememberEffects(card);
        me.board.push(selfUnit);
        // 【协作】  随从登场次数（同 adapter；召唤侧的落点在 core/summon.js）。
        bumpCounters(me, 'UNIT_ENTER', selfUnit, ruleset);
      } else if (asCard.type === 'amulet') {
        // 护符留在场上：不模拟这一步，「打出护符」在候选评分里就看不到任何场面变化，
        // 而后续回合的【启动】又依赖它——等于判它一次性废牌。
        //
        // 结晶护符的 effects 是 *护符自己的定义 *（吟唱 谢幕曲 启动），与本体随从无关。
        // 这里直接挂在单位上让 effectsOf 优先读到，而 *上 *登记进 cardId 表：
        // cardId 仍是本体的随从 id，登记进去会污染之后对同一 id 的效果查询。
        if (playMode === 'normal') rememberEffects(card);
        if (!me.amulets) me.amulets = [];
        const simAug = {
          ...(playMode === 'normal' ? {} : { effects: effectsOf(asCard) }),
          uid: `sim-aug-${me.amulets.length}-${card.cardId}`,
          cardId: card.cardId,
          name: card.name,
          cardType: 'amulet',
          tribe: Array.isArray(card.tribe) ? [...card.tribe] : [],
          // 原始费用同上：护符也参与「战场上有原始费用为N的卡牌」的判定。
          originalCost: Number(card.originalCost ?? card.cost) || 0,
          attack: 0,
          health: 1,
          maxHealth: 1,
          canAttack: false,
          hasAttackedThisTurn: true,
          hasActivatedThisTurn: false,
          grants: [],
          keywords: card.keywords ?? [],
          evolved: false,
        };
        // 【吟唱_N】：倒计数读 asCard——结晶的吟唱写在 crystallize.amulet.countdown 里。
        // 上 mock-game.js:1231 同源。浅模拟少了这两个字段，决策层就看不见护符还剩几回合，
        // 「再等一回合就谢幕」与「永久护符」在候选评分里会完全同分，而真引擎里前者会消失。
        const cdv = Number(effectsOf(asCard)?.countdown);
        if (Number.isFinite(cdv) && cdv > 0) simAug.countdown = cdv;
        // 【土之印】护符自带 1 个堆叠，不 mock-game 同源（core/dynamic.js）。
        initEarthSigil(simAug, ruleset);
        me.amulets.push(simAug);
      }

      // 入场曲伤害：不 adapter/mock-game.js 同源（core/damage.js）。
      // 这里不结算，候选评分就看不出解场收益，会系统性避开伤害卡。
      // 入场曲被纹章抑制时 ops 直接为空：后面所有结算点（召唤 检索 抽牌，
      // 都从这同一个 ops 取值，一处置空就等于整段静音。
      const ops = noOnPlay
        ? []
        : resolveRandomPickOps(
            expandEffects(effectsOf(asCard), {
              chosenTarget: action.targetIndex,
              // targetZone 缺省时由 effects.js 按词表回落到 'foe'，旧动作形状不变。
              chosenZone: action.targetZone,
              modeIndex: action.modeIndex,
              modeIndexes: action.modeIndexes,
              enhance: enhanced,
            }),
            // 浅模拟没有随机源：「随机发动N个」按卡面顺序取前 N 个（见 core/randompick.js）。
            // 方向上是把偶然收益当成必然收益，但同一张牌每次评分都取同一支，
            // 不会让候选排序在两次评估之间抖动。
            null,
          );
      // 门槛记账本：一次打出的伤害段与召唤段共用一本，消耗型门槛（【土之秘术】）
      // 因此只扣一次。同源：adapter/mock-game.js 的 batchSpent。
      const batchSpent = new Set();
      // 入场前就存在的纹章快照：下传给两个入场广播的 onlyEmblems（愚者时序，见
      // simSweepWatchers 顶部注释）。
      const emblemsBefore = new Set(me.emblems ?? []);
      // opts.card 侵 {ref:'selfCost'} 求值：法术/护符的「X为本卡牌的费用」拿不到 selfUnit。
      const earthRiteBefore = Number(me.earthRiteFired) || 0;
      const lwDeaths = applyDamageOps(me, opp, ops, selfUnit, ruleset, {
        card,
        ctx: { spent: batchSpent },
      });

      // 入场曲召唤：不 damage 同源（core/summon.js）。顺序固定为「先伤害后召唤」，
      // 触 core/summon.js 头部对这条已知偏差的说明。
      // 门槛判据随 ops 一起传：条件句不成立时该条 op 整条不结算，两个结算点必须一致。
      const opCtx = { self: me, selfUnit, foe: opp, spent: batchSpent, handArr: me.hand, card };
      const summonedHere = applySummonOps(me, ops, ruleset, () => `sim-sum-${me.board.length}-${card.cardId}`, opCtx);
      const earthRiteDelta = (Number(me.earthRiteFired) || 0) - earthRiteBefore;
      for (let er = 0; er < earthRiteDelta; er += 1) {
        simApplyHandPassives(me, opp, 'onEarthRite', null, ruleset);
      }
      // 召唤出来的随从同样「进入战场」：adapter 的 resolveSummonOps 会为每只召唤单位
      // 广播一次 onUnitEnter（mock-game.js 的 added 循环），浅模拟漏了这段，
      // 「自己的巨像·随从进入战场时」这类监听器在候选评分里就整段失效——
      // 评分看不见的收益等于不存在，会系统性低估召唤类入场曲。
      for (const u of summonedHere) {
        if (u.cardType === 'amulet') continue;
        if ((Number(u.health) || 0) <= 0) continue;
        simFireUnitEnter(me, opp, u, ruleset, { onlyEmblems: emblemsBefore });
      }

      // 【亡者召还_N】：从自己的墓地召唤 1 个费用 ≤N 的随从（effects.undeadReturn）。
      //
      // 只结算**入场广播**，不把单位摆进 board。摆进去实测过：掉 3.5pp
      // （deck 64 / 4×120：58.50 → 54.98），两条原因都在浅模拟的建模精度上——
      //   1. 身材只能是「死亡瞬间」的近似值（adapter 的 recordDestroyed）：被 buff
      //      过的随从会让召还物偏胖，浅模拟于是把「召还一张 6/6」算成纯赚；
      //   2. 占格会挤掉本回合后续的召唤，而浅模拟对后续结算的建模本来就糙，
      //      被挤掉的损失会被放大。
      // 广播这条是**必须**的：愚者的纹章（data/emblems.json #37）写的是
      // 「自己的『愚者』进入战场时，使对手主战者的生命值最大值 −2」——它是纹章的
      // onUnitEnter 监听、不是愚者的入场曲，所以**召唤进场同样触发**（adapter 的
      // resolveUndeadReturnOps 也只 fireUnitEnter、不发动入场曲）。复活一只愚者
      // = 上限再 −2，当回合兑现且永久。不广播时这张牌第 2 支只被选 0.4 次/局，
      // 广播后升到 1.1 次/局，胜率 52.47% → 58.50%。
      // 身材/种族仍随 entrant 送进广播（「攻击力 N 的随从进入战场时」这类监听读得到
      // 就更准），只是不落场。名册取自真实 state（adapter 投影的 me.cemetery.entries），
      // 不是伪造的——这是本段能结算、而「加入牌组/亡者检索」不结算的根本区别。
      const revivedHere = [];
      for (const o of ops) {
        if (o?.op !== 'undeadReturn') continue;
        const limit = Number(o.cost);
        if (!Number.isFinite(limit)) continue;
        const cap = Number(ruleset?.boardMax ?? ruleset?.raw?.board?.max ?? 5);
        // 场面格是随从与护符共享的（同 core/summon.js 的 used()），只看 board 会让
        // 「场上已经 5 张」时还能再召还一只。
        let slots = Math.max(0, cap - ((me.board?.length ?? 0) + (me.amulets?.length ?? 0)));
        // 与 adapter 同口径：费用 ≤N、按名去重、按费用降序依次取，取完即停。
        const best = new Map();
        for (const r of me.cemetery?.entries ?? []) {
          const c = Number(r?.cost);
          if (!Number.isFinite(c) || c > limit) continue;
          const nm = String(r?.name ?? '');
          if (!nm) continue;
          if (!best.has(nm) || Number(best.get(nm).cost) < c) best.set(nm, r);
        }
        const names = [...best.keys()].sort((x, y) => Number(best.get(y).cost) - Number(best.get(x).cost));
        const want = Number(o.count) || 1;
        for (let got = 0; got < want; got += 1) {
          if (slots <= 0 || got >= names.length) break;
          const r = best.get(names[got]);
          slots -= 1;
          const cost = Number(r.cost) || 0;
          const hp = Number(r.maxHealth) || 0;
          revivedHere.push({
            cardId: r.cardId,
            name: r.name,
            cost,
            originalCost: cost,
            attack: Number(r.attack) || 0,
            health: hp,
            maxHealth: hp,
            tribe: Array.isArray(r.tribe) ? [...r.tribe] : [],
          });
        }
      }
      for (const u of revivedHere) simFireUnitEnter(me, opp, u, ruleset, { onlyEmblems: emblemsBefore });

      // （PLAY_CARD 计数器在建单位之前就已累加，见 me.hand.splice 之后的注释；
      //   这里不再重复累加。）

      // 检索类效果放在 bumpCounters 之后：进手牌的卡是下一回合的资源，
      // 不能回头给本回合的连击 增幅凑数。同源：core/tohand.js。
      simToHand(me, ops, ruleset, opCtx);
      // 刻意不结算「加入牌组」（deckAdd）、「亡者同名加入手牌」（fromDestroyed）、
      // 「召唤与被破坏的护符同名的护符」（summonAmuletByRoster）：
      // 三者都属于**本回合不会产生影响**的收益——加入牌组要等以后的抽牌，亡者检索
      // 回的手牌这回合也打不出（费用已花光），召唤出来的护符当回合不倒计数、也不能
      // 攻击。不结算即漏算，方向安全。
      // 注意「亡者召还」不在这份清单里：它有一个**当回合就兑现**的子收益——召回来的
      // 随从会进入战场，从而触发纹章的 onUnitEnter（愚者的 −2 上限），这段在上面
      // 单独结算了。这里是有意的偏差，不是漏写：参见 mock-game.js 的
      // resolveUndeadReturnOps 与 resolveSummonAmuletByRosterOps。
      // （护符名册同理没接：没有当回合兑现的入场监听，不结算仍方向安全。）

      // 抽牌：与检索同一条位置规则。浅模拟只算疲劳伤害，不落卡（core/draw.js）。
      simDraw(me, ops, ruleset, { spent: batchSpent });

      // 「若…，则本随从进化」不在这里单写一遍：它和伤害/召唤一样由 applyDamageOps
      // 统一分派（core/damage.js 的 applySelfEvolveOp，语义取自 ruleset.evolution.byEffect）
      // 不花点、不占本回合那一次「 *不发动 *【进化时】——所以不能补算 onEvolve）。
      // 上面那句 applyDamageOps 已经结算完了，adapter 侧同样复用这一处，
      // 两引擎因此天然一致。

      // 监听器广播放在最后：本卡自己的入场曲先结算完，其他卡再反应。
      // 只认随从（卡面写的是「随从进入战场时」），护符不触发。
      // 则 asCard：激奏是当法术用的，本体根本没有「进入战场」这回事。
      if (asCard.type === 'follower' && selfUnit && selfUnit.health > 0) {
        simFireUnitEnter(me, opp, selfUnit, ruleset, { onlyEmblems: emblemsBefore });
        // 「自己使用随从时」：召唤/瞬念召唤不算「使用」，因此单列一个时点。
        simFirePlayMinion(me, opp, selfUnit, ruleset);
      }
      if (asCard.type === 'spell') {
        // 把这张法术本身作为「入场者」传下去：监听器要靠它判断部族等条件。
        // 激奏正是「作为法术使用」，所以它同样会触发【使用法术时】。
        simSweepWatchers(me, opp, 'onSpellCast', ['ally'], card, ruleset);
      }
      // 「自己通过【爆能强化】使用卡牌时，…」：只看这一手有没有走爆能强化。
      if (enhanced) {
        simSweepWatchers(me, opp, 'onEnhanceUse', ['ally'], card, ruleset);
      }

      // 【谢幕曲】放在最后：它是「本次结算引发死亡」的连锁结果，
      // 排在自身结算之后才能让死者的效果作用在结算后的场面上。
      const earthRiteBeforeLw = Number(me.earthRiteFired) || 0;
      simLastWords(me, opp, lwDeaths, ruleset);
      const earthRiteDeltaLw = (Number(me.earthRiteFired) || 0) - earthRiteBeforeLw;
      for (let er = 0; er < earthRiteDeltaLw; er += 1) {
        simApplyHandPassives(me, opp, 'onEarthRite', null, ruleset);
      }

      // 「自己使用其他卡牌时，若战场上有原始费用为 X 的其他卡牌，则本护符的倒计数-1」
      // （10503210 大游戏世界）：与 mock-game.js 的 applyOwnCardPlayedCountdown 100% 同源，
      // 让浅模拟也能看见「出 1 费提前爆大游戏世界抽 2 张」的当回合即时收益。
      if (Array.isArray(me.amulets) && me.amulets.length > 0) {
        const x = Number(card?.originalCost ?? card?.cost);
        if (Number.isFinite(x)) {
          const costOf = (u) => Number(u?.originalCost ?? u?.cost);
          const matchAt = (list) => (list ?? []).some((u) => u && u !== selfUnit && costOf(u) === x);
          const dyingAmu = [];
          for (const a of me.amulets) {
            const dec = effectsFor(a.cardId ?? a.id)?.onOwnCardPlayed?.countdownDec
              ?? effectsOf(a)?.onOwnCardPlayed?.countdownDec;
            if (!Array.isArray(dec) || dec.length === 0) continue;
            if (!Number.isFinite(a.countdown)) continue;
            if (!matchAt(me.board) && !matchAt(me.amulets) && !matchAt(opp?.board) && !matchAt(opp?.amulets)) continue;
            a.countdown -= 1;
            if (a.countdown <= 0) dyingAmu.push(a);
          }
          if (dyingAmu.length) {
            me.amulets = me.amulets.filter((a) => !dyingAmu.includes(a));
            simLastWords(me, opp, { foeDeaths: [], selfDeaths: dyingAmu }, ruleset);
          }
        }
      }
      break;
    }

    case 'FUSION': {
      // 【融合】是预备动作：目标卡**留在手上**，材料进墓地，并给目标卡打上融合印记。
      // 印记的兑现点在打出时（「若已与本卡牌【融合】」类效果），所以这里除了
      // 赛菲那类「与本卡牌【融合】时」的即时效果，不额外结算任何东西。
      const card = me.hand[action.handIndex];
      const fus = effectsOf(card)?.fusion;
      if (!card || !fus) break;
      const mat = me.hand[action.materialIndex];
      if (!mat || action.materialIndex === action.handIndex) break;
      me.resource -= Number(fus.cost ?? 0);
      me.hand.splice(action.materialIndex, 1);
      me.handCount = me.hand.length;
      card.fused = (card.fused ?? 0) + 1;
      card.fusedThisTurn = true;
      // 融合**种类**：X 的取值有「与这张卡牌融合的种类的数量」（篡夺的继承者），
      // 者 fused 只是张数——两张相同的财宝融一次是 2 张『  种，两个数不能混用。
      // 按材料卡的 cardId 去重，与真引擎同一份记账（adapter 的 FUSION 分支同改）。
      {
        const kinds = Array.isArray(card.fusedKinds) ? card.fusedKinds : [];
        const mid = String(mat.cardId ?? mat.id ?? '');
        if (mid && !kinds.includes(mid)) kinds.push(mid);
        card.fusedKinds = kinds;
      }

      // 即时效果只来自 onFuse（赛菲：消耗 2 点 + 召唤 1 个沉溺的实验体）。
      // 顺序与打出时一致：先伤害后召唤，计数器不动（融合不算打出）。
      const fuseOps = expandEffects({ onPlay: fus.onFuse });
      if (fuseOps.length) {
        const fuseDeaths = applyDamageOps(me, opp, fuseOps, null, ruleset);
        applySummonOps(me, fuseOps, ruleset, () => `sim-fuse-${me.board.length}-${card.cardId}`, {
          self: me,
          foe: opp,
        });
        simLastWords(me, opp, fuseDeaths, ruleset);
      }
      // 「自己【融合】财宝·卡牌时，…」：入场者是材料卡，不 adapter 端同一时点、同一入参。
      simSweepWatchers(me, opp, 'onFuse', ['ally'], mat, ruleset);
      break;
    }

    case 'ACTIVATE': {
      // 【启动】：付自身费用换一次效果，每回合一次。自毁类（破坏本卡牌）从场面移除。
      const list = me.amulets ?? [];
      const u = list[action.amuletIndex ?? action.attackerIndex];
      const act = effectsOf(u)?.activate;
      if (!u || !act) break;
      me.resource -= Number(act.cost ?? 0);
      u.hasActivatedThisTurn = true;
      // 与 adapter 的 ACTIVATE 分支保持一致：把启动过的护符类型记到座位上，
      // 「若本回合中自己【启动】过证据·护符」在浅模拟里也要能判成立。
      // 少这一步会让 legality 与 apply 对同一张牌给出不同结论。
      {
        const tags = Array.isArray(u.tribe) && u.tribe.length ? u.tribe.map(String) : ['*'];
        const prev = Array.isArray(me.activatedTribesThisTurn) ? me.activatedTribesThisTurn : [];
        me.activatedTribesThisTurn = [...new Set([...prev, ...tags])];
      }
      const ops = expandEffects(effectsOf(u), {
        phase: 'onActivate',
        chosenTarget: action.targetIndex,
        chosenZone: action.targetZone,
      });
      if (ops.length) {
        const actSpent = new Set();
        const actDeaths = applyDamageOps(me, opp, ops, u, ruleset, { ctx: { spent: actSpent } });
        applySummonOps(me, ops, ruleset, () => `sim-act-${me.board.length}-${u.cardId}`, {
          self: me,
          selfUnit: u,
          foe: opp,
          spent: actSpent,
        });
        simToHand(me, ops, ruleset, { self: me, selfUnit: u, foe: opp, spent: actSpent });
        simDraw(me, ops, ruleset, { spent: actSpent });
        simLastWords(me, opp, actDeaths, ruleset);
      }
      // 自毁的护符同样触发【谢幕曲】：大游戏世界那类「吟唱完离场再抽 2 张」
      // 的护符，收益全在这一步上。
      if (act.selfDestroy) {
        me.amulets = list.filter((x) => x.uid !== u.uid);
        simLastWords(me, opp, { foeDeaths: [], selfDeaths: [u] }, ruleset);
      }
      // 「自己【启动】证据·护符时，…」的监听器同样要在浅模拟里结算，
      // 否则合法性预测看不见监听收益，与 adapter 的实际结算分叉。
      simSweepWatchers(me, opp, 'onAllyActivate', ['ally'], u, ruleset);
      // 手牌被动 onAllyActivate（如无聊顾问 11032110 费用-1）同步触发。
      simApplyHandPassives(me, opp, 'onAllyActivate', u, ruleset);
      break;
    }

    case 'ATTACK': {
      const a = me.board[action.attackerIndex];
      if (!a) break;
      // 攻击次数已经用完的单位不能再攻击：候选层（canAttackAnything）已滤掉，
      // 这里再挡一次是为了外部直接投递动作时与真实引擎同结果。判据是 canAttack
      // （由 spendAttack 维护），**不是** hasAttackedThisTurn —— 后者在「1回合可以
      // 攻击N次」的卡上攻击一次就是 true，拿它挡会把第 2、3 次攻击一起禁掉。
      if (!a.canAttack || (Number(a.attack) || 0) <= 0) break;
      // 次数的消耗**不在这里**：真正参与战斗之后由下面的 spendAttack（攻击者存活
      // 与阵亡两条路径各一处）统一扣，扣完 canAttack = left > 0 自然挡住单次攻击者、
      // 放行「1回合可以攻击N次」的卡。放在这里会扣两次（N=3 时首击后只剩 1 次）。
      me.attackedThisTurn = true;
      // 攻击限制状态两维皆封时连动作都不结算。候选层（attackableIndices / canHitLeader）
      // 已经把它滤掉了，这里再挡一次是为了和真实结算引擎（mock-game 的
      // cannot_attack_by_effect）同口径：万一外部直接投递了这个动作，两个引擎的结果不能不一样。
      // 只封一维时不在这里拦——具体拦哪一维由下面 targetKind 分支各判一次。
      if (!attackPolicyOf(a).followers && !attackPolicyOf(a).leader) break;
      if (action.targetKind === 'LEADER') {
        // 【攻击时】先于战斗伤害结算：卡面的「攻击时」能力在攻击宣告后。
        // 伤害落地前发动。打主战者时「交战对手」就是对方主战者。
        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(me, opp, atkOps, a, ruleset, { attackTarget: null, attackLeader: true });
          simLastWords(me, opp, deaths, ruleset);
        }
        // 监听器（纹章）的「…攻击时，…」，与适配器的 fireAttackWatchers 同源。
        simFireAttackWatchers(me, opp, a, ruleset, true);
        // 与适配器同源：普通攻击的战斗伤害也吃主战者身上的「受到的伤害+N」。
        const dealt = hurtLeader(opp, a.attack);
        // 【虹吸】：造成攻击伤害时我方主战者回等量生命。打主战者也回，
        // 主战者没有屏障概念，所以这里不需要「是否被挡」的判定。
        // 回的是实际伤害（含加伤），与适配器同口径。
        if (has(a, 'drain')) {
          // 主战者回血封顶（与 damage.js 的 applyHealOp 同口径）：不封顶会在 19 血打完时
          // 造出 20+ 的假血，直接算错下回合的斩杀线。
          const cap = Math.max(Number(me.maxHealth ?? ruleset?.leaderHealth ?? 20), me.health);
          me.health = Math.min(me.health + dealt, cap);
        }
        // 与适配器同源：记录「本回合攻击过主战者」（语义标记，一次即成立）。
        // 浅模拟是 fork 出来的副本，写在这里不会穿透回真实状态；它存在的意义是
        // 计 END_TURN 的归档逻辑在两个引擎里算得一样。
        me.attackedLeaderThisTurn = true;
      } else {
        // 攻击限制状态封住「随从」这一维时，随从目标整体不合法（「无法攻击随从」）。
        if (!attackPolicyOf(a).followers) break;
        const d = opp.board[action.targetIndex];
        if (!d) break;
        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(me, opp, atkOps, a, ruleset, { attackTarget: d, attackLeader: false });
          simLastWords(me, opp, deaths, ruleset);
        }
        // 监听器（纹章）的「…攻击时，…」：打随从同样广播（卡面写的是「攻击时」）。
        simFireAttackWatchers(me, opp, a, ruleset, false);
        // 【交战时】是独立时点，不是【攻击时】的子集：它只在随从对随从的战斗中发动
        //（打主战者不发动），所以不能归一切 onAttack。双方各自的能力都发动，攻击方先结算。
        // 记法：以持有者视角调 applyDamageOps，attackTarget 指向它的交战对手。
        const clashSelfOps = expandEffects(effectsFor(a.cardId), { phase: 'onClash' });
        const clashFoeOps = expandEffects(effectsFor(d.cardId), { phase: 'onClash' });
        if (clashSelfOps.length > 0) {
          const deaths = applyDamageOps(me, opp, clashSelfOps, a, ruleset, { attackTarget: d, attackLeader: false });
          simLastWords(me, opp, deaths, ruleset);
        }
        // 攻击方已离场（自伤型交战时能力把自己打死了）时战斗不复存在，守方能力不再发动。
        if (clashFoeOps.length > 0 && d.health > 0 && a.health > 0) {
          const deaths = applyDamageOps(opp, me, clashFoeOps, d, ruleset, { attackTarget: a, attackLeader: false });
          simLastWords(opp, me, deaths, ruleset);
        }
        // 攻击时 交战时能力可能先把某一方打死：那样战斗伤害整笔不发生（攻击者仍算已攻击）。
        if (!opp.board.includes(d) || d.health <= 0 || !me.board.includes(a) || a.health <= 0) {
          const still0 = me.board.find((x) => x.uid === a.uid);
          if (still0) {
            spendAttack(still0);
            if (still0.grants?.includes('stealth')) still0.grants = still0.grants.filter((g) => g !== 'stealth');
          }
          break;
        }
        // 屏障有没有挡下这一击必须在结算前取：damageUnit 会把 barrier 从 grants 里摘掉。
        const barrierBlocked = has(d, 'barrier');
        const attackerBarrier = has(a, 'barrier');
        let defenderDied = damageUnit(d, a.attack);
        let attackerDied = damageUnit(a, d.attack); // 被攻击方反击
        // 普通攻击不起 applyDamageOps，「受到伤害」的原料在这里补（屏障全免不算受伤）。
        const clashDamaged = [];
        if (!barrierBlocked && a.attack > 0) clashDamaged.push(d);
        if (!attackerBarrier && d.attack > 0) clashDamaged.push(a);
        // 【虹吸】：造成攻击伤害就回等量生命——按攻击力全额算（过量伤害也算，
        // 手 5 血随从 7 伤回 7）。被屏障抵消等于没造成伤害，所以不回。
        if (has(a, 'drain') && !barrierBlocked) {
          const cap = Math.max(Number(me.maxHealth ?? ruleset?.leaderHealth ?? 20), me.health);
          me.health = Math.min(me.health + a.attack, cap);
        }
        // 【毁灭】：交战中造成攻击伤害后，无视伤害数值（同 0 点、含被屏障挡住的那一击）
        // 直接破坏对方随从。攻击者自己已被反击打死时照样结算——毁灭是攻击伤害的附带
        // 结果，不是「攻击者存活才能起动」的能力。只被「不会被能力破坏」挡住。
        // 先判再摘场：d 还要留在数组里给下面的谢幕曲结算用。
        if (!defenderDied && (has(a, 'destroy') || has(a, 'bane')) && !has(d, 'immuneDestroy')) {
          d.health = 0;
          defenderDied = true;
        }
        // 守方反击触发【毁灭/必杀】同样直接破坏攻击方随从（被屏障或免破坏挡住时例外）
        if (!attackerDied && d.attack > 0 && !attackerBarrier && (has(d, 'destroy') || has(d, 'bane')) && !has(a, 'immuneDestroy')) {
          a.health = 0;
          attackerDied = true;
        }
        // 【超进化】攻击敌方随从而**将其破坏**时，给予敌方主战者 1 点伤害。
        // 与真引擎（adapter/mock-game.js 攻击结算）同判据：只认这一击真的破坏了守方，
        // 必杀造成的破坏也算；屏障全免/守方存活都不算。
        if (SUPER_EVOLVE_ATTACK_DAMAGE && defenderDied && a.superEvolved) hurtLeader(opp, 1);
        if (defenderDied) opp.board = opp.board.filter((x) => x.uid !== d.uid);
        if (attackerDied) me.board = me.board.filter((x) => x.uid !== a.uid);
        // 换场是谢幕曲最主要的触发源：被换掉的谢幕曲随从照样要结算一次。
        // 尸体已从 board 摘除后再触发，与 adapter 的顺序一致。
        const earthRiteBeforeClash = Number(me.earthRiteFired) || 0;
        simLastWords(me, opp, {
          foeDeaths: defenderDied ? [d] : [],
          selfDeaths: attackerDied ? [a] : [],
          damaged: clashDamaged,
        }, ruleset);
        const earthRiteDeltaClash = (Number(me.earthRiteFired) || 0) - earthRiteBeforeClash;
        for (let er = 0; er < earthRiteDeltaClash; er += 1) {
          simApplyHandPassives(me, opp, 'onEarthRite', null, ruleset);
        }
      }
      const still = me.board.find((x) => x.uid === a.uid);
      if (still) {
        spendAttack(still);
        if (still.grants?.includes('stealth')) {
          still.grants = still.grants.filter((g) => g !== 'stealth'); // 攻击后解除潜行
        }
      }
      break;
    }

    case 'EVOLVE': {
      const u = me.board[action.attackerIndex];
      if (!u || u.evolved || me.evolvedThisTurn) break;
      const spec = action.mode === 'super' ? ruleset.evolution?.superEvolve : ruleset.evolution?.evolve;
      if (!spec) break;
      if (action.mode === 'super') {
        if ((me.sepRemaining ?? 0) <= 0) break;
        me.sepRemaining -= 1;
      } else {
        if ((me.epRemaining ?? 0) <= 0) break;
        me.epRemaining -= 1;
      }
      u.attack += spec.atk ?? 0;
      u.maxHealth += spec.life ?? 0;
      u.health += spec.life ?? 0;
      u.evolved = true;
      // 超进化留独立标记（与 mock-game 的 EVOLVE 保持一致）
      if (action.mode === 'super') {
        u.superEvolved = true;
        // 【超进化当回合免伤 + 免破坏】：与 mock-game 同口径，挂带时限通道，浅模拟的
        // damageUnit 调用点（普通攻击、能力伤害）自动继承免伤；免破坏由本文件 L1500
        // 的必杀判定与 core/damage.js 的 applyDestroyOp 一并覆盖。
        u.tempGrants = SUPER_EVOLVE_IMMUNE
          ? [...(u.tempGrants ?? []), 'immuneDamage', 'immuneDestroy']
          : (u.tempGrants ?? []);
      }
      me.evolvedThisTurn = true;
      // ruleset 里写的是关键词名，先翻成场面标记再落到单位上（core 不认关键词字面）
      const marks = (spec.grants ?? []).flatMap((n) => ruleset.grantsOf?.(n) ?? [n]);
      // 【突进】是**当回合**的时限授予：进化的这一回合能行动但打不了主战者，
      // 到自己回合结束就失效，下回合起恢复正常（可以打脸）。
      // 因此绝不能写进永久的 `grants`——canHitLeader 的判据是 `has(u,'rush')`，
      // 写进 grants 会让进化过的随从**永久**打不了脸（旧实现就是这样，是 fidelity bug）。
      // 引擎已有带时限通道 `tempGrants`，由 revertTempBuffs 在持有者自己的
      // 回合结束时清空（core/damage.js L270-276）。
      u.grants = [...new Set([...u.grants, ...marks])];
      if (marks.includes('rush')) {
        u.canAttack = !u.hasAttackedThisTurn; // 获得突进即可当回合行动
      }
      // 【进化时】效果：与入场曲同源（core/damage.js + core/summon.js）。
      // 目标由动作带进来（只有 transform 一族会带，见 evolveTransformZones）；
      // 没带就是 null，展开期会退回各自的老口径（伤害类自动降级、transform 不结算）。
      // 必须在 bumpCounters 之前：效果读到的计数器要是「进化前」的值。
      // 超进化是独立的第二个时点，两个阶段依次结算（不 mock-game 同序）；
      // 但「【超进化时】改为X」是替换而非追加，相位列表统一生 evolutionPhases 给出。
      const evoChosen = {
        chosenTarget: Number.isInteger(action.targetIndex) ? action.targetIndex : null,
        chosenZone: typeof action.targetZone === 'string' ? action.targetZone : null,
        // 【进化时】重放入场曲的【模式】选择（虫风花「回复自己 2 点能量点」）。
        // 缺省保持 undefined：不传时 expandEffects 走第 0 支，与改动前逐位一致。
        modeIndex: Number.isInteger(action.modeIndex) ? action.modeIndex : undefined,
        modeIndexes: Array.isArray(action.modeIndexes) ? action.modeIndexes : undefined,
      };
      const evoPhases = evolutionPhases(effectsFor(u.cardId), action.mode);
      const earthRiteBeforeEvo = Number(me.earthRiteFired) || 0;
      for (const phase of evoPhases) {
        const evoOps = expandEffects(effectsFor(u.cardId), { phase, ...evoChosen });
        if (!evoOps.length) continue;
        const evoBatchSpent = new Set();
        const evoDeaths = applyDamageOps(me, opp, evoOps, u, ruleset, { ctx: { spent: evoBatchSpent } });
        const evoAdded = applySummonOps(me, evoOps, ruleset, () => `sim-evo-${me.board.length}-${u.cardId}`, {
          self: me,
          selfUnit: u,
          foe: opp,
          spent: evoBatchSpent,
        });
        for (const a of evoAdded) {
          if (a.cardType !== 'amulet') simFireUnitEnter(me, opp, a, ruleset);
        }
        simToHand(me, evoOps, ruleset, { self: me, selfUnit: u, foe: opp, spent: evoBatchSpent });
        simDraw(me, evoOps, ruleset, { spent: evoBatchSpent });
        simLastWords(me, opp, evoDeaths, ruleset);
      }
      const earthRiteDeltaEvo = (Number(me.earthRiteFired) || 0) - earthRiteBeforeEvo;
      for (let er = 0; er < earthRiteDeltaEvo; er += 1) {
        simApplyHandPassives(me, opp, 'onEarthRite', null, ruleset);
      }

      // 进化次数是【奥义】【解放奥义】的门槛计数，按 ruleset 的 inc 声明累加。
      bumpCounters(me, 'EVOLVE', null, ruleset);
      break;
    }

    case 'END_TURN': {
      // 回合结束阶段：与 adapter/mock-game.js 的 resolveTurnEnd 同构。
      // 评分依据的浅模拟若漏掉这一段，「带吟唱/回合结束触发」的卡在候选里
      // 就是零价值，而真实对局里它们会兑现——两边必须看到同一局面。
      // 纹章也吃「自己的回合结束时」时点，但它在独立的纹章区，不占场地格。
      // 用 effectsOf 而不是 effectsFor：纹章实例自带 effects，靠它才能取到。
      const snapshot = [...me.board, ...(me.amulets ?? []), ...(me.emblems ?? [])];
      const onField = (u) =>
        me.board.includes(u) || (me.amulets ?? []).includes(u) || (me.emblems ?? []).includes(u);
      // 自己回合**开始 *时点。
      //
      // 真实规则的顺序是 beginTurn → 「回合开始时」→ 倒计数递减（adapter 的
      // tickCountdowns），而本层没有独立的回合开始阶段（见下面倒计时的时点说明）。
      // 这里就在倒计数之前补一次，顺序与真实一致：倒计数归零的那一次仍然会发出它
      // 最后一条「回合开始时」能力。「从以下未发动的能力中随机发动 1 个」
      // （纹章：斯洛士）也挂在这个时点上，靠 resolveUnfiredOps 在副本上择一并记账——
      // forkSide 浅拷贝了每个单位，写进去的 unfired 不会穿透回真实状态。
      for (const u of snapshot) {
        if (!onField(u)) continue;
        const tsOps = resolveUnfiredOps(expandEffects(effectsOf(u), { phase: 'onTurnStart' }), u);
        if (!tsOps.length) continue;
        const tsSpent = new Set();
        const tsDeaths = applyDamageOps(me, opp, tsOps, u, ruleset, { ctx: { spent: tsSpent } });
        applySummonOps(me, tsOps, ruleset, () => `sim-ts-${u.cardId}-${me.board.length}`, {
          self: me,
          selfUnit: u,
          foe: opp,
          spent: tsSpent,
        });
        simToHand(me, tsOps, ruleset, { self: me, selfUnit: u, foe: opp, spent: tsSpent });
        simDraw(me, tsOps, ruleset, { spent: tsSpent });
        simLastWords(me, opp, tsDeaths, ruleset);
      }
      for (const u of snapshot) {
        if (!onField(u)) continue;
        const teOps = expandEffects(effectsOf(u), { phase: 'onTurnEnd' });
        if (!teOps.length) continue;
        const teSpent = new Set();
        const teDeaths = applyDamageOps(me, opp, teOps, u, ruleset, { ctx: { spent: teSpent } });
        applySummonOps(me, teOps, ruleset, () => `sim-te-${u.cardId}-${me.board.length}`, {
          self: me,
          selfUnit: u,
          foe: opp,
          spent: teSpent,
        });
        simToHand(me, teOps, ruleset, { self: me, selfUnit: u, foe: opp, spent: teSpent });
        simDraw(me, teOps, ruleset, { spent: teSpent });
        simLastWords(me, opp, teDeaths, ruleset);
      }
      // 「对手的回合结束时」（如『纹章：万食的安纳提玛·拉拉安瑟姆』【吟唱_1】召唤 6/6 进化灵气拉拉）：
      // 真实流程在我方回合结束 → 对手回合结束时触发，随后回到我方回合开始才 tickEmblems 归零。
      // 必须在 tickEmblems(me) 之前结算，否则浅模拟会把 countdown=1 的拉拉纹章直接归零销毁而漏掉召唤。
      for (const u of snapshot) {
        if (!onField(u)) continue;
        const oteOps = expandEffects(effectsOf(u), { phase: 'onOpponentTurnEnd' });
        if (!oteOps.length) continue;
        const oteSpent = new Set();
        const oteDeaths = applyDamageOps(me, opp, oteOps, u, ruleset, { ctx: { spent: oteSpent } });
        applySummonOps(me, oteOps, ruleset, () => `sim-ote-${u.cardId ?? 'emb'}-${me.board.length}`, {
          self: me,
          selfUnit: u,
          foe: opp,
          spent: oteSpent,
        });
        simToHand(me, oteOps, ruleset, { self: me, selfUnit: u, foe: opp, spent: oteSpent });
        simDraw(me, oteOps, ruleset, { spent: oteSpent });
        simLastWords(me, opp, oteDeaths, ruleset);
      }
      // 【吟唱_N】倒计数 + 纹章倒计数。
      //
      // 时点差异（已确认、可接受）：真实规则在 *自己回合开始时**递减（adapter 的
      // beginTurn → tickCountdowns），而本层没有回合开始阶段——END_TURN 之后直接
      // 翻成对手回合。这里放在 END_TURN 里，等价于「我方回合结束 + 对手回合走完。
      // 回到我方下个回合开始」的那个时点：下一个我方回合看到的身材/存亡完全一致，
      // 唯一偏差是归零破坏与【谢幕曲】提前到我方回合结束结算，而浅模拟不模拟对手
      // 回合内的伤害，因此不会改变候选评分。
      if ((me.amulets ?? []).length) {
        const dying = [];
        for (const a of me.amulets) {
          if (!Number.isFinite(a.countdown)) continue;
          a.countdown -= 1;
          if (a.countdown <= 0) dying.push(a);
        }
        if (dying.length) {
          me.amulets = me.amulets.filter((a) => !dying.includes(a));
          simLastWords(me, opp, { foeDeaths: [], selfDeaths: dying }, ruleset);
        }
      }
      // 纹章倒计数：与护符同构，使 countdown 上 null 的永久纹章永不递减，
      // 且归零时只走【谢幕曲】（simLastWords 面 cardType:'emblem' 跳过破坏计数）。
      {
        const expired = tickEmblems(me);
        if (expired.length) {
          simLastWords(me, opp, { foeDeaths: [], selfDeaths: expired }, ruleset);
        }
      }
      // 跨回合标记物化：本回合的「攻击过主战者」在回合结束时归档成「上一回合」。
      // 上 adapter/mock-game.js 的 resolveTurnEnd 末尾同构——漏了它，
      // 【入场曲】「若上一回合攻击过主战者则获得疾驰」这类卡在候选评分里永远是死的。
      me.attackedLeaderLastTurn = me.attackedLeaderThisTurn === true;
      me.attackedLeaderThisTurn = false;
      // 「回合结束时，对自己的主战者造成N点，对本随从造成M点」的到期债：不 adapter 的
      // resolveTurnEnd (a0) 同构——只结算本方（持有者）的债，因为它的时点就是持有者的
      // 回合结束。排在 revertTempBuffs / expireMarkedDeaths 之前：被打死的随从不该再
      // 吃到本时点后面的效果。
      {
        const hurt = (me.board ?? []).filter((u) => u && u.health > 0 && turnEndHurtOf(u));
        if (hurt.length) {
          for (const u of hurt) {
            const debt = turnEndHurtOf(u);
            if (debt.leader > 0) {
              // 与适配器同源：延迟债落的是主战者血量，同样吃「受到的伤害+N」。
              hurtLeader(me, debt.leader);
              me.health = Math.max(0, Number(me.health) || 0);
            }
            if (debt.unit > 0) damageUnit(u, debt.unit);
            delete u.turnEndHurt;
          }
          const dead = hurt.filter((u) => u.health <= 0);
          me.board = me.board.filter((u) => !dead.includes(u));
          if (dead.length) simLastWords(me, opp, { foeDeaths: [], selfDeaths: dead }, ruleset);
        }
      }
      // 「回合结束前，本随从+1/+0」到期。只清本方——对手的在其自己回合结束时到期。
      revertTempBuffs(me);
      // 单位级「本回合已攻击」标记归零：与 adapter mock-game 的 resolveTurnEnd 同构
      // （那里重算 `u.canAttack`、清 `s.attackedThisTurn`）。不清的话下个回合候选会全空。
      for (const u of me.board ?? []) {
        if (!u) continue;
        u.summonedThisTurn = false;
        u.hasAttackedThisTurn = false;
        u.attackedThisTurn = false;
        // 与真引擎 beginTurn（adapter/mock-game.js L3048-3051）逐字对齐：攻击次数
        // 回满、canAttack 按攻击力恢复。只清标记而不回满次数，下一回合
        // 「1回合可以攻击N次」的卡会残留上一回合的余额。
        u.attacksLeft = Math.max(1, Number(u.attacksPerTurn) || 1);
        u.canAttack = (Number(u.attack) || 0) > 0;
      }
      me.attackedThisTurn = false;
      // 「自己的回合结束时，使本随从消失」的到期标记落地（与 mock 的 resolveTurnEnd (e) 同构）。
      // 收尸起 simLastWords；单位带 vanished 标记，按规则不进墓地、不发动【谢幕曲】。
      {
        const expiring = expireMarkedDeaths(me, 'ownTurnEnd');
        if (expiring.length) simLastWords(me, opp, { foeDeaths: [], selfDeaths: expiring }, ruleset);
      }
      // 每回合重置的计数器（连击）在这一刻归零。作用域由 ruleset 声明，
      // core 不硬编码哪个计数器属于每回合。
      resetTurnCounters(s.me, ruleset);
      s.activePlayer = s.activePlayer === 'me' ? 'opponent' : 'me';
      // 【瞬念召唤】在这层**有意不实现 *，不是漏了——两个时点都一样。
      //
      // 浅模拟只透出 deckCount， *看不到牌库内容 *（见本文件开头的说明），而瞬念召唤
      // 要「从牌组里挑出那张满足条件的牌」。没有内容就没有可挑的对象，凭空造一张
      // 出来等于给候选白送一个免费随从。
      //
      // 再者「自己的回合开始时」那一类连落点都没有：本层没有回合开始阶段（不抽牌。
      // 不涨费、不回费），换手方就是上面那血 activePlayer 翻转。
      //
      // 真实结算在 adapter/mock-game.js：ownTurnStart 场 beginTurn 尾部，
      // ownTurnEnd 场 resolveTurnEnd 的 (a2)。两边的判定共用 core/transcend.js，
      // 所以「什么条件能拉」只有一份实现，这里缺的只是牌库内容。
      break;
    }
  }

  return s;
}
