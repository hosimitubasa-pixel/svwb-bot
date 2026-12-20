use crate::core::effects::{effects_of_card, effects_of_unit};
use crate::core::registry::{
  has_spellboost_in_x, parse_value_specs, scan_spellboost_x_threshold, CardRegistry, ValueSpec,
};
use crate::core::state::{
  deserialize_opt_key_cards, grant_flags, Action, GameState, HandCard, PlayerInput, PlayerState,
  Seat, StateInput, Unit, UnitInput,
};
use crate::core::states::{attack_policy_of, has_grant};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Weights {
  #[serde(default = "def_1_0")]
  pub unit_weight: f64,
  #[serde(default = "def_1_5")]
  pub atk_weight: f64,
  #[serde(default = "def_0_5")]
  pub hp_weight: f64,
  #[serde(default = "def_0_9")]
  pub opp_unit_discount: f64,
  #[serde(default = "def_0_8")]
  pub face_damage: f64,
  #[serde(default = "def_1_0")]
  pub self_damage: f64,
  #[serde(default)]
  pub hand_weight: f64,
  #[serde(default)]
  pub boost_weight: f64,
  #[serde(default = "def_1000")]
  pub lethal: f64,
  #[serde(default = "def_1_6")]
  pub evolve_gain: f64,
  #[serde(default = "def_2_4")]
  pub super_gain: f64,
  #[serde(default)]
  pub evolved_unit_weight: f64,
  #[serde(default)]
  pub super_evolved_unit_weight: f64,
  #[serde(default)]
  pub evolve_effect_weight: f64,
  #[serde(default)]
  pub evolve_bias: f64,
  #[serde(default)]
  pub waste_penalty: f64,
  #[serde(default = "def_2_6")]
  pub fusion_mark_gain: f64,
  #[serde(default = "def_0_35")]
  pub fusion_mat_cost: f64,
  #[serde(default = "def_0_8")]
  pub extra_pp_discount: f64,
  #[serde(default)]
  pub sigil_weight: f64,
  #[serde(default)]
  pub opp_max_hp_weight: f64,
  #[serde(default)]
  pub early_face_until: f64,
  #[serde(default = "def_1_0")]
  pub early_face_scale: f64,
  #[serde(default)]
  pub opp_board_atk_penalty: f64,
  #[serde(default)]
  pub opp_tolerate_atk: f64,
  #[serde(default)]
  pub opp_tolerate_atk_after: f64,
  #[serde(default)]
  pub opp_tolerate_count_after: f64,
  #[serde(default = "def_5_0")]
  pub opp_evolve_turn_first: f64,
  #[serde(default = "def_4_0")]
  pub opp_evolve_turn_second: f64,
  #[serde(default)]
  pub emblem_weight: f64,
  #[serde(default)]
  pub evidence_weight: f64,
  #[serde(default)]
  pub collab_weight: f64,
  #[serde(default = "def_20_0")]
  pub collab_cap: f64,
  #[serde(default)]
  pub face_floor_at: f64,
  #[serde(default = "def_1_0")]
  pub face_floor_scale: f64,
  #[serde(default)]
  pub early_atk_trade_weight: f64,
}

fn def_1_0() -> f64 { 1.0 }
fn def_1_5() -> f64 { 1.5 }
fn def_0_5() -> f64 { 0.5 }
fn def_0_9() -> f64 { 0.9 }
fn def_0_8() -> f64 { 0.8 }
fn def_1000() -> f64 { 1000.0 }
fn def_1_6() -> f64 { 1.6 }
fn def_2_4() -> f64 { 2.4 }
fn def_2_6() -> f64 { 2.6 }
fn def_0_35() -> f64 { 0.35 }
fn def_5_0() -> f64 { 5.0 }
fn def_4_0() -> f64 { 4.0 }
fn def_20_0() -> f64 { 20.0 }

impl Default for Weights {
  fn default() -> Self {
    Self {
      unit_weight: 1.0,
      atk_weight: 1.5,
      hp_weight: 0.5,
      opp_unit_discount: 0.9,
      face_damage: 0.8,
      self_damage: 1.0,
      hand_weight: 0.0,
      boost_weight: 0.0,
      lethal: 1000.0,
      evolve_gain: 1.6,
      super_gain: 2.4,
      evolved_unit_weight: 0.0,
      super_evolved_unit_weight: 0.0,
      evolve_effect_weight: 0.0,
      evolve_bias: 0.0,
      waste_penalty: 0.0,
      fusion_mark_gain: 2.6,
      fusion_mat_cost: 0.35,
      extra_pp_discount: 0.8,
      sigil_weight: 0.0,
      opp_max_hp_weight: 0.0,
      early_face_until: 0.0,
      early_face_scale: 1.0,
      opp_board_atk_penalty: 0.0,
      opp_tolerate_atk: 0.0,
      opp_tolerate_atk_after: 0.0,
      opp_tolerate_count_after: 0.0,
      opp_evolve_turn_first: 5.0,
      opp_evolve_turn_second: 4.0,
      emblem_weight: 0.0,
      evidence_weight: 0.0,
      collab_weight: 0.0,
      collab_cap: 20.0,
      face_floor_at: 0.0,
      face_floor_scale: 1.0,
      early_atk_trade_weight: 0.0,
    }
  }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EvalOpts {
  pub unified_board: bool,
  // Static term only. The learned feature stays in its original training units.
  #[serde(skip)]
  pub board_scale: Option<f64>,
  pub weights: Option<Weights>,
  pub keywords: Option<HashMap<String, f64>>,
  pub hand_weight: Option<f64>,
  #[serde(deserialize_with = "deserialize_opt_key_cards")]
  pub key_cards: Option<Vec<String>>,
  pub my_hp_gain: Option<Value>,
  pub opp_tolerate_atk: Option<f64>,
  pub opp_tolerate_atk_after: Option<f64>,
  pub opp_tolerate_count_after: Option<f64>,
  pub evidence_weight: Option<f64>,
  pub collab_weight: Option<f64>,
  pub leader_health: Option<f64>,
  pub boost_effect_weight: Option<f64>,
  pub boost_effect_pp_value: Option<f64>,
  pub boost_threat_weight: Option<f64>,
  pub boost_linear: bool,
  pub boost_cap_decay: Option<f64>,
  pub boost_x_cap: Option<f64>,
  pub boost_dedup: bool,
  pub early_atk_trade_weight: Option<f64>,
  pub extra_pp_combo_value: Option<bool>,
  /// 双选模式下禁止查构筑 18 套 `opp-burst-table.json` / `opp-style.json`。
  pub disable_constructed_burst: bool,
  /// 双选模式下若同时开启 `disable_constructed_burst`，则查 `data/twopick/burst-table.json`。
  pub use_twopick_burst: bool,
}

#[inline]
pub fn default_keyword_weight(name: &str) -> f64 {
  match name {
    "canHitLeader" => 2.6,
    "rush" => 1.2,
    "guard" => 2.0,
    "stealth" => 1.5,
    "ward" => 1.0,
    "aura" => 1.0,
    "barrier" => 1.0,
    "destroy" => 1.5,
    "drain" => 0.8,
    "cantBeAttacked" => 1.0,
    _ => 0.0,
  }
}

#[inline]
pub fn grants_value(grants: &[String], custom_kw: Option<&HashMap<String, f64>>) -> f64 {
  let mut s = 0.0;
  for g in grants {
    let w = match custom_kw {
      Some(m) => m.get(g).copied().unwrap_or(0.0),
      None => default_keyword_weight(g),
    };
    s += w;
  }
  s
}

#[inline]
pub fn unit_board_value(u: &UnitInput, w: &Weights, custom_kw: Option<&HashMap<String, f64>>) -> f64 {
  let atk = u.attack.unwrap_or(0.0);
  let hp = u.health.unwrap_or(0.0);
  (atk * w.atk_weight + hp * w.hp_weight) + grants_value(&u.grants, custom_kw)
}

#[inline]
pub fn board_value_units<'a>(
  units: impl IntoIterator<Item = &'a UnitInput>,
  w: &Weights,
  custom_kw: Option<&HashMap<String, f64>>,
) -> f64 {
  let mut s = 0.0;
  for u in units {
    s += unit_board_value(u, w, custom_kw);
  }
  s
}

