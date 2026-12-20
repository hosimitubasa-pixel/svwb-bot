mod decision_api;
pub use decision_api::{check_action, decide_action, rank_candidates};
pub use sim::compare::compare_evaluations;
pub mod core;
pub mod decide;
pub mod profile;
pub mod sim;
pub mod allstar;
pub mod twopick;

/// 全局分配器：mimalloc 取代 Windows 默认 LFH 堆。搜索热点里 `GameState::clone()`
/// （`Arc::make_mut`）与大量短命 `Vec`/`String` 走这条路径，默认堆抖动明显。
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

use crate::core::legality::{apply_action_locally, enumerate_actions};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, GameState, StateInput};
use crate::decide::heuristic::{position_value, EvalOpts};
use crate::decide::phi_learned::{base_leaf_value_gs, phi_learned_score, PhiModel, PHI_LEARNED_TERMINAL};
use crate::decide::phi_vector::{phi_vector, phi_vector_score, IDX_TERMINAL};
use crate::decide::rollout::{decide_rollout, RolloutDecision, RolloutOpts};
use crate::decide::te_leaf::{eval_te_leaf, TeLeafConfig, TeRootSnapshot};
use crate::decide::turn_ends::{enumerate_turn_ends, TurnEndsOpts, TurnEndsResult};
#[cfg(feature = "node")]
mod node;

type EngineResult<T> = Result<T, String>;

fn engine_error(message: impl Into<String>) -> String {
  message.into()
}
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, OnceLock, RwLock};
use std::time::Instant;

struct EngineHandle {
  registry: Arc<CardRegistry>,
  ruleset: Arc<Ruleset>,
  models: RwLock<HashMap<String, Arc<PhiModel>>>,
}

static ENGINE: OnceLock<RwLock<Option<Arc<EngineHandle>>>> = OnceLock::new();

fn engine_slot() -> &'static RwLock<Option<Arc<EngineHandle>>> {
  ENGINE.get_or_init(|| RwLock::new(None))
}

