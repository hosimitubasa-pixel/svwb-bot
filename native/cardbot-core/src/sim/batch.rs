use crate::core::legality::{apply_action_locally, enumerate_actions};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, GameState, Seat};
use crate::decide::heuristic::{position_value_gs, EvalOpts};
use crate::decide::phi_learned::PhiModel;
use crate::decide::phi_vector::{phi_vector_gs, PHI_VECTOR_DIM, PHI_VECTOR_NAMES};
use crate::decide::turn_ends::enumerate_turn_ends;
use crate::sim::decider::{
  end_turn_action, CompiledDecider, DeciderArm, DeciderSpec, ForkDecider, RustDecider,
};
use crate::sim::mock_game::{DeckSpec, MockGame, MulliganSpec, Side};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::sync::Arc;

#[inline]
pub fn parse_seat(s: &str) -> Seat {
  if s == "second" {
    Seat::Second
  } else {
    Seat::First
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EvalMatchTask {
  pub game_idx: usize,
  pub opp_index: usize,
  pub opp_id: Option<String>,
  pub seed: u32,
  pub seat: String,
}

impl Default for EvalMatchTask {
  fn default() -> Self {
    Self {
      game_idx: 0,
      opp_index: 0,
      opp_id: None,
      seed: 1,
      seat: "first".to_string(),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalMatchesBatchRequest {
  pub my_deck: DeckSpec,
  pub my_decider: DeciderSpec,
  pub opp_decks: Vec<DeckSpec>,
  pub opp_deciders: Vec<DeciderSpec>,
  #[serde(default)]
  pub opp_mulligans: Option<Vec<Option<MulliganSpec>>>,
  #[serde(default)]
  pub mulligan: Option<MulliganSpec>,
  #[serde(default = "default_max_turns")]
  pub max_turns: i32,
  #[serde(default = "default_true")]
  pub collect_cards: bool,
  #[serde(default)]
  pub capture_decisions: bool,
  pub tasks: Vec<EvalMatchTask>,
}

fn default_max_turns() -> i32 {
  45
}

fn default_true() -> bool {
  true
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalMatchResult {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub decisions: Option<Vec<serde_json::Value>>,
  pub game_idx: usize,
  pub opp_index: usize,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub opp_id: Option<String>,
  pub seat: String,
  pub winner: String,
  pub turns: i32,
  pub me_hp: i32,
  pub opp_hp: i32,
  pub hp_diff: i32,
  pub rejects: i32,
  pub decider_errors: i32,
  pub brick_t12: bool,
  pub brick_t13: bool,
  pub opening_ids: Vec<String>,
  pub drawn_ids: Vec<String>,
  pub played_ids: Vec<String>,
  pub decision_ns: Vec<u64>,
}

#[allow(clippy::too_many_arguments)]
pub fn run_single_match(
  my_deck: &DeckSpec,
  opp_deck: &DeckSpec,
  my_cfg: &CompiledDecider,
  opp_cfg: &CompiledDecider,
  seed: u32,
  seat_str: &str,
  max_turns: i32,
  mulligan: Option<&MulliganSpec>,
  opp_mulligan: Option<&MulliganSpec>,
  collect_cards: bool,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> (String, i32, i32, i32, i32, i32, i32, bool, bool, Vec<String>, Vec<String>, Vec<String>, Vec<u64>) {
  let seat = parse_seat(seat_str);
  let mut opp_dec = RustDecider::new(opp_cfg);
  let mut my_dec = RustDecider::new(my_cfg);
  let mut decision_ns=Vec::<u64>::new();
  let mut game = MockGame::new_with_both_mulligans(
    my_deck,
    opp_deck,
    seed,
    seat,
    max_turns,
    mulligan,
    opp_mulligan,
    Some(&mut opp_dec),
    ruleset,
    reg,
  );

  let mut opening_set = if collect_cards {
    Some(HashSet::<String>::new())
  } else {
    None
  };
  let mut drawn_set = if collect_cards {
    Some(HashSet::<String>::new())
  } else {
    None
  };
  let mut played_set = if collect_cards {
    Some(HashSet::<String>::new())
  } else {
    None
  };

  let mut my_turns: i32 = 0;
  let mut played_t12 = false;
  let mut played_t13 = false;
  let mut my_rejects: i32 = 0;

  while !game.is_over() {
    my_turns += 1;
    for step in 0..30_usize {
      if game.is_over() {
        break;
      }
      let st = game.project_state(Side::Me, ruleset);
      if collect_cards {
        let open_s = opening_set.as_mut().expect("open_s");
        let draw_s = drawn_set.as_mut().expect("draw_s");
        for hc in st.me.hand_slice() {
          if hc.card_id.is_empty() {
            continue;
          }
          if my_turns == 1 && step == 0 {
            open_s.insert(hc.card_id.to_string());
          }
          draw_s.insert(hc.card_id.to_string());
        }
      }

      let start=std::time::Instant::now();
      let act = my_dec.decide(&st, ruleset, reg);
      decision_ns.push(start.elapsed().as_nanos() as u64);
      let is_end = act.action_type == "END_TURN";
      let is_play = act.action_type == "PLAY_CARD";
      let cid_opt = act.card_id.as_ref().map(|s| s.to_string());

      let trace_idx = if my_cfg.te_opts.key_card_top_k > 0 {
        super::mock_game::DECISIONS.with(|slot| slot.borrow().as_ref().map(Vec::len))
      } else { None };
      let r = game.do_me_action(&act, Some(&mut opp_dec), ruleset, reg);
      if let Some(idx) = trace_idx {
        let forecast = crate::decide::forecast::forecast(
          &st.opponent, ruleset, reg, my_cfg.te_opts.key_card_top_k,
        );
        super::mock_game::DECISIONS.with(|slot| {
          if let Some(d) = slot.borrow_mut().as_mut().and_then(|rows| rows.get_mut(idx)) {
            d["keyForecast"] = serde_json::json!(forecast);
          }
        });
      }
      if !r.ok {
        my_rejects += 1;
        let _ = game.do_me_action(&end_turn_action(), Some(&mut opp_dec), ruleset, reg);
        break;
      }
      if is_play {
        if let Some(ref mut ps) = played_set {
          if let Some(cid) = cid_opt {
            if !cid.is_empty() {
              ps.insert(cid);
            }
          }
        }
        if my_turns <= 2 {
          played_t12 = true;
        }
        if my_turns <= 3 {
          played_t13 = true;
        }
      }
      if is_end {
        break;
      }
    }
    if my_turns >= max_turns + 2 {
      break;
    }
  }

  let winner = game
    .over
    .as_ref()
    .map(|o| o.winner.clone())
    .unwrap_or_else(|| "draw".to_string());
  let me_turns_done = game.turn_by_side[0];
  let me_hp = game.sides[0].health;
  let opp_hp = game.sides[1].health;
  let hp_diff = me_hp - opp_hp;
  let rejects = game.me_rejects + game.opponent_rejects + my_rejects;
  let decider_errors = game.decider_errors;
  let brick_t12 = me_turns_done >= 2 && !played_t12;
  let brick_t13 = me_turns_done >= 3 && !played_t13;

  let mut opening_ids: Vec<String> = opening_set.map(|s| s.into_iter().collect()).unwrap_or_default();
  let mut drawn_ids: Vec<String> = drawn_set.map(|s| s.into_iter().collect()).unwrap_or_default();
  let mut played_ids: Vec<String> = played_set.map(|s| s.into_iter().collect()).unwrap_or_default();
  opening_ids.sort();
  drawn_ids.sort();
  played_ids.sort();

  (
    winner,
    me_turns_done,
    me_hp,
    opp_hp,
    hp_diff,
    rejects,
    decider_errors,
    brick_t12,
    brick_t13,
    opening_ids,
    drawn_ids,
    played_ids,
    decision_ns,
  )
}

pub fn run_eval_matches_batch(
  req: &EvalMatchesBatchRequest,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  models: &HashMap<String, Arc<PhiModel>>,
) -> Result<Vec<EvalMatchResult>, String> {
  if req.opp_decks.len() != req.opp_deciders.len() {
    return Err(format!(
      "oppDecks({}) 与 oppDeciders({}) 长度不一致",
      req.opp_decks.len(),
      req.opp_deciders.len()
    ));
  }
  let my_cfg = CompiledDecider::from_spec(&req.my_decider, models)?;
  let mut opp_cfgs = Vec::with_capacity(req.opp_deciders.len());
  for spec in &req.opp_deciders {
    opp_cfgs.push(CompiledDecider::from_spec(spec, models)?);
  }
  for t in &req.tasks {
    if t.opp_index >= req.opp_decks.len() {
      return Err(format!(
        "任务 {} oppIndex {} 越界（共 {} 组）",
        t.game_idx,
        t.opp_index,
        req.opp_decks.len()
      ));
    }
  }

  let mull_ref = req.mulligan.as_ref();
  let mut results: Vec<EvalMatchResult> = req
    .tasks
    .par_iter()
    .map(|t| {
      if req.capture_decisions {
        super::mock_game::DECISIONS.with(|slot| slot.replace(Some(Vec::new())));
      }
      let opp_mull_ref = req
        .opp_mulligans
        .as_ref()
        .and_then(|v| v.get(t.opp_index))
        .and_then(|m| m.as_ref());
      let (
        winner,
        turns,
        me_hp,
        opp_hp,
        hp_diff,
        rejects,
        decider_errors,
        brick_t12,
        brick_t13,
        opening_ids,
        drawn_ids,
        played_ids,
    decision_ns,
      ) = run_single_match(
        &req.my_deck,
        &req.opp_decks[t.opp_index],
        &my_cfg,
        &opp_cfgs[t.opp_index],
        t.seed,
        &t.seat,
        req.max_turns,
        mull_ref,
        opp_mull_ref,
        req.collect_cards,
        ruleset,
        reg,
      );
      EvalMatchResult {
        decisions: super::mock_game::DECISIONS.with(|slot| slot.take()),
        game_idx: t.game_idx,
        opp_index: t.opp_index,
        opp_id: t.opp_id.clone(),
        seat: t.seat.clone(),
        winner,
        turns,
        me_hp,
        opp_hp,
        hp_diff,
        rejects,
        decider_errors,
        brick_t12,
        brick_t13,
        opening_ids,
        drawn_ids,
        played_ids,
    decision_ns,
      }
    })
    .collect();

  results.sort_by_key(|r| r.game_idx);
  Ok(results)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PairMatchTask {
  pub match_idx: usize,
  pub a_idx: usize,
  pub b_idx: usize,
  pub seed: u32,
  pub seat: String,
}

impl Default for PairMatchTask {
  fn default() -> Self {
    Self {
      match_idx: 0,
      a_idx: 0,
      b_idx: 0,
      seed: 1,
      seat: "first".to_string(),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairMatchesBatchRequest {
  pub roster_decks: Vec<DeckSpec>,
  pub a_deciders: Vec<DeciderSpec>,
  pub b_deciders: Vec<DeciderSpec>,
  #[serde(default)]
  pub roster_mulligans: Option<Vec<Option<MulliganSpec>>>,
  #[serde(default = "default_max_turns")]
  pub max_turns: i32,
  pub tasks: Vec<PairMatchTask>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairMatchResult {
  pub match_idx: usize,
  pub a_idx: usize,
  pub b_idx: usize,
  pub seat: String,
  pub winner: String,
  pub turns: i32,
  pub me_hp: i32,
  pub opp_hp: i32,
  pub hp_diff: i32,
  pub rejects: i32,
  pub decider_errors: i32,
  pub brick_t12: bool,
  pub brick_t13: bool,
}

pub fn run_pair_matches_batch(
  req: &PairMatchesBatchRequest,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  models: &HashMap<String, Arc<PhiModel>>,
) -> Result<Vec<PairMatchResult>, String> {
  if req.roster_decks.len() != req.a_deciders.len() || req.roster_decks.len() != req.b_deciders.len() {
    return Err(format!(
      "rosterDecks({}), aDeciders({}), bDeciders({}) 长度不一致",
      req.roster_decks.len(),
      req.a_deciders.len(),
      req.b_deciders.len()
    ));
  }
  let mut a_cfgs = Vec::with_capacity(req.a_deciders.len());
  for s in &req.a_deciders {
    a_cfgs.push(CompiledDecider::from_spec(s, models)?);
  }
  let mut b_cfgs = Vec::with_capacity(req.b_deciders.len());
  for s in &req.b_deciders {
    b_cfgs.push(CompiledDecider::from_spec(s, models)?);
  }
  for t in &req.tasks {
    if t.a_idx >= req.roster_decks.len() || t.b_idx >= req.roster_decks.len() {
      return Err(format!(
        "pair match {} 索引越界: aIdx={} bIdx={} (len={})",
        t.match_idx,
        t.a_idx,
        t.b_idx,
        req.roster_decks.len()
      ));
    }
  }

  let mull_slice = req.roster_mulligans.as_deref();
  let mut results: Vec<PairMatchResult> = req
    .tasks
    .par_iter()
    .map(|t| {
      let a_mull = mull_slice.and_then(|v| v.get(t.a_idx)).and_then(|m| m.as_ref());
      let b_mull = mull_slice.and_then(|v| v.get(t.b_idx)).and_then(|m| m.as_ref());
      let (
        winner,
        turns,
        me_hp,
        opp_hp,
        hp_diff,
        rejects,
        decider_errors,
        brick_t12,
        brick_t13,
        _,
        _,
        _,
        _,
      ) = run_single_match(
        &req.roster_decks[t.a_idx],
        &req.roster_decks[t.b_idx],
        &a_cfgs[t.a_idx],
        &b_cfgs[t.b_idx],
        t.seed,
        &t.seat,
        req.max_turns,
        a_mull,
        b_mull,
        false,
        ruleset,
        reg,
      );
      PairMatchResult {
        match_idx: t.match_idx,
        a_idx: t.a_idx,
        b_idx: t.b_idx,
        seat: t.seat.clone(),
        winner,
        turns,
        me_hp,
        opp_hp,
        hp_diff,
        rejects,
        decider_errors,
        brick_t12,
        brick_t13,
      }
    })
    .collect();

  results.sort_by_key(|r| r.match_idx);
  Ok(results)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarvestCounterfactualRequest {
  #[serde(default)]
  pub progress_feature: Option<String>,
  #[serde(default)]
  pub opponent_style: bool,
  #[serde(default)]
  pub family_context: bool,
  /// Migration only. Emit candidate feature rows without replaying suffix outcomes.
  #[serde(default)]
  pub replay_progress_only: bool,
  pub my_deck: DeckSpec,
  pub my_decider: DeciderSpec,
  pub fork_decider: DeciderSpec,
  pub opp_decks: Vec<DeckSpec>,
  pub opp_deciders: Vec<DeciderSpec>,
  #[serde(default)]
  pub opp_mulligans: Option<Vec<Option<MulliganSpec>>>,
  #[serde(default)]
  pub harvest_eval_opts: EvalOpts,
  #[serde(default)]
  pub mulligan: Option<MulliganSpec>,
  #[serde(default = "default_max_turns")]
  pub max_turns: i32,
  #[serde(default = "default_forks")]
  pub forks: usize,
  #[serde(default = "default_top_k")]
  pub top_k: usize,
  #[serde(default = "default_min_cand")]
  pub min_cand: usize,
  #[serde(default = "default_fork_a7_turns")]
  pub fork_a7_turns: i32,
  #[serde(default)]
  pub out_prefix: Option<String>,
  #[serde(default)]
  pub capture_decisions: bool,
  pub tasks: Vec<EvalMatchTask>,
}

fn default_forks() -> usize {
  4
}
fn default_top_k() -> usize {
  4
}
fn default_min_cand() -> usize {
  3
}
fn default_fork_a7_turns() -> i32 {
  2
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarvestCounterfactualSummary {
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub battles: Vec<serde_json::Value>,
  pub samples: usize,
  pub games: usize,
  pub wins: usize,
  pub losses: usize,
  pub draws: usize,
  pub valid_groups: usize,
  pub no_info_groups: usize,
  pub replay_fails: usize,
  pub rejects: i32,
  pub decider_errors: i32,
}

#[derive(Debug, Clone)]
struct HarvestSample {
  family:[f32;16],
  vec: [f32; PHI_VECTOR_DIM],
  y: f32,
  dpid: f32,
  gid: f32,
  legacy_board: f32,
  leaf_phi: f32,
  hp_diff: f32,
}

struct HarvestTaskOut {
  battle: Option<serde_json::Value>,
  game_idx: usize,
  samples: Vec<HarvestSample>,
  wins: usize,
  losses: usize,
  draws: usize,
  valid_groups: usize,
  no_info_groups: usize,
  replay_fails: usize,
  rejects: i32,
  decider_errors: i32,
}

struct BranchItem {
  idx: usize,
  v: f64,
  moves: Vec<Action>,
}

fn simulate_harvest_task(
  req: &HarvestCounterfactualRequest,
  my_cfg: &CompiledDecider,
  fork_cfg: &CompiledDecider,
  opp_cfg: &CompiledDecider,
  task: &EvalMatchTask,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> HarvestTaskOut {
  const MAX_STEPS: usize = 400;
  let seat = parse_seat(&task.seat);
  let opp_deck = &req.opp_decks[task.opp_index];
  let mull_ref = req.mulligan.as_ref();
  let opp_mull_ref = req
    .opp_mulligans
    .as_ref()
    .and_then(|v| v.get(task.opp_index))
    .and_then(|m| m.as_ref());
  let use_r12_only = my_cfg.arm == DeciderArm::R12Mix;

  let mut out = HarvestTaskOut {
    battle: None,
    game_idx: task.game_idx,
    samples: Vec::new(),
    wins: 0,
    losses: 0,
    draws: 0,
    valid_groups: 0,
    no_info_groups: 0,
    replay_fails: 0,
    rejects: 0,
    decider_errors: 0,
  };

  if req.capture_decisions {
    super::mock_game::DECISIONS.with(|slot| slot.replace(Some(Vec::new())));
  }
  // Capture only eligible pre-action positions. Keep the game RNG and opponent plan together.
  let mut opp_dec = RustDecider::new(opp_cfg);
  let mut game = MockGame::new_with_both_mulligans(
    &req.my_deck,
    opp_deck,
    task.seed,
    seat,
    req.max_turns,
    mull_ref,
    opp_mull_ref,
    Some(&mut opp_dec),
    ruleset,
    reg,
  );
  let mut main_dec = RustDecider::new(my_cfg);
  let mut eligible = Vec::new();

  for _ in 0..MAX_STEPS {
    if game.is_over() {
      break;
    }
    let st = game.project_state(Side::Me, ruleset);
    let acts = enumerate_actions(&st, ruleset, reg);
    if req.forks > 0 && acts.len() >= req.min_cand {
      eligible.push((game.clone(), opp_dec.clone()));
    }
    let act = main_dec.decide(&st, ruleset, reg);
    let r = game.do_me_action(&act, Some(&mut opp_dec), ruleset, reg);
    if !r.ok {
      out.rejects += 1;
      let _ = game.do_me_action(&end_turn_action(), Some(&mut opp_dec), ruleset, reg);
      break;
    }
  }

  out.rejects += game.me_rejects + game.opponent_rejects;
  out.decider_errors += game.decider_errors;
  match game.over.as_ref().map(|o| o.winner.as_str()) {
    Some("me") => out.wins += 1,
    Some("opponent") => out.losses += 1,
    _ => out.draws += 1,
  }

  if req.capture_decisions {
    out.battle = Some(serde_json::json!({
      "gameIdx": task.game_idx, "oppIndex": task.opp_index, "oppId": task.opp_id,
      "seat": task.seat, "turns": game.turn_by_side[0],
      "winner": game.over.as_ref().map(|o| o.winner.as_str()).unwrap_or("draw"),
      "meHp": game.sides[0].health, "oppHp": game.sides[1].health,
      "rejects": out.rejects, "deciderErrors": out.decider_errors,
      "decisions": super::mock_game::DECISIONS.with(|slot| slot.take())
    }));
  }
  if eligible.is_empty() || req.forks == 0 {
    return out;
  }

  let want = req.forks.min(eligible.len());
  let mut picks: Vec<usize> = Vec::with_capacity(want);
  for i in 0..want {
    let pos = (eligible.len() - 1).min(
      ((((i + 1) as f64) / ((want + 1) as f64)) * (eligible.len() as f64)).floor() as usize,
    );
    if !picks.contains(&pos) {
      picks.push(pos);
    }
  }

  let mut search_opts = my_cfg.te_opts.clone();
  search_opts.per_first = 1;

  for (dp_local_idx, &k) in picks.iter().enumerate() {
    let (pad, opponent_at_fork) = &eligible[k];
    let st = pad.project_state(Side::Me, ruleset);
    let family=if req.family_context {crate::decide::film::public(&st)} else {[0.;16]};
    let acts = enumerate_actions(&st, ruleset, reg);
    if acts.len() < 2 {
      continue;
    }

    let r = enumerate_turn_ends(
      &st,
      ruleset,
      reg,
      &my_cfg.eval_opts,
      my_cfg.model.as_deref(),
      my_cfg.lambda,
      &my_cfg.te_config,
      &search_opts,
      None,
    );
    if r.per_first.len() < 2 {
      continue;
    }

    let mut items: Vec<BranchItem> = Vec::with_capacity(r.per_first.len());
    for entry in r.per_first {
      if entry.first_index < 0 {
        continue;
      }
      let idx = entry.first_index as usize;
      if idx >= acts.len() {
        continue;
      }
      items.push(BranchItem {
        idx,
        v: entry.v,
        moves: entry.moves,
      });
    }
    if items.len() < 2 {
      continue;
    }

    items.sort_by(|a, b| b.v.total_cmp(&a.v));

    let mut picked_indices: Vec<usize> = Vec::with_capacity(req.top_k + 2);
    let mut picked_pos: Vec<usize> = Vec::with_capacity(req.top_k + 2);
    if let Some(best_idx) = r.index {
      if let Some(pos) = items.iter().position(|x| x.idx == best_idx) {
        picked_indices.push(items[pos].idx);
        picked_pos.push(pos);
      }
    }
    for (pos, it) in items.iter().enumerate() {
      if picked_pos.len() >= req.top_k {
        break;
      }
      if !picked_indices.contains(&it.idx) {
        picked_indices.push(it.idx);
        picked_pos.push(pos);
      }
    }
    if let Some((pos, end_it)) = items
      .iter()
      .enumerate()
      .find(|(_, x)| acts[x.idx].action_type == "END_TURN")
    {
      if !picked_indices.contains(&end_it.idx) {
        picked_indices.push(end_it.idx);
        picked_pos.push(pos);
      }
    }
    if picked_pos.len() < 2 {
      continue;
    }

    struct GroupEntry {
      vec: [f32; PHI_VECTOR_DIM],
      legacy_board: f32,
  leaf_phi: f32,
      y: f32,
      hp_diff: i32,
    }
    let mut group: Vec<GroupEntry> = Vec::with_capacity(picked_pos.len());

    for pos in picked_pos {
      let item = &items[pos];
      let mut end_st: GameState = st.clone();
      if !item.moves.is_empty() {
        for mv in &item.moves {
          end_st = apply_action_locally(&end_st, mv, ruleset, reg);
          if mv.action_type == "END_TURN" || end_st.me.health <= 0 || end_st.opponent.health <= 0 {
            break;
          }
        }
      } else if acts[item.idx].action_type != "END_TURN" {
        end_st = apply_action_locally(&end_st, &acts[item.idx], ruleset, reg);
      }

      let vec = phi_vector_gs(&end_st, &req.harvest_eval_opts, reg);
      // Keep one sidecar value to train a matched control without another simulation.
      let legacy_board = if req.harvest_eval_opts.unified_board {
        let mut legacy = req.harvest_eval_opts.clone();
        legacy.unified_board = false;
        phi_vector_gs(&end_st, &legacy, reg)[1]
      } else { vec[1] };
      let leaf_phi = position_value_gs(&end_st, &req.harvest_eval_opts, reg) as f32;

      if req.replay_progress_only {
        out.samples.push(HarvestSample { family,
          vec, legacy_board, leaf_phi,
          dpid: (task.game_idx * 100 + dp_local_idx) as f32,
          gid: task.game_idx as f32, y: 0., hp_diff: 0.,
        });
        continue;
      }
      // Each candidate starts with an independent copy, including any pending plan.
      let mut fad = pad.clone();
      let mut f_opp_dec = opponent_at_fork.clone();
      let ar = fad.do_me_action(&acts[item.idx], Some(&mut f_opp_dec), ruleset, reg);
      if !ar.ok {
        out.rejects += 1;
        continue;
      }

      let mut fork_dec = ForkDecider::new(fork_cfg, req.fork_a7_turns, use_r12_only);
      for _ in 0..MAX_STEPS {
        if fad.is_over() {
          break;
        }
        let fst = fad.project_state(Side::Me, ruleset);
        let fact = fork_dec.decide(&fst, ruleset, reg);
        let fr = fad.do_me_action(&fact, Some(&mut f_opp_dec), ruleset, reg);
        if !fr.ok {
          out.rejects += 1;
          break;
        }
      }

      out.rejects += fad.me_rejects + fad.opponent_rejects;
      out.decider_errors += fad.decider_errors;
      let Some(ref ov) = fad.over else {
        continue;
      };
      let y = match ov.winner.as_str() {
        "me" => 1.0_f32,
        "opponent" => 0.0_f32,
        _ => continue,
      };
      let hp_diff = fad.sides[0].health - fad.sides[1].health;
      group.push(GroupEntry {
        vec,
        legacy_board,
        leaf_phi,
        y,
        hp_diff,
      });
    }

    if group.len() < 2 {
      continue;
    }
    let first_key = (group[0].y as i32, group[0].hp_diff);
    let has_diff = group
      .iter()
      .skip(1)
      .any(|g| (g.y as i32, g.hp_diff) != first_key);
    if !has_diff {
      out.no_info_groups += 1;
      continue;
    }

    let dpid = (task.game_idx * 100 + dp_local_idx) as f32;
    let gid = task.game_idx as f32;
    out.valid_groups += 1;
    for g in group {
      out.samples.push(HarvestSample { family,
        vec: g.vec,
        y: g.y,
        dpid,
        gid,
        legacy_board: g.legacy_board,
        leaf_phi: g.leaf_phi,
        hp_diff: g.hp_diff as f32,
      });
    }
  }

  out
}

pub fn run_harvest_counterfactual_batch(
  req: &HarvestCounterfactualRequest,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  models: &HashMap<String, Arc<PhiModel>>,
) -> Result<HarvestCounterfactualSummary, String> {
  if req.opp_decks.len() != req.opp_deciders.len() {
    return Err(format!(
      "oppDecks({}) 与 oppDeciders({}) 长度不一致",
      req.opp_decks.len(),
      req.opp_deciders.len()
    ));
  }
  let mut my_spec = req.my_decider.clone();
  my_spec.use_turn_cache = true;
  let mut fork_spec = req.fork_decider.clone();
  fork_spec.use_turn_cache = true;

  let my_cfg = CompiledDecider::from_spec(&my_spec, models)?;
  let fork_cfg = CompiledDecider::from_spec(&fork_spec, models)?;
  let mut opp_cfgs = Vec::with_capacity(req.opp_deciders.len());
  for spec in &req.opp_deciders {
    opp_cfgs.push(CompiledDecider::from_spec(spec, models)?);
  }
  for t in &req.tasks {
    if t.opp_index >= req.opp_decks.len() {
      return Err(format!(
        "harvest 任务 {} oppIndex {} 越界（共 {} 组）",
        t.game_idx,
        t.opp_index,
        req.opp_decks.len()
      ));
    }
  }

  let mut task_outs: Vec<HarvestTaskOut> = req
    .tasks
    .par_iter()
    .map(|t| simulate_harvest_task(req, &my_cfg, &fork_cfg, &opp_cfgs[t.opp_index], t, ruleset, reg))
    .collect();

  task_outs.sort_by_key(|o| o.game_idx);

  let mut total_samples: Vec<HarvestSample> = Vec::new();
  let mut summary = HarvestCounterfactualSummary {
    battles: Vec::new(),
    samples: 0,
    games: req.tasks.len(),
    wins: 0,
    losses: 0,
    draws: 0,
    valid_groups: 0,
    no_info_groups: 0,
    replay_fails: 0,
    rejects: 0,
    decider_errors: 0,
  };
  for o in task_outs {
    if let Some(battle) = o.battle { summary.battles.push(battle); }
    summary.wins += o.wins;
    summary.losses += o.losses;
    summary.draws += o.draws;
    summary.valid_groups += o.valid_groups;
    summary.no_info_groups += o.no_info_groups;
    summary.replay_fails += o.replay_fails;
    summary.rejects += o.rejects;
    summary.decider_errors += o.decider_errors;
    total_samples.extend(o.samples);
  }
  summary.samples = total_samples.len();

  if let Some(ref prefix) = req.out_prefix {
    if !prefix.is_empty() {
      use crate::decide::phi_vector::{profile_index, MODEL_INPUTS, PROFILE_SLOT};
      if req.replay_progress_only {
        let i = req.progress_feature.as_deref().and_then(profile_index)
          .ok_or("progress replay needs a supported feature")?;
        let mut file = BufWriter::new(File::create(format!("{prefix}.progress")).map_err(|e|e.to_string())?);
        for sample in &total_samples {
          for v in [sample.dpid].iter().chain(&sample.vec[..MODEL_INPUTS]).chain([sample.vec[i]].iter()) {
            file.write_all(&v.to_le_bytes()).map_err(|e|e.to_string())?;
          }
        }
        file.flush().map_err(|e|e.to_string())?;
        return Ok(summary);
      }
      let mut columns: Vec<usize> = (0..MODEL_INPUTS).collect();
      if req.opponent_style { columns.extend([95,96]); }
      if let Some(feature) = &req.progress_feature {
        columns[PROFILE_SLOT] = profile_index(feature)
          .ok_or_else(|| format!("unknown progress feature {feature}"))?;
        if total_samples.iter().any(|s| s.vec[PROFILE_SLOT] != 0.) {
          return Err("progress profile would drop active deck buffs".into());
        }
      }
      let names:Vec<_> = columns.iter().map(|&i| PHI_VECTOR_NAMES[i]).collect();
      let x_path = format!("{}.x.f32", prefix);
      let y_path = format!("{}.y.f32", prefix);
      let json_path = format!("{}.json", prefix);
      if let Some(parent) = Path::new(&x_path).parent() {
        if !parent.as_os_str().is_empty() {
          fs::create_dir_all(parent)
            .map_err(|e| format!("创建 harvest 输出目录失败: {}", e))?;
        }
      }

      {
        let f = File::create(&x_path)
          .map_err(|e| format!("创建 {} 失败: {}", x_path, e))?;
        let mut w = BufWriter::new(f);
        for s in &total_samples {
          for &index in &columns {
            let val = s.vec[index];
            let v = if val.is_finite() { val } else { 0.0 };
            w.write_all(&v.to_le_bytes())
              .map_err(|e| format!("写入 {} 失败: {}", x_path, e))?;
          }
        }
        w.flush()
          .map_err(|e| format!("刷新 {} 失败: {}", x_path, e))?;
      }

      {
        let f = File::create(&y_path)
          .map_err(|e| format!("创建 {} 失败: {}", y_path, e))?;
        let mut w = BufWriter::new(f);
        for s in &total_samples {
          for &val in &[s.y, s.dpid, s.gid, s.leaf_phi, s.hp_diff] {
            let v = if val.is_finite() { val } else { 0.0 };
            w.write_all(&v.to_le_bytes())
              .map_err(|e| format!("写入 {} 失败: {}", y_path, e))?;
          }
        }
        w.flush()
          .map_err(|e| format!("刷新 {} 失败: {}", y_path, e))?;
      }

      #[derive(Serialize)]
      #[serde(rename_all = "camelCase")]
      struct HarvestMeta<'a> {
        unified_board: bool,
        names: &'a [&'static str],
        dim: usize,
        samples: usize,
        games: usize,
        wins: usize,
        losses: usize,
        draws: usize,
        valid_groups: usize,
        no_info_groups: usize,
        replay_fails: usize,
        rejects: i32,
        decider_errors: i32,
      }
      if req.family_context {
        let bytes: Vec<u8>=total_samples.iter().flat_map(|s|s.family.iter().flat_map(|p|p.to_le_bytes())).collect();
        fs::write(format!("{prefix}.family.f32"),bytes).map_err(|e|e.to_string())?;
      }
      if req.harvest_eval_opts.unified_board {
        let bytes: Vec<u8> = total_samples.iter().flat_map(|s| s.legacy_board.to_le_bytes()).collect();
        fs::write(format!("{}.legacy-board.f32", prefix), bytes).map_err(|e|e.to_string())?;
      }
      let meta = HarvestMeta {
        unified_board: req.harvest_eval_opts.unified_board,
        names: &names,
        dim: columns.len(),
        samples: summary.samples,
        games: summary.games,
        wins: summary.wins,
        losses: summary.losses,
        draws: summary.draws,
        valid_groups: summary.valid_groups,
        no_info_groups: summary.no_info_groups,
        replay_fails: summary.replay_fails,
        rejects: summary.rejects,
        decider_errors: summary.decider_errors,
      };
      let json_bytes = serde_json::to_vec_pretty(&meta)
        .map_err(|e| format!("序列化 {} 失败: {}", json_path, e))?;
      fs::write(&json_path, json_bytes)
        .map_err(|e| format!("写入 {} 失败: {}", json_path, e))?;
    }
  }

  Ok(summary)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulateGameDebugRequest {
  pub my_deck: DeckSpec,
  pub opp_deck: DeckSpec,
  pub seed: u32,
  #[serde(default = "default_seat")]
  pub seat: String,
  #[serde(default = "default_max_turns")]
  pub max_turns: i32,
  #[serde(default)]
  pub mulligan: Option<MulliganSpec>,
  pub my_decider: DeciderSpec,
  pub opp_decider: DeciderSpec,
  #[serde(default)]
  pub capture_trace: bool,
}

fn default_seat() -> String {
  "first".to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugTraceStep {
  pub step: usize,
  pub turn: i32,
  pub me_hp: i32,
  pub opp_hp: i32,
  pub me_res: i32,
  pub me_max_res: i32,
  pub me_hand: Vec<String>,
  pub opp_hand_count: i32,
  pub me_deck_count: usize,
  pub opp_deck_count: usize,
  pub me_board: Vec<String>,
  pub opp_board: Vec<String>,
  pub me_amulets: Vec<String>,
  pub opp_amulets: Vec<String>,
  pub me_emblems: Vec<String>,
  pub opp_emblems: Vec<String>,
  pub me_ep: i32,
  pub me_sep: i32,
  pub action: Action,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimulateGameDebugResult {
  pub winner: String,
  pub reason: String,
  pub turns_me: i32,
  pub turns_opp: i32,
  pub me_hp: i32,
  pub opp_hp: i32,
  pub rejects: i32,
  pub decider_errors: i32,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub reject_reasons: Vec<String>,
  pub opening_hand: Vec<String>,
  pub trace: Vec<DebugTraceStep>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub opp_trace: Vec<serde_json::Value>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub opp_opening_hand: Vec<String>,
}

pub fn run_simulate_game_debug(
  req: &SimulateGameDebugRequest,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  models: &HashMap<String, Arc<PhiModel>>,
) -> Result<SimulateGameDebugResult, String> {
  let my_cfg = CompiledDecider::from_spec(&req.my_decider, models)?;
  let opp_cfg = CompiledDecider::from_spec(&req.opp_decider, models)?;
  let seat = parse_seat(&req.seat);
  let mut opp_dec = RustDecider::new(&opp_cfg);
  let mut my_dec = RustDecider::new(&my_cfg);

  crate::sim::mock_game::CAPTURE_OPP_TRACE.with(|c| c.set(req.capture_trace));
  let mut game = MockGame::new(
    &req.my_deck,
    &req.opp_deck,
    req.seed,
    seat,
    req.max_turns,
    req.mulligan.as_ref(),
    Some(&mut opp_dec),
    ruleset,
    reg,
  );
  crate::sim::mock_game::CAPTURE_OPP_TRACE.with(|c| c.set(false));

  let opening_hand: Vec<String> = game.hands[0]
    .iter()
    .map(|hc| format!("{}:{}", hc.card_id, hc.name))
    .collect();
  let opp_opening_hand: Vec<String> = if req.capture_trace {
    game.hands[1]
      .iter()
      .map(|hc| format!("{}:{}", hc.card_id, hc.name))
      .collect()
  } else {
    Vec::new()
  };

  let mut trace: Vec<DebugTraceStep> = Vec::new();
  let mut my_turns: i32 = 0;
  let mut my_rejects: i32 = 0;
  let mut step_global: usize = 0;

  while !game.is_over() {
    my_turns += 1;
    for _ in 0..30 {
      if game.is_over() {
        break;
      }
      let st = game.project_state(Side::Me, ruleset);
      let act = my_dec.decide(&st, ruleset, reg);
      if req.capture_trace {
        let me_hand = st
          .me
          .hand_slice()
          .iter()
          .map(|h| format!("{}@{}", h.name, h.cost))
          .collect();
        let me_board = st
          .me
          .board
          .iter()
          .map(|u| format!("{}:{}/{}", u.name, u.attack, u.health))
          .collect();
        let opp_board = st
          .opponent
          .board
          .iter()
          .map(|u| format!("{}:{}/{}", u.name, u.attack, u.health))
          .collect();
        let me_amulets = st
          .me
          .amulets
          .iter()
          .map(|a| format!("{}:{}", a.name, a.countdown.map_or("-".to_string(), |c| c.to_string())))
          .collect();
        let opp_amulets = st
          .opponent
          .amulets
          .iter()
          .map(|a| format!("{}:{}", a.name, a.countdown.map_or("-".to_string(), |c| c.to_string())))
          .collect();
        let me_emblems = st.me.emblems.iter().map(|e| e.name.clone()).collect();
        let opp_emblems = st.opponent.emblems.iter().map(|e| e.name.clone()).collect();
        trace.push(DebugTraceStep {
          step: step_global,
          turn: st.turn,
          me_hp: st.me.health,
          opp_hp: st.opponent.health,
          me_res: st.me.resource,
          me_max_res: st.me.max_resource,
          me_hand,
          opp_hand_count: st.opponent.hand_count,
          me_deck_count: game.piles[0].len(),
          opp_deck_count: game.piles[1].len(),
          me_board,
          opp_board,
          me_amulets,
          opp_amulets,
          me_emblems,
          opp_emblems,
          me_ep: st.me.ep_remaining,
          me_sep: st.me.sep_remaining,
          action: act.clone(),
        });
      }
      step_global += 1;
      let is_end = act.action_type == "END_TURN";
      let r = game.do_me_action(&act, Some(&mut opp_dec), ruleset, reg);
      if !r.ok {
        my_rejects += 1;
        let _ = game.do_me_action(&end_turn_action(), Some(&mut opp_dec), ruleset, reg);
        break;
      }
      if is_end {
        break;
      }
    }
    if my_turns >= req.max_turns + 2 {
      break;
    }
  }

  let (winner, reason) = match game.over.as_ref() {
    Some(o) => (o.winner.clone(), o.reason.clone()),
    None => ("draw".to_string(), "incomplete".to_string()),
  };

  Ok(SimulateGameDebugResult {
    winner,
    reason,
    turns_me: game.turn_by_side[0],
    turns_opp: game.turn_by_side[1],
    me_hp: game.sides[0].health,
    opp_hp: game.sides[1].health,
    rejects: game.me_rejects + game.opponent_rejects + my_rejects,
    decider_errors: game.decider_errors,
    reject_reasons: game.reject_reasons,
    opening_hand,
    trace,
    opp_trace: game.opp_trace.take().unwrap_or_default(),
    opp_opening_hand,
  })
}

fn default_brilliant_rollouts() -> usize {
  32
}
fn default_min_phi_gap() -> f64 {
  12.0
}
fn default_min_wr_gain() -> f64 {
  0.25
}
fn default_max_v_te_lag() -> f64 {
  5.0
}
fn default_max_checks_per_game() -> usize {
  4
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverBrilliantMovesRequest {
  pub roster_decks: Vec<DeckSpec>,
  pub main_deciders: Vec<DeciderSpec>,
  pub fast_deciders: Vec<DeciderSpec>,
  #[serde(default)]
  pub roster_mulligans: Option<Vec<Option<MulliganSpec>>>,
  pub tasks: Vec<PairMatchTask>,
  #[serde(default = "default_brilliant_rollouts")]
  pub rollouts_per_branch: usize,
  #[serde(default = "default_min_phi_gap")]
  pub min_phi_gap: f64,
  #[serde(default = "default_min_wr_gain")]
  pub min_wr_gain: f64,
  #[serde(default = "default_max_v_te_lag")]
  pub max_v_te_lag: f64,
  #[serde(default = "default_max_checks_per_game")]
  pub max_checks_per_game: usize,
  #[serde(default = "default_max_turns")]
  pub max_turns: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrilliantMoveFinding {
  pub match_idx: usize,
  pub a_idx: usize,
  pub b_idx: usize,
  pub seat: String,
  pub turn: i32,
  pub my_hp: i32,
  pub opp_hp: i32,
  pub pp: i32,
  pub max_pp: i32,
  pub ep: i32,
  pub sep: i32,
  pub sigil: i32,
  pub hand: Vec<String>,
  pub my_board: Vec<String>,
  pub opp_board: Vec<String>,
  pub human_first_type: String,
  pub cand_first_type: String,
  pub human_target_kind: Option<String>,
  pub cand_target_kind: Option<String>,
  pub human_line: String,
  pub cand_line: String,
  pub phi_human: f64,
  pub phi_cand: f64,
  pub phi_gap: f64,
  pub v_te_human: f64,
  pub v_te_cand: f64,
  pub wr_human: f64,
  pub wr_cand: f64,
  pub wr_gain: f64,
  pub paired_t: f64,
  pub valid_rollouts: usize,
  pub surprise_score: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverBrilliantMovesResponse {
  pub scanned_decisions: usize,
  pub evaluated_forks: usize,
  pub rejects: i32,
  pub decider_errors: i32,
  pub findings: Vec<BrilliantMoveFinding>,
}

fn fmt_target_rs(act: &Action, st: &GameState) -> String {
  let Some(kind) = act.target_kind.as_deref() else {
    return String::new();
  };
  if kind == "LEADER" {
    return "→敌脸".to_string();
  }
  if kind == "UNIT" {
    if let Some(ti) = act.target_index {
      let own = act.target_zone.as_deref() == Some("own");
      let arr = if own {
        st.me.board.as_slice()
      } else {
        st.opponent.board.as_slice()
      };
      let side_tag = if own { "友" } else { "敌" };
      if let Some(t) = arr.get(ti) {
        return format!("→{}「{}({}/{})」", side_tag, t.name, t.attack, t.health);
      }
      return format!("→{}[{}]", side_tag, ti);
    }
  }
  String::new()
}

fn summarize_action_rs(act: &Action, st: &GameState) -> String {
  match act.action_type.as_ref() {
    "PLAY_CARD" => {
      let hc = act
        .hand_index
        .and_then(|hi| st.me.hand_slice().get(hi));
      let name = hc
        .map(|c| c.name.as_ref())
        .or(act.card_id.as_deref())
        .unwrap_or("?");
      let mode_tag = act
        .mode_index
        .map(|mi| format!("[模式{}]", mi + 1))
        .unwrap_or_default();
      format!("打出「{}」{}{}", name, mode_tag, fmt_target_rs(act, st))
    }
    "ATTACK" => {
      let atk_name = act
        .attacker_index
        .and_then(|ai| st.me.board.get(ai))
        .map(|u| format!("{}({}/{})", u.name, u.attack, u.health))
        .unwrap_or_else(|| "?".to_string());
      let tgt = if act.target_kind.as_deref() == Some("LEADER") {
        "敌脸".to_string()
      } else if let Some(ti) = act.target_index {
        if let Some(foe) = st.opponent.board.get(ti) {
          format!("敌「{}({}/{})」", foe.name, foe.attack, foe.health)
        } else {
          format!("敌随从[{}]", ti)
        }
      } else {
        "敌随从[?]".to_string()
      };
      format!("{} 攻击 {}", atk_name, tgt)
    }
    "EVOLVE" | "SUPER_EVOLVE" => {
      let u_name = act
        .attacker_index
        .and_then(|ai| st.me.board.get(ai))
        .map(|u| u.name.as_ref())
        .unwrap_or("?");
      let is_super = act.action_type == "SUPER_EVOLVE" || act.mode.as_deref() == Some("super");
      let tag = if is_super { "超进化" } else { "进化" };
      format!("{}「{}」{}", tag, u_name, fmt_target_rs(act, st))
    }
    "ACTIVATE" => {
      let am_name = act
        .amulet_index
        .and_then(|ai| st.me.amulets.get(ai))
        .map(|u| u.name.as_ref())
        .unwrap_or("?");
      format!("启动「{}」{}", am_name, fmt_target_rs(act, st))
    }
    "FUSION" | "FUSE" => {
      let hand = st.me.hand_slice();
      let base = act
        .hand_index
        .and_then(|hi| hand.get(hi))
        .map(|c| c.name.as_ref())
        .unwrap_or("?");
      let mat = act
        .material_index
        .and_then(|mi| hand.get(mi))
        .map(|c| c.name.as_ref())
        .unwrap_or("?");
      format!("融合「{}」←「{}」", base, mat)
    }
    other => other.to_string(),
  }
}

fn summarize_moves_rs(
  moves: &[Action],
  init_state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> String {
  if moves.is_empty() {
    return "END_TURN".to_string();
  }
  let mut st = init_state.clone();
  let mut parts = Vec::with_capacity(moves.len());
  for mv in moves {
    parts.push(summarize_action_rs(mv, &st));
    if mv.action_type == "END_TURN" {
      break;
    }
    st = apply_action_locally(&st, mv, ruleset, reg);
  }
  parts.join(" → ")
}

fn play_out_rollout_branch(
  base_game: &MockGame,
  first_act: &Action,
  rollout_seed: u32,
  my_fast: &CompiledDecider,
  opp_fast: &CompiledDecider,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> Option<f64> {
  let mut g = base_game.clone();
  g.shuffle_remaining_piles(rollout_seed);
  let mut opp_dec = RustDecider::new(opp_fast);
  let mut my_dec = RustDecider::new(my_fast);
  let r0 = g.do_me_action(first_act, Some(&mut opp_dec), ruleset, reg);
  if !r0.ok {
    return None;
  }
  for _ in 0..360 {
    if g.is_over() {
      break;
    }
    let st = g.project_state(Side::Me, ruleset);
    let act = my_dec.decide(&st, ruleset, reg);
    let r = g.do_me_action(&act, Some(&mut opp_dec), ruleset, reg);
    if !r.ok {
      let _ = g.do_me_action(&end_turn_action(), Some(&mut opp_dec), ruleset, reg);
      if g.is_over() {
        break;
      }
    }
  }
  let winner = g.over.as_ref().map(|o| o.winner.as_str()).unwrap_or("draw");
  Some(match winner {
    "me" => 1.0,
    "opponent" => 0.0,
    _ => 0.5,
  })
}

pub fn run_discover_brilliant_moves_batch(
  req: &DiscoverBrilliantMovesRequest,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  models: &HashMap<String, Arc<PhiModel>>,
) -> Result<DiscoverBrilliantMovesResponse, String> {
  let n = req.roster_decks.len();
  if req.main_deciders.len() != n || req.fast_deciders.len() != n {
    return Err(format!(
      "rosterDecks({}), mainDeciders({}), fastDeciders({}) 长度不一致",
      n,
      req.main_deciders.len(),
      req.fast_deciders.len()
    ));
  }
  let mut main_cfgs = Vec::with_capacity(n);
  let mut fast_cfgs = Vec::with_capacity(n);
  for s in &req.main_deciders {
    main_cfgs.push(CompiledDecider::from_spec(s, models)?);
  }
  for s in &req.fast_deciders {
    fast_cfgs.push(CompiledDecider::from_spec(s, models)?);
  }
  for t in &req.tasks {
    if t.a_idx >= n || t.b_idx >= n {
      return Err(format!(
        "discover brilliant moves task {} 索引越界: aIdx={} bIdx={} (len={})",
        t.match_idx, t.a_idx, t.b_idx, n
      ));
    }
  }

  let mull_slice = req.roster_mulligans.as_deref();
  let min_valid_rollouts = (req.rollouts_per_branch / 2).max(10).min(req.rollouts_per_branch.max(1));

  struct TaskDiscoverOut {
    scanned_decisions: usize,
    evaluated_forks: usize,
    rejects: i32,
    decider_errors: i32,
    findings: Vec<BrilliantMoveFinding>,
  }

  let task_outs: Vec<TaskDiscoverOut> = req
    .tasks
    .par_iter()
    .map(|t| {
      let a_mull = mull_slice.and_then(|v| v.get(t.a_idx)).and_then(|m| m.as_ref());
      let b_mull = mull_slice.and_then(|v| v.get(t.b_idx)).and_then(|m| m.as_ref());
      let my_main = &main_cfgs[t.a_idx];
      let opp_main = &main_cfgs[t.b_idx];
      let my_fast = &fast_cfgs[t.a_idx];
      let opp_fast = &fast_cfgs[t.b_idx];
      let seat = parse_seat(&t.seat);

      let mut opp_dec = RustDecider::new(opp_main);
      let mut my_dec = RustDecider::new(my_main);
      let mut game = MockGame::new_with_both_mulligans(
        &req.roster_decks[t.a_idx],
        &req.roster_decks[t.b_idx],
        t.seed,
        seat,
        req.max_turns,
        a_mull,
        b_mull,
        Some(&mut opp_dec),
        ruleset,
        reg,
      );

      let mut scanned_decisions = 0_usize;
      let mut evaluated_forks = 0_usize;
      let mut my_rejects = 0_i32;
      let mut checked_in_game = 0_usize;
      let mut checked_turns: HashSet<i32> = HashSet::new();
      let mut findings: Vec<BrilliantMoveFinding> = Vec::new();
      let mut search_opts = my_main.te_opts.clone();
      search_opts.per_first = 1;

      for step in 0..280_usize {
        if game.is_over() {
          break;
        }
        let st = game.project_state(Side::Me, ruleset);
        let acts = enumerate_actions(&st, ruleset, reg);

        if st.turn >= 3
          && acts.len() >= 4
          && !checked_turns.contains(&st.turn)
          && checked_in_game < req.max_checks_per_game
        {
          scanned_decisions += 1;
          let r = enumerate_turn_ends(
            &st,
            ruleset,
            reg,
            &my_main.eval_opts,
            my_main.model.as_deref(),
            my_main.lambda,
            &my_main.te_config,
            &search_opts,
            None,
          );

          if r.per_first.len() >= 2 {
            struct BranchCand {
              first_idx: usize,
              first_act: Action,
              moves: Vec<Action>,
              v_te: f64,
              phi: f64,
            }
            let mut branches: Vec<BranchCand> = Vec::with_capacity(r.per_first.len());
            for item in r.per_first {
              if item.first_index < 0 {
                continue;
              }
              let fi = item.first_index as usize;
              let Some(first_act) = acts.get(fi).cloned() else {
                continue;
              };
              let mut end_st = st.clone();
              for mv in &item.moves {
                if mv.action_type == "END_TURN" {
                  break;
                }
                end_st = apply_action_locally(&end_st, mv, ruleset, reg);
              }
              let phi = position_value_gs(&end_st, &my_main.eval_opts, reg);
              let moves = if item.moves.is_empty() {
                vec![first_act.clone()]
              } else {
                item.moves
              };
              branches.push(BranchCand {
                first_idx: fi,
                first_act,
                moves,
                v_te: item.v,
                phi,
              });
            }

            if branches.len() >= 2 {
              branches.sort_by(|a, b| b.phi.total_cmp(&a.phi));
              let human_best = &branches[0];
              let best_cand = branches
                .iter()
                .filter(|b| {
                  b.first_idx != human_best.first_idx
                    && (human_best.phi - b.phi) >= req.min_phi_gap
                })
                .max_by(|a, b| a.v_te.total_cmp(&b.v_te));

              if let Some(cand) = best_cand {
                // 严格要求 AI 综合估值 V_te 不显著落后人类首选（移除 END_TURN 绕门禁后门）
                if cand.v_te >= human_best.v_te - req.max_v_te_lag {
                  checked_in_game += 1;
                  checked_turns.insert(st.turn);
                  evaluated_forks += 1;

                  let mut h_sum = 0.0_f64;
                  let mut c_sum = 0.0_f64;
                  let mut diffs: Vec<f64> = Vec::with_capacity(req.rollouts_per_branch);

                  for rs in 0..req.rollouts_per_branch {
                    let mut r_seed = t
                      .seed
                      .wrapping_mul(2654435761)
                      ^ ((step as u32).wrapping_mul(2246822519))
                      ^ (((rs as u32) + 1).wrapping_mul(3266489917));
                    if r_seed == 0 {
                      r_seed = (rs as u32) + 1;
                    }
                    let wh = play_out_rollout_branch(
                      &game,
                      &human_best.first_act,
                      r_seed,
                      my_fast,
                      opp_fast,
                      ruleset,
                      reg,
                    );
                    let wc = play_out_rollout_branch(
                      &game,
                      &cand.first_act,
                      r_seed,
                      my_fast,
                      opp_fast,
                      ruleset,
                      reg,
                    );
                    if let (Some(sh), Some(sc)) = (wh, wc) {
                      h_sum += sh;
                      c_sum += sc;
                      diffs.push(sc - sh);
                    }
                  }

                  let valid_rollouts = diffs.len();
                  if valid_rollouts >= min_valid_rollouts && valid_rollouts > 0 {
                    let n_f = valid_rollouts as f64;
                    let wr_human = h_sum / n_f;
                    let wr_cand = c_sum / n_f;
                    let wr_gain = wr_cand - wr_human;
                    if wr_gain >= req.min_wr_gain {
                      let var = if valid_rollouts > 1 {
                        diffs
                          .iter()
                          .map(|d| {
                            let diff = *d - wr_gain;
                            diff * diff
                          })
                          .sum::<f64>()
                          / (n_f - 1.0)
                      } else {
                        0.0
                      };
                      let se = (var / n_f).sqrt();
                      let paired_t = if se > 1e-12 {
                        wr_gain / se
                      } else if wr_gain > 0.0 {
                        99.0
                      } else {
                        0.0
                      };
                      let phi_gap = human_best.phi - cand.phi;
                      let surprise_score = wr_gain * 100.0 + (phi_gap * 0.5).min(40.0);

                      let hand = st
                        .me
                        .hand_slice()
                        .iter()
                        .map(|h| format!("{}({})", h.name, h.cost))
                        .collect();
                      let my_board = st
                        .me
                        .board
                        .iter()
                        .map(|u| format!("{}({}/{})", u.name, u.attack, u.health))
                        .collect();
                      let opp_board = st
                        .opponent
                        .board
                        .iter()
                        .map(|u| {
                          let g_tag = if crate::core::states::is_active_guard(u) {
                            "[守]"
                          } else {
                            ""
                          };
                          format!("{}({}/{}{})", u.name, u.attack, u.health, g_tag)
                        })
                        .collect();

                      findings.push(BrilliantMoveFinding {
                        match_idx: t.match_idx,
                        a_idx: t.a_idx,
                        b_idx: t.b_idx,
                        seat: t.seat.clone(),
                        turn: st.turn,
                        my_hp: st.me.health,
                        opp_hp: st.opponent.health,
                        pp: st.me.resource,
                        max_pp: st.me.max_resource,
                        ep: st.me.ep_remaining,
                        sep: st.me.sep_remaining,
                        sigil: crate::core::dynamic::earth_sigil_total(
                          &st.me,
                          ruleset.earth_sigil_keyword(),
                        ),
                        hand,
                        my_board,
                        opp_board,
                        human_first_type: human_best.first_act.action_type.to_string(),
                        cand_first_type: cand.first_act.action_type.to_string(),
                        human_target_kind: human_best
                          .first_act
                          .target_kind
                          .as_ref()
                          .map(|s| s.to_string()),
                        cand_target_kind: cand
                          .first_act
                          .target_kind
                          .as_ref()
                          .map(|s| s.to_string()),
                        human_line: summarize_moves_rs(&human_best.moves, &st, ruleset, reg),
                        cand_line: summarize_moves_rs(&cand.moves, &st, ruleset, reg),
                        phi_human: human_best.phi,
                        phi_cand: cand.phi,
                        phi_gap,
                        v_te_human: human_best.v_te,
                        v_te_cand: cand.v_te,
                        wr_human,
                        wr_cand,
                        wr_gain,
                        paired_t,
                        valid_rollouts,
                        surprise_score,
                      });
                    }
                  }
                }
              }
            }
          }
        }

        let act = my_dec.decide(&st, ruleset, reg);
        let r = game.do_me_action(&act, Some(&mut opp_dec), ruleset, reg);
        if !r.ok {
          my_rejects += 1;
          let _ = game.do_me_action(&end_turn_action(), Some(&mut opp_dec), ruleset, reg);
          break;
        }
      }

      TaskDiscoverOut {
        scanned_decisions,
        evaluated_forks,
        rejects: game.me_rejects + game.opponent_rejects + my_rejects,
        decider_errors: game.decider_errors,
        findings,
      }
    })
    .collect();

  let mut scanned_decisions = 0_usize;
  let mut evaluated_forks = 0_usize;
  let mut rejects = 0_i32;
  let mut decider_errors = 0_i32;
  let mut findings = Vec::new();
  for o in task_outs {
    scanned_decisions += o.scanned_decisions;
    evaluated_forks += o.evaluated_forks;
    rejects += o.rejects;
    decider_errors += o.decider_errors;
    findings.extend(o.findings);
  }
  findings.sort_by(|a, b| b.surprise_score.total_cmp(&a.surprise_score));

  Ok(DiscoverBrilliantMovesResponse {
    scanned_decisions,
    evaluated_forks,
    rejects,
    decider_errors,
    findings,
  })
}
