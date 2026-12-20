use crate::core::damage::{damage_unit, hurt_leader, DamageOpsResult};
use crate::core::draw::{fatigue_damage_sum, hand_max_of};
use crate::core::dynamic::{
  add_earth_sigil, bump_counters_fast, bump_hand_counters, card_counter_names, card_x_value,
  cls_name_matches, consume_earth_sigil, earth_sigil_total, init_earth_sigil,
};
use crate::core::effects::pin_zone;
use crate::core::emblem::remove_emblem;
use crate::core::registry::{CardRegistry, EmblemDef, StaticCard};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, grant_flags, intern_counter_key, ActorRef, CardType, CounterKey, Emblem,
  ExpireMark, HandCard, PlayerState, Unit, UnitRare,
};
use crate::core::states::has_grant;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

#[inline]
fn same_unit_actor(
  is_foe_zone: bool,
  is_amulet: bool,
  idx: usize,
  actor: Option<&ActorRef>,
  self_side: &PlayerState,
  foe: &PlayerState,
) -> bool {
  let Some(act) = actor else {
    return false;
  };
  match (is_foe_zone, is_amulet, act) {
    (false, false, ActorRef::SelfBoard(uid)) => {
      self_side.board.get(idx).is_some_and(|u| u.uid == *uid)
    }
    (false, true, ActorRef::SelfAmulet(uid)) => {
      self_side.amulets.get(idx).is_some_and(|u| u.uid == *uid)
    }
    (true, false, ActorRef::FoeBoard(uid)) => foe.board.get(idx).is_some_and(|u| u.uid == *uid),
    (true, true, ActorRef::FoeAmulet(uid)) => foe.amulets.get(idx).is_some_and(|u| u.uid == *uid),
    _ => false,
  }
}

#[derive(Debug, Clone)]
pub enum FastGateTerm {
  Counter {
    key: CounterKey,
    min: Option<i32>,
    max: Option<i32>,
    consume_slot: Option<u8>,
    negate: bool,
  },
  EarthSigil {
    min: i32,
    kw: Option<Arc<str>>,
    consume_slot: Option<u8>,
    negate: bool,
  },
  SuperEvolveUnlocked {
    negate: bool,
  },
  BoardHasEvolved {
    super_only: bool,
    negate: bool,
  },
  CardCostEq {
    val: i32,
    negate: bool,
  },
  CardCostNot {
    val: i32,
    negate: bool,
  },
  ActivatedTribe {
    tribe: Option<Arc<str>>,
    negate: bool,
  },
  OwnAmuletCount {
    min: i32,
    negate: bool,
  },
  HandCount {
    min: Option<i32>,
    max: Option<i32>,
    negate: bool,
  },
  LifeGtFoe {
    negate: bool,
  },
  SelfLifeMax {
    max: i32,
    negate: bool,
  },
  MaxPp {
    min: i32,
    negate: bool,
  },
  AttackedLeaderLastTurn {
    negate: bool,
  },
  NoAttackThisTurn {
    negate: bool,
  },
  CostCoverage {
    need_mask: i32,
    negate: bool,
  },
  OwnCardCost {
    min: i32,
    negate: bool,
  },
  OwnUnitCost {
    min: i32,
    negate: bool,
  },
  EnterByName {
    enter_key: Arc<str>,
    min: i32,
    negate: bool,
  },
  EnterTribeDistinct {
    tribe: Arc<str>,
    min: i32,
    negate: bool,
  },
  SourceFused {
    min: i32,
    negate: bool,
  },
  UnitEvolved {
    want: bool,
    negate: bool,
  },
  CardX {
    min: i32,
    negate: bool,
  },
}

#[derive(Debug, Clone, Default)]
pub enum FastGate {
  #[default]
  None,
  Term(FastGateTerm),
  All(Vec<FastGateTerm>),
  Any(Vec<FastGateTerm>),
}

impl FastGateTerm {
  #[inline]
  fn consume_slot(&self) -> Option<u8> {
    match self {
      Self::Counter { consume_slot, .. } | Self::EarthSigil { consume_slot, .. } => *consume_slot,
      _ => None,
    }
  }

  #[inline]
  pub fn passes(
    &self,
    self_side: &PlayerState,
    foe: &PlayerState,
    self_unit: Option<&Unit>,
    card: Option<&HandCard>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> bool {
    let (raw, neg) = match self {
      Self::Counter {
        key,
        min,
        max,
        negate,
        ..
      } => {
        let n = self_side.counters.get(key.as_str()).copied().unwrap_or(0);
        let ok = max.is_none_or(|h| n <= h) && min.is_none_or(|l| n >= l);
        (ok, *negate)
      }
      Self::EarthSigil {
        min,
        kw,
        negate,
        ..
      } => {
        let k_opt = kw.as_deref().or_else(|| ruleset.earth_sigil_keyword());
        let ok = earth_sigil_total(self_side, k_opt) >= *min;
        (ok, *negate)
      }
      Self::SuperEvolveUnlocked { negate } => (self_side.super_evolve_unlocked, *negate),
      Self::BoardHasEvolved { super_only, negate } => {
        let ok = if *super_only {
          self_side.board.iter().any(|u| u.super_evolved)
        } else {
          self_side.board.iter().any(|u| u.evolved)
        };
        (ok, *negate)
      }
      Self::CardCostEq { val, negate } => {
        let cost = self_unit.map(|u| u.cost).or_else(|| card.map(|c| c.cost));
        (cost.is_some_and(|c| c == *val), *negate)
      }
      Self::CardCostNot { val, negate } => {
        let cost = self_unit.map(|u| u.cost).or_else(|| card.map(|c| c.cost));
        (cost.is_some_and(|c| c != *val), *negate)
      }
      Self::ActivatedTribe { tribe, negate } => {
        let ok = match tribe.as_deref() {
          Some(tr) if !tr.is_empty() => self_side.activated_tribes_this_turn.contains(tr),
          _ => !self_side.activated_tribes_this_turn.is_empty(),
        };
        (ok, *negate)
      }
      Self::OwnAmuletCount { min, negate } => {
        let cnt = self_side
          .amulets
          .iter()
          .filter(|u| !u.health_defined || u.health > 0)
          .count() as i32;
        (cnt >= *min, *negate)
      }
      Self::HandCount { min, max, negate } => {
        let n = self_side
          .hand
          .as_ref()
          .map_or(self_side.hand_count, |h| h.len() as i32);
        let ok = min.is_none_or(|l| n >= l) && max.is_none_or(|h| n <= h);
        (ok, *negate)
      }
      Self::LifeGtFoe { negate } => (self_side.health > foe.health, *negate),
      Self::SelfLifeMax { max, negate } => (self_side.health <= *max, *negate),
      Self::MaxPp { min, negate } => (self_side.max_resource >= *min, *negate),
      Self::AttackedLeaderLastTurn { negate } => (self_side.cold.attacked_leader_last_turn, *negate),
      Self::NoAttackThisTurn { negate } => (!self_side.attacked_this_turn, *negate),
      Self::CostCoverage { need_mask, negate } => {
        let mask = self_side.counters.get("costUsed").copied().unwrap_or(0);
        ((*need_mask != 0) && (mask & *need_mask) == *need_mask, *negate)
      }
      Self::OwnCardCost { min, negate } => {
        let ok = self_side.board.iter().any(|u| u.original_cost >= *min)
          || self_side.amulets.iter().any(|u| u.original_cost >= *min);
        (ok, *negate)
      }
      Self::OwnUnitCost { min, negate } => {
        let ok = self_side.board.iter().any(|u| u.original_cost >= *min);
        (ok, *negate)
      }
      Self::EnterByName {
        enter_key,
        min,
        negate,
      } => {
        let n = self_side
          .counters
          .get(enter_key.as_ref())
          .copied()
          .unwrap_or(0);
        (n >= *min, *negate)
      }
      Self::EnterTribeDistinct {
        tribe,
        min,
        negate,
      } => {
        let mut n = 0_i32;
        for (_, tribes) in self_side.enter_log.0.iter() {
          if tribe.is_empty() || tribes.iter().any(|t| t == tribe.as_ref()) {
            n += 1;
          }
        }
        (n >= *min, *negate)
      }
      Self::SourceFused { min, negate } => {
        let fc = self_unit
          .map(|u| u.fused_count)
          .or_else(|| card.map(|c| c.fused))
          .unwrap_or(0);
        (fc >= *min, *negate)
      }
      Self::UnitEvolved { want, negate } => {
        let ok = self_unit.is_some_and(|u| u.evolved == *want);
        (ok, *negate)
      }
      Self::CardX { min, negate } => {
        let xv = if let Some(u) = self_unit {
          u.x
        } else if let Some(c) = card {
          card_x_value(c, Some(self_side), reg)
        } else {
          0
        };
        (xv >= *min, *negate)
      }
    };
    if neg { !raw } else { raw }
  }
}

impl FastGate {
  #[inline]
  pub fn check_no_pay(
    &self,
    self_side: &PlayerState,
    foe: &PlayerState,
    self_unit: Option<&Unit>,
    card: Option<&HandCard>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
    spent_mask: u64,
  ) -> bool {
    match self {
      Self::None => true,
      Self::Term(t) => {
        if let Some(slot) = t.consume_slot() {
          if (spent_mask & (1_u64 << slot)) != 0 {
            return true;
          }
        }
        t.passes(self_side, foe, self_unit, card, ruleset, reg)
      }
      Self::All(terms) => terms
        .iter()
        .all(|t| t.passes(self_side, foe, self_unit, card, ruleset, reg)),
      Self::Any(terms) => terms
        .iter()
        .any(|t| t.passes(self_side, foe, self_unit, card, ruleset, reg)),
    }
  }

  #[inline]
  fn check_and_pay(
    &self,
    self_side: &mut PlayerState,
    foe: &PlayerState,
    self_unit: Option<&Unit>,
    card: Option<&HandCard>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
    spent_mask: &mut u64,
  ) -> bool {
    match self {
      Self::None => true,
      Self::Term(t) => {
        if let Some(slot) = t.consume_slot() {
          let bit = 1_u64 << slot;
          if (*spent_mask & bit) != 0 {
            return true;
          }
          if !t.passes(self_side, foe, self_unit, card, ruleset, reg) {
            return false;
          }
          match t {
            FastGateTerm::Counter {
              key,
              min: Some(min),
              ..
            } => {
              let cur = self_side.counters.get(key.as_str()).copied().unwrap_or(0);
              if cur < *min {
                return false;
              }
              self_side.counters_mut().add_key(key.clone(), -*min);
              *spent_mask |= bit;
              true
            }
            FastGateTerm::EarthSigil { min, kw, .. } => {
              let k_opt = kw.as_deref().or_else(|| ruleset.earth_sigil_keyword());
              let (ok, _) = consume_earth_sigil(self_side, *min, k_opt);
              if ok {
                *spent_mask |= bit;
              }
              ok
            }
            _ => false,
          }
        } else {
          t.passes(self_side, foe, self_unit, card, ruleset, reg)
        }
      }
      Self::All(terms) => terms
        .iter()
        .all(|t| t.passes(self_side, foe, self_unit, card, ruleset, reg)),
      Self::Any(terms) => terms
        .iter()
        .any(|t| t.passes(self_side, foe, self_unit, card, ruleset, reg)),
    }
  }
}

#[derive(Debug, Clone, Default)]
pub struct FastWhere {
  pub max_attack: Option<i32>,
  pub min_attack: Option<i32>,
  pub max_health: Option<i32>,
  pub min_health: Option<i32>,
  pub tribe: Option<Arc<str>>,
  pub exclude_tribe: Option<Arc<str>>,
  pub name: Option<Arc<str>>,
  pub damaged: Option<bool>,
  pub cls: Option<Arc<str>>,
}

impl FastWhere {
  #[inline]
  fn is_empty(&self) -> bool {
    self.max_attack.is_none()
      && self.min_attack.is_none()
      && self.max_health.is_none()
      && self.min_health.is_none()
      && self.tribe.is_none()
      && self.exclude_tribe.is_none()
      && self.name.is_none()
      && self.damaged.is_none()
      && self.cls.is_none()
  }

