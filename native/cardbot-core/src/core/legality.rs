use crate::core::dynamic::{
  effective_cost, fusion_material_ok, gate_passes, has_earth_sigil_slot, has_evidence_amulet_slot,
  is_earth_sigil_amulet_card, is_evidence_amulet_card,
  play_as_card, play_modes_fixed, summon_hand_copy_pool, uses_enhance,
  GateCtx, HandCopyEntry, PlayModeOption,
};
use crate::core::effects::{
  effects_of_card, effects_of_unit,
  expand_for_unit_cached,
};
use crate::core::registry::{
  phase_bits, zone_bit_of_target, zone_bits,
  zones_mask_of_decl, CardRegistry, StaticCard,
};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  grant_flags, Action, ActivePlayer, CardType,
  Emblem, GameState, HandCard, PlayerState, Seat, Unit,
};
use crate::core::states::{attack_policy_of, has_grant, is_active_guard, turn_end_hurt_of};

use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashSet;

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
    .filter(|(_, m)| is_active_guard(m))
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
  let guarded = opp_board.iter().any(|m| m.health > 0 && is_active_guard(m));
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
  let k=k+me.and_then(|p|p.counters.get("modeBonus")).copied().unwrap_or(0).max(0) as usize;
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
  let lloyd = opp.board.iter().any(|u| u.cid_num()==90074120 && !u.silenced && u.health>0);
  if (zones_mask & zone_bits::FOE) != 0 {
    for (i, m) in opp.board.iter().enumerate() {
      if lloyd && (m.cid_num()!=90074120 || m.silenced) {continue}
      if !has_grant(m, grant_flags::AURA) && !has_grant(m, grant_flags::STEALTH) {
        out.push(TargetChoice {
          target_index: i,
          target_zone: None,
        });
      }
    }
  }
  if !lloyd && (zones_mask & zone_bits::FOE_LEADER) != 0 {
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

fn discard_hand_choices_of(
  card: &HandCard,
  hand_index: usize,
  me: &PlayerState,
  reg: &CardRegistry,
) -> Vec<usize> {
  if !static_card_for_hand(card, reg).is_some_and(|sc| sc.has_chosen_discard) {
    return Vec::new();
  }
  let hand_len = me.hand.as_ref().map_or(0, |h| h.len());
  if hand_len <= 2 {
    return Vec::new();
  }
  (0..hand_len).filter(|&i| i != hand_index).collect()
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
    fresh_storm_damage: 0,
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
    fresh_storm_damage: 0,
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
  // 己方已有【证据】或【土之印】栏位时，同类护符入场是合并进那一格（不占新格），满场也能打。
  let evidence_slot_open = board_full && has_evidence_amulet_slot(me);
  let earth_kw = ruleset.earth_sigil_keyword();
  let earth_slot_open = board_full && has_earth_sigil_slot(me, earth_kw);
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
    if matches!(card.cid_num(),90071210|90071220) {continue;}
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
    let normal_cost_opt = if modes_len > 1 {
      Some(effective_cost(card, me, reg))
    } else {
      None
    };
    for pm in modes_arr[..modes_len].iter().flatten() {
      if modes_len > 1 {
        may_have_dup = true;
      }
      if matches!(pm.mode, "crystallize" | "accelerate")
        && normal_cost_opt.is_some_and(|nc| me.resource >= nc)
      {
        continue;
      }
      if pm.cost > me.resource {
        continue;
      }
      if board_full && matches!(pm.card_type, Some(CardType::Follower) | Some(CardType::Amulet)) {
        // 例外：证据护符 / 土之印护符合并进已有同类栏位，不占新格。
        let merges_amulet = pm.card_type == Some(CardType::Amulet)
          && ((evidence_slot_open
            && is_evidence_amulet_card(
              card.tribe.as_deref().map(|v| v.as_slice()),
              card.keywords.as_slice(),
              card.card_type,
            ))
            || (earth_slot_open
              && is_earth_sigil_amulet_card(card.keywords.as_slice(), card.card_type, earth_kw)));
        if !merges_amulet {
          continue;
        }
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

      if card.cid_num()==10262310 {
        for (i,u) in me.board.iter().enumerate() {
          if u.health>0 && has_grant(u,grant_flags::GUARD) {
            let mut a=base.clone();
            a.target_index=Some(i);
            a.target_zone=Some("own".into());
            out.push(a);
          }
        }
        continue;
      }
      if pm.mode == "normal" && !card.silenced && matches!(card.cid_num(), 10862310 | 90074320 | 90064320) {
        let mut target = |i, zone: Option<&'static str>| {
          let mut a = base.clone();
          a.target_index = Some(i);
          a.target_zone = zone.map(Cow::Borrowed);
          out.push(a);
        };
        let id = card.cid_num();
        if id == 10862310 && uses_enhance(card, me, reg) {
          out.push(base);
        } else {
          if id != 90074320 {
            for (i, u) in opp.board.iter().enumerate() {
              if u.health > 0 && (id != 10862310 || u.health <= 3)
                && !has_grant(u, grant_flags::AURA) && !has_grant(u, grant_flags::STEALTH) {
                target(i, None);
              }
            }
          }
          if id != 10862310 {
            for (i, u) in me.board.iter().enumerate() {
              if u.health > 0 && (id != 90074320 || u.original_cost >= 5) { target(i, Some("own")); }
            }
          }
          if id == 90064320 {
            for i in 0..me.amulets.len() { target(i, Some("ownAmulet")); }
            for (i, u) in opp.amulets.iter().enumerate() {
              if !has_grant(u, grant_flags::AURA) && !has_grant(u, grant_flags::STEALTH) {
                target(i, Some("foeAmulet"));
              }
            }
          }
        }
        continue;
      }

      if sc_fast.is_some_and(|sc| !sc.has_modes) {
        // Combo is incremented by the play itself, before resolving the effect.
        let zones_mask = if matches!(card.cid_num(), 10211120 | 10914110)
          && me.counters.get("combo").copied().unwrap_or(0) >= 2 {
          0
        } else {
          sc_fast.unwrap().play_chosen_zones_mask
        };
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
        let need_hand_choice = sc_ref.has_summon_hand_copy
          || sc_ref.has_return_hand_to_deck
          || sc_ref.has_chosen_discard;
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
            let ret_choices = return_hand_choices_of(&as_card, me, reg);
            if !ret_choices.is_empty() {
              ret_choices
            } else {
              discard_hand_choices_of(&as_card, hand_index, me, reg)
            }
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
        if let Some(spec) = sc_ref.modes_spec.as_ref().filter(|s| !s.has_complex_all_gate && me.counters.get("modeBonus").copied().unwrap_or(0)==0) {
          if modes_len > 1
            || sc_ref.has_summon_hand_copy
            || sc_ref.has_return_hand_to_deck
            || sc_ref.has_chosen_discard
          {
            may_have_dup = true;
          }
          // `mode_count >= live_indices.len()` 只在**多选**时把全部存活分支一次选完。
          // 单选（modeCount 缺省 = 1）必须走单分支形状（`:i{n}`）：JS 侧
          // `if (k <= 1) return live.map(...)` 先判单选、再判「全部」，两边顺序不一致时
          // 同一动作会拼出不同的 action key（`:i0` vs `:I0`），Parity 门禁当场分叉。
          let all_modes = spec.board_card_min.is_some_and(|bm| on_field >= bm)
            || spec.modes_all_gate.as_ref().is_some_and(|g| {
              g.check_no_pay(me, opp, None, Some(&as_card), ruleset, reg, 0)
            })
            || (spec.enhance_all_modes && uses_enhance(&as_card, me, reg))
            || (spec.mode_count > 1 && spec.mode_count >= spec.live_indices.len());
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
          let need_hand_choice = sc_ref.has_summon_hand_copy
            || sc_ref.has_return_hand_to_deck
            || sc_ref.has_chosen_discard;
          let hand_choices = if !need_hand_choice {
            Vec::new()
          } else {
            let copy_choices = hand_copy_choices_of(&as_card, me, reg);
            if !copy_choices.is_empty() {
              copy_choices
            } else {
              let ret_choices = return_hand_choices_of(&as_card, me, reg);
              if !ret_choices.is_empty() {
                ret_choices
              } else {
                discard_hand_choices_of(&as_card, hand_index, me, reg)
              }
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

        let need_hand_choice = sc_fast.is_none_or(|sc| {
          sc.has_summon_hand_copy || sc.has_return_hand_to_deck || sc.has_chosen_discard
        });
        let hand_choices = if !need_hand_choice {
          Vec::new()
        } else {
          let copy_choices = hand_copy_choices_of(&as_card, me, reg);
          if !copy_choices.is_empty() {
            copy_choices
          } else {
            let ret_choices = return_hand_choices_of(&as_card, me, reg);
            if !ret_choices.is_empty() {
              ret_choices
            } else {
              discard_hand_choices_of(&as_card, hand_index, me, reg)
            }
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
    if u.cid_num()==10352210 {
      if me.counters.get("modeBonus").copied().unwrap_or(0)>0 {
        base.mode_indexes=Some(vec![0,1]);
        out.push(base);
      } else {
        for mode in 0..2 {
          let mut a=base.clone();
          a.mode_index=Some(mode);
          out.push(a);
        }
      }
      continue;
    }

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
  let opp_has_guard = opp.board.iter().any(is_active_guard);
  for (attacker_index, m) in me.board.iter().enumerate() {
    if !can_attack_anything(m) {
      continue;
    }
    if attack_policy_of(m).followers {
      if opp_has_guard && !has_grant(m, grant_flags::IGNORE_GUARD) {
        for (target_index, dm) in opp.board.iter().enumerate() {
          if is_active_guard(dm) {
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
      if m.summoned_this_turn == Some(true) && has_grant(m, grant_flags::CAN_HIT_LEADER) {
        a.fresh_storm_damage = m.attack;
      }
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
          let mut push_evolution = |a: Action| {
            if (u.cid_num() == 10913110 || (u.cid_num() == 10753110 && a.mode.as_deref() == Some("super"))) && !u.silenced && u.custom_effects().is_none() {
              let mut targeted = false;
              for (j, ally) in me.board.iter().enumerate() {
                if i != j && ally.health > 0 {
                  let mut choice = a.clone();
                  choice.target_index = Some(j);
                  choice.target_zone = Some(Cow::Borrowed("own"));
                  out.push(choice);
                  targeted = true;
                }
              }
              if targeted { return; }
            }
            out.push(a);
          };
          if normal_open && me.ep_remaining > 0 {
            let mut n = 0_usize;
            for sel in evolve_replay_modes(u, "normal", ruleset, reg).into_iter_sels() {
              n += 1;
              let mut a = new_action("EVOLVE");
              a.attacker_index = Some(i);
              a.card_idx = u.card_idx;
              a.mode = Some(Cow::Borrowed("normal"));
              apply_mode_sel(&mut a, &sel);
              push_evolution(a);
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
              push_evolution(a);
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
// Turn-end preview filters
fn phase_mask_of_value(eff: &Value) -> u32 {
  let Some(obj) = eff.as_object() else {
    return 0;
  };
  let mut mask = 0_u32;
  let has = |k: &str| obj.get(k).is_some_and(|v| !v.is_null());
  if has("lastWords") {
    mask |= phase_bits::LAST_WORDS;
  }
  if has("onTurnEnd") {
    mask |= phase_bits::ON_TURN_END;
  }
  if has("onTurnStart") {
    mask |= phase_bits::ON_TURN_START;
  }
  if has("onOpponentTurnEnd") {
    mask |= phase_bits::ON_OPPONENT_TURN_END;
  }
  mask
}

#[inline]
fn unit_phase_mask(u: &Unit, reg: &CardRegistry) -> u32 {
  if u.silenced {
    return 0;
  }
  if let Some(ce) = u.custom_effects() {
    return phase_mask_of_value(ce);
  }
  u.card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| {
      if u.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&u.card_id)
      }
    })
    .map_or(0, |sc| sc.phase_mask)
}

#[inline]
fn emblem_phase_mask(e: &Emblem, reg: &CardRegistry) -> u32 {
  if e.expired {
    return 0;
  }
  if let Some(eff) = e.effects.as_ref() {
    return phase_mask_of_value(eff);
  }
  reg.emblem_by_name(&e.name).map_or(0, |d| d.phase_mask)
}

/// 快速路径守卫：判定叶面是否需要将状态推进至对手抽卡与回合开始结算后。
/// 若双方场/护符/纹章及牌库均无跨回合自动变化，返回 `false` 避免无谓克隆。
pub fn needs_settle_to_opp_draw(state: &GameState, reg: &CardRegistry) -> bool {
  if state.active_player != ActivePlayer::Me
    || state.me.health <= 0
    || state.opponent.health <= 0
  {
    return false;
  }
  let me = &state.me;
  for u in me.board.iter() {
    if u.health <= 0 {
      continue;
    }
    if (unit_phase_mask(u, reg) & phase_bits::ON_TURN_END) != 0
      || turn_end_hurt_of(u).is_some()
      || u.temp_grants != 0
      || u.temp_attack_times != 0
      || !u.temp_buffs().is_empty()
      || u.expire().is_some_and(|ex| ex.at == "ownTurnEnd")
    {
      return true;
    }
  }
  for a in me.amulets.iter() {
    if !a.destroyed && (unit_phase_mask(a, reg) & phase_bits::ON_TURN_END) != 0 {
      return true;
    }
  }
  for e in me.emblems.iter() {
    if (emblem_phase_mask(e, reg) & phase_bits::ON_TURN_END) != 0 {
      return true;
    }
  }

  let opp = &state.opponent;
  if opp.deck_count.is_some_and(|d| d <= 0) {
    return true;
  }
  const OPP_TIMING: u32 = phase_bits::ON_OPPONENT_TURN_END | phase_bits::ON_TURN_START;
  for u in opp.board.iter() {
    if u.health <= 0 {
      continue;
    }
    if (unit_phase_mask(u, reg) & OPP_TIMING) != 0
      || u.expire().is_some_and(|ex| ex.at == "opponentTurnEnd")
    {
      return true;
    }
  }
  for a in opp.amulets.iter() {
    if a.destroyed {
      continue;
    }
    if (unit_phase_mask(a, reg) & OPP_TIMING) != 0
      || a.countdown.is_some_and(|cd| cd <= 1)
    {
      return true;
    }
  }
  for e in opp.emblems.iter() {
    let m = emblem_phase_mask(e, reg);
    if (m & OPP_TIMING) != 0
      || (e.countdown.is_some_and(|cd| cd <= 1) && (m & phase_bits::LAST_WORDS) != 0)
    {
      return true;
    }
  }
  false
}

pub fn settle_to_opp_draw(state: &GameState, ruleset: &Ruleset, reg: &CardRegistry) -> GameState {
  crate::core::turn_engine::TurnEngine::projected_step(state, &crate::sim::decider::end_turn_action(), ruleset, reg, true)
}

pub fn apply_action_locally(
  state: &GameState,
  action: &Action,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> GameState {
  crate::core::turn_engine::TurnEngine::projected_step(state,action,ruleset,reg,false)
}