#[inline]
pub fn alive_units(board: &[Option<UnitInput>]) -> Vec<&UnitInput> {
  board
    .iter()
    .filter_map(|opt| opt.as_ref())
    .filter(|u| u.health.unwrap_or(0.0) > 0.0)
    .collect()
}

#[inline]
pub fn sigil_count(p: &PlayerInput) -> f64 {
  let mut s = 0.0;
  for a in p.amulets.iter().flatten() {
    // Legacy compact inputs may specify only a stack. Explicit evidence
    // has its own feature and must never count twice.
    if a.tribe.iter().any(|t| t.contains("证据")) {
      continue;
    }
    let v = a.stack.unwrap_or(0.0);
    if v.is_finite() && v > 0.0 {
      s += v;
    }
  }
  s
}

#[inline]
pub fn hand_card_value(c: &HandCardInput, w: &Weights) -> f64 {
  c.cost.unwrap_or(0.0) * 0.5
    + c.attack.unwrap_or(0.0) * w.atk_weight * 0.6
    + c.health.unwrap_or(0.0) * w.hp_weight * 0.6
}

#[inline]
pub fn hand_value(hand: Option<&Vec<Option<HandCardInput>>>, w: &Weights) -> f64 {
  let Some(list) = hand else {
    return 0.0;
  };
  let mut s = 0.0;
  for c in list.iter().flatten() {
    s += hand_card_value(c, w);
  }
  s
}

use crate::core::state::HandCardInput;

#[inline]
fn card_spellboost_flags(c: &HandCardInput, reg: &CardRegistry) -> (bool, bool, f64) {
  if c.silenced {
    return (false, false, 0.0);
  }
  if let Some(eff) = c.effects.as_ref() {
    let cost_mods = parse_value_specs(eff.get("cost"));
    let has_sb_cost = cost_mods.iter().any(|s| {
      matches!(s, ValueSpec::Counter { counter, .. } if counter == "spellboost")
    });
    let x_val = eff.get("x");
    let is_sb_x = has_spellboost_in_x(x_val);
    let x_base = x_val
      .and_then(|x| x.get("base"))
      .and_then(|b| b.as_f64())
      .unwrap_or(0.0);
    return (has_sb_cost, is_sb_x, x_base);
  }
  if let Some(cid) = c.resolved_card_id() {
    if let Some(sc) = reg.get_by_id(cid) {
      return (sc.has_spellboost_cost, sc.is_spellboost_x, sc.x_base);
    }
  }
  (false, false, 0.0)
}

#[inline]
pub fn boost_cap_of(card: &HandCardInput, opts: &EvalOpts, reg: &CardRegistry) -> f64 {
  if card.silenced {
    return 0.0;
  }
  let (has_sb_cost, is_sb_x, _) = card_spellboost_flags(card, reg);
  if !has_sb_cost && !is_sb_x {
    // 若 card 没有 effects 且不在卡库，直接返回 0
    if card.effects.is_none()
      && card
        .resolved_card_id()
        .and_then(|id| reg.get_by_id(id))
        .is_none()
    {
      return 0.0;
    }
  }
  if has_sb_cost {
    let base = card.original_cost.or(card.cost).unwrap_or(0.0);
    return if base > 0.0 { base } else { 0.0 };
  }
  if is_sb_x {
    let txt = card.text.as_deref().unwrap_or("");
    if let Some(max_th) = scan_spellboost_x_threshold(txt) {
      return max_th;
    }
    let soft = opts.boost_x_cap.unwrap_or(8.0);
    return if soft.is_finite() && soft > 0.0 { soft } else { 0.0 };
  }
  0.0
}

#[inline]
pub fn boost_count_of(card: &HandCardInput, opts: &EvalOpts, reg: &CardRegistry) -> f64 {
  let n = card
    .counters
    .get("spellboost")
    .copied()
    .or_else(|| card.counters.get("魔力增幅").copied())
    .unwrap_or(0.0);
  if !n.is_finite() || n <= 0.0 {
    return 0.0;
  }
  if opts.boost_linear {
    return n;
  }
  let cap = boost_cap_of(card, opts, reg);
  if cap <= 0.0 {
    return 0.0;
  }
  if n <= cap {
    return n;
  }
  let decay_raw = opts.boost_cap_decay.unwrap_or(1.0);
  let decay = if decay_raw.is_finite() && decay_raw > 0.0 {
    decay_raw
  } else {
    0.0
  };
  cap + (n - cap) * decay
}

pub fn boost_hand_value(
  hand: Option<&Vec<Option<HandCardInput>>>,
  w: &Weights,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let unit = if w.boost_weight.is_finite() { w.boost_weight } else { 0.0 };
  if unit == 0.0 {
    return 0.0;
  }
  let Some(list) = hand else {
    return 0.0;
  };
  if opts.boost_dedup {
    let mut best: HashMap<String, f64> = HashMap::new();
    for c in list.iter().flatten() {
      let k = c
        .resolved_card_id()
        .map(|s| s.to_string())
        .or_else(|| c.name.clone())
        .unwrap_or_else(|| "?".to_string());
      let v = boost_count_of(c, opts, reg);
      best
        .entry(k)
        .and_modify(|cur| {
          if v > *cur {
            *cur = v;
          }
        })
        .or_insert(v);
    }
    let sum: f64 = best.values().sum();
    return sum * unit;
  }
  let mut sum = 0.0;
  for c in list.iter().flatten() {
    sum += boost_count_of(c, opts, reg);
  }
  sum * unit
}