  #[inline]
  fn matches(&self, u: &Unit) -> bool {
    if let Some(ma) = self.max_attack {
      if u.attack > ma {
        return false;
      }
    }
    if let Some(mi) = self.min_attack {
      if u.attack < mi {
        return false;
      }
    }
    if let Some(mh) = self.max_health {
      if u.health > mh {
        return false;
      }
    }
    if let Some(mi) = self.min_health {
      if u.health < mi {
        return false;
      }
    }
    if let Some(d) = self.damaged {
      let inj = u.health > 0 && u.health < u.max_health;
      if inj != d {
        return false;
      }
    }
    if let Some(ref tr) = self.tribe {
      if !u.tribe.iter().any(|t| t == tr.as_ref()) {
        return false;
      }
    }
    if let Some(ref etr) = self.exclude_tribe {
      if u.tribe.iter().any(|t| t == etr.as_ref()) {
        return false;
      }
    }
    if let Some(ref nm) = self.name {
      if u.name.as_ref() != nm.as_ref() {
        return false;
      }
    }
    if let Some(ref c) = self.cls {
      if !cls_name_matches(&u.cls, c.as_ref()) {
        return false;
      }
    }
    true
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastDmgTo {
  EnemyLeader,
  SelfLeader,
  SelfUnit,
  BothLeader,
  LowestLeader,
  EnemyFollowerAll,
  EnemyAll,
  AllFollower,
  OtherFollowerAll,
  EnemyFollowerChosen,
  EnemyAnyChosen,
  BoardCardChosen,
  EnemyFollowerRandom,
  EnemyTargetRandom,
  AttackTarget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastDestroyTo {
  EnemyFollowerChosen,
  BoardCardChosen,
  EnemyFollowerRandom,
  EnemyFollowerAll,
  AllFollower,
  SelfFollowerAll,
  SelfOtherCardAll,
  SelfFollowerChosen,
  SelfFollowerRandom,
  SelfCardRandom,
  SelfCard,
  AttackTarget,
  RandomEnemyFollowerExceptAttackTarget,
  OtherFollowerRandom,
  OtherFollowerAll,
  AllAmulet,
  EnemyAmuletAll,
  SelfAmuletAll,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastBuffTo {
  SelfUnit,
  Entrant,
  SelfFollowerAll,
  OtherSelfFollowerAll,
  SelfFollowerChosen,
  EnemyFollowerChosen,
  BoardCardChosen,
  EnemyFollowerAll,
  SelfFollowerRandom,
  SelfFollowerLeftmost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastGrantTo {
  SelfUnit,
  Entrant,
  AttackTarget,
  SelfFollowerAll,
  OtherSelfFollowerAll,
  SelfFollowerChosen,
  EnemyFollowerChosen,
  BoardCardChosen,
  EnemyFollowerAll,
  EnemyFollowerRandom,
  SelfFollowerRandom,
  SelfFollowerLeftmost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastHealTo {
  SelfLeader,
  SelfFollowerAll,
  SelfUnit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FastRestoreWhat {
  Pp,
  MaxPp,
  Ep,
  Sep,
}

#[derive(Debug, Clone)]
pub enum FastAmount {
  Fixed(i32),
  CardX,
  SelfAttack,
  EarthSigil(Option<Arc<str>>),
}

impl FastAmount {
  #[inline]
  fn eval(
    &self,
    self_side: &PlayerState,
    su_ref: Option<&Unit>,
    card: Option<&HandCard>,
    reg: &CardRegistry,
  ) -> i32 {
    match self {
      Self::Fixed(v) => *v,
      Self::CardX => {
        if let Some(u) = su_ref {
          u.x.max(0)
        } else if let Some(c) = card {
          card_x_value(c, Some(self_side), reg).max(0)
        } else {
          0
        }
      }
      Self::SelfAttack => su_ref.map_or(0, |u| u.attack.max(0)),
      Self::EarthSigil(kw) => earth_sigil_total(self_side, kw.as_deref()).max(0),
    }
  }
}

#[derive(Debug, Clone)]
pub enum FastDamageOp {
  Damage {
    to: FastDmgTo,
    amount: FastAmount,
    count: usize,
    distribute: bool,
    filter: FastWhere,
    gate: FastGate,
  },
  Destroy {
    to: FastDestroyTo,
    count: usize,
    via_vanish: bool,
    zone_own: bool,
    exclude_self: bool,
    filter: FastWhere,
    gate: FastGate,
  },
  Buff {
    to: FastBuffTo,
    atk: i32,
    hp: i32,
    count: usize,
    temp: bool,
    filter: FastWhere,
    gate: FastGate,
  },
  Grant {
    to: FastGrantTo,
    mask: u32,
    count: usize,
    limit: Option<usize>,
    temp: bool,
    filter: FastWhere,
    card_id: Option<Arc<str>>,
    name: Option<Arc<str>>,
    gate: FastGate,
  },
  Heal {
    to: FastHealTo,
    amount: FastAmount,
    gate: FastGate,
  },
  Restore {
    what: FastRestoreWhat,
    amount: i32,
    gate: FastGate,
  },
  EarthSigil {
    delta: i32,
    gate: FastGate,
  },
  HandCounter {
    key: CounterKey,
    amount: i32,
    one: bool,
    gate: FastGate,
  },
  PlayerCounter {
    key: CounterKey,
    amount: i32,
    gate: FastGate,
  },
  Cemetery {
    to_enemy: bool,
    delta: i32,
    gate: FastGate,
  },
  LeaderDamageUp {
    to_foe: bool,
    amount: i32,
    gate: FastGate,
  },
  LeaderMaxHealth {
    mode: u8, // 0=foe, 1=self, 2=both
    delta: i32,
    ratio: Option<f64>,
    set_val: Option<i32>,
    gate: FastGate,
  },
  GainEmblem {
    emblem_idx: usize,
    mode: u8, // 0=self, 1=foe, 2=both
    gate: FastGate,
  },
  RemoveEmblem {
    name: Arc<str>,
    gate: FastGate,
  },
  AmuletCountdownSelf {
    delta: i32,
    gate: FastGate,
  },
  SetAttack {
    to: u8, // 0=foeAll, 1=selfAll, 2=selfUnit
    atk: i32,
    cls: Option<Arc<str>>,
    gate: FastGate,
  },
  SetHealth {
    to: u8, // 0=foeAll, 1=selfAll, 2=selfUnit, 3=enemyFollowerChosen, 4=selfFollowerChosen, 5=boardCardChosen
    hp: i32,
    cls: Option<Arc<str>>,
    gate: FastGate,
  },
  DrawConsumeGateOnly {
    gate: FastGate,
  },
  NoOpConsumeOnly {
    gate: FastGate,
  },
}

#[derive(Debug, Clone)]
pub struct FastSummonOp {
  pub card_id: Arc<str>,
  pub card_id_num: u32,
  pub card_idx: Option<u16>,
  pub name: Arc<str>,
  pub cls: Arc<str>,
  pub enter_key: Option<Arc<str>>,
  pub tribe: Arc<Vec<String>>,
  pub keywords: Arc<Vec<String>>,
  pub is_amulet: bool,
  pub cost: i32,
  pub orig_cost: i32,
  pub attack: i32,
  pub health: i32,
  pub per_turn: i32,
  pub grants: u32,
  pub countdown: Option<i32>,
  pub count: usize,
  pub lose_last_words: bool,
  pub vanish_on_leave: bool,
  pub expire: Option<ExpireMark>,
  pub gate: FastGate,
}

#[derive(Debug, Clone)]
pub struct FastToHandOp {
  pub card_id: Arc<str>,
  pub card_id_num: u32,
  pub card_idx: Option<u16>,
  pub name: Arc<str>,
  pub cls: Arc<str>,
  pub tribe: Arc<Vec<String>>,
  pub keywords: Arc<Vec<String>>,
  pub card_type: CardType,
  pub cost: i32,
  pub attack: i32,
  pub health: i32,
  pub count: usize,
  pub lose_last_words: bool,
  pub gate: FastGate,
}

#[derive(Debug, Clone)]
pub struct FastDrawOp {
  pub to_foe: bool,
  pub count: i32,
  pub gate: FastGate,
}

#[derive(Debug, Clone)]
pub struct CompiledBatch {
  pub damage_ops: Vec<FastDamageOp>,
  pub summon_ops: Vec<FastSummonOp>,
  pub to_hand_ops: Vec<FastToHandOp>,
  pub draw_ops: Vec<FastDrawOp>,
  pub touches_foe: bool,
}

// ── 轻量运行时辅助 ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZT {
  SelfBoard(usize),
  SelfAmulet(usize),
  FoeBoard(usize),
  FoeAmulet(usize),
}

#[inline]
fn resolve_actor_zt(
  r: Option<&ActorRef>,
  self_side: &PlayerState,
  foe: &PlayerState,
) -> Option<ZT> {
  match r? {
    ActorRef::SelfBoard(uid) => self_side
      .board
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZT::SelfBoard),
    ActorRef::SelfAmulet(uid) => self_side
      .amulets
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZT::SelfAmulet),
    ActorRef::FoeBoard(uid) => foe
      .board
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZT::FoeBoard),
    ActorRef::FoeAmulet(uid) => foe
      .amulets
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZT::FoeAmulet),
    ActorRef::SelfEmblem(_) | ActorRef::Detached(_) => None,
  }
}

#[inline]
fn read_ro<'a>(zt: ZT, self_side: &'a PlayerState, foe: &'a PlayerState) -> Option<&'a Unit> {
  match zt {
    ZT::SelfBoard(i) => self_side.board.get(i),
    ZT::SelfAmulet(i) => self_side.amulets.get(i),
    ZT::FoeBoard(i) => foe.board.get(i),
    ZT::FoeAmulet(i) => foe.amulets.get(i),
  }
}

#[inline]
fn read_mut<'a>(
  zt: ZT,
  self_side: &'a mut PlayerState,
  foe: &'a mut PlayerState,
) -> Option<&'a mut Unit> {
  match zt {
    ZT::SelfBoard(i) => self_side.board_mut().get_mut(i),
    ZT::SelfAmulet(i) => self_side.amulets_mut().get_mut(i),
    ZT::FoeBoard(i) => foe.board_mut().get_mut(i),
    ZT::FoeAmulet(i) => foe.amulets_mut().get_mut(i),
  }
}

enum FoeAccess<'a> {
  Ro(&'a PlayerState),
  Rw(&'a mut PlayerState),
}

impl<'a> FoeAccess<'a> {
  #[inline]
  fn as_ro(&self) -> &PlayerState {
    match self {
      Self::Ro(p) => p,
      Self::Rw(p) => p,
    }
  }

  #[inline]
  fn as_mut(&mut self) -> &mut PlayerState {
    match self {
      Self::Ro(_) => unreachable!("self-only FastBatch attempted to mutate foe"),
      Self::Rw(p) => p,
    }
  }

  #[inline]
  fn is_rw(&self) -> bool {
    matches!(self, Self::Rw(_))
  }
}

#[inline]
fn read_mut_acc<'a>(
  zt: ZT,
  self_side: &'a mut PlayerState,
  foe_acc: &'a mut FoeAccess<'_>,
) -> Option<&'a mut Unit> {
  match zt {
    ZT::SelfBoard(i) => self_side.board_mut().get_mut(i),
    ZT::SelfAmulet(i) => self_side.amulets_mut().get_mut(i),
    ZT::FoeBoard(i) => foe_acc.as_mut().board_mut().get_mut(i),
    ZT::FoeAmulet(i) => foe_acc.as_mut().amulets_mut().get_mut(i),
  }
}

#[inline]
fn chosen_raw_fast(
  to_str: &str,
  self_side: &PlayerState,
  foe: &PlayerState,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) -> Option<ZT> {
  let idx = chosen_target?;
  let z = pin_zone(to_str, chosen_target, chosen_zone)?;
  match z {
    "own" => (idx < self_side.board.len()).then_some(ZT::SelfBoard(idx)),
    "foeAmulet" => (idx < foe.amulets.len()).then_some(ZT::FoeAmulet(idx)),
    "ownAmulet" => (idx < self_side.amulets.len()).then_some(ZT::SelfAmulet(idx)),
    _ => (idx < foe.board.len()).then_some(ZT::FoeBoard(idx)),
  }
}

#[inline]
fn chosen_unit_fast(
  to_str: &str,
  self_side: &PlayerState,
  foe: &PlayerState,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) -> Option<ZT> {
  let zt = chosen_raw_fast(to_str, self_side, foe, chosen_target, chosen_zone)?;
  read_ro(zt, self_side, foe)
    .filter(|u| if matches!(zt, ZT::SelfAmulet(_) | ZT::FoeAmulet(_)) { !u.destroyed } else { u.health > 0 })
    .map(|_| zt)
}

struct SmallIdxs {
  buf: [usize; 12],
  len: usize,
  heap: Option<Vec<usize>>,
}

impl SmallIdxs {
  #[inline]
  fn new() -> Self {
    Self {
      buf: [0; 12],
      len: 0,
      heap: None,
    }
  }

  #[inline]
  fn push(&mut self, v: usize) {
    if let Some(h) = self.heap.as_mut() {
      h.push(v);
    } else if self.len < 12 {
      self.buf[self.len] = v;
      self.len += 1;
    } else {
      let mut h = Vec::with_capacity(20);
      h.extend_from_slice(&self.buf);
      h.push(v);
      self.heap = Some(h);
    }
  }

  #[inline]
  fn as_slice(&self) -> &[usize] {
    if let Some(h) = self.heap.as_ref() {
      h.as_slice()
    } else {
      &self.buf[..self.len]
    }
  }

  #[inline]
  fn as_mut_slice(&mut self) -> &mut [usize] {
    if let Some(h) = self.heap.as_mut() {
      h.as_mut_slice()
    } else {
      &mut self.buf[..self.len]
    }
  }

  #[inline]
  fn is_empty(&self) -> bool {
    self.as_slice().is_empty()
  }

  #[inline]
  fn len(&self) -> usize {
    self.as_slice().len()
  }

  #[inline]
  fn remove(&mut self, pos: usize) -> usize {
    if let Some(h) = self.heap.as_mut() {
      h.remove(pos)
    } else {
      let v = self.buf[pos];
      for i in pos..(self.len - 1) {
        self.buf[i] = self.buf[i + 1];
      }
      self.len -= 1;
      v
    }
  }

  #[inline]
  fn collect_pool(board: &[Unit], filter: &FastWhere) -> Self {
    let mut out = Self::new();
    let empty = filter.is_empty();
    for (i, u) in board.iter().enumerate() {
      if u.health > 0 && (empty || filter.matches(u)) {
        out.push(i);
      }
    }
    out
  }
}

fn pick_target_fast(board: &[Unit], cands: &mut SmallIdxs, count: usize) -> SmallIdxs {
  let mut picked = SmallIdxs::new();
  if count == 0 || cands.is_empty() {
    return picked;
  }
  for _ in 0..count {
    if cands.is_empty() {
      break;
    }
    cands.as_mut_slice().sort_by(|&a, &b| {
      board[a]
        .health
        .cmp(&board[b].health)
        .then_with(|| board[a].attack.cmp(&board[b].attack))
    });
    picked.push(cands.remove(0));
  }
  picked
}

fn pick_threat_fast(board: &[Unit], cands: &mut SmallIdxs, count: usize) -> SmallIdxs {
  let mut picked = SmallIdxs::new();
  if count == 0 || cands.is_empty() {
    return picked;
  }
  let score = |u: &Unit| -> f64 { (u.attack as f64) * 1.5 + (u.health as f64) * 0.5 };
  for _ in 0..count {
    if cands.is_empty() {
      break;
    }
    cands.as_mut_slice().sort_by(|&a, &b| {
      let ix = if has_grant(&board[a], grant_flags::IMMUNE_DESTROY) {
        1
      } else {
        0
      };
      let iy = if has_grant(&board[b], grant_flags::IMMUNE_DESTROY) {
        1
      } else {
        0
      };
      ix.cmp(&iy)
        .then_with(|| {
          score(&board[b])
            .partial_cmp(&score(&board[a]))
            .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| board[b].attack.cmp(&board[a].attack))
    });
    picked.push(cands.remove(0));
  }
  picked
}

#[inline]
fn best_own_fast(board: &[Unit], cands: &mut SmallIdxs, limit: Option<usize>) -> usize {
  cands.as_mut_slice().sort_by(|&a, &b| {
    board[b]
      .attack
      .cmp(&board[a].attack)
      .then_with(|| board[b].health.cmp(&board[a].health))
  });
  let total = cands.len();
  match limit {
    Some(n) => total.min(n),
    None => total,
  }
}

#[inline]
fn strike_zt(
  zt: ZT,
  amt: i32,
  self_side: &mut PlayerState,
  foe_acc: &mut FoeAccess<'_>,
  damaged: &mut Vec<ActorRef>,
) {
  let actor_uid = read_ro(zt, self_side, foe_acc.as_ro()).map(|u| u.uid.clone());
  let Some(u) = read_mut_acc(zt, self_side, foe_acc) else {
    return;
  };
  let before = u.health;
  let dead = damage_unit(u, amt);
  if !dead && u.health < before {
    if let Some(uid) = actor_uid {
      let a = match zt {
        ZT::SelfBoard(_) => ActorRef::SelfBoard(uid),
        ZT::SelfAmulet(_) => ActorRef::SelfAmulet(uid),
        ZT::FoeBoard(_) => ActorRef::FoeBoard(uid),
        ZT::FoeAmulet(_) => ActorRef::FoeAmulet(uid),
      };
      damaged.push(a);
    }
  }
}

#[inline]
fn gain_emblem_fast(player: &mut PlayerState, ed_idx: usize, ruleset: &Ruleset, reg: &CardRegistry) {
  let Some(ed) = reg.emblems.get(ed_idx) else {
    return;
  };
  let cap = if ruleset.emblem_max > 0 {
    ruleset.emblem_max
  } else {
    5
  };
  if player.emblems.iter().any(|e| e.name == ed.name) {
    return;
  }
  if player.emblems.len() >= cap {
    return;
  }
  let eid = player.next_eid();
  player.emblems_mut().push(Emblem {
    eid,
    name: ed.name.clone(),
    countdown: ed.countdown,
    expired: false,
    body: ed.body.clone(),
    stacking: "ignore".to_string(),
    grant_card_id: ed.grant_card_id.clone(),
    unfired: Vec::new(),
    sim_fired: HashSet::new(),
    effects: None,
  });
}

#[derive(Default)]
pub struct FastSummoned {
  pub buf: [Option<Unit>; 5],
  pub len: usize,
  pub heap: Option<Vec<Unit>>,
}

impl FastSummoned {
  #[inline]
  pub fn is_empty(&self) -> bool {
    self.len == 0 && self.heap.as_ref().is_none_or(Vec::is_empty)
  }

  #[inline]
  pub fn push(&mut self, u: Unit) {
    if let Some(h) = self.heap.as_mut() {
      h.push(u);
    } else if self.len < 5 {
      self.buf[self.len] = Some(u);
      self.len += 1;
    } else {
      let mut v = Vec::with_capacity(8);
      for s in &mut self.buf {
        if let Some(x) = s.take() {
          v.push(x);
        }
      }
      v.push(u);
      self.len = 0;
      self.heap = Some(v);
    }
  }

  #[inline]
  pub fn for_each_live_board<F: FnMut(&Unit)>(&self, mut f: F) {
    if let Some(h) = self.heap.as_ref() {
      for u in h {
        if u.card_type != CardType::Amulet && u.health > 0 {
          f(u);
        }
      }
    } else {
      for u in self.buf[..self.len].iter().flatten() {
        if u.card_type != CardType::Amulet && u.health > 0 {
          f(u);
        }
      }
    }
  }

  #[inline]
  pub fn any_live_board<F: FnMut(&Unit) -> bool>(&self, mut f: F) -> bool {
    if let Some(h) = self.heap.as_ref() {
      h.iter().any(|u| u.card_type != CardType::Amulet && u.health > 0 && f(u))
    } else {
      self.buf[..self.len]
        .iter()
        .flatten()
        .any(|u| u.card_type != CardType::Amulet && u.health > 0 && f(u))
    }
  }
}

pub struct FastExecCtx<'a> {
  pub card: Option<&'a HandCard>,
  pub entrant: Option<&'a ActorRef>,
  pub self_unit: Option<&'a ActorRef>,
  pub attack_target: Option<&'a ActorRef>,
  pub attack_leader: bool,
  pub chosen_target: Option<usize>,
  pub chosen_zone: Option<&'a str>,
}

