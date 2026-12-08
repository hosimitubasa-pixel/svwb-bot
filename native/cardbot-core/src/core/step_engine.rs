use crate::core::damage::{apply_damage_ops, damage_unit, hurt_leader, DamageOpsResult, DamageOpts};
use crate::core::dynamic::{
  active_enhance_cost, bump_counters_fast, effective_cost, fusion_material_ok, init_earth_sigil,
  play_as_card, play_cost, play_modes_fixed, project_unit, unit_grants_for,
};
use crate::core::effects::{
  effects_for, effects_of_card, effects_of_unit, evolution_phases_fixed, expand_effects,
  expand_for_idx_cached_fast, expand_for_unit_cached_fast, ExpandOpts,
};
use crate::core::emblem::emblem_static_flags;
use crate::core::fast_ops::{
  execute_fast_batch, execute_fast_batch_self_only, execute_fast_phase1,
  execute_fast_phase1_self_only, execute_fast_post_damage, execute_fast_post_damage_self_only,
  CompiledBatch, FastExecCtx,
};
use crate::core::legality::alloc_fast_uid;
use crate::core::registry::{
  compute_op_flags, hand_active_bits, op_flags, phase_bits, CardRegistry, StaticCard,
  EMBLEM_SUPPRESS_ENHANCE, EMBLEM_SUPPRESS_ON_PLAY,
};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, grant_flags, Action, ActorRef, CardType, EmblemIdSet, ExpireMark, ExtraPpState,
  GameState, HandCard, PlayerState, Unit, UnitRare,
};
use crate::core::states::{
  attack_policy_of, has_grant, SUPER_EVOLVE_ATTACK_DAMAGE, SUPER_EVOLVE_IMMUNE,
};
use crate::core::summon::apply_summon_ops;
use crate::core::tohand::{apply_to_hand_ops, ToHandCtx};
use crate::profile;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct StepResult {
  pub ok: bool,
  pub note: Option<&'static str>,
}

impl StepResult {
  #[inline]
  pub fn success() -> Self {
    Self {
      ok: true,
      note: None,
    }
  }

  #[inline]
  pub fn err(note: &'static str) -> Self {
    Self {
      ok: false,
      note: Some(note),
    }
  }
}

#[inline]
pub fn can_hit_leader_unit(u: &Unit) -> bool {
  attack_policy_of(u).leader
    && !(u.summoned_this_turn != Some(false)
      && has_grant(u, grant_flags::RUSH)
      && !has_grant(u, grant_flags::CAN_HIT_LEADER))
}

#[inline]
pub fn spend_attack(unit: &mut Unit) {
  let left = (unit.attacks_left - 1).max(0);
  unit.attacks_left = left;
  unit.has_attacked_this_turn = true;
  unit.can_attack = left > 0;
}

/// 从 `HandCard` 构造仅用于监听器 `entrantMatches` 校验的分离实体（uid 置空避免与场上监听者撞车）。
pub fn detached_unit_from_card(card: &HandCard) -> Unit {
  Unit {
    uid: empty_arc_str(),
    card_id: card.card_id.clone(),
    card_id_num: card.card_id_num,
    card_idx: card.card_idx,
    name: card.name.clone(),
    cls: card.cls.clone(),
    tribe: card.tribe.clone().unwrap_or_default(),
    card_type: card.card_type.unwrap_or(CardType::Spell),
    cost: card.cost,
    original_cost: card.original_cost.unwrap_or(card.cost),
    attack: card.attack,
    health: card.health,
    max_health: card.health,
    keywords: card.keywords.clone(),
    ..Unit::default()
  }
}

#[inline]
fn static_card_of_hand<'a>(card: &HandCard, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
  if card.custom_effects.is_some() {
    return None;
  }
  card
    .card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| {
      if card.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&card.card_id)
      }
    })
}

#[inline]
fn unit_has_phase_fast(u: &Unit, bit: u32, reg: &CardRegistry) -> bool {
  if u.silenced {
    return false;
  }
  if u.custom_effects().is_some() {
    return true;
  }
  u.card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| if u.card_id.is_empty() { None } else { reg.get_by_id(&u.card_id) })
    .is_some_and(|sc| (sc.phase_mask & bit) != 0)
}

#[inline]
fn side_has_phase_fast(side: &PlayerState, bit: u32, reg: &CardRegistry) -> bool {
  side.board.iter().any(|u| unit_has_phase_fast(u, bit, reg))
    || side.amulets.iter().any(|a| unit_has_phase_fast(a, bit, reg))
    || side.emblems.iter().any(|e| {
      !e.expired
        && (e.effects.is_some()
          || reg.emblem_by_name(&e.name).is_some_and(|d| (d.phase_mask & bit) != 0))
    })
}

/// 从手牌卡实体构造统一的场面单位实例（对齐 `src/core/step-engine.js` `buildUnitFromCard`）。
pub fn build_unit_from_card(
  card: &HandCard,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  uid: impl Into<Arc<str>>,
  can_act_now: bool,
  player: Option<&PlayerState>,
) -> Unit {
  let sc_opt = static_card_of_hand(card, reg);
  let (atk, raw_hp, x) = if let Some(p) = player {
    if !card.silenced && sc_opt.is_some_and(|sc| !sc.has_dynamic_project) {
      (card.attack, card.health, 0)
    } else {
      project_unit(card, p, reg)
    }
  } else {
    (card.attack, card.health, 0)
  };
  let hp = if raw_hp != 0 { raw_hp } else { 1 };
  let per_turn = card.attack_times.max(1);
  let (expire, vanish_on_leave) = if card.silenced {
    (None, false)
  } else if let Some(sc) = sc_opt {
    if !sc.has_expire {
      (None, sc.vanish_on_leave)
    } else {
      let timing = sc.raw_effects.as_ref().and_then(|e| e.get("selfTiming"));
      let expire = timing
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
        });
      (expire, sc.vanish_on_leave)
    }
  } else {
    let timing = effects_of_card(card, reg).and_then(|e| e.get("selfTiming"));
    let expire = timing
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
      });
    let vanish_on_leave = timing
      .and_then(|t| t.get("vanishOnLeave"))
      .and_then(|v| v.as_bool())
      == Some(true);
    (expire, vanish_on_leave)
  };
  let marks = unit_grants_for(card, ruleset, player, reg);

  Unit {
    uid: uid.into(),
    card_id: card.card_id.clone(),
    card_id_num: card.card_id_num,
    card_idx: card.card_idx,
    name: card.name.clone(),
    cls: card.cls.clone(),
    tribe: card.tribe.clone().unwrap_or_default(),
    card_type: card.card_type.unwrap_or(CardType::Follower),
    cost: card.cost,
    original_cost: card.original_cost.unwrap_or(card.cost),
    attack: atk,
    health: hp,
    max_health: hp,
    health_defined: true,
    x,
    can_attack: can_act_now,
    summoned_this_turn: Some(true),
    has_attacked_this_turn: false,
    attacks_per_turn: per_turn,
    attacks_left: per_turn,
    grants: marks,
    keywords: card.keywords.clone(),
    evolved: false,
    has_activated_this_turn: false,
    rare: expire.map(|ex| {
      Box::new(UnitRare {
        expire: Some(ex),
        ..UnitRare::default()
      })
    }),
    vanish_on_leave,
    ..Unit::default()
  }
}