fn current_engine() -> EngineResult<Arc<EngineHandle>> {
  let guard = engine_slot()
    .read()
    .map_err(|_| engine_error("引擎状态锁中毒"))?;
  guard
    .as_ref()
    .cloned()
    .ok_or_else(|| engine_error("引擎尚未初始化，请先调用 initEngine"))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct InitConfig {
  cards_path: Option<String>,
  emblems_path: Option<String>,
  ruleset_path: Option<String>,
  models: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalBatchRequest {
  items: Vec<EvalBatchItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalBatchItem {
  state: StateInput,
  #[serde(default)]
  opts: EvalOpts,
  #[serde(default)]
  model_keys: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EvalBatchResultItem {
  phi_vec: Vec<f32>,
  position_value: f64,
  phi_vec_score: f64,
  model_scores: HashMap<String, f64>,
}

pub fn ping() -> String {
  "cardbot-core ok".to_string()
}

pub fn init_engine(cfg_json: String) -> EngineResult<String> {
  let cfg: InitConfig = if cfg_json.trim().is_empty() {
    InitConfig::default()
  } else {
    serde_json::from_str(&cfg_json)
      .map_err(|e| engine_error(format!("initEngine 配置 JSON 解析失败: {}", e)))?
  };

  let cards_path = cfg
    .cards_path
    .as_deref()
    .unwrap_or("data/cards/sv-cards.json");
  let emblems_path = cfg
    .emblems_path
    .as_deref()
    .unwrap_or("data/emblems.json");
  let ruleset_path = cfg
    .ruleset_path
    .as_deref()
    .unwrap_or("data/rulesets/svwb.json");

  let mut registry = CardRegistry::load_from_paths(Path::new(cards_path), Path::new(emblems_path))
    .map_err(engine_error)?;
  let ruleset = Ruleset::load_from_path(Path::new(ruleset_path))
    .map_err(engine_error)?;
  registry.compile_fast_batches(&ruleset);

  let mut models_map = HashMap::new();
  let mut loaded_keys = Vec::new();
  for (key, path) in cfg.models {
    let model = PhiModel::load_from_path(Path::new(&path)).map_err(engine_error)?;
    models_map.insert(key.clone(), Arc::new(model));
    loaded_keys.push(key);
  }
  loaded_keys.sort();

  let cards_count = registry.cards.len();
  let emblems_count = registry.emblems.len();
  let compiled_ops_count = registry.stats.compiled_ops_count;
  let unknown_ops_count = registry.stats.unknown_ops_count;
  let unknown_op_keys: Vec<String> = registry.stats.unknown_op_keys.iter().cloned().collect();

  let handle = Arc::new(EngineHandle {
    registry: Arc::new(registry),
    ruleset: Arc::new(ruleset),
    models: RwLock::new(models_map),
  });

  let mut slot = engine_slot()
    .write()
    .map_err(|_| engine_error("引擎状态锁中毒"))?;
  *slot = Some(handle);

  Ok(
    json!({
      "ok": true,
      "cardsCount": cards_count,
      "emblemsCount": emblems_count,
      "compiledOpsCount": compiled_ops_count,
      "unknownOpsCount": unknown_ops_count,
      "unknownOpKeys": unknown_op_keys,
      "modelsLoaded": loaded_keys,
    })
    .to_string(),
  )
}

pub fn load_phi_model(model_key: String, model_path: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let model =
    PhiModel::load_from_path(Path::new(&model_path)).map_err(engine_error)?;
  let meta = model.meta().clone();
  {
    let mut guard = eng
      .models
      .write()
      .map_err(|_| engine_error("模型表锁中毒"))?;
    guard.insert(model_key.clone(), Arc::new(model));
  }
  Ok(
    json!({
      "ok": true,
      "modelKey": model_key,
      "kind": meta.kind,
      "dim": meta.dim,
      "hidden": meta.hidden,
      "grownFrom": meta.grown_from,
    })
    .to_string(),
  )
}

pub fn eval_phi_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: EvalBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("evalPhiBatch 请求 JSON 解析失败: {}", e)))?;

  let models_guard = eng
    .models
    .read()
    .map_err(|_| engine_error("模型表锁中毒"))?;

  let t0 = Instant::now();
  let mut results = Vec::with_capacity(req.items.len());
  for item in &req.items {
    let vec = phi_vector(&item.state, &item.opts, &eng.registry);
    let pos_val = position_value(&item.state, &item.opts, &eng.registry);
    let vec_score = phi_vector_score(&vec);

    let mut model_scores = HashMap::with_capacity(item.model_keys.len());
    let term = vec[IDX_TERMINAL];
    for mk in &item.model_keys {
      let model = models_guard
        .get(mk)
        .ok_or_else(|| engine_error(format!("未加载的模型键: {}", mk)))?;
      let score = if term > 0.0 {
        PHI_LEARNED_TERMINAL
      } else if term < 0.0 {
        -PHI_LEARNED_TERMINAL
      } else {
        if model.film().is_none() && model.meta().unified_board == item.opts.unified_board {
          phi_learned_score(&vec, model)
        } else {
          crate::decide::phi_learned::learned_phi_value(&item.state, &item.opts, model, &eng.registry)
        }
      };
      model_scores.insert(mk.clone(), score);
    }

    results.push(EvalBatchResultItem {
      phi_vec: vec.to_vec(),
      position_value: pos_val,
      phi_vec_score: vec_score,
      model_scores,
    });
  }
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("evalPhiBatch 序列化失败: {}", e)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EnumerateActionsBatchRequest {
  states: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EnumerateActionsBatchItem {
  keys: Vec<String>,
  actions: Vec<Action>,
}

pub fn enumerate_actions_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: EnumerateActionsBatchRequest = serde_json::from_str(&req_json).map_err(|e| {
    engine_error(format!("enumerateActionsBatch 请求 JSON 解析失败: {}", e))
  })?;

  let t0 = Instant::now();
  let mut results = Vec::with_capacity(req.states.len());
  for st_val in &req.states {
    let gs = GameState::from_json(st_val, &eng.registry);
    let actions = enumerate_actions(&gs, &eng.ruleset, &eng.registry);
    let keys: Vec<String> = actions.iter().map(|a| a.action_key()).collect();
    results.push(EnumerateActionsBatchItem { keys, actions });
  }
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("enumerateActionsBatch 序列化失败: {}", e)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyActionBatchItemInput {
  state: Value,
  action: Action,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApplyActionBatchRequest {
  items: Vec<ApplyActionBatchItemInput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplyActionBatchItemResult {
  state: Value,
  next_action_keys: Vec<String>,
}

pub fn apply_action_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: ApplyActionBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("applyActionBatch 请求 JSON 解析失败: {}", e)))?;

  let t0 = Instant::now();
  let mut results = Vec::with_capacity(req.items.len());
  for item in &req.items {
    let gs = GameState::from_json(&item.state, &eng.registry);
    let next = apply_action_locally(&gs, &item.action, &eng.ruleset, &eng.registry);
    let next_acts = enumerate_actions(&next, &eng.ruleset, &eng.registry);
    let next_action_keys: Vec<String> = next_acts.iter().map(|a| a.action_key()).collect();
    results.push(ApplyActionBatchItemResult {
      state: next.to_parity_json(),
      next_action_keys,
    });
  }
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("applyActionBatch 序列化失败: {}", e)))
}

