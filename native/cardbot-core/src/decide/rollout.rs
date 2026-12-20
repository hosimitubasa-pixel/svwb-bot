use crate::core::effects::{effects_of_card, effects_of_unit};
use crate::core::legality::{apply_action_locally, enumerate_actions};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, ActivePlayer, CardType, GameState, PlayerState};
use crate::decide::heuristic::{hand_value_gs, score_action_gs, EvalOpts, Weights};
use crate::decide::phi_learned::{base_leaf_value_gs, PhiModel};
use crate::decide::search::{argmax_index, opponent_swing};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

pub const ROLLOUT_MAX_STEPS: usize = 12;
pub const ROLLOUT_THREAT_WEIGHT: f64 = 0.5;
pub const ROLLOUT_LETHAL: f64 = 1000.0;
const COMBO_GATE_MIN: i32 = 3;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RolloutOpts {
  pub steps: usize,
  pub inner_search: bool,
  pub threat_weight: f64,
  pub lethal: f64,
  pub inner_hand_weight: f64,
  pub inner_combo_bias: f64,
  pub stop_at_foe_turn: bool,
  pub cross_turns: usize,
  pub end_turn_no_apply: i32,
  pub opp_board_atk_penalty: Option<f64>,
  pub evolve_bias: Option<f64>,
  pub waste_penalty: Option<f64>,
  pub evolve_normal_bias: f64,
  pub key_cards: Vec<String>,
  pub super_key_bias: f64,
  pub evolve_key_bias: f64,
  pub super_other_bias: f64,
  pub activate_bias: f64,
  pub activate_hot_bias: f64,
  pub activate_hot_cards: Vec<String>,
  pub siphon_bias: f64,
  pub siphon_cards: Vec<String>,
  pub haste_bias: f64,
  pub end_turn_bias: f64,
  pub end_turn_bias_per_atk: f64,
  pub combo_fired_bias: f64,
  pub combo_payoff_bias: f64,
  pub emblem_combo_bias: f64,
  pub combo_zero_skip: bool,
  pub combo_gate_draw_wait: f64,
  pub combo_blank_penalty: f64,
  pub anathema_cards: Vec<String>,
  pub anathema_play_ana_bias: f64,
  pub anathema_evo_missing_bias: f64,
  pub anathema_play_ana_min_turn: i32,
  pub anathema_play_ana_min_turn_second: i32,
}

impl Default for RolloutOpts {
  fn default() -> Self {
    Self {
      steps: ROLLOUT_MAX_STEPS,
      inner_search: false,
      threat_weight: ROLLOUT_THREAT_WEIGHT,
      lethal: ROLLOUT_LETHAL,
      inner_hand_weight: 0.0,
      inner_combo_bias: 0.0,
      stop_at_foe_turn: false,
      cross_turns: 0,
      end_turn_no_apply: 0,
      opp_board_atk_penalty: None,
      evolve_bias: None,
      waste_penalty: None,
      evolve_normal_bias: 0.0,
      key_cards: Vec::new(),
      super_key_bias: 0.0,
      evolve_key_bias: 0.0,
      super_other_bias: 0.0,
      activate_bias: 0.0,
      activate_hot_bias: 0.0,
      activate_hot_cards: Vec::new(),
      siphon_bias: 0.0,
      siphon_cards: Vec::new(),
      haste_bias: 0.0,
      end_turn_bias: 0.0,
      end_turn_bias_per_atk: 0.0,
      combo_fired_bias: 0.0,
      combo_payoff_bias: 0.0,
      emblem_combo_bias: 0.0,
      combo_zero_skip: true,
      combo_gate_draw_wait: 0.0,
      combo_blank_penalty: 0.0,
      anathema_cards: Vec::new(),
      anathema_play_ana_bias: 0.0,
      anathema_evo_missing_bias: 0.0,
      anathema_play_ana_min_turn: 0,
      anathema_play_ana_min_turn_second: 0,
    }
  }
}

#[inline]
fn is_combo_gate_card(cid: &str) -> bool {
  matches!(cid, "10911110" | "10913110" | "10712110" | "10913310")
}

#[inline]
fn immediate_combo_gain(cid: &str) -> i32 {
  if cid == "10714110" {
    2
  } else {
    1
  }
}

