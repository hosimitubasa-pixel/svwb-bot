use super::*;
use crate::core::legality::validate_action;
use crate::decide::heuristic::score_action_gs;
use crate::sim::decider::{CompiledDecider, DeciderSpec, RustDecider};
use std::collections::HashSet;

#[derive(Deserialize)]
struct Request {
  state: Value,
  action: Option<Value>,
  decider: Option<DeciderSpec>,
  limit: Option<usize>,
}

fn read(req: &str) -> EngineResult<(Arc<EngineHandle>, GameState, Request)> {
  let eng = current_engine()?;
  let req: Request = serde_json::from_str(req).map_err(|e| e.to_string())?;
  let state = GameState::from_json(&req.state, &eng.registry);
  Ok((eng, state, req))
}

pub fn check_action(input: String) -> EngineResult<String> {
  let (eng, state, req) = read(&input)?;
  let result = match serde_json::from_value::<Action>(req.action.unwrap_or_default()) {
    Err(_) => json!({"ok":false,"reason":"malformed"}),
    Ok(a) if validate_action(&state, &a, &eng.ruleset, &eng.registry) => json!({"ok":true}),
    _ => json!({"ok":false,"reason":"illegal_stale_state"}),
  };
  Ok(result.to_string())
}

pub fn decide_action(input: String) -> EngineResult<String> {
  let (eng, state, req) = read(&input)?;
  let spec = req.decider.ok_or("missing decider")?;
  if !matches!(spec.arm.as_str(), "heur" | "heurTuned" | "r12mix" | "te") {
    return Err(format!("unknown decision arm: {}", spec.arm));
  }
  let cfg = {
    let models = eng.models.read().map_err(|_| "model lock poisoned")?;
    CompiledDecider::from_spec(&spec, &models)?
  };
  let action = RustDecider::new(&cfg).decide(&state, &eng.ruleset, &eng.registry);
  serde_json::to_string(&action).map_err(|e| e.to_string())
}

pub fn rank_candidates(input: String) -> EngineResult<String> {
  let (eng, state, req) = read(&input)?;
  let mut seen = HashSet::new();
  let opts = EvalOpts::default();
  let mut ranked = Vec::new();
  for a in enumerate_actions(&state, &eng.ruleset, &eng.registry) {
    if a.action_type == "PLAY_CARD" {
      let id = a
        .hand_index
        .and_then(|i| state.me.hand_slice().get(i))
        .map(|c| c.card_id.clone());
      let modes = a
        .mode_indexes
        .clone()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| a.mode_index.into_iter().collect());
      let key = (
        id,
        a.target_zone.clone(),
        a.target_index,
        modes,
        a.play_mode.clone(),
      );
      if !seen.insert(key) {
        continue;
      }
    }
    let next = apply_action_locally(&state, &a, &eng.ruleset, &eng.registry);
    let score = score_action_gs(&state, &a, &next, &opts, &eng.registry);
    ranked.push((a, score, next));
  }
  ranked.sort_by(|a, b| b.1.total_cmp(&a.1));
  let limit = req.limit.unwrap_or(ranked.len());
  if limit > 0 && ranked.len() > limit {
    if let Some(i) = ranked
      .iter()
      .position(|x| x.0.action_type == eng.ruleset.end_turn_action_type)
    {
      if i >= limit {
        ranked.swap(i, limit - 1);
      }
    }
  }
  let result: Vec<_> = ranked.into_iter().take(limit).enumerate().map(|(i,(action,score,next))|
    json!({"id":format!("A{}", i+1),"action":action,"score":score,"next":next.to_parity_json()})
  ).collect();
  Ok(Value::Array(result).to_string())
}
