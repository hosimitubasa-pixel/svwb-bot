//! 普通双选 AI P1 消融验证：
//! 1) 固定打牌器（TE@1000 + lethal_order）与对手种子，做 S0/S1/S2/S3 选牌配对消融；
//! 2) 固定牌组与种子，做 `twopick_mulligan` vs `全留` 配对验证；
//! 3) 生成 `Fast`（10,000 副）vs `Eval`（350 副）对手先验偏差报告并测算 70 万副生成耗时。
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_p1_ablation`

use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset},
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, RustDecider},
        mock_game::{MockGame, Side},
    },
    twopick::{
        apply_twopick_mulligan, compile_twopick_decider, deck_spec_from_ids, draft_full_deck,
        twopick_mulligan, DraftMode, DraftPolicyConfig, OfferParams, RarityWeights, RerollDpTable,
        TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

fn play_one_game(
    my_ids: &[String],
    my_cls: usize,
    opp_ids: &[String],
    opp_cls: usize,
    my_cfg: &CompiledDecider,
    opp_cfg: &CompiledDecider,
    seed: u32,
    seat_str: &str,
    use_mulligan: bool,
    eval: &TwoPickEvaluator,
    pool: &TwoPickPool,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> f64 {
    let my_deck = deck_spec_from_ids(format!("me-{seed}"), my_cls, my_ids, pool);
    let opp_deck = deck_spec_from_ids(format!("opp-{seed}"), opp_cls, opp_ids, pool);
    let seat = parse_seat(seat_str);
    let mut opp_dec = RustDecider::new(opp_cfg);
    let mut my_dec = RustDecider::new(my_cfg);
    let mut g = MockGame::new_with_both_mulligans(
        &my_deck,
        &opp_deck,
        seed,
        seat,
        45,
        None,
        None,
        Some(&mut opp_dec),
        rs,
        reg,
    );
    if use_mulligan {
        let keep_me = twopick_mulligan(&g.hands[0], seat, my_ids, eval);
        apply_twopick_mulligan(&mut g, 0, &keep_me, seed as u64, rs, reg);
    }
    let mut steps = 0_usize;
    while !g.is_over() && steps < 400 {
        steps += 1;
        if g.active_player != Side::Me {
            let ost = g.project_state(Side::Opponent, rs);
            let oa = opp_dec.decide(&ost, rs, reg);
            if !g.replay_action(Side::Opponent, &oa, rs, reg).ok {
                break;
            }
            continue;
        }
        let st = g.project_state(Side::Me, rs);
        let act = my_dec.decide(&st, rs, reg);
        let r = g.do_me_action(&act, Some(&mut opp_dec), rs, reg);
        if !r.ok {
            let _ = g.do_me_action(&end_turn_action(), Some(&mut opp_dec), rs, reg);
        }
    }
    match g.over.as_ref().map(|o| o.winner.as_str()) {
        Some("me") => 1.0,
        Some("opponent") => 0.0,
        _ => 0.5,
    }
}

fn paired_ci(diffs: &[f64]) -> (f64, f64, f64) {
    let n = diffs.len() as f64;
    let mean = diffs.iter().sum::<f64>() / n;
    let var = diffs.iter().map(|d| (d - mean).powi(2)).sum::<f64>() / (n - 1.0).max(1.0);
    let se = (var / n).sqrt();
    let half = 1.96 * se;
    (mean * 100.0, (mean - half) * 100.0, (mean + half) * 100.0)
}

fn pearson(xs: &[f64], ys: &[f64]) -> f64 {
    let n = xs.len() as f64;
    let mx = xs.iter().sum::<f64>() / n;
    let my = ys.iter().sum::<f64>() / n;
    let mut num = 0.0;
    let mut dx = 0.0;
    let mut dy = 0.0;
    for (x, y) in xs.iter().zip(ys) {
        let a = x - mx;
        let b = y - my;
        num += a * b;
        dx += a * a;
        dy += b * b;
    }
    if dx == 0.0 || dy == 0.0 {
        0.0
    } else {
        num / (dx.sqrt() * dy.sqrt())
    }
}

fn main() -> Result<(), String> {
    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let mut rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    // 显式实验参数（2026-11-13 公告重随次数实验测试；未将 rules.verified 改为 true）。
    rules.reroll.class_overrides.insert("精灵".into(), 4);
    rules.reroll.class_overrides.insert("皇家".into(), 1);
    rules.reroll.class_overrides.insert("龙".into(), 4);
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

    // =========================================================================
    // 1) Fast vs Eval 先验偏差与生成吞吐
    // =========================================================================
    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let mut eval_pol = DraftPolicyConfig::for_mode(DraftMode::Eval);
    eval_pol.rollouts = 64;

    let fast_n = 10_000_usize;
    let t_fast = Instant::now();
    let fast_decks: Vec<_> = (0..fast_n)
        .into_par_iter()
        .map(|i| {
            let cls = (i % 7) + 1;
            draft_full_deck(&pool, &rules, &params, &dps, &eval, &fast_pol, Some(cls), 700_000 + i as u64).unwrap()
        })
        .collect();
    let fast_sec = t_fast.elapsed().as_secs_f64();
    let est_700k = fast_sec * (700_000.0 / fast_n as f64);

    let eval_n = 350_usize;
    let t_eval = Instant::now();
    let eval_decks: Vec<_> = (0..eval_n)
        .into_par_iter()
        .map(|i| {
            let cls = (i % 7) + 1;
            draft_full_deck(&pool, &rules, &params, &dps, &eval, &eval_pol, Some(cls), 800_000 + i as u64).unwrap()
        })
        .collect();
    let eval_sec = t_eval.elapsed().as_secs_f64();

    let summarize = |decks: &[cardbot_core::twopick::DraftRunResult]| {
        let mut counts: BTreeMap<String, f64> = BTreeMap::new();
        for c in &pool.cards {
            counts.insert(c.id.clone(), 0.0);
        }
        let mut rare_sum = 0.0;
        let mut rr_sum = 0.0;
        let mut cost_sum = 0.0;
        let mut base_sum = 0.0;
        let mut total_sum = 0.0;
        for d in decks {
            rr_sum += d.rerolls_used as f64;
            base_sum += d.breakdown.base_sum;
            total_sum += d.breakdown.total;
            for id in &d.picked {
                *counts.entry(id.clone()).or_insert(0.0) += 1.0;
                if let Some(c) = pool.get_by_id(id) {
                    rare_sum += c.rarity as f64;
                    cost_sum += c.cost as f64;
                }
            }
        }
        let n = decks.len() as f64;
        let rates: Vec<f64> = pool.cards.iter().map(|c| counts[&c.id] / n).collect();
        (rates, rr_sum / n, rare_sum / (n * 30.0), cost_sum / (n * 30.0), base_sum / n, total_sum / n)
    };
    let (fr, f_rr, f_rar, f_cost, f_base, f_tot) = summarize(&fast_decks);
    let (er, e_rr, e_rar, e_cost, e_base, e_tot) = summarize(&eval_decks);
    let corr = pearson(&fr, &er);

    println!("=== 1. Fast vs Eval 对手先验偏差与生成速度 ===");
    println!("  Fast {fast_n} 副耗时: {fast_sec:.3}s ({:.0} decks/s, 推算 70 万副约 {est_700k:.1}s)", fast_n as f64 / fast_sec);
    println!("  Eval {eval_n} 副耗时: {eval_sec:.3}s ({:.1} decks/s)", eval_n as f64 / eval_sec);
    println!("  Fast 均值: reroll={f_rr:.2} rarity={f_rar:.3} cost={f_cost:.2} base={f_base:.1} total={f_tot:.1}");
    println!("  Eval 均值: reroll={e_rr:.2} rarity={e_rar:.3} cost={e_cost:.2} base={e_base:.1} total={e_tot:.1}");
    println!("  307 张卡选入率 Pearson 相关系数: {corr:.4}");

    // =========================================================================
    // 2) 固定打牌器 TE@1000+lethal_order 配对选牌消融 S0 / S1 / S2 / S3
    // =========================================================================
    let mut s0_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    s0_pol.allow_reroll = false;
    s0_pol.use_deck_structure = false;
    let mut s1_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    s1_pol.allow_reroll = false;
    s1_pol.use_deck_structure = true;
    let s2_pol = fast_pol.clone();
    let s3_pol = eval_pol.clone();

    let n_pairs = 140_usize; // 每职业 20 副 × 7 职业，各打先/后手 => 280 局/配置。
    let opp_base_pol = s0_pol.clone();
    let opp_decks: Vec<_> = (0..n_pairs)
        .into_par_iter()
        .map(|i| {
            let cls = ((i + 3) % 7) + 1;
            draft_full_deck(&pool, &rules, &params, &dps, &eval, &opp_base_pol, Some(cls), 950_000 + i as u64).unwrap()
        })
        .collect();

    let arms = [
        ("S0_单卡分无重随", s0_pol),
        ("S1_结构分无重随", s1_pol),
        ("S2_结构分+DP重随(Fast)", s2_pol),
        ("S3_结构分+CRN重随(Eval64)", s3_pol),
    ];

    println!("\n=== 2. 选牌配对消融（每配置 {} 副 × 先后手 = {} 局，对手=S0 随机双选，打牌=TE@1000+lethal_order） ===", n_pairs, n_pairs * 2);
    let mut arm_scores: Vec<Vec<f64>> = Vec::new();
    let mut s2_decks_saved = Vec::new();
    for (name, pol) in &arms {
        let decks: Vec<_> = (0..n_pairs)
            .into_par_iter()
            .map(|i| {
                let cls = (i % 7) + 1;
                draft_full_deck(&pool, &rules, &params, &dps, &eval, pol, Some(cls), 600_000 + i as u64).unwrap()
            })
            .collect();
        let mean_base = decks.iter().map(|d| d.breakdown.base_sum).sum::<f64>() / n_pairs as f64;
        let mean_tot = decks.iter().map(|d| d.breakdown.total).sum::<f64>() / n_pairs as f64;
        let mean_rr = decks.iter().map(|d| d.rerolls_used as f64).sum::<f64>() / n_pairs as f64;

        let pair_scores: Vec<f64> = (0..n_pairs)
            .into_par_iter()
            .map(|i| {
                let md = &decks[i];
                let od = &opp_decks[i];
                let my_cfg = compile_twopick_decider(DraftMode::Train, &md.picked, &eval).unwrap();
                let opp_cfg = compile_twopick_decider(DraftMode::Train, &od.picked, &eval).unwrap();
                let seed = 42_000 + i as u32;
                let w1 = play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "first", true, &eval, &pool, &rs, &reg);
                let w2 = play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "second", true, &eval, &pool, &rs, &reg);
                0.5 * (w1 + w2)
            })
            .collect();
        let wr = pair_scores.iter().sum::<f64>() / n_pairs as f64 * 100.0;
        let diff_str = if let Some(base) = arm_scores.first() {
            let diffs: Vec<f64> = pair_scores.iter().zip(base).map(|(a, b)| a - b).collect();
            let (m, lo, hi) = paired_ci(&diffs);
            format!("{m:+.2}pp [{lo:+.2}, {hi:+.2}]")
        } else {
            "baseline".into()
        };
        println!("  {name:<26} | win={wr:.2}% | vs S0: {diff_str:<24} | base={mean_base:.1} tot={mean_tot:.1} rr={mean_rr:.2}");
        if name.starts_with("S2") {
            s2_decks_saved = decks;
        }
        arm_scores.push(pair_scores);
    }

    // 额外打印 S3 vs S2 配对差值
    let s3_vs_s2: Vec<f64> = arm_scores[3].iter().zip(&arm_scores[2]).map(|(a, b)| a - b).collect();
    let (m, lo, hi) = paired_ci(&s3_vs_s2);
    println!("  [对比] S3 vs S2: {m:+.2}pp [{lo:+.2}, {hi:+.2}]");
    let s2_vs_s1: Vec<f64> = arm_scores[2].iter().zip(&arm_scores[1]).map(|(a, b)| a - b).collect();
    let (m12, lo12, hi12) = paired_ci(&s2_vs_s1);
    println!("  [对比] S2 vs S1 (重随增益): {m12:+.2}pp [{lo12:+.2}, {hi12:+.2}]");

    // =========================================================================
    // 3) 起手留牌配对验证：twopick_mulligan vs 全留
    // =========================================================================
    let mull_diffs: Vec<f64> = (0..n_pairs)
        .into_par_iter()
        .map(|i| {
            let md = &s2_decks_saved[i];
            let od = &opp_decks[i];
            let my_cfg = compile_twopick_decider(DraftMode::Train, &md.picked, &eval).unwrap();
            let opp_cfg = compile_twopick_decider(DraftMode::Train, &od.picked, &eval).unwrap();
            let seed = 88_000 + i as u32;
            let on = 0.5 * (
                play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "first", true, &eval, &pool, &rs, &reg)
                + play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "second", true, &eval, &pool, &rs, &reg)
            );
            let off = 0.5 * (
                play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "first", false, &eval, &pool, &rs, &reg)
                + play_one_game(&md.picked, md.cls, &od.picked, od.cls, &my_cfg, &opp_cfg, seed, "second", false, &eval, &pool, &rs, &reg)
            );
            on - off
        })
        .collect();
    let (mm, mlo, mhi) = paired_ci(&mull_diffs);
    println!("\n=== 3. 起手留牌配对验证（{n_pairs} 副 × 先后手 = {} 局） ===", n_pairs * 2);
    println!("  twopick_mulligan vs 全留: {mm:+.2}pp [{mlo:+.2}, {mhi:+.2}]");

    Ok(())
}
