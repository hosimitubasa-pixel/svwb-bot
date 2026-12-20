use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Game {
  game_idx: usize,
  #[serde(default)]
  opp_index: usize,
  winner: Option<String>,
}

impl Game {
  fn score(&self) -> f64 {
    match self.winner.as_deref() {
      Some("me") => 1.0,
      Some("opponent") => 0.0,
      _ => 0.5,
    }
  }
}

#[derive(Deserialize)]
struct Comparison {
  candidate: Vec<Game>,
  baseline: Vec<Game>,
  weights: Vec<Option<f64>>,
  delta: f64,
}

pub fn compare_evaluations(input: String) -> Result<String, String> {
  let request: Comparison = serde_json::from_str(&input).map_err(|e| e.to_string())?;
  let baseline: HashMap<_, _> = request
    .baseline
    .iter()
    .map(|g| (g.game_idx, g.score()))
    .collect();
  let mut groups = Vec::<(usize, Vec<f64>)>::new();
  let mut indices = HashMap::new();
  for game in request.candidate {
    if let Some(base) = baseline.get(&game.game_idx) {
      let group = *indices.entry(game.opp_index).or_insert_with(|| {
        groups.push((game.opp_index, Vec::new()));
        groups.len() - 1
      });
      groups[group].1.push(game.score() - base);
    }
  }
  let (mut pairs, mut weight, mut sum, mut variance) = (0usize, 0., 0., 0.);
  for (opp, diffs) in groups {
    pairs += diffs.len();
    let n = diffs.len() as f64;
    let w = request.weights.get(opp).copied().flatten().unwrap_or(1.);
    let mean = diffs.iter().sum::<f64>() / n;
    weight += w;
    sum += mean * w;
    if n > 1. {
      let s2 = diffs.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / (n - 1.);
      variance += w * w * (s2 / n);
    }
  }
  let (diff, se) = if weight > 0. {
    (sum / weight, variance.sqrt() / weight)
  } else {
    (0., 0.)
  };
  Ok(
    json!({"pairs":pairs,"pairedDiff":diff,"pairedSe":se,
    "tStat":if se>1e-9 {diff/se} else {0.},"compDiff":request.delta})
    .to_string(),
  )
}
