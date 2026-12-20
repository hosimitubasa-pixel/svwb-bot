// 唯一共享单步规则内核（领域纯函数，不 import adapter/ 或 knowledge/）。
//
// 收口对象：
//   - 浅模拟（src/core/legality.js 的 applyActionLocally）
//   - 完整对局（src/adapter/mock-game.js 的 applyToSide）
//
// 设计原则：
//   1. 所有公开可观测动作的确定性结算（费用/计数器/落场/交战/屏障/毁灭/虹吸/
//      进化与超进化属性/融合/启动/透支 PP/大游戏世界倒计数/earthRite 差值广播）
//      全项目只保留唯一一份实现，彻底消灭双引擎规则漂移。
//   2. 两套运行环境的差异（真实牌库洗牌抽牌、对手真实手牌、rng、事件流记录、
//      严格合法性拦截、以及浅模拟的 END_TURN 快进）统一通过轻量的 env 回调对象注入。

import {
  playCost,
  activeEnhanceCost,
  effectiveCost,
  projectUnit,
  bumpCounters,
  fusionMaterialOk,
  hasEvidenceAmuletSlot,
  initEarthSigil,
  isEvidenceAmuletCard,
  placeAmuletWithStacking,
  playModesOf,
  playAsCard,
  unitGrantsFor,
} from './dynamic.js';
import { expandEffects, evolutionPhases, rememberEffects, effectsFor, effectsOf } from './effects.js';
import { damageUnit, applyDamageOps, hurtLeader } from './damage.js';
import { applySummonOps } from './summon.js';
import { applyToHandOps } from './tohand.js';
import { emblemStatics } from './emblem.js';
import {
  attackPolicyOf,
  cannotAttackAtAll,
  SUPER_EVOLVE_IMMUNE,
  SUPER_EVOLVE_ATTACK_DAMAGE,
} from './states.js';

/** grants 与 tempGrants 一视同仁：后者是带时限的授予，判定时刻只看它还在不在。 */
export const hasGrant = (u, g) =>
  (Array.isArray(u?.grants) && u.grants.includes(g))
  || (Array.isArray(u?.tempGrants) && u.tempGrants.includes(g));

/** 突进类（rush 但无 canHitLeader）只能打单位；攻击限制状态再封住主战者这一维。 */
export const canHitLeader = (u) =>
  attackPolicyOf(u).leader
  && !(u.summonedThisTurn !== false && hasGrant(u, 'rush') && !hasGrant(u, 'canHitLeader'));

/** 消耗一次攻击机会（兼容「1回合可以攻击N次」）。 */
export function spendAttack(unit) {
  const left = Math.max(0, (unit.attacksLeft ?? 1) - 1);
  unit.attacksLeft = left;
  unit.hasAttackedThisTurn = true;
  unit.canAttack = left > 0;
}

export const extraPpGrant = (ruleset) => Math.max(1, Math.trunc(Number(ruleset?.extraPp?.grantsResource ?? 1)));
export const extraPpTotal = (ruleset) => Math.max(1, Math.trunc(Number(ruleset?.extraPp?.totalUses ?? 1)));

/** 从 ruleset 读取后攻补偿透支 PP 的动作类型名，不硬编码字面量。 */
export function extraPpActionTypeOf(ruleset) {
  const at = ruleset?.raw?.actionTypes;
  if (!at || typeof at !== 'object') return null;
  for (const [k, v] of Object.entries(at)) {
    if (k.startsWith('_')) continue;
    if (v && typeof v === 'object' && v.requiresExtraPp === true) return k;
  }
  return null;
}

/**
 * 从手牌卡实体构造统一的场面单位实例（浅模拟与完整对局唯一收口）。
 *
 * @param {object} card
 * @param {object} ruleset
 * @param {string} uid
 * @param {boolean} canActNow
 * @param {object|null} player
 */
