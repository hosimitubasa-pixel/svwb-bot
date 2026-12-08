use crate::core::damage::{
  apply_damage_ops, damage_unit, entrant_matches, expire_marked_deaths, hurt_leader,
  revert_temp_buffs, DamageOpsResult, DamageOpts,
};
use crate::core::draw::{fatigue_damage_sum, simulate_draw_counts};
use crate::core::dynamic::{
  fusion_material_ok, gate_passes, play_as_card, play_modes_fixed, reset_turn_counters,
  summon_hand_copy_pool, uses_enhance, GateCtx, HandCopyEntry, PlayModeOption,
};
use crate::core::effects::{
  effects_of_card, effects_of_unit, expand_effects, expand_for_emblem_cached_fast,
  expand_for_unit_cached, expand_for_unit_cached_fast, find_pre_expanded, ExpandOpts,
};
use crate::core::emblem::tick_emblems;
use crate::core::fast_ops::{execute_fast_batch, CompiledBatch, FastExecCtx};
use crate::core::randompick::resolve_random_pick_ops_cow;
use crate::profile;
use crate::core::registry::{
  compute_op_flags, hand_active_bits, op_flags, phase_bits, zone_bit_of_target, zone_bits,
  zones_mask_of_decl, CardRegistry, StaticCard,
};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, grant_flags, parse_card_id_num, Action, ActivePlayer, ActorRef, CardType,
  Emblem, EmblemIdSet, GameState, HandCard, PlayerState, Seat, Unit, UnitRare,
};
use crate::core::states::{attack_policy_of, has_grant, turn_end_hurt_of};
use crate::core::step_engine::{execute_turn_action, StepEnv};
use crate::core::summon::apply_summon_ops;
use crate::core::tohand::{apply_to_hand_ops, ToHandCtx};
use crate::core::unfired::resolve_unfired_ops;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

fn sim_uid_pool() -> &'static [Arc<str>; 64] {
  static SIM_UID_POOL: OnceLock<[Arc<str>; 64]> = OnceLock::new();
  SIM_UID_POOL.get_or_init(|| std::array::from_fn(|i| Arc::from(format!("__su{}", i))))
}

/// 零堆分配获取当前玩家场上唯一 UID：优先从 64 个静态预设 `__su0..__su63` 探查空闲槽位。
#[inline]
pub(crate) fn alloc_fast_uid(side: &PlayerState, seq: &mut usize) -> Arc<str> {
  let pool = sim_uid_pool();
  for _ in 0..pool.len() {
    let idx = *seq & 63;
    *seq = seq.wrapping_add(1);
    let cand = &pool[idx];
    let used = side.board.iter().any(|u| u.uid == *cand)
      || side.amulets.iter().any(|u| u.uid == *cand);
    if !used {
      return cand.clone();
    }
  }
  *seq = seq.wrapping_add(1);
  Arc::from(format!("__su_x_{}", *seq))
}

pub fn can_hit_leader(u: &Unit) -> bool {
  if !u.can_attack || u.attack <= 0 {
    return false;
  }
  if !attack_policy_of(u).leader {
    return false;
  }
  if u.summoned_this_turn != Some(false)
    && has_grant(u, grant_flags::RUSH)
    && !has_grant(u, grant_flags::CAN_HIT_LEADER)
  {
    return false;
  }
  true
}

#[inline]
pub fn can_attack_anything(u: &Unit) -> bool {
  u.can_attack && u.attack > 0
}

pub fn attackable_indices(board: &[Unit], attacker: &Unit) -> Vec<usize> {
  if !attack_policy_of(attacker).followers {
    return Vec::new();
  }
  let guards: Vec<usize> = board
    .iter()
    .enumerate()
    .filter(|(_, m)| has_grant(m, grant_flags::GUARD) && !has_grant(m, grant_flags::STEALTH))
    .map(|(i, _)| i)
    .collect();
  if !guards.is_empty() && !has_grant(attacker, grant_flags::IGNORE_GUARD) {
    return guards;
  }
  board
    .iter()
    .enumerate()
    .filter(|(_, m)| !has_grant(m, grant_flags::WARD) && !has_grant(m, grant_flags::STEALTH))
    .map(|(i, _)| i)
    .collect()
}

pub fn leader_face_damage(state: &GameState) -> i32 {
  let my_board = &state.me.board;
  let opp_board = &state.opponent.board;
  let guarded = opp_board.iter().any(|m| {
    m.health > 0 && has_grant(m, grant_flags::GUARD) && !has_grant(m, grant_flags::STEALTH)
  });
  if guarded
    && !my_board
      .iter()
      .any(|u| u.health > 0 && has_grant(u, grant_flags::IGNORE_GUARD))
  {
    return 0;
  }
  let mut face = 0_i32;
  for u in my_board.iter() {
    if u.health > 0 && can_hit_leader(u) {
      let times = u.attacks_left.max(1);
      face += u.attack.max(0) * times;
    }
  }
  face
}

#[derive(Debug, Clone)]
enum ModeSel {
  None,
  Single(usize),
  Multi(Vec<usize>),
}

fn mode_indices_of(card: &HandCard, reg: &CardRegistry) -> Option<Vec<usize>> {
  let modes = effects_of_card(card, reg)?
    .get("onPlay")?
    .get("modes")?
    .as_array()?;
  if modes.len() < 2 {
    return None;
  }
  let live: Vec<usize> = modes
    .iter()
    .enumerate()
    .filter(|(_, m)| {
      let Some(obj) = m.as_object() else {
        return false;
      };
      obj.values().any(|v| {
        if let Some(arr) = v.as_array() {
          !arr.is_empty()
        } else if let Some(inner) = v.as_object() {
          !inner.is_empty()
        } else {
          false
        }
      })
    })
    .map(|(i, _)| i)
    .collect();
  if live.is_empty() {
    None
  } else {
    Some(live)
  }
}

