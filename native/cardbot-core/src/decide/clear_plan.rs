use crate::core::effects::effects_for;
use crate::core::legality::{apply_action_locally, can_hit_leader, leader_face_damage};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{grant_flags, Action, CardType, GameState, Unit};
use crate::core::states::leader_damage_up_of;
use crate::decide::combo_gate::combo_need_of;
use crate::decide::heuristic::EvalOpts;
use crate::decide::turn_ends::{enumerate_turn_ends, PerFirstEntry, TieBreak, TurnEndsOpts};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEER_KING_ID: &str = "10714120";
pub const CLEAR_PLAN_COMBO_GATE_MIN: i32 = 3;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ClearPlanConfig {
  pub gate_penalty: f64,
  pub combo_surplus_bonus: f64,
  pub fired_bonus: f64,
  pub blank_play_penalty: f64,
  pub clear_bonus: f64,
  pub foe_atk_weight: f64,
  pub trash_weight: f64,
  pub half_clear_penalty: f64,
  pub kit_waste_weight: f64,
  pub card_penalty: f64,
  pub pp_waste_weight: f64,
  pub deer_super_bonus: f64,
  pub deer_super_waste: f64,
  pub my_atk_weight: f64,
  pub face_weight: f64,
  pub lethal_mode: i32,
  pub lethal_margin: i32,
  pub lethal_win_bonus: f64,
  pub lethal_face_weight: f64,
  pub node_cap: usize,
  pub per_first: i32,
}

impl Default for ClearPlanConfig {
  fn default() -> Self {
    Self {
      gate_penalty: 100.0,
      combo_surplus_bonus: 0.0,
      fired_bonus: 100.0,
      blank_play_penalty: 200.0,
      clear_bonus: 500.0,
      foe_atk_weight: 45.0,
      trash_weight: 0.35,
      half_clear_penalty: 12.0,
      kit_waste_weight: 45.0,
      card_penalty: 7.0,
      pp_waste_weight: 0.0,
      deer_super_bonus: 45.0,
      deer_super_waste: 100.0,
      my_atk_weight: 10.0,
      face_weight: 8.0,
      lethal_mode: 0,
      lethal_margin: 0,
      lethal_win_bonus: 0.0,
      lethal_face_weight: 0.0,
      node_cap: 20000,
      per_first: 1,
    }
  }
}

#[inline]
fn unit_threat_atk(u: &Unit, trash_weight: f64) -> f64 {
  if u.attack <= 0 {
    return 0.0;
  }
  let atk = u.attack as f64;
  let scary = u
    .keywords
    .iter()
    .any(|k| matches!(k.as_str(), "毁灭" | "必杀" | "剧毒" | "吸血" | "守护"));
  if atk <= 1.0 && !scary {
    atk * trash_weight
  } else {
    atk
  }
}

#[inline]
pub fn foe_threat_atk(board: &[Unit], trash_weight: f64) -> f64 {
  board.iter().map(|u| unit_threat_atk(u, trash_weight)).sum()
}

pub fn deer_turn_end_kill(board: &[Unit], dmg: i32, trash_weight: f64) -> f64 {
  let mut units: Vec<(i32, f64)> = board
    .iter()
    .filter(|u| u.health > 0 && u.attack > 0)
    .map(|u| (u.health.max(1), unit_threat_atk(u, trash_weight)))
    .collect();
  units.sort_by_key(|(hp, _)| *hp);
  let mut left = dmg;
  let mut killed = 0.0;
  for (hp, w) in units {
    if left < hp {
      continue;
    }
    left -= hp;
    killed += w;
  }
  killed
}

fn card_kit_prices(eff: Option<&Value>) -> (f64, f64) {
  let mut targeted = 0.0_f64;
  let mut area = 0.0_f64;
  fn walk(val: &Value, targeted: &mut f64, area: &mut f64) {
    match val {
      Value::Array(arr) => {
        for v in arr {
          walk(v, targeted, area);
        }
      }
      Value::Object(m) => {
        for (k, v) in m {
          if k == "destroy" {
            *targeted = targeted.max(5.0);
          } else if k == "damage" {
            if let Some(arr) = v.as_array() {
              for d in arr {
                let to = d.get("to").and_then(|x| x.as_str()).unwrap_or("");
                if to == "enemyFollowerAll" {
                  let dist = d.get("distribute").and_then(|x| x.as_bool()) == Some(true);
                  *area = area.max(if dist { 0.5 } else { 1.0 });
                } else if to.starts_with("enemy") || to.starts_with("ENEMY") {
                  *targeted = targeted.max(2.0);
                }
              }
            }
          } else if k == "buff" {
            if let Some(arr) = v.as_array() {
              for b in arr {
                let neg = b
                  .get("deltaHealthSpec")
                  .and_then(|s| s.get("negate"))
                  .and_then(|x| x.as_bool())
                  == Some(true);
                let to = b.get("to").and_then(|x| x.as_str()).unwrap_or("");
                if neg && (to.starts_with("enemy") || to.starts_with("ENEMY")) {
                  *targeted = targeted.max(4.0);
                }
              }
            }
          }
          walk(v, targeted, area);
        }
      }
      _ => {}
    }
  }
  if let Some(e) = eff {
    walk(e, &mut targeted, &mut area);
  }
  (targeted, area)
}

