// 召唤操作落地。
//
// 与 core/damage.js 同级的分工：effects.js 只回答「要召唤什么」，本文件负责把单位
// 真的放上场面（占位、上限、当回合能否行动）。谁挨打、血怎么减在 damage.js。
//
// 设计前提：召唤目标的身材在**构建期**由 tools/wb/extract-effects.js 内联进 effects
// （名字 → atk/life/keywords），所以这里不查卡库。这条约束让两个结算点——
// adapter/mock-game.js（真对局）与 core/legality.js（候选摘要用的浅模拟）——
// 可以各自独立工作，不必把卡库塞进 ruleset。
//
// 已知偏差：同一张卡上「伤害」与「召唤」的**文本先后顺序**在 effects 里丢失
// （两者存在不同数组）。当前一律先伤害后召唤。对「先伤害后召唤」的卡完全正确；
// 对「先召唤后伤害」的卡会漏算自己衍生物的伤亡，方向上属于**低估**，可接受。

import {
  gatePasses,
  gateSatisfied,
  payConsumeGate,
  hasEvidenceAmuletSlot,
  initEarthSigil,
  isEvidenceAmuletCard,
  placeAmuletWithStacking,
  bumpCounters,
  evolveByEffect,
} from './dynamic.js';

/**
 * 「召唤随机1个『A』或『B』」：把同一组的候选折成实际召唤的那一条。
 *
 * 候选在 effects 里写成多条带 `randomOne: true` 的 op（同组靠 randomGroup 区分）。
 * 必须在这一层折叠：交给 applySummonOps 逐条结算的话，A 和 B 会**各召唤一只**，
 * 凭空多出一个随从——这比漏算更糟，因为它是白送的场面。
 *
 * rng 由结算点决定：真引擎传 ctx.rng（对局可复现），浅模拟不传则取第一个候选
 * （确定性降级，评分稳定）。两边都走这一个函数，口径不会漂。
 */
export function collapseRandomSummons(ops, rng) {
  if (!Array.isArray(ops)) return [];
  const out = [];
  const pools = new Map();
  for (const op of ops) {
    if (op?.op === 'summon' && op.randomOne === true) {
      const key = String(op.randomGroup ?? 1);
      if (!pools.has(key)) pools.set(key, []);
      pools.get(key).push(op);
      continue;
    }
    out.push(op);
  }
  for (const pool of pools.values()) {
    const at = typeof rng === 'function'
      ? Math.min(pool.length - 1, Math.floor(rng() * pool.length))
      : 0;
    out.push(pool[at]);
  }
  return out;
}

/**
 * @param {object} side          我方（或结算方）状态，需有可写的 board 数组
 * @param {Array<object>} ops    expandEffects 的输出
 * @param {object} ruleset       提供 boardMax 与 grantsOf
 * @param {() => string} nextUid 单位 id 生成器（两个结算点各自维护序号）
 * @param {object} [opts]        门槛判据来源 `{ selfUnit, foe }`；`self` 缺省取 side。
 *        条件句（「若自己的主战者的生命值大于对手…则召唤2个『蝙蝠』」）是整条 op
 *        发生或不发生，必须在这里判；漏传上下文时一律按不成立处理（漏算，不误算）。
 *        另可传 `rng`：只用于折叠 `randomOne` 候选组。
 * @returns {Array<object>} 新上场的单位（含护符）
 */
