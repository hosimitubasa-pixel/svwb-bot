//! Validate one unmerged Rust harvest. Argument is the prefix without .json.
use cardbot_core::decide::phi_vector::{MODEL_INPUTS, PHI_VECTOR_NAMES, PROFILE_SLOT, profile_index};
use serde::Deserialize;
use serde_json::json;
use std::{
  collections::{HashMap, HashSet},
  fs,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
  names: Vec<String>,
  dim: usize,
  samples: usize,
  valid_groups: usize,
  games: usize,
  wins: usize,
  losses: usize,
  draws: usize,
  rejects: usize,
  replay_fails: usize,
  decider_errors: usize,
}

fn read(path: &str, rows: usize, cols: usize) -> Result<Vec<f32>, String> {
  let bytes = fs::read(path).map_err(|e| format!("{path}: {e}"))?;
  if rows.checked_mul(cols).and_then(|n| n.checked_mul(4)) != Some(bytes.len()) {
    return Err(format!(
      "{path}: expected {rows} x {cols} little endian f32 values"
    ));
  }
  bytes
    .chunks_exact(4)
    .enumerate()
    .map(|(i, b)| {
      let x = f32::from_le_bytes(b.try_into().unwrap());
      if x.is_finite() {
        Ok(x)
      } else {
        Err(format!("{path}: nonfinite value at index {i}"))
      }
    })
    .collect()
}

fn validate(prefix: &str) -> Result<serde_json::Value, String> {
  let raw = fs::read(format!("{prefix}.json")).map_err(|e| e.to_string())?;
  let meta: Meta = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
  if (meta.dim != MODEL_INPUTS && meta.dim != MODEL_INPUTS + 2)
    || meta.names.len() != meta.dim
    || meta.names.iter().enumerate().any(|(i, name)| {
      name != PHI_VECTOR_NAMES[if i < MODEL_INPUTS { i } else { i + 2 }] && !(i == PROFILE_SLOT && profile_index(name).is_some())
    })
    || meta.samples == 0
    || meta.wins + meta.losses + meta.draws != meta.games
  {
    return Err("invalid feature schema or game count".into());
  }
  if meta.rejects != 0 || meta.replay_fails != 0 || meta.decider_errors != 0 {
    return Err(format!(
      "rejects={}, replayFails={}, deciderErrors={}",
      meta.rejects, meta.replay_fails, meta.decider_errors
    ));
  }
  let x = read(&format!("{prefix}.x.f32"), meta.samples, meta.dim)?;
  let y = read(&format!("{prefix}.y.f32"), meta.samples, 5)?;
  let mut games = HashSet::new();
  let mut groups = HashMap::<usize, Vec<(bool, i32)>>::new();
  let mut hold = 0;
  for (index, row) in y.chunks_exact(5).enumerate() {
    let gid = row[2] as usize;
    let dp = row[1] as usize;
    if gid as f32 != row[2]
      || dp as f32 != row[1]
      || dp / 100 != gid
      || !matches!(row[0], 0.0 | 1.0)
      || row[4].fract() != 0.0
    {
      return Err(format!("invalid label or group at row {index}"));
    }
    games.insert(gid);
    groups
      .entry(dp)
      .or_default()
      .push((row[0] == 1.0, row[4] as i32));
    if gid % 5 == 0 {
      hold += 1;
    }
  }
  if games.len() > meta.games
    || groups.len() != meta.valid_groups
    || hold == 0
    || hold == meta.samples
  {
    return Err("invalid group count or empty split".into());
  }
  let mut pairs = 0;
  let mut hold_pairs = 0;
  for (dp, g) in &groups {
    if g.len() < 2 || g.iter().all(|r| r == &g[0]) {
      return Err(format!("uninformative group {dp}"));
    }
    for (i, a) in g.iter().enumerate() {
      let strict = g[..i].iter().filter(|b| *b != a).count();
      pairs += strict;
      if (dp / 100) % 5 == 0 {
        hold_pairs += strict;
      }
    }
  }
  let flat: Vec<_> = (0..meta.dim)
    .filter(|&j| x.chunks_exact(meta.dim).all(|row| row[j] == x[j]))
    .map(|j| &meta.names[j])
    .collect();
  Ok(
    json!({"games":meta.games,"gamesWithSamples":games.len(),"dim":meta.dim,"samples":meta.samples,
    "groups":groups.len(),"trainRows":meta.samples-hold,"holdRows":hold,"pairs":pairs,
    "trainPairs":pairs-hold_pairs,"holdPairs":hold_pairs,"constantFeatures":flat}),
  )
}

fn main() -> Result<(), String> {
  let prefix = std::env::args()
    .nth(1)
    .ok_or("usage: check_samples <prefix>")?;
  println!("{}", validate(&prefix)?);
  Ok(())
}