pub fn execute_fast_batch<U: FnMut(&str, &PlayerState) -> Arc<str>>(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
  next_uid: U,
  run_summon_and_hand: bool,
) -> (DamageOpsResult, FastSummoned) {
  let (result, spent_mask) =
    execute_fast_phase1_inner(batch, self_side, FoeAccess::Rw(foe), ruleset, reg, ctx);
  if !run_summon_and_hand {
    return (result, FastSummoned::default());
  }
  let summoned = execute_fast_post_damage_inner(
    batch,
    self_side,
    FoeAccess::Rw(foe),
    ruleset,
    reg,
    ctx,
    spent_mask,
    next_uid,
  );
  (result, summoned)
}

pub fn execute_fast_batch_self_only<U: FnMut(&str, &PlayerState) -> Arc<str>>(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
  next_uid: U,
  run_summon_and_hand: bool,
) -> (DamageOpsResult, FastSummoned) {
  debug_assert!(!batch.touches_foe);
  let (result, spent_mask) =
    execute_fast_phase1_inner(batch, self_side, FoeAccess::Ro(foe), ruleset, reg, ctx);
  if !run_summon_and_hand {
    return (result, FastSummoned::default());
  }
  let summoned = execute_fast_post_damage_inner(
    batch,
    self_side,
    FoeAccess::Ro(foe),
    ruleset,
    reg,
    ctx,
    spent_mask,
    next_uid,
  );
  (result, summoned)
}

#[inline]
pub fn execute_fast_phase1(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
) -> (DamageOpsResult, u64) {
  execute_fast_phase1_inner(batch, self_side, FoeAccess::Rw(foe), ruleset, reg, ctx)
}

/// 仅自身批次的 phase1（`batch.touches_foe == false` 时避免对对手态做 COW）。
#[inline]
pub fn execute_fast_phase1_self_only(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
) -> (DamageOpsResult, u64) {
  debug_assert!(!batch.touches_foe);
  execute_fast_phase1_inner(batch, self_side, FoeAccess::Ro(foe), ruleset, reg, ctx)
}