pub fn boost_effect_value(
  card: &HandCardInput,
  state: &StateInput,
  w: &Weights,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  if card.silenced {
    return 0.0;
  }
  let (has_sb_cost, is_sb_x, x_base) = card_spellboost_flags(card, reg);
  if !has_sb_cost && !is_sb_x {
    return 0.0;
  }
  let n = card
    .counters
    .get("spellboost")
    .copied()
    .or_else(|| card.counters.get("魔力增幅").copied())
    .unwrap_or(0.0);
  if !n.is_finite() || n <= 0.0 {
    return 0.0;
  }
  if has_sb_cost {
    let base = card.original_cost.or(card.cost).unwrap_or(0.0);
    if base <= 0.0 {
      return 0.0;
    }
    let pp_v = opts.boost_effect_pp_value.unwrap_or(0.5);
    let pp_val = if pp_v.is_finite() { pp_v } else { 0.0 };
    return n.min(base) * pp_val;
  }
  if !is_sb_x {
    return 0.0;
  }
  let x = x_base + n;
  let txt = card.text.as_deref().unwrap_or("");
  if txt.contains("造成X点伤害") {
    let mut best = 0.0;
    let custom_kw = opts.keywords.as_ref();
    for u in state.opponent.board.iter().flatten() {
      let hp = u.hp_val();
      if hp <= 0.0 || hp > x {
        continue;
      }
      let one = unit_board_value(u, w, custom_kw);
      if one > best {
        best = one;
      }
    }
    return best;
  }
  0.0
}

pub fn boost_effect_hand_value(
  hand: Option<&Vec<Option<HandCardInput>>>,
  state: &StateInput,
  w: &Weights,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let unit = opts.boost_effect_weight.unwrap_or(0.0);
  if !unit.is_finite() || unit == 0.0 {
    return 0.0;
  }
  let Some(list) = hand else {
    return 0.0;
  };
  let mut sum = 0.0;
  for c in list.iter().flatten() {
    sum += boost_effect_value(c, state, w, opts, reg);
  }
  sum * unit
}

fn is_my_hp_gain(v: Option<&Value>) -> bool {
  match v {
    Some(Value::Bool(true)) => true,
    Some(Value::Number(n)) => n.as_f64() == Some(1.0),
    Some(Value::String(s)) => s.trim() == "1",
    _ => false,
  }
}

/// 严格对齐 `src/decide/heuristic.js` 的 `positionValue(state, opts)`。
pub fn position_value(state: &StateInput, opts: &EvalOpts, reg: &CardRegistry) -> f64 {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let custom_kw = opts.keywords.as_ref();

  let me = &state.me;
  let opp = &state.opponent;
  let opp_hp = opp.health.unwrap_or(0.0);
  let my_hp = me.health.unwrap_or(0.0);
  if opp_hp <= 0.0 {
    return w.lethal;
  }
  if my_hp <= 0.0 {
    return -w.lethal;
  }

  let hp_sign = if is_my_hp_gain(opts.my_hp_gain.as_ref()) {
    1.0
  } else {
    -1.0
  };
  let turn_now = state.turn.or(state.turn_number).unwrap_or(0.0);
  let turn_now = if turn_now.is_finite() { turn_now } else { 0.0 };

  let early_until = if w.early_face_until.is_finite() {
    w.early_face_until
  } else {
    0.0
  };
  let mut face_w = if early_until > 0.0 && turn_now > 0.0 && turn_now <= early_until {
    let sc = if w.early_face_scale.is_finite() {
      w.early_face_scale
    } else {
      0.0
    };
    w.face_damage * sc
  } else {
    w.face_damage
  };

  let floor_at = if w.face_floor_at.is_finite() {
    w.face_floor_at
  } else {
    0.0
  };
  if floor_at > 0.0 && w.face_floor_scale.is_finite() && opp_hp > 0.0 && opp_hp <= floor_at {
    face_w *= w.face_floor_scale;
  }

  let opp_alive = alive_units(&opp.board);
  let mut opp_counted = opp_alive;
  {
    let tol_pre = opts.opp_tolerate_atk.unwrap_or(w.opp_tolerate_atk);
    let tol_post = opts.opp_tolerate_atk_after.unwrap_or(w.opp_tolerate_atk_after);
    let tol_cnt = opts
      .opp_tolerate_count_after
      .unwrap_or(w.opp_tolerate_count_after);
    if tol_pre > 0.0 || tol_post > 0.0 || tol_cnt > 0.0 {
      let evo_first = if w.opp_evolve_turn_first > 0.0 {
        w.opp_evolve_turn_first
      } else {
        5.0
      };
      let evo_second = if w.opp_evolve_turn_second > 0.0 {
        w.opp_evolve_turn_second
      } else {
        4.0
      };
      let evo_turn = if state.my_seat.as_deref() == Some("second") {
        evo_second
      } else {
        evo_first
      };
      let after_evolve = turn_now > 0.0 && turn_now >= evo_turn;
      if after_evolve && tol_cnt > 0.0 && (opp_counted.len() as f64) <= tol_cnt {
        opp_counted.clear();
      } else {
        let thr = if after_evolve { tol_post } else { tol_pre };
        if thr > 0.0 {
          opp_counted.retain(|u| u.atk_val() > thr);
        }
      }
    }
  }

  let my_alive = alive_units(&me.board);
  let mut base = board_value_units(my_alive.iter().copied(), w, custom_kw) * w.unit_weight
    - (if opts.unified_board {
        opts.board_scale.unwrap_or(1.) * super::te_leaf::opponent_board_value(&state.to_game_state(reg).opponent.board, reg)
      } else { board_value_units(opp_counted.iter().copied(), w, custom_kw) })
      * w.unit_weight
      * w.opp_unit_discount
    - opp_hp * face_w
    + hp_sign * my_hp * w.self_damage;

  if w.sigil_weight.is_finite() && w.sigil_weight != 0.0 {
    base += (sigil_count(me) - sigil_count(opp) * w.opp_unit_discount) * w.sigil_weight;
  }

  if w.emblem_weight.is_finite() && w.emblem_weight != 0.0 {
    let ticks_of = |p: &PlayerInput| -> f64 {
      let mut s = 0.0;
      for e in p.emblems.iter().flatten() {
        let cd = e.countdown.or(e.remaining).unwrap_or(0.0);
        if cd.is_finite() && cd > 0.0 {
          s += cd;
        }
      }
      s
    };
    base += (ticks_of(me) - ticks_of(opp) * w.opp_unit_discount) * w.emblem_weight;
  }

  let evid_w = opts.evidence_weight.unwrap_or(w.evidence_weight);
  if evid_w.is_finite() && evid_w != 0.0 {
    let evidence_of = |p: &PlayerInput| -> f64 {
      let mut s = 0.0;
      for a in p.amulets.iter().flatten() {
        if a.tribe.iter().any(|t| t.contains("证据")) {
          // 证据护符合并成一个栏位、层数记在 `stack`：按层计价，否则「证据×3」与
          // 「证据×1」等价，启发式会把叠起来的那两层当成不存在。
          s += a.stack.unwrap_or(1.0).max(1.0);
        }
      }
      s
    };
    base += (evidence_of(me) - evidence_of(opp) * w.opp_unit_discount) * evid_w;
  }

  let collab_w = opts.collab_weight.unwrap_or(w.collab_weight);
  if collab_w.is_finite() && collab_w != 0.0 {
    let cap = if w.collab_cap.is_finite() && w.collab_cap != 0.0 {
      w.collab_cap
    } else {
      20.0
    };
    let collab_of = |p: &PlayerInput| -> f64 {
      let raw = p.counters.get("collab").copied().unwrap_or(0.0);
      let pos = if raw.is_finite() && raw > 0.0 { raw } else { 0.0 };
      pos.min(cap)
    };
    base += (collab_of(me) - collab_of(opp) * w.opp_unit_discount) * collab_w;
  }

  if w.opp_max_hp_weight.is_finite() && w.opp_max_hp_weight != 0.0 {
    let base_max = opts.leader_health.unwrap_or(20.0);
    let base_max = if base_max.is_finite() && base_max != 0.0 {
      base_max
    } else {
      20.0
    };
    let opp_max_now = opp.max_health.unwrap_or(base_max);
    let opp_max_now = if opp_max_now.is_finite() && opp_max_now != 0.0 {
      opp_max_now
    } else {
      base_max
    };
    let my_max_now = me.max_health.unwrap_or(base_max);
    let my_max_now = if my_max_now.is_finite() && my_max_now != 0.0 {
      my_max_now
    } else {
      base_max
    };
    let opp_loss = (base_max - opp_max_now).max(0.0);
    let my_loss = (base_max - my_max_now).max(0.0);
    base += (opp_loss - my_loss * w.opp_unit_discount) * w.opp_max_hp_weight;
  }

  if w.evolved_unit_weight != 0.0
    || w.super_evolved_unit_weight != 0.0
    || w.evolve_effect_weight != 0.0
  {
    for u in &my_alive {
      if !u.evolved {
        continue;
      }
      base += w.evolved_unit_weight;
      if u.super_evolved {
        base += w.super_evolved_unit_weight;
      }
      if w.evolve_effect_weight != 0.0 {
        if let Some(cid) = u.resolved_card_id() {
          if reg
            .get_by_id(cid)
            .is_some_and(|sc| sc.has_evolve_effect)
          {
            base += w.evolve_effect_weight;
          }
        }
      }
    }
  }

  let hand_weight = opts.hand_weight.unwrap_or(w.hand_weight);
  let hand_weight = if hand_weight.is_finite() { hand_weight } else { 0.0 };

  let boost_eff_w = opts.boost_effect_weight.unwrap_or(0.0);
  let mut boost = if boost_eff_w.is_finite() && boost_eff_w != 0.0 {
    let gs=state.to_game_state(reg);
    boost_effect_hand_value_gs(gs.me.hand.as_deref().map(|v|v.as_slice()), &gs, w, opts, reg)
  } else {
    boost_hand_value_gs(&state.to_game_state(reg).me, w, opts, reg)
  };

  let boost_threat_w = opts.boost_threat_weight.unwrap_or(0.0);
  if boost_threat_w.is_finite() && boost_threat_w != 0.0 && boost != 0.0 {
    let mut foe_atk = 0.0;
    for u in alive_units(&opp.board) {
      foe_atk += u.atk_val();
    }
    if foe_atk > 0.0 {
      boost /= 1.0 + boost_threat_w * foe_atk;
    }
  }

  let v = if hand_weight == 0.0 {
    base
  } else {
    base + hand_value(me.hand.as_ref(), w) * hand_weight
  };
  v + boost
}

