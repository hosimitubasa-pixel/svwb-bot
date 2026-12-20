use crate::core::legality::enumerate_actions;
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, GameState};
use crate::decide::heuristic::EvalOpts;
use crate::decide::phi_learned::PhiModel;
use crate::decide::rollout::{decide_rollout, RolloutOpts};
use crate::decide::search::{argmax_index, score_candidates};
use crate::decide::te_leaf::TeLeafConfig;
use crate::decide::turn_ends::{enumerate_turn_ends, TurnEndsOpts};
use serde::Deserialize;
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeciderSpec {
  pub arm: String,
  pub eval_opts: EvalOpts,
  pub model_key: Option<String>,
  pub lambda: f64,
  pub te_config: TeLeafConfig,
  pub te_opts: TurnEndsOpts,
  pub rollout_opts: RolloutOpts,
  pub use_turn_cache: bool,
}

#[derive(Debug, Clone)]
pub struct CompiledDecider {
  pub arm: DeciderArm,
  pub eval_opts: EvalOpts,
  pub model: Option<Arc<PhiModel>>,
  pub lambda: f64,
  pub te_config: TeLeafConfig,
  pub te_opts: TurnEndsOpts,
  pub rollout_opts: RolloutOpts,
  pub use_turn_cache: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeciderArm {
  Builtin,
  Heur,
  HeurTuned,
  R12Mix,
  Te,
}

impl DeciderArm {
  pub fn parse(s: &str) -> Self {
    match s {
      "builtin" => Self::Builtin,
      "heur" => Self::Heur,
      "heurTuned" => Self::HeurTuned,
      "r12mix" => Self::R12Mix,
      "te" => Self::Te,
      _ => Self::Builtin,
    }
  }
}

impl CompiledDecider {
  pub fn from_spec(
    spec: &DeciderSpec,
    models: &HashMap<String, Arc<PhiModel>>,
  ) -> Result<Self, String> {
    let model = match spec.model_key.as_deref() {
      Some(k) if !k.is_empty() => {
        let m = models
          .get(k)
          .ok_or_else(|| format!("未加载的模型键: {}", k))?;
        Some(Arc::clone(m))
      }
      _ => None,
    };
    Ok(Self {
      arm: DeciderArm::parse(&spec.arm),
      eval_opts: spec.eval_opts.clone(),
      model,
      lambda: spec.lambda,
      te_config: spec.te_config.clone(),
      te_opts: spec.te_opts.clone(),
      rollout_opts: spec.rollout_opts.clone(),
      use_turn_cache: spec.use_turn_cache,
    })
  }
}

#[inline]
pub fn end_turn_action() -> Action {
  Action {
    action_type: Cow::Borrowed("END_TURN"),
    ..Action::default()
  }
}

fn hand_counts_of(st: &GameState) -> HashMap<String, usize> {
  let mut m = HashMap::new();
  for c in st.me.hand_slice() {
    if !c.card_id.is_empty() {
      *m.entry(c.card_id.to_string()).or_insert(0) += 1;
    }
  }
  m
}

fn has_new_card_in_hand(cur: &HashMap<String, usize>, prev: &HashMap<String, usize>) -> bool {
  for (id, &cnt) in cur {
    if cnt > prev.get(id).copied().unwrap_or(0) {
      return true;
    }
  }
  false
}

#[derive(Clone)]
pub struct RustDecider<'a> {
  pub cfg: &'a CompiledDecider,
  plan_turn: i32,
  plan_deck_count: i32,
  plan_hand_counts: Option<HashMap<String, usize>>,
  plan_queue: Vec<Action>,
}

impl<'a> RustDecider<'a> {
  pub fn new(cfg: &'a CompiledDecider) -> Self {
    Self {
      cfg,
      plan_turn: -1,
      plan_deck_count: -1,
      plan_hand_counts: None,
      plan_queue: Vec::new(),
    }
  }

  pub fn reset(&mut self) {
    self.plan_turn = -1;
    self.plan_deck_count = -1;
    self.plan_hand_counts = None;
    self.plan_queue.clear();
  }