pub fn inspect_card_flags() -> EngineResult<String> {
  let eng = current_engine()?;
  let mut map = serde_json::Map::with_capacity(eng.registry.cards.len());
  for sc in &eng.registry.cards {
    map.insert(
      sc.id_str.clone(),
      json!({
        "hasEvolveEffect": sc.has_evolve_effect,
        "hasSpellboostCost": sc.has_spellboost_cost,
        "isSpellboostX": sc.is_spellboost_x,
      }),
    );
  }
  serde_json::to_string(&Value::Object(map))
    .map_err(|e| engine_error(format!("inspectCardFlags 序列化失败: {}", e)))
}

fn resolve_model(
  models_guard: &HashMap<String, Arc<PhiModel>>,
  model_key: Option<&str>,
) -> EngineResult<Option<Arc<PhiModel>>> {
  match model_key {
    Some(k) if !k.is_empty() => {
      let m = models_guard
        .get(k)
        .ok_or_else(|| engine_error(format!("未加载的模型键: {}", k)))?;
      Ok(Some(Arc::clone(m)))
    }
    _ => Ok(None),
  }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalTeLeafItemInput {
  root_state: Value,
  leaf_state: Value,
  #[serde(default)]
  path: Option<Vec<Action>>,
  #[serde(default)]
  eval_opts: Option<EvalOpts>,
  #[serde(default)]
  model_key: Option<String>,
  #[serde(default)]
  lambda: Option<f64>,
  #[serde(default)]
  te_config: Option<TeLeafConfig>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalTeLeafBatchRequest {
  items: Vec<EvalTeLeafItemInput>,
  #[serde(default)]
  parallel: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EvalTeLeafItemResult {
  base_value: f64,
  value: f64,
}

pub fn eval_te_leaf_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: EvalTeLeafBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("evalTeLeafBatch 请求 JSON 解析失败: {}", e)))?;

  let models_guard = eng
    .models
    .read()
    .map_err(|_| engine_error("模型表锁中毒"))?;
  let mut models_for_items: Vec<Option<Arc<PhiModel>>> = Vec::with_capacity(req.items.len());
  for item in &req.items {
    models_for_items.push(resolve_model(&models_guard, item.model_key.as_deref())?);
  }
  drop(models_guard);

  let eval_one = |(item, model): (&EvalTeLeafItemInput, &Option<Arc<PhiModel>>)| -> EvalTeLeafItemResult {
    let te_cfg = item.te_config.as_ref().cloned().unwrap_or_default();
    let eval_opts = item.eval_opts.as_ref().cloned().unwrap_or_default();
    let lambda = item.lambda.unwrap_or(1.0);
    let path = item.path.as_deref().unwrap_or(&[]);

    let root_gs = GameState::from_json(&item.root_state, &eng.registry);
    let leaf_gs = GameState::from_json(&item.leaf_state, &eng.registry);
    let root_snap = TeRootSnapshot::from_state_with_sigil(&root_gs, &te_cfg, &eng.registry, eng.ruleset.earth_sigil_keyword());
    let base_v = base_leaf_value_gs(&leaf_gs, &eval_opts, model.as_deref(), lambda, &eng.registry);
    let val = eval_te_leaf(
      &leaf_gs,
      path,
      base_v,
      &te_cfg,
      &root_snap,
      &eng.ruleset,
      &eng.registry,
    );
    EvalTeLeafItemResult {
      base_value: base_v,
      value: val,
    }
  };

  let t0 = Instant::now();
  let results: Vec<EvalTeLeafItemResult> = if req.parallel == Some(true) {
    req
      .items
      .par_iter()
      .zip(models_for_items.par_iter())
      .map(eval_one)
      .collect()
  } else {
    req
      .items
      .iter()
      .zip(models_for_items.iter())
      .map(eval_one)
      .collect()
  };
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

  profile::dump(&format!(
    "evalTeLeafBatch n={} parallel={}",
    req.items.len(),
    req.parallel == Some(true)
  ));
  profile::reset(); // 每批报表只反映本批，避免跨 tier 累加
  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("evalTeLeafBatch 序列化失败: {}", e)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchTurnEndsItemInput {
  state: Value,
  #[serde(default)]
  eval_opts: Option<EvalOpts>,
  #[serde(default)]
  model_key: Option<String>,
  #[serde(default)]
  lambda: Option<f64>,
  #[serde(default)]
  te_config: Option<TeLeafConfig>,
  #[serde(default)]
  opts: Option<TurnEndsOpts>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchTurnEndsBatchRequest {
  items: Vec<SearchTurnEndsItemInput>,
  #[serde(default)]
  parallel: Option<bool>,
}

pub fn search_turn_ends_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: SearchTurnEndsBatchRequest = serde_json::from_str(&req_json).map_err(|e| {
    engine_error(format!("searchTurnEndsBatch 请求 JSON 解析失败: {}", e))
  })?;

  let models_guard = eng
    .models
    .read()
    .map_err(|_| engine_error("模型表锁中毒"))?;
  let mut models_for_items: Vec<Option<Arc<PhiModel>>> = Vec::with_capacity(req.items.len());
  for item in &req.items {
    models_for_items.push(resolve_model(&models_guard, item.model_key.as_deref())?);
  }
  drop(models_guard);

  let search_one = |(item, model): (&SearchTurnEndsItemInput, &Option<Arc<PhiModel>>)| -> TurnEndsResult {
    let gs = GameState::from_json(&item.state, &eng.registry);
    let eval_opts = item.eval_opts.as_ref().cloned().unwrap_or_default();
    let te_cfg = item.te_config.as_ref().cloned().unwrap_or_default();
    let opts = item.opts.as_ref().cloned().unwrap_or_default();
    let lambda = item.lambda.unwrap_or(1.0);
    enumerate_turn_ends(
      &gs,
      &eng.ruleset,
      &eng.registry,
      &eval_opts,
      model.as_deref(),
      lambda,
      &te_cfg,
      &opts,
      None,
    )
  };

  let t0 = Instant::now();
  let results: Vec<TurnEndsResult> = if req.parallel == Some(true) {
    req
      .items
      .par_iter()
      .zip(models_for_items.par_iter())
      .map(search_one)
      .collect()
  } else {
    req
      .items
      .iter()
      .zip(models_for_items.iter())
      .map(search_one)
      .collect()
  };
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
  let search_ms_total: f64 = results.iter().map(|r| r.ms).sum();
  profile::dump(&format!(
    "searchTurnEndsBatch n={} parallel={}",
    req.items.len(),
    req.parallel == Some(true)
  ));
  profile::reset(); // 每批报表只反映本批，避免跨 tier 累加

  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
    "searchMsTotal": search_ms_total,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("searchTurnEndsBatch 序列化失败: {}", e)))
}

