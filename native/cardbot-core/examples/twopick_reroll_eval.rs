//! Frozen paired D1/D3/D5 evaluation. Run from repository root.
use cardbot_core::twopick::benchmark::{self, Pair};
use cardbot_core::twopick::reroll_policy::{Environment, Policy};
use cardbot_core::twopick::CLASSES;
use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset},
    decide::{phi_learned::PhiModel, turn_ends::TurnEndsOpts},
    sim::{
        batch::parse_seat,
        decider::{CompiledDecider, DeciderSpec, RustDecider},
        mock_game::Side,
    },
    twopick::{
        deck_spec_from_ids, eval::DraftModel, twopick_eval_opts, OfferParams, RarityWeights,
        RerollDpTable, TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

fn play_pair(
    my_ids: &[String],
    my_cls: usize,
    opp_ids: &[String],
    opp_cls: usize,
    cfg: &CompiledDecider,
    seed: u32,
    eval: &TwoPickEvaluator,
    pool: &TwoPickPool,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> Pair {
    let pair = ["first", "second"].map(|seat_str| {
        let my_deck = deck_spec_from_ids(format!("e3m-{seed}"), my_cls, my_ids, pool);
        let opp_deck = deck_spec_from_ids(format!("e3o-{seed}"), opp_cls, opp_ids, pool);
        let seat = parse_seat(seat_str);
        let mut opp_dec = RustDecider::new(cfg);
        let mut my_dec = RustDecider::new(cfg);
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

const N: usize = 5000;
const DRAFT: u64 = 51_000_000;
const GAME: u32 = 52_000_000;
const POLICIES: [Policy; 3] = [Policy::D1, Policy::D3, Policy::D5];

// Each triplet contains one game pair per target class, balanced over opponents.
fn matchup(i: usize, holdout: bool) -> (usize, usize) {
    if holdout {
        let a = [5, 0, 2][i % 3];
        (a, (i / 3 + a + 4) % 7)
    } else {
        (i % 7, (i / 7 + i + 4) % 7)
    }
}

fn main() -> Result<(), String> {
    let (holdout, audit) = match std::env::args().nth(1).as_deref() {
        None => (false, false),
        Some("--class-holdout") => (true, false),
        Some("--audit-old-bishop") => (false, true),
        _ => return Err("expected --class-holdout or --audit-old-bishop".into()),
    };
    let (n, draft, game) = if holdout {
        (3 * N, 71_000_000u64, 72_000_000u32)
    } else {
        (N, DRAFT, GAME)
    };
    let model_path = "data/twopick/play-value-net-v2-noburst.json";
    let lambda = 0.25;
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
    let envs: Vec<_> = dps
        .iter()
        .map(|base| Environment {
            pool: &pool,
            rules: &rules,
            params: &params,
            eval: &eval,
            model: &draft_model,
            base,
        })
        .collect();
    let start = Instant::now();
    let tables = envs
        .par_iter()
        .enumerate()
        .map(|(i, e)| {
            let seed = 50_000_000 + i as u64 * 1000;
            e.calibrate(seed..seed + 512)
        })
        .collect::<Result<Vec<_>, _>>()?;
    println!("D1/D3/D5 vs D1 holdout={holdout} audit={audit} n={n} draft={draft} game={game} play={model_path} lambda={lambda} calibration={:.2}s",start.elapsed().as_secs_f64());
    let mut out = std::io::BufWriter::new(std::io::stdout());
    let mut scores: [Vec<Pair>; 3] = Default::default();
    let mut gains: [Vec<Vec<(usize, f64)>>; 3] = Default::default();
    for lo in (0..n).step_by(150) {
        let rows = (lo..(lo + 150).min(n))
            .into_par_iter()
            .map(|i| -> Result<_, String> {
                let (a, b) = matchup(i, holdout);
                if audit && a != 5 {
                    return Ok(Vec::new());
                }
                let seed = draft + 2 * i as u64;
                let opp = envs[b].draft(Policy::D1, &tables[b], seed + 1)?;
                let mut row = Vec::new();
                for policy in POLICIES {
                    let run = envs[a].draft(policy, &tables[a], seed)?;
                    let pair = if audit {
                        [benchmark::Outcome::Unfinished; 2]
                    } else {
                        play_pair(
                            &run.cards,
                            a + 1,
                            &opp.cards,
                            b + 1,
                            &cfg,
                            game + i as u32,
                            &eval,
                            &pool,
                            &rs,
                            &reg,
                        )
                    };
                    let detail = if holdout || audit {
                        let score = draft_model.predict_scaled(&run.cards, a + 1, &eval);
                        let features = cardbot_core::twopick::eval::extract_draft_features(
                            &run.cards,
                            a + 1,
                            &eval,
                        );
                        let terms: Vec<_> = features
                            .iter()
                            .zip(&draft_model.weights)
                            .take(58)
                            .map(|(x, w)| x * w * draft_model.scale_to_deck_eval)
                            .collect();
                        Some(serde_json::json!([score, run.cards, terms]))
                    } else {
                        None
                    };
                    row.push((pair, run.gains, detail));
                }
                Ok(row)
            })
            .collect::<Result<Vec<_>, _>>()?;
        for (j, row) in rows.into_iter().enumerate() {
            let i = lo + j;
            for (arm, (pair, g, detail)) in row.into_iter().enumerate() {
                if let Some(value) = detail {
                    writeln!(out, "DECK {i} {:?} {value}", POLICIES[arm])
                        .map_err(|e| e.to_string())?;
                }
                writeln!(
                    out,
                    "ROW {} {} {:?} {:?} {:?} {}",
                    i,
                    matchup(i, holdout).0 + 1,
                    POLICIES[arm],
                    pair[0],
                    pair[1],
                    serde_json::to_string(&g).unwrap()
                )
                .map_err(|e| e.to_string())?;
                scores[arm].push(pair);
                gains[arm].push(g);
            }
        }
        writeln!(
            out,
            "progress={} elapsed={:.2}s",
            scores[0].len(),
            start.elapsed().as_secs_f64()
        )
        .map_err(|e| e.to_string())?;
        out.flush().map_err(|e| e.to_string())?;
    }
    if audit {
        return Ok(());
    }
    for (arm, p) in POLICIES.iter().enumerate() {
        benchmark::report(&format!("{p:?}"), &scores[arm], game);
    }
    let valid = benchmark::valid_indices(&[&scores[0], &scores[1], &scores[2]])?;
    for cls in 0..=7 {
        if holdout && ![0, 1, 3, 6].contains(&cls) {
            continue;
        }
        let ids: Vec<_> = valid
            .iter()
            .copied()
            .filter(|i| cls == 0 || matchup(*i, holdout).0 + 1 == cls)
            .collect();
        if ids.len() < 2 {
            return Err("insufficient valid pairs".into());
        }
        for (arm, p) in POLICIES.iter().enumerate() {
            let score = |a: usize, i: usize| benchmark::score(&scores[a][i]).unwrap();
            let ds: Vec<_> = ids.iter().map(|&i| score(arm, i) - score(0, i)).collect();
            let (diff, low, high) = paired_ci(&ds);
            let mean = ids.iter().map(|&i| score(arm, i)).sum::<f64>() / ids.len() as f64;
            let g: Vec<_> = ids
                .iter()
                .flat_map(|&i| gains[arm][i].iter().map(|x| x.1))
                .collect();
            let total = g.iter().sum::<f64>();
            let pos = g.iter().filter(|&&x| x > 0.).count();
            println!("{} {p:?} pairs={} score={:.3}% vsD1={diff:+.3} [{low:+.3},{high:+.3}] rolls={} positive={} gain/roll={:.4} gain/deck={:.4}",if cls==0{"all"}else{CLASSES[cls]},ids.len(),mean*100.,g.len(),pos,total/g.len().max(1) as f64,total/ids.len() as f64);
        }
    }
    Ok(())
}

#[test]
fn holdout_balances_all_opponents() {
    for c in [0, 2, 5] {
        let mut counts = [0; 7];
        for i in 0..3 * N {
            let (a, b) = matchup(i, true);
            if a == c {
                counts[b] += 1;
            }
        }
        assert_eq!(counts.iter().sum::<usize>(), 5000);
        assert!(counts.iter().all(|&v| v == 714 || v == 715));
    }
    for i in 0..N {
        assert_eq!(matchup(i, false), (i % 7, (i / 7 + i + 4) % 7));
    }
}