pub fn kit_price_of_action(action: &Action, state: &GameState, reg: &CardRegistry) -> f64 {
  match action.action_type.as_ref() {
    "PLAY_CARD" => {
      let Some(cid) = action.card_id.as_deref() else {
        return 0.0;
      };
      let (targeted, area) = card_kit_prices(effects_for(cid, reg));
      if action.target_index.is_some() {
        targeted
      } else {
        area
      }
    }
    "ATTACK" => {
      if action.target_kind.as_deref() != Some("UNIT") {
        return 0.0;
      }
      if let Some(u) = action.attacker_index.and_then(|i| state.me.board.get(i)) {
        let bane = u
          .keywords
          .iter()
          .any(|k| matches!(k.as_str(), "毁灭" | "必杀" | "剧毒"));
        if bane {
          return 5.0;
        }
        if u.super_evolved {
          return 2.0;
        }
      }
      1.0
    }
    _ => 0.0,
  }
}

pub fn max_lethal_upper(state: &GameState, reg: &CardRegistry) -> i32 {
  if state.opponent.health <= 0 {
    return 0;
  }
  let me = &state.me;
  let dmg_up = leader_damage_up_of(me).max(0);
  let board_face_base = leader_face_damage(state);
  let attackers = if board_face_base > 0 {
    me.board
      .iter()
      .filter(|u| u.health > 0 && can_hit_leader(u))
      .count() as i32
  } else {
    0
  };
  let evolve_quota = if !me.evolved_this_turn && (me.ep_remaining > 0 || me.sep_remaining > 0) {
    1
  } else {
    0
  };
  let mut evolve_face = 0_i32;
  if attackers > 0 && evolve_quota > 0 {
    let evolvable = me
      .board
      .iter()
      .any(|u| u.health > 0 && can_hit_leader(u) && !u.evolved);
    if evolvable {
      evolve_face = if me.sep_remaining > 0 { 3 } else { 2 };
    }
  }
  let damage_up_face = dmg_up * attackers;
  let pp = me.resource.max(0);
  let hand = me.hand_slice();
  let mut items: Vec<(usize, i32)> = Vec::new();
  let mut hand_attackers: Vec<usize> = Vec::new();
  for c in hand {
    let cost = c.cost.max(0);
    if cost > pp {
      continue;
    }
    let mut dmg = 0_i32;
    let mut is_att = false;
    if matches!(c.card_type, Some(CardType::Follower)) {
      let atk = c.attack.max(0);
      let storm = c
        .keywords
        .iter()
        .any(|k| k.contains("疾驰") || k.to_ascii_lowercase().contains("storm") || k.contains("canHitLeader"));
      if atk > 0 && storm {
        dmg = atk + dmg_up;
        is_att = true;
      }
    } else if let Some(on_play_dmg) = effects_for(&c.card_id, reg)
      .and_then(|e| e.get("onPlay"))
      .and_then(|p| p.get("damage"))
      .and_then(|d| d.as_array())
    {
      for d in on_play_dmg {
        let to = d.get("to").and_then(|v| v.as_str()).unwrap_or("");
        if !matches!(
          to,
          "enemyLeader" | "bothLeader" | "lowestLeader" | "enemyTargetRandom"
        ) {
          continue;
        }
        let amt = d.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if amt <= 0.0 || !amt.is_finite() {
          continue;
        }
        let cnt = d
          .get("count")
          .and_then(|v| v.as_f64())
          .filter(|f| f.is_finite() && *f > 0.0)
          .unwrap_or(1.0);
        dmg += (amt * cnt) as i32;
      }
    }
    if dmg > 0 {
      if is_att {
        hand_attackers.push(items.len());
      }
      items.push((cost as usize, dmg));
    }
  }
  if evolve_face == 0 && !hand_attackers.is_empty() && evolve_quota > 0 {
    let bonus = if me.sep_remaining > 0 { 3 } else { 2 };
    let mut best: Option<usize> = None;
    for idx in hand_attackers {
      if best.is_none_or(|b| items[idx].1 > items[b].1) {
        best = Some(idx);
      }
    }
    if let Some(b) = best {
      items[b].1 += bonus;
    }
  }
  let cap = pp as usize;
  let hand_face = if cap > 0 && !items.is_empty() {
    let mut dp = vec![0_i32; cap + 1];
    for &(cost, dmg) in &items {
      for c in (cost..=cap).rev() {
        let v = dp[c - cost] + dmg;
        if v > dp[c] {
          dp[c] = v;
        }
      }
    }
    dp[cap]
  } else {
    0
  };
  board_face_base + damage_up_face + evolve_face + hand_face
}

