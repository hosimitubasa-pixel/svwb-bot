//! 普通双选 AI P3 —— 双模型独立配对盲测：
//! 固定 P2 强打牌器（PlayValueNet）与完全独立的开局/对手/对局种子，
//! 对比 `D0: P1 DeckEval` vs `D1: P3 DraftModel（分层岭回归）`。
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_p3_eval -- data/twopick/play-value-net-64.json 0.5 data/twopick/draft-model-pilot.json 280`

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
        apply_pick, apply_reroll, deck_spec_from_ids,
        draft::{decide_draft_step, DraftAction},
        draw_opening_offers,
        eval::DraftModel,
        twopick_eval_opts, DraftMode, DraftPolicyConfig, DraftState, OfferParams, RarityWeights,
        RerollDpTable, TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

fn draft_with_model(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    dmodel: &DraftModel,
    cls: usize,
    seed: u64,
) -> Vec<String> {
    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let opening = draw_opening_offers(pool, rules, seed, 0).unwrap();
    let mut st =
        DraftState::start(pool, rules, params, cls, opening[cls - 1].clone(), seed, 0).unwrap();
    while st.round < rules.round_count {
        // 先用 DP 预约价决定是否重随（保持公平只替换挑左/挑右打分器为 DraftModel！）。
        let dec = decide_draft_step(&st, pool, rules, params, dp, eval, &fast_pol, seed).unwrap();
        if dec.action == DraftAction::Reroll && st.rerolls_left > 0 {
            apply_reroll(&mut st, pool, rules, params, seed, 0).unwrap();
            continue;
        }
        let mut l_ids = st.picked.clone();
        l_ids.extend_from_slice(&st.current_offers[0]);
        let mut r_ids = st.picked.clone();
        r_ids.extend_from_slice(&st.current_offers[1]);
        let sl = dmodel.predict_scaled(&l_ids, cls, eval);
        let sr = dmodel.predict_scaled(&r_ids, cls, eval);
        let side = if sr > sl { 1 } else { 0 };
        apply_pick(&mut st, side, pool, rules, params, seed, 0).unwrap();
    }
    st.picked
}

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

fn main() -> Result<(), String> {
    let play_model_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "data/twopick/play-value-net-64.json".into());
    let lambda: f64 = std::env::args()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.5);
    let draft_model_path = std::env::args()
        .nth(3)
        .unwrap_or_else(|| "data/twopick/draft-model-pilot.json".into());
    let n_pairs: usize = std::env::args()
        .nth(4)
        .and_then(|s| s.parse().ok())
        .unwrap_or(700);
    let use_burst: bool = std::env::args()
        .nth(5)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0)
        != 0;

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
    let dmodel = DraftModel::load_from_path(Path::new(&draft_model_path))?;

    let pmodel = Arc::new(PhiModel::load_from_path(Path::new(&play_model_path))?);
    let mut models = HashMap::new();
    models.insert("tp_play".to_string(), pmodel);
    let mut eval_opts = twopick_eval_opts(None);
    eval_opts.use_twopick_burst = use_burst;
    let cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "te".into(),
            eval_opts,
            model_key: Some("tp_play".into()),
            lambda,
            te_opts: TurnEndsOpts {
                node_cap: 800,
                key_card_top_k: 0,
                lethal_order: true,
                ..Default::default()
            },
            use_turn_cache: true,
            ..Default::default()
        },
        &models,
    )?;

    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let mut eval_dm_pol = DraftPolicyConfig::for_mode(DraftMode::Eval);
    eval_dm_pol.rollouts = 32;
    let t0 = Instant::now();
    // 同开局、同对手、同种子，比较 D0(DeckEval+DP) vs D1(DraftModel+DP) vs D2(DraftModel+CRN Rollout)。
    let results: Vec<(Pair, Pair, Pair, usize)> = (0..n_pairs)
        .into_par_iter()
        .map(|i| {
            let cls = (i % 7) + 1;
            let opp_cls = ((i / 7 + i + 3) % 7) + 1;
            let d_seed = 11_000_000 + i as u64 * 2;
            let o_seed = 11_000_001 + i as u64 * 2;
            let g_seed = 12_000_000_u32 + i as u32;

            let d0 = cardbot_core::twopick::draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(cls),
                d_seed,
            )
            .unwrap()
            .picked;
            let d1 = draft_with_model(
                &pool,
                &rules,
                &params,
                &dps[cls - 1],
                &eval,
                &dmodel,
                cls,
                d_seed,
            );
            let d2 = cardbot_core::twopick::draft::draft_full_deck_with_model(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &eval_dm_pol,
                Some(&dmodel),
                Some(cls),
                d_seed,
            )
            .unwrap()
            .picked;
            let opp = cardbot_core::twopick::draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(opp_cls),
                o_seed,
            )
            .unwrap()
            .picked;

            let changed = usize::from(d0 != d1);
            let w0 = play_pair(
                &d0, cls, &opp, opp_cls, &cfg, g_seed, &eval, &pool, &rs, &reg,
            );
            let w1 = play_pair(
                &d1, cls, &opp, opp_cls, &cfg, g_seed, &eval, &pool, &rs, &reg,
            );
            let w2 = play_pair(
                &d2, cls, &opp, opp_cls, &cfg, g_seed, &eval, &pool, &rs, &reg,
            );
            (w0, w1, w2, changed)
        })
        .collect();
    let sec = t0.elapsed().as_secs_f64();

    let arms: [Vec<Pair>; 3] = [
        results.iter().map(|x| x.0).collect(),
        results.iter().map(|x| x.1).collect(),
        results.iter().map(|x| x.2).collect(),
    ];
    for (i, arm) in arms.iter().enumerate() {
        benchmark::report(&format!("D{i}"), arm, 12_000_000);
    }
    let valid = benchmark::valid_indices(&[&arms[0], &arms[1], &arms[2]])?;
    let results: Vec<_> = valid
        .iter()
        .map(|&i| {
            let (a, b, c, changed) = results[i];
            (
                benchmark::score(&a).unwrap(),
                benchmark::score(&b).unwrap(),
                benchmark::score(&c).unwrap(),
                changed,
            )
        })
        .collect();
    let n_pairs = results.len();
    let w0_sum: f64 = results.iter().map(|x| x.0).sum();
    let w1_sum: f64 = results.iter().map(|x| x.1).sum();
    let w2_sum: f64 = results.iter().map(|x| x.2).sum();
    let changed_n: usize = results.iter().map(|x| x.3).sum();
    let d10: Vec<f64> = results.iter().map(|x| x.1 - x.0).collect();
    let d20: Vec<f64> = results.iter().map(|x| x.2 - x.0).collect();
    let d21: Vec<f64> = results.iter().map(|x| x.2 - x.1).collect();
    let (m10, lo10, hi10) = paired_ci(&d10);
    let (m20, lo20, hi20) = paired_ci(&d20);
    let (m21, lo21, hi21) = paired_ci(&d21);
    println!(
        "=== 双模型独立盲测 ({n_pairs} 副 × 先后手 = {} 局/配置，双端打牌=PlayValueNet) ===",
        n_pairs * 2
    );
    println!(
        "  D0 (P1 DeckEval + DP 重随):            {:.2}%",
        w0_sum / n_pairs as f64 * 100.0
    );
    println!("  D1 (P3 DraftModel + DP 重随):          {:.2}% | vs D0: {m10:+.2}pp [{lo10:+.2}, {hi10:+.2}]", w1_sum / n_pairs as f64 * 100.0);
    println!("  D2 (P3 DraftModel + CRN Rollout32):    {:.2}% | vs D0: {m20:+.2}pp [{lo20:+.2}, {hi20:+.2}] | vs D1: {m21:+.2}pp [{lo21:+.2}, {hi21:+.2}]", w2_sum / n_pairs as f64 * 100.0);
    println!("  D1 相对 D0 选牌改变副数: {changed_n}/{n_pairs} | 总耗时 {sec:.2}s");
    Ok(())
}