pub fn decide_turn_end(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let item: SearchTurnEndsItemInput = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("decideTurnEnd 请求 JSON 解析失败: {}", e)))?;

  let models_guard = eng
    .models
    .read()
    .map_err(|_| engine_error("模型表锁中毒"))?;
  let model = resolve_model(&models_guard, item.model_key.as_deref())?;
  drop(models_guard);

  let gs = GameState::from_json(&item.state, &eng.registry);
  let eval_opts = item.eval_opts.unwrap_or_default();
  let te_cfg = item.te_config.unwrap_or_default();
  let opts = item.opts.unwrap_or_default();
  let lambda = item.lambda.unwrap_or(1.0);

  let res = enumerate_turn_ends(
    &gs,
    &eng.ruleset,
    &eng.registry,
    &eval_opts,
    model.as_deref(),
    lambda,
    &te_cfg,
    &opts,
    None,
  );
  serde_json::to_string(&res)
    .map_err(|e| engine_error(format!("decideTurnEnd 序列化失败: {}", e)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalRolloutItemInput {
  state: Value,
  #[serde(default)]
  eval_opts: Option<EvalOpts>,
  #[serde(default)]
  model_key: Option<String>,
  #[serde(default)]
  lambda: Option<f64>,
  #[serde(default)]
  rollout_opts: Option<RolloutOpts>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalRolloutBatchRequest {
  items: Vec<EvalRolloutItemInput>,
  #[serde(default)]
  parallel: Option<bool>,
}

pub fn eval_rollout_batch(req_json: String) -> EngineResult<String> {
  let eng = current_engine()?;
  let req: EvalRolloutBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("evalRolloutBatch 请求 JSON 解析失败: {}", e)))?;

  let models_guard = eng
    .models
    .read()
    .map_err(|_| engine_error("模型表锁中毒"))?;
  let mut models_for_items: Vec<Option<Arc<PhiModel>>> = Vec::with_capacity(req.items.len());
  for item in &req.items {
    models_for_items.push(resolve_model(&models_guard, item.model_key.as_deref())?);
  }
  drop(models_guard);

  let eval_one = |(item, model): (&EvalRolloutItemInput, &Option<Arc<PhiModel>>)| -> RolloutDecision {
    let gs = GameState::from_json(&item.state, &eng.registry);
    let eval_opts = item.eval_opts.as_ref().cloned().unwrap_or_default();
    let r_opts = item.rollout_opts.as_ref().cloned().unwrap_or_default();
    let lambda = item.lambda.unwrap_or(1.0);
    decide_rollout(
      &gs,
      &eng.ruleset,
      &eng.registry,
      &eval_opts,
      model.as_deref(),
      lambda,
      &r_opts,
    )
  };

  let t0 = Instant::now();
  let results: Vec<RolloutDecision> = if req.parallel == Some(true) {
    req
      .items
      .par_iter()
      .zip(models_for_items.par_iter())
      .map(eval_one)
      .collect()
  } else {
    req
      .items
      .iter()
      .zip(models_for_items.iter())
      .map(eval_one)
      .collect()
  };
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;

  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("evalRolloutBatch 序列化失败: {}", e)))
}