fn mode_branch_live(
  mode: &Value,
  me: &PlayerState,
  opp: &PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> bool {
  let Some(obj) = mode.as_object() else {
    return true;
  };
  let mut saw_gate = false;
  let mut any_ok = false;
  let ctx = GateCtx {
    ruleset: Some(ruleset),
    reg: Some(reg),
    ..GateCtx::default()
  };
  for v in obj.values() {
    let Some(list) = v.as_array() else {
      continue;
    };
    for op in list {
      let Some(op_obj) = op.as_object() else {
        continue;
      };
      let Some(gate) = op_obj.get("gate").filter(|g| !g.is_null()) else {
        any_ok = true;
        continue;
      };
      saw_gate = true;
      if gate_passes(Some(gate), Some(me), None, Some(opp), &ctx) {
        any_ok = true;
      }
    }
  }
  !saw_gate || any_ok
}

fn mode_selection_live(
  sel: &ModeSel,
  card: &HandCard,
  me: &PlayerState,
  opp: &PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> bool {
  if matches!(sel, ModeSel::None) {
    return true;
  }
  let Some(modes) = effects_of_card(card, reg)
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("modes"))
    .and_then(|m| m.as_array())
  else {
    return true;
  };
  let idxs: &[usize] = match sel {
    ModeSel::None => return true,
    ModeSel::Single(i) => std::slice::from_ref(i),
    ModeSel::Multi(v) => v.as_slice(),
  };
  if idxs.is_empty() {
    return true;
  }
  idxs
    .iter()
    .all(|&i| modes.get(i).is_none_or(|m| mode_branch_live(m, me, opp, ruleset, reg)))
}

fn binomial(n: usize, k: usize) -> usize {
  if k > n {
    return 0;
  }
  let mut r = 1_usize;
  for i in 0..k {
    r = r * (n - i) / (i + 1);
  }
  r
}

fn combos_of(list: &[usize], k: usize) -> Vec<Vec<usize>> {
  fn walk(list: &[usize], k: usize, start: usize, acc: &mut Vec<usize>, out: &mut Vec<Vec<usize>>) {
    if acc.len() == k {
      out.push(acc.clone());
      return;
    }
    for i in start..list.len() {
      acc.push(list[i]);
      walk(list, k, i + 1, acc, out);
      acc.pop();
    }
  }
  let mut out = Vec::new();
  let mut acc = Vec::with_capacity(k);
  walk(list, k, 0, &mut acc, &mut out);
  out
}

enum ModeSelList {
  One(ModeSel),
  Many(Vec<ModeSel>),
}

impl ModeSelList {
  fn into_iter_sels(self) -> ModeSelIter {
    match self {
      Self::One(s) => ModeSelIter::One(Some(s)),
      Self::Many(v) => ModeSelIter::Many(v.into_iter()),
    }
  }
}

enum ModeSelIter {
  One(Option<ModeSel>),
  Many(std::vec::IntoIter<ModeSel>),
}

impl Iterator for ModeSelIter {
  type Item = ModeSel;
  #[inline]
  fn next(&mut self) -> Option<Self::Item> {
    match self {
      Self::One(opt) => opt.take(),
      Self::Many(it) => it.next(),
    }
  }
}

#[inline]
fn static_card_for_hand<'a>(card: &HandCard, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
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

fn mode_selections_of(
  card: &HandCard,
  me: Option<&PlayerState>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> ModeSelList {
  if let Some(sc) = static_card_for_hand(card, reg) {
    if !sc.has_modes {
      return ModeSelList::One(ModeSel::None);
    }
  }
  let Some(live) = mode_indices_of(card, reg) else {
    return ModeSelList::One(ModeSel::None);
  };
  let eff = effects_of_card(card, reg);
  let decl = eff.and_then(|e| e.get("onPlay"));
  if let Some(p) = me {
    if let Some(board_min) = decl
      .and_then(|d| d.get("allWhen"))
      .and_then(|a| a.get("boardCardMin"))
      .and_then(|v| v.as_f64())
    {
      if board_min.is_finite() && board_min > 0.0 {
        let on_field = (p.board.len() + p.amulets.len()) as f64;
        if on_field >= board_min {
          return ModeSelList::One(ModeSel::Multi(live));
        }
      }
    }
    if let Some(mag) = decl.and_then(|d| d.get("modesAllGate")).filter(|v| v.is_object()) {
      let ctx = GateCtx {
        ruleset: Some(ruleset),
        reg: Some(reg),
        ..GateCtx::default()
      };
      if gate_passes(Some(mag), Some(p), None, None, &ctx) {
        return ModeSelList::One(ModeSel::Multi(live));
      }
    }
    if eff
      .and_then(|e| e.get("enhance"))
      .and_then(|eh| eh.get("allModes"))
      .and_then(|v| v.as_bool())
      == Some(true)
      && uses_enhance(card, p, reg)
    {
      return ModeSelList::One(ModeSel::Multi(live));
    }
  }
  let k = decl
    .and_then(|d| d.get("modeCount"))
    .and_then(|v| v.as_u64())
    .unwrap_or(1) as usize;
  if k <= 1 {
    return ModeSelList::Many(live.into_iter().map(ModeSel::Single).collect());
  }
  if k >= live.len() {
    return ModeSelList::One(ModeSel::Multi(live));
  }
  if binomial(live.len(), k) > 64 {
    return ModeSelList::Many(live.into_iter().map(ModeSel::Single).collect());
  }
  ModeSelList::Many(combos_of(&live, k).into_iter().map(ModeSel::Multi).collect())
}

#[inline]
fn zones_mask_of_ops(ops: &[Value]) -> u8 {
  let mut mask = 0_u8;
  for op in ops {
    mask |= zone_bit_of_target(op.get("to").and_then(|v| v.as_str()));
  }
  mask
}

#[inline]
fn play_chosen_zones_mask(card: &HandCard, reg: &CardRegistry) -> u8 {
  if let Some(sc) = static_card_for_hand(card, reg) {
    return sc.play_chosen_zones_mask;
  }
  let Some(eff) = effects_of_card(card, reg) else {
    return 0;
  };
  let mut mask = zones_mask_of_decl(eff.get("onPlay"));
  mask |= zones_mask_of_decl(eff.get("enhance").and_then(|e| e.get("onPlay")));
  if let Some(modes) = eff
    .get("onPlay")
    .and_then(|p| p.get("modes"))
    .and_then(|m| m.as_array())
  {
    for m in modes {
      mask |= zones_mask_of_decl(Some(m));
    }
  }
  mask
}

#[derive(Debug, Clone, Copy)]
struct TargetChoice {
  target_index: usize,
  target_zone: Option<&'static str>,
}

struct TargetChoicesBuf {
  buf: [TargetChoice; 16],
  len: usize,
  heap: Option<Vec<TargetChoice>>,
}

impl TargetChoicesBuf {
  #[inline]
  fn new() -> Self {
    Self {
      buf: [TargetChoice {
        target_index: 0,
        target_zone: None,
      }; 16],
      len: 0,
      heap: None,
    }
  }

  #[inline]
  fn clear(&mut self) {
    self.len = 0;
    if let Some(h) = self.heap.as_mut() {
      h.clear();
    }
  }

  #[inline]
  fn is_empty(&self) -> bool {
    self.len == 0 && self.heap.as_ref().is_none_or(Vec::is_empty)
  }

  #[inline]
  fn push(&mut self, c: TargetChoice) {
    if let Some(h) = self.heap.as_mut() {
      h.push(c);
    } else if self.len < 16 {
      self.buf[self.len] = c;
      self.len += 1;
    } else {
      let mut v = Vec::with_capacity(24);
      v.extend_from_slice(&self.buf[..16]);
      v.push(c);
      self.heap = Some(v);
      self.len = 0;
    }
  }

  #[inline]
  fn as_slice(&self) -> &[TargetChoice] {
    if let Some(h) = self.heap.as_ref() {
      h.as_slice()
    } else {
      &self.buf[..self.len]
    }
  }
}

fn fill_target_choices(
  zones_mask: u8,
  me: &PlayerState,
  opp: &PlayerState,
  out: &mut TargetChoicesBuf,
) {
  out.clear();
  if zones_mask == 0 {
    return;
  }
  if (zones_mask & zone_bits::FOE) != 0 {
    for (i, m) in opp.board.iter().enumerate() {
      if !has_grant(m, grant_flags::AURA) && !has_grant(m, grant_flags::STEALTH) {
        out.push(TargetChoice {
          target_index: i,
          target_zone: None,
        });
      }
    }
  }
  if (zones_mask & zone_bits::FOE_LEADER) != 0 {
    out.push(TargetChoice {
      target_index: 0,
      target_zone: Some("foeLeader"),
    });
  }
  if (zones_mask & zone_bits::OWN) != 0 {
    for target_index in 0..me.board.len() {
      out.push(TargetChoice {
        target_index,
        target_zone: Some("own"),
      });
    }
  }
}

fn hand_copy_choices_of(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> Vec<usize> {
  if let Some(sc) = static_card_for_hand(card, reg) {
    if !sc.has_summon_hand_copy {
      return Vec::new();
    }
  }
  let Some(copies) = effects_of_card(card, reg)
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("summonHandCopy"))
  else {
    return Vec::new();
  };
  let first = if let Some(arr) = copies.as_array() {
    arr.first()
  } else if copies.is_object() {
    Some(copies)
  } else {
    None
  };
  let Some(first_obj) = first else {
    return Vec::new();
  };
  let where_obj = first_obj.get("where");
  let Some(hand) = me.hand.as_ref() else {
    return Vec::new();
  };
  let entries: Vec<HandCopyEntry> = hand
    .iter()
    .enumerate()
    .map(|(hand_index, c)| HandCopyEntry {
      hand_index,
      cost: c.cost,
      tribe: c.tribe.as_deref().cloned().unwrap_or_default(),
      cls: c.cls.to_string(),
      follower: c.card_type == Some(CardType::Follower),
    })
    .collect();
  summon_hand_copy_pool(&entries, where_obj)
    .into_iter()
    .map(|e| e.hand_index)
    .collect()
}

fn return_hand_choices_of(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> Vec<usize> {
  if let Some(sc) = static_card_for_hand(card, reg) {
    if !sc.has_return_hand_to_deck {
      return Vec::new();
    }
  }
  let Some(decls) = effects_of_card(card, reg)
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("returnHandToDeck"))
  else {
    return Vec::new();
  };
  let mut want = 0_usize;
  if let Some(arr) = decls.as_array() {
    for d in arr {
      if let Some(n) = d.get("count").and_then(|v| v.as_f64()) {
        if n.is_finite() && n > 0.0 {
          want += n.trunc() as usize;
        }
      }
    }
  } else if decls.is_object() {
    if let Some(n) = decls.get("count").and_then(|v| v.as_f64()) {
      if n.is_finite() && n > 0.0 {
        want += n.trunc() as usize;
      }
    }
  } else {
    return Vec::new();
  }
  if want == 0 {
    return Vec::new();
  }
  let hand_len = me.hand.as_ref().map_or(0, |h| h.len());
  if hand_len <= want + 1 {
    return Vec::new();
  }
  (0..hand_len).collect()
}

fn evolve_replay_modes(
  u: &Unit,
  mode: &str,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> ModeSelList {
  if u.custom_effects().is_none() {
    if let Some(sc) = u
      .card_idx
      .and_then(|i| reg.cards.get(i as usize))
      .or_else(|| reg.get_by_id(&u.card_id))
    {
      if !sc.has_evolve_replay {
        return ModeSelList::One(ModeSel::None);
      }
    }
  }
  let Some(fx) = effects_of_unit(u, reg) else {
    return ModeSelList::One(ModeSel::None);
  };
  let replay = if mode == "super" {
    fx.get("onSuperEvolve")
      .and_then(|s| s.get("replayOnPlay"))
      .and_then(|b| b.as_bool())
      == Some(true)
      || fx
        .get("onEvolve")
        .and_then(|s| s.get("replayOnPlay"))
        .and_then(|b| b.as_bool())
        == Some(true)
  } else {
    fx.get("onEvolve")
      .and_then(|s| s.get("replayOnPlay"))
      .and_then(|b| b.as_bool())
      == Some(true)
  };
  if !replay {
    return ModeSelList::One(ModeSel::None);
  }
  let mut tmp = HandCard::default();
  tmp.card_id = u.card_id.clone();
  tmp.card_idx = u.card_idx;
  mode_selections_of(&tmp, None, ruleset, reg)
}

#[inline]
fn new_action(action_type: &'static str) -> Action {
  Action {
    action_type: Cow::Borrowed(action_type),
    hand_index: None,
    card_id: None,
    card_id_num: 0,
    card_idx: None,
    attacker_index: None,
    amulet_index: None,
    board_index: None,
    mode: None,
    super_evolve: None,
    play_mode: None,
    mode_index: None,
    mode_indexes: None,
    material_index: None,
    target_hand_index: None,
    target_kind: None,
    target_index: None,
    target_zone: None,
  }
}

#[inline]
fn new_action_cow(action_type: Cow<'static, str>) -> Action {
  Action {
    action_type,
    hand_index: None,
    card_id: None,
    card_id_num: 0,
    card_idx: None,
    attacker_index: None,
    amulet_index: None,
    board_index: None,
    mode: None,
    super_evolve: None,
    play_mode: None,
    mode_index: None,
    mode_indexes: None,
    material_index: None,
    target_hand_index: None,
    target_kind: None,
    target_index: None,
    target_zone: None,
  }
}

#[inline]
fn apply_mode_sel(act: &mut Action, sel: &ModeSel) {
  match sel {
    ModeSel::None => {}
    ModeSel::Single(idx) => act.mode_index = Some(*idx),
    ModeSel::Multi(idxs) => act.mode_indexes = Some(idxs.clone()),
  }
}

/// 逐行复刻 `src/core/legality.js` 的 `enumerateActions(state, ruleset)`。
pub fn enumerate_actions(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> Vec<Action> {
  let mut out: Vec<Action> = Vec::with_capacity(28);
  enumerate_actions_into(state, ruleset, reg, false, &mut out);
  out
}

pub fn enumerate_actions_into(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  skip_end_turn: bool,
  out: &mut Vec<Action>,
) {
  out.clear();
  let me = &state.me;
  let opp = &state.opponent;
  let mut choice_buf = TargetChoicesBuf::new();
  let mut may_have_dup = false;

  let on_field = me.board.len() + me.amulets.len();
  let board_full = on_field >= ruleset.board_max;
  let hand = me.hand_slice();
  let mut hand_sc: [Option<&StaticCard>; 16] = [None; 16];
  let mut any_fusion = false;
  for (i, card) in hand.iter().enumerate() {
    let sc = static_card_for_hand(card, reg);
    if i < 16 {
      hand_sc[i] = sc;
    }
    if !card.fused_this_turn && sc.is_none_or(|s| s.has_fusion) {
      any_fusion = true;
    }
  }

  // 1. PLAY_CARD
  for (hand_index, card) in hand.iter().enumerate() {
    let sc_opt = if hand_index < 16 {
      hand_sc[hand_index]
    } else {
      static_card_for_hand(card, reg)
    };
    let (modes_arr, modes_len) = if card.custom_effects.is_none()
      && sc_opt.is_some_and(|sc| !sc.has_dynamic_cost)
    {
      (
        [
          Some(PlayModeOption {
            mode: "normal",
            cost: card.cost,
            card_type: card.card_type,
          }),
          None,
          None,
        ],
        1_usize,
      )
    } else {
      play_modes_fixed(card, me, reg)
    };
    for pm in modes_arr[..modes_len].iter().flatten() {
      if modes_len > 1 {
        may_have_dup = true;
      }
      if pm.cost > me.resource {
        continue;
      }
      if board_full && matches!(pm.card_type, Some(CardType::Follower) | Some(CardType::Amulet)) {
        continue;
      }
      let as_card: Cow<'_, HandCard> = if pm.mode == "normal" {
        Cow::Borrowed(card.as_ref())
      } else {
        play_as_card(card, Some(pm.mode), reg)
      };
      let sc_fast = if pm.mode == "normal" && card.custom_effects.is_none() {
        sc_opt
      } else {
        static_card_for_hand(&as_card, reg)
      };
      let mut base = new_action("PLAY_CARD");
      base.hand_index = Some(hand_index);
      base.card_id = Some(card.card_id.clone());
      base.card_id_num = card.card_id_num;
      base.card_idx = card.card_idx;
      if pm.card_type == Some(CardType::Follower) {
        base.board_index = Some(me.board.len());
      }
      if pm.mode != "normal" {
        base.play_mode = Some(Cow::Borrowed(pm.mode));
      }

      if sc_fast.is_some_and(|sc| !sc.has_modes) {
        let zones_mask = sc_fast.unwrap().play_chosen_zones_mask;
        let stays_on_field =
          matches!(pm.card_type, Some(CardType::Follower) | Some(CardType::Amulet));
        if zones_mask == 0 {
          choice_buf.clear();
        } else {
          fill_target_choices(zones_mask, me, opp, &mut choice_buf);
          if !stays_on_field && choice_buf.is_empty() {
            continue;
          }
        }
        let sc_ref = sc_fast.unwrap();
        let need_hand_choice = sc_ref.has_summon_hand_copy || sc_ref.has_return_hand_to_deck;
        if need_hand_choice {
          may_have_dup = true;
        }
        if choice_buf.is_empty() && !need_hand_choice {
          out.push(base);
          continue;
        }
        let hand_choices = if !need_hand_choice {
          Vec::new()
        } else {
          let copy_choices = hand_copy_choices_of(&as_card, me, reg);
          if !copy_choices.is_empty() {
            copy_choices
          } else {
            return_hand_choices_of(&as_card, me, reg)
          }
        };
        if choice_buf.is_empty() {
          for &thi in &hand_choices {
            let mut with_hc = base.clone();
            with_hc.target_hand_index = Some(thi);
            out.push(with_hc);
          }
          if hand_choices.is_empty() {
            out.push(base);
          }
        } else {
          for c in choice_buf.as_slice() {
            let mut s = base.clone();
            s.target_index = Some(c.target_index);
            s.target_zone = c.target_zone.map(Cow::Borrowed);
            if hand_choices.is_empty() {
              out.push(s);
            } else {
              for &thi in &hand_choices {
                let mut with_hc = s.clone();
                with_hc.target_hand_index = Some(thi);
                out.push(with_hc);
              }
            }
          }
        }
        continue;
      }

      if let Some(sc_ref) = sc_fast {
        if let Some(spec) = sc_ref.modes_spec.as_ref().filter(|s| !s.has_complex_all_gate) {
          if modes_len > 1 || sc_ref.has_summon_hand_copy || sc_ref.has_return_hand_to_deck {
            may_have_dup = true;
          }
          let all_modes = spec.board_card_min.is_some_and(|bm| on_field >= bm)
            || spec.modes_all_gate.as_ref().is_some_and(|g| {
              g.check_no_pay(me, opp, None, Some(&as_card), ruleset, reg, 0)
            })
            || (spec.enhance_all_modes && uses_enhance(&as_card, me, reg))
            || spec.mode_count >= spec.live_indices.len();
          let use_combos = !all_modes && spec.mode_count > 1 && !spec.combos.is_empty();
          let sel_len = if all_modes {
            1
          } else if use_combos {
            spec.combos.len()
          } else {
            spec.live_indices.len()
          };

          let is_branch_live = |idx: usize| -> bool {
            let Some(br) = spec.branches.get(idx) else {
              return true;
            };
            if br.always_live {
              return true;
            }
            if let Some(ref gs) = br.any_gates {
              gs.iter()
                .any(|g| g.check_no_pay(me, opp, None, Some(&as_card), ruleset, reg, 0))
            } else {
              mode_selection_live(&ModeSel::Single(idx), &as_card, me, opp, ruleset, reg)
            }
          };

          let zones_mask = sc_ref.play_chosen_zones_mask;
          let stays_on_field =
            matches!(pm.card_type, Some(CardType::Follower) | Some(CardType::Amulet));
          if zones_mask == 0 {
            choice_buf.clear();
          } else {
            fill_target_choices(zones_mask, me, opp, &mut choice_buf);
          }
          let need_hand_choice = sc_ref.has_summon_hand_copy || sc_ref.has_return_hand_to_deck;
          let hand_choices = if !need_hand_choice {
            Vec::new()
          } else {
            let copy_choices = hand_copy_choices_of(&as_card, me, reg);
            if !copy_choices.is_empty() {
              copy_choices
            } else {
              return_hand_choices_of(&as_card, me, reg)
            }
          };

          for si in 0..sel_len {
            let live_ok = if all_modes {
              spec.live_indices.iter().copied().all(&is_branch_live)
            } else if use_combos {
              spec.combos[si].iter().copied().all(&is_branch_live)
            } else {
              is_branch_live(spec.live_indices[si])
            };
            if !live_ok {
              continue;
            }
            if zones_mask != 0 && !stays_on_field && choice_buf.is_empty() {
              continue;
            }
            let mut shaped = base.clone();
            if all_modes {
              shaped.mode_indexes = Some(spec.live_indices.clone());
            } else if use_combos {
              shaped.mode_indexes = Some(spec.combos[si].clone());
            } else {
              shaped.mode_index = Some(spec.live_indices[si]);
            }
            if choice_buf.is_empty() {
              if hand_choices.is_empty() {
                out.push(shaped);
              } else {
                for &thi in &hand_choices {
                  let mut with_hc = shaped.clone();
                  with_hc.target_hand_index = Some(thi);
                  out.push(with_hc);
                }
              }
            } else {
              for c in choice_buf.as_slice() {
                let mut s = shaped.clone();
                s.target_index = Some(c.target_index);
                s.target_zone = c.target_zone.map(Cow::Borrowed);
                if hand_choices.is_empty() {
                  out.push(s);
                } else {
                  for &thi in &hand_choices {
                    let mut with_hc = s.clone();
                    with_hc.target_hand_index = Some(thi);
                    out.push(with_hc);
                  }
                }
              }
            }
          }
          continue;
        }
      }

      may_have_dup = true;
      for sel in mode_selections_of(&as_card, Some(me), ruleset, reg).into_iter_sels() {
        if !mode_selection_live(&sel, &as_card, me, opp, ruleset, reg) {
          continue;
        }
        let mut shaped = base.clone();
        apply_mode_sel(&mut shaped, &sel);

        let zones_mask = play_chosen_zones_mask(&as_card, reg);
        let stays_on_field =
          matches!(pm.card_type, Some(CardType::Follower) | Some(CardType::Amulet));
        if zones_mask == 0 {
          choice_buf.clear();
        } else {
          fill_target_choices(zones_mask, me, opp, &mut choice_buf);
          if !stays_on_field && choice_buf.is_empty() {
            continue;
          }
        }

        let need_hand_choice = sc_fast
          .is_none_or(|sc| sc.has_summon_hand_copy || sc.has_return_hand_to_deck);
        let hand_choices = if !need_hand_choice {
          Vec::new()
        } else {
          let copy_choices = hand_copy_choices_of(&as_card, me, reg);
          if !copy_choices.is_empty() {
            copy_choices
          } else {
            return_hand_choices_of(&as_card, me, reg)
          }
        };

        if choice_buf.is_empty() {
          if hand_choices.is_empty() {
            out.push(shaped);
          } else {
            for &thi in &hand_choices {
              let mut with_hc = shaped.clone();
              with_hc.target_hand_index = Some(thi);
              out.push(with_hc);
            }
          }
        } else {
          for c in choice_buf.as_slice() {
            let mut s = shaped.clone();
            s.target_index = Some(c.target_index);
            s.target_zone = c.target_zone.map(Cow::Borrowed);
            if hand_choices.is_empty() {
              out.push(s);
            } else {
              for &thi in &hand_choices {
                let mut with_hc = s.clone();
                with_hc.target_hand_index = Some(thi);
                out.push(with_hc);
              }
            }
          }
        }
      }
    }
  }

  // 2. FUSION
  if any_fusion {
    for (hand_index, card) in hand.iter().enumerate() {
      if card.fused_this_turn {
        continue;
      }
      let sc_opt = if hand_index < 16 {
        hand_sc[hand_index]
      } else {
        static_card_for_hand(card, reg)
      };
      if let Some(sc) = sc_opt {
        if !sc.has_fusion {
          continue;
        }
      }
      let Some(fus) = effects_of_card(card, reg).and_then(|e| e.get("fusion")) else {
        continue;
      };
      if fus.is_null() {
        continue;
      }
      let fus_cost = fus.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0);
      if fus_cost > (me.resource as f64) {
        continue;
      }
      let mat_req = fus.get("material").and_then(|v| v.as_str());
      for (material_index, mat) in hand.iter().enumerate() {
        if material_index == hand_index {
          continue;
        }
        if !fusion_material_ok(mat, mat_req) {
          continue;
        }
        let mut act = new_action("FUSION");
        act.hand_index = Some(hand_index);
        act.material_index = Some(material_index);
        act.card_id = Some(card.card_id.clone());
        act.card_id_num = card.card_id_num;
        act.card_idx = card.card_idx;
        out.push(act);
      }
    }
  }

  // 3. ACTIVATE
  for (amulet_index, u) in me.amulets.iter().enumerate() {
    if u.has_activated_this_turn {
      continue;
    }
    let sc_opt = if u.silenced || u.custom_effects().is_some() {
      None
    } else {
      u.card_idx
        .and_then(|i| reg.cards.get(i as usize))
        .or_else(|| reg.get_by_id(&u.card_id))
    };
    let zones_mask = if let Some(sc) = sc_opt {
      if !sc.has_activate || sc.activate_cost > me.resource {
        continue;
      }
      sc.activate_zones_mask
    } else {
      let Some(act_decl) = effects_of_unit(u, reg).and_then(|e| e.get("activate")) else {
        continue;
      };
      if act_decl.is_null() {
        continue;
      }
      let act_cost = act_decl.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0);
      if act_cost > (me.resource as f64) {
        continue;
      }
      let act_ops = expand_for_unit_cached(u, "onActivate", None, reg);
      zones_mask_of_ops(&act_ops)
    };
    let mut base = new_action("ACTIVATE");
    base.amulet_index = Some(amulet_index);
    base.card_id = Some(u.card_id.clone());
    base.card_id_num = u.card_id_num;
    base.card_idx = u.card_idx;

    fill_target_choices(zones_mask, me, opp, &mut choice_buf);
    if choice_buf.is_empty() {
      out.push(base);
    } else {
      for c in choice_buf.as_slice() {
        let mut a = base.clone();
        a.target_index = Some(c.target_index);
        a.target_zone = c.target_zone.map(Cow::Borrowed);
        a.target_kind = Some(Cow::Borrowed("UNIT"));
        out.push(a);
      }
    }
  }

  // 4. ATTACK（预扫一次敌方守护标志，零 Vec 堆分配）
  let opp_has_guard = opp
    .board
    .iter()
    .any(|x| has_grant(x, grant_flags::GUARD) && !has_grant(x, grant_flags::STEALTH));
  for (attacker_index, m) in me.board.iter().enumerate() {
    if !can_attack_anything(m) {
      continue;
    }
    if attack_policy_of(m).followers {
      if opp_has_guard && !has_grant(m, grant_flags::IGNORE_GUARD) {
        for (target_index, dm) in opp.board.iter().enumerate() {
          if has_grant(dm, grant_flags::GUARD) && !has_grant(dm, grant_flags::STEALTH) {
            let mut a = new_action("ATTACK");
            a.attacker_index = Some(attacker_index);
            a.target_kind = Some(Cow::Borrowed("UNIT"));
            a.target_index = Some(target_index);
            out.push(a);
          }
        }
      } else {
        for (target_index, dm) in opp.board.iter().enumerate() {
          if !has_grant(dm, grant_flags::WARD) && !has_grant(dm, grant_flags::STEALTH) {
            let mut a = new_action("ATTACK");
            a.attacker_index = Some(attacker_index);
            a.target_kind = Some(Cow::Borrowed("UNIT"));
            a.target_index = Some(target_index);
            out.push(a);
          }
        }
      }
    }
    let leader_is_open = !opp_has_guard || has_grant(m, grant_flags::IGNORE_GUARD);
    if leader_is_open && can_hit_leader(m) {
      let mut a = new_action("ATTACK");
      a.attacker_index = Some(attacker_index);
      a.target_kind = Some(Cow::Borrowed("LEADER"));
      out.push(a);
    }
  }

  // 5. EVOLVE
  if !me.evolved_this_turn && (me.ep_remaining > 0 || me.sep_remaining > 0) && !me.board.is_empty()
  {
    if let Some(evo) = ruleset.evolution.as_ref() {
      let turn = state.turn;
      let normal_open = evo.evolve.as_ref().is_some_and(|spec| {
        let req = match state.my_seat {
          Seat::Second => spec.from_turn_second,
          Seat::First => spec.from_turn_first,
        };
        turn >= req
      });
      let super_open = evo.super_evolve.as_ref().is_some_and(|spec| {
        let req = match state.my_seat {
          Seat::Second => spec.from_turn_second,
          Seat::First => spec.from_turn_first,
        };
        turn >= req
      });

      if (normal_open && me.ep_remaining > 0) || (super_open && me.sep_remaining > 0) {
        for (i, u) in me.board.iter().enumerate() {
          if u.evolved {
            continue;
          }
          if normal_open && me.ep_remaining > 0 {
            let mut n = 0_usize;
            for sel in evolve_replay_modes(u, "normal", ruleset, reg).into_iter_sels() {
              n += 1;
              let mut a = new_action("EVOLVE");
              a.attacker_index = Some(i);
              a.card_idx = u.card_idx;
              a.mode = Some(Cow::Borrowed("normal"));
              apply_mode_sel(&mut a, &sel);
              out.push(a);
            }
            if n > 1 {
              may_have_dup = true;
            }
          }
          if super_open && me.sep_remaining > 0 {
            let mut n = 0_usize;
            for sel in evolve_replay_modes(u, "super", ruleset, reg).into_iter_sels() {
              n += 1;
              let mut a = new_action("EVOLVE");
              a.attacker_index = Some(i);
              a.card_idx = u.card_idx;
              a.mode = Some(Cow::Borrowed("super"));
              apply_mode_sel(&mut a, &sel);
              out.push(a);
            }
            if n > 1 {
              may_have_dup = true;
            }
          }
        }
      }
    }
  }

  // 5.5 USE_EXTRA_PP
  if let Some(xp) = ruleset.extra_pp.as_ref() {
    if let Some(pp_type) = xp.action_type.as_deref() {
      if state.my_seat.as_str() == xp.side {
        if let Some(x) = me.extra_pp.as_ref() {
          if x.available && !x.pending && !x.used_this_turn && x.uses < xp.total_uses {
            let cow_ty = if pp_type == "USE_EXTRA_PP" {
              Cow::Borrowed("USE_EXTRA_PP")
            } else {
              Cow::Owned(pp_type.to_string())
            };
            out.push(new_action_cow(cow_ty));
          }
        }
      }
    }
  }

  // 6. END_TURN
  if !skip_end_turn {
    let et = ruleset.end_turn_action_type.as_str();
    let cow_et = if et == "END_TURN" {
      Cow::Borrowed("END_TURN")
    } else {
      Cow::Owned(et.to_string())
    };
    out.push(new_action_cow(cow_et));
  }

  // 保序零分配去重（按 action_key_hash + same_action_key）
  if may_have_dup && out.len() > 1 {
    let mut hashes: [u64; 64] = [0; 64];
    let mut kept = 0_usize;
    let use_stack = out.len() <= 64;
    if use_stack {
      let mut write_idx = 0_usize;
      for read_idx in 0..out.len() {
        let h = out[read_idx].action_key_hash();
        let mut dup = false;
        for k in 0..kept {
          if hashes[k] == h && out[k].same_action_key(&out[read_idx]) {
            dup = true;
            break;
          }
        }
        if !dup {
          hashes[kept] = h;
          kept += 1;
          if write_idx != read_idx {
            out.swap(write_idx, read_idx);
          }
          write_idx += 1;
        }
      }
      out.truncate(write_idx);
    } else {
      let mut seen = HashSet::with_capacity(out.len());
      out.retain(|a| seen.insert(a.action_key()));
    }
  }
}

pub fn validate_action(
  state: &GameState,
  action: &Action,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> bool {
  let key = action.action_key();
  enumerate_actions(state, ruleset, reg)
    .iter()
    .any(|a| a.action_key() == key)
}

// =========================================================================
// 浅模拟执行层（对齐 `src/core/legality.js` L54-328 & L1107-1369）
// =========================================================================

#[derive(Clone, Copy, Default)]
struct SweepExtra<'a> {
  only_emblems: Option<&'a EmblemIdSet>,
  own_turn: Option<bool>,
  attack_leader: Option<bool>,
}

fn read_actor_unit<'a>(
  r: &'a ActorRef,
  owner: &'a PlayerState,
  foe: &'a PlayerState,
) -> Option<&'a Unit> {
  match r {
    ActorRef::SelfBoard(uid) => owner.board.iter().find(|u| u.uid == *uid),
    ActorRef::SelfAmulet(uid) => owner.amulets.iter().find(|u| u.uid == *uid),
    ActorRef::FoeBoard(uid) => foe.board.iter().find(|u| u.uid == *uid),
    ActorRef::FoeAmulet(uid) => foe.amulets.iter().find(|u| u.uid == *uid),
    ActorRef::SelfEmblem(_) => None,
    ActorRef::Detached(u) => Some(u),
  }
}