export function buildUnitFromCard(card, ruleset, uid, canActNow, player) {
  const body = projectUnit(card, player);
  const atk = body.attack;
  const hp = body.health || 1;
  const perTurn = Math.max(1, Number(card.attackTimes) || 1);
  const timing = effectsOf(card)?.selfTiming ?? null;
  const marks = unitGrantsFor(card, ruleset, player ?? null);
  return {
    uid,
    cardId: String(card.cardId),
    name: card.name,
    cls: card.cls,
    tribe: Array.isArray(card.tribe) ? [...card.tribe] : [],
    originalCost: Number(card.originalCost ?? card.cost) || 0,
    cost: Number(card.cost) || 0,
    attack: atk,
    health: hp,
    maxHealth: hp,
    x: body.x ?? 0,
    canAttack: Boolean(canActNow),
    summonedThisTurn: true,
    hasAttackedThisTurn: false,
    attacksPerTurn: perTurn,
    attacksLeft: perTurn,
    grants: marks,
    keywords: card.keywords ?? [],
    evolved: false,
    hasActivatedThisTurn: false,
    ...(timing?.expire
      ? {
          expire: {
            at: timing.expire.at ?? 'ownTurnEnd',
            mode: timing.expire.mode === 'destroy' ? 'destroy' : 'vanish',
          },
        }
      : {}),
    ...(timing?.vanishOnLeave === true ? { vanishOnLeave: true } : {}),
    ...(card.noLastWords === true ? { noLastWords: true } : {}),
  };
}

/**
 * 「自己使用其他卡牌时，若战场上有原始费用为 X 的其他卡牌，则本护符的倒计数-1」
 * （10503210 大游戏世界），双引擎共用同一份实现。
 */
export function applyOwnCardPlayedCountdown(self, foe, played, entrant, ruleset, env) {
  if (!self || !Array.isArray(self.amulets) || self.amulets.length === 0) return;
  const x = Number(played?.originalCost ?? played?.cost);
  if (!Number.isFinite(x)) return;
  const costOf = (u) => Number(u?.originalCost ?? u?.cost);
  const matchAt = (list) => (list ?? []).some((u) => u && u !== entrant && costOf(u) === x);
  const dying = [];
  for (const a of self.amulets) {
    const dec = effectsFor(a.cardId ?? a.id)?.onOwnCardPlayed?.countdownDec
      ?? effectsOf(a)?.onOwnCardPlayed?.countdownDec;
    if (!Array.isArray(dec) || dec.length === 0) continue;
    if (!Number.isFinite(a.countdown)) continue;
    const inSelf = matchAt(self.board) || matchAt(self.amulets);
    const inFoe = matchAt(foe?.board) || matchAt(foe?.amulets);
    if (!inSelf && !inFoe) continue;
    a.countdown -= 1;
    if (a.countdown <= 0) dying.push(a);
  }
  if (dying.length) {
    self.amulets = self.amulets.filter((a) => !dying.includes(a));
    env.settleDeaths('self', { foeDeaths: [], selfDeaths: dying });
  }
}

function resolveUseExtraPp(self, action, ruleset, env) {
  const xp = ruleset?.extraPp;
  if (!env.strictChecks) {
    if (self.extraPp) {
      self.resource = Math.max(0, Math.trunc(Number(self.resource) || 0)) + extraPpGrant(ruleset);
      const xTotal = extraPpTotal(ruleset);
      const xUses = Math.min(xTotal, Math.max(0, Math.trunc(Number(self.extraPp.uses) || 0)) + 1);
      self.extraPp = { ...self.extraPp, uses: xUses, pending: true, available: false, usedThisTurn: true };
    }
    return { ok: true };
  }
  if (!xp) return { ok: false, note: 'no_extra_pp_in_ruleset' };
  if (env.seat !== (xp.side ?? 'second')) return { ok: false, note: 'extra_pp_not_this_seat' };
  const x = self.extraPp;
  if (!x) return { ok: false, note: 'no_extra_pp_state' };
  if (x.pending === true) return { ok: false, note: 'extra_pp_already_pending' };
  if (x.usedThisTurn === true) return { ok: false, note: 'extra_pp_already_used_this_turn' };
  if (x.available !== true) return { ok: false, note: 'extra_pp_not_available' };
  if ((Number(x.uses) || 0) >= extraPpTotal(ruleset)) return { ok: false, note: 'extra_pp_exhausted' };
  self.resource = Math.max(0, Math.trunc(Number(self.resource) || 0)) + extraPpGrant(ruleset);
  x.pending = true;
  x.available = false;
  x.usedThisTurn = true;
  return { ok: true };
}