pub fn combo_cross_bias(state: &GameState, action: &Action, dose: f64) -> f64 {
  if dose == 0.0 || action.action_type != "PLAY_CARD" {
    return 0.0;
  }
  let cid = action
    .hand_index
    .and_then(|hi| state.me.hand.as_deref().and_then(|h| h.get(hi)))
    .map(|c| c.card_id.as_ref())
    .or(action.card_id.as_deref())
    .unwrap_or("");
  if cid.is_empty() || !is_combo_gate_card(cid) {
    return 0.0;
  }
  let pre = state.me.counters.get("combo").copied().unwrap_or(0);
  if pre >= COMBO_GATE_MIN {
    return 0.0;
  }
  let after = pre + immediate_combo_gain(cid);
  if after >= COMBO_GATE_MIN {
    dose
  } else {
    0.0
  }
}

pub fn combo_fired_bias(state: &GameState, dose: f64) -> f64 {
  if dose == 0.0 {
    return 0.0;
  }
  let combo = state.me.counters.get("combo").copied().unwrap_or(0);
  if combo < COMBO_GATE_MIN {
    return 0.0;
  }
  let n = state
    .me
    .board
    .iter()
    .filter(|u| is_combo_gate_card(&u.card_id))
    .count();
  (n as f64) * dose
}

pub fn emblem_combo_bonus(state: &GameState, dose: f64) -> f64 {
  if dose == 0.0 {
    return 0.0;
  }
  let combo = state.me.counters.get("combo").copied().unwrap_or(0);
  if combo < COMBO_GATE_MIN {
    return 0.0;
  }
  let n = state
    .me
    .emblems
    .iter()
    .filter(|e| {
      matches!(
        e.grant_card_id.as_deref(),
        Some("10714110" | "10714120" | "10714112" | "10714122")
      )
    })
    .count();
  (n as f64) * dose
}

fn begin_my_next_turn_shallow(s: &mut GameState) {
  s.active_player = ActivePlayer::Me;
  s.turn += 2;
  s.me.resource = (s.me.resource + 1).min(10);
  if let Some(d) = s.me.deck_count.as_mut() {
    if *d > 0 {
      *d -= 1;
    } else {
      s.me.fatigue += 1;
      s.me.health -= s.me.fatigue;
    }
  }
  if !s.me.board.is_empty() {
    for u in s.me.board_mut().iter_mut() {
      u.has_attacked_this_turn = false;
      u.attacks_left = u.attacks_per_turn.max(1);
      if !u.can_attack {
        u.can_attack = true;
      }
    }
  }
  if s.me.hand.as_deref().is_some_and(|h| h.iter().any(|c| c.fused_this_turn)) {
    if let Some(hand) = s.me.hand_mut() {
      for c in hand {
        if c.fused_this_turn {
          Arc::make_mut(c).fused_this_turn = false;
        }
      }
    }
  }
}

pub fn rollout_to(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  eval_opts: &EvalOpts,
  r_opts: &RolloutOpts,
) -> (GameState, usize) {
  let default_w = Weights::default();
  let w = eval_opts.weights.as_ref().unwrap_or(&default_w);
  let mut cur = state.clone();
  let mut steps = 0_usize;
  let mut crossed = 0_usize;

  for _ in 0..r_opts.steps {
    if cur.me.health <= 0 || cur.opponent.health <= 0 {
      break;
    }
    if r_opts.stop_at_foe_turn && cur.active_player == ActivePlayer::Opponent {
      break;
    }
    let actions = enumerate_actions(&cur, ruleset, reg);
    if actions.is_empty() {
      break;
    }

    let mut best: Option<Action> = None;
    let mut best_score = f64::NEG_INFINITY;
    let mut best_next: Option<GameState> = None;

    for action in actions {
      let next = apply_action_locally(&cur, &action, ruleset, reg);
      let mut sc = score_action_gs(&cur, &action, &next, eval_opts, reg);
      if r_opts.inner_hand_weight != 0.0 {
        sc += (hand_value_gs(next.me.hand.as_deref().map(|v| v.as_slice()), w)
          - hand_value_gs(cur.me.hand.as_deref().map(|v| v.as_slice()), w))
          * r_opts.inner_hand_weight;
      }
      if r_opts.inner_combo_bias != 0.0 {
        sc += combo_cross_bias(&cur, &action, r_opts.inner_combo_bias);
      }
      if r_opts.inner_search && sc.abs() < r_opts.lethal {
        let swing = opponent_swing(&next);
        sc = if swing.lethal {
          sc - r_opts.lethal
        } else {
          sc - swing.gain * r_opts.threat_weight
        };
      }
      if sc > best_score {
        best_score = sc;
        best = Some(action);
        best_next = Some(next);
      }
    }

    let Some(best_act) = best else {
      break;
    };
    if best_act.action_type == "END_TURN" {
      if crossed >= r_opts.cross_turns {
        break;
      }
      let mut after = apply_action_locally(&cur, &best_act, ruleset, reg);
      begin_my_next_turn_shallow(&mut after);
      cur = after;
      crossed += 1;
      steps += 1;
      if cur.me.health <= 0 {
        break;
      }
      continue;
    }
    if let Some(bn) = best_next {
      cur = bn;
    }
    steps += 1;
  }

  (cur, steps)
}