fn expand_actor_cached_flags<'a>(
  r: &ActorRef,
  owner: &PlayerState,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (std::borrow::Cow<'a, [Value]>, u16) {
  let (ops, fl, _) = expand_actor_cached_fast(r, owner, phase, who, reg);
  (ops, fl)
}

fn expand_actor_cached_fast<'a>(
  r: &ActorRef,
  owner: &PlayerState,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (std::borrow::Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
  match r {
    ActorRef::SelfBoard(uid) => owner
      .board
      .iter()
      .find(|u| u.uid == *uid)
      .map_or((std::borrow::Cow::Borrowed(&[]), 0, None), |u| {
        expand_for_unit_cached_fast(u, phase, who, reg)
      }),
    ActorRef::SelfAmulet(uid) => owner
      .amulets
      .iter()
      .find(|u| u.uid == *uid)
      .map_or((std::borrow::Cow::Borrowed(&[]), 0, None), |u| {
        expand_for_unit_cached_fast(u, phase, who, reg)
      }),
    ActorRef::SelfEmblem(eid) => owner
      .emblems
      .iter()
      .find(|e| e.eid == *eid)
      .map_or((std::borrow::Cow::Borrowed(&[]), 0, None), |e| {
        expand_for_emblem_cached_fast(e, phase, who, reg)
      }),
    _ => (std::borrow::Cow::Borrowed(&[]), 0, None),
  }
}