pub fn eval_matches_batch(req_json: String) -> EngineResult<String> {
  let handle = current_engine()?;
  let req: crate::sim::batch::EvalMatchesBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("evalMatchesBatch 参数解析失败: {}", e)))?;
  let models = handle
    .models
    .read()
    .map_err(|_| engine_error("读取模型表锁失败"))?;
  let t0 = std::time::Instant::now();
  let results = crate::sim::batch::run_eval_matches_batch(&req, &handle.ruleset, &handle.registry, &models)
    .map_err(engine_error)?;
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("evalMatchesBatch 序列化失败: {}", e)))
}

pub fn pair_matches_batch(req_json: String) -> EngineResult<String> {
  let handle = current_engine()?;
  let req: crate::sim::batch::PairMatchesBatchRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("pairMatchesBatch 参数解析失败: {}", e)))?;
  let models = handle
    .models
    .read()
    .map_err(|_| engine_error("读取模型表锁失败"))?;
  let t0 = std::time::Instant::now();
  let results = crate::sim::batch::run_pair_matches_batch(&req, &handle.ruleset, &handle.registry, &models)
    .map_err(engine_error)?;
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
  let out = json!({
    "results": results,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("pairMatchesBatch 序列化失败: {}", e)))
}

pub fn harvest_counterfactual_batch(req_json: String) -> EngineResult<String> {
  let handle = current_engine()?;
  let req: crate::sim::batch::HarvestCounterfactualRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("harvestCounterfactualBatch 参数解析失败: {}", e)))?;
  let models = handle
    .models
    .read()
    .map_err(|_| engine_error("读取模型表锁失败"))?;
  let t0 = std::time::Instant::now();
  let summary = crate::sim::batch::run_harvest_counterfactual_batch(
    &req,
    &handle.ruleset,
    &handle.registry,
    &models,
  )
  .map_err(engine_error)?;
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
  let out = json!({
    "summary": summary,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("harvestCounterfactualBatch 序列化失败: {}", e)))
}