fn combo_draw_gate_info_of(eff: Option<&Value>) -> Option<(i32, i32)> {
  let arr = eff
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("draw"))
    .and_then(|d| d.as_array())?;
  let mut max_min: Option<i32> = None;
  let mut count = 0_i32;
  for d in arr {
    let g = d.get("gate").and_then(|v| v.as_object());
    if let Some(gm) = g {
      if gm.get("src").and_then(|v| v.as_str()) == Some("counter")
        && gm.get("key").and_then(|v| v.as_str()) == Some("combo")
      {
        if let Some(mn) = gm.get("min").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
          let mni = mn as i32;
          max_min = Some(max_min.map_or(mni, |cur| cur.max(mni)));
          let dc = d
            .get("count")
            .and_then(|v| v.as_f64())
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(1.0) as i32;
          count += dc;
        }
      }
    }
  }
  max_min.map(|m| (m, count.max(1)))
}

#[inline]
fn has_resource_text(text: &str) -> bool {
  text.contains("抽取")
    || text.contains("加入手牌")
    || text.contains("加入自己的手牌")
    || text.contains("从牌组")
    || text.contains("从牌库")
    || text.contains("洗回")
}

#[inline]
fn side_trace_eq(a: &PlayerState, b: &PlayerState) -> bool {
  if a.health != b.health || a.max_resource != b.max_resource {
    return false;
  }
  if a.board.len() != b.board.len() || a.amulets.len() != b.amulets.len() {
    return false;
  }
  for (ua, ub) in a.board.iter().zip(b.board.iter()) {
    let ida = if !ua.uid.is_empty() { ua.uid.as_ref() } else { ua.card_id.as_ref() };
    let idb = if !ub.uid.is_empty() { ub.uid.as_ref() } else { ub.card_id.as_ref() };
    if ida != idb || ua.attack != ub.attack || ua.health != ub.health {
      return false;
    }
  }
  for (aa, ab) in a.amulets.iter().zip(b.amulets.iter()) {
    let ida = if !aa.uid.is_empty() { aa.uid.as_ref() } else { aa.card_id.as_ref() };
    let idb = if !ab.uid.is_empty() { ab.uid.as_ref() } else { ab.card_id.as_ref() };
    let ea = aa.counters_map().and_then(|m| m.get("earthSigil").copied()).unwrap_or(0);
    let eb = ab.counters_map().and_then(|m| m.get("earthSigil").copied()).unwrap_or(0);
    if ida != idb
      || aa.health != ab.health
      || aa.stack.unwrap_or(0) != ab.stack.unwrap_or(0)
      || ea != eb
    {
      return false;
    }
  }
  true
}

