//! 普通双选 AI P0 性能与回归对照（Task 0.9）。
//! 使用 `twopick` 抽样生成的真实 30 张双选牌组（显式实验参数），
//! 在相同硬件、相同牌组、相同种子、相同线程数下对比 A / B / C / D 四档配置。
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_bench_p0`

use cardbot_core::{
    core::{
        legality::{enumerate_actions, leader_face_damage},
        registry::CardRegistry,
        ruleset::Ruleset,
    },
    decide::{
        heuristic::EvalOpts,
        te_leaf::TeLeafConfig,
        turn_ends::{enumerate_turn_ends, TurnEndsOpts},
    },
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, DeciderSpec, RustDecider},
        mock_game::{DeckEntrySpec, DeckSpec, MockGame, Side},
    },
    twopick::{
        apply_pick, draw_opening_offers, DraftState, OfferParams, RarityWeights, TwoPickPool,
        TwoPickRules, CLASSES,
    },
};
use rayon::prelude::*;
use std::collections::BTreeMap;
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::time::Instant;

struct ArmCfg {
    name: &'static str,
    te_opts: TurnEndsOpts,
}

#[derive(Default)]
struct GameStat {
    turns: i32,
    decisions: usize,
    nodes: usize,
    lat_ms: Vec<f64>,
    lethal_opps: usize,
    lethal_misses: usize,
    unused_ep_loss: bool,
    me_lost: bool,
    illegals: usize,
    panics: usize,
}

fn build_deck(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    cls: usize,
    seed: u64,
) -> DeckSpec {
    let opening = draw_opening_offers(pool, rules, seed, 0).unwrap();
    let mut st =
        DraftState::start(pool, rules, params, cls, opening[cls - 1].clone(), seed, 0).unwrap();
    for r in 0..rules.round_count {
        let side = ((seed.wrapping_add(r as u64)) & 1) as usize;
        let done = apply_pick(&mut st, side, pool, rules, params, seed, 0).unwrap();
        if done {
            break;
        }
    }
    let mut counts: BTreeMap<String, i32> = BTreeMap::new();
    for id in st.picked {
        *counts.entry(id).or_insert(0) += 1;
    }
    let cards = counts
        .into_iter()
        .map(|(id, count)| {
            let name = pool.get_by_id(&id).map(|c| c.name.clone()).unwrap_or_default();
            DeckEntrySpec {
                id: Some(serde_json::Value::String(id)),
                card_id: None,
                name,
                cost: None,
                count: Some(count),
            }
        })
        .collect();
    DeckSpec {
        id: format!("tp-{cls}-{seed}"),
        name: format!("双选{}", CLASSES[cls]),
        cls: CLASSES[cls].into(),
        cards,
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn main() -> Result<(), String> {
    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    let pool = TwoPickPool::load_from_path(Path::new("data/cards/twopick-current.json"))?;
    // 显式实验参数（未宣称为真实录盘标定值）。
    let params = OfferParams {
        normal_neutral_rate: 0.08,
        reroll_neutral_rate: 0.08,
        reroll_rarity_weights: Some(RarityWeights::uniform()),
        experimental: true,
    };

    // 固定 7×4 = 28 组配对双选牌组（共 56 局/配置，先后手各半）。
    let mut pairs: Vec<(DeckSpec, DeckSpec, u32, &'static str)> = Vec::new();
    for i in 0..28_u64 {
        let cls_a = ((i % 7) + 1) as usize;
        let cls_b = (((i + 3) % 7) + 1) as usize;
        let da = build_deck(&pool, &rules, &params, cls_a, 910_000 + i * 2);
        let db = build_deck(&pool, &rules, &params, cls_b, 910_001 + i * 2);
        pairs.push((da.clone(), db.clone(), 50_000 + i as u32, "first"));
        pairs.push((da, db, 50_000 + i as u32, "second"));
    }

    let opp_cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "heurTuned".into(),
            ..Default::default()
        },
        &Default::default(),
    )?;

    let arms = [
        ArmCfg {
            name: "A_原始TE",
            te_opts: TurnEndsOpts {
                node_cap: 1000,
                key_card_top_k: 0,
                lethal_order: false,
                reply_top_k: 0,
                evo_reserve_cap: 0,
                ..TurnEndsOpts::default()
            },
        },
        ArmCfg {
            name: "B_TE+斩杀排序",
            te_opts: TurnEndsOpts {
                node_cap: 1000,
                key_card_top_k: 0,
                lethal_order: true,
                reply_top_k: 0,
                evo_reserve_cap: 0,
                ..TurnEndsOpts::default()
            },
        },
        ArmCfg {
            name: "C_TE+斩杀+防守",
            te_opts: TurnEndsOpts {
                node_cap: 1000,
                key_card_top_k: 0,
                lethal_order: true,
                reply_top_k: 4,
                reply_threat_ratio: 0.55,
                evo_reserve_cap: 0,
                ..TurnEndsOpts::default()
            },
        },
        ArmCfg {
            name: "D_TE+斩杀+防守+进化保底",
            te_opts: TurnEndsOpts {
                node_cap: 1000,
                key_card_top_k: 0,
                lethal_order: true,
                reply_top_k: 4,
                reply_threat_ratio: 0.55,
                evo_reserve_cap: 40,
                ..TurnEndsOpts::default()
            },
        },
    ];

    let pool_threads = rayon::current_num_threads();
    println!("=== 普通双选 P0 性能与回归对照 (games={}, threads={pool_threads}, node_cap=1000) ===", pairs.len());

    let mut base_gps = 0.0_f64;
    let mut md_rows = Vec::new();

    for arm in &arms {
        let eval_opts = EvalOpts::default();
        let te_cfg = TeLeafConfig::default();
        let t0 = Instant::now();
        let stats: Vec<GameStat> = pairs
            .par_iter()
            .map(|(da, db, seed, seat)| {
                let mut gs = GameStat::default();
                let res = catch_unwind(AssertUnwindSafe(|| {
                    let mut opp = RustDecider::new(&opp_cfg);
                    let mut g = MockGame::new_with_both_mulligans(
                        da,
                        db,
                        *seed,
                        parse_seat(seat),
                        45,
                        None,
                        None,
                        Some(&mut opp),
                        &rs,
                        &reg,
                    );
                    let mut had_unused_ep = false;
                    let mut step = 0usize;
                    while !g.is_over() && step < 400 {
                        step += 1;
                        if g.active_player != Side::Me {
                            let ost = g.project_state(Side::Opponent, &rs);
                            let oa = opp.decide(&ost, &rs, &reg);
                            let r = g.replay_action(Side::Opponent, &oa, &rs, &reg);
                            if !r.ok {
                                eprintln!("OPP_ILLEGAL seed={seed} turn={} action={:?} note={:?}", g.turn_by_side[1], oa.action_type, r.note);
                                gs.illegals += 1;
                                break;
                            }
                            continue;
                        }
                        let st = g.project_state(Side::Me, &rs);
                        let visible_lethal =
                            st.opponent.health > 0 && leader_face_damage(&st) >= st.opponent.health;
                        let acts = enumerate_actions(&st, &rs, &reg);
                        let can_evo = acts.iter().any(|a| a.action_type == "EVOLVE");

                        let dt0 = Instant::now();
                        let tr = enumerate_turn_ends(
                            &st,
                            &rs,
                            &reg,
                            &eval_opts,
                            None,
                            0.0,
                            &te_cfg,
                            &arm.te_opts,
                            None,
                        );
                        let elapsed = dt0.elapsed().as_secs_f64() * 1000.0;
                        gs.decisions += 1;
                        gs.nodes += tr.nodes;
                        gs.lat_ms.push(elapsed);

                        if visible_lethal {
                            gs.lethal_opps += 1;
                            if tr.value < arm.te_opts.lethal - 1.0 {
                                gs.lethal_misses += 1;
                            }
                        }
                        let used_evo = tr.moves.iter().any(|m| m.action_type == "EVOLVE");
                        if can_evo && !used_evo && tr.value < arm.te_opts.lethal - 1.0 {
                            had_unused_ep = true;
                        }

                        // 按真实 RustDecider 回合缓存语义执行：遇抽牌、手牌变化或计划失效立即重搜。
                        if let Some(first) = tr.moves.first() {
                            let mut prev_deck = st.me.deck_count;
                            let mut r = g.do_me_action(first, Some(&mut opp), &rs, &reg);
                            if !r.ok {
                                eprintln!("ME_FIRST_ILLEGAL seed={seed} turn={} move={:?} note={:?}", g.turn_by_side[0], first.action_type, r.note);
                                gs.illegals += 1;
                                break;
                            }
                            for m in tr.moves.iter().skip(1) {
                                if g.is_over() || g.active_player != Side::Me {
                                    break;
                                }
                                let cur = g.project_state(Side::Me, &rs);
                                if cur.me.deck_count != prev_deck {
                                    break;
                                }
                                if !cardbot_core::core::legality::validate_action(&cur, m, &rs, &reg) {
                                    break;
                                }
                                prev_deck = cur.me.deck_count;
                                r = g.do_me_action(m, Some(&mut opp), &rs, &reg);
                                if !r.ok {
                                    eprintln!("ME_STEP_ILLEGAL seed={seed} turn={} move={:?} note={:?}", g.turn_by_side[0], m.action_type, r.note);
                                    gs.illegals += 1;
                                    break;
                                }
                            }
                        } else {
                            let r = g.do_me_action(&end_turn_action(), Some(&mut opp), &rs, &reg);
                            if !r.ok {
                                eprintln!("END_TURN_ILLEGAL seed={seed} turn={} note={:?}", g.turn_by_side[0], r.note);
                                gs.illegals += 1;
                                break;
                            }
                        }
                        // 若计划全部走完且未包含 END_TURN，则显式结束当前回合。
                        let plan_completed = {
                            // 外层每次若抽牌/失效退出则应继续重搜；若 tr.moves 为空已经在上方 END_TURN。
                            false
                        };
                        let _ = plan_completed;
                    }
                    gs.turns = g.turn_by_side[0];
                    if g.over.as_ref().is_some_and(|o| o.winner == "opponent") {
                        gs.me_lost = true;
                        gs.unused_ep_loss = had_unused_ep;
                    }
                }));
                if res.is_err() {
                    gs.panics += 1;
                }
                gs
            })
            .collect();
        let wall = t0.elapsed().as_secs_f64();
        let n_games = stats.len() as f64;
        let wins = stats.iter().filter(|s| !s.me_lost && s.panics == 0).count();
        let losses = stats.iter().filter(|s| s.me_lost).count();
        let total_nodes: usize = stats.iter().map(|s| s.nodes).sum();
        let _total_dec: usize = stats.iter().map(|s| s.decisions).sum();
        let lethal_opps: usize = stats.iter().map(|s| s.lethal_opps).sum();
        let lethal_misses: usize = stats.iter().map(|s| s.lethal_misses).sum();
        let unused_ep_losses: usize = stats.iter().filter(|s| s.unused_ep_loss).count();
        let illegals: usize = stats.iter().map(|s| s.illegals).sum();
        let panics: usize = stats.iter().map(|s| s.panics).sum();
        let mut all_lat: Vec<f64> = stats.into_iter().flat_map(|s| s.lat_ms).collect();
        all_lat.sort_by(|a, b| a.total_cmp(b));
        let mean_ms = if all_lat.is_empty() {
            0.0
        } else {
            all_lat.iter().sum::<f64>() / all_lat.len() as f64
        };
        let gps = n_games / wall.max(1e-6);
        let nps = (total_nodes as f64) / wall.max(1e-6);
        if base_gps == 0.0 {
            base_gps = gps;
        }
        let delta_pct = (gps - base_gps) / base_gps * 100.0;
        let lmr = if lethal_opps == 0 {
            0.0
        } else {
            lethal_misses as f64 / lethal_opps as f64 * 100.0
        };
        let uep = if losses == 0 {
            0.0
        } else {
            unused_ep_losses as f64 / losses as f64 * 100.0
        };

        println!(
            "{:<22} | win={wins}/{total} | gps={gps:.2} ({delta_pct:+.1}%) | nps={nps:.0} | mean={mean_ms:.2}ms p50={:.2} p95={:.2} p99={:.2} | vis_lethal_miss={lethal_misses}/{lethal_opps} ({lmr:.2}%) | unused_ep_loss={unused_ep_losses}/{losses} ({uep:.1}%) | illegal={illegals} panic={panics}",
            arm.name,
            percentile(&all_lat, 0.50),
            percentile(&all_lat, 0.95),
            percentile(&all_lat, 0.99),
            total = pairs.len(),
        );
        md_rows.push(format!(
            "| {} | {}/{} | {:.2} ({:+.1}%) | {:.0} | {:.2} | {:.2} | {:.2} | {:.2} | {}/{} ({:.2}%) | {}/{} ({:.1}%) | {} | {} |",
            arm.name,
            wins,
            pairs.len(),
            gps,
            delta_pct,
            nps,
            mean_ms,
            percentile(&all_lat, 0.50),
            percentile(&all_lat, 0.95),
            percentile(&all_lat, 0.99),
            lethal_misses,
            lethal_opps,
            lmr,
            unused_ep_losses,
            losses,
            uep,
            illegals,
            panics,
        ));
    }

    let _ = fs::write("logs/twopick_bench_p0_rows.md", md_rows.join("\n"));
    Ok(())
}
