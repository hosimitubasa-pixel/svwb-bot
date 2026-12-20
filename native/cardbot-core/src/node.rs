use napi_derive::napi;

#[napi]
pub fn ping() -> String {
  super::ping()
}

#[napi]
pub fn init_engine(cfg_json: String) -> napi::Result<String> {
  super::init_engine(cfg_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn load_phi_model(model_key: String, model_path: String) -> napi::Result<String> {
  super::load_phi_model(model_key, model_path).map_err(napi::Error::from_reason)
}

#[napi]
pub fn eval_phi_batch(req_json: String) -> napi::Result<String> {
  super::eval_phi_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn enumerate_actions_batch(req_json: String) -> napi::Result<String> {
  super::enumerate_actions_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn apply_action_batch(req_json: String) -> napi::Result<String> {
  super::apply_action_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn inspect_card_flags() -> napi::Result<String> {
  super::inspect_card_flags().map_err(napi::Error::from_reason)
}

#[napi]
pub fn eval_te_leaf_batch(req_json: String) -> napi::Result<String> {
  super::eval_te_leaf_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn search_turn_ends_batch(req_json: String) -> napi::Result<String> {
  super::search_turn_ends_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn decide_turn_end(req_json: String) -> napi::Result<String> {
  super::decide_turn_end(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn eval_rollout_batch(req_json: String) -> napi::Result<String> {
  super::eval_rollout_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn eval_matches_batch(req_json: String) -> napi::Result<String> {
  super::eval_matches_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn pair_matches_batch(req_json: String) -> napi::Result<String> {
  super::pair_matches_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn harvest_counterfactual_batch(req_json: String) -> napi::Result<String> {
  super::harvest_counterfactual_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn simulate_game_debug(req_json: String) -> napi::Result<String> {
  super::simulate_game_debug(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn discover_brilliant_moves_batch(req_json: String) -> napi::Result<String> {
  super::discover_brilliant_moves_batch(req_json).map_err(napi::Error::from_reason)
}

#[napi]
pub fn check_action(input: String) -> napi::Result<String> {
  super::check_action(input).map_err(napi::Error::from_reason)
}

#[napi]
pub fn decide_action(input: String) -> napi::Result<String> {
  super::decide_action(input).map_err(napi::Error::from_reason)
}

#[napi]
pub fn rank_candidates(input: String) -> napi::Result<String> {
  super::rank_candidates(input).map_err(napi::Error::from_reason)
}

#[napi]
pub fn compare_evaluations(input: String) -> napi::Result<String> {
  super::compare_evaluations(input).map_err(napi::Error::from_reason)
}