// =========================================================================
// GameState 零中转直读估值通道（Phase 3：搜索与模拟热路径用）
// =========================================================================

pub const BIT_GRANTS_ORDER: [(u32, &str, f64); 11] = [
  (grant_flags::CAN_HIT_LEADER, "canHitLeader", 2.6),
  (grant_flags::RUSH, "rush", 1.2),
  (grant_flags::GUARD, "guard", 2.0),
  (grant_flags::STEALTH, "stealth", 1.5),
  (grant_flags::WARD, "ward", 1.0),
  (grant_flags::AURA, "aura", 1.0),
  (grant_flags::BARRIER, "barrier", 1.0),
  (grant_flags::DESTROY, "destroy", 1.5),
  // 【必杀】：交换时直接毁灭对方单位（与【毁灭】同源，`step_engine` 里两者一起判）。
  // 原先 bit8 权重为 0，等于「必杀」在评分里不存在 —— 1 攻必杀突进换掉对面 6/6
  // 在叶面上与白板 1/1 同价，这类解场牌被系统性低估（Game 4 T4/T11）。
  (grant_flags::BANE, "bane", 1.5),
  // 【虹吸】：每次攻击都回血，比【毁灭】更值钱（不需要换掉也能赚）。
  (grant_flags::DRAIN, "drain", 2.5),
  (grant_flags::CANT_BE_ATTACKED, "cantBeAttacked", 1.0),
];

#[derive(Debug, Clone, Copy)]
pub struct ResolvedKeywords<'a> {
  pub bit_weights: [f64; 11],
  pub custom: Option<&'a HashMap<String, f64>>,
}

impl<'a> ResolvedKeywords<'a> {
  pub const DEFAULT: Self = Self {
    // 槽位与 grant_flags bit0..10 一一对齐（bit8 = BANE 1.5、bit9 = DRAIN 2.5）。
    bit_weights: [2.6, 1.2, 2.0, 1.5, 1.0, 1.0, 1.0, 1.5, 1.5, 2.5, 1.0],
    custom: None,
  };

  #[inline]
  pub fn from_custom(custom_kw: Option<&'a HashMap<String, f64>>) -> Self {
    let Some(m) = custom_kw else {
      return Self::DEFAULT;
    };
    let mut bit_weights = [0.0_f64; 11];
    for &(bit, name, _) in BIT_GRANTS_ORDER.iter() {
      bit_weights[bit.trailing_zeros() as usize] = m.get(name).copied().unwrap_or(0.0);
    }
    Self {
      bit_weights,
      custom: Some(m),
    }
  }
}

