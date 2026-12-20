// 合法动作枚举 + 校验 + 本地浅模拟。
//
// 不变量 I2 的实现点：LLM 只能从 enumerateActions 的产物里选，非法动作在结构上不可能出现。
// 接真实引擎时，若引擎已提供合法动作列表，可让 adapter 直接给出，本文件只做二次校验。
//
// 方案 B：本文件不 import 任何具体游戏的模块。ruleset 由调用方（game-loop）注入，
// 动作类型、资源池名、进化回合门槛全部读自它。core 只认 grants 标记，不认关键词字面。

import { actionKey } from './types.js';
import { playCost, usesEnhance, resetTurnCounters, fusionMaterialOk, playModesOf, playAsCard, summonHandCopyPool, gatePasses, hasEvidenceAmuletSlot, isEvidenceAmuletCard } from './dynamic.js';
import { expandEffects, effectsFor, effectsOf } from './effects.js';
import { damageUnit, applyDamageOps, revertTempBuffs, entrantMatches, expireMarkedDeaths, hurtLeader } from './damage.js';
import { applySummonOps } from './summon.js';
import { applyToHandOps } from './tohand.js';
import { simulateDrawCounts, fatigueDamageSum } from './draw.js';
import { tickEmblems } from './emblem.js';
import { resolveUnfiredOps } from './unfired.js';
import { resolveRandomPickOps } from './randompick.js';
import { attackPolicyOf, cannotAttackAtAll, hasLastWords, turnEndHurtOf } from './states.js';
import { executeTurnAction, hasGrant, extraPpActionTypeOf } from './step-engine.js';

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
  const applyFor = (targetSide, targetType) => {
    if (!targetSide) return;
    const r = simulateDrawCounts(targetSide.deckCount, targetSide.hand?.length ?? targetSide.handCount ?? 0, ops, ruleset, {
      self: side,
      target: targetType,
      ...(opts.spent ? { spent: opts.spent } : {}),
    });
    if (r.drawn > 0) {
      const deck = Number(targetSide.deckCount);
      if (Number.isFinite(deck)) targetSide.deckCount = Math.max(0, deck - r.drawn);
    }
    if (r.fatigue > 0) {
      targetSide.health -= fatigueDamageSum(targetSide.fatigue ?? 0, r.fatigue);
      targetSide.fatigue = (targetSide.fatigue ?? 0) + r.fatigue;
    }
  };
  applyFor(side, 'self');
  if (opts.foe && ops.some((o) => o?.op === 'draw' && o.to === 'foe')) {
    applyFor(opts.foe, 'foe');
  }
}

/** 场面标记判定（与 step-engine / mock-game 同源）。 */
const has = hasGrant;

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
        if (o.when.ownTurn === true && extra?.ownTurn === false) return false;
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
  simSweepWatchers(opp, me, 'onUnitEnter', ['enemy'], entrant, ruleset, { ...(extra ?? {}), ownTurn: false });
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
/** 有效【守护】：同时持有【潜行】或【威慑】时自身不可被主动指定，不参与守护阻挡。 */
const isActiveGuard = (m) => has(m, 'guard') && !has(m, 'stealth') && !has(m, 'ward');

