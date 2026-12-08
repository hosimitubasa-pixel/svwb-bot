use crate::core::effects::effects_of_unit;
use crate::core::registry::{extract_only_emblem_names, heal_self_leader_in_effects, CardRegistry};
use crate::core::state::{grant_flags, PlayerState, Unit};
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EvolveTargetOpts {
  pub evo_effect_w: f64,
  pub super_effect_w: f64,
  pub charge_w: f64,
  pub rush_w: f64,
  pub foe_heal_pivot: f64,
}

impl Default for EvolveTargetOpts {
  fn default() -> Self {
    Self {
      evo_effect_w: 2.0,
      super_effect_w: 2.0,
      charge_w: 1.0,
      rush_w: 0.5,
      foe_heal_pivot: 2.0,
    }
  }
}

/// 对齐 `src/decide/evolve-target.js` 的 `evolveTargetQuality(unit, opts)`。
pub fn evolve_target_quality(
  u: &Unit,
  opts: &EvolveTargetOpts,
  foe_heal: f64,
  existing_emblems: Option<&HashSet<String>>,
  reg: &CardRegistry,
) -> f64 {
  let rush_mul = if foe_heal >= opts.foe_heal_pivot { 0.0 } else { 1.0 };
  let mut q = 0.0;

  let sc_opt = if u.silenced || u.custom_effects().is_some() {
    None
  } else {
    u.card_idx
      .and_then(|idx| reg.cards.get(idx as usize))
      .or_else(|| if u.card_id.is_empty() { None } else { reg.get_by_id(&u.card_id) })
  };

  let (has_evo, has_super, redundant_evo, redundant_super) = if let Some(sc) = sc_opt {
    let red_e = sc
      .on_evolve_only_emblem_names
      .as_ref()
      .zip(existing_emblems)
      .is_some_and(|(names, ex)| !ex.is_empty() && names.iter().all(|n| ex.contains(n)));
    let red_s = sc
      .on_super_evolve_only_emblem_names
      .as_ref()
      .zip(existing_emblems)
      .is_some_and(|(names, ex)| !ex.is_empty() && names.iter().all(|n| ex.contains(n)));
    (sc.has_on_evolve, sc.has_on_super_evolve, red_e, red_s)
  } else if let Some(fx) = effects_of_unit(u, reg) {
    let on_e = fx.get("onEvolve").filter(|v| !v.is_null() && **v != serde_json::Value::Bool(false));
    let on_s = fx.get("onSuperEvolve").filter(|v| !v.is_null() && **v != serde_json::Value::Bool(false));
    let red_e = existing_emblems
      .filter(|ex| !ex.is_empty())
      .and_then(|ex| extract_only_emblem_names(on_e).map(|names| names.iter().all(|n| ex.contains(n))))
      .unwrap_or(false);
    let red_s = existing_emblems
      .filter(|ex| !ex.is_empty())
      .and_then(|ex| extract_only_emblem_names(on_s).map(|names| names.iter().all(|n| ex.contains(n))))
      .unwrap_or(false);
    (on_e.is_some(), on_s.is_some(), red_e, red_s)
  } else {
    (false, false, false, false)
  };

  if has_super && u.super_evolved && !redundant_super {
    q += opts.super_effect_w;
  }
  if has_evo && !redundant_evo {
    q += opts.evo_effect_w;
  }

  let all_grants = u.grants | u.temp_grants;
  if (all_grants & grant_flags::CAN_HIT_LEADER) != 0 {
    q += opts.charge_w * rush_mul;
  } else if (all_grants & grant_flags::RUSH) != 0 {
    q += opts.rush_w * rush_mul;
  }

  q
}

/// 对齐 `src/decide/evolve-target.js` 的 `foeHealScore(foe, healNames)`。
pub fn foe_heal_score(foe: &PlayerState, reg: &CardRegistry) -> f64 {
  if reg.leader_heal_by_name.is_empty() {
    return 0.0;
  }
  let mut s = 0.0;
  for nm in foe.cold.cemetery_names.iter() {
    if let Some(&w) = reg.leader_heal_by_name.get(nm) {
      s += w;
    }
  }
  for u in foe.board.iter() {
    if u.silenced {
      continue;
    }
    if let Some(custom) = u.custom_effects() {
      if heal_self_leader_in_effects(custom) {
        s += 1.0;
      }
      continue;
    }
    let sc_opt = u
      .card_idx
      .and_then(|idx| reg.cards.get(idx as usize))
      .or_else(|| if u.card_id.is_empty() { None } else { reg.get_by_id(&u.card_id) });
    if sc_opt.is_some_and(|sc| sc.heal_self_leader_effect) {
      s += 1.0;
    }
  }
  s
}
