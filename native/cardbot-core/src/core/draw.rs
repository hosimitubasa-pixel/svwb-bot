use crate::core::deck::DeckCard;
use crate::core::dynamic::{cls_name_matches, gate_satisfied, resolve_value_json, GateCtx};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{HandCard, PlayerState, Unit};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone, Default)]
pub struct DrawApplyResult {
  pub drawn: i32,
  pub discarded: i32,
  pub fatigue: i32,
  pub drawn_cards: Vec<Arc<HandCard>>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DrawSimResult {
  pub drawn: i32,
  pub discarded: i32,
  pub fatigue: i32,
}

#[inline]
pub fn hand_max_of(ruleset: &Ruleset) -> usize {
  if ruleset.hand_max > 0 {
    ruleset.hand_max
  } else {
    9
  }
}

/// 抽牌张数的动态来源 `countSpec`（对齐 `src/core/draw.js` `countOf`）。
/// 返回 `Some(Some(n))` = 物化成功，`Some(None)` = 未声明，`None` = 形状/计数器名非法（跳过）。
fn count_of(op: &Value, ruleset: &Ruleset, self_side: Option<&PlayerState>) -> Option<Option<i32>> {
  let Some(spec) = op.get("countSpec") else {
    return Some(None);
  };
  if spec.is_null() {
    return Some(None);
  }
  let obj = spec.as_object()?;
  let name = obj.get("counter").and_then(|v| v.as_str()).unwrap_or("");
  if name.is_empty() || !ruleset.counters.contains_key(name) {
    return None;
  }
  let v = resolve_value_json(Some(spec), self_side, None);
  if !v.is_finite() || v < 0.0 {
    return None;
  }
  Some(Some(v.trunc() as i32))
}

/// 浅模拟用纯计数抽牌（对齐 `src/core/draw.js` `simulateDrawCounts`）。
pub fn simulate_draw_counts(
  deck_count: Option<i32>,
  hand_count: i32,
  ops: &[Value],
  ruleset: &Ruleset,
  self_side: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  target: &str,
  spent: &HashSet<String>,
  reg: &CardRegistry,
) -> DrawSimResult {
  let max = hand_max_of(ruleset) as i32;
  let mut deck = deck_count.unwrap_or(9999).max(0);
  let mut hand = hand_count.max(0);
  let mut drawn = 0_i32;
  let mut discarded = 0_i32;
  let mut fatigue = 0_i32;

  let want_foe = target == "foe";
  let gate_ctx = GateCtx {
    ruleset: Some(ruleset),
    reg: Some(reg),
    ..GateCtx::default()
  };

  for op in ops {
    if op.get("op").and_then(|v| v.as_str()) != Some("draw") {
      continue;
    }
    let is_foe = op.get("to").and_then(|v| v.as_str()) == Some("foe");
    if is_foe != want_foe {
      continue;
    }
    let Some(dyn_opt) = count_of(op, ruleset, self_side) else {
      continue;
    };
    if dyn_opt == Some(0) {
      continue;
    }
    if let Some(gate) = op.get("gate").filter(|g| !g.is_null()) {
      if !gate_satisfied(Some(gate), self_side, self_unit, foe, ruleset, spent, &gate_ctx) {
        continue;
      }
    }
    let count = match dyn_opt {
      Some(n) => n,
      None => {
        let raw = op.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
        if raw.is_finite() && raw > 0.0 {
          raw.trunc() as i32
        } else {
          1
        }
      }
    };
    for _ in 0..count {
      if deck <= 0 {
        fatigue += 1;
        continue;
      }
      deck -= 1;
      if hand >= max {
        discarded += 1;
        continue;
      }
      hand += 1;
      drawn += 1;
    }
  }

  DrawSimResult {
    drawn,
    discarded,
    fatigue,
  }
}

/// 疲劳累计伤害：第 k 次失败抽牌造成 k 点，返回总伤害（对齐 `src/core/draw.js` `fatigueDamageSum`）。
pub fn fatigue_damage_sum(from_count: i32, times: i32) -> i32 {
  let start = from_count.max(0);
  let n = times.max(0);
  let mut total = 0_i32;
  for i in 1..=n {
    total += start + i;
  }
  total
}

fn cost_eq_of(op: &Value, ruleset: &Ruleset, self_side: Option<&PlayerState>) -> Option<Option<i32>> {
  let Some(spec) = op.get("costEqSpec").filter(|s| !s.is_null()) else {
    let static_eq = op
      .get("costEq")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite())
      .map(|f| f.trunc() as i32);
    return Some(static_eq);
  };
  let obj = spec.as_object()?;
  let name = obj.get("counter").and_then(|v| v.as_str()).unwrap_or("");
  if name.is_empty() || !ruleset.counters.contains_key(name) {
    return None;
  }
  let v = resolve_value_json(Some(spec), self_side, None);
  if !v.is_finite() || v < 0.0 {
    return None;
  }
  Some(Some(v.trunc() as i32))
}

fn draw_matches(entry: &DeckCard, op: &Value, cost_eq: Option<i32>) -> bool {
  if let Some(nm) = op.get("name").and_then(|v| v.as_str()) {
    if entry.name.as_ref() != nm {
      return false;
    }
  }
  if let Some(ty) = op.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if entry.raw_type != ty {
      return false;
    }
  }
  if let Some(mc) = op.get("maxCost").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
    if (entry.cost as f64) > mc {
      return false;
    }
  }
  if let Some(mnc) = op.get("minCost").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
    let orig = entry.original_cost.unwrap_or(entry.cost) as f64;
    if orig < mnc {
      return false;
    }
  }
  if let Some(ceq) = cost_eq {
    if entry.cost != ceq {
      return false;
    }
  }
  if let Some(heq) = op.get("healthEq").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
    if entry.health != (heq.trunc() as i32) {
      return false;
    }
  }
  if let Some(tr) = op.get("tribe").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if !entry.tribe.iter().any(|t| t == tr) {
      return false;
    }
  }
  if let Some(cls) = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if !cls_name_matches(&entry.cls, cls) {
      return false;
    }
  }
  if let Some(kw) = op.get("keyword").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if !entry.keywords.iter().any(|k| k == kw) {
      return false;
    }
  }
  true
}