fn execute_fast_phase1_inner(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  mut foe_acc: FoeAccess<'_>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
) -> (DamageOpsResult, u64) {
  let mut result = DamageOpsResult::default();
  let mut spent_mask = 0_u64;
  let _ = (&read_mut,);

  // Phase 1: Damage & state ops
  for op in &batch.damage_ops {
    let gate = match op {
      FastDamageOp::Damage { gate, .. }
      | FastDamageOp::Destroy { gate, .. }
      | FastDamageOp::Buff { gate, .. }
      | FastDamageOp::Grant { gate, .. }
      | FastDamageOp::Heal { gate, .. }
      | FastDamageOp::Restore { gate, .. }
      | FastDamageOp::EarthSigil { gate, .. }
      | FastDamageOp::HandCounter { gate, .. }
      | FastDamageOp::PlayerCounter { gate, .. }
      | FastDamageOp::Cemetery { gate, .. }
      | FastDamageOp::LeaderDamageUp { gate, .. }
      | FastDamageOp::LeaderMaxHealth { gate, .. }
      | FastDamageOp::GainEmblem { gate, .. }
      | FastDamageOp::RemoveEmblem { gate, .. }
      | FastDamageOp::AmuletCountdownSelf { gate, .. }
      | FastDamageOp::SetAttack { gate, .. }
      | FastDamageOp::SetHealth { gate, .. }
      | FastDamageOp::DrawConsumeGateOnly { gate }
      | FastDamageOp::NoOpConsumeOnly { gate } => gate,
    };
    if !matches!(gate, FastGate::None) {
      let foe_ro = foe_acc.as_ro();
      let su_ref = ctx
        .self_unit
        .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
        .and_then(|zt| read_ro(zt, self_side, foe_ro))
        .or_else(|| match ctx.self_unit {
          Some(ActorRef::Detached(u)) => Some(u),
          _ => None,
        });
      // 注意：如果 check_and_pay 借用 self_side mut，需先解除 su_ref 借用
      let pass = if matches!(gate, FastGate::Term(t) if t.consume_slot().is_some()) {
        let su_clone_check = su_ref.map(|u| (u.cost, u.evolved, u.fused_count));
        if let Some((uc, ue, uf)) = su_clone_check {
          let mut tmp = Unit::default();
          tmp.cost = uc;
          tmp.evolved = ue;
          tmp.fused_count = uf;
          gate.check_and_pay(
            self_side,
            foe_ro,
            Some(&tmp),
            ctx.card,
            ruleset,
            reg,
            &mut spent_mask,
          )
        } else {
          gate.check_and_pay(
            self_side,
            foe_ro,
            None,
            ctx.card,
            ruleset,
            reg,
            &mut spent_mask,
          )
        }
      } else {
        gate.check_no_pay(self_side, foe_ro, su_ref, ctx.card, ruleset, reg, spent_mask)
      };
      if !pass {
        continue;
      }
    }

    match op {
      FastDamageOp::DrawConsumeGateOnly { .. } | FastDamageOp::NoOpConsumeOnly { .. } => {}
      FastDamageOp::Damage {
        to,
        amount,
        count,
        distribute,
        filter,
        ..
      } => {
        let amt = match amount {
          FastAmount::Fixed(v) => *v,
          other => {
            let foe_ro = foe_acc.as_ro();
            let su_ref = ctx
              .self_unit
              .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
              .and_then(|zt| read_ro(zt, self_side, foe_ro))
              .or_else(|| match ctx.self_unit {
                Some(ActorRef::Detached(u)) => Some(u),
                _ => None,
              });
            other.eval(self_side, su_ref, ctx.card, reg)
          }
        };
        let cnt = *count;
        match to {
          FastDmgTo::EnemyLeader => {
            hurt_leader(foe_acc.as_mut(), amt);
          }
          FastDmgTo::SelfLeader => {
            hurt_leader(self_side, amt);
          }
          FastDmgTo::SelfUnit => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              strike_zt(zt, amt, self_side, &mut foe_acc, &mut result.damaged);
            }
          }
          FastDmgTo::BothLeader => {
            hurt_leader(self_side, amt);
            hurt_leader(foe_acc.as_mut(), amt);
          }
          FastDmgTo::LowestLeader => {
            let foe_hp = foe_acc.as_ro().health;
            let lo = self_side.health.min(foe_hp);
            if self_side.health <= lo {
              hurt_leader(self_side, amt);
            }
            if foe_hp <= lo {
              hurt_leader(foe_acc.as_mut(), amt);
            }
          }
          FastDmgTo::EnemyAll => {
            let f = foe_acc.as_mut();
            if *distribute {
              let mut left = amt.max(0);
              while left > 0 {
                let Some(idx) = f.board.iter().position(|u| u.health > 0) else {
                  break;
                };
                let target = &mut f.board_mut()[idx];
                let dead = damage_unit(target, 1);
                if !dead {
                  result.damaged.push(ActorRef::FoeBoard(target.uid.clone()));
                }
                left -= 1;
              }
              if left > 0 {
                hurt_leader(f, left);
              }
            } else {
              hurt_leader(f, amt);
              for i in 0..f.board.len() {
                strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
          }
          FastDmgTo::EnemyFollowerAll => {
            if *distribute {
              let f = foe_acc.as_mut();
              let mut left = amt.max(0);
              while left > 0 {
                let Some(idx) = f.board.iter().position(|u| u.health > 0) else {
                  break;
                };
                let target = &mut f.board_mut()[idx];
                let dead = damage_unit(target, 1);
                if !dead {
                  result.damaged.push(ActorRef::FoeBoard(target.uid.clone()));
                }
                left -= 1;
              }
            } else {
              let flen = foe_acc.as_ro().board.len();
              for i in 0..flen {
                strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
          }
          FastDmgTo::AllFollower => {
            let si = SmallIdxs::collect_pool(&self_side.board, filter);
            for &i in si.as_slice() {
              strike_zt(ZT::SelfBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
            }
            let fi = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            for &i in fi.as_slice() {
              strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
            }
          }
          FastDmgTo::OtherFollowerAll => {
            for i in 0..self_side.board.len() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                strike_zt(ZT::SelfBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
            let flen = foe_acc.as_ro().board.len();
            for i in 0..flen {
              if !same_unit_actor(true, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
          }
          FastDmgTo::EnemyAnyChosen => {
            if pin_zone("enemyAnyChosen", ctx.chosen_target, ctx.chosen_zone) == Some("foeLeader") {
              hurt_leader(foe_acc.as_mut(), amt);
            } else if let Some(zt) = chosen_unit_fast(
              "enemyAnyChosen",
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              strike_zt(zt, amt, self_side, &mut foe_acc, &mut result.damaged);
            } else {
              let mut alive = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
              if !alive.is_empty() {
                let picked = pick_target_fast(&foe_acc.as_ro().board, &mut alive, cnt);
                for &i in picked.as_slice() {
                  strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
                }
              } else {
                hurt_leader(foe_acc.as_mut(), amt);
              }
            }
          }
          FastDmgTo::EnemyFollowerChosen | FastDmgTo::BoardCardChosen => {
            let to_s = if *to == FastDmgTo::BoardCardChosen {
              "boardCardChosen"
            } else {
              "enemyFollowerChosen"
            };
            if let Some(zt) = chosen_unit_fast(
              to_s,
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              strike_zt(zt, amt, self_side, &mut foe_acc, &mut result.damaged);
              let rest = cnt.saturating_sub(1);
              if rest > 0 {
                let mut pool = SmallIdxs::new();
                for (i, u) in foe_acc.as_ro().board.iter().enumerate() {
                  if u.health > 0 && zt != ZT::FoeBoard(i) {
                    pool.push(i);
                  }
                }
                let picked = pick_target_fast(&foe_acc.as_ro().board, &mut pool, rest);
                for &i in picked.as_slice() {
                  strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
                }
              }
            } else {
              let mut alive = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
              let picked = pick_target_fast(&foe_acc.as_ro().board, &mut alive, cnt);
              for &i in picked.as_slice() {
                strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
          }
          FastDmgTo::AttackTarget => {
            let live_zt = resolve_actor_zt(ctx.attack_target, self_side, foe_acc.as_ro())
              .filter(|&zt| read_ro(zt, self_side, foe_acc.as_ro()).is_some_and(|u| u.health > 0));
            if let Some(zt) = live_zt {
              strike_zt(zt, amt, self_side, &mut foe_acc, &mut result.damaged);
            } else if ctx.attack_target.is_none() && ctx.attack_leader {
              hurt_leader(foe_acc.as_mut(), amt);
            } else {
              let mut alive = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
              let picked = pick_target_fast(&foe_acc.as_ro().board, &mut alive, cnt);
              for &i in picked.as_slice() {
                strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
              }
            }
          }
          FastDmgTo::EnemyFollowerRandom => {
            let mut alive = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
            let picked = pick_target_fast(&foe_acc.as_ro().board, &mut alive, cnt);
            for &i in picked.as_slice() {
              strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
            }
          }
          FastDmgTo::EnemyTargetRandom => {
            let mut alive = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
            let picked = pick_target_fast(&foe_acc.as_ro().board, &mut alive, cnt);
            for &i in picked.as_slice() {
              strike_zt(ZT::FoeBoard(i), amt, self_side, &mut foe_acc, &mut result.damaged);
            }
            let rest = cnt.saturating_sub(picked.len());
            for _ in 0..rest {
              hurt_leader(foe_acc.as_mut(), amt);
            }
          }
        }
      }
      FastDamageOp::Destroy {
        to,
        count,
        via_vanish,
        zone_own,
        exclude_self,
        filter,
        ..
      } => {
        let vv = *via_vanish;
        let kill_unit = |target_foe: bool, idx: usize, s: &mut PlayerState, fa: &mut FoeAccess<'_>| {
          let arr = if target_foe { &fa.as_ro().board } else { &s.board };
          let Some(u) = arr.get(idx) else { return };
          if u.health <= 0 || (!vv && has_grant(u, grant_flags::IMMUNE_DESTROY)) {
            return;
          }
          let um = if target_foe {
            &mut fa.as_mut().board_mut()[idx]
          } else {
            &mut s.board_mut()[idx]
          };
          um.health = 0;
          if vv {
            um.vanished = true;
          }
        };
        match to {
          FastDestroyTo::AttackTarget => {
            if let Some(zt) = resolve_actor_zt(ctx.attack_target, self_side, foe_acc.as_ro()) {
              match zt {
                ZT::FoeBoard(i) => kill_unit(true, i, self_side, &mut foe_acc),
                ZT::SelfBoard(i) => kill_unit(false, i, self_side, &mut foe_acc),
                _ => {}
              }
            }
          }
          FastDestroyTo::EnemyFollowerChosen | FastDestroyTo::BoardCardChosen => {
            let to_s = if *to == FastDestroyTo::BoardCardChosen {
              "boardCardChosen"
            } else {
              "enemyFollowerChosen"
            };
            if let Some(zt) =
              chosen_unit_fast(to_s, self_side, foe_acc.as_ro(), ctx.chosen_target, ctx.chosen_zone)
            {
              match zt {
                ZT::FoeBoard(i) => kill_unit(true, i, self_side, &mut foe_acc),
                ZT::SelfBoard(i) => kill_unit(false, i, self_side, &mut foe_acc),
                ZT::SelfAmulet(i) => {
                  if let Some(a) = self_side.amulets.get(i) {
                    if !a.destroyed && (vv || !has_grant(a, grant_flags::IMMUNE_DESTROY)) {
                      let am = &mut self_side.amulets_mut()[i];
                      if vv {
                        am.vanished = true;
                      }
                      am.destroyed = true;
                    }
                  }
                }
                ZT::FoeAmulet(i) => {
                  if let Some(a) = foe_acc.as_ro().amulets.get(i) {
                    if !a.destroyed && (vv || !has_grant(a, grant_flags::IMMUNE_DESTROY)) {
                      let am = &mut foe_acc.as_mut().amulets_mut()[i];
                      if vv {
                        am.vanished = true;
                      }
                      am.destroyed = true;
                    }
                  }
                }
              }
            } else if *zone_own {
              let mut pool = SmallIdxs::collect_pool(&self_side.board, filter);
              let mut rem = SmallIdxs::new();
              for &i in pool.as_slice() {
                if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                  rem.push(i);
                }
              }
              let picked = pick_target_fast(&self_side.board, &mut rem, *count);
              for &i in picked.as_slice() {
                kill_unit(false, i, self_side, &mut foe_acc);
              }
              let _ = &mut pool;
            } else {
              let mut pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
              if *exclude_self {
                let mut rem = SmallIdxs::new();
                for &i in pool.as_slice() {
                  if !same_unit_actor(true, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                    rem.push(i);
                  }
                }
                let picked = pick_threat_fast(&foe_acc.as_ro().board, &mut rem, *count);
                for &i in picked.as_slice() {
                  kill_unit(true, i, self_side, &mut foe_acc);
                }
              } else {
                let picked = pick_threat_fast(&foe_acc.as_ro().board, &mut pool, *count);
                for &i in picked.as_slice() {
                  kill_unit(true, i, self_side, &mut foe_acc);
                }
              }
            }
          }
          FastDestroyTo::EnemyFollowerRandom => {
            let mut pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            let picked = pick_target_fast(&foe_acc.as_ro().board, &mut pool, *count);
            for &i in picked.as_slice() {
              kill_unit(true, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::RandomEnemyFollowerExceptAttackTarget => {
            let pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            let mut rem = SmallIdxs::new();
            for &i in pool.as_slice() {
              if !same_unit_actor(true, false, i, ctx.attack_target, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            let picked = pick_target_fast(&foe_acc.as_ro().board, &mut rem, *count);
            for &i in picked.as_slice() {
              kill_unit(true, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::SelfFollowerChosen => {
            let mut done = false;
            if let Some(zt) = chosen_unit_fast(
              "selfFollowerChosen",
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              let is_self = match zt {
                ZT::SelfBoard(i) => {
                  same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro())
                }
                ZT::FoeBoard(i) => {
                  same_unit_actor(true, false, i, ctx.self_unit, self_side, foe_acc.as_ro())
                }
                _ => false,
              };
              if !is_self {
                match zt {
                  ZT::SelfBoard(i) => kill_unit(false, i, self_side, &mut foe_acc),
                  ZT::FoeBoard(i) => kill_unit(true, i, self_side, &mut foe_acc),
                  _ => {}
                }
                done = true;
              }
            }
            if !done {
              let pool = SmallIdxs::collect_pool(&self_side.board, filter);
              let mut rem = SmallIdxs::new();
              for &i in pool.as_slice() {
                if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                  rem.push(i);
                }
              }
              let picked = pick_target_fast(&self_side.board, &mut rem, *count);
              for &i in picked.as_slice() {
                kill_unit(false, i, self_side, &mut foe_acc);
              }
            }
          }
          FastDestroyTo::SelfFollowerRandom => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let mut rem = SmallIdxs::new();
            for &i in pool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            let picked = pick_target_fast(&self_side.board, &mut rem, *count);
            for &i in picked.as_slice() {
              kill_unit(false, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::SelfCardRandom => {
            let empty_f = filter.is_empty();
            let mut cands: [(bool, usize, i32, i32); 16] = [(false, 0, 0, 0); 16];
            let mut clen = 0_usize;
            for (i, u) in self_side.board.iter().enumerate() {
              if u.health > 0
                && !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro())
                && (empty_f || filter.matches(u))
                && clen < 16
              {
                cands[clen] = (false, i, u.health, u.attack);
                clen += 1;
              }
            }
            for (i, a) in self_side.amulets.iter().enumerate() {
              if !a.destroyed
                && !a.expired
                && !same_unit_actor(false, true, i, ctx.self_unit, self_side, foe_acc.as_ro())
                && (empty_f || filter.matches(a))
                && clen < 16
              {
                cands[clen] = (true, i, a.health, a.attack);
                clen += 1;
              }
            }
            for _ in 0..*count {
              if clen == 0 {
                break;
              }
              let mut best_pos = 0_usize;
              for pos in 1..clen {
                if (cands[pos].2, cands[pos].3) < (cands[best_pos].2, cands[best_pos].3) {
                  best_pos = pos;
                }
              }
              let (is_amulet, idx, _, _) = cands[best_pos];
              cands.copy_within((best_pos + 1)..clen, best_pos);
              clen -= 1;
              if is_amulet {
                if let Some(a) = self_side.amulets.get(idx) {
                  if !a.destroyed && (vv || !has_grant(a, grant_flags::IMMUNE_DESTROY)) {
                    let am = &mut self_side.amulets_mut()[idx];
                    if vv {
                      am.vanished = true;
                    }
                    am.destroyed = true;
                  }
                }
              } else {
                kill_unit(false, idx, self_side, &mut foe_acc);
              }
            }
          }
          FastDestroyTo::OtherFollowerRandom => {
            let mut combined: [(bool, usize, i32, i32); 16] = [(false, 0, 0, 0); 16];
            let mut clen = 0_usize;
            for &i in SmallIdxs::collect_pool(&self_side.board, filter).as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro())
                && clen < 16
              {
                combined[clen] = (
                  false,
                  i,
                  self_side.board[i].health,
                  self_side.board[i].attack,
                );
                clen += 1;
              }
            }
            let foe_ro = foe_acc.as_ro();
            for &i in SmallIdxs::collect_pool(&foe_ro.board, filter).as_slice() {
              if !same_unit_actor(true, false, i, ctx.self_unit, self_side, foe_ro) && clen < 16 {
                combined[clen] = (true, i, foe_ro.board[i].health, foe_ro.board[i].attack);
                clen += 1;
              }
            }
            let want = (*count).min(clen);
            let mut n = clen;
            for _ in 0..want {
              if n == 0 {
                break;
              }
              combined[..n].sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.3.cmp(&b.3)));
              let (is_foe, idx, _, _) = combined[0];
              combined.copy_within(1..n, 0);
              n -= 1;
              kill_unit(is_foe, idx, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::OtherFollowerAll => {
            let spool = SmallIdxs::collect_pool(&self_side.board, filter);
            for &i in spool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                kill_unit(false, i, self_side, &mut foe_acc);
              }
            }
            let fpool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            for &i in fpool.as_slice() {
              if !same_unit_actor(true, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                kill_unit(true, i, self_side, &mut foe_acc);
              }
            }
          }
          FastDestroyTo::AllFollower => {
            let spool = SmallIdxs::collect_pool(&self_side.board, filter);
            for &i in spool.as_slice() {
              kill_unit(false, i, self_side, &mut foe_acc);
            }
            let fpool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            for &i in fpool.as_slice() {
              kill_unit(true, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::EnemyFollowerAll => {
            let fpool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            for &i in fpool.as_slice() {
              kill_unit(true, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::SelfFollowerAll => {
            let spool = SmallIdxs::collect_pool(&self_side.board, filter);
            for &i in spool.as_slice() {
              kill_unit(false, i, self_side, &mut foe_acc);
            }
          }
          FastDestroyTo::SelfOtherCardAll => {
            let spool = SmallIdxs::collect_pool(&self_side.board, filter);
            for &i in spool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                kill_unit(false, i, self_side, &mut foe_acc);
              }
            }
            if !self_side.amulets.is_empty() {
              for i in 0..self_side.amulets.len() {
                if !same_unit_actor(false, true, i, ctx.self_unit, self_side, foe_acc.as_ro())
                  && (filter.is_empty() || filter.matches(&self_side.amulets[i]))
                {
                  let am = &mut self_side.amulets_mut()[i];
                  if !am.destroyed {
                    if vv {
                      am.vanished = true;
                    }
                    am.destroyed = true;
                  }
                }
              }
            }
          }
          FastDestroyTo::AllAmulet => {
            for s in [&mut *self_side, foe_acc.as_mut()] {
              if !s.amulets.is_empty() {
                for a in s.amulets_mut().iter_mut() {
                  if !a.destroyed && filter.tribe.as_deref().is_none_or(|tr| a.tribe.iter().any(|t| t == tr)) {
                    if vv {
                      a.vanished = true;
                    }
                    a.destroyed = true;
                  }
                }
              }
            }
          }
          FastDestroyTo::EnemyAmuletAll => {
            let f = foe_acc.as_mut();
            if !f.amulets.is_empty() {
              for a in f.amulets_mut().iter_mut() {
                if !a.destroyed && filter.tribe.as_deref().is_none_or(|tr| a.tribe.iter().any(|t| t == tr)) {
                  if vv {
                    a.vanished = true;
                  }
                  a.destroyed = true;
                }
              }
            }
          }
          FastDestroyTo::SelfAmuletAll => {
            if !self_side.amulets.is_empty() {
              for a in self_side.amulets_mut().iter_mut() {
                if !a.destroyed && filter.tribe.as_deref().is_none_or(|tr| a.tribe.iter().any(|t| t == tr)) {
                  if vv {
                    a.vanished = true;
                  }
                  a.destroyed = true;
                }
              }
            }
          }
          FastDestroyTo::SelfCard => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              match zt {
                ZT::SelfAmulet(i) => {
                  if let Some(am) = self_side.amulets_mut().get_mut(i) {
                    am.health = 0;
                    if !am.destroyed {
                      if vv {
                        am.vanished = true;
                      }
                      am.destroyed = true;
                    }
                  }
                }
                ZT::SelfBoard(i) => {
                  if self_side.board.get(i).is_some_and(|u| u.card_type == CardType::Amulet) {
                    let am = &mut self_side.board_mut()[i];
                    am.health = 0;
                    if !am.destroyed {
                      if vv {
                        am.vanished = true;
                      }
                      am.destroyed = true;
                    }
                  } else {
                    kill_unit(false, i, self_side, &mut foe_acc);
                  }
                }
                ZT::FoeAmulet(i) => {
                  if let Some(am) = foe_acc.as_mut().amulets_mut().get_mut(i) {
                    am.health = 0;
                    if !am.destroyed {
                      if vv {
                        am.vanished = true;
                      }
                      am.destroyed = true;
                    }
                  }
                }
                ZT::FoeBoard(i) => kill_unit(true, i, self_side, &mut foe_acc),
              }
            }
          }
        }
      }
      FastDamageOp::Buff {
        to,
        atk,
        hp,
        count,
        temp,
        filter,
        ..
      } => {
        let d_atk = *atk;
        let d_hp = *hp;
        let is_temp = *temp;
        let mut heals = Vec::new();
        let mut tia_uids = Vec::new();
        let mut lufure_uids = Vec::new();
        let mut bump = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(ref c) = filter.cls {
            if !cls_name_matches(&u.cls, c.as_ref()) {
              return;
            }
          }
          super::damage::record_unit_stat_gain_trigger(
            u,
            d_atk,
            d_hp,
            &mut heals,
            &mut tia_uids,
            &mut lufure_uids,
          );
          u.attack = (u.attack + d_atk).max(0);
          u.health += d_hp;
          if d_hp > 0 {
            u.max_health += d_hp;
          }
          if is_temp {
            u.rare_mut().temp_buffs.push((d_atk, d_hp));
          }
        };
        match to {
          FastBuffTo::SelfUnit => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                bump(u);
              }
            }
          }
          FastBuffTo::Entrant => {
            if let Some(zt) = resolve_actor_zt(ctx.entrant, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                bump(u);
              }
            }
          }
          FastBuffTo::EnemyFollowerChosen | FastBuffTo::BoardCardChosen => {
            let to_s = if *to == FastBuffTo::BoardCardChosen {
              "boardCardChosen"
            } else {
              "enemyFollowerChosen"
            };
            if let Some(zt) = chosen_unit_fast(
              to_s,
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                bump(u);
              }
            } else {
              let mut pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, &FastWhere::default());
              let picked = pick_target_fast(&foe_acc.as_ro().board, &mut pool, *count);
              if !picked.is_empty() {
                let fb = foe_acc.as_mut().board_mut();
                for &i in picked.as_slice() {
                  bump(&mut fb[i]);
                }
              }
            }
          }
          FastBuffTo::EnemyFollowerAll => {
            let idxs = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            if !idxs.is_empty() {
              let fb = foe_acc.as_mut().board_mut();
              for &i in idxs.as_slice() {
                bump(&mut fb[i]);
              }
            }
          }
          FastBuffTo::SelfFollowerAll => {
            let idxs = SmallIdxs::collect_pool(&self_side.board, filter);
            if !idxs.is_empty() {
              let sb = self_side.board_mut();
              for &i in idxs.as_slice() {
                bump(&mut sb[i]);
              }
            }
          }
          FastBuffTo::OtherSelfFollowerAll => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let mut rem = SmallIdxs::new();
            for &i in pool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            if !rem.is_empty() {
              let sb = self_side.board_mut();
              for &i in rem.as_slice() {
                bump(&mut sb[i]);
              }
            }
          }
          FastBuffTo::SelfFollowerChosen => {
            if let Some(zt) = chosen_unit_fast(
              "selfFollowerChosen",
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                bump(u);
              }
            } else {
              let mut pool = SmallIdxs::new();
              for (i, u) in self_side.board.iter().enumerate() {
                if u.health > 0
                  && !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro())
                {
                  pool.push(i);
                }
              }
              let take_n = best_own_fast(&self_side.board, &mut pool, Some(*count));
              if take_n > 0 {
                let sb = self_side.board_mut();
                for &i in &pool.as_slice()[..take_n] {
                  bump(&mut sb[i]);
                }
              }
            }
          }
          FastBuffTo::SelfFollowerRandom => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let mut rem = SmallIdxs::new();
            for &i in pool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            let picked = pick_target_fast(&self_side.board, &mut rem, *count);
            if !picked.is_empty() {
              let sb = self_side.board_mut();
              for &i in picked.as_slice() {
                bump(&mut sb[i]);
              }
            }
          }
          FastBuffTo::SelfFollowerLeftmost => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let want = (*count).max(1).min(pool.len());
            if want > 0 {
              let sb = self_side.board_mut();
              for &i in &pool.as_slice()[..want] {
                bump(&mut sb[i]);
              }
            }
          }
        }
        for uid in heals {
          let own=self_side.board.iter().any(|u|u.uid==uid);
          super::damage::heal_for_stat_gain(if own {self_side} else {foe_acc.as_mut()},1);
        }
        for uid in tia_uids {
          if self_side.board.iter().any(|u| u.uid == uid) {
            self_side.pending_tia_eve = self_side.pending_tia_eve.saturating_add(1);
          }
        }
        for uid in lufure_uids {
          if self_side.board.iter().any(|u| u.uid == uid) {
            self_side.pending_lufure_fairy = self_side.pending_lufure_fairy.saturating_add(1);
          }
        }
      }
      FastDamageOp::Grant {
        to,
        mask,
        count,
        limit,
        temp,
        filter,
        card_id,
        name,
        ..
      } => {
        let marks_mask = *mask;
        let has_rush = (marks_mask & grant_flags::RUSH) != 0;
        let has_until = *temp;
        let tag = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(ref cid) = card_id {
            if u.card_id.as_ref() != cid.as_ref() {
              return;
            }
          }
          if let Some(ref nm) = name {
            if u.name.as_ref() != nm.as_ref() {
              return;
            }
          }
          if has_rush && u.attack > 0 && !u.has_attacked_this_turn {
            u.can_attack = true;
          }
          if has_until {
            u.temp_grants |= marks_mask;
            return;
          }
          u.grants |= marks_mask;
        };
        #[inline]
        fn slice_tail<'a>(s: &'a [usize], limit: Option<usize>) -> &'a [usize] {
          if let Some(l) = limit {
            if l > 0 && s.len() > l {
              return &s[(s.len() - l)..];
            }
          }
          s
        }
        match to {
          FastGrantTo::SelfUnit => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                tag(u);
              }
            }
          }
          FastGrantTo::AttackTarget => {
            if let Some(zt) = resolve_actor_zt(ctx.attack_target, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                tag(u);
              }
            }
          }
          FastGrantTo::Entrant => {
            if let Some(zt) = resolve_actor_zt(ctx.entrant, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                tag(u);
              }
            }
          }
          FastGrantTo::SelfFollowerAll => {
            let idxs = SmallIdxs::collect_pool(&self_side.board, filter);
            let tail = slice_tail(idxs.as_slice(), *limit);
            if !tail.is_empty() {
              let sb = self_side.board_mut();
              for &i in tail {
                tag(&mut sb[i]);
              }
            }
          }
          FastGrantTo::OtherSelfFollowerAll => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let tail = slice_tail(pool.as_slice(), *limit);
            let mut rem = SmallIdxs::new();
            for &i in tail {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            if !rem.is_empty() {
              let sb = self_side.board_mut();
              for &i in rem.as_slice() {
                tag(&mut sb[i]);
              }
            }
          }
          FastGrantTo::SelfFollowerChosen => {
            if let Some(zt) = chosen_unit_fast(
              "selfFollowerChosen",
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                tag(u);
              }
            } else {
              let pool = SmallIdxs::collect_pool(&self_side.board, filter);
              let mut rem = SmallIdxs::new();
              for &i in pool.as_slice() {
                if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                  rem.push(i);
                }
              }
              let take_n = best_own_fast(&self_side.board, &mut rem, Some(*count));
              if take_n > 0 {
                let sb = self_side.board_mut();
                for &i in &rem.as_slice()[..take_n] {
                  tag(&mut sb[i]);
                }
              }
            }
          }
          FastGrantTo::EnemyFollowerAll => {
            let idxs = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            if !idxs.is_empty() {
              let fb = foe_acc.as_mut().board_mut();
              for &i in idxs.as_slice() {
                tag(&mut fb[i]);
              }
            }
          }
          FastGrantTo::EnemyFollowerRandom => {
            let mut pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
            let picked = pick_target_fast(&foe_acc.as_ro().board, &mut pool, *count);
            if !picked.is_empty() {
              let fb = foe_acc.as_mut().board_mut();
              for &i in picked.as_slice() {
                tag(&mut fb[i]);
              }
            }
          }
          FastGrantTo::EnemyFollowerChosen | FastGrantTo::BoardCardChosen => {
            let to_s = if *to == FastGrantTo::BoardCardChosen {
              "boardCardChosen"
            } else {
              "enemyFollowerChosen"
            };
            if let Some(zt) = chosen_unit_fast(
              to_s,
              self_side,
              foe_acc.as_ro(),
              ctx.chosen_target,
              ctx.chosen_zone,
            ) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                tag(u);
              }
            } else {
              let mut pool = SmallIdxs::collect_pool(&foe_acc.as_ro().board, filter);
              let picked = pick_target_fast(&foe_acc.as_ro().board, &mut pool, *count);
              if !picked.is_empty() {
                let fb = foe_acc.as_mut().board_mut();
                for &i in picked.as_slice() {
                  tag(&mut fb[i]);
                }
              }
            }
          }
          FastGrantTo::SelfFollowerRandom => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let mut rem = SmallIdxs::new();
            for &i in pool.as_slice() {
              if !same_unit_actor(false, false, i, ctx.self_unit, self_side, foe_acc.as_ro()) {
                rem.push(i);
              }
            }
            let picked = pick_target_fast(&self_side.board, &mut rem, *count);
            if !picked.is_empty() {
              let sb = self_side.board_mut();
              for &i in picked.as_slice() {
                tag(&mut sb[i]);
              }
            }
          }
          FastGrantTo::SelfFollowerLeftmost => {
            let pool = SmallIdxs::collect_pool(&self_side.board, filter);
            let want = (*count).max(1).min(pool.len());
            if want > 0 {
              let sb = self_side.board_mut();
              for &i in &pool.as_slice()[..want] {
                tag(&mut sb[i]);
              }
            }
          }
        }
      }
      FastDamageOp::Heal { to, amount, .. } => {
        let amt = match amount {
          FastAmount::Fixed(v) => *v,
          other => {
            let foe_ro = foe_acc.as_ro();
            let su_ref = ctx
              .self_unit
              .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
              .and_then(|zt| read_ro(zt, self_side, foe_ro))
              .or_else(|| match ctx.self_unit {
                Some(ActorRef::Detached(u)) => Some(u),
                _ => None,
              });
            other.eval(self_side, su_ref, ctx.card, reg)
          }
        };
        if amt > 0 {
          match to {
            FastHealTo::SelfLeader => {
              let cap = self_side.max_health.max(self_side.health);
              self_side.health = self_side.health.max((self_side.health + amt).min(cap));
              self_side.leader_heal_pulse += 1;
            }
            FastHealTo::SelfFollowerAll => {
              if !self_side.board.is_empty() {
                for u in self_side.board_mut().iter_mut() {
                  if u.health > 0 {
                    u.health = (u.health + amt).min(u.max_health);
                  }
                }
              }
            }
            FastHealTo::SelfUnit => {
              if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
                if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                  if u.health > 0 {
                    u.health = (u.health + amt).min(u.max_health);
                  }
                }
              }
            }
          }
        }
      }
      FastDamageOp::Restore { what, amount, .. } => {
        let amt = *amount;
        if amt != 0 {
          match what {
            FastRestoreWhat::MaxPp => {
              let cap = ruleset.resource_max.max(self_side.max_resource);
              let before = self_side.max_resource;
              self_side.max_resource = (before + amt).min(cap);
              let gained = self_side.max_resource - before;
              if gained > 0 {
                self_side.resource = (self_side.resource + gained).min(self_side.max_resource);
              }
            }
            FastRestoreWhat::Pp => {
              let cap = self_side.max_resource.max(self_side.resource);
              self_side.resource = (self_side.resource + amt).min(cap);
            }
            FastRestoreWhat::Ep => {
              let start = ruleset.evolution.as_ref().map_or(2, |e| e.ep_start);
              let cap = self_side.cold.max_ep_remaining.unwrap_or(start).max(start);
              self_side.ep_remaining = (self_side.ep_remaining + amt).min(cap);
            }
            FastRestoreWhat::Sep => {
              let start = ruleset.evolution.as_ref().map_or(2, |e| e.sep_start);
              let cap = self_side.cold.max_sep_remaining.unwrap_or(start).max(start);
              self_side.sep_remaining = (self_side.sep_remaining + amt).min(cap);
            }
          }
        }
      }
      FastDamageOp::EarthSigil { delta, .. } => {
        add_earth_sigil(
          self_side,
          *delta,
          ruleset.earth_sigil_keyword(),
          ruleset,
          reg,
        );
      }
      FastDamageOp::HandCounter {
        key, amount, one, ..
      } => {
        if *one {
          let name = key.as_str();
          let mut best_idx: Option<usize> = None;
          let mut best_val = i32::MAX;
          for (i, h) in self_side.hand_slice().iter().enumerate() {
            if !card_counter_names(h, reg).contains(name) {
              continue;
            }
            let cur = h.counters.get(name).copied().unwrap_or(0);
            if best_idx.is_none() || cur < best_val {
              best_val = cur;
              best_idx = Some(i);
            }
          }
          if let Some(bi) = best_idx {
            if let Some(hand) = self_side.hand_mut() {
              Arc::make_mut(&mut hand[bi]).counters.add_key(key.clone(), *amount);
            }
          }
        } else {
          bump_hand_counters(self_side, key.as_str(), *amount, reg);
        }
      }
      FastDamageOp::PlayerCounter { key, amount, .. } => {
        if *amount != 0 && !key.as_str().is_empty() {
          self_side.counters_mut().add_key(key.clone(), *amount);
        }
      }
      FastDamageOp::Cemetery {
        to_enemy, delta, ..
      } => {
        if *delta != 0 {
          let side = if *to_enemy {
            foe_acc.as_mut()
          } else {
            &mut *self_side
          };
          if side.cold.cemetery_is_object {
            side.cold_mut().cemetery_nan = true;
          } else {
            side.cemetery_count = (side.cemetery_count + *delta).max(0);
          }
        }
      }
      FastDamageOp::LeaderDamageUp { to_foe, amount, .. } => {
        if *amount != 0 {
          let side = if *to_foe {
            foe_acc.as_mut()
          } else {
            &mut *self_side
          };
          side.damage_up = (side.damage_up + *amount).clamp(0, 10);
        }
      }
      FastDamageOp::LeaderMaxHealth {
        mode,
        delta,
        ratio,
        set_val,
        ..
      } => {
        let apply_side = |side: &mut PlayerState| {
          let base = side.max_health;
          let next = if let Some(r) = ratio {
            ((base as f64) * *r).floor().max(1.0) as i32
          } else if let Some(sv) = set_val {
            (*sv).max(1)
          } else if *delta == 0 {
            return;
          } else {
            (base + *delta).max(0)
          };
          side.max_health = next;
          side.health = side.health.min(next);
        };
        match *mode {
          0 => apply_side(foe_acc.as_mut()),
          1 => apply_side(self_side),
          _ => {
            apply_side(self_side);
            apply_side(foe_acc.as_mut());
          }
        }
      }
      FastDamageOp::GainEmblem {
        emblem_idx, mode, ..
      } => match *mode {
        2 => {
          gain_emblem_fast(self_side, *emblem_idx, ruleset, reg);
          gain_emblem_fast(foe_acc.as_mut(), *emblem_idx, ruleset, reg);
        }
        1 => gain_emblem_fast(foe_acc.as_mut(), *emblem_idx, ruleset, reg),
        _ => gain_emblem_fast(self_side, *emblem_idx, ruleset, reg),
      },
      FastDamageOp::RemoveEmblem { name, .. } => {
        remove_emblem(self_side, name.as_ref());
      }
      FastDamageOp::AmuletCountdownSelf { delta, .. } => {
        if *delta != 0 {
          if let Some(ZT::SelfAmulet(i)) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
            if let Some(cur) = self_side.amulets[i].countdown {
              let next = cur + *delta;
              let amulets = self_side.amulets_mut();
              amulets[i].countdown = Some(next);
              if next <= 0 {
                let a = amulets.remove(i);
                result.self_deaths.push(a);
              }
            }
          }
        }
      }
      FastDamageOp::SetAttack { to, atk, cls, .. } => {
        let set_a = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(ref c) = cls {
            if !cls_name_matches(&u.cls, c.as_ref()) {
              return;
            }
          }
          u.attack = *atk;
        };
        match *to {
          0 => {
            let f = foe_acc.as_mut();
            if !f.board.is_empty() {
              f.board_mut().iter_mut().for_each(set_a);
            }
          }
          1 => {
            if !self_side.board.is_empty() {
              self_side.board_mut().iter_mut().for_each(set_a);
            }
          }
          _ => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                set_a(u);
              }
            }
          }
        }
      }
      FastDamageOp::SetHealth { to, hp, cls, .. } => {
        let set_h = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(ref c) = cls {
            if !cls_name_matches(&u.cls, c.as_ref()) {
              return;
            }
          }
          u.health = *hp;
        };
        match *to {
          0 => {
            let f = foe_acc.as_mut();
            if !f.board.is_empty() {
              f.board_mut().iter_mut().for_each(set_h);
            }
          }
          1 => {
            if !self_side.board.is_empty() {
              self_side.board_mut().iter_mut().for_each(set_h);
            }
          }
          2 => {
            if let Some(zt) = resolve_actor_zt(ctx.self_unit, self_side, foe_acc.as_ro()) {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                set_h(u);
              }
            }
          }
          m => {
            let to_s = match m {
              4 => "selfFollowerChosen",
              5 => "boardCardChosen",
              _ => "enemyFollowerChosen",
            };
            if let Some(zt) =
              chosen_unit_fast(to_s, self_side, foe_acc.as_ro(), ctx.chosen_target, ctx.chosen_zone)
            {
              if let Some(u) = read_mut_acc(zt, self_side, &mut foe_acc) {
                set_h(u);
              }
            } else {
              let pool: &[Unit] = if m == 4 {
                &self_side.board
              } else {
                &foe_acc.as_ro().board
              };
              let mut best_i = None;
              let mut best_a = i32::MIN;
              for (i, u) in pool.iter().enumerate() {
                if u.health > 0 && (best_i.is_none() || u.attack > best_a) {
                  best_a = u.attack;
                  best_i = Some(i);
                }
              }
              if let Some(i) = best_i {
                let board = if m == 4 {
                  self_side.board_mut()
                } else {
                  foe_acc.as_mut().board_mut()
                };
                set_h(&mut board[i]);
              }
            }
          }
        }
      }
    }
  }

  // 批末清场
  if foe_acc.is_rw() && foe_acc.as_ro().board.iter().any(|u| u.health <= 0) {
    let fb = foe_acc.as_mut().board_mut();
    let mut i = 0;
    while i < fb.len() {
      if fb[i].health <= 0 {
        result.foe_deaths.push(fb.remove(i));
      } else {
        i += 1;
      }
    }
  }
  if self_side.board.iter().any(|u| u.health <= 0) {
    let sb = self_side.board_mut();
    let mut i = 0;
    while i < sb.len() {
      if sb[i].health <= 0 {
        result.self_deaths.push(sb.remove(i));
      } else {
        i += 1;
      }
    }
  }
  if foe_acc.is_rw() && foe_acc.as_ro().amulets.iter().any(|a| a.destroyed) {
    let fa = foe_acc.as_mut().amulets_mut();
    let mut i = 0;
    while i < fa.len() {
      if fa[i].destroyed {
        result.foe_deaths.push(fa.remove(i));
      } else {
        i += 1;
      }
    }
  }
  if self_side.amulets.iter().any(|a| a.destroyed) {
    let sa = self_side.amulets_mut();
    let mut i = 0;
    while i < sa.len() {
      if sa[i].destroyed {
        result.self_deaths.push(sa.remove(i));
      } else {
        i += 1;
      }
    }
  }

  (result, spent_mask)
}