#[inline]
pub fn is_waste_play(
  state: &GameState,
  action: &Action,
  after: &GameState,
  reg: &CardRegistry,
) -> bool {
  let Some(hi) = action.hand_index else {
    return false;
  };
  let hand = state.me.hand_slice();
  let Some(hc) = hand.get(hi) else {
    return false;
  };
  let ctype = hc
    .card_type
    .or_else(|| reg.get_by_id(&hc.card_id).and_then(|sc| CardType::from_str_opt(&sc.card_type)));
  if ctype != Some(CardType::Spell) {
    return false;
  }
  if has_resource_text(&hc.text) {
    return false;
  }
  let hand_after = after.me.hand.as_deref().map_or(0, |h| h.len());
  if hand_after >= hand.len() {
    return false;
  }
  let has_sb_payoff = hand.iter().any(|c| {
    c.counters.get("spellboost").copied().unwrap_or(0) > 0 || c.text.contains("魔力增幅")
  });
  if has_sb_payoff {
    return false;
  }
  if !side_trace_eq(&state.me, &after.me) || !side_trace_eq(&state.opponent, &after.opponent) {
    return false;
  }
  true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RolloutDecision {
  pub actions: Vec<Action>,
  pub scores: Vec<f64>,
  pub best_index: usize,
  pub action: Option<Action>,
}

pub fn score_candidates_rollout(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  eval_opts: &EvalOpts,
  model: Option<&PhiModel>,
  lambda: f64,
  r_opts: &RolloutOpts,
) -> RolloutDecision {
  let actions = enumerate_actions(state, ruleset, reg);
  let mut scores = Vec::with_capacity(actions.len());
  let key_set: HashSet<&str> = r_opts.key_cards.iter().map(|s| s.as_str()).collect();
  let act_hot_set: HashSet<&str> = r_opts
    .activate_hot_cards
    .iter()
    .map(|s| s.as_str())
    .collect();
  let siphon_set: HashSet<&str> = r_opts.siphon_cards.iter().map(|s| s.as_str()).collect();
  let ana_set: HashSet<&str> = r_opts.anathema_cards.iter().map(|s| s.as_str()).collect();

  let opp_atk_w = r_opts
    .opp_board_atk_penalty
    .unwrap_or_else(|| eval_opts.weights.as_ref().map_or(0.0, |w| w.opp_board_atk_penalty));
  let evolve_bias = r_opts
    .evolve_bias
    .unwrap_or_else(|| eval_opts.weights.as_ref().map_or(0.0, |w| w.evolve_bias));
  let waste_penalty = r_opts
    .waste_penalty
    .unwrap_or_else(|| eval_opts.weights.as_ref().map_or(0.0, |w| w.waste_penalty));

  for action in &actions {
    let end_no_apply = r_opts.end_turn_no_apply != 0 && action.action_type == "END_TURN";
    let next = if end_no_apply {
      state.clone()
    } else {
      apply_action_locally(state, action, ruleset, reg)
    };
    let waste_hit = !end_no_apply
      && waste_penalty != 0.0
      && action.action_type == "PLAY_CARD"
      && is_waste_play(state, action, &next, reg);
    let (rolled_state, _steps) = if end_no_apply {
      (next, 0)
    } else {
      rollout_to(&next, ruleset, reg, eval_opts, r_opts)
    };

    let mut sc = base_leaf_value_gs(&rolled_state, eval_opts, model, lambda, reg);
    if sc.abs() < r_opts.lethal {
      let sw = opponent_swing(&rolled_state);
      sc = if sw.lethal {
        sc - r_opts.lethal
      } else {
        sc - sw.gain * r_opts.threat_weight
      };
    }

    if opp_atk_w != 0.0 && sc.abs() < r_opts.lethal {
      let oa: i32 = rolled_state
        .opponent
        .board
        .iter()
        .filter(|u| u.health > 0)
        .map(|u| u.attack)
        .sum();
      if oa > 0 {
        sc -= (oa as f64) * opp_atk_w;
      }
    }

    if r_opts.combo_payoff_bias != 0.0 && sc.abs() < r_opts.lethal {
      sc += combo_cross_bias(state, action, r_opts.combo_payoff_bias);
    }
    if r_opts.combo_fired_bias != 0.0 && sc.abs() < r_opts.lethal {
      sc += combo_fired_bias(&rolled_state, r_opts.combo_fired_bias);
    }
    if r_opts.emblem_combo_bias != 0.0 && sc.abs() < r_opts.lethal {
      sc += emblem_combo_bonus(&rolled_state, r_opts.emblem_combo_bias);
    }

    if !ana_set.is_empty() && sc.abs() < r_opts.lethal {
      let emb_cnt = state
        .me
        .emblems
        .iter()
        .filter(|e| !e.expired && e.grant_card_id.as_deref().is_some_and(|g| ana_set.contains(g)))
        .count();
      if (r_opts.anathema_play_ana_bias != 0.0 || r_opts.anathema_evo_missing_bias != 0.0)
        && emb_cnt == 0
      {
        let ana_min_turn = if state.my_seat == crate::core::state::Seat::Second
          && r_opts.anathema_play_ana_min_turn_second > 0
        {
          r_opts.anathema_play_ana_min_turn_second
        } else {
          r_opts.anathema_play_ana_min_turn
        };
        if r_opts.anathema_play_ana_bias != 0.0
          && action.action_type == "PLAY_CARD"
          && (ana_min_turn <= 0 || state.turn >= ana_min_turn)
        {
          let cid = action
            .hand_index
            .and_then(|hi| state.me.hand.as_deref().and_then(|h| h.get(hi)))
            .map(|c| c.card_id.as_ref())
            .or(action.card_id.as_deref())
            .unwrap_or("");
          if ana_set.contains(cid) {
            sc += r_opts.anathema_play_ana_bias;
          }
        }
        if r_opts.anathema_evo_missing_bias != 0.0 && action.action_type == "EVOLVE" {
          let cid = action
            .attacker_index
            .and_then(|ai| state.me.board.get(ai))
            .map(|u| u.card_id.as_ref())
            .unwrap_or("");
          if ana_set.contains(cid) {
            sc += r_opts.anathema_evo_missing_bias;
          }
        }
      }
    }

    if evolve_bias != 0.0 && action.action_type == "EVOLVE" {
      sc += evolve_bias;
    }
    if r_opts.evolve_normal_bias != 0.0
      && action.action_type == "EVOLVE"
      && action.mode.as_deref() != Some("super")
    {
      sc += r_opts.evolve_normal_bias;
    }
    if !key_set.is_empty()
      && action.action_type == "EVOLVE"
      && (r_opts.super_key_bias != 0.0 || r_opts.evolve_key_bias != 0.0)
    {
      if let Some(u) = action.attacker_index.and_then(|ai| state.me.board.get(ai)) {
        if key_set.contains(u.card_id.as_ref()) {
          if action.mode.as_deref() == Some("super") {
            sc += r_opts.super_key_bias;
          } else {
            sc += r_opts.evolve_key_bias;
          }
        }
      }
    }
    if r_opts.super_other_bias != 0.0
      && action.action_type == "EVOLVE"
      && action.mode.as_deref() == Some("super")
    {
      let cid = action
        .attacker_index
        .and_then(|ai| state.me.board.get(ai))
        .map(|u| u.card_id.as_ref())
        .unwrap_or("");
      if key_set.is_empty() || !key_set.contains(cid) {
        sc += r_opts.super_other_bias;
      }
    }

    if action.action_type == "ACTIVATE"
      && (r_opts.activate_bias != 0.0 || (r_opts.activate_hot_bias != 0.0 && !act_hot_set.is_empty()))
    {
      let hot = !act_hot_set.is_empty()
        && state
          .me
          .hand_slice()
          .iter()
          .any(|c| act_hot_set.contains(c.card_id.as_ref()));
      if hot {
        sc += r_opts.activate_bias + r_opts.activate_hot_bias;
      } else if r_opts.activate_bias != 0.0 {
        sc += r_opts.activate_bias;
      }
    }

    if (r_opts.siphon_bias != 0.0 || r_opts.haste_bias != 0.0)
      && !siphon_set.is_empty()
      && action.action_type == "PLAY_CARD"
      && sc.abs() < r_opts.lethal
    {
      if let Some(hc) = action
        .hand_index
        .and_then(|hi| state.me.hand.as_deref().and_then(|h| h.get(hi)))
      {
        if siphon_set.contains(hc.card_id.as_ref()) && hc.attack > 0 && hc.health > 0 {
          if hc.attack < hc.health {
            sc += r_opts.siphon_bias;
          } else if hc.attack > hc.health {
            sc += r_opts.haste_bias;
          }
        }
      }
    }

    if r_opts.end_turn_bias != 0.0 && action.action_type == "END_TURN" {
      sc += r_opts.end_turn_bias;
    }
    if r_opts.end_turn_bias_per_atk != 0.0 && action.action_type == "END_TURN" {
      let opp_atk: i32 = state.opponent.board.iter().map(|u| u.attack).sum();
      if opp_atk > 0 {
        sc += r_opts.end_turn_bias_per_atk * (opp_atk as f64);
      }
    }
    if waste_hit && sc.abs() < r_opts.lethal {
      sc -= waste_penalty;
    }

    if (r_opts.combo_zero_skip
      || r_opts.combo_gate_draw_wait != 0.0
      || r_opts.combo_blank_penalty != 0.0)
      && sc < r_opts.lethal * 0.5
      && action.action_type == "PLAY_CARD"
    {
      if let Some(hc) = action
        .hand_index
        .and_then(|hi| state.me.hand.as_deref().and_then(|h| h.get(hi)))
      {
        let eff = effects_of_card(hc, reg);
        let combo_spec = eff
          .and_then(|e| e.get("onPlay"))
          .and_then(|p| p.get("draw"))
          .and_then(|d| d.as_array())
          .is_some_and(|arr| {
            arr.iter().any(|d| {
              d.get("countSpec").is_some_and(|cs| {
                cs.get("counter")
                  .or_else(|| cs.get("ref"))
                  .and_then(|v| v.as_str())
                  == Some("combo")
              })
            })
          });
        if combo_spec {
          let combo_now = state.me.counters.get("combo").copied().unwrap_or(0);
          if r_opts.combo_zero_skip && combo_now <= 0 {
            sc -= r_opts.lethal * 0.9;
          }
        }
        if r_opts.combo_gate_draw_wait != 0.0 || r_opts.combo_blank_penalty != 0.0 {
          if let Some((gate_min, _cnt)) = combo_draw_gate_info_of(eff) {
            let combo_pre = state.me.counters.get("combo").copied().unwrap_or(0);
            let miss_draw = gate_min - combo_pre - 1;
            if miss_draw > 0 {
              let pp_now = state.me.resource;
              let hi_now = action.hand_index.unwrap_or(usize::MAX);
              let hand_now = state.me.hand_slice();
              let mut costs_now: Vec<i32> = hand_now
                .iter()
                .enumerate()
                .filter(|&(idx, c)| idx != hi_now && c.cost >= 0 && c.cost <= pp_now)
                .map(|(_, c)| c.cost)
                .collect();
              costs_now.sort_unstable();
              let mut spent = hc.cost;
              let mut fill_now = 0_i32;
              for c in costs_now {
                if spent + c > pp_now {
                  break;
                }
                spent += c;
                fill_now += 1;
              }
              if fill_now >= miss_draw {
                sc -= r_opts.combo_gate_draw_wait;
              } else if r_opts.combo_blank_penalty != 0.0 {
                sc -= r_opts.combo_blank_penalty;
              }
            }
          }
        }
      }
    }

    scores.push(sc);
  }

  let _ = effects_of_unit;
  let mut best_index = if scores.is_empty() {
    0
  } else {
    argmax_index(&scores)
  };
  // 面临敌方场面致死威胁且仍有可打/可攻/可进化动作时，严禁被 END_TURN 静态估值倒挂误选为直接挂机
  if actions
    .get(best_index)
    .is_some_and(|a| a.action_type == "END_TURN")
  {
    let non_end_best = actions
      .iter()
      .enumerate()
      .filter(|(_, a)| a.action_type != "END_TURN")
      .max_by(|(ia, _), (ib, _)| scores[*ia].total_cmp(&scores[*ib]))
      .map(|(i, _)| i);
    if let Some(alt_idx) = non_end_best {
      let foe_atk: i32 = state
        .opponent
        .board
        .iter()
        .filter(|u| u.health > 0)
        .map(|u| u.attack.max(0))
        .sum();
      let under_lethal =
        opponent_swing(state).lethal || (state.me.health > 0 && foe_atk >= state.me.health);
      let has_action = actions.iter().any(|a| {
        matches!(
          a.action_type.as_ref(),
          "PLAY_CARD" | "ATTACK" | "EVOLVE" | "SUPER_EVOLVE" | "ACTIVATE"
        )
      });
      if under_lethal && has_action {
        best_index = alt_idx;
      }
    }
  }
  let action = actions.get(best_index).cloned();

  RolloutDecision {
    actions,
    scores,
    best_index,
    action,
  }
}

pub fn decide_rollout(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  eval_opts: &EvalOpts,
  model: Option<&PhiModel>,
  lambda: f64,
  r_opts: &RolloutOpts,
) -> RolloutDecision {
  score_candidates_rollout(state, ruleset, reg, eval_opts, model, lambda, r_opts)
}
