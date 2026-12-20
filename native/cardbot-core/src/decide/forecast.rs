//! Estimate next-turn key plays from public information only.
use crate::core::{registry::CardRegistry, ruleset::Ruleset, state::PlayerState};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::OnceLock};

#[derive(Deserialize)]
struct Rate {
  cls: String,
  pp: i32,
  id: String,
  hits: u32,
  turns: u32,
  contexts: BTreeMap<String, [u32; 2]>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Forecast {
  pub card_id: String,
  pub name: String,
  pub next_pp: i32,
  pub play_rate: f64,
  pub observed_turns: u32,
}

pub fn forecast(
  opp: &PlayerState,
  rs: &Ruleset,
  reg: &CardRegistry,
  limit: usize,
) -> Vec<Forecast> {
  if limit == 0 || opp.cold.hero_class.is_empty() {
    return Vec::new();
  }
  static RATES: OnceLock<Vec<Rate>> = OnceLock::new();
  let rows = RATES
    .get_or_init(|| serde_json::from_str(include_str!("key_rates.json")).expect("key rate table"));
  let pp = (opp.max_resource + 1).clamp(1, rs.resource_max);
  let mut out = Vec::new();
  for row in rows
    .iter()
    .filter(|r| r.pp == pp && r.cls == opp.cold.hero_class.as_ref())
  {
    let Some(sc) = reg.get_by_id(&row.id) else {
      continue;
    };
    if sc.cost > pp || row.turns == 0 {
      continue;
    }
    // Shrink sparse contexts towards the class rate. Use a single marker to
    // avoid counting correlated permanents as independent observations.
    let base = row.hits as f64 / (row.turns as f64 + 2.0);
    let rate = opp
      .board
      .iter()
      .chain(opp.amulets.iter())
      .filter_map(|u| row.contexts.get(u.card_id.as_ref()))
      .max_by_key(|v| v[1])
      .map_or(base, |&[hits, n]| {
        (hits as f64 + 8.0 * base) / (n as f64 + 8.0)
      });
    out.push(Forecast {
      card_id: row.id.clone(),
      name: sc.name.clone(),
      next_pp: pp,
      play_rate: rate,
      observed_turns: row.turns,
    });
  }
  out.sort_by(|a, b| {
    b.play_rate
      .total_cmp(&a.play_rate)
      .then(a.card_id.cmp(&b.card_id))
  });
  out.truncate(limit.min(3));
  out
}