#[inline]
pub fn execute_fast_post_damage<U: FnMut(&str, &PlayerState) -> Arc<str>>(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
  spent_mask: u64,
  next_uid: U,
) -> FastSummoned {
  execute_fast_post_damage_inner(
    batch,
    self_side,
    FoeAccess::Rw(foe),
    ruleset,
    reg,
    ctx,
    spent_mask,
    next_uid,
  )
}

/// 仅自身批次的 post-damage（`batch.touches_foe == false` 时避免对对手态做 COW）。
#[inline]
pub fn execute_fast_post_damage_self_only<U: FnMut(&str, &PlayerState) -> Arc<str>>(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  foe: &PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
  spent_mask: u64,
  next_uid: U,
) -> FastSummoned {
  debug_assert!(!batch.touches_foe);
  execute_fast_post_damage_inner(
    batch,
    self_side,
    FoeAccess::Ro(foe),
    ruleset,
    reg,
    ctx,
    spent_mask,
    next_uid,
  )
}

fn execute_fast_post_damage_inner<U: FnMut(&str, &PlayerState) -> Arc<str>>(
  batch: &CompiledBatch,
  self_side: &mut PlayerState,
  mut foe_acc: FoeAccess<'_>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &FastExecCtx<'_>,
  mut spent_mask: u64,
  mut next_uid: U,
) -> FastSummoned {
  let mut summoned = FastSummoned::default();
  let foe_ro = foe_acc.as_ro();

  // Phase 2: Summon
  if !batch.summon_ops.is_empty() {
    let cap = if ruleset.board_max > 0 {
      ruleset.board_max
    } else {
      5
    };
    for sop in &batch.summon_ops {
      if !matches!(sop.gate, FastGate::None) {
        let su_ref = ctx
          .self_unit
          .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
          .and_then(|zt| read_ro(zt, self_side, foe_ro))
          .or_else(|| match ctx.self_unit {
            Some(ActorRef::Detached(u)) => Some(u),
            _ => None,
          });
        let pass = if matches!(sop.gate, FastGate::Term(ref t) if t.consume_slot().is_some()) {
          let su_clone_check = su_ref.map(|u| (u.cost, u.evolved, u.fused_count));
          if let Some((uc, ue, uf)) = su_clone_check {
            let mut tmp = Unit::default();
            tmp.cost = uc;
            tmp.evolved = ue;
            tmp.fused_count = uf;
            sop
              .gate
              .check_and_pay(self_side, foe_ro, Some(&tmp), None, ruleset, reg, &mut spent_mask)
          } else {
            sop
              .gate
              .check_and_pay(self_side, foe_ro, None, None, ruleset, reg, &mut spent_mask)
          }
        } else {
          sop
            .gate
            .check_no_pay(self_side, foe_ro, su_ref, None, ruleset, reg, spent_mask)
        };
        if !pass {
          continue;
        }
      }

      // 【证据】/【土之印】护符是合并进已有栏位（不占新格）：满场时也放行，与 legality 同一口径。
      let earth_kw = ruleset.earth_sigil_keyword();
      let evid_card = sop.is_amulet
        && crate::core::dynamic::is_evidence_amulet_card(
          Some(sop.tribe.as_slice()),
          sop.keywords.as_slice(),
          Some(CardType::Amulet),
        );
      let earth_card = sop.is_amulet
        && crate::core::dynamic::is_earth_sigil_amulet_card(
          sop.keywords.as_slice(),
          Some(CardType::Amulet),
          earth_kw,
        );
      for _ in 0..sop.count {
        let merge_into_slot = (evid_card && crate::core::dynamic::has_evidence_amulet_slot(self_side))
          || (earth_card && crate::core::dynamic::has_earth_sigil_slot(self_side, earth_kw));
        if !merge_into_slot && self_side.board.len() + self_side.amulets.len() >= cap {
          break;
        }
        let uid = next_uid(sop.card_id.as_ref(), self_side);
        let can_act_now = !sop.is_amulet
          && sop.attack > 0
          && (sop.grants & (grant_flags::RUSH | grant_flags::CAN_HIT_LEADER)) != 0;
        let mut u = Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            uid,
            card_id: sop.card_id.clone(),
            name: sop.name.clone(),
            cls: sop.cls.clone(),
            tribe: sop.tribe.clone(),
            keywords: sop.keywords.clone(),
          }),
          card_id_num: sop.card_id_num,
          card_idx: sop.card_idx,
          card_type: if sop.is_amulet {
            CardType::Amulet
          } else {
            CardType::Follower
          },
          cost: sop.cost,
          original_cost: sop.orig_cost,
          attack: sop.attack,
          health: sop.health,
          max_health: sop.health,
          health_defined: true,
          can_attack: can_act_now,
          summoned_this_turn: Some(true),
          has_attacked_this_turn: false,
          attacks_per_turn: sop.per_turn,
          attacks_left: sop.per_turn,
          grants: sop.grants,
          temp_grants: 0,
          no_last_words: sop.lose_last_words,
          evolved: false,
          super_evolved: false,
          vanish_on_leave: sop.vanish_on_leave,
          rare: sop.expire.as_ref().map(|ex| {
            Box::new(UnitRare {
              expire: Some(ex.clone()),
              ..UnitRare::default()
            })
          }),
          ..Unit::default()
        };
        if sop.is_amulet {
          u.countdown = sop.countdown;
          init_earth_sigil(&mut u, ruleset);
          // 证据护符合并进已有栏位（stack 累加、重置本回合启动锁），其余护符追加新栏位。
          let (slot_idx, _, _) =
            crate::core::dynamic::place_amulet_with_stacking(self_side, u, ruleset);
          summoned.push(self_side.amulets[slot_idx].clone());
        } else {
          summoned.push(u.clone());
          self_side.board_mut().push(u);
          bump_counters_fast(
            self_side,
            "UNIT_ENTER",
            Some(CardType::Follower),
            Some(&sop.name),
            Some(&sop.name),
            Some(sop.tribe.as_slice()),
            Some(&sop.tribe),
            Some(sop.orig_cost),
            sop.enter_key.as_ref(),
            ruleset,
            reg,
          );
        }
      }
    }
  }

  // Phase 3: ToHand
  if !batch.to_hand_ops.is_empty() {
    if let Some(mut hand_arc) = self_side.hand.take() {
      let cap = if ruleset.hand_max > 0 {
        ruleset.hand_max
      } else {
        9
      };
      let su_cur = ctx
        .self_unit
        .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
        .and_then(|zt| read_ro(zt, self_side, foe_ro))
        .or_else(|| match ctx.self_unit {
          Some(ActorRef::Detached(u)) => Some(u),
          _ => None,
        });
      let mut any_written = false;
      let mut hand_mut: Option<&mut Vec<Arc<HandCard>>> = None;
      for top in &batch.to_hand_ops {
        if !top
          .gate
          .check_no_pay(self_side, foe_ro, su_cur, ctx.card, ruleset, reg, spent_mask)
        {
          continue;
        }
        let hm = match hand_mut {
          Some(ref mut h) => &mut **h,
          None => {
            hand_mut = Some(Arc::make_mut(&mut hand_arc));
            any_written = true;
            &mut **hand_mut.as_mut().unwrap()
          }
        };
        for _ in 0..top.count {
          if hm.len() >= cap {
            break;
          }
          hm.push(Arc::new(HandCard {
            card_id: top.card_id.clone(),
            card_id_num: top.card_id_num,
            card_idx: top.card_idx,
            name: top.name.clone(),
            cls: top.cls.clone(),
            tribe: Some(top.tribe.clone()),
            card_type: Some(top.card_type),
            type_id: None,
            cost: top.cost,
            original_cost: None,
            temp_cost_base: None,
            attack: top.attack,
            health: top.health,
            attack_times: 1,
            text: empty_arc_str(),
            keywords: top.keywords.clone(),
            silenced: false,
            no_last_words: top.lose_last_words,
            fused: 0,
            fused_this_turn: false,
            fused_kinds: Vec::new(),
            counters: Default::default(),
            custom_effects: None,
          }));
        }
      }
      if any_written {
        self_side.hand_count = hand_arc.len() as i32;
      }
      self_side.hand = Some(hand_arc);
    }
  }

  // Phase 4: Draw
  if !batch.draw_ops.is_empty() {
    let max_hand = hand_max_of(ruleset) as i32;
    let su_cur = ctx
      .self_unit
      .and_then(|r| resolve_actor_zt(Some(r), self_side, foe_ro))
      .and_then(|zt| read_ro(zt, self_side, foe_ro))
      .or_else(|| match ctx.self_unit {
        Some(ActorRef::Detached(u)) => Some(u),
        _ => None,
      });
    let mut self_deck = self_side.deck_count.unwrap_or(9999).max(0);
    let mut self_hand = self_side
      .hand
      .as_ref()
      .map_or(self_side.hand_count, |h| h.len() as i32)
      .max(0);
    let mut self_drawn = 0_i32;
    let mut self_fatigue = 0_i32;

    let mut foe_deck = foe_ro.deck_count.unwrap_or(9999).max(0);
    let mut foe_hand = foe_ro
      .hand
      .as_ref()
      .map_or(foe_ro.hand_count, |h| h.len() as i32)
      .max(0);
    let mut foe_drawn = 0_i32;
    let mut foe_fatigue = 0_i32;

    for dop in &batch.draw_ops {
      if !dop
        .gate
        .check_no_pay(self_side, foe_ro, su_cur, None, ruleset, reg, spent_mask)
      {
        continue;
      }
      if dop.to_foe {
        for _ in 0..dop.count {
          if foe_deck <= 0 {
            foe_fatigue += 1;
            continue;
          }
          foe_deck -= 1;
          if foe_hand >= max_hand {
            continue;
          }
          foe_hand += 1;
          foe_drawn += 1;
        }
      } else {
        for _ in 0..dop.count {
          if self_deck <= 0 {
            self_fatigue += 1;
            continue;
          }
          self_deck -= 1;
          if self_hand >= max_hand {
            continue;
          }
          self_hand += 1;
          self_drawn += 1;
        }
      }
    }

    if self_drawn > 0 {
      super::card_events::draw_on_own_turn(self_side);
      if let Some(d) = self_side.deck_count.as_mut() {
        *d = (*d - self_drawn).max(0);
      }
    }
    if self_fatigue > 0 {
      self_side.health -= fatigue_damage_sum(self_side.fatigue, self_fatigue);
      self_side.fatigue += self_fatigue;
    }
    if foe_drawn > 0 {
      if let Some(d) = foe_acc.as_mut().deck_count.as_mut() {
        *d = (*d - foe_drawn).max(0);
      }
    }
    if foe_fatigue > 0 {
      let f = foe_acc.as_mut();
      f.health -= fatigue_damage_sum(f.fatigue, foe_fatigue);
      f.fatigue += foe_fatigue;
    }
  }

  summoned
}