fn actor_once_per_turn(r: &ActorRef, owner: &PlayerState, reg: &CardRegistry) -> bool {
  let check_unit = |u: &Unit| -> bool {
    if u.silenced {
      return false;
    }
    if let Some(c) = u.custom_effects() {
      return c.get("oncePerTurn").and_then(|v| v.as_bool()) == Some(true);
    }
    u.card_idx
      .and_then(|i| reg.cards.get(i as usize))
      .or_else(|| if u.card_id.is_empty() { None } else { reg.get_by_id(&u.card_id) })
      .is_some_and(|sc| sc.once_per_turn)
  };
  match r {
    ActorRef::SelfBoard(uid) => owner.board.iter().find(|u| u.uid == *uid).is_some_and(check_unit),
    ActorRef::SelfAmulet(uid) => owner.amulets.iter().find(|u| u.uid == *uid).is_some_and(check_unit),
    ActorRef::SelfEmblem(eid) => owner.emblems.iter().find(|e| e.eid == *eid).is_some_and(|e| {
      if let Some(c) = e.effects.as_ref() {
        c.get("oncePerTurn").and_then(|v| v.as_bool()) == Some(true)
      } else {
        reg.emblem_by_name(&e.name).is_some_and(|ed| ed.once_per_turn)
      }
    }),
    _ => false,
  }
}

fn actor_is_on_field(r: &ActorRef, owner: &PlayerState) -> bool {
  match r {
    ActorRef::SelfBoard(uid) => owner.board.iter().any(|u| u.uid == *uid),
    ActorRef::SelfAmulet(uid) => owner.amulets.iter().any(|u| u.uid == *uid),
    ActorRef::SelfEmblem(eid) => owner.emblems.iter().any(|e| e.eid == *eid),
    _ => false,
  }
}

fn actor_sim_fired_has(r: &ActorRef, owner: &PlayerState, phase_key: &str) -> bool {
  match r {
    ActorRef::SelfBoard(uid) => owner
      .board
      .iter()
      .find(|u| u.uid == *uid)
      .is_some_and(|u| u.sim_fired_contains(phase_key)),
    ActorRef::SelfAmulet(uid) => owner
      .amulets
      .iter()
      .find(|u| u.uid == *uid)
      .is_some_and(|u| u.sim_fired_contains(phase_key)),
    ActorRef::SelfEmblem(eid) => owner
      .emblems
      .iter()
      .find(|e| e.eid == *eid)
      .is_some_and(|e| e.sim_fired.contains(phase_key)),
    _ => false,
  }
}

fn actor_sim_fired_mark(r: &ActorRef, owner: &mut PlayerState, phase_key: &str) {
  match r {
    ActorRef::SelfBoard(uid) => {
      if let Some(u) = owner.board_mut().iter_mut().find(|u| u.uid == *uid) {
        u.rare_mut().sim_fired.insert(phase_key.to_string());
      }
    }
    ActorRef::SelfAmulet(uid) => {
      if let Some(u) = owner.amulets_mut().iter_mut().find(|u| u.uid == *uid) {
        u.rare_mut().sim_fired.insert(phase_key.to_string());
      }
    }
    ActorRef::SelfEmblem(eid) => {
      if let Some(e) = owner.emblems_mut().iter_mut().find(|e| e.eid == *eid) {
        e.sim_fired.insert(phase_key.to_string());
      }
    }
    _ => {}
  }
}

fn resolve_unfired_for_actor(ops: Vec<Value>, r: &ActorRef, owner: &mut PlayerState) -> Vec<Value> {
  if ops.is_empty()
    || !ops
      .iter()
      .any(|op| op.get("op").and_then(|v| v.as_str()) == Some("randomUnfired"))
  {
    return ops;
  }
  match r {
    ActorRef::SelfBoard(uid) => {
      if !owner.board.iter().any(|u| u.uid == *uid) {
        return resolve_unfired_ops(ops, None, None);
      }
      let unfired = owner
        .board_mut()
        .iter_mut()
        .find(|u| u.uid == *uid)
        .map(|u| &mut u.rare_mut().unfired);
      resolve_unfired_ops(ops, unfired, None)
    }
    ActorRef::SelfAmulet(uid) => {
      if !owner.amulets.iter().any(|u| u.uid == *uid) {
        return resolve_unfired_ops(ops, None, None);
      }
      let unfired = owner
        .amulets_mut()
        .iter_mut()
        .find(|u| u.uid == *uid)
        .map(|u| &mut u.rare_mut().unfired);
      resolve_unfired_ops(ops, unfired, None)
    }
    ActorRef::SelfEmblem(eid) => {
      if !owner.emblems.iter().any(|e| e.eid == *eid) {
        return resolve_unfired_ops(ops, None, None);
      }
      let unfired = owner
        .emblems_mut()
        .iter_mut()
        .find(|e| e.eid == *eid)
        .map(|e| &mut e.unfired);
      resolve_unfired_ops(ops, unfired, None)
    }
    _ => resolve_unfired_ops(ops, None, None),
  }
}

fn actor_same_uid(w: &ActorRef, entrant: Option<&ActorRef>) -> bool {
  let Some(ent) = entrant else { return false };
  match (w, ent) {
    (ActorRef::SelfBoard(a), ActorRef::SelfBoard(b)) => a == b,
    (ActorRef::SelfAmulet(a), ActorRef::SelfAmulet(b)) => a == b,
    (ActorRef::SelfAmulet(a), ActorRef::Detached(u)) => !u.uid.is_empty() && a == &u.uid,
    (ActorRef::SelfBoard(a), ActorRef::Detached(u)) => !u.uid.is_empty() && a == &u.uid,
    (ActorRef::SelfEmblem(a), ActorRef::SelfEmblem(b)) => a == b,
    _ => false,
  }
}

fn actor_key_str(r: &ActorRef) -> String {
  match r {
    ActorRef::SelfBoard(uid) => format!("b:{}", uid),
    ActorRef::SelfAmulet(uid) => format!("a:{}", uid),
    ActorRef::SelfEmblem(eid) => format!("e:{}", eid),
    ActorRef::FoeBoard(uid) => format!("fb:{}", uid),
    ActorRef::FoeAmulet(uid) => format!("fa:{}", uid),
    ActorRef::Detached(u) => format!("d:{}", u.uid),
  }
}

fn sim_to_hand_with_unit(
  player: &mut PlayerState,
  ops: &[Value],
  ruleset: &Ruleset,
  reg: &CardRegistry,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  spent: &HashSet<String>,
) -> Vec<HandCard> {
  if !ops
    .iter()
    .any(|o| matches!(o.get("op").and_then(|v| v.as_str()), Some("toHand" | "transformHand")))
  {
    return Vec::new();
  }
  let Some(mut hand_arc) = player.hand.take() else {
    return Vec::new();
  };
  let ctx = ToHandCtx {
    self_side: Some(player),
    self_unit,
    foe,
    card: None,
    spent,
    chosen_hand_index: None,
  };
  let hand = Arc::make_mut(&mut hand_arc);
  let added = apply_to_hand_ops(hand, ops, ruleset, reg, &ctx);
  player.hand_count = hand.len() as i32;
  player.hand = Some(hand_arc);
  added
}

