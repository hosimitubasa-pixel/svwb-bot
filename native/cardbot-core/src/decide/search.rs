use crate::core::legality::{apply_action_locally, enumerate_actions};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{grant_flags, Action, GameState, Unit};
use crate::core::states::has_grant;
use crate::decide::heuristic::{
  grants_value_mask_fast, score_action_gs, EvalOpts, ResolvedKeywords,
};
use crate::profile::{self, Bucket};

pub const SEARCH_THREAT_WEIGHT: f64 = 0.5;
pub const SEARCH_FACE_AGAINST_ME: f64 = 1.1;
pub const SEARCH_MAIM_RATIO: f64 = 0.25;
pub const SEARCH_LETHAL: f64 = 1000.0;
pub const SEARCH_LETHAL_PLAN_BONUS: f64 = 5000.0;

#[derive(Debug, Clone, Copy, Default)]
pub struct OpponentSwing {
  pub gain: f64,
  pub lethal: bool,
}

#[derive(Clone, Copy, Default)]
struct SwingUnit {
  atk: i32,
  hp: i32,
  kw_val: f64,
  is_guard: bool,
}

impl SwingUnit {
  #[inline]
  fn from_unit(u: &Unit) -> Self {
    let is_guard = has_grant(u, grant_flags::GUARD)
      || (!u.keywords.is_empty() && u.keywords.iter().any(|k| k == "守护"));
    // 注意 JS `unitValue` 调用默认 `boardValue([u])`（atkWeight=1.5, hpWeight=0.5, KEYWORD_VALUE）
    let kw_val = grants_value_mask_fast(u.grants, u.extra_grants(), &ResolvedKeywords::DEFAULT);
    Self {
      atk: u.attack,
      hp: u.health,
      kw_val,
      is_guard,
    }
  }

  /// 对齐 JS `unitValue(u) = boardValue([u])`：必须按**当前**血量取值——
  /// 目标被前一个攻击者打残后价值会下降，预算成常量会偏离 `search.js`。
  #[inline]
  fn value(&self) -> f64 {
    ((self.atk as f64) * 1.5 + (self.hp as f64) * 0.5) + self.kw_val
  }
}

fn eval_swing_slices(mine: &mut [SwingUnit], theirs: &mut [SwingUnit], start_hp: i32) -> OpponentSwing {
  if theirs.len() > 1 {
    theirs.sort_unstable_by(|a, b| b.atk.cmp(&a.atk));
  }

  let mut hp = start_hp as f64;
  let mut gain = 0.0_f64;
  let mut guard_count = mine.iter().filter(|u| u.is_guard).count();

  for attacker in theirs.iter_mut() {
    if hp <= 0.0 {
      break;
    }
    let atk = attacker.atk.max(0);
    if atk <= 0 || attacker.hp <= 0 {
      continue;
    }

    let has_guard = guard_count > 0;
    let mut best_idx: Option<usize> = None;
    let mut best_g = f64::NEG_INFINITY;
    let mut best_killed = false;
    let mut best_att_dies = false;

    let atk_val = attacker.value();
    for (ti, target) in mine.iter().enumerate() {
      if target.hp <= 0 {
        continue;
      }
      if has_guard && !target.is_guard {
        continue;
      }
      let target_hp = target.hp.max(0);
      let killed = atk >= target_hp;
      let back = target.atk.max(0);
      let attacker_dies = back >= attacker.hp;
      let tv = target.value();
      let killed_value = if killed {
        tv
      } else {
        tv * SEARCH_MAIM_RATIO * ((atk as f64) / (target_hp.max(1) as f64))
      };
      let loss_value = if attacker_dies { atk_val } else { 0.0 };
      let g = killed_value - loss_value;
      if best_idx.is_none() || g > best_g {
        best_idx = Some(ti);
        best_g = g;
        best_killed = killed;
        best_att_dies = attacker_dies;
      }
    }

    let face_gain = if has_guard {
      f64::NEG_INFINITY
    } else {
      (atk as f64) * SEARCH_FACE_AGAINST_ME
    };

    if face_gain > best_g {
      hp -= atk as f64;
      gain += face_gain;
      continue;
    }
    let Some(ti) = best_idx else {
      continue;
    };

    gain += best_g;
    if best_killed {
      mine[ti].hp = 0;
      if mine[ti].is_guard {
        guard_count -= 1;
      }
    } else {
      mine[ti].hp = (mine[ti].hp - atk).max(0);
    }
    if best_att_dies {
      attacker.hp = 0;
    }
  }

  OpponentSwing {
    gain,
    lethal: hp <= 0.0,
  }
}