  pub fn decide(&mut self, st: &GameState, ruleset: &Ruleset, reg: &CardRegistry) -> Action {
    match self.cfg.arm {
      DeciderArm::Builtin => end_turn_action(),
      DeciderArm::Heur | DeciderArm::HeurTuned => {
        let (actions, scores) =
          score_candidates(st, ruleset, reg, false, &self.cfg.eval_opts, false);
        if actions.is_empty() {
          return end_turn_action();
        }
        let idx = argmax_index(&scores);
        actions.get(idx).cloned().unwrap_or_else(end_turn_action)
      }
      DeciderArm::R12Mix => decide_rollout(
        st,
        ruleset,
        reg,
        &self.cfg.eval_opts,
        self.cfg.model.as_deref(),
        self.cfg.lambda,
        &self.cfg.rollout_opts,
      )
      .action
      .unwrap_or_else(end_turn_action),
      DeciderArm::Te => {
        if !self.cfg.use_turn_cache {
          let r = enumerate_turn_ends(
            st,
            ruleset,
            reg,
            &self.cfg.eval_opts,
            self.cfg.model.as_deref(),
            self.cfg.lambda,
            &self.cfg.te_config,
            &self.cfg.te_opts,
            None,
          );
          if r.exact || self.cfg.te_opts.per_first_cap > 0 {
            if let Some(idx) = r.index {
              let acts = enumerate_actions(st, ruleset, reg);
              if let Some(act) = acts.get(idx) {
                return act.clone();
              }
            }
          }
          return decide_rollout(
            st,
            ruleset,
            reg,
            &self.cfg.eval_opts,
            self.cfg.model.as_deref(),
            self.cfg.lambda,
            &self.cfg.rollout_opts,
          )
          .action
          .unwrap_or_else(end_turn_action);
        }

        let acts = enumerate_actions(st, ruleset, reg);
        if acts.len() <= 1 {
          self.reset();
          return acts.into_iter().next().unwrap_or_else(end_turn_action);
        }
        let cur_turn = st.turn;
        let cur_deck_count = st.me.deck_count.unwrap_or(-1);
        let cur_hand_counts = hand_counts_of(st);

        if self.plan_turn == cur_turn
          && !self.plan_queue.is_empty()
          && cur_deck_count == self.plan_deck_count
          && self
            .plan_hand_counts
            .as_ref()
            .is_some_and(|prev| !has_new_card_in_hand(&cur_hand_counts, prev))
        {
          let next_planned = self.plan_queue.remove(0);
          if let Some(m) = acts.iter().find(|a| a.same_action_key(&next_planned)) {
            self.plan_deck_count = cur_deck_count;
            self.plan_hand_counts = Some(cur_hand_counts);
            return m.clone();
          }
        }

        self.reset();
        let r = enumerate_turn_ends(
          st,
          ruleset,
          reg,
          &self.cfg.eval_opts,
          self.cfg.model.as_deref(),
          self.cfg.lambda,
          &self.cfg.te_config,
          &self.cfg.te_opts,
          None,
        );
        if r.exact || self.cfg.te_opts.per_first_cap > 0 {
          if let Some(idx) = r.index {
            if let Some(act) = acts.get(idx) {
              self.plan_turn = cur_turn;
              self.plan_deck_count = cur_deck_count;
              self.plan_hand_counts = Some(cur_hand_counts);
              if r.moves.len() > 1 {
                self.plan_queue = r.moves[1..].to_vec();
              }
              if act.action_type != "END_TURN" && self.plan_queue.is_empty() {
                self.plan_queue.push(end_turn_action());
              }
              return act.clone();
            }
          }
        }
        decide_rollout(
          st,
          ruleset,
          reg,
          &self.cfg.eval_opts,
          self.cfg.model.as_deref(),
          self.cfg.lambda,
          &self.cfg.rollout_opts,
        )
        .action
        .unwrap_or_else(end_turn_action)
      }
    }
  }
}

pub struct ForkDecider<'a> {
  inner: RustDecider<'a>,
  fork_a7_turns: i32,
  fork_start_turn: i32,
  use_r12_only: bool,
}

impl<'a> ForkDecider<'a> {
  pub fn new(fork_cfg: &'a CompiledDecider, fork_a7_turns: i32, use_r12_only: bool) -> Self {
    Self {
      inner: RustDecider::new(fork_cfg),
      fork_a7_turns,
      fork_start_turn: -1,
      use_r12_only,
    }
  }

  pub fn reset(&mut self) {
    self.fork_start_turn = -1;
    self.inner.reset();
  }

  pub fn decide(&mut self, st: &GameState, ruleset: &Ruleset, reg: &CardRegistry) -> Action {
    if self.use_r12_only {
      return decide_rollout(
        st,
        ruleset,
        reg,
        &self.inner.cfg.eval_opts,
        self.inner.cfg.model.as_deref(),
        self.inner.cfg.lambda,
        &self.inner.cfg.rollout_opts,
      )
      .action
      .unwrap_or_else(end_turn_action);
    }
    let cur_turn = st.turn;
    if self.fork_start_turn < 0 {
      self.fork_start_turn = cur_turn;
    }
    if self.fork_a7_turns > 0 && cur_turn >= self.fork_start_turn + self.fork_a7_turns {
      return decide_rollout(
        st,
        ruleset,
        reg,
        &self.inner.cfg.eval_opts,
        self.inner.cfg.model.as_deref(),
        self.inner.cfg.lambda,
        &self.inner.cfg.rollout_opts,
      )
      .action
      .unwrap_or_else(end_turn_action);
    }
    self.inner.decide(st, ruleset, reg)
  }
}