/// `BIT_GRANTS_ORDER` 覆盖的 bit 集合（bit0..bit10；bit8 = BANE、bit9 = DRAIN）。
const GRANTS_WEIGHTED_MASK: u32 = 0x7FF;

#[inline]
pub fn grants_value_mask_fast(
  grants_mask: u32,
  extra_grants: &[String],
  rk: &ResolvedKeywords<'_>,
) -> f64 {
  // 位跳转（tzcnt + blsr）：只访问置位的权重，浮点累加顺序与逐项遍历完全一致。
  let mut m = grants_mask & GRANTS_WEIGHTED_MASK;
  if m == 0 && extra_grants.is_empty() {
    return 0.0;
  }
  let mut s = 0.0_f64;
  while m != 0 {
    s += rk.bit_weights[m.trailing_zeros() as usize];
    m &= m - 1;
  }
  if !extra_grants.is_empty() {
    if let Some(m) = rk.custom {
      for g in extra_grants {
        s += m.get(g).copied().unwrap_or(0.0);
      }
    }
  }
  s
}

#[inline]
pub fn grants_value_mask(grants_mask: u32, extra_grants: &[String], custom_kw: Option<&HashMap<String, f64>>) -> f64 {
  let rk = ResolvedKeywords::from_custom(custom_kw);
  grants_value_mask_fast(grants_mask, extra_grants, &rk)
}

#[inline]
pub fn unit_board_value_gs(u: &Unit, w: &Weights, rk: &ResolvedKeywords<'_>) -> f64 {
  ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight)
    + grants_value_mask_fast(u.grants, u.extra_grants(), rk)
}

#[inline]
pub fn board_value_gs_alive(board: &[Unit], w: &Weights, rk: &ResolvedKeywords<'_>) -> f64 {
  let mut s = 0.0;
  for u in board {
    if u.health > 0 {
      s = (s + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
        + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
    }
  }
  s
}

#[inline]
pub fn board_value_gs_all(board: &[Unit], w: &Weights, rk: &ResolvedKeywords<'_>) -> f64 {
  let mut s = 0.0;
  for u in board {
    s = (s + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
      + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
  }
  s
}

#[inline]
pub fn sigil_count_gs(p: &PlayerState) -> f64 {
  crate::core::dynamic::earth_sigil_total(p, Some("土之印")) as f64
}

#[inline]
pub fn hand_card_value_gs(c: &HandCard, w: &Weights) -> f64 {
  (c.cost as f64) * 0.5
    + (c.attack as f64) * w.atk_weight * 0.6
    + (c.health as f64) * w.hp_weight * 0.6
}

#[inline]
pub fn hand_value_gs(hand: Option<&[Arc<HandCard>]>, w: &Weights) -> f64 {
  let Some(list) = hand else {
    return 0.0;
  };
  let mut s = 0.0;
  for c in list {
    s += hand_card_value_gs(c, w);
  }
  s
}

#[inline]
fn card_spellboost_flags_gs(c: &HandCard, reg: &CardRegistry) -> (bool, bool, f64, bool, Option<f64>) {
  if c.silenced {
    return (false, false, 0.0, false, None);
  }
  if let Some(eff) = c.custom_effects.as_ref() {
    let cost_mods = parse_value_specs(eff.get("cost"));
    let has_sb_cost = cost_mods.iter().any(|s| {
      matches!(s, ValueSpec::Counter { counter, .. } if counter == "spellboost")
    });
    let x_val = eff.get("x");
    let is_sb_x = has_spellboost_in_x(x_val);
    let x_base = x_val
      .and_then(|x| x.get("base"))
      .and_then(|b| b.as_f64())
      .unwrap_or(0.0);
    return (
      has_sb_cost,
      is_sb_x,
      x_base,
      c.text.contains("造成X点伤害"),
      scan_spellboost_x_threshold(&c.text),
    );
  }
  let sc_opt = c
    .card_idx
    .and_then(|idx| reg.cards.get(idx as usize))
    .or_else(|| {
      if c.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&c.card_id)
      }
    });
  if let Some(sc) = sc_opt {
    return (
      sc.has_spellboost_cost,
      sc.is_spellboost_x,
      sc.x_base,
      sc.text_has_x_damage,
      sc.spellboost_x_threshold,
    );
  }
  (false, false, 0.0, false, None)
}

#[inline]
pub fn boost_cap_of_gs(c: &HandCard, opts: &EvalOpts, reg: &CardRegistry) -> f64 {
  if c.silenced {
    return 0.0;
  }
  let (has_sb_cost, is_sb_x, _, _, x_th) = card_spellboost_flags_gs(c, reg);
  if has_sb_cost {
    let base = c.original_cost.unwrap_or(c.cost) as f64;
    return if base > 0.0 { base } else { 0.0 };
  }
  if is_sb_x {
    if let Some(max_th) = x_th {
      return max_th;
    }
    let soft = opts.boost_x_cap.unwrap_or(8.0);
    return if soft.is_finite() && soft > 0.0 { soft } else { 0.0 };
  }
  0.0
}

// Returns the contribution in board-value units and whether a copy is ready.
fn boost_quote(c:&HandCard, me:&PlayerState, w:&Weights, opts:&EvalOpts, reg:&CardRegistry)->(f64,bool) {
  use crate::core::registry::UnlockKind::*;
  let n=c.counters.get("spellboost").or_else(||c.counters.get("魔力增幅")).copied().unwrap_or(0);
  if n<=0 || c.silenced {return (0.,false)}
  let step=w.boost_weight;
  let sc=c.card_idx.and_then(|i|reg.cards.get(i as usize)).or_else(||reg.get_by_id(&c.card_id));
  let mut value=0.;
  let mut ready=false;
  if let Some(sc)=sc {
    if sc.has_spellboost_cost {
      let cost=crate::core::dynamic::effective_cost(c,me,reg).max(0);
      let base=c.original_cost.unwrap_or(c.cost).max(0);
      value+=step*(n.min(base) as f64 + f64::from(cost<=me.max_resource && base>me.max_resource)
        + 2.*f64::from(cost==0));
      ready=cost<=1;
    }
    for &(threshold,kind) in &sc.boost_unlocks {
      let x=n as f64+sc.x_base;
      let unlock=match kind {
        Storm=>c.attack.max(0) as f64*w.atk_weight,
        Cards(k)=>k*(1.+w.hand_weight),
        Summon(a,h)=>w.unit_weight*(a*w.atk_weight+h*w.hp_weight),
        Damage(k)=>k*w.face_damage,
        Restore(k)=>k*w.self_damage,
      };
      let p=(x/threshold as f64).clamp(0.,1.);
      value+=step*threshold as f64*p*p.sqrt();
      if x>=threshold as f64 {value+=unlock;ready=true}
    }
    if sc.has_spellboost_cost || !sc.boost_unlocks.is_empty() {
      return (value,ready || c.cost<=1)
    }
  }
  let nf=n as f64;
  let cap=boost_cap_of_gs(c,opts,reg);
  if opts.boost_linear {return (nf*step,c.cost<=1)}
  if cap<=0. {return (0.,false)}
  let decay=opts.boost_cap_decay.unwrap_or(1.).max(0.);
  (step*(nf.min(cap)+(nf-cap).max(0.)*decay),c.cost<=1)
}