// ── 编译器（保守编译：100% 等价否则返回 None 回退慢路径） ─────────────────────

const UNSUPPORTED_OP_MODIFIERS: &[&str] = &[
  "when",
  "pickGroup",
  "pickParents",
  "countSpec",
  "deltaAttackSpec",
  "deltaHealthSpec",
  "requiresUnitTarget",
  "requiresLeaderTarget",
  "requiresDamagedTarget",
  "requiresPrevDestroy",
  "requiresPrevSelfAmulet",
  "afterUndeadReturn",
  "seq",
];

fn has_amount_spec(obj: &serde_json::Map<String, Value>) -> bool {
  obj
    .get("amountSpec")
    .is_some_and(|v| !v.is_null() && *v != Value::Bool(false))
}

fn compile_amount(obj: &serde_json::Map<String, Value>, positive_only: bool) -> Option<FastAmount> {
  if let Some(aspec) = obj.get("amountSpec").filter(|v| !v.is_null() && **v != Value::Bool(false))
  {
    let spec_obj = aspec.as_object()?;
    if spec_obj.get("negate").and_then(|v| v.as_bool()) == Some(true) {
      return None;
    }
    return match spec_obj.get("ref").and_then(|v| v.as_str()).unwrap_or("") {
      "cardX" => Some(FastAmount::CardX),
      "selfAttack" => Some(FastAmount::SelfAttack),
      "earthSigil" => Some(FastAmount::EarthSigil(
        spec_obj
          .get("keyword")
          .and_then(|v| v.as_str())
          .filter(|s| !s.is_empty())
          .map(Arc::from),
      )),
      _ => None,
    };
  }
  let v = if positive_only {
    obj
      .get("amount")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite() && *f > 0.0)
      .map(|f| f as i32)
      .unwrap_or(0)
  } else {
    obj.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32
  };
  Some(FastAmount::Fixed(v))
}

fn has_unsupported_modifier(obj: &serde_json::Map<String, Value>) -> bool {
  for k in UNSUPPORTED_OP_MODIFIERS {
    if let Some(v) = obj.get(*k) {
      if !v.is_null() && *v != Value::Bool(false) {
        return true;
      }
    }
  }
  if let Some(n) = obj.get("repeat").and_then(|v| v.as_f64()) {
    if n.is_finite() && n > 1.0 && n <= 10.0 {
      return true;
    }
  }
  false
}

fn compile_where(where_val: Option<&Value>, cls_val: Option<&Value>) -> Option<FastWhere> {
  let mut w = FastWhere::default();
  if let Some(c) = cls_val.and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    w.cls = Some(Arc::from(c));
  }
  let Some(wv) = where_val.filter(|v| !v.is_null()) else {
    return Some(w);
  };
  let obj = wv.as_object()?;
  for (k, v) in obj {
    match k.as_str() {
      "maxAttack" => w.max_attack = Some(v.as_f64()?.trunc() as i32),
      "minAttack" => w.min_attack = Some(v.as_f64()?.trunc() as i32),
      "maxHealth" => w.max_health = Some(v.as_f64()?.trunc() as i32),
      "minHealth" => w.min_health = Some(v.as_f64()?.trunc() as i32),
      "tribe" => {
        if let Some(s) = v.as_str().filter(|x| !x.is_empty()) {
          w.tribe = Some(Arc::from(s));
        }
      }
      "excludeTribe" => {
        if let Some(s) = v.as_str().filter(|x| !x.is_empty()) {
          w.exclude_tribe = Some(Arc::from(s));
        }
      }
      "name" => {
        if let Some(s) = v.as_str().filter(|x| !x.is_empty()) {
          w.name = Some(Arc::from(s));
        }
      }
      "damaged" => w.damaged = v.as_bool(),
      _ => return None,
    }
  }
  Some(w)
}

fn compile_gate_term(
  obj: &serde_json::Map<String, Value>,
  allow_consume: bool,
  ruleset: &Ruleset,
  consume_sigs: &mut Vec<(u8, String, i32)>,
) -> Option<FastGateTerm> {
  let negate = obj.get("negate").and_then(|v| v.as_bool()) == Some(true);
  let is_consume = obj.get("consume").and_then(|v| v.as_bool()) == Some(true);
  if is_consume && !allow_consume {
    return None;
  }
  let src = obj.get("src").and_then(|v| v.as_str()).unwrap_or("");
  match src {
    "counter" => {
      let key_s = obj.get("key").and_then(|v| v.as_str()).filter(|s| !s.is_empty())?;
      let min_f = obj.get("min").and_then(|v| v.as_f64());
      let max_f = obj.get("max").and_then(|v| v.as_f64());
      if min_f.is_none() && max_f.is_none() {
        return None;
      }
      let min = match min_f {
        Some(f) if f.is_finite() && f >= 0.0 && f.fract() == 0.0 => Some(f as i32),
        Some(_) => return None,
        None => None,
      };
      let max = match max_f {
        Some(f) if f.is_finite() && f >= 0.0 && f.fract() == 0.0 => Some(f as i32),
        Some(_) => return None,
        None => None,
      };
      let consume_slot = if is_consume {
        let m = min?;
        let slot = if let Some(pos) = consume_sigs
          .iter()
          .position(|(kind, k, val)| *kind == 0 && k == key_s && *val == m)
        {
          pos
        } else {
          if consume_sigs.len() >= 64 {
            return None;
          }
          consume_sigs.push((0, key_s.to_string(), m));
          consume_sigs.len() - 1
        };
        Some(slot as u8)
      } else {
        None
      };
      Some(FastGateTerm::Counter {
        key: intern_counter_key(key_s),
        min,
        max,
        consume_slot,
        negate,
      })
    }
    "earthSigil" => {
      let min_f = obj.get("min").and_then(|v| v.as_f64())?;
      if !min_f.is_finite() || min_f < 0.0 || min_f.fract() != 0.0 {
        return None;
      }
      let min = min_f as i32;
      let kw_raw = obj
        .get("keyword")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
      let kw_sig = kw_raw
        .or_else(|| ruleset.earth_sigil_keyword())
        .unwrap_or("")
        .to_string();
      let consume_slot = if is_consume {
        let slot = if let Some(pos) = consume_sigs
          .iter()
          .position(|(kind, k, val)| *kind == 1 && k == &kw_sig && *val == min)
        {
          pos
        } else {
          if consume_sigs.len() >= 64 {
            return None;
          }
          consume_sigs.push((1, kw_sig, min));
          consume_sigs.len() - 1
        };
        Some(slot as u8)
      } else {
        None
      };
      Some(FastGateTerm::EarthSigil {
        min,
        kw: kw_raw.map(Arc::from),
        consume_slot,
        negate,
      })
    }
    "superEvolveUnlocked" => (!is_consume).then_some(FastGateTerm::SuperEvolveUnlocked { negate }),
    "boardHas" => {
      if is_consume {
        return None;
      }
      let super_only = obj.get("evolved").and_then(|v| v.as_str()) == Some("super");
      Some(FastGateTerm::BoardHasEvolved { super_only, negate })
    }
    "cardCostEq" => {
      let val = obj.get("value").and_then(|v| v.as_f64())?;
      if !val.is_finite() || val.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::CardCostEq {
        val: val as i32,
        negate,
      })
    }
    "cardCostNot" => {
      let val = obj.get("value").and_then(|v| v.as_f64())?;
      if !val.is_finite() || val.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::CardCostNot {
        val: val as i32,
        negate,
      })
    }
    "activatedTribe" => {
      let tr = obj
        .get("tribe")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(Arc::from);
      Some(FastGateTerm::ActivatedTribe { tribe: tr, negate })
    }
    "ownAmuletCount" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::OwnAmuletCount {
        min: m as i32,
        negate,
      })
    }
    "handCount" => {
      let lo = obj.get("min").and_then(|v| v.as_f64());
      let hi = obj.get("max").and_then(|v| v.as_f64());
      if lo.is_none() && hi.is_none() {
        return None;
      }
      let min = match lo {
        Some(f) if f.is_finite() && f.fract() == 0.0 => Some(f as i32),
        Some(_) => return None,
        None => None,
      };
      let max = match hi {
        Some(f) if f.is_finite() && f.fract() == 0.0 => Some(f as i32),
        Some(_) => return None,
        None => None,
      };
      Some(FastGateTerm::HandCount { min, max, negate })
    }
    "lifeGtFoe" => Some(FastGateTerm::LifeGtFoe { negate }),
    "selfLifeMax" => {
      let m = obj.get("max").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::SelfLifeMax {
        max: m as i32,
        negate,
      })
    }
    "maxPp" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::MaxPp {
        min: m as i32,
        negate,
      })
    }
    "attackedLeaderLastTurn" => Some(FastGateTerm::AttackedLeaderLastTurn { negate }),
    "noAttackThisTurn" => Some(FastGateTerm::NoAttackThisTurn { negate }),
    "costCoverage" => {
      let from_f = obj.get("from").and_then(|v| v.as_f64())?;
      let to_f = obj.get("to").and_then(|v| v.as_f64())?;
      if from_f > to_f {
        return None;
      }
      let lo = (from_f.trunc() as i32).max(0);
      let hi = (to_f.trunc() as i32).min(30);
      let mut need_mask = 0_i32;
      for c in lo..=hi {
        need_mask |= 1_i32 << c;
      }
      if need_mask == 0 {
        return None;
      }
      Some(FastGateTerm::CostCoverage { need_mask, negate })
    }
    "ownCardCost" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::OwnCardCost {
        min: m as i32,
        negate,
      })
    }
    "ownUnitCost" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::OwnUnitCost {
        min: m as i32,
        negate,
      })
    }
    "enterByName" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      let nm = obj.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::EnterByName {
        enter_key: Arc::from(format!("enter:{}", nm)),
        min: m as i32,
        negate,
      })
    }
    "enterTribeDistinct" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      let tr = obj.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      Some(FastGateTerm::EnterTribeDistinct {
        tribe: Arc::from(tr),
        min: m as i32,
        negate,
      })
    }
    "sourceFused" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::SourceFused {
        min: m as i32,
        negate,
      })
    }
    "evolved" => {
      let want = obj.get("want").and_then(|v| v.as_bool()) != Some(false);
      Some(FastGateTerm::UnitEvolved { want, negate })
    }
    "cardX" => {
      let m = obj.get("min").and_then(|v| v.as_f64())?;
      if !m.is_finite() || m.fract() != 0.0 {
        return None;
      }
      Some(FastGateTerm::CardX {
        min: m as i32,
        negate,
      })
    }
    _ => None,
  }
}

