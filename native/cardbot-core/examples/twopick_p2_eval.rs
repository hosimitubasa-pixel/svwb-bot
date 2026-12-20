//! 普通双选 AI P2 独立同种子配对盲测 + BurstTable 完整性校验。
//! 对比 `TE@1000 + 双选 PlayValueNet` (lambda = 0.5 / 1.0) vs `TE@1000 + 启发式叶值`。
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_p2_eval -- data/twopick/play-value-net-pilot.json 280`

use cardbot_core::twopick::benchmark::{self, Pair};
use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset},
    decide::{phi_learned::PhiModel, turn_ends::TurnEndsOpts},
    sim::{
        batch::parse_seat,
        decider::{CompiledDecider, DeciderSpec, RustDecider},
        mock_game::Side,
    },
    twopick::{
        deck_spec_from_ids, draft_full_deck, twopick_eval_opts, DraftMode, DraftPolicyConfig,
        OfferParams, RarityWeights, RerollDpTable, TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

fn play_pair(
    my_ids: &[String],
    my_cls: usize,
    opp_ids: &[String],
    opp_cls: usize,
    my_cfg: &CompiledDecider,
    opp_cfg: &CompiledDecider,
    seed: u32,
    eval: &TwoPickEvaluator,
    pool: &TwoPickPool,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> Pair {
    let pair = ["first", "second"].map(|seat_str| {
        let my_deck = deck_spec_from_ids(format!("em-{seed}"), my_cls, my_ids, pool);
        let opp_deck = deck_spec_from_ids(format!("eo-{seed}"), opp_cls, opp_ids, pool);
        let seat = parse_seat(seat_str);
        let mut opp_dec = RustDecider::new(opp_cfg);
        let mut my_dec = RustDecider::new(my_cfg);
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
                my_dec.decide(st, rs, reg)
            },
        )
    });
    pair
}

fn paired_ci(diffs: &[f64]) -> (f64, f64, f64) {
    let n = diffs.len() as f64;
    let m = diffs.iter().sum::<f64>() / n;
    let v = diffs.iter().map(|d| (d - m).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
    let h = 1.96 * (v / n).sqrt();
    (m * 100.0, (m - h) * 100.0, (m + h) * 100.0)
}

fn validate_burst_table(path: &Path) -> Result<(usize, usize), String> {
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let tbl = v["table"].as_object().ok_or("缺少 table 对象")?;
    let mut bad = 0_usize;
    for (k, row) in tbl {
        let arr = row.as_array().ok_or_else(|| format!("{k} 非数组"))?;
        if arr.len() > 40 {
            return Err(format!("{k} 长度超过 40"));
        }
        let mut prev = 10000_u64;
        for x in arr {
            let n = x.as_u64().ok_or_else(|| format!("{k} 含非整数"))?;
            if n > prev || n > 10000 {
                bad += 1;
            }
            prev = n;
        }
    }
    if bad > 0 {
        return Err(format!("BurstTable 存在 {bad} 处单调性/越界违规"));
    }
    Ok((tbl.len(), v["turns"].as_u64().unwrap_or(0) as usize))
}

fn main() -> Result<(), String> {
    let model_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "data/twopick/play-value-net-pilot.json".into());
    let n_pairs: usize = std::env::args()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(500);
    let use_burst: bool = std::env::args()
        .nth(3)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0)
        != 0;

    let (cells, bturns) = validate_burst_table(Path::new("data/twopick/burst-table.json"))?;
    println!("BurstTable 校验通过: cells={cells}, turns={bturns}, 单调性/区间 100% 合法");

    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    let pool = TwoPickPool::load_from_path(Path::new("data/cards/twopick-current.json"))?;
    let eval = TwoPickEvaluator::load_from_path(Path::new("data/cards/twopick-base-scores.json"))?;
    let params = OfferParams {
        normal_neutral_rate: 0.08,
        reroll_neutral_rate: 0.08,
        reroll_rarity_weights: Some(RarityWeights::uniform()),
        experimental: true,
    };
    let dps: Vec<RerollDpTable> = (1..=7)
        .map(|cls| RerollDpTable::build(cls, &pool, &rules, &params, &eval))
        .collect::<Result<Vec<_>, _>>()?;
    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);

    // 独立评估牌组与对局种子（与训练集 2M/3M 种子空间完全不重叠）。
    let matchups: Vec<_> = (0..n_pairs)
        .into_par_iter()
        .map(|i| {
            let cls_a = (i % 7) + 1;
            let cls_b = ((i / 7 + i + 2) % 7) + 1;
            let da = draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(cls_a),
                9_000_000 + i as u64 * 2,
            )
            .unwrap();
            let db = draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(cls_b),
                9_000_001 + i as u64 * 2,
            )
            .unwrap();
            (da, db, 8_000_000_u32 + i as u32)
        })
        .collect();

    let model = Arc::new(PhiModel::load_from_path(Path::new(&model_path))?);
    let mut models = HashMap::new();
    models.insert("tp_p2".to_string(), model);

    let mut eval_opts = twopick_eval_opts(None);
    eval_opts.use_twopick_burst = use_burst;
    let te_opts = TurnEndsOpts {
        node_cap: 1000,
        key_card_top_k: 0,
        lethal_order: true,
        ..Default::default()
    };
    let opp_cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "te".into(),
            eval_opts: eval_opts.clone(),
            te_opts: te_opts.clone(),
            use_turn_cache: true,
            ..Default::default()
        },
        &models,
    )?;

    let arms = [
        ("heur_leaf_lam0", None, 0.0),
        ("tp_mlp_lam0.25", Some("tp_p2".to_string()), 0.25),
        ("tp_mlp_lam0.50", Some("tp_p2".to_string()), 0.50),
        ("tp_mlp_lam1.00", Some("tp_p2".to_string()), 1.00),
    ];

    println!(
        "=== 双选 P2 独立盲测 ({n_pairs} 组 × 先后手 = {} 局，对手=TE@1000启发式叶值) ===",
        n_pairs * 2
    );
    let mut runs = Vec::new();
    for (name, key, lam) in arms {
        let cfg = CompiledDecider::from_spec(
            &DeciderSpec {
                arm: "te".into(),
                eval_opts: eval_opts.clone(),
                model_key: key,
                lambda: lam,
                te_opts: te_opts.clone(),
                use_turn_cache: true,
                ..Default::default()
            },
            &models,
        )?;
        let t0 = Instant::now();
        let pairs: Vec<Pair> = matchups
            .par_iter()
            .map(|(da, db, seed)| {
                play_pair(
                    &da.picked, da.cls, &db.picked, db.cls, &cfg, &opp_cfg, *seed, &eval, &pool,
                    &rs, &reg,
                )
            })
            .collect();
        let sec = t0.elapsed().as_secs_f64();
        benchmark::report(name, &pairs, 8_000_000);
        runs.push((name, pairs, sec));
    }
    let valid = benchmark::valid_indices(&runs.iter().map(|r| r.1.as_slice()).collect::<Vec<_>>())?;
    let mut base_scores: Option<Vec<f64>> = None;
    for (name, pairs, sec) in runs {
        let sc: Vec<f64> = valid
            .iter()
            .map(|&i| benchmark::score(&pairs[i]).unwrap())
            .collect();
        let wr = sc.iter().sum::<f64>() / sc.len() as f64 * 100.0;
        let diff = if let Some(b) = &base_scores {
            let ds: Vec<f64> = sc.iter().zip(b).map(|(a, x)| a - x).collect();
            let (m, lo, hi) = paired_ci(&ds);
            format!("{m:+.2}pp [{lo:+.2}, {hi:+.2}]")
        } else {
            "baseline".into()
        };
        println!(
            "  {name:<18} | win={wr:.2}% | vs base: {diff:<24} | {sec:.2}s ({:.1} gps)",
            (n_pairs * 2) as f64 / sec
        );
        if base_scores.is_none() {
            base_scores = Some(sc);
        }
    }
    Ok(())
}