pub trait StepEnv {
  fn strict_checks(&self) -> bool;
  fn seat(&self) -> &str;
  fn destroy_before_activate_watchers(&self) -> bool;
  fn pay_resource(&self, self_side: &mut PlayerState, pay: i32, ruleset: &Ruleset);
  fn next_uid(&mut self, tag: &str, card_id: &str, self_side: &PlayerState) -> Arc<str>;
  fn expand_play_ops<'a>(
    &self,
    as_card: &HandCard,
    action: &Action,
    enhanced: Option<i32>,
    reg: &'a CardRegistry,
  ) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>);
  fn set_pending_play_deaths(&mut self, deaths: DamageOpsResult);
  fn run_play_damage(
    &mut self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ops: &[Value],
    card: &HandCard,
    self_unit: Option<&ActorRef>,
    chosen_target: Option<usize>,
    chosen_zone: Option<&str>,
    batch_spent: &mut HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn after_play_summon(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    added: &[Unit],
    ops: &[Value],
    emblems_before: &EmblemIdSet,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn after_play_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ops: &[Value],
    batch_spent: &HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn flush_play_deaths(
    &mut self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn settle_deaths(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    role: &str,
    deaths: DamageOpsResult,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn fire_unit_enter(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    entrant: &ActorRef,
    only_emblems: Option<&EmblemIdSet>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn fire_play_minion(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    entrant: &ActorRef,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn fire_attack_watchers(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    attacker: &ActorRef,
    attack_leader: bool,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn sweep_watchers(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    phase_key: &str,
    buckets: &[&str],
    entrant: Option<&ActorRef>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn apply_hand_passives(
    &self,
    owner: &mut PlayerState,
    phase: &str,
    entrant: Option<&ActorRef>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn after_activate_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ops: &[Value],
    act_spent: &HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn after_evolve_summon(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    evo_added: &[Unit],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn after_evolve_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    evo_ops: &[Value],
    evo_spent: &HashSet<String>,
    evo_deaths: DamageOpsResult,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  fn on_earth_rite(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    role: &str,
    delta: i32,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  );
  /// `role == "self"` 的窄入口：默认实现沿用 `on_earth_rite`（语义完全等价），
  /// 只关心己方手牌被动的环境可覆盖它以跳过对手态的 COW。
  fn on_earth_rite_self(
    &self,
    me: &mut PlayerState,
    foe_arc: &mut Arc<PlayerState>,
    delta: i32,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    self.on_earth_rite(me, Arc::make_mut(foe_arc), "self", delta, ruleset, reg);
  }
  fn on_end_turn(&self, state: &mut GameState, ruleset: &Ruleset, reg: &CardRegistry);
}

#[inline]
fn unit_needs_death_settle(u: &Unit, reg: &CardRegistry) -> bool {
  if u.vanished || u.death_summon_self().is_some() {
    return true;
  }
  !expand_for_unit_cached_fast(u, "onDeath", None, reg).0.is_empty()
}

fn tick_own_card_played_countdown(
  self_side: &mut PlayerState,
  foe: &PlayerState,
  played: &HandCard,
  entrant_uid: Option<&str>,
  reg: &CardRegistry,
) -> Vec<Unit> {
  if self_side.amulets.is_empty() {
    return Vec::new();
  }
  // 先判定「有没有能倒计数的护符」，没有就完全跳过 4 个区域的匹配扫描。
  let amulet_has_cd_dec = |a: &Unit| -> bool {
    if a.silenced || a.countdown.is_none() {
      return false;
    }
    if a.custom_effects().is_none() {
      if let Some(sc) = a
        .card_idx
        .and_then(|i| reg.cards.get(i as usize))
        .or_else(|| if a.card_id.is_empty() { None } else { reg.get_by_id(&a.card_id) })
      {
        return sc.has_own_card_played_countdown;
      }
    }
    effects_for(&a.card_id, reg)
      .or_else(|| effects_of_unit(a, reg))
      .and_then(|e| e.get("onOwnCardPlayed"))
      .and_then(|p| p.get("countdownDec"))
      .and_then(|v| v.as_array())
      .is_some_and(|arr| !arr.is_empty())
  };
  if !self_side.amulets.iter().any(&amulet_has_cd_dec) {
    return Vec::new();
  }
  let x = played.original_cost.unwrap_or(played.cost);
  let match_at = |list: &[Unit]| -> bool {
    list
      .iter()
      .any(|u| entrant_uid.is_none_or(|eu| u.uid.as_ref() != eu) && u.original_cost == x)
  };
  let any_match = match_at(&self_side.board)
    || match_at(&self_side.amulets)
    || match_at(&foe.board)
    || match_at(&foe.amulets);
  if !any_match {
    return Vec::new();
  }

  let mut dying_idxs = Vec::new();
  for (i, a) in self_side.amulets_mut().iter_mut().enumerate() {
    if !amulet_has_cd_dec(a) {
      continue;
    }
    let Some(cd) = a.countdown else { continue };
    a.countdown = Some(cd - 1);
    if cd - 1 <= 0 {
      dying_idxs.push(i);
    }
  }
  if dying_idxs.is_empty() {
    return Vec::new();
  }
  dying_idxs.sort_unstable_by(|a, b| b.cmp(a));
  let mut dying = Vec::with_capacity(dying_idxs.len());
  {
    let ams = self_side.amulets_mut();
    for i in dying_idxs {
      dying.push(ams.remove(i));
    }
  }
  dying.reverse();
  dying
}

/// 10503210 大游戏世界 倒计数（对齐 `src/core/step-engine.js` `applyOwnCardPlayedCountdown`）。
pub fn apply_own_card_played_countdown(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  played: &HandCard,
  entrant_uid: Option<&str>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  env: &dyn StepEnv,
) {
  let dying = tick_own_card_played_countdown(self_side, foe, played, entrant_uid, reg);
  if !dying.is_empty() {
    env.settle_deaths(
      self_side,
      foe,
      "self",
      DamageOpsResult {
        foe_deaths: Vec::new(),
        self_deaths: dying,
        damaged: Vec::new(),
      },
      ruleset,
      reg,
    );
  }
}

fn resolve_use_extra_pp<E: StepEnv>(
  self_side: &mut PlayerState,
  ruleset: &Ruleset,
  env: &E,
) -> StepResult {
  if !env.strict_checks() {
    if let Some(xp) = self_side.extra_pp.as_mut() {
      self_side.resource = self_side.resource.max(0) + ruleset.extra_pp_grant();
      let x_total = ruleset.extra_pp_total();
      xp.uses = (xp.uses.max(0) + 1).min(x_total);
      xp.pending = true;
      xp.available = false;
      xp.used_this_turn = true;
    }
    return StepResult::success();
  }
  let Some(xp_cfg) = ruleset.extra_pp.as_ref() else {
    return StepResult::err("no_extra_pp_in_ruleset");
  };
  if env.seat() != xp_cfg.side {
    return StepResult::err("extra_pp_not_this_seat");
  }
  let Some(x) = self_side.extra_pp.as_mut() else {
    return StepResult::err("no_extra_pp_state");
  };
  if x.pending {
    return StepResult::err("extra_pp_already_pending");
  }
  if x.used_this_turn {
    return StepResult::err("extra_pp_already_used_this_turn");
  }
  if !x.available {
    return StepResult::err("extra_pp_not_available");
  }
  if x.uses >= ruleset.extra_pp_total() {
    return StepResult::err("extra_pp_exhausted");
  }
  self_side.resource = self_side.resource.max(0) + ruleset.extra_pp_grant();
  x.pending = true;
  x.available = false;
  x.used_this_turn = true;
  let _ = ExtraPpState::default();
  StepResult::success()
}

fn execute_turn_action_core<E: StepEnv>(
  state: &mut GameState,
  action: &Action,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  env: &mut E,
) -> StepResult {
  if ruleset.extra_pp_action_type() == Some(action.action_type.as_ref()) {
    return resolve_use_extra_pp(&mut state.me, ruleset, env);
  }

  let self_side = &mut state.me;
  let foe_arc = &mut state.opponent;

  match action.action_type.as_ref() {
    "PLAY_CARD" => {
      let Some(hand_index) = action.hand_index else {
        return StepResult::err("hand_index_out_of_range");
      };
      let Some(card) = self_side.hand.as_ref().and_then(|h| h.get(hand_index)).cloned() else {
        return StepResult::err("hand_index_out_of_range");
      };
      let play_mode = action.play_mode.as_deref().unwrap_or("normal");
      let as_card = play_as_card(&card, Some(play_mode), reg);
      let as_type = as_card.card_type.unwrap_or(CardType::Spell);
      let sc_opt = static_card_of_hand(&card, reg);

      let (no_enhance, no_on_play) = if self_side.emblems.is_empty() || as_type != CardType::Follower {
        (false, false)
      } else {
        let flags = emblem_static_flags(self_side, reg);
        (
          (flags & EMBLEM_SUPPRESS_ENHANCE) != 0,
          (flags & EMBLEM_SUPPRESS_ON_PLAY) != 0,
        )
      };
      let (enhanced, pay) = if play_mode == "normal" && sc_opt.is_some_and(|sc| !sc.has_dynamic_cost) {
        (None, card.cost)
      } else {
        let enh = if play_mode == "normal" && !no_enhance {
          let ec = active_enhance_cost(&card, self_side, reg);
          if ec > 0 { Some(ec) } else { None }
        } else {
          None
        };
        let p = if no_enhance && play_mode == "normal" {
          effective_cost(&card, self_side, reg)
        } else {
          let (modes, len) = play_modes_fixed(&card, self_side, reg);
          modes[..len]
            .iter()
            .flatten()
            .find(|m| m.mode == play_mode)
            .map_or_else(|| play_cost(&card, self_side, reg), |m| m.cost)
        };
        (enh, p)
      };

      if env.strict_checks() {
        if pay > self_side.resource {
          return StepResult::err("not_enough_resource");
        }
        let on_field = self_side.board.len() + self_side.amulets.len();
        if matches!(as_type, CardType::Follower | CardType::Amulet) && on_field >= ruleset.board_max
        {
          return StepResult::err("board_full");
        }
      }

      env.pay_resource(self_side, pay, ruleset);
      if let Some(h) = self_side.hand_mut() {
        h.remove(hand_index);
        let new_len = h.len() as i32;
        self_side.hand_count = new_len;
      }

      let as_sc_opt = if play_mode == "normal" && card.custom_effects.is_none() {
        sc_opt
      } else {
        static_card_of_hand(&as_card, reg)
      };
      let enter_key_arc = as_sc_opt
        .filter(|sc| sc.name == as_card.name.as_ref())
        .map(|sc| &sc.enter_key_arc);
      bump_counters_fast(
        self_side,
        "PLAY_CARD",
        as_card.card_type,
        Some(&as_card.name),
        Some(&as_card.name),
        as_card.tribe.as_deref().map(|v| v.as_slice()),
        as_card.tribe.as_ref(),
        Some(as_card.original_cost.unwrap_or(as_card.cost)),
        enter_key_arc,
        ruleset,
        reg,
      );

      let mut self_unit_ref: Option<ActorRef> = None;
      let mut self_uid_opt: Option<Arc<str>> = None;
      if as_type == CardType::Follower {
        let uid: Arc<str> = env.next_uid("play", &card.card_id, self_side);
        let mut su = build_unit_from_card(&card, ruleset, reg, uid.clone(), false, Some(self_side));
        if (su.grants & grant_flags::RUSH) != 0 && su.attack > 0 {
          su.can_attack = true;
        }
        if card.fused > 0 {
          su.fused_count = card.fused;
        }
        if !card.fused_kinds.is_empty() {
          su.fused_kind_count = card.fused_kinds.len() as i32;
        }
        let nm = su.name.clone();
        let tr = su.tribe.clone();
        let oc = su.original_cost;
        self_side.board_mut().push(su);
        bump_counters_fast(
          self_side,
          "UNIT_ENTER",
          Some(CardType::Follower),
          Some(&nm),
          Some(&nm),
          Some(tr.as_slice()),
          Some(&tr),
          Some(oc),
          None,
          ruleset,
          reg,
        );
        self_uid_opt = Some(uid.clone());
        self_unit_ref = Some(ActorRef::SelfBoard(uid));
      } else if as_type == CardType::Amulet {
        let uid: Arc<str> = env.next_uid("amulet", &card.card_id, self_side);
        let mut aug = build_unit_from_card(&card, ruleset, reg, uid.clone(), false, Some(self_side));
        aug.card_type = CardType::Amulet;
        aug.can_attack = false;
        aug.has_attacked_this_turn = true;
        aug.attack = 0;
        aug.health = 1;
        aug.max_health = 1;
        aug.health_defined = true;
        if play_mode != "normal" {
          aug.cost = as_card.cost;
          if let Some(ce) = as_card.custom_effects.clone() {
            aug.rare_mut().custom_effects = Some(ce);
          }
          if let Some(cd) = effects_of_card(&as_card, reg)
            .and_then(|e| e.get("countdown"))
            .and_then(|v| v.as_f64())
          {
            if cd.is_finite() && cd > 0.0 {
              aug.countdown = Some(cd as i32);
            }
          }
        } else if !as_card.silenced {
          if let Some(sc) = sc_opt {
            aug.countdown = sc.static_countdown;
          } else if let Some(cd) = effects_of_card(&as_card, reg)
            .and_then(|e| e.get("countdown"))
            .and_then(|v| v.as_f64())
          {
            if cd.is_finite() && cd > 0.0 {
              aug.countdown = Some(cd as i32);
            }
          }
        }
        init_earth_sigil(&mut aug, ruleset);
        self_side.amulets_mut().push(aug);
        self_uid_opt = Some(uid.clone());
        self_unit_ref = Some(ActorRef::SelfAmulet(uid));
      }

      let emblems_before = if self_side.emblems.is_empty() {
        EmblemIdSet::new()
      } else {
        EmblemIdSet::from_emblems(&self_side.emblems)
      };
      let mut batch_spent_opt: Option<HashSet<String>> = None;
      let mut has_pending_play_deaths = false;
      let shifted_hand_index = action
        .target_hand_index
        .map(|thi| if thi > hand_index { thi - 1 } else { thi });

      if !no_on_play {
        let (ops, ops_flags, fast_opt) = env.expand_play_ops(&as_card, action, enhanced, reg);
        if let Some(batch) = fast_opt {
          let _fast = profile::scope(profile::Bucket::PlayFast);
          let fctx = FastExecCtx {
            card: Some(&card),
            entrant: None,
            self_unit: self_unit_ref.as_ref(),
            attack_target: None,
            attack_leader: false,
            chosen_target: action.target_index,
            chosen_zone: action.target_zone.as_deref(),
          };
          let mut seq = 0_usize;
          let (deaths, summoned) = if !batch.touches_foe {
            execute_fast_batch_self_only(
              batch,
              self_side,
              foe_arc,
              ruleset,
              reg,
              &fctx,
              |_, s| alloc_fast_uid(s, &mut seq),
              true,
            )
          } else {
            execute_fast_batch(
              batch,
              self_side,
              Arc::make_mut(foe_arc),
              ruleset,
              reg,
              &fctx,
              |_, s| alloc_fast_uid(s, &mut seq),
              true,
            )
          };
          if !deaths.foe_deaths.is_empty()
            || !deaths.self_deaths.is_empty()
            || !deaths.damaged.is_empty()
          {
            has_pending_play_deaths = true;
            env.set_pending_play_deaths(deaths);
          }
          if !summoned.is_empty()
            && (side_has_phase_fast(self_side, phase_bits::ON_UNIT_ENTER, reg)
              || side_has_phase_fast(foe_arc, phase_bits::ON_UNIT_ENTER, reg))
          {
            has_pending_play_deaths = true;
            let foe = Arc::make_mut(foe_arc);
            summoned.for_each_live_board(|u| {
              let ent = ActorRef::SelfBoard(u.uid.clone());
              env.fire_unit_enter(
                self_side,
                foe,
                &ent,
                Some(&emblems_before),
                ruleset,
                reg,
              );
            });
          }
        } else if !ops.is_empty() {
          let _slow = profile::scope(profile::Bucket::PlaySlow);
          profile::note_slow_card(card.card_id.as_ref());
          let batch_spent = batch_spent_opt.get_or_insert_with(HashSet::new);
          let has_summon = (ops_flags & op_flags::HAS_SUMMON) != 0;
          let has_undead = (ops_flags & op_flags::HAS_UNDEAD) != 0;
          let has_to_hand = (ops_flags & op_flags::HAS_TO_HAND) != 0;
          let has_draw = (ops_flags & op_flags::HAS_DRAW) != 0;
          let has_damage_or_other = (ops_flags & op_flags::HAS_DAMAGE_OR_OTHER) != 0;

          if has_damage_or_other {
            has_pending_play_deaths = true;
            env.run_play_damage(
              self_side,
              Arc::make_mut(foe_arc),
              &ops,
              &card,
              self_unit_ref.as_ref(),
              action.target_index,
              action.target_zone.as_deref(),
              batch_spent,
              ruleset,
              reg,
            );
          }

          if has_summon {
            has_pending_play_deaths = true;
            let foe = Arc::make_mut(foe_arc);
            let base_len = self_side.board.len() + self_side.amulets.len();
            let mut seq = 0_usize;
            let cid_s = if card.card_id.is_empty() { "x" } else { card.card_id.as_ref() };
            let mut local_next_uid = || {
              seq += 1;
              format!("sim-summon-{}-{}", base_len + seq, cid_s)
            };
            let added = apply_summon_ops(
              self_side,
              foe,
              &ops,
              ruleset,
              reg,
              &mut local_next_uid,
              self_unit_ref.as_ref(),
              batch_spent,
              &mut None,
            );
            if !added.is_empty() || has_undead {
              env.after_play_summon(
                self_side,
                foe,
                &added,
                &ops,
                &emblems_before,
                ruleset,
                reg,
              );
            }
          } else if has_undead {
            env.after_play_summon(
              self_side,
              Arc::make_mut(foe_arc),
              &[],
              &ops,
              &emblems_before,
              ruleset,
              reg,
            );
          }

          if has_to_hand {
            if let Some(mut hand_arc) = self_side.hand.take() {
              let su_clone = self_unit_ref.as_ref().and_then(|r| match r {
                ActorRef::SelfBoard(uid) => self_side.board.iter().find(|u| u.uid == *uid).cloned(),
                ActorRef::SelfAmulet(uid) => self_side.amulets.iter().find(|u| u.uid == *uid).cloned(),
                _ => None,
              });
              let to_hand_ctx = ToHandCtx {
                self_side: Some(self_side),
                self_unit: su_clone.as_ref(),
                foe: Some(foe_arc.as_ref()),
                card: Some(&card),
                spent: batch_spent,
                chosen_hand_index: shifted_hand_index,
              };
              let hand_vec = Arc::make_mut(&mut hand_arc);
              apply_to_hand_ops(hand_vec, &ops, ruleset, reg, &to_hand_ctx);
              self_side.hand_count = hand_vec.len() as i32;
              self_side.hand = Some(hand_arc);
            }
          }
          if has_draw {
            env.after_play_to_hand(
              self_side,
              Arc::make_mut(foe_arc),
              &ops,
              batch_spent,
              ruleset,
              reg,
            );
          }
        }
      }

      if as_type == CardType::Follower {
        if let Some(ref su_ref) = self_unit_ref {
          let alive = match su_ref {
            ActorRef::SelfBoard(uid) => self_side
              .board
              .iter()
              .any(|u| u.uid == *uid && u.health > 0),
            _ => false,
          };
          if alive {
            has_pending_play_deaths = true;
            if side_has_phase_fast(self_side, phase_bits::ON_UNIT_ENTER, reg)
              || side_has_phase_fast(foe_arc, phase_bits::ON_UNIT_ENTER, reg)
            {
              env.fire_unit_enter(
                self_side,
                Arc::make_mut(foe_arc),
                su_ref,
                Some(&emblems_before),
                ruleset,
                reg,
              );
            }
            if side_has_phase_fast(self_side, phase_bits::ON_PLAY_MINION, reg)
              || side_has_phase_fast(foe_arc, phase_bits::ON_PLAY_MINION, reg)
            {
              env.fire_play_minion(self_side, Arc::make_mut(foe_arc), su_ref, ruleset, reg);
            }
          }
        }
      }
      if as_type == CardType::Spell && side_has_phase_fast(self_side, phase_bits::ON_SPELL_CAST, reg)
      {
        has_pending_play_deaths = true;
        let card_ent = ActorRef::Detached(detached_unit_from_card(&card));
        env.sweep_watchers(
          self_side,
          Arc::make_mut(foe_arc),
          "onSpellCast",
          &["ally"],
          Some(&card_ent),
          ruleset,
          reg,
        );
      }
      if enhanced.is_some() && side_has_phase_fast(self_side, phase_bits::ON_ENHANCE_USE, reg) {
        has_pending_play_deaths = true;
        let card_ent = ActorRef::Detached(detached_unit_from_card(&card));
        env.sweep_watchers(
          self_side,
          Arc::make_mut(foe_arc),
          "onEnhanceUse",
          &["ally"],
          Some(&card_ent),
          ruleset,
          reg,
        );
      }

      if has_pending_play_deaths {
        env.flush_play_deaths(self_side, Arc::make_mut(foe_arc), ruleset, reg);
      }
      if !self_side.amulets.is_empty() {
        let dying =
          tick_own_card_played_countdown(self_side, foe_arc, &card, self_uid_opt.as_deref(), reg);
        if !dying.is_empty() {
          env.settle_deaths(
            self_side,
            Arc::make_mut(foe_arc),
            "self",
            DamageOpsResult {
              foe_deaths: Vec::new(),
              self_deaths: dying,
              damaged: Vec::new(),
            },
            ruleset,
            reg,
          );
        }
      }
      StepResult::success()
    }

    "FUSION" => {
      let (Some(hand_index), Some(mat_index)) = (action.hand_index, action.material_index) else {
        return StepResult::err("hand_index_out_of_range");
      };
      if hand_index == mat_index {
        return StepResult::err("material_missing");
      }
      let (card_snap, mat_snap) = {
        let Some(hand) = self_side.hand.as_ref() else {
          return StepResult::err("hand_index_out_of_range");
        };
        let (Some(c), Some(m)) = (hand.get(hand_index), hand.get(mat_index)) else {
          return StepResult::err("material_missing");
        };
        (c.clone(), m.clone())
      };
      let fus_val = effects_of_card(&card_snap, reg).and_then(|e| e.get("fusion")).cloned();
      let Some(fus) = fus_val.as_ref().and_then(|v| v.as_object()) else {
        return StepResult::err("card_has_no_fusion");
      };
      if env.strict_checks() && card_snap.fused_this_turn {
        return StepResult::err("already_fused_this_turn");
      }
      let mat_kind = fus.get("material").and_then(|v| v.as_str());
      if env.strict_checks() && !fusion_material_ok(&mat_snap, mat_kind) {
        return StepResult::err("material_type_mismatch");
      }
      let pay = fus.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
      if env.strict_checks() && pay > self_side.resource {
        return StepResult::err("not_enough_resource");
      }

      env.pay_resource(self_side, pay, ruleset);
      if let Some(hand) = self_side.hand_mut() {
        hand.remove(mat_index);
        let new_card_idx = if mat_index < hand_index {
          hand_index - 1
        } else {
          hand_index
        };
        if let Some(c_arc) = hand.get_mut(new_card_idx) {
          let c_mut = Arc::make_mut(c_arc);
          c_mut.fused += 1;
          c_mut.fused_this_turn = true;
          if !mat_snap.card_id.is_empty()
            && !c_mut.fused_kinds.iter().any(|k| k == mat_snap.card_id.as_ref())
          {
            c_mut.fused_kinds.push(mat_snap.card_id.to_string());
          }
        }
        let hlen = hand.len() as i32;
        self_side.hand_count = hlen;
      }

      if let Some(on_fuse) = fus.get("onFuse").filter(|v| v.is_object()) {
        let wrap = json!({ "onPlay": on_fuse });
        let fuse_ops = expand_effects(Some(&wrap), &ExpandOpts::default(), reg);
        if !fuse_ops.is_empty() {
          let foe = Arc::make_mut(foe_arc);
          let mut fuse_spent = HashSet::new();
          let mut dmg_opts = DamageOpts {
            card: None,
            entrant: None,
            attack_target: None,
            attack_leader: false,
            skip_after_undead_return: false,
            spent: &mut fuse_spent,
            hand_cards_own: None,
            hand_cards_foe: None,
            chosen_target: None,
            chosen_zone: None,
          };
          let deaths = apply_damage_ops(
            self_side,
            foe,
            &fuse_ops,
            None,
            ruleset,
            reg,
            &mut dmg_opts,
          );
          env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
          let mut uid_seq = 0_usize;
          let base = self_side.board.len();
          let cid_s = if card_snap.card_id.is_empty() {
            "x"
          } else {
            card_snap.card_id.as_ref()
          };
          let mut next_uid = || {
            uid_seq += 1;
            format!("sim-fuse-{}-{}", base + uid_seq, cid_s)
          };
          apply_summon_ops(
            self_side,
            foe,
            &fuse_ops,
            ruleset,
            reg,
            &mut next_uid,
            None,
            &mut fuse_spent,
            &mut None,
          );
        }
      }

      if side_has_phase_fast(self_side, phase_bits::ON_FUSE, reg) {
        let mat_ent = ActorRef::Detached(detached_unit_from_card(&mat_snap));
        env.sweep_watchers(
          self_side,
          Arc::make_mut(foe_arc),
          "onFuse",
          &["ally"],
          Some(&mat_ent),
          ruleset,
          reg,
        );
      }
      StepResult::success()
    }

    "ACTIVATE" => {
      let Some(u_idx) = action.amulet_index.or(action.attacker_index) else {
        return StepResult::err("unit_missing");
      };
      let (u_uid, u_card_id, u_card_idx, u_tribe, u_has_activated, u_silenced, u_has_custom) = {
        let Some(u_ref) = self_side.amulets.get(u_idx) else {
          return StepResult::err("unit_missing");
        };
        (
          u_ref.uid.clone(),
          u_ref.card_id.clone(),
          u_ref.card_idx,
          u_ref.tribe.clone(),
          u_ref.has_activated_this_turn,
          u_ref.silenced,
          u_ref.custom_effects().is_some(),
        )
      };
      let sc_opt = if u_silenced || u_has_custom {
        None
      } else {
        u_card_idx
          .and_then(|i| reg.cards.get(i as usize))
          .or_else(|| if u_card_id.is_empty() { None } else { reg.get_by_id(&u_card_id) })
      };
      let (pay, self_destroy) = if let Some(sc) = sc_opt {
        if !sc.has_activate {
          return StepResult::err("card_has_no_activate");
        }
        (sc.activate_cost, sc.activate_self_destroy)
      } else {
        let act_val = effects_of_unit(&self_side.amulets[u_idx], reg).and_then(|e| e.get("activate"));
        let Some(act) = act_val.and_then(|v| v.as_object()) else {
          return StepResult::err("card_has_no_activate");
        };
        (
          act.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32,
          act.get("selfDestroy").and_then(|v| v.as_bool()) == Some(true),
        )
      };
      if env.strict_checks() && u_has_activated {
        return StepResult::err("already_activated_this_turn");
      }
      if env.strict_checks() && pay > self_side.resource {
        return StepResult::err("not_enough_resource");
      }

      env.pay_resource(self_side, pay, ruleset);
      self_side.amulets_mut()[u_idx].has_activated_this_turn = true;
      if u_tribe.is_empty() {
        self_side.activated_tribes_this_turn.push_str("*");
      } else {
        for t in u_tribe.iter() {
          self_side.activated_tribes_this_turn.push_str(t);
        }
      }

      // 只有「onAllyActivate / OTHER 手牌被动」才会被 `onAllyActivate` 广播命中，
      // 宽泛地用 `HAND_ACTIVE` 会让任意增幅/土印手牌误触发 `amulets[u_idx].clone()`。
      let want_ha = hand_active_bits::bit_for_phase("onAllyActivate") | hand_active_bits::OTHER;
      let has_watcher_before = side_has_phase_fast(self_side, phase_bits::ON_ALLY_ACTIVATE, reg);
      let has_hand_passive_before = self_side.hand.as_ref().is_some_and(|h| {
        h.iter().any(|hc| {
          !hc.silenced
            && (hc.custom_effects.is_some()
              || hc
                .card_idx
                .and_then(|i| reg.cards.get(i as usize))
                .or_else(|| reg.get_by_id(&hc.card_id))
                .is_some_and(|sc| {
                  (sc.phase_mask & phase_bits::HAND_ACTIVE) != 0
                    && (sc.hand_active_phase_mask & want_ha) != 0
                }))
        })
      });
      let mut det_unit_opt: Option<Unit> = if has_watcher_before || has_hand_passive_before {
        Some(self_side.amulets[u_idx].clone())
      } else {
        None
      };

      let (ops, ops_flags, fast_opt): (Cow<'_, [Value]>, u16, Option<&CompiledBatch>) = if u_silenced
      {
        (Cow::Borrowed(&[]), 0, None)
      } else if !u_has_custom {
        expand_for_idx_cached_fast(u_card_idx, &u_card_id, "onActivate", None, reg)
      } else {
        let v = expand_effects(
          effects_of_unit(&self_side.amulets[u_idx], reg),
          &ExpandOpts {
            phase: Some("onActivate"),
            chosen_target: action.target_index,
            chosen_zone: action.target_zone.as_deref(),
            ..ExpandOpts::default()
          },
          reg,
        );
        let fl = compute_op_flags(&v);
        (Cow::Owned(v), fl, None)
      };
      let u_actor = ActorRef::SelfAmulet(u_uid.clone());
      if let Some(batch) = fast_opt {
        let fctx = FastExecCtx {
          card: None,
          entrant: None,
          self_unit: Some(&u_actor),
          attack_target: None,
          attack_leader: false,
          chosen_target: action.target_index,
          chosen_zone: action.target_zone.as_deref(),
        };
        let (act_deaths, spent_mask) = if batch.touches_foe {
          execute_fast_phase1(
            batch,
            self_side,
            Arc::make_mut(foe_arc),
            ruleset,
            reg,
            &fctx,
          )
        } else {
          execute_fast_phase1_self_only(batch, self_side, foe_arc, ruleset, reg, &fctx)
        };
        if !act_deaths.foe_deaths.is_empty()
          || !act_deaths.self_deaths.is_empty()
          || !act_deaths.damaged.is_empty()
        {
          env.settle_deaths(
            self_side,
            Arc::make_mut(foe_arc),
            "self",
            act_deaths,
            ruleset,
            reg,
          );
        }
        if !batch.summon_ops.is_empty()
          || !batch.to_hand_ops.is_empty()
          || !batch.draw_ops.is_empty()
        {
          let mut uid_seq = 0_usize;
          let _ = if batch.touches_foe {
            execute_fast_post_damage(
              batch,
              self_side,
              Arc::make_mut(foe_arc),
              ruleset,
              reg,
              &fctx,
              spent_mask,
              |_, s| alloc_fast_uid(s, &mut uid_seq),
            )
          } else {
            execute_fast_post_damage_self_only(
              batch,
              self_side,
              foe_arc,
              ruleset,
              reg,
              &fctx,
              spent_mask,
              |_, s| alloc_fast_uid(s, &mut uid_seq),
            )
          };
        }
      } else if !ops.is_empty() {
        let mut act_spent = HashSet::new();
        if (ops_flags & op_flags::HAS_DAMAGE_OR_OTHER) != 0 {
          let mut dmg_opts = DamageOpts {
            card: None,
            entrant: None,
            attack_target: None,
            attack_leader: false,
            skip_after_undead_return: false,
            spent: &mut act_spent,
            hand_cards_own: None,
            hand_cards_foe: None,
            chosen_target: action.target_index,
            chosen_zone: action.target_zone.as_deref(),
          };
          let act_deaths = apply_damage_ops(
            self_side,
            Arc::make_mut(foe_arc),
            &ops,
            Some(&u_actor),
            ruleset,
            reg,
            &mut dmg_opts,
          );
          if !act_deaths.foe_deaths.is_empty()
            || !act_deaths.self_deaths.is_empty()
            || !act_deaths.damaged.is_empty()
          {
            env.settle_deaths(
              self_side,
              Arc::make_mut(foe_arc),
              "self",
              act_deaths,
              ruleset,
              reg,
            );
          }
        }

        if (ops_flags & op_flags::HAS_SUMMON) != 0 {
          let base = self_side.board.len();
          let mut uid_seq = 0_usize;
          let mut next_uid = || {
            uid_seq += 1;
            format!("sim-act-{}-{}", base + uid_seq, u_card_id)
          };
          apply_summon_ops(
            self_side,
            Arc::make_mut(foe_arc),
            &ops,
            ruleset,
            reg,
            &mut next_uid,
            Some(&u_actor),
            &mut act_spent,
            &mut None,
          );
        }

        if (ops_flags & op_flags::HAS_TO_HAND) != 0 {
          if let Some(mut hand_arc) = self_side.hand.take() {
            let su_cur = self_side.amulets.iter().find(|a| a.uid == u_uid).cloned();
            let to_hand_ctx = ToHandCtx {
              self_side: Some(self_side),
              self_unit: su_cur.as_ref(),
              foe: Some(foe_arc.as_ref()),
              card: None,
              spent: &act_spent,
              chosen_hand_index: action.hand_index,
            };
            let hand_vec = Arc::make_mut(&mut hand_arc);
            apply_to_hand_ops(hand_vec, &ops, ruleset, reg, &to_hand_ctx);
            self_side.hand_count = hand_vec.len() as i32;
            self_side.hand = Some(hand_arc);
          }
        }
        if (ops_flags & op_flags::HAS_DRAW) != 0 {
          env.after_activate_to_hand(self_side, Arc::make_mut(foe_arc), &ops, &act_spent, ruleset, reg);
        }
      }

      let has_watcher =
        has_watcher_before || side_has_phase_fast(self_side, phase_bits::ON_ALLY_ACTIVATE, reg);
      let has_hand_passive = has_hand_passive_before
        || self_side.hand.as_ref().is_some_and(|h| {
          h.iter().any(|hc| {
            !hc.silenced
              && (hc.custom_effects.is_some()
                || hc
                  .card_idx
                  .and_then(|i| reg.cards.get(i as usize))
                  .or_else(|| reg.get_by_id(&hc.card_id))
                  .is_some_and(|sc| {
                    (sc.phase_mask & phase_bits::HAND_ACTIVE) != 0
                      && (sc.hand_active_phase_mask & want_ha) != 0
                  }))
          })
        });
      if (has_watcher || has_hand_passive) && det_unit_opt.is_none() {
        det_unit_opt = self_side.amulets.iter().find(|a| a.uid == u_uid).cloned();
      }

      if env.destroy_before_activate_watchers() && self_destroy {
        if let Some(pos) = self_side.amulets.iter().position(|x| x.uid == u_uid) {
          let gone = self_side.amulets_mut().remove(pos);
          if (has_watcher || has_hand_passive) && det_unit_opt.is_none() {
            det_unit_opt = Some(gone.clone());
          }
          // 无亡语/无消失标记的护符收口不会改动任何状态，跳过 `Arc::make_mut(foe_arc)`。
          if unit_needs_death_settle(&gone, reg) {
            env.settle_deaths(
              self_side,
              Arc::make_mut(foe_arc),
              "self",
              DamageOpsResult {
                foe_deaths: Vec::new(),
                self_deaths: vec![gone],
                damaged: Vec::new(),
              },
              ruleset,
              reg,
            );
          }
        }
      }

      if let Some(u_det) = det_unit_opt {
        let ent_ref = ActorRef::Detached(u_det);
        if has_watcher {
          env.sweep_watchers(
            self_side,
            Arc::make_mut(foe_arc),
            "onAllyActivate",
            &["ally"],
            Some(&ent_ref),
            ruleset,
            reg,
          );
        }
        if has_hand_passive {
          env.apply_hand_passives(self_side, "onAllyActivate", Some(&ent_ref), ruleset, reg);
        }
      }

      if !env.destroy_before_activate_watchers() && self_destroy {
        if let Some(pos) = self_side.amulets.iter().position(|x| x.uid == u_uid) {
          let gone = self_side.amulets_mut().remove(pos);
          if unit_needs_death_settle(&gone, reg) {
            env.settle_deaths(
              self_side,
              Arc::make_mut(foe_arc),
              "self",
              DamageOpsResult {
                foe_deaths: Vec::new(),
                self_deaths: vec![gone],
                damaged: Vec::new(),
              },
              ruleset,
              reg,
            );
          }
        }
      }
      StepResult::success()
    }

    "ATTACK" => {
      let Some(att_idx) = action.attacker_index else {
        return StepResult::err("attacker_missing");
      };
      let (
        a_uid,
        a_card_idx,
        a_card_id,
        a_ignore_guard,
        a_can_hit_followers,
        a_can_hit_leader,
        a_has_on_attack,
        a_has_on_clash,
      ) = {
        let Some(a_ref) = self_side.board.get(att_idx) else {
          return StepResult::err("attacker_missing");
        };
        if !a_ref.can_attack || a_ref.attack <= 0 {
          return StepResult::err("cannot_attack");
        }
        let pol = attack_policy_of(a_ref);
        if !pol.followers && !pol.leader {
          return StepResult::err("cannot_attack_by_effect");
        }
        (
          a_ref.uid.clone(),
          a_ref.card_idx,
          a_ref.card_id.clone(),
          has_grant(a_ref, grant_flags::IGNORE_GUARD),
          pol.followers,
          can_hit_leader_unit(a_ref),
          unit_has_phase_fast(a_ref, phase_bits::ON_ATTACK, reg),
          unit_has_phase_fast(a_ref, phase_bits::ON_CLASH, reg),
        )
      };
      let any_attack_watcher = side_has_phase_fast(self_side, phase_bits::ON_ATTACK, reg)
        || side_has_phase_fast(foe_arc, phase_bits::ON_ATTACK, reg);

      if action.target_kind.as_deref() == Some("LEADER") {
        if env.strict_checks() {
          if !a_ignore_guard
            && foe_arc
              .board
              .iter()
              .any(|u| has_grant(u, grant_flags::GUARD) && !has_grant(u, grant_flags::STEALTH))
          {
            return StepResult::err("guard_blocks_leader");
          }
          if !a_can_hit_leader {
            return StepResult::err("rush_cannot_hit_leader");
          }
        }
        let foe = Arc::make_mut(foe_arc);
        if !a_has_on_attack && !any_attack_watcher {
          let cur_atk;
          let has_drain;
          {
            let a_mut = &mut self_side.board_mut()[att_idx];
            cur_atk = a_mut.attack;
            has_drain = has_grant(a_mut, grant_flags::DRAIN);
            spend_attack(a_mut);
            a_mut.grants &= !grant_flags::STEALTH;
            a_mut.temp_grants &= !grant_flags::STEALTH;
          }
          let dealt = hurt_leader(foe, cur_atk);
          if has_drain {
            let cap = self_side.max_health.max(self_side.health);
            self_side.health = (self_side.health + dealt).min(cap);
          }
          self_side.attacked_leader_this_turn = true;
          self_side.attacked_this_turn = true;
          return StepResult::success();
        }
        let a_actor = ActorRef::SelfBoard(a_uid.clone());
        let (fallback_atk, fallback_drain) = {
          let a_ref = &self_side.board[att_idx];
          (a_ref.attack, has_grant(a_ref, grant_flags::DRAIN))
        };
        if a_has_on_attack {
          let (atk_ops, _, fast_opt) =
            expand_for_idx_cached_fast(a_card_idx, &a_card_id, "onAttack", None, reg);
          if let Some(batch) = fast_opt {
            let fctx = FastExecCtx {
              card: None,
              entrant: None,
              self_unit: Some(&a_actor),
              attack_target: None,
              attack_leader: true,
              chosen_target: None,
              chosen_zone: None,
            };
            let (deaths, _) = execute_fast_batch(
              batch,
              self_side,
              foe,
              ruleset,
              reg,
              &fctx,
              |_, _| empty_arc_str(),
              false,
            );
            env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
          } else if !atk_ops.is_empty() {
            let mut atk_spent = HashSet::new();
            let mut dmg_opts = DamageOpts {
              card: None,
              entrant: None,
              attack_target: None,
              attack_leader: true,
              skip_after_undead_return: false,
              spent: &mut atk_spent,
              hand_cards_own: None,
              hand_cards_foe: None,
              chosen_target: None,
              chosen_zone: None,
            };
            let deaths = apply_damage_ops(
              self_side,
              foe,
              &atk_ops,
              Some(&a_actor),
              ruleset,
              reg,
              &mut dmg_opts,
            );
            env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
          }
        }
        if any_attack_watcher {
          env.fire_attack_watchers(self_side, foe, &a_actor, true, ruleset, reg);
        }

        let (cur_atk, has_drain) = self_side
          .board
          .iter()
          .find(|u| u.uid == a_uid)
          .map_or((fallback_atk, fallback_drain), |u| (u.attack, has_grant(u, grant_flags::DRAIN)));
        let dealt = hurt_leader(foe, cur_atk);
        if has_drain {
          let cap = self_side.max_health.max(self_side.health);
          self_side.health = (self_side.health + dealt).min(cap);
        }
        self_side.attacked_leader_this_turn = true;
        self_side.attacked_this_turn = true;
      } else {
        if !a_can_hit_followers {
          return StepResult::err("cannot_attack_follower_by_effect");
        }
        let Some(tgt_idx) = action.target_index else {
          return StepResult::err("target_missing");
        };
        let (d_uid, d_card_idx, d_card_id, d_has_on_clash) = {
          let Some(d_ref) = foe_arc.board.get(tgt_idx) else {
            return StepResult::err("target_missing");
          };
          if env.strict_checks() {
            let has_guard = !a_ignore_guard
              && foe_arc
                .board
                .iter()
                .any(|u| has_grant(u, grant_flags::GUARD) && !has_grant(u, grant_flags::STEALTH));
            if has_guard && !has_grant(d_ref, grant_flags::GUARD) {
              return StepResult::err("must_attack_guard");
            }
            if has_grant(d_ref, grant_flags::WARD) || has_grant(d_ref, grant_flags::STEALTH) {
              return StepResult::err("target_untargetable");
            }
          }
          (
            d_ref.uid.clone(),
            d_ref.card_idx,
            d_ref.card_id.clone(),
            unit_has_phase_fast(d_ref, phase_bits::ON_CLASH, reg),
          )
        };

        let foe = Arc::make_mut(foe_arc);
        let mut ai_opt = Some(att_idx);
        let mut di_opt = Some(tgt_idx);
        if a_has_on_attack || any_attack_watcher || a_has_on_clash || d_has_on_clash {
          let a_actor = ActorRef::SelfBoard(a_uid.clone());
          let d_actor = ActorRef::FoeBoard(d_uid.clone());
          if a_has_on_attack {
            let (atk_ops, _, fast_opt) =
              expand_for_idx_cached_fast(a_card_idx, &a_card_id, "onAttack", None, reg);
            if let Some(batch) = fast_opt {
              let fctx = FastExecCtx {
                card: None,
                entrant: None,
                self_unit: Some(&a_actor),
                attack_target: Some(&d_actor),
                attack_leader: false,
                chosen_target: None,
                chosen_zone: None,
              };
              let (deaths, _) = execute_fast_batch(
                batch,
                self_side,
                foe,
                ruleset,
                reg,
                &fctx,
                |_, _| empty_arc_str(),
                false,
              );
              env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
            } else if !atk_ops.is_empty() {
              let mut atk_spent = HashSet::new();
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: Some(&d_actor),
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut atk_spent,
                hand_cards_own: None,
                hand_cards_foe: None,
                chosen_target: None,
                chosen_zone: None,
              };
              let deaths = apply_damage_ops(
                self_side,
                foe,
                &atk_ops,
                Some(&a_actor),
                ruleset,
                reg,
                &mut dmg_opts,
              );
              env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
            }
          }
          if any_attack_watcher {
            env.fire_attack_watchers(self_side, foe, &a_actor, false, ruleset, reg);
          }

          if a_has_on_clash {
            let (clash_self_ops, _, fast_opt) =
              expand_for_idx_cached_fast(a_card_idx, &a_card_id, "onClash", None, reg);
            if let Some(batch) = fast_opt {
              let fctx = FastExecCtx {
                card: None,
                entrant: None,
                self_unit: Some(&a_actor),
                attack_target: Some(&d_actor),
                attack_leader: false,
                chosen_target: None,
                chosen_zone: None,
              };
              let (deaths, _) = execute_fast_batch(
                batch,
                self_side,
                foe,
                ruleset,
                reg,
                &fctx,
                |_, _| empty_arc_str(),
                false,
              );
              env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
            } else if !clash_self_ops.is_empty() {
              let mut cs_spent = HashSet::new();
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: Some(&d_actor),
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut cs_spent,
                hand_cards_own: None,
                hand_cards_foe: None,
                chosen_target: None,
                chosen_zone: None,
              };
              let deaths = apply_damage_ops(
                self_side,
                foe,
                &clash_self_ops,
                Some(&a_actor),
                ruleset,
                reg,
                &mut dmg_opts,
              );
              env.settle_deaths(self_side, foe, "self", deaths, ruleset, reg);
            }
          }
          if d_has_on_clash {
            let (clash_foe_ops, _, fast_opt) =
              expand_for_idx_cached_fast(d_card_idx, &d_card_id, "onClash", None, reg);
            let d_alive_now = foe.board.iter().any(|u| u.uid == d_uid && u.health > 0);
            let a_alive_now = self_side.board.iter().any(|u| u.uid == a_uid && u.health > 0);
            if d_alive_now && a_alive_now {
              if let Some(batch) = fast_opt {
                let d_as_self = ActorRef::SelfBoard(d_uid.clone());
                let a_as_foe = ActorRef::FoeBoard(a_uid.clone());
                let fctx = FastExecCtx {
                  card: None,
                  entrant: None,
                  self_unit: Some(&d_as_self),
                  attack_target: Some(&a_as_foe),
                  attack_leader: false,
                  chosen_target: None,
                  chosen_zone: None,
                };
                let (deaths, _) = execute_fast_batch(
                  batch,
                  foe,
                  self_side,
                  ruleset,
                  reg,
                  &fctx,
                  |_, _| empty_arc_str(),
                  false,
                );
                env.settle_deaths(self_side, foe, "foe", deaths, ruleset, reg);
              } else if !clash_foe_ops.is_empty() {
                let mut cf_spent = HashSet::new();
                let d_as_self = ActorRef::SelfBoard(d_uid.clone());
                let a_as_foe = ActorRef::FoeBoard(a_uid.clone());
                let mut dmg_opts = DamageOpts {
                  card: None,
                  entrant: None,
                  attack_target: Some(&a_as_foe),
                  attack_leader: false,
                  skip_after_undead_return: false,
                  spent: &mut cf_spent,
                  hand_cards_own: None,
                  hand_cards_foe: None,
                  chosen_target: None,
                  chosen_zone: None,
                };
                let deaths = apply_damage_ops(
                  foe,
                  self_side,
                  &clash_foe_ops,
                  Some(&d_as_self),
                  ruleset,
                  reg,
                  &mut dmg_opts,
                );
                env.settle_deaths(self_side, foe, "foe", deaths, ruleset, reg);
              }
            }
          }

          ai_opt = self_side
            .board
            .iter()
            .position(|u| u.uid == a_uid && u.health > 0);
          di_opt = foe.board.iter().position(|u| u.uid == d_uid && u.health > 0);
        }

        self_side.attacked_this_turn = true;
        let (Some(ai), Some(di)) = (ai_opt, di_opt) else {
          if let Some(still0) = self_side.board_mut().iter_mut().find(|u| u.uid == a_uid) {
            spend_attack(still0);
            still0.grants &= !grant_flags::STEALTH;
            still0.temp_grants &= !grant_flags::STEALTH;
          }
          return StepResult::success();
        };

        let dmg_to_def = self_side.board[ai].attack;
        let dmg_to_atk = foe.board[di].attack;
        let barrier_blocked = has_grant(&foe.board[di], grant_flags::BARRIER);
        let attacker_barrier = has_grant(&self_side.board[ai], grant_flags::BARRIER);
        let a_drain = has_grant(&self_side.board[ai], grant_flags::DRAIN);
        let a_bane = has_grant(&self_side.board[ai], grant_flags::DESTROY | grant_flags::BANE);
        let d_bane = has_grant(&foe.board[di], grant_flags::DESTROY | grant_flags::BANE);
        let a_super = self_side.board[ai].super_evolved;

        let mut defender_died = damage_unit(&mut foe.board_mut()[di], dmg_to_def);
        damage_unit(&mut self_side.board_mut()[ai], dmg_to_atk);

        if a_drain && !barrier_blocked {
          let cap = self_side.max_health.max(self_side.health);
          self_side.health = (self_side.health + dmg_to_def).min(cap);
        }
        if !defender_died && a_bane && !has_grant(&foe.board[di], grant_flags::IMMUNE_DESTROY) {
          foe.board_mut()[di].health = 0;
          defender_died = true;
        }
        if self_side.board[ai].health > 0
          && dmg_to_atk > 0
          && !attacker_barrier
          && d_bane
          && !has_grant(&self_side.board[ai], grant_flags::IMMUNE_DESTROY)
        {
          self_side.board_mut()[ai].health = 0;
        }
        if SUPER_EVOLVE_ATTACK_DAMAGE && defender_died && a_super {
          hurt_leader(foe, 1);
        }

        let any_dead_foe = foe.board[di].health <= 0 || foe.board.iter().any(|u| u.health <= 0);
        let any_dead_self =
          self_side.board[ai].health <= 0 || self_side.board.iter().any(|u| u.health <= 0);
        let need_on_damaged = ((!barrier_blocked && dmg_to_def > 0)
          || (!attacker_barrier && dmg_to_atk > 0))
          && (side_has_phase_fast(self_side, phase_bits::ON_DAMAGED, reg)
            || side_has_phase_fast(foe, phase_bits::ON_DAMAGED, reg));

        if !any_dead_foe && !any_dead_self && !need_on_damaged {
          let still = &mut self_side.board_mut()[ai];
          spend_attack(still);
          still.grants &= !grant_flags::STEALTH;
          still.temp_grants &= !grant_flags::STEALTH;
          return StepResult::success();
        }

        let mut clash_damaged = Vec::new();
        if need_on_damaged {
          if !barrier_blocked && dmg_to_def > 0 {
            clash_damaged.push(ActorRef::FoeBoard(d_uid));
          }
          if !attacker_barrier && dmg_to_atk > 0 {
            clash_damaged.push(ActorRef::SelfBoard(a_uid.clone()));
          }
        }

        let dead_foe = if any_dead_foe {
          let fb = foe.board_mut();
          let mut df = Vec::new();
          let mut i = 0;
          while i < fb.len() {
            if fb[i].health <= 0 {
              df.push(fb.remove(i));
            } else {
              i += 1;
            }
          }
          df
        } else {
          Vec::new()
        };

        let dead_self = if any_dead_self {
          let sb = self_side.board_mut();
          let mut ds = Vec::new();
          let mut i = 0;
          while i < sb.len() {
            if sb[i].health <= 0 {
              ds.push(sb.remove(i));
            } else {
              i += 1;
            }
          }
          ds
        } else {
          Vec::new()
        };

        env.settle_deaths(
          self_side,
          foe,
          "self",
          DamageOpsResult {
            foe_deaths: dead_foe,
            self_deaths: dead_self,
            damaged: clash_damaged,
          },
          ruleset,
          reg,
        );
      }

      if let Some(still) = self_side.board_mut().iter_mut().find(|u| u.uid == a_uid) {
        spend_attack(still);
        still.grants &= !grant_flags::STEALTH;
        still.temp_grants &= !grant_flags::STEALTH;
      }
      StepResult::success()
    }

    "EVOLVE" => {
      let Some(u_idx) = action.attacker_index else {
        return StepResult::err("unit_missing");
      };
      if u_idx >= self_side.board.len() {
        return StepResult::err("unit_missing");
      }
      if self_side.board[u_idx].evolved {
        return StepResult::err("already_evolved");
      }
      if self_side.evolved_this_turn {
        return StepResult::err("already_evolved_this_turn");
      }
      let Some(evo) = ruleset.evolution.as_ref() else {
        return StepResult::err("ruleset_has_no_evolution");
      };
      let super_mode = action.mode.as_deref() == Some("super");
      let spec_opt = if super_mode {
        evo.super_evolve.as_ref()
      } else {
        evo.evolve.as_ref()
      };
      let Some(spec) = spec_opt else {
        return StepResult::err("mode_not_in_ruleset");
      };
      if env.strict_checks() {
        let req = if env.seat() == "second" {
          spec.from_turn_second
        } else {
          spec.from_turn_first
        };
        if state.turn < req {
          return StepResult::err("evolution_not_open");
        }
      }
      let avail = if super_mode {
        self_side.sep_remaining
      } else {
        self_side.ep_remaining
      };
      if avail <= 0 {
        return StepResult::err("no_evolution_point");
      }
      if super_mode {
        self_side.sep_remaining -= 1;
      } else {
        self_side.ep_remaining -= 1;
      }

      let u_uid;
      let u_card_id;
      let u_card_idx;
      let u_silenced;
      let u_has_custom;
      {
        let u = &mut self_side.board_mut()[u_idx];
        u.attack += spec.atk;
        u.max_health += spec.life;
        u.health += spec.life;
        u.evolved = true;
        if super_mode {
          u.super_evolved = true;
          if SUPER_EVOLVE_IMMUNE {
            u.temp_grants |= grant_flags::IMMUNE_DAMAGE | grant_flags::IMMUNE_DESTROY;
          }
        }
        u.grants |= spec.grants_mask;
        if (spec.grants_mask & grant_flags::RUSH) != 0 && !u.has_attacked_this_turn {
          u.can_attack = true;
        }
        u_uid = u.uid.clone();
        u_card_id = u.card_id.clone();
        u_card_idx = u.card_idx;
        u_silenced = u.silenced;
        u_has_custom = u.custom_effects().is_some();
      }
      self_side.evolved_this_turn = true;

      if !u_silenced {
        let sc_opt = if u_has_custom {
          None
        } else {
          u_card_idx
            .and_then(|i| reg.cards.get(i as usize))
            .or_else(|| if u_card_id.is_empty() { None } else { reg.get_by_id(&u_card_id) })
        };
        let replaces_evo = if let Some(sc) = sc_opt {
          sc.super_evolve_replaces_evolve
        } else {
          effects_for(&u_card_id, reg)
            .and_then(|e| e.get("onSuperEvolve"))
            .and_then(|s| s.get("replacesOnEvolve"))
            .and_then(|b| b.as_bool())
            == Some(true)
        };
        let (evo_phases_arr, evo_phases_len) =
          evolution_phases_fixed(replaces_evo, action.mode.as_deref());
        let u_actor = ActorRef::SelfBoard(u_uid.clone());

        for &phase in &evo_phases_arr[..evo_phases_len] {
          let (evo_ops, evo_flags, fast_opt): (Cow<'_, [Value]>, u16, Option<&CompiledBatch>) =
            if !u_has_custom && action.mode_index.is_none() && action.mode_indexes.is_none() {
              expand_for_idx_cached_fast(u_card_idx, &u_card_id, phase, None, reg)
            } else {
              let eff_val = if u_has_custom {
                self_side
                  .board
                  .iter()
                  .find(|x| x.uid == u_uid)
                  .and_then(|u| effects_of_unit(u, reg))
              } else {
                effects_for(&u_card_id, reg)
              };
              let v = expand_effects(
                eff_val,
                &ExpandOpts {
                  phase: Some(phase),
                  chosen_target: action.target_index,
                  chosen_zone: action.target_zone.as_deref(),
                  mode_index: action.mode_index,
                  mode_indexes: action.mode_indexes.as_deref(),
                  ..ExpandOpts::default()
                },
                reg,
              );
              let fl = compute_op_flags(&v);
              (Cow::Owned(v), fl, None)
            };
          if let Some(batch) = fast_opt {
            let fctx = FastExecCtx {
              card: None,
              entrant: None,
              self_unit: Some(&u_actor),
              attack_target: None,
              attack_leader: false,
              chosen_target: action.target_index,
              chosen_zone: action.target_zone.as_deref(),
            };
            let mut uid_seq = 0_usize;
            let (evo_deaths, evo_summoned) = if !batch.touches_foe {
              execute_fast_batch_self_only(
                batch,
                self_side,
                foe_arc,
                ruleset,
                reg,
                &fctx,
                |_, s| alloc_fast_uid(s, &mut uid_seq),
                true,
              )
            } else {
              execute_fast_batch(
                batch,
                self_side,
                Arc::make_mut(foe_arc),
                ruleset,
                reg,
                &fctx,
                |_, s| alloc_fast_uid(s, &mut uid_seq),
                true,
              )
            };
            if !evo_summoned.is_empty()
              && (side_has_phase_fast(self_side, phase_bits::ON_UNIT_ENTER, reg)
                || side_has_phase_fast(foe_arc, phase_bits::ON_UNIT_ENTER, reg))
            {
              let foe = Arc::make_mut(foe_arc);
              evo_summoned.for_each_live_board(|a| {
                let ent = ActorRef::SelfBoard(a.uid.clone());
                env.fire_unit_enter(self_side, foe, &ent, None, ruleset, reg);
              });
            }
            if !evo_deaths.foe_deaths.is_empty()
              || !evo_deaths.self_deaths.is_empty()
              || !evo_deaths.damaged.is_empty()
            {
              env.settle_deaths(
                self_side,
                Arc::make_mut(foe_arc),
                "self",
                evo_deaths,
                ruleset,
                reg,
              );
            }
            continue;
          }
          if evo_ops.is_empty() {
            continue;
          }
          let mut evo_spent = HashSet::new();
          let evo_deaths = if (evo_flags & op_flags::HAS_DAMAGE_OR_OTHER) != 0 {
            let mut dmg_opts = DamageOpts {
              card: None,
              entrant: None,
              attack_target: None,
              attack_leader: false,
              skip_after_undead_return: false,
              spent: &mut evo_spent,
              hand_cards_own: None,
              hand_cards_foe: None,
              chosen_target: action.target_index,
              chosen_zone: action.target_zone.as_deref(),
            };
            apply_damage_ops(
              self_side,
              Arc::make_mut(foe_arc),
              &evo_ops,
              Some(&u_actor),
              ruleset,
              reg,
              &mut dmg_opts,
            )
          } else {
            DamageOpsResult::default()
          };

          if (evo_flags & op_flags::HAS_SUMMON) != 0 {
            let base = self_side.board.len();
            let mut uid_seq = 0_usize;
            let mut next_uid = || {
              uid_seq += 1;
              format!("sim-evo-{}-{}", base + uid_seq, u_card_id)
            };
            let evo_added = apply_summon_ops(
              self_side,
              Arc::make_mut(foe_arc),
              &evo_ops,
              ruleset,
              reg,
              &mut next_uid,
              Some(&u_actor),
              &mut evo_spent,
              &mut None,
            );
            if !evo_added.is_empty() {
              env.after_evolve_summon(self_side, Arc::make_mut(foe_arc), &evo_added, ruleset, reg);
            }
          }

          if (evo_flags & op_flags::HAS_TO_HAND) != 0 {
            if let Some(mut hand_arc) = self_side.hand.take() {
              let su_cur = self_side.board.iter().find(|x| x.uid == u_uid).cloned();
              let to_hand_ctx = ToHandCtx {
                self_side: Some(self_side),
                self_unit: su_cur.as_ref(),
                foe: Some(foe_arc.as_ref()),
                card: None,
                spent: &evo_spent,
                chosen_hand_index: None,
              };
              let hand_vec = Arc::make_mut(&mut hand_arc);
              apply_to_hand_ops(hand_vec, &evo_ops, ruleset, reg, &to_hand_ctx);
              self_side.hand_count = hand_vec.len() as i32;
              self_side.hand = Some(hand_arc);
            }
          }
          if (evo_flags & op_flags::HAS_DRAW) != 0
            || !evo_deaths.foe_deaths.is_empty()
            || !evo_deaths.self_deaths.is_empty()
            || !evo_deaths.damaged.is_empty()
          {
            env.after_evolve_to_hand(
              self_side,
              Arc::make_mut(foe_arc),
              &evo_ops,
              &evo_spent,
              evo_deaths,
              ruleset,
              reg,
            );
          }
        }
      }

      bump_counters_fast(
        self_side,
        "EVOLVE",
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        ruleset,
        reg,
      );
      StepResult::success()
    }

    "END_TURN" => {
      env.on_end_turn(state, ruleset, reg);
      StepResult::success()
    }

    _ => StepResult::err("unsupported_action_type"),
  }
}

/// 统一执行一步回合内动作，并在收口按 `earthRiteFired` 差值广播手牌被动（对齐 `step-engine.js` `executeTurnAction`）。
///
/// 最外层的 `_kind` 计时把 `apply_exec` 按动作类型拆成 `play_card` / `attack` /
/// `evolve` / `activate` / `fusion` / `exec_other`（`PLAY_CARD` 内部再拆
/// `play_fast` / `play_slow`）；profiling 关闭时它只是一个 `None`。
pub fn execute_turn_action<E: StepEnv>(
  state: &mut GameState,
  action: &Action,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  env: &mut E,
) -> StepResult {
  let _kind = profile::scope(profile::action_bucket(action.action_type.as_ref()));
  let before_self = state.me.earth_rite_fired;
  let before_foe = state.opponent.earth_rite_fired;
  let r = execute_turn_action_core(state, action, ruleset, reg, env);
  let after_self = state.me.earth_rite_fired;
  let after_foe = state.opponent.earth_rite_fired;
  if after_self > before_self {
    env.on_earth_rite_self(
      &mut state.me,
      &mut state.opponent,
      after_self - before_self,
      ruleset,
      reg,
    );
  }
  if after_foe > before_foe {
    env.on_earth_rite(
      &mut state.me,
      Arc::make_mut(&mut state.opponent),
      "foe",
      after_foe - before_foe,
      ruleset,
      reg,
    );
  }
  r
}