pub fn boost_count_of_gs(c:&HandCard,opts:&EvalOpts,reg:&CardRegistry)->f64 {
  let mut w=opts.weights.clone().unwrap_or_default();
  w.boost_weight=1.;
  boost_quote(c,&PlayerState::default(),&w,opts,reg).0
}

pub fn boost_hand_value_gs(me:&PlayerState,w:&Weights,opts:&EvalOpts,reg:&CardRegistry)->f64 {
  if w.boost_weight==0. || !w.boost_weight.is_finite(){return 0.}
  let mut sum=0.;
  let mut best=[("",0.0_f64);12];
  let mut len=0;
  for c in me.hand_slice() {
    let (v,ready)=boost_quote(c,me,w,opts,reg);
    if v==0. {continue}
    if !opts.boost_dedup || ready {sum+=v;continue}
    let key=if c.card_id.is_empty(){c.name.as_ref()}else{c.card_id.as_ref()};
    if let Some(slot)=best[..len].iter_mut().find(|slot|slot.0==key) {
      slot.1=slot.1.max(v);
    } else if len<best.len() {
      best[len]=(key,v);len+=1;
    } else {sum+=v}
  }
  sum+best[..len].iter().map(|x|x.1).sum::<f64>()
}

#[inline]
pub fn boost_effect_value_gs(
  c: &HandCard,
  state: &GameState,
  w: &Weights,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());
  boost_effect_value_gs_with_rk(c, state, w, &rk, opts, reg)
}

pub fn boost_effect_value_gs_with_rk(
  c: &HandCard,
  state: &GameState,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  if c.silenced {
    return 0.0;
  }
  if c.card_idx.and_then(|i| reg.cards.get(i as usize)).or_else(||reg.get_by_id(&c.card_id))
    .is_some_and(|sc|sc.has_spellboost_cost || !sc.boost_unlocks.is_empty()) {
    let mut weights=w.clone();
    weights.boost_weight=opts.boost_effect_pp_value.unwrap_or(0.5);
    return boost_quote(c,&state.me,&weights,opts,reg).0;
  }
  let (has_sb_cost, is_sb_x, x_base, has_x_dmg, _) = card_spellboost_flags_gs(c, reg);
  if !has_sb_cost && !is_sb_x {
    return 0.0;
  }
  let n = c
    .counters
    .get("spellboost")
    .copied()
    .or_else(|| c.counters.get("魔力增幅").copied())
    .unwrap_or(0);
  if n <= 0 {
    return 0.0;
  }
  let nf = n as f64;
  if has_sb_cost {
    let base = c.original_cost.unwrap_or(c.cost) as f64;
    if base <= 0.0 {
      return 0.0;
    }
    let pp_v = opts.boost_effect_pp_value.unwrap_or(0.5);
    let pp_val = if pp_v.is_finite() { pp_v } else { 0.0 };
    return nf.min(base) * pp_val;
  }
  if !is_sb_x {
    return 0.0;
  }
  let x = x_base + nf;
  if has_x_dmg {
    let mut best = 0.0;
    for u in state.opponent.board.iter() {
      let hp = u.health as f64;
      if hp <= 0.0 || hp > x {
        continue;
      }
      let one = unit_board_value_gs(u, w, rk);
      if one > best {
        best = one;
      }
    }
    return best;
  }
  0.0
}

#[inline]
pub fn boost_effect_hand_value_gs(
  hand: Option<&[Arc<HandCard>]>,
  state: &GameState,
  w: &Weights,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());
  boost_effect_hand_value_gs_with_rk(hand, state, w, &rk, opts, reg)
}

#[inline]
pub fn boost_effect_hand_value_gs_with_rk(
  hand: Option<&[Arc<HandCard>]>,
  state: &GameState,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let unit = opts.boost_effect_weight.unwrap_or(0.0);
  if !unit.is_finite() || unit == 0.0 {
    return 0.0;
  }
  let Some(list) = hand else {
    return 0.0;
  };
  let mut sum = 0.0;
  for c in list {
    sum += boost_effect_value_gs_with_rk(c, state, w, rk, opts, reg);
  }
  sum * unit
}

#[derive(Debug, Clone, Copy, Default)]
pub struct PrecomputedEvalValues {
  pub my_board_val: f64,
  pub opp_board_val: f64,
  pub my_sigil: f64,
  pub opp_sigil: f64,
  pub hand_raw: f64,
  pub boost_val: f64,
}

#[inline]
pub fn position_value_gs(state: &GameState, opts: &EvalOpts, reg: &CardRegistry) -> f64 {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());
  position_value_gs_with_ctx(state, opts, w, &rk, None, reg)
}