/// 真实抽牌结算（对齐 `src/core/draw.js` `applyDrawOps`）。
#[allow(clippy::too_many_arguments)]
pub fn apply_draw_ops(
  pile: &mut Vec<DeckCard>,
  hand: &mut Vec<Arc<HandCard>>,
  ops: &[Value],
  ruleset: &Ruleset,
  reg: &CardRegistry,
  self_side: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  target: &str,
  spent: &HashSet<String>,
  hand_cards_own: Option<&[Arc<HandCard>]>,
  hand_cards_foe: Option<&[Arc<HandCard>]>,
) -> DrawApplyResult {
  let max = hand_max_of(ruleset);
  let mut res = DrawApplyResult::default();
  let want_foe = target == "foe";
  let gate_ctx = GateCtx {
    ruleset: Some(ruleset),
    reg: Some(reg),
    hand_cards_own,
    hand_cards_foe,
    ..GateCtx::default()
  };

  for raw_op in ops {
    if raw_op.get("op").and_then(|v| v.as_str()) != Some("draw") {
      continue;
    }
    let is_foe = raw_op.get("to").and_then(|v| v.as_str()) == Some("foe");
    if is_foe != want_foe {
      continue;
    }
    let Some(dyn_cost) = cost_eq_of(raw_op, ruleset, self_side) else {
      continue;
    };
    let Some(dyn_count) = count_of(raw_op, ruleset, self_side) else {
      continue;
    };
    if dyn_count == Some(0) {
      continue;
    }
    if let Some(gate) = raw_op.get("gate").filter(|g| !g.is_null()) {
      if !gate_satisfied(Some(gate), self_side, self_unit, foe, ruleset, spent, &gate_ctx) {
        continue;
      }
    }

    let count = match dyn_count {
      Some(n) => n,
      None => {
        let raw = raw_op.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
        if raw.is_finite() && raw > 0.0 {
          raw.trunc() as i32
        } else {
          1
        }
      }
    };
    let distinct = raw_op.get("distinct").and_then(|v| v.as_bool()) == Some(true);
    let filtered = raw_op.get("type").is_some_and(|v| !v.is_null())
      || raw_op.get("tribe").is_some_and(|v| !v.is_null())
      || raw_op.get("cls").is_some_and(|v| !v.is_null())
      || raw_op.get("maxCost").is_some_and(|v| !v.is_null())
      || raw_op.get("minCost").is_some_and(|v| !v.is_null())
      || dyn_cost.is_some()
      || raw_op.get("healthEq").is_some_and(|v| !v.is_null())
      || raw_op.get("name").is_some_and(|v| !v.is_null())
      || distinct;

    let cost_delta = raw_op
      .get("costDelta")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite())
      .map(|f| f.trunc() as i32)
      .unwrap_or(0);
    let hand_kw = raw_op
      .get("handKeyword")
      .and_then(|v| v.as_str())
      .filter(|s| !s.is_empty());

    let push_drawn = |raw_card: &DeckCard,
                      hand: &mut Vec<Arc<HandCard>>,
                      drawn_cards: &mut Vec<Arc<HandCard>>| {
      let mut card = raw_card.to_hand_card(ruleset);
      if cost_delta != 0 {
        card.cost = (card.cost + cost_delta).max(0);
      }
      if let Some(kw) = hand_kw {
        if !card.keywords.iter().any(|k| k == kw) {
          let mut kws = (*card.keywords).clone();
          kws.push(kw.to_string());
          card.keywords = Arc::new(kws);
        }
      }
      let h_arc = Arc::new(card);
      hand.push(h_arc.clone());
      drawn_cards.push(h_arc);
    };

    if raw_op.get("all").and_then(|v| v.as_bool()) == Some(true) && filtered {
      loop {
        if pile.is_empty() || hand.len() >= max {
          break;
        }
        let Some(at) = pile.iter().position(|c| draw_matches(c, raw_op, dyn_cost)) else {
          break;
        };
        let hit = pile.remove(at);
        push_drawn(&hit, hand, &mut res.drawn_cards);
        res.drawn += 1;
      }
      continue;
    }

    let mut seen: HashSet<String> = HashSet::new();
    for _ in 0..count {
      if pile.is_empty() {
        res.fatigue += 1;
        continue;
      }
      if filtered {
        let Some(at) = pile.iter().position(|c| {
          draw_matches(c, raw_op, dyn_cost) && !(distinct && seen.contains(c.name.as_ref()))
        }) else {
          break;
        };
        let hit = pile.remove(at);
        if distinct {
          seen.insert(hit.name.to_string());
        }
        if hand.len() >= max {
          res.discarded += 1;
          continue;
        }
        push_drawn(&hit, hand, &mut res.drawn_cards);
        res.drawn += 1;
        continue;
      }
      let hit = pile.remove(0);
      if hand.len() >= max {
        res.discarded += 1;
        continue;
      }
      push_drawn(&hit, hand, &mut res.drawn_cards);
      res.drawn += 1;
    }
  }

  res
}