pub fn simulate_game_debug(req_json: String) -> EngineResult<String> {
  let handle = current_engine()?;
  let req: crate::sim::batch::SimulateGameDebugRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("simulateGameDebug 参数解析失败: {}", e)))?;
  let models = handle
    .models
    .read()
    .map_err(|_| engine_error("读取模型表锁失败"))?;
  let res = crate::sim::batch::run_simulate_game_debug(
    &req,
    &handle.ruleset,
    &handle.registry,
    &models,
  )
  .map_err(engine_error)?;
  serde_json::to_string(&res)
    .map_err(|e| engine_error(format!("simulateGameDebug 序列化失败: {}", e)))
}

pub fn discover_brilliant_moves_batch(req_json: String) -> EngineResult<String> {
  let handle = current_engine()?;
  let req: crate::sim::batch::DiscoverBrilliantMovesRequest = serde_json::from_str(&req_json)
    .map_err(|e| engine_error(format!("discoverBrilliantMovesBatch 参数解析失败: {}", e)))?;
  let models = handle
    .models
    .read()
    .map_err(|_| engine_error("读取模型表锁失败"))?;
  let t0 = std::time::Instant::now();
  let res = crate::sim::batch::run_discover_brilliant_moves_batch(
    &req,
    &handle.ruleset,
    &handle.registry,
    &models,
  )
  .map_err(engine_error)?;
  let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
  let out = json!({
    "scannedDecisions": res.scanned_decisions,
    "evaluatedForks": res.evaluated_forks,
    "rejects": res.rejects,
    "deciderErrors": res.decider_errors,
    "findings": res.findings,
    "elapsedMs": elapsed_ms,
  });
  serde_json::to_string(&out)
    .map_err(|e| engine_error(format!("discoverBrilliantMovesBatch 序列化失败: {}", e)))
}

#[cfg(test)]
mod tests {
  use super::*;
  use crate::core::state::StateInput;
  use crate::decide::heuristic::EvalOpts;
  use crate::decide::phi_learned::learned_phi_value;
  use crate::decide::phi_vector::{PHI_VECTOR_DIM, PHI_VECTOR_NAMES};

  fn repo_path(rel: &str) -> std::path::PathBuf {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    manifest_dir.join("../..").join(rel)
  }

  #[test]
  fn test_ping() {
    assert_eq!(ping(), "cardbot-core ok");
  }

  #[test]
  fn test_load_real_registry() {
    let reg = CardRegistry::load_from_paths(
      &repo_path("data/cards/sv-cards.json"),
      &repo_path("data/emblems.json"),
    )
    .expect("应成功加载真实卡库与纹章库");
    assert_eq!(reg.cards.len(), 982);
    assert_eq!(reg.emblems.len(), 72);
    let evo_cnt = reg.cards.iter().filter(|c| c.has_evolve_effect).count();
    assert_eq!(evo_cnt, 284);
    for id in ["10173140","10113120","10173130"] {
      assert!(reg.get_by_id(id).unwrap().has_evolve_effect);
    }
    let sb_cost_cnt = reg.cards.iter().filter(|c| c.has_spellboost_cost).count();
    assert_eq!(sb_cost_cnt, 9);
    let sb_x_cnt = reg.cards.iter().filter(|c| c.is_spellboost_x).count();
    assert_eq!(sb_x_cnt, 7);
    assert!(reg.stats.compiled_ops_count > 1000);
  }