fn sim_draw(
  side: &mut PlayerState,
  mut foe: Option<&mut PlayerState>,
  ops: &[Value],
  self_unit: Option<&Unit>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  spent: &HashSet<String>,
) {
  if ops.is_empty() {
    return;
  }
  {
    let hc = side.hand.as_ref().map_or(side.hand_count, |h| h.len() as i32);
    let r = simulate_draw_counts(
      side.deck_count,
      hc,
      ops,
      ruleset,
      Some(side),
      self_unit,
      foe.as_deref(),
      "self",
      spent,
      reg,
    );
    if r.drawn > 0 {
      if let Some(d) = side.deck_count.as_mut() {
        *d = (*d - r.drawn).max(0);
      }
    }
    if r.fatigue > 0 {
      side.health -= fatigue_damage_sum(side.fatigue, r.fatigue);
      side.fatigue += r.fatigue;
    }
  }
  if let Some(f) = foe.as_deref_mut() {
    if ops
      .iter()
      .any(|o| o.get("op").and_then(|v| v.as_str()) == Some("draw") && o.get("to").and_then(|v| v.as_str()) == Some("foe"))
    {
      let hc = f.hand.as_ref().map_or(f.hand_count, |h| h.len() as i32);
      let r = simulate_draw_counts(
        f.deck_count,
        hc,
        ops,
        ruleset,
        Some(side),
        self_unit,
        Some(f),
        "foe",
        spent,
        reg,
      );
      if r.drawn > 0 {
        if let Some(d) = f.deck_count.as_mut() {
          *d = (*d - r.drawn).max(0);
        }
      }
      if r.fatigue > 0 {
        f.health -= fatigue_damage_sum(f.fatigue, r.fatigue);
        f.fatigue += r.fatigue;
      }
    }
  }
}

fn sim_settle_damaged_watchers(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  damaged: &[ActorRef],
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  for a_ref in damaged {
    let uid = match a_ref {
      ActorRef::SelfBoard(u) | ActorRef::FoeBoard(u) => u,
      _ => continue,
    };
    if let Some(u) = me.board.iter().find(|x| x.uid == *uid) {
      if u.health <= 0 {
        continue;
      }
      let ent = ActorRef::SelfBoard(uid.clone());
      sim_sweep_watchers(
        me,
        opp,
        "onDamaged",
        &["allyOther", "ally"],
        Some(&ent),
        SweepExtra::default(),
        ruleset,
        reg,
      );
    } else if let Some(u) = opp.board.iter().find(|x| x.uid == *uid) {
      if u.health <= 0 {
        continue;
      }
      let ent = ActorRef::SelfBoard(uid.clone());
      sim_sweep_watchers(
        opp,
        me,
        "onDamaged",
        &["allyOther", "ally"],
        Some(&ent),
        SweepExtra::default(),
        ruleset,
        reg,
      );
    }
  }
}

#[inline]
fn sim_side_has_on_damaged(side: &PlayerState, reg: &CardRegistry) -> bool {
  side
    .board
    .iter()
    .any(|u| unit_has_phase(u, phase_bits::ON_DAMAGED, reg))
    || side
      .amulets
      .iter()
      .any(|a| unit_has_phase(a, phase_bits::ON_DAMAGED, reg))
    || side
      .emblems
      .iter()
      .any(|e| emblem_has_phase(e, phase_bits::ON_DAMAGED, reg))
}

fn sim_last_words(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  deaths: DamageOpsResult,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  depth: u8,
) {
  if depth >= 2 {
    return;
  }
  if deaths.foe_deaths.is_empty()
    && deaths.self_deaths.is_empty()
    && (deaths.damaged.is_empty()
      || (!sim_side_has_on_damaged(me, reg) && !sim_side_has_on_damaged(opp, reg)))
  {
    return;
  }
  if !deaths.damaged.is_empty() {
    sim_settle_damaged_watchers(me, opp, &deaths.damaged, ruleset, reg);
  }

  // foeDeaths -> (self = opp, foe = me)
  for u in &deaths.foe_deaths {
    if u.vanished {
      continue;
    }
    let death_summon = u.death_summon_self().and_then(|v| v.as_object());
    let (cached, _, fast_opt) = expand_for_unit_cached_fast(u, "onDeath", None, reg);
    if death_summon.is_none() {
      if let Some(batch) = fast_opt {
        let su_det_opt = if !batch.summon_ops.is_empty()
          || !batch.to_hand_ops.is_empty()
          || !batch.draw_ops.is_empty()
        {
          Some(ActorRef::Detached(u.clone()))
        } else {
          None
        };
        let fctx = FastExecCtx {
          card: None,
          entrant: None,
          self_unit: su_det_opt.as_ref(),
          attack_target: None,
          attack_leader: false,
          chosen_target: None,
          chosen_zone: None,
        };
        let (sub, _) = execute_fast_batch(
          batch,
          opp,
          me,
          ruleset,
          reg,
          &fctx,
          |_, s| Arc::from(format!("sim-lw-{}-{}-{}", depth, s.board.len(), u.card_id)),
          true,
        );
        sim_last_words(me, opp, sub, ruleset, reg, depth + 1);
        continue;
      }
    }
    let mut owned_ops: Vec<Value>;
    let ops: &[Value] = if let Some(ds) = death_summon {
      owned_ops = cached.into_owned();
      let mut m = ds.clone();
      m.insert("op".to_string(), json!("summon"));
      m.insert("count".to_string(), json!(1));
      owned_ops.push(Value::Object(m));
      &owned_ops
    } else {
      &cached
    };
    if ops.is_empty() {
      continue;
    }
    let mut lw_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut lw_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let sub = apply_damage_ops(opp, me, ops, None, ruleset, reg, &mut dmg_opts);
    let mut uid_seq = 0_usize;
    let base_len = opp.board.len();
    let cid_s = u.card_id.as_ref();
    let mut next_uid = || {
      uid_seq += 1;
      format!("sim-lw-{}-{}-{}", depth, base_len, cid_s)
    };
    let su_det = ActorRef::Detached(u.clone());
    apply_summon_ops(
      opp,
      me,
      ops,
      ruleset,
      reg,
      &mut next_uid,
      Some(&su_det),
      &mut lw_spent,
      &mut None,
    );
    sim_to_hand_with_unit(opp, ops, ruleset, reg, Some(u), Some(me), &lw_spent);
    sim_draw(opp, Some(me), ops, Some(u), ruleset, reg, &lw_spent);
    sim_last_words(me, opp, sub, ruleset, reg, depth + 1);
  }

  // selfDeaths -> (self = me, foe = opp)
  for u in &deaths.self_deaths {
    if u.vanished {
      continue;
    }
    let death_summon = u.death_summon_self().and_then(|v| v.as_object());
    let (cached, _, fast_opt) = expand_for_unit_cached_fast(u, "onDeath", None, reg);
    if death_summon.is_none() {
      if let Some(batch) = fast_opt {
        let su_det_opt = if !batch.summon_ops.is_empty()
          || !batch.to_hand_ops.is_empty()
          || !batch.draw_ops.is_empty()
        {
          Some(ActorRef::Detached(u.clone()))
        } else {
          None
        };
        let fctx = FastExecCtx {
          card: None,
          entrant: None,
          self_unit: su_det_opt.as_ref(),
          attack_target: None,
          attack_leader: false,
          chosen_target: None,
          chosen_zone: None,
        };
        let (sub, _) = execute_fast_batch(
          batch,
          me,
          opp,
          ruleset,
          reg,
          &fctx,
          |_, s| Arc::from(format!("sim-lw-{}-{}-{}", depth, s.board.len(), u.card_id)),
          true,
        );
        sim_last_words(me, opp, sub, ruleset, reg, depth + 1);
        continue;
      }
    }
    let mut owned_ops: Vec<Value>;
    let ops: &[Value] = if let Some(ds) = death_summon {
      owned_ops = cached.into_owned();
      let mut m = ds.clone();
      m.insert("op".to_string(), json!("summon"));
      m.insert("count".to_string(), json!(1));
      owned_ops.push(Value::Object(m));
      &owned_ops
    } else {
      &cached
    };
    if ops.is_empty() {
      continue;
    }
    let mut lw_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut lw_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let sub = apply_damage_ops(me, opp, ops, None, ruleset, reg, &mut dmg_opts);
    let mut uid_seq = 0_usize;
    let base_len = me.board.len();
    let cid_s = u.card_id.as_ref();
    let mut next_uid = || {
      uid_seq += 1;
      format!("sim-lw-{}-{}-{}", depth, base_len, cid_s)
    };
    let su_det = ActorRef::Detached(u.clone());
    apply_summon_ops(
      me,
      opp,
      ops,
      ruleset,
      reg,
      &mut next_uid,
      Some(&su_det),
      &mut lw_spent,
      &mut None,
    );
    sim_to_hand_with_unit(me, ops, ruleset, reg, Some(u), Some(opp), &lw_spent);
    sim_draw(me, Some(opp), ops, Some(u), ruleset, reg, &lw_spent);
    sim_last_words(me, opp, sub, ruleset, reg, depth + 1);
  }

  // 自指 onVanish
  for u in &deaths.foe_deaths {
    if !u.vanished {
      continue;
    }
    let ops = expand_for_unit_cached(u, "onVanish", Some("self"), reg);
    if ops.is_empty() {
      continue;
    }
    let mut vo_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut vo_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    apply_damage_ops(opp, me, &ops, None, ruleset, reg, &mut dmg_opts);
    let base_len = opp.board.len();
    let cid_s = u.card_id.as_ref();
    let mut next_uid = || format!("sim-vo-{}-{}-{}", depth, base_len, cid_s);
    let su_det = ActorRef::Detached(u.clone());
    apply_summon_ops(
      opp,
      me,
      &ops,
      ruleset,
      reg,
      &mut next_uid,
      Some(&su_det),
      &mut vo_spent,
      &mut None,
    );
    sim_to_hand_with_unit(opp, &ops, ruleset, reg, Some(u), Some(me), &vo_spent);
    sim_draw(opp, Some(me), &ops, Some(u), ruleset, reg, &vo_spent);
  }
  for u in &deaths.self_deaths {
    if !u.vanished {
      continue;
    }
    let ops = expand_for_unit_cached(u, "onVanish", Some("self"), reg);
    if ops.is_empty() {
      continue;
    }
    let mut vo_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut vo_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    apply_damage_ops(me, opp, &ops, None, ruleset, reg, &mut dmg_opts);
    let base_len = me.board.len();
    let cid_s = u.card_id.as_ref();
    let mut next_uid = || format!("sim-vo-{}-{}-{}", depth, base_len, cid_s);
    let su_det = ActorRef::Detached(u.clone());
    apply_summon_ops(
      me,
      opp,
      &ops,
      ruleset,
      reg,
      &mut next_uid,
      Some(&su_det),
      &mut vo_spent,
      &mut None,
    );
    sim_to_hand_with_unit(me, &ops, ruleset, reg, Some(u), Some(opp), &vo_spent);
    sim_draw(me, Some(opp), &ops, Some(u), ruleset, reg, &vo_spent);
  }

  // 自己的卡牌消失时广播 onVanish ['ally']
  for u in &deaths.self_deaths {
    if !u.vanished {
      continue;
    }
    sim_sweep_watchers(
      me,
      opp,
      "onVanish",
      &["ally"],
      None,
      SweepExtra::default(),
      ruleset,
      reg,
    );
  }
}