export function applySummonOps(side, ops, ruleset, nextUid, opts = {}) {
  const added = [];
  if (!side || !Array.isArray(side.board)) return added;

  const gateSelf = opts.self ?? side;
  // 消耗型门槛（【土之秘术_N】）的记账本。一次调用 = 一个结算批次；调用方若与伤害
  // 通道共用同一本账（opts.spent），同一张卡上的同一门槛就只扣一次。
  const ctx = { spent: opts.spent instanceof Set ? opts.spent : new Set(), handCards: opts.handCards ?? null };

  const cap = Number(ruleset?.boardMax ?? ruleset?.raw?.board?.max ?? 5);
  // 场面格是随从与护符共享的：漏算护符会让「场上已经 5 张」时还能再召唤。
  const used = () => side.board.length + (side.amulets?.length ?? 0);

  for (const op of collapseRandomSummons(ops, opts.rng)) {
    // selfCopy（「召唤N个**本随从**的复制随从」）与 summon 走同一条落场通道：
    // 场面上多出来的东西、占格、监听器广播都一样，唯一差别是身材来源。
    if (op?.op !== 'summon' && op?.op !== 'selfCopy') continue;

    // 门槛分两段：先判成立，再付消耗。只判不付（原来这里只调 gateSatisfied）会让
    // 【土之秘术_1】召唤类的卡白吃门槛——土之印留在场上，后续任何土之秘术/土之印
    // 数量判据都会高估一遍，是**多算**。下面 evolveGate 那段早就走 payConsumeGate，
    // 两条门槛没有理由两套答案，所以这里补齐同一份实现（非消耗型 gate 不受影响）。
    if (op.gate) {
      const passGate = gateSatisfied(op.gate, gateSelf, opts.selfUnit ?? null, opts.foe ?? null, ruleset, ctx);
      if (!passGate) continue;
      if (op.gate.consume === true && !payConsumeGate(op.gate, gateSelf, ruleset, ctx)) continue;
    }

    const count = Number(op.count);
    if (!Number.isFinite(count) || count <= 0) continue;

    // 复制源：结算中的本随从。它在入场曲阶段可能已经死掉（自毁代价）或根本
    // 没有实体（浅模拟不传 selfUnit），两种都不该复制——静默跳过。
    const copySrc = op.op === 'selfCopy' ? opts.selfUnit : null;
    if (op.op === 'selfCopy' && (!copySrc || copySrc.cardType === 'amulet' || (Number(copySrc.health) || 0) <= 0)) {
      continue;
    }

    // 「召唤1张『X』」的目标可以是护符（海盗旗、月影指环…）。护符不能攻击、
    // 不参与进化，且带【吟唱_N】倒计数——这些都靠 op.type/countdown 内联过来。
    const isAmulet = !copySrc && op.type === 'amulet';
    const noLastWords = op.loseLastWords === true || copySrc?.noLastWords === true;
    const rawKeywords = copySrc
      ? [...(copySrc.keywords ?? [])]
      : (Array.isArray(op.keywords) ? op.keywords : []);
    const keywords = noLastWords ? rawKeywords.filter((k) => k !== '谢幕曲') : rawKeywords;
    // 关键词 → 场面标记。**复制体只继承本随从当前已经带上的场面标记**
    // （守护 / 疾驰 / 屏障…）——「复制」复制的是场面状态，不是卡面。
    // 这里不能再叠加 `keywords → grantsOf` 的投影：`keywords` 是卡面词提取，会把
    // 「【入场曲】【连击_3】本随从获得【疾驰】」这种条件授予当成无条件能力，让复制体
    // 白得召唤失调豁免（和出牌路径 `grantsFor` 踩的是同一个坑，见 §8.36）。
    // 非复制分支的 `op.keywords` 来自效果数据里的衍生物定义（没有 effects/gate），
    // 仍然按 keywords 推。
    const marks = copySrc
      ? [...new Set(copySrc.grants ?? [])]
      : [...new Set(keywords.flatMap((k) => ruleset?.grantsOf?.(k) ?? []))];
    const tempMarks = copySrc
      ? [...new Set(copySrc.tempGrants ?? [])]
      : [];
    const statsFromSrc = !copySrc && op.statsFrom === 'selfUnit' ? opts.selfUnit : null;
    const dAtk = Number.isFinite(Number(op.deltaAttack)) ? Math.trunc(Number(op.deltaAttack)) : 0;
    const dHp = Number.isFinite(Number(op.deltaHealth)) ? Math.trunc(Number(op.deltaHealth)) : 0;
    // 部分卡（如 10333110 真理的团结者【超进化时】）召唤的是进化/超进化前的原状态复制体，
    // 需扣除本次进化/超进化附加身材并还原 evolved/superEvolved 为 false。
    const preEvo = Boolean(copySrc && op.preEvolve === true);
    const evoSubAtk = preEvo
      ? (copySrc.superEvolved === true
        ? (Number(ruleset?.evolution?.superEvolve?.attackBonus ?? 3) || 3)
        : (copySrc.evolved === true ? (Number(ruleset?.evolution?.evolve?.attackBonus ?? 2) || 2) : 0))
      : 0;
    const evoSubHp = preEvo
      ? (copySrc.superEvolved === true
        ? (Number(ruleset?.evolution?.superEvolve?.healthBonus ?? 3) || 3)
        : (copySrc.evolved === true ? (Number(ruleset?.evolution?.evolve?.healthBonus ?? 2) || 2) : 0))
      : 0;
    const attack = isAmulet
      ? 0
      : Math.max(0, ((statsFromSrc ?? copySrc) ? (Number((statsFromSrc ?? copySrc).attack) || 0) : (Number(op.attack) || 0)) - evoSubAtk + dAtk);
    const health = isAmulet
      ? 1
      : (((statsFromSrc ?? copySrc) ? (Number((statsFromSrc ?? copySrc).health) || 1) : (Number(op.health) || 1)) - evoSubHp + dHp);
    if (health <= 0) continue;
    const maxHealth = isAmulet
      ? 1
      : (copySrc
        ? Math.max(health, (Number(copySrc.maxHealth ?? copySrc.health) || health) - evoSubHp + dHp)
        : health);

    // 「召唤…，【土之秘术_N】使其进化」：门槛管的是进化，不是召唤。
    // 判定放在 count 循环**外面**：一次召唤 2 只时土之印只该扣一次。
    // 消耗型门槛必须走 payConsumeGate（与伤害通道同一份实现）——只判不扣
    // 等于白吃门槛，而土之秘术的资源是场面上的护符堆叠，少扣一次就不会离场。
    const evolveMode = isAmulet ? null : (op.evolve === 'super' ? 'super' : op.evolve ? 'normal' : null);
    const evolveGate = op.evolveGate;
    let evolveOn = Boolean(evolveMode);
    if (evolveGate) {
      const passGate = gateSatisfied(
        evolveGate,
        gateSelf,
        opts.selfUnit ?? null,
        opts.foe ?? null,
        ruleset,
        ctx,
      );
      evolveOn = passGate && (
        evolveGate.consume
          ? payConsumeGate(evolveGate, gateSelf, ruleset, ctx)
          : true
      );
    }
    let alsoSelfDone = false;

    // 身份信息的来源分两种。复制体的 cardId 保留本随从的——「召唤1个**本随从**的
    // 复制随从」进场后仍要能被同名牌类判据（enterByName / boardHasName / 融合对象）
    // 认出来；原始费用也要照抄，否则「原始费用为N的卡牌」判不到复制体。
    const identity = copySrc
      ? {
        cardId: String(copySrc.cardId ?? copySrc.name ?? 'token'),
        name: copySrc.name ?? 'token',
        originalCost: Number(copySrc.originalCost ?? copySrc.cost) || 0,
        // 实际费用也照抄：复制体的「费用不为N」判据必须与本体同口径，
        // 缺了它，复制体上任何 cardCostNot 门槛都会一律判不成立（漏算）。
        cost: Number(copySrc.cost ?? copySrc.originalCost) || 0,
        tribe: Array.isArray(copySrc.tribe) ? [...copySrc.tribe] : [],
        cls: copySrc.cls ?? op.cls ?? null,
      }
      : {
        cardId: String(op.cardId ?? op.name ?? 'token'),
        name: op.name ?? 'token',
        originalCost: Number(op.cost) || (String(op.cardId) === '90001210' ? 1 : 0),
        cost: Number(op.cost) || (String(op.cardId) === '90001210' ? 1 : 0),
        tribe: Array.isArray(op.tribe) && op.tribe.length > 0
          ? [...op.tribe]
          : (String(op.cardId) === '90001210' ? ['证据'] : []),
        cls: op.cls ?? null,
      };
    const perTurn = copySrc
      ? Math.max(1, Number(copySrc.attacksPerTurn ?? copySrc.attackTimes) || 1)
      : Math.max(1, Number(op.attackTimes) || 1);
    const copiedEvolved = copySrc && !preEvo ? copySrc.evolved === true : false;
    const copiedSuperEvolved = copySrc && !preEvo ? copySrc.superEvolved === true : false;

    // 【证据】护符是合并进已有栏位（不占新格）：满场时也必须放行，否则「效果召唤证据」
    // 在 5 格满场时会被 cap 拦掉，与真实规则相反。
    const evidCard = isAmulet && isEvidenceAmuletCard(identity.tribe, keywords, 'amulet');

    for (let i = 0; i < count; i += 1) {
      // 逐次判：本次召唤自己就可能把「没有证据栏位」变成「有」，下一次它就能合并了。
      const mergeIntoEvidence = evidCard && hasEvidenceAmuletSlot(side);
      // 场面满了就不再召唤。真实规则是「放不下就不登场」，不是替换。
      if (!mergeIntoEvidence && used() >= cap) break;
      const uMarks = marks.slice();
      const uTempMarks = tempMarks.slice();
      const canActNow = uMarks.includes('rush') || uMarks.includes('canHitLeader')
        || uTempMarks.includes('rush') || uTempMarks.includes('canHitLeader');
      const u = {
        uid: nextUid(),
        cardId: identity.cardId,
        name: identity.name,
        // 原始费用：衍生物也有卡面费用，参与「战场上有原始费用为N的卡牌」的判定。
        originalCost: identity.originalCost,
        // 实际费用：与 adapter 的 makeUnit 同名字段，「费用不为N」判它。
        cost: identity.cost,
        ...(identity.cls ? { cls: identity.cls } : {}),
        attack,
        health,
        maxHealth,
        attacksPerTurn: perTurn,
        attacksLeft: perTurn,
        // 突进 / 疾驰：召唤当回合就能动（含复制体自身在 grants 或 tempGrants 上的突进/疾驰）。
        canAttack: !isAmulet && attack > 0 && canActNow,
        summonedThisTurn: true,
        hasAttackedThisTurn: false,
        grants: uMarks,
        ...(uTempMarks.length > 0 ? { tempGrants: uTempMarks } : {}),
        keywords: keywords.slice(),
        // 种族必须落在单位上：监听器的入场者过滤（「自己的巨像·随从进入战场时」）
        // 读的是 entrant.tribe，而召唤通道不从卡库取实例——构建期内联的 op.tribe
        // 是唯一来源。漏了它，衍生物进场时判不出种族，监听器静默失效。
        tribe: identity.tribe.slice(),
        // 召唤复制体必须完整继承来源随从的当前状态（含身材、进化、超进化、词条等）。
        evolved: copiedEvolved,
        ...(copiedSuperEvolved ? { superEvolved: true } : {}),
        ...(noLastWords ? { noLastWords: true } : {}),
      };
      if (isAmulet) {
        u.cardType = 'amulet';
        // 【吟唱_N】：演练引擎在自己回合**开始**时递减，归零即破坏。
        const cdv = Number(op.countdown);
        if (Number.isFinite(cdv) && cdv > 0) u.countdown = cdv;
        // 【土之印】护符自带 1 个土之印堆叠（stack=1，只占一格场地）。
        // 不走 player.counters：土之秘术读的是场面，镜像两份迟早漂移。
        initEarthSigil(u, ruleset);
        // 证据护符合并进已有栏位（stack 累加、重置本回合启动锁），其余护符追加新栏位。
        const placed = placeAmuletWithStacking(side, u, ruleset);
        added.push(placed.unit);
        // 异名证据接管栏位时旧卡离场：这条通道拿不到收尸回调，旧卡的【消失时】不会
        // 结算——已知偏差，与「效果召唤不发动入场曲」同一取舍。
      } else {
        side.board.push(u);
        // 【协作】数的是「随从登场」，召唤出来的也算（含衍生物、亡者召还、瞬念召唤——
        // 后者的落点同样是这里）。计数落点必须与 adapter 的「从手牌打出随从」一致，
        // 否则轻重两套引擎会算出不同的协作进度，而这种偏差不会报错。
        bumpCounters(side, 'UNIT_ENTER', u, ruleset);
        // 「召唤…，使其进化」：进化发生在**落场之后**，所以 +2/+2 叠在场面上的实例上。
        // 走 core/dynamic.js 的 evolveByEffect，与主动进化共用同一份数值与关键词授予，
        // 也自动继承 ruleset.byEffect.triggersAbilities=false——效果造成的进化不发动
        // 【进化时】（白送一次进化时效果会让斩杀凭空翻倍）。
        if (evolveOn) {
          const r = evolveByEffect(u, evolveMode, ruleset);
          // 效果造成的进化同样计入【奥义_N】【解放奥义_N】的进化次数——
          // 与 core/damage.js 的 selfEvolve / evolveBoard 同一口径，
          // 否则「召唤并使其进化」与「使其进化」两种写法会算出不同的奥义进度。
          if (r.ok) bumpCounters(side, 'EVOLVE', null, ruleset);
          // 「该随从和本随从进化」：本随从只进化一次，不随召唤只数重复。
          if (op.alsoSelf === true && !alsoSelfDone && opts.selfUnit) {
            const rs = evolveByEffect(opts.selfUnit, evolveMode, ruleset);
            if (rs.ok) bumpCounters(side, 'EVOLVE', null, ruleset);
            alsoSelfDone = true;
          }
        }
        // 【90061140 地害之兔】「本随从进入战场时，使自己的手牌中的随机1张费用最小的卡牌消失。本随从进化。」
        // 手牌打出走 onPlay；通过荒废的繁殖/拉碧妲赫特/徒然的证言/地害矫正者等召唤入场走这里，确保两边同源。
        if (String(u.cardId) === '90061140' && !u.evolved) {
          const handArr = Array.isArray(opts.handArr) ? opts.handArr : (Array.isArray(side.hand) ? side.hand : null);
          if (handArr && handArr.length > 0) {
            let minCost = Infinity;
            for (const hc of handArr) {
              const cv = Number(hc?.cost ?? hc?.originalCost ?? 99);
              if (cv < minCost) minCost = cv;
            }
            const cands = [];
            for (let hi = 0; hi < handArr.length; hi += 1) {
              const cv = Number(handArr[hi]?.cost ?? handArr[hi]?.originalCost ?? 99);
              if (cv === minCost) cands.push(hi);
            }
            if (cands.length > 0) {
              const pickAt = typeof opts.rng === 'function'
                ? cands[Math.min(cands.length - 1, Math.floor(opts.rng() * cands.length))]
                : cands[0];
              handArr.splice(pickAt, 1);
            }
          }
          const r = evolveByEffect(u, 'normal', ruleset);
          if (r.ok) bumpCounters(side, 'EVOLVE', null, ruleset);
        }
        // 【11024110 表里侦探·诺·莱芙】入场召唤复制体后的攻血大小条件授词条：
        // 攻 < 血 ⇒ 本体【虹吸】、复制【毁灭】；攻 > 血 ⇒ 本体【疾驰】、复制【守护】。
        if (String(u.cardId) === '11024110' && opts.selfUnit && String(opts.selfUnit.cardId) === '11024110') {
          const su = opts.selfUnit;
          const addGrant = (unit, g) => {
            if (!Array.isArray(unit.grants)) unit.grants = [];
            if (!unit.grants.includes(g)) unit.grants.push(g);
          };
          const sAtk = Number(su.attack) || 0;
          const sHp = Number(su.health) || 0;
          if (sAtk < sHp) {
            addGrant(su, 'drain');
            addGrant(u, 'bane');
          } else if (sAtk > sHp) {
            addGrant(su, 'canHitLeader');
            addGrant(su, 'rush');
            if (!su.hasAttackedThisTurn && sAtk > 0) su.canAttack = true;
            addGrant(u, 'guard');
          }
        }
      }
      added.push(u);
    }
  }

  return added;
}