pub fn compile_gate_readonly(gate_val: Option<&Value>, ruleset: &Ruleset) -> Option<FastGate> {
  let mut dummy = Vec::new();
  compile_gate(gate_val, ruleset, &mut dummy)
}

fn compile_gate(
  gate_val: Option<&Value>,
  ruleset: &Ruleset,
  consume_sigs: &mut Vec<(u8, String, i32)>,
) -> Option<FastGate> {
  let Some(g) = gate_val.filter(|v| !v.is_null()) else {
    return Some(FastGate::None);
  };
  let obj = g.as_object()?;
  if let Some(arr) = obj.get("all").and_then(|v| v.as_array()) {
    let mut terms = Vec::with_capacity(arr.len());
    for item in arr {
      terms.push(compile_gate_term(item.as_object()?, false, ruleset, consume_sigs)?);
    }
    return Some(FastGate::All(terms));
  }
  if let Some(arr) = obj.get("any").and_then(|v| v.as_array()) {
    let mut terms = Vec::with_capacity(arr.len());
    for item in arr {
      terms.push(compile_gate_term(item.as_object()?, false, ruleset, consume_sigs)?);
    }
    return Some(FastGate::Any(terms));
  }
  Some(FastGate::Term(compile_gate_term(
    obj,
    true,
    ruleset,
    consume_sigs,
  )?))
}

fn value_id_str(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) if !s.is_empty() => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

fn lookup_sc<'a>(cid: &str, name: &str, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
  if !cid.is_empty() {
    if let Some(sc) = reg.get_by_id(cid) {
      return Some(sc);
    }
  }
  if !name.is_empty() {
    if let Some(sc) = reg.cards.iter().find(|c| c.name == name) {
      return Some(sc);
    }
  }
  None
}