fn sim_settle_watcher_ops(
  owner: &mut PlayerState,
  foe: &mut PlayerState,
  w: &ActorRef,
  ops: Cow<'_, [Value]>,
  ops_flags: u16,
  fast_opt: Option<&CompiledBatch>,
  entrant: Option<&ActorRef>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let has_unfired = ops
    .iter()
    .any(|op| op.get("op").and_then(|v| v.as_str()) == Some("randomUnfired"));
  if !has_unfired {
    if let Some(batch) = fast_opt {
      if batch.summon_ops.is_empty() && batch.to_hand_ops.is_empty() && batch.draw_ops.is_empty() {
        let fctx = FastExecCtx {
          card: None,
          entrant,
          self_unit: Some(w),
          attack_target: None,
          attack_leader: false,
          chosen_target: None,
          chosen_zone: None,
        };
        let (deaths, _) =
          execute_fast_batch(batch, owner, foe, ruleset, reg, &fctx, |_, _| empty_arc_str(), false);
        sim_last_words(owner, foe, deaths, ruleset, reg, 0);
        return;
      }
    }
  }
  let resolved_owned: Vec<Value>;
  let (slice, eff_flags): (&[Value], u16) = if has_unfired {
    resolved_owned = resolve_unfired_for_actor(ops.into_owned(), w, owner);
    let fl = compute_op_flags(&resolved_owned);
    (&resolved_owned, fl)
  } else {
    (&ops, ops_flags)
  };

  if slice.is_empty() {
    return;
  }

  // 快路径：无 summon 且无 toHand/transformHand，零分段零克隆直扫
  if (eff_flags & (op_flags::HAS_SUMMON | op_flags::HAS_TO_HAND)) == 0 {
    let mut sp = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut sp,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let deaths = apply_damage_ops(owner, foe, slice, Some(w), ruleset, reg, &mut dmg_opts);
    sim_last_words(owner, foe, deaths, ruleset, reg, 0);
    return;
  }

  let mut summoned: Vec<Unit> = Vec::new();
  let mut seg: Vec<Value> = Vec::new();
  let empty_spent = HashSet::new();

  let flush_seg = |seg_buf: &mut Vec<Value>, own: &mut PlayerState, f: &mut PlayerState| {
    if seg_buf.is_empty() {
      return;
    }
    let mut sp = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut sp,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let deaths = apply_damage_ops(own, f, seg_buf, Some(w), ruleset, reg, &mut dmg_opts);
    sim_last_words(own, f, deaths, ruleset, reg, 0);
    seg_buf.clear();
  };

  for op in slice {
    let kind = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
    if kind == "toHand" || kind == "transformHand" {
      flush_seg(&mut seg, owner, foe);
      let su = read_actor_unit(w, owner, foe).cloned();
      sim_to_hand_with_unit(
        owner,
        std::slice::from_ref(op),
        ruleset,
        reg,
        su.as_ref(),
        Some(foe),
        &empty_spent,
      );
      continue;
    }
    if kind != "summon" {
      seg.push(op.clone());
      continue;
    }
    flush_seg(&mut seg, owner, foe);
    let mut sp = HashSet::new();
    let base_len = owner.board.len();
    let prev_sum_len = summoned.len();
    let mut next_uid = || format!("sim-w-{}-{}", base_len, prev_sum_len);
    let added = apply_summon_ops(
      owner,
      foe,
      std::slice::from_ref(op),
      ruleset,
      reg,
      &mut next_uid,
      None,
      &mut sp,
      &mut None,
    );
    summoned.extend(added);
  }
  flush_seg(&mut seg, owner, foe);

  for u in summoned {
    if u.card_type == CardType::Amulet {
      continue;
    }
    let ent = ActorRef::SelfBoard(u.uid.clone());
    sim_fire_unit_enter(owner, foe, &ent, None, ruleset, reg);
  }
}

#[inline]
fn phase_bit_of_key(phase_key: &str) -> u32 {
  match phase_key {
    "onTurnEnd" => phase_bits::ON_TURN_END,
    "onTurnStart" => phase_bits::ON_TURN_START,
    "onOpponentTurnEnd" => phase_bits::ON_OPPONENT_TURN_END,
    "onAttack" => phase_bits::ON_ATTACK,
    "onClash" => phase_bits::ON_CLASH,
    "onDamaged" => phase_bits::ON_DAMAGED,
    "onUnitEnter" => phase_bits::ON_UNIT_ENTER,
    "onPlayMinion" => phase_bits::ON_PLAY_MINION,
    "onOwnCardPlayed" => phase_bits::ON_OWN_CARD_PLAYED,
    "onSpellCast" => phase_bits::ON_SPELL_CAST,
    "onEnhanceUse" => phase_bits::ON_ENHANCE_USE,
    "onAllyActivate" => phase_bits::ON_ALLY_ACTIVATE,
    "onVanish" => phase_bits::ON_VANISH,
    "onFuse" => phase_bits::ON_FUSE,
    "onLeaderHeal" => phase_bits::ON_LEADER_HEAL,
    "onTranscend" => phase_bits::ON_TRANSCEND,
    "onDraw" => phase_bits::ON_DRAW,
    _ => u32::MAX,
  }
}

#[inline]
fn unit_has_phase(u: &Unit, bit: u32, reg: &CardRegistry) -> bool {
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
fn emblem_has_phase(e: &Emblem, bit: u32, reg: &CardRegistry) -> bool {
  if e.expired {
    return false;
  }
  if e.effects.is_some() {
    return true;
  }
  reg.emblem_by_name(&e.name)
    .is_some_and(|ed| (ed.phase_mask & bit) != 0)
}

fn sim_sweep_watchers(
  owner: &mut PlayerState,
  foe: &mut PlayerState,
  phase_key: &str,
  buckets: &[&str],
  entrant: Option<&ActorRef>,
  extra: SweepExtra<'_>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let bit = phase_bit_of_key(phase_key);
  let has_any = bit == u32::MAX
    || owner.board.iter().any(|u| unit_has_phase(u, bit, reg))
    || owner.amulets.iter().any(|a| unit_has_phase(a, bit, reg))
    || owner.emblems.iter().any(|e| emblem_has_phase(e, bit, reg));
  if !has_any {
    return;
  }

  let mut stack_buf: [Option<ActorRef>; 12] = [None, None, None, None, None, None, None, None, None, None, None, None];
  let mut stack_len = 0_usize;
  let mut heap_buf: Option<Vec<ActorRef>> = None;
  let total_est = owner.board.len() + owner.amulets.len() + owner.emblems.len();
  if total_est > 12 {
    let mut v = Vec::with_capacity(total_est);
    for u in owner.board.iter() {
      if bit == u32::MAX || unit_has_phase(u, bit, reg) {
        v.push(ActorRef::SelfBoard(u.uid.clone()));
      }
    }
    for a in owner.amulets.iter() {
      if bit == u32::MAX || unit_has_phase(a, bit, reg) {
        v.push(ActorRef::SelfAmulet(a.uid.clone()));
      }
    }
    for e in owner.emblems.iter() {
      if bit == u32::MAX || emblem_has_phase(e, bit, reg) {
        v.push(ActorRef::SelfEmblem(e.eid));
      }
    }
    heap_buf = Some(v);
  } else {
    for u in owner.board.iter() {
      if bit == u32::MAX || unit_has_phase(u, bit, reg) {
        stack_buf[stack_len] = Some(ActorRef::SelfBoard(u.uid.clone()));
        stack_len += 1;
      }
    }
    for a in owner.amulets.iter() {
      if bit == u32::MAX || unit_has_phase(a, bit, reg) {
        stack_buf[stack_len] = Some(ActorRef::SelfAmulet(a.uid.clone()));
        stack_len += 1;
      }
    }
    for e in owner.emblems.iter() {
      if bit == u32::MAX || emblem_has_phase(e, bit, reg) {
        stack_buf[stack_len] = Some(ActorRef::SelfEmblem(e.eid));
        stack_len += 1;
      }
    }
  }

  let mut fired_now: Option<HashSet<String>> = None;
  let mut iter_handle = |w: ActorRef| {
    if actor_same_uid(&w, entrant) {
      return;
    }
    if let (Some(only_set), ActorRef::SelfEmblem(eid)) = (extra.only_emblems, &w) {
      if !only_set.contains(eid) {
        return;
      }
    }
    let once = actor_once_per_turn(&w, owner, reg);
    let wk = if once {
      let s = actor_key_str(&w);
      if fired_now.as_ref().is_some_and(|set| set.contains(&s))
        || actor_sim_fired_has(&w, owner, phase_key)
      {
        return;
      }
      Some(s)
    } else {
      None
    };

    for &who in buckets {
      if !actor_is_on_field(&w, owner) {
        break;
      }
      let (ops, ops_flags, fast_opt) =
        expand_actor_cached_fast(&w, owner, phase_key, Some(who), reg);
      if ops.is_empty() {
        continue;
      }
      if (ops_flags & op_flags::HAS_WHEN) == 0 {
        sim_settle_watcher_ops(owner, foe, &w, ops, ops_flags, fast_opt, entrant, ruleset, reg);
        if let Some(ref s) = wk {
          fired_now.get_or_insert_with(HashSet::new).insert(s.clone());
          actor_sim_fired_mark(&w, owner, phase_key);
        }
      } else {
        let ent_unit_snap = entrant.and_then(|r| read_actor_unit(r, owner, foe)).cloned();
        let usable: Vec<Value> = ops
          .iter()
          .filter(|o| {
            let Some(when) = o.get("when").filter(|v| !v.is_null()) else {
              return true;
            };
            if !entrant_matches(when, ent_unit_snap.as_ref(), ruleset) {
              return false;
            }
            if when.get("ownTurn").and_then(|v| v.as_bool()) == Some(true)
              && extra.own_turn == Some(false)
            {
              return false;
            }
            if let Some(al) = when.get("attackLeader").and_then(|v| v.as_bool()) {
              return al == (extra.attack_leader == Some(true));
            }
            true
          })
          .cloned()
          .collect();
        if usable.is_empty() {
          continue;
        }
        let usable_flags = compute_op_flags(&usable);
        sim_settle_watcher_ops(
          owner,
          foe,
          &w,
          Cow::Owned(usable),
          usable_flags,
          None,
          entrant,
          ruleset,
          reg,
        );
        if let Some(ref s) = wk {
          fired_now.get_or_insert_with(HashSet::new).insert(s.clone());
          actor_sim_fired_mark(&w, owner, phase_key);
        }
      }
    }
  };

  if let Some(vec) = heap_buf {
    for w in vec {
      iter_handle(w);
    }
  } else {
    for slot in &mut stack_buf[..stack_len] {
      if let Some(w) = slot.take() {
        iter_handle(w);
      }
    }
  }
}

fn sim_apply_hand_passives(
  owner: &mut PlayerState,
  phase: &str,
  entrant: Option<&Unit>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let want_mask = hand_active_bits::bit_for_phase(phase) | hand_active_bits::OTHER;
  let any_ha = owner.hand.as_ref().is_some_and(|hand| {
    hand.iter().any(|hc| {
      !hc.silenced
        && (hc.custom_effects.is_some()
          || hc
            .card_idx
            .and_then(|idx| reg.cards.get(idx as usize))
            .or_else(|| reg.get_by_id(&hc.card_id))
            .is_some_and(|sc| {
              (sc.phase_mask & phase_bits::HAND_ACTIVE) != 0
                && (sc.hand_active_phase_mask & want_mask) != 0
            }))
    })
  });
  if !any_ha {
    return;
  }
  let Some(mut hand_arc) = owner.hand.take() else {
    return;
  };
  let hand = Arc::make_mut(&mut hand_arc);
  for hc in hand.iter_mut() {
    if hc.silenced {
      continue;
    }
    if hc.custom_effects.is_none() {
      let has_ha = hc
        .card_idx
        .and_then(|idx| reg.cards.get(idx as usize))
        .or_else(|| reg.get_by_id(&hc.card_id))
        .is_some_and(|sc| {
          (sc.phase_mask & phase_bits::HAND_ACTIVE) != 0
            && (sc.hand_active_phase_mask & want_mask) != 0
        });
      if !has_ha {
        continue;
      }
    }
    let Some(ha) = effects_of_card(hc, reg)
      .and_then(|e| e.get("handActive"))
      .and_then(|p| p.get(phase))
      .and_then(|v| v.as_object())
      .cloned()
    else {
      continue;
    };
    if let Some(when) = ha.get("when").filter(|v| !v.is_null()) {
      if !entrant_matches(when, entrant, ruleset) {
        continue;
      }
    }
    let hc_mut = Arc::make_mut(hc);
    if ha.get("swapStats").and_then(|v| v.as_bool()) == Some(true) {
      std::mem::swap(&mut hc_mut.attack, &mut hc_mut.health);
    }
    let ba = ha.get("attackBuff").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let bh = ha.get("healthBuff").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    if ba != 0 || bh != 0 {
      hc_mut.attack += ba;
      hc_mut.health += bh;
    }
    if let Some(c) = ha.get("cost").and_then(|v| v.as_object()) {
      let now = hc_mut.cost;
      if let Some(set_to) = c.get("set").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
        hc_mut.cost = (set_to as i32).max(0);
      } else if let Some(delta) = c
        .get("delta")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite() && *f != 0.0)
      {
        hc_mut.cost = (now + (delta as i32)).max(0);
      }
    }
  }
  owner.hand = Some(hand_arc);
}