function executeTurnActionCore(self, foe, hand, action, ruleset, env) {
  const extraPpType = extraPpActionTypeOf(ruleset);
  if (extraPpType && action?.type === extraPpType) {
    return resolveUseExtraPp(self, action, ruleset, env);
  }

  switch (action?.type) {
    case 'PLAY_CARD': {
      const card = hand?.[action.handIndex];
      if (!card) return { ok: false, note: 'hand_index_out_of_range' };
      const playMode = action.playMode ?? 'normal';
      const asCard = playAsCard(card, playMode);
      if (env.strictChecks && playMode !== 'normal' && asCard === card) {
        return { ok: false, note: 'invalid_play_mode' };
      }

      const statics = emblemStatics(self);
      const muteFollower = asCard.type === 'follower';
      const noEnhance = muteFollower && statics.has('suppressEnhance');
      const noOnPlay = muteFollower && statics.has('suppressOnPlay');
      const enhanced = playMode === 'normal' && !noEnhance ? (activeEnhanceCost(card, self) || false) : false;
      const pm = playModesOf(card, self, ruleset).find((m) => m.mode === playMode);
      const pay = noEnhance && playMode === 'normal'
        ? effectiveCost(card, self, ruleset)
        : (pm ? pm.cost : playCost(card, self, ruleset));

      if (env.strictChecks) {
        if (pay > self.resource) return { ok: false, note: 'not_enough_resource' };
        const onField = self.board.length + (self.amulets?.length ?? 0);
        // 【证据】护符入场是合并进已有栏位、不占新格：满场时也得放行，否则 5 格满场后
        // 再打一张证据会被误判成 board_full，与真实规则正好相反。
        const mergesEvidence = asCard.type === 'amulet'
          && isEvidenceAmuletCard(asCard.tribe, asCard.keywords, asCard.type)
          && hasEvidenceAmuletSlot(self);
        if ((asCard.type === 'follower' || asCard.type === 'amulet')
          && onField >= ruleset.boardMax && !mergesEvidence) {
          return { ok: false, note: 'board_full' };
        }
      }

      env.payResource(self, pay, ruleset);
      hand.splice(action.handIndex, 1);
      env.syncHand?.(self, hand);

      env.withOwnHand(self, hand, () => bumpCounters(self, 'PLAY_CARD', asCard, ruleset));

      let selfUnit = null;
      if (asCard.type === 'follower') {
        rememberEffects(card);
        const marks = unitGrantsFor(card, ruleset, self);
        const body = projectUnit(asCard, self);
        selfUnit = buildUnitFromCard(card, ruleset, env.nextUid('play', card), marks.includes('rush') && body.attack > 0, self);
        selfUnit.grants = marks;
        if (Number(card.fused) > 0) selfUnit.fusedCount = Number(card.fused);
        if (Array.isArray(card.fusedKinds) && card.fusedKinds.length > 0) {
          selfUnit.fusedKindCount = card.fusedKinds.length;
        }
        self.board.push(selfUnit);
        bumpCounters(self, 'UNIT_ENTER', selfUnit, ruleset);
      } else if (asCard.type === 'amulet') {
        if (playMode === 'normal') rememberEffects(card);
        const aug = buildUnitFromCard(card, ruleset, env.nextUid('amulet', card), false, self);
        aug.cardType = 'amulet';
        aug.canAttack = false;
        aug.hasAttackedThisTurn = true;
        aug.attack = 0;
        aug.health = 1;
        aug.maxHealth = 1;
        if (playMode !== 'normal') {
          aug.cost = Number(asCard?.cost ?? card.cost) || 0;
          aug.effects = effectsOf(asCard);
        }
        const cdv = Number(effectsOf(asCard)?.countdown);
        if (Number.isFinite(cdv) && cdv > 0) aug.countdown = cdv;
        initEarthSigil(aug, ruleset);
        // 证据护符合并进已有栏位（stack 累加、重置本回合启动锁），其余护符追加新栏位。
        const placed = placeAmuletWithStacking(self, aug, ruleset);
        selfUnit = placed.unit;
        // 异名证据接管栏位时旧卡离场：裁定「自己的战场上有『理想国·涅格尔赫亚』时使用
        // 『神域的物证』，消失时会发动」⇒ 走正常收尸通道（旧卡已带 vanished 标记）。
        if (placed.replaced) {
          env.settleDeaths?.('self', {
            foeDeaths: [],
            selfDeaths: [placed.replaced],
            damaged: [],
          });
        }
      }

      env.syncProjections?.(self, hand);
      const emblemsBefore = new Set(self.emblems ?? []);
      const batchSpent = new Set();
      env.initPlayBatch?.(batchSpent);

      const shiftedHandIndex = Number.isInteger(action.targetHandIndex)
        ? (action.targetHandIndex > action.handIndex ? action.targetHandIndex - 1 : action.targetHandIndex)
        : undefined;

      if (!noOnPlay) {
        env.beforeOnPlayDamage?.(asCard, action, enhanced, selfUnit, shiftedHandIndex, batchSpent);
        const ops = env.expandPlayOps(asCard, action, enhanced);
        if (ops.length > 0) {
          env.runPlayDamage(ops, card, asCard, action, enhanced, selfUnit, batchSpent);

          const added = applySummonOps(self, ops, ruleset, () => env.nextUid('summon', card), {
            self,
            selfUnit,
            foe,
            spent: batchSpent,
            handArr: hand,
            card,
            rng: env.rng,
          });
          env.afterPlaySummon?.(added, asCard, action, enhanced, selfUnit, ops, emblemsBefore, shiftedHandIndex, batchSpent);

          const morphed = [];
          const gained = applyToHandOps(hand, ops, ruleset, {
            self,
            selfUnit,
            foe,
            card,
            spent: batchSpent,
            handArr: hand,
            rng: env.rng,
            transformed: morphed,
            chosenHandIndex: shiftedHandIndex,
            ...env.toHandExtras?.(),
          });
          env.syncHand?.(self, hand);
          env.afterPlayToHand?.(gained, morphed, asCard, action, enhanced, selfUnit, ops, batchSpent);
        }
      }

      if (asCard.type === 'follower' && selfUnit && selfUnit.health > 0) {
        env.fireUnitEnter(selfUnit, { onlyEmblems: emblemsBefore });
        env.firePlayMinion(selfUnit);
      }
      if (asCard.type === 'spell') {
        env.sweepWatchers('onSpellCast', ['ally'], card);
      }
      if (enhanced) {
        env.sweepWatchers('onEnhanceUse', ['ally'], card);
      }

      env.flushPlayDeaths?.();
      env.onPlayCardAfter?.(card, selfUnit, pay, enhanced, playMode);
      applyOwnCardPlayedCountdown(self, foe, card, selfUnit, ruleset, env);
      return { ok: true };
    }

    case 'FUSION': {
      const card = hand?.[action.handIndex];
      if (!card) return { ok: false, note: 'hand_index_out_of_range' };
      const fus = effectsOf(card)?.fusion;
      if (!fus) return { ok: false, note: 'card_has_no_fusion' };
      if (env.strictChecks && card.fusedThisTurn === true) {
        return { ok: false, note: 'already_fused_this_turn' };
      }
      const mat = hand?.[action.materialIndex];
      if (!mat || action.materialIndex === action.handIndex) {
        return { ok: false, note: 'material_missing' };
      }
      if (env.strictChecks && !fusionMaterialOk(mat, fus.material)) {
        return { ok: false, note: 'material_type_mismatch' };
      }
      const pay = Number(fus.cost ?? 0);
      if (env.strictChecks && pay > self.resource) {
        return { ok: false, note: 'not_enough_resource' };
      }

      env.payResource(self, pay, ruleset);
      hand.splice(action.materialIndex, 1);
      env.syncHand?.(self, hand);
      card.fused = (card.fused ?? 0) + 1;
      card.fusedThisTurn = true;
      {
        const kinds = Array.isArray(card.fusedKinds) ? card.fusedKinds : [];
        const mid = String(mat.cardId ?? mat.id ?? '');
        if (mid && !kinds.includes(mid)) kinds.push(mid);
        card.fusedKinds = kinds;
      }

      if (fus.onFuse && typeof fus.onFuse === 'object') {
        const fuseOps = expandEffects({ onPlay: fus.onFuse });
        if (fuseOps.length) {
          const fuseSpent = new Set();
          const deaths = applyDamageOps(self, foe, fuseOps, null, ruleset, {
            ctx: { spent: fuseSpent },
            ...env.damageExtras?.(),
          });
          env.settleDeaths('self', deaths);
          applySummonOps(self, fuseOps, ruleset, () => env.nextUid('fuse', card), {
            self,
            foe,
            spent: fuseSpent,
            rng: env.rng,
          });
          env.checkOver?.();
        }
      }

      env.onEvent?.({ kind: 'FUSION', by: env.side, card: card.name, material: mat.name, cost: pay });
      env.sweepWatchers('onFuse', ['ally'], mat);
      return { ok: true };
    }

    case 'ACTIVATE': {
      const list = self.amulets ?? [];
      const u = list[action.amuletIndex ?? action.attackerIndex];
      if (!u) return { ok: false, note: 'unit_missing' };
      const act = effectsOf(u)?.activate;
      if (!act) return { ok: false, note: 'card_has_no_activate' };
      if (env.strictChecks && u.hasActivatedThisTurn === true) {
        return { ok: false, note: 'already_activated_this_turn' };
      }
      const pay = Number(act.cost ?? 0);
      if (env.strictChecks && pay > self.resource) {
        return { ok: false, note: 'not_enough_resource' };
      }

      env.payResource(self, pay, ruleset);
      u.hasActivatedThisTurn = true;
      {
        const tags = Array.isArray(u.tribe) && u.tribe.length ? u.tribe.map(String) : ['*'];
        const prev = Array.isArray(self.activatedTribesThisTurn) ? self.activatedTribesThisTurn : [];
        self.activatedTribesThisTurn = [...new Set([...prev, ...tags])];
      }

      const ops = expandEffects(effectsOf(u), {
        phase: 'onActivate',
        chosenTarget: action.targetIndex,
        chosenZone: action.targetZone,
      });
      if (ops.length) {
        const actSpent = new Set();
        const actDeaths = applyDamageOps(self, foe, ops, u, ruleset, {
          ctx: { spent: actSpent },
          ...env.damageExtras?.(),
        });
        env.settleDeaths('self', actDeaths);
        applySummonOps(self, ops, ruleset, () => env.nextUid('act', u), {
          self,
          selfUnit: u,
          foe,
          spent: actSpent,
          rng: env.rng,
        });
        const morphed = [];
        applyToHandOps(hand, ops, ruleset, {
          self,
          selfUnit: u,
          foe,
          spent: actSpent,
          rng: env.rng,
          transformed: morphed,
          chosenHandIndex: action.handIndex,
          ...env.toHandExtras?.(),
        });
        env.syncHand?.(self, hand);
        env.afterActivateToHand?.(morphed, u, ops, actSpent);
      }

      env.onEvent?.({ kind: 'ACTIVATE', by: env.side, unit: u.name, cost: pay });
      if (env.destroyBeforeActivateWatchers && act.selfDestroy) {
        self.amulets = list.filter((x) => x.uid !== u.uid);
        env.settleDeaths('self', { foeDeaths: [], selfDeaths: [u] });
      }
      env.sweepWatchers('onAllyActivate', ['ally'], u);
      env.applyHandPassives?.('onAllyActivate', u);
      if (!env.destroyBeforeActivateWatchers && act.selfDestroy) {
        const at = list.indexOf(u);
        if (at >= 0) list.splice(at, 1);
        env.settleDeaths('self', { foeDeaths: [], selfDeaths: [u] });
      }
      return { ok: true };
    }

    case 'ATTACK': {
      const a = self.board[action.attackerIndex];
      if (!a) return { ok: false, note: 'attacker_missing' };
      if (!a.canAttack || (Number(a.attack) || 0) <= 0) return { ok: false, note: 'cannot_attack' };
      if (cannotAttackAtAll(a)) return { ok: false, note: 'cannot_attack_by_effect' };
      const isActiveGuard = (u) => hasGrant(u, 'guard') && !hasGrant(u, 'stealth') && !hasGrant(u, 'ward');

      if (action.targetKind === 'LEADER') {
        if (env.strictChecks) {
          if (!hasGrant(a, 'ignoreGuard') && foe.board.some(isActiveGuard)) {
            return { ok: false, note: 'guard_blocks_leader' };
          }
          if (!canHitLeader(a)) return { ok: false, note: 'rush_cannot_hit_leader' };
        }
        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(self, foe, atkOps, a, ruleset, {
            attackTarget: null,
            attackLeader: true,
            ...env.damageExtras?.(),
          });
          env.settleDeaths('self', deaths);
        }
        env.fireAttackWatchers(a, true);
        const dealt = hurtLeader(foe, a.attack);
        if (hasGrant(a, 'drain') && dealt > 0) {
          const cap = Math.max(Number(self.maxHealth ?? ruleset?.leaderHealth ?? 20), self.health);
          self.health = Math.min(self.health + dealt, cap);
          self.leaderHealPulse = (Number(self.leaderHealPulse) || 0) + 1;
          env.settleLeaderHealWatchers?.('self');
        }
        self.attackedLeaderThisTurn = true;
        self.attackedThisTurn = true;
        env.onEvent?.({ kind: 'ATTACK', by: env.side, attacker: a.name, target: 'LEADER', damage: dealt });
      } else {
        if (!attackPolicyOf(a).followers) return { ok: false, note: 'cannot_attack_follower_by_effect' };
        const d = foe.board[action.targetIndex];
        if (!d) return { ok: false, note: 'target_missing' };
        if (env.strictChecks) {
          const guards = hasGrant(a, 'ignoreGuard')
            ? []
            : foe.board.filter(isActiveGuard);
          if (guards.length > 0 && !isActiveGuard(d)) return { ok: false, note: 'must_attack_guard' };
          if (hasGrant(d, 'ward') || hasGrant(d, 'stealth')) return { ok: false, note: 'target_untargetable' };
        }

        const atkOps = expandEffects(effectsFor(a.cardId), { phase: 'onAttack' });
        if (atkOps.length > 0) {
          const deaths = applyDamageOps(self, foe, atkOps, a, ruleset, {
            attackTarget: d,
            attackLeader: false,
            ...env.damageExtras?.(),
          });
          env.settleDeaths('self', deaths);
        }
        env.fireAttackWatchers(a, false);

        const clashSelfOps = expandEffects(effectsFor(a.cardId), { phase: 'onClash' });
        const clashFoeOps = expandEffects(effectsFor(d.cardId), { phase: 'onClash' });
        if (clashSelfOps.length > 0) {
          const deaths = applyDamageOps(self, foe, clashSelfOps, a, ruleset, {
            attackTarget: d,
            attackLeader: false,
            ...env.damageExtras?.(),
          });
          env.settleDeaths('self', deaths);
        }
        if (clashFoeOps.length > 0 && foe.board.includes(d) && d.health > 0 && a.health > 0) {
          const deaths = applyDamageOps(foe, self, clashFoeOps, d, ruleset, {
            attackTarget: a,
            attackLeader: false,
            ...env.damageExtras?.('foe'),
          });
          env.settleDeaths('foe', deaths);
        }

        self.attackedThisTurn = true;
        if (!foe.board.includes(d) || d.health <= 0 || !self.board.includes(a) || a.health <= 0) {
          const still0 = self.board.find((u) => u.uid === a.uid);
          if (still0) {
            spendAttack(still0);
            if (hasGrant(still0, 'stealth')) still0.grants = still0.grants.filter((x) => x !== 'stealth');
          }
          env.checkOver?.();
          return { ok: true };
        }

        const dmgToDefender = a.attack;
        const dmgToAttacker = d.attack;
        const barrierBlocked = hasGrant(d, 'barrier');
        const attackerBarrier = hasGrant(a, 'barrier');
        let defenderDied = damageUnit(d, dmgToDefender);
        damageUnit(a, dmgToAttacker);

        const clashDamaged = [];
        if (!barrierBlocked && dmgToDefender > 0) clashDamaged.push(d);
        if (!attackerBarrier && dmgToAttacker > 0) clashDamaged.push(a);

        const immuneDamage = SUPER_EVOLVE_IMMUNE && hasGrant(d, 'immuneDamage');
        const actualDrain = (barrierBlocked || immuneDamage) ? 0 : Math.max(0, Number(dmgToDefender) || 0);
        if (hasGrant(a, 'drain') && actualDrain > 0) {
          const cap = Math.max(Number(self.maxHealth ?? ruleset?.leaderHealth ?? 20), self.health);
          self.health = Math.min(self.health + actualDrain, cap);
          self.leaderHealPulse = (Number(self.leaderHealPulse) || 0) + 1;
        }
        if (!defenderDied && (hasGrant(a, 'destroy') || hasGrant(a, 'bane')) && !hasGrant(d, 'immuneDestroy')) {
          d.health = 0;
          defenderDied = true;
        }
        if (a.health > 0 && dmgToAttacker > 0 && !attackerBarrier && (hasGrant(d, 'destroy') || hasGrant(d, 'bane')) && !hasGrant(a, 'immuneDestroy')) {
          a.health = 0;
        }
        if (SUPER_EVOLVE_ATTACK_DAMAGE && defenderDied && a.superEvolved) hurtLeader(foe, 1);

        env.onEvent?.({
          kind: 'ATTACK',
          by: env.side,
          attacker: a.name,
          target: d.name,
          damage: dmgToDefender,
          retaliation: dmgToAttacker,
          defenderDied,
        });

        const deadFoe = foe.board.filter((u) => u.health <= 0);
        const deadSelf = self.board.filter((u) => u.health <= 0);
        foe.board = foe.board.filter((u) => u.health > 0);
        self.board = self.board.filter((u) => u.health > 0);
        env.settleDeaths('self', { foeDeaths: deadFoe, selfDeaths: deadSelf, damaged: clashDamaged });
      }

      const still = self.board.find((u) => u.uid === a.uid);
      if (still) {
        spendAttack(still);
        if (hasGrant(still, 'stealth')) still.grants = still.grants.filter((x) => x !== 'stealth');
      }
      env.checkOver?.();
      return { ok: true };
    }

    case 'EVOLVE': {
      const u = self.board[action.attackerIndex];
      if (!u) return { ok: false, note: 'unit_missing' };
      if (u.evolved) return { ok: false, note: 'already_evolved' };
      if (self.evolvedThisTurn) return { ok: false, note: 'already_evolved_this_turn' };
      const evo = ruleset.evolution;
      if (!evo) return { ok: false, note: 'ruleset_has_no_evolution' };
      const superMode = action.mode === 'super';
      const spec = superMode ? evo.superEvolve : evo.evolve;
      if (!spec) return { ok: false, note: 'mode_not_in_ruleset' };
      if (env.strictChecks && env.turnNo < (spec.fromTurn?.[env.seat] ?? Infinity)) {
        return { ok: false, note: 'evolution_not_open' };
      }
      const pool = superMode ? 'sepRemaining' : 'epRemaining';
      if ((self[pool] ?? 0) <= 0) return { ok: false, note: 'no_evolution_point' };

      self[pool] -= 1;
      u.attack += spec.atk ?? 0;
      u.maxHealth += spec.life ?? 0;
      u.health += spec.life ?? 0;
      u.evolved = true;
      if (superMode) {
        u.superEvolved = true;
        u.tempGrants = SUPER_EVOLVE_IMMUNE
          ? [...(u.tempGrants ?? []), 'immuneDamage', 'immuneDestroy']
          : (u.tempGrants ?? []);
      }
      self.evolvedThisTurn = true;
      const marks = (spec.grants ?? []).flatMap((n) => ruleset.grantsOf?.(n) ?? [n]);
      // 与现行 V 表训练口径保持一致，暂不切换至 tempGrants
      u.grants = [...new Set([...u.grants, ...marks])];
      if (marks.includes('rush')) u.canAttack = !u.hasAttackedThisTurn;

      const evoChosen = {
        chosenTarget: Number.isInteger(action.targetIndex) ? action.targetIndex : null,
        chosenZone: typeof action.targetZone === 'string' ? action.targetZone : null,
        modeIndex: Number.isInteger(action.modeIndex) ? action.modeIndex : undefined,
        modeIndexes: Array.isArray(action.modeIndexes) ? action.modeIndexes : undefined,
      };
      const evoPhases = evolutionPhases(effectsFor(u.cardId), action.mode);

      env.withOwnHand(self, hand, () => {
        for (const phase of evoPhases) {
          const evoOps = expandEffects(effectsFor(u.cardId), { phase, ...evoChosen });
          if (!evoOps.length) continue;
          const evoSpent = new Set();
          const preExtras = env.beforeEvolveDamage?.(evoOps, u, evoSpent) ?? {};
          const evoDamageOpts = {
            ctx: { spent: evoSpent },
            ...(preExtras.extras ? { extras: preExtras.extras } : {}),
            ...(preExtras.bounced ? { bounced: preExtras.bounced } : {}),
            ...(preExtras.copied ? { copied: preExtras.copied } : {}),
            ...env.damageExtras?.(),
          };
          const evoDeaths = applyDamageOps(self, foe, evoOps, u, ruleset, evoDamageOpts);
          env.afterEvolveDamage?.(evoDeaths, preExtras);

          const evoAdded = applySummonOps(self, evoOps, ruleset, () => env.nextUid('evo', u), {
            self,
            selfUnit: u,
            foe,
            spent: evoSpent,
            rng: env.rng,
          });
          env.afterEvolveSummon?.(evoAdded, u, phase, action);

          const morphed = [];
          const gained = applyToHandOps(hand, evoOps, ruleset, {
            self,
            selfUnit: u,
            foe,
            spent: evoSpent,
            rng: env.rng,
            transformed: morphed,
            ...env.toHandExtras?.(),
          });
          env.syncHand?.(self, hand);
          env.afterEvolveToHand?.(gained, morphed, evoOps, u, phase, evoSpent, evoDeaths);
        }
        bumpCounters(self, 'EVOLVE', null, ruleset);
      });

      env.onEvolveAfter?.(u, superMode, action);
      return { ok: true };
    }

    case 'END_TURN': {
      env.onEndTurn?.(self, foe, ruleset);
      return { ok: true };
    }

    default:
      return { ok: false, note: `unsupported_action_type: ${action?.type}` };
  }
}

/**
 * 统一执行一步回合内动作，并在收口统一按 `earthRiteFired` 差值广播手牌被动。
 *
 * @param {object} self
 * @param {object} foe
 * @param {Array} hand
 * @param {object} action
 * @param {object} ruleset
 * @param {object} env
 * @returns {{ ok: boolean, note?: string }}
 */
export function executeTurnAction(self, foe, hand, action, ruleset, env) {
  const beforeSelf = Number(self?.earthRiteFired) || 0;
  const beforeFoe = Number(foe?.earthRiteFired) || 0;
  const r = executeTurnActionCore(self, foe, hand, action, ruleset, env);
  const afterSelf = Number(self?.earthRiteFired) || 0;
  const afterFoe = Number(foe?.earthRiteFired) || 0;
  if (afterSelf > beforeSelf) env.onEarthRite?.('self', afterSelf - beforeSelf);
  if (afterFoe > beforeFoe) env.onEarthRite?.('foe', afterFoe - beforeFoe);
  return r;
}
