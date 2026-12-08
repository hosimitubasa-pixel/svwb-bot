use crate::core::dynamic::{gate_satisfied, resolve_value_json, GateCtx};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{PlayerState, Unit};
use serde_json::Value;
use std::collections::HashSet;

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