/// 对齐 `src/decide/search.js` 的 `opponentSwing(next)`。
#[inline]
pub fn opponent_swing(next: &GameState) -> OpponentSwing {
  let _p_swing = profile::scope(Bucket::LeafSwing);
  if next.opponent.board.is_empty() {
    return OpponentSwing {
      gain: 0.0,
      lethal: next.me.health <= 0,
    };
  }
  const STACK_CAP: usize = 12;
  if next.me.board.len() <= STACK_CAP && next.opponent.board.len() <= STACK_CAP {
    let mut theirs_buf = [SwingUnit::default(); STACK_CAP];
    let mut theirs_len = 0_usize;
    for u in next.opponent.board.iter() {
      if u.health > 0 {
        theirs_buf[theirs_len] = SwingUnit::from_unit(u);
        theirs_len += 1;
      }
    }
    if theirs_len == 0 {
      return OpponentSwing {
        gain: 0.0,
        lethal: next.me.health <= 0,
      };
    }
    let mut mine_buf = [SwingUnit::default(); STACK_CAP];
    let mut mine_len = 0_usize;
    for u in next.me.board.iter() {
      if u.health > 0 {
        mine_buf[mine_len] = SwingUnit::from_unit(u);
        mine_len += 1;
      }
    }
    return eval_swing_slices(
      &mut mine_buf[..mine_len],
      &mut theirs_buf[..theirs_len],
      next.me.health,
    );
  }
  let mut theirs: Vec<SwingUnit> = next
    .opponent
    .board
    .iter()
    .filter(|u| u.health > 0)
    .map(SwingUnit::from_unit)
    .collect();
  if theirs.is_empty() {
    return OpponentSwing {
      gain: 0.0,
      lethal: next.me.health <= 0,
    };
  }
  let mut mine: Vec<SwingUnit> = next
    .me
    .board
    .iter()
    .filter(|u| u.health > 0)
    .map(SwingUnit::from_unit)
    .collect();
  eval_swing_slices(&mut mine, &mut theirs, next.me.health)
}

pub fn apply_lethal_plan(state: &GameState, actions: &[Action], scores: &mut [f64]) -> bool {
  let opp_hp = state.opponent.health;
  if opp_hp <= 0 {
    return false;
  }
  let mut lb = 0_i32;
  let mut face_buf = [0_usize; 12];
  let mut face_len = 0_usize;
  let mut face_heap: Option<Vec<usize>> = None;
  for (i, a) in actions.iter().enumerate() {
    if a.action_type != "ATTACK" || a.target_kind.as_deref() != Some("LEADER") {
      continue;
    }
    if let Some(u) = a.attacker_index.and_then(|ai| state.me.board.get(ai)) {
      lb += u.attack.max(0);
    }
    if let Some(h) = face_heap.as_mut() {
      h.push(i);
    } else if face_len < 12 {
      face_buf[face_len] = i;
      face_len += 1;
    } else {
      let mut h = Vec::with_capacity(20);
      h.extend_from_slice(&face_buf);
      h.push(i);
      face_heap = Some(h);
    }
  }
  let idxs: &[usize] = face_heap.as_deref().unwrap_or(&face_buf[..face_len]);
  if idxs.is_empty() || lb < opp_hp {
    return false;
  }
  for &i in idxs {
    scores[i] += SEARCH_LETHAL_PLAN_BONUS;
  }
  true
}

pub fn score_candidates(
  state: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  search_mode: bool,
  opts: &EvalOpts,
  lethal_plan: bool,
) -> (Vec<Action>, Vec<f64>) {
  let actions = enumerate_actions(state, ruleset, reg);
  let mut scores = Vec::with_capacity(actions.len());
  for action in &actions {
    let next = apply_action_locally(state, action, ruleset, reg);
    let base = score_action_gs(state, action, &next, opts, reg);
    if !search_mode || base.abs() >= SEARCH_LETHAL {
      scores.push(base);
    } else {
      let swing = opponent_swing(&next);
      scores.push(if swing.lethal {
        base - SEARCH_LETHAL
      } else {
        base - swing.gain * SEARCH_THREAT_WEIGHT
      });
    }
  }
  if lethal_plan {
    apply_lethal_plan(state, &actions, &mut scores);
  }
  (actions, scores)
}

#[inline]
pub fn argmax_index(scores: &[f64]) -> usize {
  let mut best = 0;
  for i in 1..scores.len() {
    if scores[i] > scores[best] {
      best = i;
    }
  }
  best
}
