//! 普通双选 CLI 接口：`twopick_draft` 与 `twopick_pick`。

use crate::twopick::draft::{
    decide_draft_step, draft_full_deck, draft_full_deck_with_model,
    evaluate_external_pick, evaluate_external_pick_with_model, DraftMode, DraftPolicyConfig,
    RerollDpTable,
};
use crate::twopick::eval::{DraftModel, TwoPickEvaluator};
use crate::twopick::offer::OfferParams;
use crate::twopick::play::deck_spec_from_ids;
use crate::twopick::pool::TwoPickPool;
use crate::twopick::rules::TwoPickRules;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

fn default_rules_path() -> String {
    "data/rulesets/twopick-current.json".into()
}
fn default_pool_path() -> String {
    "data/cards/twopick-current.json".into()
}
fn default_scores_path() -> String {
    "data/cards/twopick-base-scores.json".into()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct DraftRequest {
    rules_path: Option<String>,
    pool_path: Option<String>,
    scores_path: Option<String>,
    draft_model_path: Option<String>,
    seed: u64,
    class: Option<usize>,
    mode: Option<DraftMode>,
    rollouts: Option<usize>,
    time_budget_ms: Option<u64>,
    allow_reroll: Option<bool>,
    offer_params: Option<OfferParams>,
    scores: BTreeMap<String, f64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct PickRequest {
    rules_path: Option<String>,
    pool_path: Option<String>,
    scores_path: Option<String>,
    draft_model_path: Option<String>,
    seed: u64,
    class: usize,
    /// 0 基轮次索引（0..13，对应第 1..14 轮）。
    round: usize,
    rerolls_left: usize,
    picked: Vec<String>,
    excluded_in_round: Vec<String>,
    offers: [[String; 2]; 2],
    mode: Option<DraftMode>,
    rollouts: Option<usize>,
    time_budget_ms: Option<u64>,
    offer_params: Option<OfferParams>,
    scores: BTreeMap<String, f64>,
}

fn load_ctx(
    rules_path: Option<&str>,
    pool_path: Option<&str>,
    scores_path: Option<&str>,
    overrides: &BTreeMap<String, f64>,
    offer_params: Option<OfferParams>,
) -> Result<(TwoPickRules, TwoPickPool, TwoPickEvaluator, OfferParams), String> {
    let rp = rules_path.unwrap_or("data/rulesets/twopick-current.json");
    let pp = pool_path.unwrap_or("data/cards/twopick-current.json");
    let sp = scores_path.unwrap_or("data/cards/twopick-base-scores.json");
    let _ = (default_rules_path, default_pool_path, default_scores_path);

    let rules = TwoPickRules::load_from_path(Path::new(rp))?;
    let pool = TwoPickPool::load_from_path(Path::new(pp))?;
    let eval = TwoPickEvaluator::load_from_path(Path::new(sp))?.with_overrides(overrides);
    let params = match offer_params {
        Some(p) => {
            p.validate(&rules)?;
            p
        }
        None => OfferParams::from_rules(&rules)?,
    };
    Ok((rules, pool, eval, params))
}

fn build_policy(mode: Option<DraftMode>, rollouts: Option<usize>, budget: Option<u64>, allow_reroll: Option<bool>) -> DraftPolicyConfig {
    let mut cfg = DraftPolicyConfig::for_mode(mode.unwrap_or(DraftMode::Eval));
    if let Some(n) = rollouts {
        cfg.rollouts = n;
    }
    if let Some(ms) = budget {
        cfg.time_budget_ms = ms;
    }
    if let Some(ar) = allow_reroll {
        cfg.allow_reroll = ar;
    }
    cfg
}

pub fn draft_cli(raw: String) -> Result<String, String> {
    let req: DraftRequest =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    let (rules, pool, eval, params) = load_ctx(
        req.rules_path.as_deref(),
        req.pool_path.as_deref(),
        req.scores_path.as_deref(),
        &req.scores,
        req.offer_params,
    )?;
    let policy = build_policy(req.mode, req.rollouts, req.time_budget_ms, req.allow_reroll);
    let mut dps = Vec::with_capacity(7);
    for cls in 1..=7 {
        dps.push(RerollDpTable::build(cls, &pool, &rules, &params, &eval)?);
    }
    let _ = (decide_draft_step, draft_full_deck, evaluate_external_pick);
    let draft_model = match req.draft_model_path.as_deref() {
        Some(p) if !p.trim().is_empty() => Some(DraftModel::load_from_path(Path::new(p))?),
        _ => None,
    };
    let res = draft_full_deck_with_model(&pool, &rules, &params, &dps, &eval, &policy, draft_model.as_ref(), req.class, req.seed)?;
    let deck_spec = deck_spec_from_ids(
        format!("twopick-{}-{}", res.cls, req.seed),
        res.cls,
        &res.picked,
        &pool,
    );
    let key_cards = eval.pick_dynamic_key_cards(&res.picked, 4);
    let out: Value = json!({
        "rulesVersion": rules.version,
        "verified": rules.verified,
        "experimentalOffer": params.experimental,
        "experimentalScores": eval.experimental,
        "usedDraftModel": draft_model.is_some(),
        "mode": policy.mode,
        "class": res.cls,
        "rerollsUsed": res.rerolls_used,
        "rerollRounds": res.reroll_rounds,
        "breakdown": res.breakdown,
        "keyCards": key_cards,
        "deck": {
            "id": deck_spec.id,
            "name": deck_spec.name,
            "class": deck_spec.cls,
            "cards": deck_spec.cards.into_iter().map(|c| json!({
                "id": c.id,
                "name": c.name,
                "count": c.count
            })).collect::<Vec<_>>()
        }
    });
    Ok(out.to_string())
}

pub fn pick_cli(raw: String) -> Result<String, String> {
    let req: PickRequest =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    let (rules, pool, eval, params) = load_ctx(
        req.rules_path.as_deref(),
        req.pool_path.as_deref(),
        req.scores_path.as_deref(),
        &req.scores,
        req.offer_params,
    )?;
    let policy = build_policy(req.mode, req.rollouts, req.time_budget_ms, Some(true));
    let dp = RerollDpTable::build(req.class, &pool, &rules, &params, &eval)?;
    let excluded: HashSet<String> = req.excluded_in_round.into_iter().collect();
    let draft_model = match req.draft_model_path.as_deref() {
        Some(p) if !p.trim().is_empty() => Some(DraftModel::load_from_path(Path::new(p))?),
        _ => None,
    };
    let dec = evaluate_external_pick_with_model(
        req.class,
        req.round,
        req.rerolls_left,
        req.picked,
        excluded,
        req.offers,
        &pool,
        &rules,
        &params,
        &dp,
        &eval,
        &policy,
        draft_model.as_ref(),
        req.seed,
    )?;
    let out = json!({
        "rulesVersion": rules.version,
        "verified": rules.verified,
        "experimentalOffer": params.experimental,
        "experimentalScores": eval.experimental,
        "usedDraftModel": draft_model.is_some(),
        "mode": policy.mode,
        "decision": dec
    });
    Ok(out.to_string())
}
