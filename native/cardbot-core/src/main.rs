use cardbot_core::*;
use std::io::{self, Read};
use std::process::ExitCode;

fn run() -> Result<String, String> {
  let mut args = std::env::args().skip(1);
  let command = args
    .next()
    .ok_or("Usage: cardbot-core <command> [config.json] < request.json")?;
  let config = match args.next() {
    Some(path) => std::fs::read_to_string(path).map_err(|e| e.to_string())?,
    None => String::new(),
  };
  if args.next().is_some() {
    return Err("Unexpected extra argument".into());
  }
  let handler: fn(String) -> Result<String, String> = match command.as_str() {
    "init_engine" => return init_engine(config),
    "inspect_card_flags" => {
      init_engine(config)?;
      return inspect_card_flags();
    }
    "check_action" => check_action,
    "decide_action" => decide_action,
    "rank_candidates" => rank_candidates,
    "allstar_draft" => allstar::draft,
    "allstar_pick" => allstar::pick,
    "twopick_draft" => twopick::api::draft_cli,
    "twopick_pick" => twopick::api::pick_cli,
    "compare_evaluations" => compare_evaluations,
    "eval_phi_batch" => eval_phi_batch,
    "enumerate_actions_batch" => enumerate_actions_batch,
    "apply_action_batch" => apply_action_batch,
    "eval_te_leaf_batch" => eval_te_leaf_batch,
    "search_turn_ends_batch" => search_turn_ends_batch,
    "decide_turn_end" => decide_turn_end,
    "eval_rollout_batch" => eval_rollout_batch,
    "eval_matches_batch" => eval_matches_batch,
    "pair_matches_batch" => pair_matches_batch,
    "harvest_counterfactual_batch" => harvest_counterfactual_batch,
    "simulate_game_debug" => simulate_game_debug,
    "discover_brilliant_moves_batch" => discover_brilliant_moves_batch,
    _ => return Err(format!("Unknown command: {command}")),
  };
  if !matches!(command.as_str(),"compare_evaluations"|"allstar_draft"|"allstar_pick"|"twopick_draft"|"twopick_pick") {
    init_engine(config)?;
  }
  let mut request = String::new();
  io::stdin()
    .read_to_string(&mut request)
    .map_err(|e| e.to_string())?;
  handler(request)
}

fn main() -> ExitCode {
  match run() {
    Ok(output) => {
      println!("{output}");
      ExitCode::SUCCESS
    }
    Err(error) => {
      eprintln!("{error}");
      ExitCode::FAILURE
    }
  }
}
