//! --w40-holdout runs the frozen D1 confirmation experiment (5,000 pairs per arm).
//! 普通双选纯疾驰防护（`StormGuard`）独立同种子配对盲测。
//! 基线：`PlayValueNet v2 noburst` (`lambda=0.25`, `node_cap=1000`, `use_twopick_burst=0`)
//! 实验组：叠加卡池职业纯疾驰防护（只防疾驰直伤、效果伤害不防、没有守护就不防）。
//!
//! 用法：`.\twopick_storm_eval.exe [n_pairs=500] [model_path] [lambda]`

use cardbot_core::twopick::benchmark::{self, Pair};
use cardbot_core::{
    core::{
        legality::enumerate_actions,
        registry::CardRegistry,
        ruleset::Ruleset,
        state::{Action, GameState},
    },
    decide::{
        phi_learned::PhiModel,
        turn_ends::{enumerate_turn_ends, TurnEndsOpts},
    },
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, DeciderSpec, RustDecider},
        mock_game::Side,
    },
    twopick::{
        deck_spec_from_ids,
        draft::draft_full_deck_with_model,
        eval::DraftModel,
        storm::{rerank_with_storm_guard, StormGuardCfg, StormGuardStats, StormTable},
        twopick_eval_opts, DraftMode, DraftPolicyConfig, OfferParams, RarityWeights, RerollDpTable,
        TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

fn decide_turn_storm(
    st: &GameState,
    rs: &Ruleset,
    reg: &CardRegistry,
    cfg: &CompiledDecider,
    table: &StormTable,
    sg_cfg: StormGuardCfg,
    plan_turn: &mut i32,
    plan_queue: &mut Vec<Action>,
    plan_deck_count: &mut i32,
    plan_hand_counts: &mut Option<HashMap<String, usize>>,
    stats: &mut StormGuardStats,
) -> Action {
    let acts = enumerate_actions(st, rs, reg);
    if acts.len() <= 1 {
        plan_queue.clear();
        return acts.into_iter().next().unwrap_or_else(end_turn_action);
    }
    let cur_turn = st.turn;
    let cur_deck = st.me.deck_count.unwrap_or(-1);
    let mut cur_hand: HashMap<String, usize> = HashMap::new();
    for c in st.me.hand_slice() {
        let id = if !c.card_id.is_empty() {
            c.card_id.as_ref()
        } else {
            c.name.as_ref()
        };
        *cur_hand.entry(id.to_string()).or_insert(0) += 1;
    }

    if *plan_turn == cur_turn
        && !plan_queue.is_empty()
        && cur_deck == *plan_deck_count
        && plan_hand_counts.as_ref().is_some_and(|prev| {
            !cur_hand
                .iter()
                .any(|(k, &v)| v > prev.get(k).copied().unwrap_or(0))
        })
    {
        let next_planned = plan_queue.remove(0);
        if let Some(m) = acts.iter().find(|a| a.same_action_key(&next_planned)) {
            *plan_hand_counts = Some(cur_hand);
            return m.clone();
        }
    }

    plan_queue.clear();
    let mut r = enumerate_turn_ends(
        st,
        rs,
        reg,
        &cfg.eval_opts,
        cfg.model.as_deref(),
        cfg.lambda,
        &cfg.te_config,
        &cfg.te_opts,
        None,
    );
    if sg_cfg.weight > 0.0 {
        rerank_with_storm_guard(
            st,
            rs,
            reg,
            &mut r,
            cfg.te_opts.lethal,
            table,
            sg_cfg,
            Some(stats),
        );
    }
    if let Some(idx) = r.index {
        if let Some(act) = acts.get(idx) {
            *plan_turn = cur_turn;
            *plan_deck_count = cur_deck;
            *plan_hand_counts = Some(cur_hand);
            if r.moves.len() > 1 {
                *plan_queue = r.moves[1..].to_vec();
            }
            if act.action_type != "END_TURN" && plan_queue.is_empty() {
                plan_queue.push(end_turn_action());
            }
            return act.clone();
        }
    }
    end_turn_action()
}

fn play_pair(
    my_ids: &[String],
    my_cls: usize,
    opp_ids: &[String],
    opp_cls: usize,
    cfg: &CompiledDecider,
    table: &StormTable,
    sg_cfg: StormGuardCfg,
    seed: u32,
    eval: &TwoPickEvaluator,
    pool: &TwoPickPool,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> (Pair, StormGuardStats) {
    let mut total_stats = StormGuardStats::default();
    let pair = ["first", "second"].map(|seat_str| {
        let my_deck = deck_spec_from_ids(format!("sm-{seed}"), my_cls, my_ids, pool);
        let opp_deck = deck_spec_from_ids(format!("so-{seed}"), opp_cls, opp_ids, pool);
        let seat = parse_seat(seat_str);
        let mut opp_dec = RustDecider::new(cfg);
        let mut plan_turn = -1;
        let mut plan_queue = Vec::new();
        let mut plan_deck = -1;
        let mut plan_hand = None;
        benchmark::play(
            &my_deck,
            &opp_deck,
            [my_ids, opp_ids],
            seed,
            seat,
            eval,
            rs,
            reg,
            |side, st| {
                if side == Side::Opponent {
                    return opp_dec.decide(st, rs, reg);
                }
                decide_turn_storm(
                    st,
                    rs,
                    reg,
                    cfg,
                    table,
                    sg_cfg,
                    &mut plan_turn,
                    &mut plan_queue,
                    &mut plan_deck,
                    &mut plan_hand,
                    &mut total_stats,
                )
            },
        )
    });
    (pair, total_stats)
}

fn paired_ci(diffs: &[f64]) -> (f64, f64, f64) {
    let n = diffs.len() as f64;
    let m = diffs.iter().sum::<f64>() / n;
    let var = diffs.iter().map(|d| (d - m) * (d - m)).sum::<f64>() / (n - 1.0).max(1.0);
    let se = (var / n).sqrt();
    (m * 100.0, (m - 1.96 * se) * 100.0, (m + 1.96 * se) * 100.0)
}

const HOLDOUT: (usize, u64, u32) = (5_000, 31_000_000, 32_000_000);

fn main() -> Result<(), String> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let holdout = args.first().is_some_and(|v| v == "--w40-holdout");
    let default_model = "data/twopick/play-value-net-v2-noburst.json";
    let ((n_pairs, draft_seed, game_seed), model_path, lambda) = if holdout {
        if args.len() != 1 {
            return Err("--w40-holdout takes no other arguments".into());
        }
        (HOLDOUT, default_model, 0.25)
    } else {
        let n = args
            .first()
            .map(|s| s.parse::<usize>())
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or(500);
        let model = args.get(1).map(String::as_str).unwrap_or(default_model);
        let lam = args
            .get(2)
            .map(|s| s.parse::<f64>())
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or(0.25);
        ((n, 15_000_000, 16_000_000), model, lam)
    };
    println!("holdout={holdout} pairs={n_pairs} draft_seed={draft_seed} game_seed={game_seed} model={model_path} lambda={lambda}");

    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    let pool = TwoPickPool::load_from_path(Path::new("data/cards/twopick-current.json"))?;
    let eval = TwoPickEvaluator::load_from_path(Path::new("data/cards/twopick-base-scores.json"))?;
    let table = StormTable::load_from_path(Path::new("data/twopick/storm-table.json"))?;
    let params = OfferParams {
        normal_neutral_rate: 0.08,
        reroll_neutral_rate: 0.08,
        reroll_rarity_weights: Some(RarityWeights::uniform()),
        experimental: true,
    };
    let dps: Vec<RerollDpTable> = (1..=7)
        .map(|cls| RerollDpTable::build(cls, &pool, &rules, &params, &eval))
        .collect::<Result<Vec<_>, _>>()?;

    let model = Arc::new(PhiModel::load_from_path(Path::new(&model_path))?);
    let mut models = HashMap::new();
    models.insert("tp_play".to_string(), model);
    let cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "te".into(),
            eval_opts: twopick_eval_opts(None),
            model_key: Some("tp_play".into()),
            lambda,
            te_opts: TurnEndsOpts {
                node_cap: 1000,
                top_k: 16,
                key_card_top_k: 0,
                lethal_order: true,
                ..Default::default()
            },
            use_turn_cache: true,
            ..Default::default()
        },
        &models,
    )?;

    let draft_model = DraftModel::load_from_path(Path::new("data/twopick/draft-model-v2.json"))?;
    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let matchups: Vec<_> = (0..n_pairs)
        .into_par_iter()
        .map(|i| {
            let ca = (i % 7) + 1;
            let cb = ((i / 7 + i + 4) % 7) + 1;
            let da = draft_full_deck_with_model(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(&draft_model),
                Some(ca),
                draft_seed + i as u64 * 2,
            )
            .unwrap();
            let db = draft_full_deck_with_model(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(&draft_model),
                Some(cb),
                draft_seed + 1 + i as u64 * 2,
            )
            .unwrap();
            (da, db, game_seed + i as u32)
        })
        .collect();

    let arms = configurations(holdout);
    println!("=== 纯疾驰防护独立盲测 ({n_pairs} 组 × 先后手 = {} 局/配置，双端=D1 + PlayValueNet v2 noburst lam={lambda}) ===", n_pairs * 2);
    let mut runs = Vec::new();
    for (name, sg_cfg) in arms {
        let t0 = Instant::now();
        let outs: Vec<(Pair, StormGuardStats)> = matchups
            .par_iter()
            .map(|(da, db, seed)| {
                play_pair(
                    &da.picked, da.cls, &db.picked, db.cls, &cfg, &table, sg_cfg, *seed, &eval,
                    &pool, &rs, &reg,
                )
            })
            .collect();
        let sec = t0.elapsed().as_secs_f64();
        let (pairs, stats): (Vec<Pair>, Vec<_>) = outs.into_iter().unzip();
        benchmark::report(name, &pairs, game_seed);
        runs.push((name, pairs, sec, stats));
    }
    let valid = benchmark::valid_indices(&runs.iter().map(|r| r.1.as_slice()).collect::<Vec<_>>())?;
    let mut base_sc: Option<Vec<f64>> = None;
    for (name, pairs, sec, stats) in runs {
        let sc: Vec<f64> = valid
            .iter()
            .map(|&i| benchmark::score(&pairs[i]).unwrap())
            .collect();
        let wr = sc.iter().sum::<f64>() / sc.len() as f64 * 100.0;
        let mut s = StormGuardStats::default();
        for &i in &valid {
            let st = &stats[i];
            s.total_calls += st.total_calls;
            s.skipped_lethal += st.skipped_lethal;
            s.skipped_no_storm += st.skipped_no_storm;
            s.skipped_no_guard_option += st.skipped_no_guard_option;
            s.evaluated_with_guard += st.evaluated_with_guard;
            s.nonzero_risk_turns += st.nonzero_risk_turns;
            s.changed_decisions += st.changed_decisions;
        }
        let diff = if let Some(b) = &base_sc {
            let ds: Vec<f64> = sc.iter().zip(b).map(|(a, x)| a - x).collect();
            if holdout {
                // Pair differences are multiples of 1/4 (two seats, half-point draws).
                let mut bins = [0usize; 9];
                for d in &ds {
                    bins[(4.0 * d + 4.0) as usize] += 1;
                }
                println!("pair_delta_quarters[-4..=4]={bins:?}");
            }
            let (m, lo, hi) = paired_ci(&ds);
            format!("{m:+.2}pp [{lo:+.2}, {hi:+.2}]")
        } else {
            "baseline".into()
        };
        println!(
            "  {name:<15} | win={wr:.2}% | vs base: {diff:<24} | {sec:5.2}s | calls={} eval={} risk={} chg={} skip_ng={} skip_ns={}",
            s.total_calls, s.evaluated_with_guard, s.nonzero_risk_turns, s.changed_decisions, s.skipped_no_guard_option, s.skipped_no_storm
        );
        if base_sc.is_none() {
            base_sc = Some(sc);
        }
    }
    Ok(())
}