pub fn compile_fast_batch(
  ops: &[Value],
  reg: &CardRegistry,
  ruleset: &Ruleset,
) -> Option<CompiledBatch> {
  if ops.is_empty() || ops.len() > 32 {
    return None;
  }

  let mut consume_sigs: Vec<(u8, String, i32)> = Vec::new();
  let mut damage_ops: Vec<FastDamageOp> = Vec::new();
  let mut summon_ops: Vec<FastSummonOp> = Vec::new();
  let mut to_hand_ops: Vec<FastToHandOp> = Vec::new();
  let mut draw_ops: Vec<FastDrawOp> = Vec::new();

  for op_val in ops {
    let obj = op_val.as_object()?;
    if has_unsupported_modifier(obj) {
      return None;
    }
    if obj.get("chosenTarget").is_some() || obj.get("chosenZone").is_some() {
      return None;
    }

    let op_name = obj.get("op").and_then(|v| v.as_str())?;
    if !matches!(op_name, "damage" | "heal") && has_amount_spec(obj) {
      return None;
    }
    let gate = compile_gate(obj.get("gate"), ruleset, &mut consume_sigs)?;
    let has_consume_gate = matches!(
      &gate,
      FastGate::Term(t) if t.consume_slot().is_some()
    );

    match op_name {
      "summon" => {
        if obj.get("randomOne").and_then(|v| v.as_bool()) == Some(true)
          || obj.get("statsFrom").is_some()
          || obj.get("evolve").is_some()
          || obj.get("evolveGate").is_some()
          || obj.get("alsoSelf").is_some()
          || obj.get("deltaAttack").is_some()
          || obj.get("deltaHealth").is_some()
        {
          return None;
        }
        let count_f = obj.get("count").and_then(|v| v.as_f64())?;
        if !count_f.is_finite() || count_f <= 0.0 || count_f > 10.0 {
          return None;
        }
        let nm_s = obj.get("name").and_then(|v| v.as_str()).unwrap_or("token");
        let cid_opt = value_id_str(obj.get("cardId"));
        let cid_s = cid_opt.as_deref().unwrap_or(nm_s);
        // 特判卡或自带"进入战场时"自触发的卡走原路径（确保进场事件一致）
        if matches!(
          cid_s,
          "90061140" | "11024110" | "11012110" | "90071130" | "10931110" | "10313110" | "10661110"
        ) {
          return None;
        }
        let sc_opt = reg.get_by_id(cid_s);
        let is_amulet = obj.get("type").and_then(|v| v.as_str()) == Some("amulet")
          || sc_opt.is_some_and(|sc| sc.card_type == "amulet");
        let lose_last_words = obj.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true);
        let mut kws_vec: Vec<String> = obj
          .get("keywords")
          .and_then(|v| v.as_array())
          .map(|arr| {
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect()
          })
          .unwrap_or_default();
        if let Some(sc) = sc_opt {
          const INHERENT_KW: &[&str] = &[
            "守护", "突进", "疾驰", "毁灭", "必杀", "吸血", "虹吸", "灵气", "威慑", "屏障",
          ];
          for kw in &sc.keywords {
            if INHERENT_KW.contains(&kw.as_str()) && !kws_vec.iter().any(|k| k == kw) {
              kws_vec.push(kw.clone());
            }
          }
        }
        if lose_last_words {
          kws_vec.retain(|k| k != "谢幕曲");
        }
        let mut grants = 0_u32;
        for kw in &kws_vec {
          for m in ruleset.grants_of(kw) {
            let bit = grant_flags::from_name(m);
            if bit == 0 {
              return None;
            }
            grants |= bit;
          }
        }
        let keywords = if kws_vec.is_empty() {
          crate::core::state::empty_arc_vec()
        } else {
          Arc::new(kws_vec)
        };
        let name = sc_opt
          .filter(|sc| sc.name == nm_s)
          .map(|sc| sc.name_arc.clone())
          .unwrap_or_else(|| Arc::from(nm_s));
        let card_id = sc_opt
          .map(|sc| sc.id_arc.clone())
          .unwrap_or_else(|| Arc::from(cid_s));
        let card_idx = reg.by_id.get(card_id.as_ref()).copied();
        let card_id_num = sc_opt
          .map(|sc| sc.id)
          .unwrap_or_else(|| crate::core::state::parse_card_id_num(&card_id));
        let raw_c = obj.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let def_c = if raw_c > 0 {
          raw_c
        } else if let Some(sc) = sc_opt {
          sc.cost.max(0)
        } else if cid_s == "90001210" {
          1
        } else {
          raw_c
        };
        let op_tr_vec: Vec<String> = obj
          .get("tribe")
          .and_then(|v| v.as_array())
          .map(|arr| {
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect::<Vec<_>>()
          })
          .unwrap_or_default();
        let tribe = if !op_tr_vec.is_empty() {
          Arc::new(op_tr_vec)
        } else if let Some(sc) = sc_opt.filter(|sc| !sc.tribe.is_empty()) {
          sc.tribe_arc.clone()
        } else if cid_s == "90001210" {
          Arc::new(vec!["证据".to_string()])
        } else {
          crate::core::state::empty_arc_vec()
        };
        let cls_s = obj.get("cls").and_then(|v| v.as_str()).unwrap_or("");
        let cls = if !cls_s.is_empty() {
          Arc::from(cls_s)
        } else if let Some(sc) = sc_opt.filter(|sc| !sc.cls.is_empty()) {
          sc.cls_arc.clone()
        } else {
          empty_arc_str()
        };
        let enter_key = sc_opt
          .filter(|sc| sc.name == name.as_ref())
          .map(|sc| sc.enter_key_arc.clone());
        let attack = if is_amulet {
          0
        } else {
          (obj.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32).max(0)
        };
        let health = if is_amulet {
          1
        } else {
          let h = obj.get("health").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
          if h != 0 { h } else { 1 }
        };
        if health <= 0 {
          continue;
        }
        let per_turn = obj
          .get("attackTimes")
          .and_then(|v| v.as_f64())
          .unwrap_or(1.0)
          .max(1.0) as i32;
        let countdown = if is_amulet {
          obj.get("countdown")
            .and_then(|v| v.as_f64())
            .filter(|f| f.is_finite() && *f > 0.0)
            .map(|f| f as i32)
            .or_else(|| sc_opt.and_then(|sc| sc.static_countdown).filter(|c| *c > 0))
        } else {
          None
        };
        let vanish_on_leave = sc_opt.is_some_and(|sc| sc.vanish_on_leave);
        let expire = if is_amulet {
          None
        } else {
          sc_opt
            .and_then(|sc| sc.raw_effects.as_ref())
            .and_then(|e| e.get("selfTiming"))
            .and_then(|t| t.get("expire"))
            .and_then(|ev| ev.as_object())
            .map(|em| ExpireMark {
              at: em
                .get("at")
                .and_then(|v| v.as_str())
                .unwrap_or("ownTurnEnd")
                .to_string(),
              mode: if em.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
                "destroy".to_string()
              } else {
                "vanish".to_string()
              },
            })
        };
        summon_ops.push(FastSummonOp {
          card_id,
          card_id_num,
          card_idx,
          name,
          cls,
          enter_key,
          tribe,
          keywords,
          is_amulet,
          cost: def_c,
          orig_cost: def_c,
          attack,
          health,
          per_turn,
          grants,
          countdown,
          count: count_f as usize,
          lose_last_words,
          vanish_on_leave,
          expire,
          gate,
        });
      }
      "toHand" => {
        if has_consume_gate {
          // toHand 自身在 tohand.rs 中仅 gate_satisfied 不 pay，如果有 consume gate 且在前面没 pay 的情况比较微妙，保守回退
          return None;
        }
        let count_f = obj.get("count").and_then(|v| v.as_f64())?;
        if !count_f.is_finite() || count_f <= 0.0 || count_f > 10.0 {
          return None;
        }
        let card_type = match obj.get("type").and_then(|v| v.as_str())? {
          "minion" | "follower" => CardType::Follower,
          "spell" => CardType::Spell,
          "amulet" => CardType::Amulet,
          _ => return None,
        };
        let name_str = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let cid_opt = value_id_str(obj.get("cardId"));
        let card_id_s = cid_opt.as_deref().unwrap_or(name_str);
        let card_idx = reg.by_id.get(card_id_s).copied();
        let sc_opt = card_idx.and_then(|i| reg.cards.get(i as usize));
        let meta = sc_opt
          .map(|sc| (sc.cls_arc.clone(), sc.tribe_arc.clone()))
          .or_else(|| lookup_sc(card_id_s, name_str, reg).map(|sc| (sc.cls_arc.clone(), sc.tribe_arc.clone())));
        let name = sc_opt
          .filter(|sc| sc.name == name_str)
          .map(|sc| sc.name_arc.clone())
          .unwrap_or_else(|| if name_str.is_empty() { empty_arc_str() } else { Arc::from(name_str) });
        let card_id = sc_opt
          .map(|sc| sc.id_arc.clone())
          .unwrap_or_else(|| if card_id_s.is_empty() { empty_arc_str() } else { Arc::from(card_id_s) });
        let card_id_num = sc_opt
          .map(|sc| sc.id)
          .unwrap_or_else(|| crate::core::state::parse_card_id_num(&card_id));
        let cls = match obj.get("cls").and_then(|v| v.as_str()) {
          Some(s) if !s.is_empty() => meta
            .as_ref()
            .filter(|m| m.0.as_ref() == s)
            .map(|m| m.0.clone())
            .unwrap_or_else(|| Arc::from(s)),
          _ => meta.as_ref().map_or_else(empty_arc_str, |m| m.0.clone()),
        };
        let tribe = if let Some(arr) = obj.get("tribe").and_then(|v| v.as_array()) {
          Arc::new(
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect(),
          )
        } else {
          meta.map_or_else(crate::core::state::empty_arc_vec, |m| m.1)
        };
        let mut kws_vec: Vec<String> = obj
          .get("keywords")
          .and_then(|v| v.as_array())
          .map(|arr| {
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect()
          })
          .unwrap_or_default();
        if let Some(extra) = obj
          .get("handKeyword")
          .and_then(|v| v.as_str())
          .filter(|s| !s.is_empty())
        {
          if !kws_vec.iter().any(|k| k == extra) {
            kws_vec.push(extra.to_string());
          }
        }
        let lose_last_words = obj.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true);
        if lose_last_words {
          kws_vec.retain(|k| k != "谢幕曲");
        }
        let keywords = if kws_vec.is_empty() {
          crate::core::state::empty_arc_vec()
        } else {
          Arc::new(kws_vec)
        };
        let cost = obj.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let attack = obj.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let health = obj.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        to_hand_ops.push(FastToHandOp {
          card_id,
          card_id_num,
          card_idx,
          name,
          cls,
          tribe,
          keywords,
          card_type,
          cost,
          attack,
          health,
          count: count_f as usize,
          lose_last_words,
          gate,
        });
      }
      "draw" => {
        let to_foe = obj.get("to").and_then(|v| v.as_str()) == Some("foe");
        let raw = obj.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
        let count = if raw.is_finite() && raw > 0.0 {
          raw.trunc() as i32
        } else {
          1
        };
        if has_consume_gate {
          damage_ops.push(FastDamageOp::DrawConsumeGateOnly { gate: gate.clone() });
        }
        draw_ops.push(FastDrawOp {
          to_foe,
          count,
          gate,
        });
      }
      "damage" => {
        let to_s = obj.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let to = match to_s {
          "enemyLeader" => FastDmgTo::EnemyLeader,
          "selfLeader" => FastDmgTo::SelfLeader,
          "selfUnit" => FastDmgTo::SelfUnit,
          "bothLeader" => FastDmgTo::BothLeader,
          "lowestLeader" => FastDmgTo::LowestLeader,
          "enemyFollowerAll" => FastDmgTo::EnemyFollowerAll,
          "enemyAll" => FastDmgTo::EnemyAll,
          "allFollower" => FastDmgTo::AllFollower,
          "otherFollowerAll" => FastDmgTo::OtherFollowerAll,
          "enemyFollowerChosen" => FastDmgTo::EnemyFollowerChosen,
          "enemyAnyChosen" => FastDmgTo::EnemyAnyChosen,
          "boardCardChosen" => FastDmgTo::BoardCardChosen,
          "enemyFollowerRandom" => FastDmgTo::EnemyFollowerRandom,
          "enemyTargetRandom" => FastDmgTo::EnemyTargetRandom,
          "attackTarget" => FastDmgTo::AttackTarget,
          _ => return None,
        };
        let amount = compile_amount(obj, false)?;
        let count_f = obj.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let count = if count_f.is_finite() && count_f > 0.0 {
          count_f.trunc() as usize
        } else {
          0
        };
        let distribute = obj.get("distribute").and_then(|v| v.as_bool()) == Some(true);
        let filter = compile_where(obj.get("where"), obj.get("cls"))?;
        damage_ops.push(FastDamageOp::Damage {
          to,
          amount,
          count,
          distribute,
          filter,
          gate,
        });
      }
      "destroy" => {
        if obj.get("summonCopy").and_then(|v| v.as_bool()) == Some(true)
          || obj.get("selfAmuletFirst").and_then(|v| v.as_bool()) == Some(true)
          || obj.get("pickMode").is_some()
          || obj.get("anchor").is_some()
        {
          return None;
        }
        let to_s = obj.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let to = match to_s {
          "enemyFollowerChosen" => FastDestroyTo::EnemyFollowerChosen,
          "boardCardChosen" => FastDestroyTo::BoardCardChosen,
          "enemyFollowerRandom" => FastDestroyTo::EnemyFollowerRandom,
          "enemyFollowerAll" => FastDestroyTo::EnemyFollowerAll,
          "allFollower" => FastDestroyTo::AllFollower,
          "selfFollowerAll" => FastDestroyTo::SelfFollowerAll,
          "selfOtherCardAll" => FastDestroyTo::SelfOtherCardAll,
          "selfFollowerChosen" => FastDestroyTo::SelfFollowerChosen,
          "selfFollowerRandom" => FastDestroyTo::SelfFollowerRandom,
          "selfCardRandom" => FastDestroyTo::SelfCardRandom,
          "selfCard" => FastDestroyTo::SelfCard,
          "attackTarget" => FastDestroyTo::AttackTarget,
          "randomEnemyFollowerExceptAttackTarget" => {
            FastDestroyTo::RandomEnemyFollowerExceptAttackTarget
          }
          "otherFollowerRandom" => FastDestroyTo::OtherFollowerRandom,
          "otherFollowerAll" => FastDestroyTo::OtherFollowerAll,
          "allAmulet" => FastDestroyTo::AllAmulet,
          "enemyAmuletAll" => FastDestroyTo::EnemyAmuletAll,
          "selfAmuletAll" => FastDestroyTo::SelfAmuletAll,
          _ => return None,
        };
        let count_f = obj.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let count = if count_f.is_finite() && count_f > 0.0 {
          count_f.trunc() as usize
        } else {
          0
        };
        let via_vanish = obj.get("via").and_then(|v| v.as_str()) == Some("vanish");
        let zone_own = obj.get("zone").and_then(|v| v.as_str()) == Some("own");
        let exclude_self = obj.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true);
        let filter = compile_where(obj.get("where"), obj.get("cls"))?;
        damage_ops.push(FastDamageOp::Destroy {
          to,
          count,
          via_vanish,
          zone_own,
          exclude_self,
          filter,
          gate,
        });
      }
      "buff" => {
        let to_s = obj.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let to = match to_s {
          "selfUnit" => FastBuffTo::SelfUnit,
          "entrant" => FastBuffTo::Entrant,
          "selfFollowerAll" => FastBuffTo::SelfFollowerAll,
          "otherSelfFollowerAll" => FastBuffTo::OtherSelfFollowerAll,
          "selfFollowerChosen" => FastBuffTo::SelfFollowerChosen,
          "enemyFollowerChosen" => FastBuffTo::EnemyFollowerChosen,
          "boardCardChosen" => FastBuffTo::BoardCardChosen,
          "enemyFollowerAll" => FastBuffTo::EnemyFollowerAll,
          "selfFollowerRandom" => FastBuffTo::SelfFollowerRandom,
          "selfFollowerLeftmost" => FastBuffTo::SelfFollowerLeftmost,
          _ => return None,
        };
        let atk = obj.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let hp = obj.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let temp = obj.get("until").and_then(|v| v.as_str()) == Some("endOfTurn");
        let count_f = obj.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let count = if count_f.is_finite() && count_f > 0.0 {
          count_f.trunc() as usize
        } else {
          0
        };
        let filter = compile_where(obj.get("where"), obj.get("cls"))?;
        damage_ops.push(FastDamageOp::Buff {
          to,
          atk,
          hp,
          count,
          temp,
          filter,
          gate,
        });
      }
      "grant" => {
        let kw = obj.get("keyword").and_then(|v| v.as_str())?;
        let marks = ruleset.grants_of(kw);
        if marks.is_empty() {
          // damage.rs:1792 对空 marks 直接 noop
          damage_ops.push(FastDamageOp::NoOpConsumeOnly { gate });
          continue;
        }
        let mut mask = 0_u32;
        for m in marks {
          let bit = grant_flags::from_name(m);
          if bit == 0 {
            return None;
          }
          mask |= bit;
        }
        let to_s = obj.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let to = match to_s {
          "selfUnit" => FastGrantTo::SelfUnit,
          "entrant" => FastGrantTo::Entrant,
          "attackTarget" => FastGrantTo::AttackTarget,
          "selfFollowerAll" => FastGrantTo::SelfFollowerAll,
          "otherSelfFollowerAll" => FastGrantTo::OtherSelfFollowerAll,
          "selfFollowerChosen" => FastGrantTo::SelfFollowerChosen,
          "enemyFollowerChosen" => FastGrantTo::EnemyFollowerChosen,
          "boardCardChosen" => FastGrantTo::BoardCardChosen,
          "enemyFollowerAll" => FastGrantTo::EnemyFollowerAll,
          "enemyFollowerRandom" => FastGrantTo::EnemyFollowerRandom,
          "selfFollowerRandom" => FastGrantTo::SelfFollowerRandom,
          "selfFollowerLeftmost" => FastGrantTo::SelfFollowerLeftmost,
          _ => return None,
        };
        let temp = obj
          .get("until")
          .is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v.as_str() != Some(""));
        let count_f = obj.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let count = if count_f.is_finite() && count_f > 0.0 {
          count_f.trunc() as usize
        } else {
          0
        };
        let limit = obj
          .get("limit")
          .and_then(|v| v.as_f64())
          .filter(|l| l.is_finite() && *l > 0.0)
          .map(|l| l as usize);
        let filter = compile_where(obj.get("where"), obj.get("cls"))?;
        let card_id = value_id_str(obj.get("cardId")).map(|s| Arc::from(s.as_str()));
        let name = obj.get("name").and_then(|v| v.as_str()).map(Arc::from);
        damage_ops.push(FastDamageOp::Grant {
          to,
          mask,
          count,
          limit,
          temp,
          filter,
          card_id,
          name,
          gate,
        });
      }
      "heal" => {
        let to = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "selfLeader" => FastHealTo::SelfLeader,
          "selfFollowerAll" => FastHealTo::SelfFollowerAll,
          "selfUnit" => FastHealTo::SelfUnit,
          _ => return None,
        };
        let amt = compile_amount(obj, true)?;
        damage_ops.push(FastDamageOp::Heal {
          to,
          amount: amt,
          gate,
        });
      }
      "restore" => {
        let what = match obj.get("what").and_then(|v| v.as_str()).unwrap_or("") {
          "pp" => FastRestoreWhat::Pp,
          "maxPp" => FastRestoreWhat::MaxPp,
          "ep" => FastRestoreWhat::Ep,
          "sep" => FastRestoreWhat::Sep,
          _ => return None,
        };
        let amt = obj.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        damage_ops.push(FastDamageOp::Restore {
          what,
          amount: amt,
          gate,
        });
      }
      "earthSigil" => {
        let delta = obj.get("delta").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
        damage_ops.push(FastDamageOp::EarthSigil { delta, gate });
      }
      "counter" => {
        let nm = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let amt = obj.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "hand" => damage_ops.push(FastDamageOp::HandCounter {
            key: intern_counter_key(nm),
            amount: amt,
            one: false,
            gate,
          }),
          "handOne" => damage_ops.push(FastDamageOp::HandCounter {
            key: intern_counter_key(nm),
            amount: amt,
            one: true,
            gate,
          }),
          _ => damage_ops.push(FastDamageOp::PlayerCounter {
            key: intern_counter_key(nm),
            amount: amt,
            gate,
          }),
        }
      }
      "cemetery" => {
        let delta = obj.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let to_enemy = obj.get("to").and_then(|v| v.as_str()) == Some("enemy");
        damage_ops.push(FastDamageOp::Cemetery {
          to_enemy,
          delta,
          gate,
        });
      }
      "leaderDamageUp" => {
        let amt = obj.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let to_foe = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "foeLeader" => true,
          "selfLeader" => false,
          _ => {
            damage_ops.push(FastDamageOp::NoOpConsumeOnly { gate });
            continue;
          }
        };
        damage_ops.push(FastDamageOp::LeaderDamageUp {
          to_foe,
          amount: amt,
          gate,
        });
      }
      "leaderMaxHealth" => {
        let ratio = obj
          .get("ratio")
          .and_then(|v| v.as_f64())
          .filter(|r| r.is_finite() && *r > 0.0 && *r < 1.0);
        let set_val = obj
          .get("set")
          .and_then(|v| v.as_f64())
          .filter(|s| s.is_finite() && *s > 0.0)
          .map(|s| s.trunc() as i32);
        let delta = obj.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let mode = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "allLeader" | "bothLeader" => 2,
          "selfLeader" => 1,
          _ => 0,
        };
        damage_ops.push(FastDamageOp::LeaderMaxHealth {
          mode,
          delta,
          ratio,
          set_val,
          gate,
        });
      }
      "emblemGain" => {
        let ename = obj
          .get("emblem")
          .and_then(|e| e.get("name"))
          .and_then(|v| v.as_str())
          .or_else(|| obj.get("emblemName").and_then(|v| v.as_str()))?;
        let ed_idx = *reg.emblems_by_name.get(ename)?;
        // 仅当 Def stacking 默认 "ignore" 时快速处理（data/emblems.json 绝大多数无 stacking 字段）
        let stacking = obj
          .get("emblem")
          .and_then(|e| e.get("stacking"))
          .and_then(|v| v.as_str())
          .unwrap_or("ignore");
        if stacking != "ignore" {
          return None;
        }
        let mode = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "both" => 2,
          "foe" => 1,
          _ => 0,
        };
        damage_ops.push(FastDamageOp::GainEmblem {
          emblem_idx: ed_idx,
          mode,
          gate,
        });
      }
      "emblemRemove" => {
        if obj.get("all").and_then(|v| v.as_bool()) == Some(true)
          || obj
            .get("to")
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.is_empty() && s != "self")
        {
          return None;
        }
        if let Some(nm) = obj.get("emblemName").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
        {
          damage_ops.push(FastDamageOp::RemoveEmblem {
            name: Arc::from(nm),
            gate,
          });
        } else {
          damage_ops.push(FastDamageOp::NoOpConsumeOnly { gate });
        }
      }
      "amuletCountdown" => {
        // 若指定 name 则按命名池排最前，仅无 name 时为 SelfAmulet 极速处理
        if obj.get("name").and_then(|v| v.as_str()).is_some_and(|s| !s.is_empty()) {
          return None;
        }
        let d = obj.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let m = obj
          .get("count")
          .and_then(|v| v.as_f64())
          .filter(|f| f.is_finite())
          .map(|f| f as i32)
          .unwrap_or(1);
        damage_ops.push(FastDamageOp::AmuletCountdownSelf {
          delta: d * m,
          gate,
        });
      }
      "setAttack" => {
        let atk = obj
          .get("attack")
          .and_then(|v| v.as_f64())
          .unwrap_or(0.0)
          .max(0.0) as i32;
        let cls = obj
          .get("cls")
          .and_then(|v| v.as_str())
          .filter(|s| !s.is_empty())
          .map(Arc::from);
        let to = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "enemyFollowerAll" => 0,
          "selfFollowerAll" => 1,
          "selfUnit" => 2,
          _ => return None,
        };
        damage_ops.push(FastDamageOp::SetAttack { to, atk, cls, gate });
      }
      "setHealth" => {
        let hp = obj
          .get("health")
          .and_then(|v| v.as_f64())
          .unwrap_or(1.0)
          .max(1.0) as i32;
        let cls = obj
          .get("cls")
          .and_then(|v| v.as_str())
          .filter(|s| !s.is_empty())
          .map(Arc::from);
        let to = match obj.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "enemyFollowerAll" => 0,
          "selfFollowerAll" => 1,
          "selfUnit" => 2,
          "enemyFollowerChosen" => 3,
          "selfFollowerChosen" => 4,
          "boardCardChosen" => 5,
          _ => return None,
        };
        damage_ops.push(FastDamageOp::SetHealth { to, hp, cls, gate });
      }
      // 浅模拟仅评估 gate 且无其他状态修改的 op
      "deckAdd" | "deckBuff" | "deckCostHalf" | "dedupeDeck" | "vanishDeck" | "summonDeck"
      | "copyCard" | "copyFoeHandCard" | "transformRandom" => {
        damage_ops.push(FastDamageOp::NoOpConsumeOnly { gate });
      }
      _ => return None,
    }
  }

  let touches_foe = draw_ops.iter().any(|d| d.to_foe)
    || damage_ops.iter().any(|op| match op {
      FastDamageOp::Damage { to, .. } => !matches!(to, FastDmgTo::SelfLeader | FastDmgTo::SelfUnit),
      FastDamageOp::Destroy { to, .. } => !matches!(
        to,
        FastDestroyTo::SelfFollowerAll
          | FastDestroyTo::SelfOtherCardAll
          | FastDestroyTo::SelfFollowerChosen
          | FastDestroyTo::SelfFollowerRandom
          | FastDestroyTo::SelfCardRandom
          | FastDestroyTo::SelfAmuletAll
      ),
      FastDamageOp::Buff { to, .. } => !matches!(
        to,
        FastBuffTo::SelfUnit
          | FastBuffTo::SelfFollowerAll
          | FastBuffTo::OtherSelfFollowerAll
          | FastBuffTo::SelfFollowerChosen
          | FastBuffTo::SelfFollowerRandom
          | FastBuffTo::SelfFollowerLeftmost
      ),
      FastDamageOp::Grant { to, .. } => !matches!(
        to,
        FastGrantTo::SelfUnit
          | FastGrantTo::SelfFollowerAll
          | FastGrantTo::OtherSelfFollowerAll
          | FastGrantTo::SelfFollowerChosen
          | FastGrantTo::SelfFollowerRandom
          | FastGrantTo::SelfFollowerLeftmost
      ),
      FastDamageOp::Heal { .. }
      | FastDamageOp::Restore { .. }
      | FastDamageOp::EarthSigil { .. }
      | FastDamageOp::HandCounter { .. }
      | FastDamageOp::PlayerCounter { .. }
      | FastDamageOp::RemoveEmblem { .. }
      | FastDamageOp::AmuletCountdownSelf { .. }
      | FastDamageOp::DrawConsumeGateOnly { .. }
      | FastDamageOp::NoOpConsumeOnly { .. } => false,
      FastDamageOp::Cemetery { to_enemy, .. } => *to_enemy,
      FastDamageOp::LeaderDamageUp { to_foe, .. } => *to_foe,
      FastDamageOp::LeaderMaxHealth { mode, .. } => *mode != 1,
      FastDamageOp::GainEmblem { mode, .. } => *mode != 0,
      FastDamageOp::SetAttack { to, .. } => *to == 0,
      FastDamageOp::SetHealth { to, .. } => !matches!(*to, 1 | 2 | 4),
    });

  let _ = (&<EmblemDef>::clone,);
  Some(CompiledBatch {
    damage_ops,
    summon_ops,
    to_hand_ops,
    draw_ops,
    touches_foe,
  })
}