#[derive(Debug, Clone)]
pub struct ClearPlanCtx {
  pub start_combo: i32,
  pub start_foe_hp: i32,
  pub start_foe_atk_w: f64,
  pub had_emblem: bool,
  pub gate: i32,
  pub lethal_window: bool,
  pub cfg: ClearPlanConfig,
}

pub fn clear_plan_value(leaf: &GameState, ctx: &ClearPlanCtx) -> f64 {
  let cfg = &ctx.cfg;
  let me = &leaf.me;
  let foe = &leaf.opponent;
  let combo = me.counters.get("combo").copied().unwrap_or(0);
  let cards_used = (combo - ctx.start_combo).max(0);

  let gate_short = (ctx.gate - combo).max(0);
  let mut score = -(gate_short as f64) * cfg.gate_penalty;
  if cfg.combo_surplus_bonus != 0.0 && ctx.gate > 0 && combo >= ctx.gate {
    score += ((combo - ctx.gate).min(2) as f64) * cfg.combo_surplus_bonus;
  }

  let foe_units = foe.board.iter().filter(|u| u.health > 0).count();
  let foe_atk_w = foe_threat_atk(&foe.board, cfg.trash_weight);
  let deer_end_dmg = me
    .board
    .iter()
    .find(|u| u.card_id.as_ref() == DEER_KING_ID)
    .map_or(0, |u| u.attack);
  let deer_kill_w = if deer_end_dmg > 0 {
    deer_turn_end_kill(&foe.board, deer_end_dmg, cfg.trash_weight)
  } else {
    0.0
  };
  let eff_foe_atk_w = (foe_atk_w - deer_kill_w).max(0.0);
  let raw_foe_atk_w: i32 = foe.board.iter().map(|u| u.attack).sum();

  if eff_foe_atk_w <= 0.0 {
    score += cfg.clear_bonus;
  } else {
    score -= eff_foe_atk_w * cfg.foe_atk_weight;
    if ctx.start_foe_atk_w > 0.0
      && raw_foe_atk_w > 0
      && (raw_foe_atk_w as f64) < ctx.start_foe_atk_w
    {
      score -= cfg.half_clear_penalty;
    }
  }
  if foe_units == 0 {
    score += cfg.clear_bonus * 0.2;
  }

  score -= (cards_used as f64) * cfg.card_penalty;
  if cfg.pp_waste_weight != 0.0 {
    score -= (me.resource.max(0) as f64) * cfg.pp_waste_weight;
  }

  let super_deer = me
    .board
    .iter()
    .any(|u| u.card_id.as_ref() == DEER_KING_ID && u.super_evolved);
  if super_deer {
    score += if ctx.had_emblem {
      -cfg.deer_super_waste
    } else {
      cfg.deer_super_bonus
    };
  }

  let my_atk: i32 = me.board.iter().map(|u| u.attack).sum();
  score += (my_atk as f64) * cfg.my_atk_weight;
  let face_dmg = (ctx.start_foe_hp - foe.health).max(0);
  score += (face_dmg as f64) * cfg.face_weight;

  if ctx.lethal_window {
    if foe.health <= 0 {
      score += cfg.lethal_win_bonus;
    } else if cfg.lethal_face_weight != 0.0 {
      score += (face_dmg as f64) * cfg.lethal_face_weight;
    }
  }

  score
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearPlanResult {
  pub index: Option<usize>,
  pub value: f64,
  pub raw_value: f64,
  pub kit_waste: f64,
  pub moves: Vec<Action>,
  pub order_bad: usize,
  pub order_fired: usize,
  pub nodes: usize,
  pub ends: usize,
  pub exact: bool,
}

pub fn check_combo_order(
  start: &GameState,
  moves: &[Action],
  default_gate: i32,
  reg: &CardRegistry,
) -> (usize, usize) {
  let mut combo = start.me.counters.get("combo").copied().unwrap_or(0);
  let mut bad = 0_usize;
  let mut fired = 0_usize;
  for a in moves {
    if a.action_type != "PLAY_CARD" {
      continue;
    }
    combo += 1;
    let gate = a
      .card_id
      .as_deref()
      .and_then(|cid| combo_need_of(cid, reg, false))
      .unwrap_or(default_gate);
    if gate > 0 {
      if combo >= gate {
        fired += 1;
      } else {
        bad += 1;
      }
    }
  }
  (bad, fired)
}

pub fn plan_clear(
  start: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  cfg: &ClearPlanConfig,
  gate: i32,
) -> ClearPlanResult {
  let start_combo = start.me.counters.get("combo").copied().unwrap_or(0);
  let start_foe_hp = start.opponent.health;
  let start_foe_atk_w: i32 = start.opponent.board.iter().map(|u| u.attack).sum();
  let had_emblem = start
    .me
    .emblems
    .iter()
    .any(|e| e.grant_card_id.as_deref() == Some(DEER_KING_ID));
  let lethal_window = if cfg.lethal_mode != 0 && start_foe_hp > 0 {
    max_lethal_upper(start, reg) >= start_foe_hp - cfg.lethal_margin.max(0)
  } else {
    false
  };

  let ctx = ClearPlanCtx {
    start_combo,
    start_foe_hp,
    start_foe_atk_w: start_foe_atk_w as f64,
    had_emblem,
    gate,
    lethal_window,
    cfg: cfg.clone(),
  };

  let leaf_fn = |s: &GameState, _path: &[Action]| clear_plan_value(s, &ctx);
  let te_opts = TurnEndsOpts {
    node_cap: cfg.node_cap,
    prune: 1,
    dedupe: 1,
    draw_cap: 2,
    threat_weight: 0.0,
    per_first: cfg.per_first,
    tie_break: TieBreak::First,
    ..Default::default()
  };

  let res = enumerate_turn_ends(
    start,
    ruleset,
    reg,
    &EvalOpts::default(),
    None,
    0.0,
    &Default::default(),
    &te_opts,
    Some(&leaf_fn),
  );

  let mut best: Option<(Option<usize>, f64, f64, f64, usize, usize, usize, Vec<Action>)> = None;
  for PerFirstEntry {
    first_index,
    v,
    depth,
    moves,
  } in &res.per_first
  {
    let (bad, fired) = check_combo_order(start, moves, ctx.gate, reg);
    let mut waste = 0.0_f64;
    if cfg.kit_waste_weight != 0.0 && !moves.is_empty() {
      let mut s = start.clone();
      let mut prev = foe_threat_atk(&s.opponent.board, cfg.trash_weight);
      for a in moves {
        let price = kit_price_of_action(a, &s, reg);
        s = apply_action_locally(&s, a, ruleset, reg);
        let now = foe_threat_atk(&s.opponent.board, cfg.trash_weight);
        let d = (prev - now).max(0.0);
        if price > 0.0 {
          waste += (price - d).max(0.0);
        }
        prev = now;
      }
    }
    let v2 = v
      + (fired as f64) * cfg.fired_bonus
      - (bad as f64) * cfg.blank_play_penalty
      - waste * cfg.kit_waste_weight;
    let cand_idx = if *first_index >= 0 {
      Some(*first_index as usize)
    } else {
      None
    };
    let better = match &best {
      None => true,
      Some((_, _, b_v2, _, _, _, b_depth, _)) => {
        v2 > *b_v2 || (v2 == *b_v2 && *depth > *b_depth)
      }
    };
    if better {
      best = Some((cand_idx, *v, v2, waste, bad, fired, *depth, moves.clone()));
    }
  }

  let _ = grant_flags::GUARD;
  if let Some((index, raw_value, value, kit_waste, order_bad, order_fired, _, moves)) = best {
    ClearPlanResult {
      index,
      value,
      raw_value,
      kit_waste,
      moves,
      order_bad,
      order_fired,
      nodes: res.nodes,
      ends: res.ends,
      exact: res.exact,
    }
  } else {
    ClearPlanResult {
      index: res.index,
      value: res.value,
      raw_value: res.value,
      kit_waste: 0.0,
      moves: res.moves,
      order_bad: 0,
      order_fired: 0,
      nodes: res.nodes,
      ends: res.ends,
      exact: res.exact,
    }
  }
}