  #[test]
  fn test_load_models_and_dim_guards() {
    let lin32 = PhiModel::load_from_path(&repo_path("data/phi-learned-d63new-pw.json"))
      .expect("32维线性表应成功加载");
    assert_eq!(lin32.meta().kind, "linear");
    assert_eq!(lin32.meta().grown_from, Some(32));

    let mlp32 = PhiModel::load_from_path(&repo_path("data/phi-learned-d129-pw.json"))
      .expect("32维MLP表应成功加载");
    assert_eq!(mlp32.meta().kind, "mlp");
    assert_eq!(mlp32.meta().hidden, 64);
    assert_eq!(mlp32.meta().grown_from, Some(32));

    let mlp36 = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json"))
      .expect("36维MLP表应成功加载");
    assert_eq!(mlp36.meta().kind, "mlp");
    assert_eq!(mlp36.meta().hidden, 64);
    assert_eq!(mlp36.meta().grown_from, Some(36));

    let err37 = PhiModel::load_from_path(&repo_path("data/phi-learned-d63e3-pw.json"));
    assert!(err37.is_err(), "不兼容的37维旧表必须报错");

    let too_many = PhiModel::load_from_str(&format!(
      r#"{{"names":[{}],"w":[{}],"b":0,"mu":[{}],"sd":[{}]}}"#,
      (0..=PHI_VECTOR_DIM).map(|i| format!(r#""d{}""#, i)).collect::<Vec<_>>().join(","),
      vec!["0"; PHI_VECTOR_DIM + 1].join(","),
      vec!["0"; PHI_VECTOR_DIM + 1].join(","),
      vec!["1"; PHI_VECTOR_DIM + 1].join(",")
    ));
    assert!(too_many.is_err(), "超过{}维的表必须报错", PHI_VECTOR_DIM);

    let bad_name = PhiModel::load_from_str(r#"{"names":["wrong.name"],"w":[1],"b":0,"mu":[0],"sd":[1]}"#);
    assert!(bad_name.is_err(), "维名不匹配必须报错");
  }

  #[test]
  fn test_phi_vector_invariants_and_boundaries() {
    let reg = CardRegistry::load_from_paths(
      &repo_path("data/cards/sv-cards.json"),
      &repo_path("data/emblems.json"),
    )
    .unwrap();
    let model = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json")).unwrap();

    // 1. 非终局恒等式：phi_vector_score == position_value（默认参数且未启用扩展项时）
    let st_json = json!({
      "turn": 7,
      "mySeat": "second",
      "me": {
        "health": 16,
        "maxHealth": 20,
        "resource": 5,
        "maxResource": 7,
        "epRemaining": 1,
        "sepRemaining": 2,
        "earthRiteFired": 3,
        "handCount": 3,
        "deckCount": 24,
        "hand": [
          {
            "cardId": "10534120",
            "name": "明越花·阿罗",
            "cost": 10,
            "originalCost": 10,
            "attack": 5,
            "health": 5,
            "counters": { "spellboost": 3 }
          },
          {
            "cardId": "10833310",
            "name": "钢铁的小憩",
            "cost": 2,
            "originalCost": 2,
            "text": "X为5或以上时回复2点生命",
            "counters": { "spellboost": 8 }
          },
          {
            "cardId": "10832110",
            "name": "快乐绽花·萨米&玛莉",
            "cost": 5,
            "silenced": true,
            "counters": { "spellboost": 4 }
          }
        ],
        "board": [
          { "cardId": "10534110", "attack": 4, "health": 4, "grants": ["guard", "ward"], "evolved": true },
          { "cardId": "10131110", "attack": 3, "health": 0, "grants": ["rush"] }
        ],
        "amulets": [{ "stack": 2, "tribe": ["土之印"] }],
        "emblems": [
          { "name": "诺茵华薇儿的审讯", "expired": false, "countdown": 2 },
          { "name": "漫步的《愚者》·琳库露", "expired": false },
          { "name": "已过期纹章", "expired": true }
        ]
      },
      "opponent": {
        "health": 15,
        "maxHealth": 18,
        "handCount": 4,
        "deckCount": 26,
        "board": [
          { "cardId": "10714120", "attack": 5, "health": 5, "grants": ["canHitLeader", "rush"] }
        ],
        "amulets": [{ "stack": 1 }]
      }
    });
    let st: StateInput = serde_json::from_value(st_json).unwrap();
    let opts: EvalOpts = serde_json::from_value(json!({
      "weights": { "sigilWeight": 1.5, "handWeight": 0.2, "boostWeight": 0.8 },
      "keyCards": ["10534120", "10832110"]
    }))
    .unwrap();

    let vec = phi_vector(&st, &opts, &reg);
    let p_val = position_value(&st, &opts, &reg);
    let v_score = phi_vector_score(&vec);
    assert!((p_val - v_score).abs() < 1e-4, "p_val={} vs v_score={}", p_val, v_score);
    // keyInHand=2 (10534120 + 10832110); 10534120 cost=10-3=7 <= maxRes=7 (ready), 10832110 silenced => cost=5 <= 7 (ready)
    assert_eq!(vec[29], 2.0);
    assert_eq!(vec[30], 2.0);
    // 审讯 0.25 + 愚者 1.0 = 1.25
    assert!((vec[33] - 1.25).abs() < 1e-6);
    // bigDrawHeld: 10833310 + 10832110 = 2
    assert_eq!(vec[35], 2.0);
    // handSpellboostSum = 3 + 8 + 4 = 15
    assert_eq!(vec[34], 15.0);
    // 0 血单位不计入我方场面：myBoardCount=1
    assert_eq!(vec[13], 1.0);

    // 2. 终局返回值 ±1000
    let mut win_st = st.clone();
    win_st.opponent.health = Some(0.0);
    assert_eq!(learned_phi_value(&win_st, &opts, &model, &reg), PHI_LEARNED_TERMINAL);

    let mut lose_st = st;
    lose_st.me.health = Some(-2.0);
    assert_eq!(learned_phi_value(&lose_st, &opts, &model, &reg), -PHI_LEARNED_TERMINAL);
    assert_eq!(PHI_VECTOR_DIM, PHI_VECTOR_NAMES.len());
  }

  #[test]
  fn test_load_ruleset_and_enumerate_actions() {
    let reg = CardRegistry::load_from_paths(
      &repo_path("data/cards/sv-cards.json"),
      &repo_path("data/emblems.json"),
    )
    .unwrap();
    let rs = Ruleset::load_from_path(&repo_path("data/rulesets/svwb.json")).unwrap();
    assert_eq!(rs.board_max, 5);
    assert_eq!(rs.hand_max, 9);
    assert_eq!(rs.end_turn_action_type, "END_TURN");
    assert_eq!(rs.earth_sigil_keyword(), Some("土之印"));

    // 验证守护+潜行不锁死、灵气屏蔽法术选择、额外PP可用、END_TURN 必存在
    let st_val = json!({
      "turn": 4,
      "mySeat": "second",
      "me": {
        "health": 20,
        "maxHealth": 20,
        "resource": 4,
        "maxResource": 4,
        "epRemaining": 2,
        "sepRemaining": 2,
        "evolvedThisTurn": false,
        "extraPp": { "available": true, "pending": false, "usedThisTurn": false, "uses": 0 },
        "hand": [
          { "cardId": "10131320", "name": "暴风破", "type": "spell", "cost": 2, "originalCost": 2, "keywords": [] }
        ],
        "board": [
          { "uid": "u1", "cardId": "10131110", "name": "随从A", "attack": 2, "health": 2, "canAttack": true, "summonedThisTurn": false, "grants": [] }
        ],
        "amulets": []
      },
      "opponent": {
        "health": 20,
        "maxHealth": 20,
        "board": [
          { "uid": "e1", "cardId": "x1", "name": "潜行守护", "attack": 2, "health": 2, "grants": ["guard", "stealth"] },
          { "uid": "e2", "cardId": "x2", "name": "普通怪", "attack": 3, "health": 3, "grants": ["aura"] }
        ]
      }
    });
    let gs = GameState::from_json(&st_val, &reg);
    let acts = enumerate_actions(&gs, &rs, &reg);
    let keys: Vec<String> = acts.iter().map(|a| a.action_key()).collect();
    // 暴风破敌方场上无非灵气/非潜行目标，法术不可打出；u1 可打 e2 与 LEADER（e1 有潜行故守护无效且不可被攻击）
    assert!(!keys.iter().any(|k| k.starts_with("PLAY_CARD:h0")));
    assert!(keys.contains(&"ATTACK:a0:tUNIT1".to_string()));
    assert!(keys.contains(&"ATTACK:a0:tLEADER".to_string()));
    assert!(keys.contains(&"EVOLVE:a0:mnormal".to_string()));
    assert!(keys.contains(&"USE_EXTRA_PP".to_string()));
    assert!(keys.contains(&"END_TURN".to_string()));
    assert!(crate::core::legality::validate_action(&gs, &acts[0], &rs, &reg));
  }
}