function attackableIndices(board, attacker) {
  // 攻击限制状态只封住「随从」这一维时，可选随从集合为空（「无法攻击随从」）。
  // 旧口径的 cannotAttack 场 states.js 里等价于两维皆封，这里一并落到空集。
  if (!attackPolicyOf(attacker).followers) return [];
  const guards = board
    .map((m, i) => (isActiveGuard(m) ? i : -1))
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
  // 潜行与威慑单位不计入有效守护（与 `attackableIndices` 同口径）。
  const guarded = oppBoard.some((m) => (m?.health ?? 0) > 0 && isActiveGuard(m));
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
  // 条件全选模式（如 10823310 相伴相随的日常、10771310 跑酷、10962310 铭刻之约、10623310/10633310 爆能全发动）
  const boardMin = Number(decl?.allWhen?.boardCardMin);
  if (me && Number.isFinite(boardMin) && boardMin > 0) {
    const onField = (Array.isArray(me.board) ? me.board.length : 0) + (Array.isArray(me.amulets) ? me.amulets.length : 0);
    if (onField >= boardMin) return [{ modeIndexes: live.slice() }];
  }
  if (me && decl?.modesAllGate && gatePasses(decl.modesAllGate, me)) {
    return [{ modeIndexes: live.slice() }];
  }
  if (me && effectsOf(card)?.enhance?.allModes === true && usesEnhance(card, me)) {
    return [{ modeIndexes: live.slice() }];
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
  // 己方已有【证据】栏位时，证据护符入场是合并进那一格（不占新格），满场也能打。
  const evidenceSlotOpen = boardFull && hasEvidenceAmuletSlot(me);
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
      // 例外：【证据】护符合并进已有证据栏位，不占新格。
      if (boardFull && (pm.cardType === 'follower' || pm.cardType === 'amulet')) {
        const mergesEvidence = pm.cardType === 'amulet'
          && evidenceSlotOpen
          && isEvidenceAmuletCard(card.tribe, card.keywords, card.type);
        if (!mergesEvidence) continue;
      }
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
    // 守护封锁打脸；同时带【潜行】或【威慑】的守卫自己不可被指定，不构成封锁
    // （与 `leaderFaceDamage` / 结算层 `guard_blocks_leader` 同口径）。
    const leaderIsOpen =
      !opp.board.some((x) => isActiveGuard(x)) || has(m, 'ignoreGuard');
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
  const ppType = extraPpActionTypeOf(ruleset);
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
 * 浅模拟里的【亡者召还_N】：只结算入场广播（不占场、不造假身材，见原设计注释）。
 */
function simUndeadReturn(me, opp, ops, emblemsBefore, ruleset) {
  const revivedHere = [];
  for (const o of ops) {
    if (o?.op !== 'undeadReturn') continue;
    const limit = Number(o.cost);
    if (!Number.isFinite(limit)) continue;
    const cap = Number(ruleset?.boardMax ?? ruleset?.raw?.board?.max ?? 5);
    let slots = Math.max(0, cap - ((me.board?.length ?? 0) + (me.amulets?.length ?? 0)));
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
}

/**
 * 浅模拟里的回合结束快进（触发回合开始/结束/对手回合结束时点、倒计数、到期债与翻手）。
 */
function simEndTurn(s, ruleset) {
  const me = s.me;
  const opp = s.opponent;
  const snapshot = [...me.board, ...(me.amulets ?? []), ...(me.emblems ?? [])];
  const onField = (u) =>
    me.board.includes(u) || (me.amulets ?? []).includes(u) || (me.emblems ?? []).includes(u);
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
  {
    const expired = tickEmblems(me);
    if (expired.length) {
      simLastWords(me, opp, { foeDeaths: [], selfDeaths: expired }, ruleset);
    }
  }
  me.attackedLeaderLastTurn = me.attackedLeaderThisTurn === true;
  me.attackedLeaderThisTurn = false;
  {
    const hurt = (me.board ?? []).filter((u) => u && u.health > 0 && turnEndHurtOf(u));
    if (hurt.length) {
      for (const u of hurt) {
        const debt = turnEndHurtOf(u);
        if (debt.leader > 0) {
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
  revertTempBuffs(me);
  for (const u of me.board ?? []) {
    if (!u) continue;
    u.summonedThisTurn = false;
    u.hasAttackedThisTurn = false;
    u.attackedThisTurn = false;
    u.attacksLeft = Math.max(1, Number(u.attacksPerTurn) || 1);
    u.canAttack = (Number(u.attack) || 0) > 0;
  }
  me.attackedThisTurn = false;
  {
    const expiring = expireMarkedDeaths(me, 'ownTurnEnd');
    if (expiring.length) simLastWords(me, opp, { foeDeaths: [], selfDeaths: expiring }, ruleset);
  }
  resetTurnCounters(s.me, ruleset);
  s.activePlayer = s.activePlayer === 'me' ? 'opponent' : 'me';
}

function makeSimEnv(s, ruleset) {
  const me = s.me;
  const opp = s.opponent;
  let pendingPlayDeaths = null;
  let uidSeq = 0;

  return {
    strictChecks: false,
    side: 'me',
    rng: null,
    destroyBeforeActivateWatchers: true,
    payResource(self, pay) {
      self.resource -= pay;
    },
    syncHand(self, hand) {
      if (Array.isArray(hand)) self.handCount = hand.length;
    },
    withOwnHand(_self, _hand, fn) {
      return fn();
    },
    nextUid(tag, card) {
      uidSeq += 1;
      return `sim-${tag}-${me.board.length}-${me.amulets?.length ?? 0}-${uidSeq}-${card?.cardId ?? 'x'}`;
    },
    expandPlayOps(asCard, action, enhanced) {
      return resolveRandomPickOps(
        expandEffects(effectsOf(asCard), {
          chosenTarget: action.targetIndex,
          chosenZone: action.targetZone,
          modeIndex: action.modeIndex,
          modeIndexes: action.modeIndexes,
          enhance: enhanced,
        }),
        null,
      );
    },
    runPlayDamage(ops, card, _asCard, _action, _enhanced, selfUnit, batchSpent) {
      pendingPlayDeaths = applyDamageOps(me, opp, ops, selfUnit, ruleset, {
        card,
        ctx: { spent: batchSpent },
      });
    },
    afterPlaySummon(added, _asCard, _action, _enhanced, _selfUnit, ops, emblemsBefore) {
      for (const u of added) {
        if (u.cardType === 'amulet') continue;
        if ((Number(u.health) || 0) <= 0) continue;
        simFireUnitEnter(me, opp, u, ruleset, { onlyEmblems: emblemsBefore });
      }
      simUndeadReturn(me, opp, ops, emblemsBefore, ruleset);
    },
    afterPlayToHand(_gained, _morphed, _asCard, _action, _enhanced, _selfUnit, ops, batchSpent) {
      simDraw(me, ops, ruleset, { spent: batchSpent, foe: opp });
    },
    flushPlayDeaths() {
      if (pendingPlayDeaths) {
        simLastWords(me, opp, pendingPlayDeaths, ruleset);
        pendingPlayDeaths = null;
      }
    },
    settleDeaths(role, deaths) {
      if (role === 'foe') simLastWords(opp, me, deaths, ruleset);
      else simLastWords(me, opp, deaths, ruleset);
    },
    fireUnitEnter(u, extra) {
      simFireUnitEnter(me, opp, u, ruleset, extra);
    },
    firePlayMinion(u) {
      simFirePlayMinion(me, opp, u, ruleset);
    },
    fireAttackWatchers(a, attackLeader) {
      simFireAttackWatchers(me, opp, a, ruleset, attackLeader);
    },
    sweepWatchers(phaseKey, buckets, entrant) {
      simSweepWatchers(me, opp, phaseKey, buckets, entrant, ruleset);
    },
    applyHandPassives(phase, u) {
      simApplyHandPassives(me, opp, phase, u, ruleset);
    },
    afterActivateToHand(_morphed, _u, ops, actSpent) {
      simDraw(me, ops, ruleset, { spent: actSpent, foe: opp });
    },
    afterEvolveSummon(evoAdded) {
      for (const a of evoAdded) {
        if (a.cardType !== 'amulet') simFireUnitEnter(me, opp, a, ruleset);
      }
    },
    afterEvolveToHand(_gained, _morphed, evoOps, _u, _phase, evoSpent, evoDeaths) {
      simDraw(me, evoOps, ruleset, { spent: evoSpent, foe: opp });
      simLastWords(me, opp, evoDeaths, ruleset);
    },
    onEarthRite(role, delta) {
      if (role !== 'self') return;
      for (let er = 0; er < delta; er += 1) {
        simApplyHandPassives(me, opp, 'onEarthRite', null, ruleset);
      }
    },
    onEndTurn() {
      simEndTurn(s, ruleset);
    },
  };
}

/**
 * 本地浅模拟：通过共享内核 `executeTurnAction` + 浅模式 env 推演当前动作的净状态变化。
 *
 * @returns {import('./types.js').GameState} 新状态（不修改入参）
 */
export function applyActionLocally(state, action, ruleset) {
  const s = forkForSim(state);
  executeTurnAction(s.me, s.opponent, s.me.hand, action, ruleset, makeSimEnv(s, ruleset));
  return s;
}