fn sim_fire_unit_enter(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  entrant: &ActorRef,
  only_emblems: Option<&EmblemIdSet>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  sim_sweep_watchers(
    me,
    opp,
    "onUnitEnter",
    &["allyOther", "ally"],
    Some(entrant),
    SweepExtra {
      only_emblems,
      ..SweepExtra::default()
    },
    ruleset,
    reg,
  );
  // 对手视角看到的入场者如果来自 me.board，映射成 FoeBoard；如果是 Detached，直接复用
  let opp_ent = match entrant {
    ActorRef::SelfBoard(uid) => ActorRef::FoeBoard(uid.clone()),
    ActorRef::SelfAmulet(uid) => ActorRef::FoeAmulet(uid.clone()),
    other => other.clone(),
  };
  sim_sweep_watchers(
    opp,
    me,
    "onUnitEnter",
    &["enemy"],
    Some(&opp_ent),
    SweepExtra {
      only_emblems,
      own_turn: Some(false),
      attack_leader: None,
    },
    ruleset,
    reg,
  );
}

fn sim_fire_play_minion(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  entrant: &ActorRef,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  sim_sweep_watchers(
    me,
    opp,
    "onPlayMinion",
    &["allyOther", "ally"],
    Some(entrant),
    SweepExtra::default(),
    ruleset,
    reg,
  );
  let opp_ent = match entrant {
    ActorRef::SelfBoard(uid) => ActorRef::FoeBoard(uid.clone()),
    other => other.clone(),
  };
  sim_sweep_watchers(
    opp,
    me,
    "onPlayMinion",
    &["enemy"],
    Some(&opp_ent),
    SweepExtra::default(),
    ruleset,
    reg,
  );
}

fn sim_fire_attack_watchers(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  attacker: &ActorRef,
  attack_leader: bool,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let extra = SweepExtra {
    only_emblems: None,
    own_turn: None,
    attack_leader: Some(attack_leader),
  };
  sim_sweep_watchers(
    me,
    opp,
    "onAttack",
    &["allyOther", "ally"],
    Some(attacker),
    extra,
    ruleset,
    reg,
  );
  let opp_att = match attacker {
    ActorRef::SelfBoard(uid) => ActorRef::FoeBoard(uid.clone()),
    other => other.clone(),
  };
  sim_sweep_watchers(
    opp,
    me,
    "onAttack",
    &["enemy"],
    Some(&opp_att),
    extra,
    ruleset,
    reg,
  );
}

fn sim_undead_return(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  ops: &[Value],
  emblems_before: &EmblemIdSet,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let mut revived_here: Vec<Unit> = Vec::new();
  let cap = if ruleset.board_max > 0 {
    ruleset.board_max
  } else {
    5
  };

  for o in ops {
    if o.get("op").and_then(|v| v.as_str()) != Some("undeadReturn") {
      continue;
    }
    let Some(limit) = o.get("cost").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) else {
      continue;
    };
    let mut slots = cap.saturating_sub(me.board.len() + me.amulets.len());
    let mut best: HashMap<String, usize> = HashMap::new();
    for (idx, r) in me.cold.cemetery_entries.iter().enumerate() {
      if (r.cost as f64) > limit || r.name.is_empty() {
        continue;
      }
      let replace = match best.get(&r.name) {
        None => true,
        Some(&prev_idx) => me.cold.cemetery_entries[prev_idx].cost < r.cost,
      };
      if replace {
        best.insert(r.name.clone(), idx);
      }
    }
    let mut entries: Vec<usize> = best.into_values().collect();
    entries.sort_by(|&a, &b| {
      me.cold.cemetery_entries[b]
        .cost
        .cmp(&me.cold.cemetery_entries[a].cost)
    });
    let want = match o.get("count").and_then(|v| v.as_f64()) {
      Some(f) if f.is_finite() && f > 0.0 => f as usize,
      _ => 1,
    };
    for got in 0..want {
      if slots == 0 || got >= entries.len() {
        break;
      }
      slots -= 1;
      let r = &me.cold.cemetery_entries[entries[got]];
      revived_here.push(Unit {
        uid: empty_arc_str(),
        card_id: Arc::from(r.card_id.as_str()),
        card_id_num: parse_card_id_num(&r.card_id),
        card_idx: reg.by_id.get(&r.card_id).copied(),
        name: Arc::from(r.name.as_str()),
        cost: r.cost,
        original_cost: r.cost,
        attack: r.attack,
        health: r.max_health,
        max_health: r.max_health,
        tribe: Arc::new(r.tribe.clone()),
        ..Unit::default()
      });
    }
  }

  for u in revived_here {
    let ent = ActorRef::Detached(u);
    sim_fire_unit_enter(me, opp, &ent, Some(emblems_before), ruleset, reg);
  }
}

fn sim_end_turn(state: &mut GameState, ruleset: &Ruleset, reg: &CardRegistry) {
  let me = &mut state.me;
  let opp = Arc::make_mut(&mut state.opponent);

  let mut snapshot: Vec<ActorRef> = Vec::with_capacity(me.board.len() + me.amulets.len() + me.emblems.len());
  for u in me.board.iter() {
    snapshot.push(ActorRef::SelfBoard(u.uid.clone()));
  }
  for a in me.amulets.iter() {
    snapshot.push(ActorRef::SelfAmulet(a.uid.clone()));
  }
  for e in me.emblems.iter() {
    snapshot.push(ActorRef::SelfEmblem(e.eid));
  }

  for r in &snapshot {
    if !actor_is_on_field(r, me) {
      continue;
    }
    let ts_raw = expand_actor_cached_flags(r, me, "onTurnStart", None, reg).0.into_owned();
    let ts_ops = resolve_unfired_for_actor(ts_raw, r, me);
    if ts_ops.is_empty() {
      continue;
    }
    let mut ts_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut ts_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let ts_deaths = apply_damage_ops(me, opp, &ts_ops, Some(r), ruleset, reg, &mut dmg_opts);
    let base_len = me.board.len();
    let su_snap = read_actor_unit(r, me, opp).cloned();
    let cid_s = su_snap
      .as_ref()
      .map_or("x", |u| u.card_id.as_ref())
      .to_string();
    let mut next_uid = || format!("sim-ts-{}-{}", cid_s, base_len);
    apply_summon_ops(me, opp, &ts_ops, ruleset, reg, &mut next_uid, Some(r), &mut ts_spent, &mut None);
    sim_to_hand_with_unit(me, &ts_ops, ruleset, reg, su_snap.as_ref(), Some(opp), &ts_spent);
    sim_draw(me, Some(opp), &ts_ops, su_snap.as_ref(), ruleset, reg, &ts_spent);
    sim_last_words(me, opp, ts_deaths, ruleset, reg, 0);
  }

  for r in &snapshot {
    if !actor_is_on_field(r, me) {
      continue;
    }
    let te_ops = expand_actor_cached_flags(r, me, "onTurnEnd", None, reg).0;
    if te_ops.is_empty() {
      continue;
    }
    let mut te_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut te_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let te_deaths = apply_damage_ops(me, opp, &te_ops, Some(r), ruleset, reg, &mut dmg_opts);
    let base_len = me.board.len();
    let su_snap = read_actor_unit(r, me, opp).cloned();
    let cid_s = su_snap
      .as_ref()
      .map_or("x", |u| u.card_id.as_ref())
      .to_string();
    let mut next_uid = || format!("sim-te-{}-{}", cid_s, base_len);
    apply_summon_ops(me, opp, &te_ops, ruleset, reg, &mut next_uid, Some(r), &mut te_spent, &mut None);
    sim_to_hand_with_unit(me, &te_ops, ruleset, reg, su_snap.as_ref(), Some(opp), &te_spent);
    sim_draw(me, Some(opp), &te_ops, su_snap.as_ref(), ruleset, reg, &te_spent);
    sim_last_words(me, opp, te_deaths, ruleset, reg, 0);
  }

  for r in &snapshot {
    if !actor_is_on_field(r, me) {
      continue;
    }
    let ote_ops = expand_actor_cached_flags(r, me, "onOpponentTurnEnd", None, reg).0;
    if ote_ops.is_empty() {
      continue;
    }
    let mut ote_spent = HashSet::new();
    let mut dmg_opts = DamageOpts {
      card: None,
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: &mut ote_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target: None,
      chosen_zone: None,
    };
    let ote_deaths = apply_damage_ops(me, opp, &ote_ops, Some(r), ruleset, reg, &mut dmg_opts);
    let base_len = me.board.len();
    let su_snap = read_actor_unit(r, me, opp).cloned();
    let cid_s = su_snap
      .as_ref()
      .map_or("emb", |u| if u.card_id.is_empty() { "emb" } else { u.card_id.as_ref() })
      .to_string();
    let mut next_uid = || format!("sim-ote-{}-{}", cid_s, base_len);
    apply_summon_ops(me, opp, &ote_ops, ruleset, reg, &mut next_uid, Some(r), &mut ote_spent, &mut None);
    sim_to_hand_with_unit(me, &ote_ops, ruleset, reg, su_snap.as_ref(), Some(opp), &ote_spent);
    sim_draw(me, Some(opp), &ote_ops, su_snap.as_ref(), ruleset, reg, &ote_spent);
    sim_last_words(me, opp, ote_deaths, ruleset, reg, 0);
  }

  if me.amulets.iter().any(|a| a.countdown.is_some()) {
    let mut dying = Vec::new();
    let ams = me.amulets_mut();
    let mut i = 0;
    while i < ams.len() {
      if let Some(cd) = ams[i].countdown {
        let next = cd - 1;
        ams[i].countdown = Some(next);
        if next <= 0 {
          dying.push(ams.remove(i));
          continue;
        }
      }
      i += 1;
    }
    if !dying.is_empty() {
      sim_last_words(
        me,
        opp,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: dying,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
        0,
      );
    }
  }

  {
    let expired = tick_emblems(me);
    if !expired.is_empty() {
      let carriers: Vec<Unit> = expired
        .into_iter()
        .map(|e| {
          let eff = e
            .effects
            .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.clone()));
          Unit {
            name: Arc::from(e.name.as_str()),
            card_type: CardType::Emblem,
            vanished: false,
            rare: eff.map(|v| {
              Box::new(UnitRare {
                custom_effects: Some(Arc::new(v)),
                ..UnitRare::default()
              })
            }),
            ..Unit::default()
          }
        })
        .collect();
      sim_last_words(
        me,
        opp,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: carriers,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
        0,
      );
    }
  }

  me.cold_mut().attacked_leader_last_turn = me.attacked_leader_this_turn;
  me.attacked_leader_this_turn = false;

  if me.board.iter().any(|u| u.health > 0 && turn_end_hurt_of(u).is_some()) {
    let mut hurt_uids: HashSet<Arc<str>> = HashSet::new();
    for i in 0..me.board.len() {
      if me.board[i].health <= 0 {
        continue;
      }
      let Some(debt) = turn_end_hurt_of(&me.board[i]) else {
        continue;
      };
      hurt_uids.insert(me.board[i].uid.clone());
      if debt.leader > 0 {
        hurt_leader(me, debt.leader);
        me.health = me.health.max(0);
      }
      let brd = me.board_mut();
      if debt.unit > 0 {
        damage_unit(&mut brd[i], debt.unit);
      }
      if brd[i].turn_end_hurt().is_some() {
        brd[i].rare_mut().turn_end_hurt = None;
      }
    }
    if !hurt_uids.is_empty() {
      let mut dead = Vec::new();
      if me.board.iter().any(|u| hurt_uids.contains(&u.uid) && u.health <= 0) {
        let brd = me.board_mut();
        let mut i = 0;
        while i < brd.len() {
          if hurt_uids.contains(&brd[i].uid) && brd[i].health <= 0 {
            dead.push(brd.remove(i));
          } else {
            i += 1;
          }
        }
      }
      if !dead.is_empty() {
        sim_last_words(
          me,
          opp,
          DamageOpsResult {
            foe_deaths: Vec::new(),
            self_deaths: dead,
            damaged: Vec::new(),
          },
          ruleset,
          reg,
          0,
        );
      }
    }
  }

  revert_temp_buffs(me);
  if !me.board.is_empty() {
    for u in me.board_mut().iter_mut() {
      u.summoned_this_turn = Some(false);
      u.has_attacked_this_turn = false;
      u.attacked_this_turn = false;
      u.attacks_left = u.attacks_per_turn.max(1);
      u.can_attack = u.attack > 0;
    }
  }
  me.attacked_this_turn = false;

  {
    let expiring = expire_marked_deaths(me, "ownTurnEnd");
    if !expiring.is_empty() {
      sim_last_words(
        me,
        opp,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: expiring,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
        0,
      );
    }
  }
  reset_turn_counters(me, ruleset);
  state.active_player = match state.active_player {
    ActivePlayer::Me => ActivePlayer::Opponent,
    ActivePlayer::Opponent => ActivePlayer::Me,
  };
}

