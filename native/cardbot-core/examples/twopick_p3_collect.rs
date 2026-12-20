//! 普通双选 AI P3 —— 用 P2 强打牌器采集选牌监督数据（分层岭回归 DraftModel 训练用）。
//!
//! 对 1,050 副独立选牌（每职业 150 副；一半 `Fast`，一半 `Train` 带探索扰动 `noise_sigma=6.0`），
//! 每副牌对冻结随机双选对手打先后手各 1 局（共 2,100 局），输出：
//! - `logs/twopick/p3-pilot/meta.json`
//! - `logs/twopick/p3-pilot/draft_data.jsonl`
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_p3_collect -- data/twopick/play-value-net-pilot.json 0.5 1050`

use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset, state::Seat},
    decide::{phi_learned::PhiModel, turn_ends::TurnEndsOpts},
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, DeciderSpec, RustDecider},
        mock_game::{MockGame, Side},
    },
    twopick::{
        apply_twopick_mulligan, deck_spec_from_ids, draft_full_deck,
        eval::{extract_draft_features, DRAFT_STRUCT_DIM},
        twopick_eval_opts, twopick_mulligan, DraftMode, DraftPolicyConfig, OfferParams,
        RarityWeights, RerollDpTable, TwoPickEvaluator, TwoPickPool, TwoPickRules,
    },
};
use rayon::prelude::*;
use serde_json::json;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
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
) -> f64 {
    let mut sum = 0.0;
    for seat_str in ["first", "second"] {
        let my_deck = deck_spec_from_ids(format!("p3m-{seed}"), my_cls, my_ids, pool);
        let opp_deck = deck_spec_from_ids(format!("p3o-{seed}"), opp_cls, opp_ids, pool);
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
        let km = twopick_mulligan(&g.hands[0], seat, my_ids, eval);
        apply_twopick_mulligan(&mut g, 0, &km, seed as u64, rs, reg);
        let opp_seat = if seat == Seat::First {
            Seat::Second
        } else {
            Seat::First
        };
        let ko = twopick_mulligan(&g.hands[1], opp_seat, opp_ids, eval);
        apply_twopick_mulligan(&mut g, 1, &ko, seed as u64 + 7, rs, reg);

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
        sum += match g.over.as_ref().map(|o| o.winner.as_str()) {
            Some("me") => 1.0,
            Some("opponent") => 0.0,
            _ => 0.5,
        };
    }
    sum * 0.5
}

fn main() -> Result<(), String> {
    let model_path = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "data/twopick/play-value-net-64.json".into());
    let lambda: f64 = std::env::args()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.5);
    let n_drafts: usize = std::env::args()
        .nth(3)
        .and_then(|s| s.parse().ok())
        .unwrap_or(1050);

    let out_dir_s = std::env::args()
        .nth(4)
        .unwrap_or_else(|| "logs/twopick/p3-v2".into());
    let out_dir = Path::new(&out_dir_s);
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let use_burst: bool = std::env::args()
        .nth(5)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0) != 0;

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

    let mut eval_opts = twopick_eval_opts(None);
    eval_opts.use_twopick_burst = use_burst;
    let te_opts = TurnEndsOpts {
        node_cap: 800,
        key_card_top_k: 0,
        lethal_order: true,
        ..Default::default()
    };
    let play_cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "te".into(),
            eval_opts: eval_opts.clone(),
            model_key: Some("tp_play".into()),
            lambda,
            te_opts: te_opts.clone(),
            use_turn_cache: true,
            ..Default::default()
        },
        &models,
    )?;

    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let mut noisy_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    noisy_pol.noise_sigma = 8.0; // 快速带扰动探索，覆盖更广曲线与冷门单卡组合

    let t0 = Instant::now();
    let rows: Vec<String> = (0..n_drafts)
        .into_par_iter()
        .map(|i| {
            let cls = (i % 7) + 1;
            let opp_cls = ((i / 7 + i + 1) % 7) + 1;
            let is_noisy = (i / 7) % 2 == 1;
            let pol = if is_noisy { &noisy_pol } else { &fast_pol };
            let md = draft_full_deck(&pool, &rules, &params, &dps, &eval, pol, Some(cls), 5_000_000 + i as u64 * 2).unwrap();
            let od = draft_full_deck(&pool, &rules, &params, &dps, &eval, &fast_pol, Some(opp_cls), 5_000_001 + i as u64 * 2).unwrap();
            let win_score = play_pair(
                &md.picked,
                md.cls,
                &od.picked,
                od.cls,
                &play_cfg,
                &play_cfg,
                6_000_000_u32 + i as u32,
                &eval,
                &pool,
                &rs,
                &reg,
            );
            let feats = extract_draft_features(&md.picked, md.cls, &eval);
            json!({
                "idx": i,
                "cls": md.cls,
                "oppCls": od.cls,
                "oppBaseSum": od.breakdown.base_sum,
                "source": if is_noisy { "noisy_fast" } else { "fast" },
                "rerollsUsed": md.rerolls_used,
                "winScore": win_score,
                "features": feats
            })
            .to_string()
        })
        .collect();
    let sec = t0.elapsed().as_secs_f64();

    let card_order: Vec<String> = eval.entries.iter().map(|e| e.id.clone()).collect();
    let meta = json!({
        "version": rules.version,
        "playModel": model_path,
        "lambda": lambda,
        "drafts": n_drafts,
        "games": n_drafts * 2,
        "seconds": sec,
        "structDim": DRAFT_STRUCT_DIM,
        "cardOrder": card_order
    });
    fs::write(out_dir.join("meta.json"), serde_json::to_string_pretty(&meta).unwrap())
        .map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(File::create(out_dir.join("draft_data.jsonl")).map_err(|e| e.to_string())?);
    for line in &rows {
        writeln!(w, "{line}").map_err(|e| e.to_string())?;
    }
    w.flush().map_err(|e| e.to_string())?;
    println!(
        "P3 选牌采样完成: {n_drafts} 副 × 先后手 = {} 局，耗时 {sec:.2}s ({:.2} games/s)",
        n_drafts * 2,
        (n_drafts * 2) as f64 / sec
    );
    Ok(())
}