fn configurations(holdout: bool) -> Vec<(&'static str, StormGuardCfg)> {
    let arms = [
        (
            "base_no_sg",
            StormGuardCfg {
                weight: 0.0,
                include_conditional: true,
            },
        ),
        (
            "sg_w20_all",
            StormGuardCfg {
                weight: 20.0,
                include_conditional: true,
            },
        ),
        (
            "sg_w40_all",
            StormGuardCfg {
                weight: 40.0,
                include_conditional: true,
            },
        ),
        (
            "sg_w80_all",
            StormGuardCfg {
                weight: 80.0,
                include_conditional: true,
            },
        ),
        (
            "sg_w150_all",
            StormGuardCfg {
                weight: 150.0,
                include_conditional: true,
            },
        ),
        (
            "sg_w80_direct",
            StormGuardCfg {
                weight: 80.0,
                include_conditional: false,
            },
        ),
    ];

    arms.into_iter()
        .filter(|(name, _)| !holdout || matches!(*name, "base_no_sg" | "sg_w40_all"))
        .collect()
}

#[test]
fn frozen_w40_design() {
    let (n, d, g) = HOLDOUT;
    assert_eq!(n * 2, 10000);
    assert!(d > 16_000_999 && d + 2 * n as u64 <= g as u64);
    let arms = configurations(true);
    assert_eq!(arms.len(), 2);
    assert_eq!(arms[0].1.weight, 0.0);
    assert_eq!(arms[1].1.weight, 40.0);
    assert!(arms[1].1.include_conditional);
    assert_eq!(configurations(false).len(), 6);
}