#[derive(Default)]
struct ShallowEnv {
  pending_play_deaths: Option<DamageOpsResult>,
  uid_seq: usize,
}

impl StepEnv for ShallowEnv {
  fn strict_checks(&self) -> bool {
    false
  }

  fn seat(&self) -> &str {
    "first"
  }

  fn destroy_before_activate_watchers(&self) -> bool {
    true
  }

  fn pay_resource(&self, self_side: &mut PlayerState, pay: i32, _ruleset: &Ruleset) {
    self_side.resource -= pay;
  }

  fn next_uid(&mut self, _tag: &str, _card_id: &str, self_side: &PlayerState) -> Arc<str> {
    alloc_fast_uid(self_side, &mut self.uid_seq)
  }

  fn set_pending_play_deaths(&mut self, deaths: DamageOpsResult) {
    self.pending_play_deaths = Some(deaths);
  }

  fn expand_play_ops<'a>(
    &self,
    as_card: &HandCard,
    action: &Action,
    enhanced: Option<i32>,
    reg: &'a CardRegistry,
  ) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
    let sc_opt = if as_card.silenced || as_card.custom_effects.is_some() {
      None
    } else {
      as_card
        .card_idx
        .and_then(|i| reg.cards.get(i as usize))
        .or_else(|| {
          if as_card.card_id.is_empty() {
            None
          } else {
            reg.get_by_id(&as_card.card_id)
          }
        })
    };

    if let Some(sc) = sc_opt {
      let cached = if enhanced.is_none() {
        if let Some(mis) = action.mode_indexes.as_deref() {
          if sc
            .modes_spec
            .as_ref()
            .is_some_and(|ms| ms.live_indices.as_slice() == mis)
          {
            sc.pre_expanded_all_modes.as_ref()
          } else {
            None
          }
        } else if !sc.has_modes {
          find_pre_expanded(&sc.pre_expanded, "onPlay", None)
        } else {
          let mi = action.mode_index.unwrap_or(0);
          let idx = if mi < sc.pre_expanded_modes.len() {
            mi
          } else {
            0
          };
          sc.pre_expanded_modes.get(idx)
        }
      } else {
        None
      };
      if let Some(entry) = cached {
        if (entry.flags & op_flags::HAS_RANDOM_PICK) == 0 {
          return (
            Cow::Borrowed(entry.ops.as_slice()),
            entry.flags,
            entry.fast.as_deref(),
          );
        }
        let resolved =
          resolve_random_pick_ops_cow(Cow::Borrowed(entry.ops.as_slice()), &mut None, None);
        let fl = match &resolved {
          Cow::Borrowed(_) => entry.flags,
          Cow::Owned(v) => compute_op_flags(v),
        };
        return (resolved, fl, None);
      }
      if let Some(paid) = enhanced {
        if action.mode_index.is_none() && action.mode_indexes.is_none() && !sc.has_modes {
          if let Some(e) = sc.pre_expanded_enhances.iter().find(|e| e.cost == paid) {
            if (e.flags & op_flags::HAS_RANDOM_PICK) == 0 {
              return (Cow::Borrowed(e.ops.as_slice()), e.flags, e.fast.as_deref());
            }
            let resolved =
              resolve_random_pick_ops_cow(Cow::Borrowed(e.ops.as_slice()), &mut None, None);
            let fl = match &resolved {
              Cow::Borrowed(_) => e.flags,
              Cow::Owned(v) => compute_op_flags(v),
            };
            return (resolved, fl, None);
          }
        }
      }
    }

    let raw = expand_effects(
      effects_of_card(as_card, reg),
      &ExpandOpts {
        chosen_target: action.target_index,
        chosen_zone: action.target_zone.as_deref(),
        mode_index: action.mode_index,
        mode_indexes: action.mode_indexes.as_deref(),
        enhance_paid: enhanced,
        enhance_bool: enhanced.is_some(),
        ..ExpandOpts::default()
      },
      reg,
    );
    let resolved = resolve_random_pick_ops_cow(Cow::Owned(raw), &mut None, None);
    let fl = compute_op_flags(&resolved);
    (resolved, fl, None)
  }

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
  ) {
    let mut dmg_opts = DamageOpts {
      card: Some(card),
      entrant: None,
      attack_target: None,
      attack_leader: false,
      skip_after_undead_return: false,
      spent: batch_spent,
      hand_cards_own: None,
      hand_cards_foe: None,
      chosen_target,
      chosen_zone,
    };
    self.pending_play_deaths = Some(apply_damage_ops(
      me,
      opp,
      ops,
      self_unit,
      ruleset,
      reg,
      &mut dmg_opts,
    ));
  }

  fn after_play_summon(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    added: &[Unit],
    ops: &[Value],
    emblems_before: &EmblemIdSet,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    for u in added {
      if u.card_type == CardType::Amulet || u.health <= 0 {
        continue;
      }
      let ent = ActorRef::SelfBoard(u.uid.clone());
      sim_fire_unit_enter(me, opp, &ent, Some(emblems_before), ruleset, reg);
    }
    sim_undead_return(me, opp, ops, emblems_before, ruleset, reg);
  }

  fn after_play_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ops: &[Value],
    batch_spent: &HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_draw(me, Some(opp), ops, None, ruleset, reg, batch_spent);
  }

  fn flush_play_deaths(
    &mut self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    if let Some(deaths) = self.pending_play_deaths.take() {
      sim_last_words(me, opp, deaths, ruleset, reg, 0);
    }
  }

  fn settle_deaths(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    role: &str,
    deaths: DamageOpsResult,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    if deaths.foe_deaths.is_empty()
      && deaths.self_deaths.is_empty()
      && (deaths.damaged.is_empty()
        || (!sim_side_has_on_damaged(me, reg) && !sim_side_has_on_damaged(opp, reg)))
    {
      return;
    }
    if role == "foe" {
      sim_last_words(opp, me, deaths, ruleset, reg, 0);
    } else {
      sim_last_words(me, opp, deaths, ruleset, reg, 0);
    }
  }

  fn fire_unit_enter(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    entrant: &ActorRef,
    only_emblems: Option<&EmblemIdSet>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_fire_unit_enter(me, opp, entrant, only_emblems, ruleset, reg);
  }

  fn fire_play_minion(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    entrant: &ActorRef,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_fire_play_minion(me, opp, entrant, ruleset, reg);
  }

  fn fire_attack_watchers(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    attacker: &ActorRef,
    attack_leader: bool,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_fire_attack_watchers(me, opp, attacker, attack_leader, ruleset, reg);
  }

  fn sweep_watchers(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    phase_key: &str,
    buckets: &[&str],
    entrant: Option<&ActorRef>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_sweep_watchers(
      me,
      opp,
      phase_key,
      buckets,
      entrant,
      SweepExtra::default(),
      ruleset,
      reg,
    );
  }

  fn apply_hand_passives(
    &self,
    owner: &mut PlayerState,
    phase: &str,
    entrant: Option<&ActorRef>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ent_u = entrant.and_then(|r| match r {
      ActorRef::Detached(u) => Some(u),
      _ => None,
    });
    sim_apply_hand_passives(owner, phase, ent_u, ruleset, reg);
  }

  fn on_earth_rite_self(
    &self,
    me: &mut PlayerState,
    _foe_arc: &mut Arc<PlayerState>,
    delta: i32,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    // `role == "self"` 分支只碰己方手牌被动，`_opp` 从未被读，
    // 因此无需 `Arc::make_mut(&mut state.opponent)` 触发对手态 COW。
    for _ in 0..delta {
      sim_apply_hand_passives(me, "onEarthRite", None, ruleset, reg);
    }
  }

  fn after_activate_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    ops: &[Value],
    act_spent: &HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_draw(me, Some(opp), ops, None, ruleset, reg, act_spent);
  }

  fn after_evolve_summon(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    evo_added: &[Unit],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    for a in evo_added {
      if a.card_type != CardType::Amulet {
        let ent = ActorRef::SelfBoard(a.uid.clone());
        sim_fire_unit_enter(me, opp, &ent, None, ruleset, reg);
      }
    }
  }

  fn after_evolve_to_hand(
    &self,
    me: &mut PlayerState,
    opp: &mut PlayerState,
    evo_ops: &[Value],
    evo_spent: &HashSet<String>,
    evo_deaths: DamageOpsResult,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    sim_draw(me, Some(opp), evo_ops, None, ruleset, reg, evo_spent);
    sim_last_words(me, opp, evo_deaths, ruleset, reg, 0);
  }

  fn on_earth_rite(
    &self,
    me: &mut PlayerState,
    _opp: &mut PlayerState,
    role: &str,
    delta: i32,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    if role != "self" {
      return;
    }
    for _ in 0..delta {
      sim_apply_hand_passives(me, "onEarthRite", None, ruleset, reg);
    }
  }

  fn on_end_turn(&self, state: &mut GameState, ruleset: &Ruleset, reg: &CardRegistry) {
    sim_end_turn(state, ruleset, reg);
  }
}

/// 本地浅模拟（对齐 `src/core/legality.js` `applyActionLocally`）。
pub fn apply_action_locally(
  state: &GameState,
  action: &Action,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> GameState {
  let mut next = {
    let _t = profile::scope(profile::Bucket::ApplyClone);
    state.clone()
  };
  {
    let _t = profile::scope(profile::Bucket::ApplyExec);
    let mut env = ShallowEnv::default();
    execute_turn_action(&mut next, action, ruleset, reg, &mut env);
  }
  next
}