#[inline]
pub fn position_value_gs_with_ctx(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  pre_opt: Option<&PrecomputedEvalValues>,
  reg: &CardRegistry,
) -> f64 {
  let me = &state.me;
  let opp = &state.opponent;
  let opp_hp = opp.health as f64;
  let my_hp = me.health as f64;
  if opp_hp <= 0.0 {
    return w.lethal;
  }
  if my_hp <= 0.0 {
    return -w.lethal;
  }

  let hp_sign = if is_my_hp_gain(opts.my_hp_gain.as_ref()) {
    1.0
  } else {
    -1.0
  };
  let turn_now = state.turn as f64;

  let early_until = if w.early_face_until.is_finite() { w.early_face_until } else { 0.0 };
  let mut face_w = if early_until > 0.0 && turn_now > 0.0 && turn_now <= early_until {
    let sc = if w.early_face_scale.is_finite() { w.early_face_scale } else { 0.0 };
    w.face_damage * sc
  } else {
    w.face_damage
  };

  let floor_at = if w.face_floor_at.is_finite() { w.face_floor_at } else { 0.0 };
  if floor_at > 0.0 && w.face_floor_scale.is_finite() && opp_hp > 0.0 && opp_hp <= floor_at {
    face_w *= w.face_floor_scale;
  }

  let tol_pre = opts.opp_tolerate_atk.unwrap_or(w.opp_tolerate_atk);
  let tol_post = opts.opp_tolerate_atk_after.unwrap_or(w.opp_tolerate_atk_after);
  let tol_cnt = opts.opp_tolerate_count_after.unwrap_or(w.opp_tolerate_count_after);
  let opp_board_val = if opts.unified_board {
    opts.board_scale.unwrap_or(1.) * pre_opt.map_or_else(|| super::te_leaf::opponent_board_value(&opp.board, reg), |p| p.opp_board_val)
  } else if tol_pre > 0.0 || tol_post > 0.0 || tol_cnt > 0.0 {
    let evo_first = if w.opp_evolve_turn_first > 0.0 { w.opp_evolve_turn_first } else { 5.0 };
    let evo_second = if w.opp_evolve_turn_second > 0.0 { w.opp_evolve_turn_second } else { 4.0 };
    let evo_turn = if state.my_seat == Seat::Second { evo_second } else { evo_first };
    let after_evolve = turn_now > 0.0 && turn_now >= evo_turn;
    let opp_alive_cnt = opp.board.iter().filter(|u| u.health > 0).count();
    if after_evolve && tol_cnt > 0.0 && (opp_alive_cnt as f64) <= tol_cnt {
      0.0
    } else {
      let thr = if after_evolve { tol_post } else { tol_pre };
      let mut s = 0.0;
      for u in opp.board.iter() {
        if u.health > 0 && (thr <= 0.0 || (u.attack as f64) > thr) {
          s = (s + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
            + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
        }
      }
      s
    }
  } else {
    pre_opt.map_or_else(|| board_value_gs_alive(&opp.board, w, rk), |p| p.opp_board_val)
  };

  let my_board_val =
    pre_opt.map_or_else(|| board_value_gs_alive(&me.board, w, rk), |p| p.my_board_val);
  let mut base = my_board_val * w.unit_weight
    - opp_board_val * w.unit_weight * w.opp_unit_discount
    - opp_hp * face_w
    + hp_sign * my_hp * w.self_damage;

  if w.sigil_weight.is_finite() && w.sigil_weight != 0.0 {
    let (ms, os) = pre_opt.map_or_else(
      || (sigil_count_gs(me), sigil_count_gs(opp)),
      |p| (p.my_sigil, p.opp_sigil),
    );
    base += (ms - os * w.opp_unit_discount) * w.sigil_weight;
  }

  if w.emblem_weight.is_finite() && w.emblem_weight != 0.0 {
    let ticks_of = |p: &PlayerState| -> f64 {
      let mut s = 0.0;
      for e in p.emblems.iter() {
        if let Some(cd) = e.countdown {
          if cd > 0 {
            s += cd as f64;
          }
        }
      }
      s
    };
    base += (ticks_of(me) - ticks_of(opp) * w.opp_unit_discount) * w.emblem_weight;
  }

  let evid_w = opts.evidence_weight.unwrap_or(w.evidence_weight);
  if evid_w.is_finite() && evid_w != 0.0 {
    let evidence_of = |p: &PlayerState| -> f64 {
      let mut s = 0.0;
      for a in p.amulets.iter() {
        if a.tribe.iter().any(|t| t.contains("证据")) {
          // 与 `PlayerInput` 那一份同口径：堆叠护符按层计价。
          s += a.stack.unwrap_or(1).max(1) as f64;
        }
      }
      s
    };
    base += (evidence_of(me) - evidence_of(opp) * w.opp_unit_discount) * evid_w;
  }

  let collab_w = opts.collab_weight.unwrap_or(w.collab_weight);
  if collab_w.is_finite() && collab_w != 0.0 {
    let cap = if w.collab_cap.is_finite() && w.collab_cap != 0.0 { w.collab_cap } else { 20.0 };
    let collab_of = |p: &PlayerState| -> f64 {
      let raw = p.counters.get("collab").copied().unwrap_or(0) as f64;
      raw.max(0.0).min(cap)
    };
    base += (collab_of(me) - collab_of(opp) * w.opp_unit_discount) * collab_w;
  }

  if w.opp_max_hp_weight.is_finite() && w.opp_max_hp_weight != 0.0 {
    let base_max = opts.leader_health.unwrap_or(20.0);
    let base_max = if base_max.is_finite() && base_max != 0.0 { base_max } else { 20.0 };
    let opp_max_now = if opp.max_health != 0 { opp.max_health as f64 } else { base_max };
    let my_max_now = if me.max_health != 0 { me.max_health as f64 } else { base_max };
    let opp_loss = (base_max - opp_max_now).max(0.0);
    let my_loss = (base_max - my_max_now).max(0.0);
    base += (opp_loss - my_loss * w.opp_unit_discount) * w.opp_max_hp_weight;
  }

  if w.evolved_unit_weight != 0.0
    || w.super_evolved_unit_weight != 0.0
    || w.evolve_effect_weight != 0.0
  {
    for u in me.board.iter() {
      if u.health <= 0 || !u.evolved {
        continue;
      }
      base += w.evolved_unit_weight;
      if u.super_evolved {
        base += w.super_evolved_unit_weight;
      }
      if w.evolve_effect_weight != 0.0 {
        let has_eff = u
          .card_idx
          .and_then(|idx| reg.cards.get(idx as usize))
          .or_else(|| if u.card_id.is_empty() { None } else { reg.get_by_id(&u.card_id) })
          .is_some_and(|sc| sc.has_evolve_effect);
        if has_eff {
          base += w.evolve_effect_weight;
        }
      }
    }
  }

  let hand_weight = opts.hand_weight.unwrap_or(w.hand_weight);
  let hand_weight = if hand_weight.is_finite() { hand_weight } else { 0.0 };

  let boost_eff_w = opts.boost_effect_weight.unwrap_or(0.0);
  let mut boost = if boost_eff_w.is_finite() && boost_eff_w != 0.0 {
    boost_effect_hand_value_gs_with_rk(
      me.hand.as_deref().map(|v| v.as_slice()),
      state,
      w,
      rk,
      opts,
      reg,
    )
  } else {
    pre_opt.map_or_else(
      || boost_hand_value_gs(me, w, opts, reg),
      |p| p.boost_val,
    )
  };

  let boost_threat_w = opts.boost_threat_weight.unwrap_or(0.0);
  if boost_threat_w.is_finite() && boost_threat_w != 0.0 && boost != 0.0 {
    let mut foe_atk = 0.0;
    for u in opp.board.iter() {
      if u.health > 0 {
        foe_atk += u.attack as f64;
      }
    }
    if foe_atk > 0.0 {
      boost /= 1.0 + boost_threat_w * foe_atk;
    }
  }

  let v = if hand_weight == 0.0 {
    base
  } else {
    let hv = pre_opt.map_or_else(
      || hand_value_gs(me.hand.as_deref().map(|v| v.as_slice()), w),
      |p| p.hand_raw,
    );
    base + hv * hand_weight
  };
  v + boost
}

fn best_playable_value_gs(hand: &[Arc<HandCard>], cap: i32, w: &Weights) -> f64 {
  let limit = cap.max(0) as usize;
  if hand.is_empty() || limit == 0 {
    return 0.0;
  }
  let mut dp = vec![0.0_f64; limit + 1];
  for c in hand {
    let cost = c.cost.max(0) as usize;
    if cost > limit {
      continue;
    }
    let v = hand_card_value_gs(c, w);
    if !(v > 0.0) {
      continue;
    }
    for r in (cost..=limit).rev() {
      let cand = dp[r - cost] + v;
      if cand > dp[r] {
        dp[r] = cand;
      }
    }
  }
  dp.into_iter().fold(0.0_f64, f64::max)
}

pub fn score_action_gs(
  state: &GameState,
  action: &Action,
  next: &GameState,
  opts: &EvalOpts,
  reg: &CardRegistry,
) -> f64 {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());

  if next.opponent.health <= 0 {
    return w.lethal;
  }
  if next.me.health <= 0 {
    return -w.lethal;
  }

  let my_before = board_value_gs_all(&state.me.board, w, &rk);
  let my_after = board_value_gs_all(&next.me.board, w, &rk);
  let opp_before = board_value_gs_all(&state.opponent.board, w, &rk);
  let opp_after = board_value_gs_all(&next.opponent.board, w, &rk);

  let mut s = 0.0;
  s += (my_after - my_before) * w.unit_weight;
  s -= (opp_after - opp_before) * w.unit_weight * w.opp_unit_discount;
  s += ((state.opponent.health - next.opponent.health) as f64) * w.face_damage;
  s -= ((state.me.health - next.me.health) as f64) * w.self_damage;

  let atk_trade_w = if w.early_atk_trade_weight != 0.0 {
    w.early_atk_trade_weight
  } else {
    opts.early_atk_trade_weight.unwrap_or(0.0)
  };
  if atk_trade_w != 0.0 && action.action_type == "ATTACK" {
    let evo_first_at = if w.opp_evolve_turn_first > 0.0 { w.opp_evolve_turn_first } else { 5.0 };
    let evo_second_at = if w.opp_evolve_turn_second > 0.0 { w.opp_evolve_turn_second } else { 4.0 };
    let evo_turn_at = if state.my_seat == Seat::Second { evo_second_at } else { evo_first_at };
    let turn_at = state.turn as f64;
    if turn_at > 0.0 && turn_at < evo_turn_at {
      let attacker_opt = action.attacker_index.and_then(|i| state.me.board.get(i));
      let attacker_atk = attacker_opt.map_or(0.0, |u| u.attack as f64);
      let gain = if action.target_kind.as_deref() == Some("LEADER") {
        (state.opponent.health - next.opponent.health) as f64
      } else {
        let guarded = state
          .opponent
          .board
          .iter()
          .any(|u| u.health > 0 && has_grant(u, grant_flags::GUARD));
        let cannot_hit_face = if let Some(att) = attacker_opt {
          let policy = attack_policy_of(att);
          !policy.leader
            || (has_grant(att, grant_flags::RUSH) && !has_grant(att, grant_flags::CAN_HIT_LEADER))
            || (guarded && !has_grant(att, grant_flags::IGNORE_GUARD))
        } else {
          guarded
        };
        let opp_cost = if cannot_hit_face { 0.0 } else { attacker_atk };
        let atk_sum = |b: &[Unit]| -> f64 {
          b.iter()
            .filter(|u| u.health > 0)
            .map(|u| u.attack as f64)
            .sum()
        };
        atk_sum(&state.opponent.board) - atk_sum(&next.opponent.board) - opp_cost
      };
      s += gain * atk_trade_w;
    }
  }

  if w.opp_max_hp_weight.is_finite() && w.opp_max_hp_weight != 0.0 {
    let opp_cap_drop = (state.opponent.max_health - next.opponent.max_health) as f64;
    let my_cap_drop = (state.me.max_health - next.me.max_health) as f64;
    s += (opp_cap_drop - my_cap_drop * w.opp_unit_discount) * w.opp_max_hp_weight;
  }

  match action.action_type.as_ref() {
    "PLAY_CARD" => {
      s += ((state.me.resource - next.me.resource) as f64) * 0.05;
    }
    "EVOLVE" => {
      s += ((state.me.resource - next.me.resource) as f64) * 0.05;
      let a_atk = action
        .attacker_index
        .and_then(|i| state.me.board.get(i))
        .map_or(0, |u| u.attack);
      let is_super = action.mode.as_deref() == Some("super");
      let gain = if is_super { w.super_gain } else { w.evolve_gain };
      let atk_after = a_atk + if is_super { 3 } else { 2 };
      let opp_board = &state.opponent.board;
      let can_kill = opp_board.iter().any(|d| d.health <= atk_after);
      let impactful = if can_kill {
        1.0
      } else if !opp_board.is_empty() {
        0.7
      } else {
        0.35
      };
      s += gain * impactful;
    }
    "FUSION" => {
      if let Some(hand) = state.me.hand.as_deref() {
        if let Some(mat) = action.material_index.and_then(|i| hand.get(i)) {
          s -= hand_card_value_gs(mat, w) * w.fusion_mat_cost;
        }
        if let Some(hc) = action.hand_index.and_then(|i| hand.get(i)) {
          if let Some(fus) = effects_of_card(hc, reg).and_then(|e| e.get("fusion")) {
            let has_boost = fus.get("boost").is_some_and(|v| !v.is_null() && *v != Value::Bool(false));
            let has_counts = fus.get("counts").is_some_and(|v| !v.is_null() && *v != Value::Bool(false));
            if has_boost || has_counts {
              s += w.fusion_mark_gain;
            }
          }
        }
      }
      if next.me.board.len() > state.me.board.len() {
        s += 0.5;
      }
    }
    "ACTIVATE" => {
      s += ((state.me.resource - next.me.resource) as f64) * 0.05;
      let u_opt = action
        .amulet_index
        .and_then(|i| state.me.amulets.get(i))
        .or_else(|| action.attacker_index.and_then(|i| state.me.board.get(i)));
      if let Some(u) = u_opt {
        if effects_of_unit(u, reg)
          .and_then(|e| e.get("activate"))
          .and_then(|a| a.get("selfDestroy"))
          .and_then(|b| b.as_bool())
          == Some(true)
        {
          s += 0.4;
        }
      }
    }
    "USE_EXTRA_PP" => {
      let res = state.me.resource;
      let mut best = 0.0_f64;
      let hand = state.me.hand_slice();
      for c in hand {
        if c.cost > res && c.cost <= res + 1 {
          best = best.max(hand_card_value_gs(c, w));
        }
      }
      let combo_on = opts.extra_pp_combo_value.unwrap_or(true);
      if combo_on {
        let a = best_playable_value_gs(hand, res, w);
        let b = best_playable_value_gs(hand, res + 1, w);
        best = best.max((b - a).max(0.0));
      }
      s += best * w.extra_pp_discount;
    }
    _ => {}
  }

  s
}
