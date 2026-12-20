//! 普通双选 AI P2 本地小闭环采集器：
//! 1) 使用 `DraftMode::Fast` 生成 140,000 副双选牌组并统计 `data/twopick/opponent-prior.json`；
//! 2) 使用 `DraftMode::Train` 生成独立 30 张双选牌组，执行 1,400 局（7 职业均衡、先后手各半），
//!    严格开启 `disable_constructed_burst = true`、`key_card_top_k = 0`、`film = None`；
//! 3) 反事实分叉采集 `logs/twopick/p2-pilot/data.{x.f32,y.f32,meta.json}`（兼容 `tmp_fit_pw_mlp.py`）；
//! 4) 同步统计双选版无偏生存曲线 `data/twopick/burst-table.json`；
//! 5) 导出 8 张 `APPROX` 金虹卡使用率异常监控 JSON。
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_p2_collect`

use cardbot_core::{
    core::{
        legality::{apply_action_locally, enumerate_actions},
        registry::CardRegistry,
        ruleset::Ruleset,
    },
    decide::{
        heuristic::position_value_gs,
        phi_vector::{phi_vector_gs, MODEL_INPUTS, PHI_VECTOR_NAMES},
        turn_ends::enumerate_turn_ends,
    },
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, DeciderSpec, RustDecider},
        mock_game::{MockGame, Side},
    },
    twopick::{
        apply_twopick_mulligan, deck_spec_from_ids, derive_rng, draft_full_deck,
        twopick_eval_opts, twopick_mulligan, DraftMode, DraftPolicyConfig, DraftStream,
        OfferParams, RarityWeights, RerollDpTable, TwoPickEvaluator, TwoPickPool, TwoPickRules,
        CLASSES,
    },
};
use rayon::prelude::*;
use serde_json::json;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::time::Instant;

const APPROX_HIGH_RARITY_IDS: [&str; 8] = [
    "10754110", // 傍死的安纳提玛·徒姬
    "10813310", // 水镜的信赖
    "10864110", // 飞跃的姐妹·贝尔迪俪亚&卡诗黛儿
    "10933110", // 陶醉的才女
    "11044110", // 天噬三恶·莱特欧芙
    "11073110", // 人灭绅士
    "11073310", // 最凶恶的收容
    "11074110", // 人灭三恶·兰佩吉
];

#[derive(Clone, Default)]
struct CardUsageStat {
    drafted_decks: usize,
    drawn_games: usize,
    played_games: usize,
    won_when_drafted: f64,
    won_when_drawn: f64,
    won_when_played: f64,
}

struct SampleRow {
    vec: [f32; MODEL_INPUTS],
    y: f32,
    dpid: f32,
    gid: f32,
    leaf_phi: f32,
    hp_diff: f32,
}

struct BurstObs {
    cls: usize,
    pp: usize,
    evo: usize,
    guards: usize,
    hand: usize,
    rem_hp: i32,
    hidden_dmg: i32,
}

struct GameOut {
    gid: usize,
    samples: Vec<SampleRow>,
    burst: Vec<BurstObs>,
    me_win: f64,
    opp_win: f64,
    draw: bool,
    me_cls: usize,
    valid_groups: usize,
    no_info_groups: usize,
    card_stats: HashMap<String, (bool, bool, bool, f64)>, // (drafted, drawn, played, win)
    elapsed_turns: i32,
    decider_errors: usize,
}

fn finish_branch(
    mut g: MockGame,
    opp_cfg: &CompiledDecider,
    followup_cfg: &CompiledDecider,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> (f64, i32, usize) {
    let mut opp = RustDecider::new(opp_cfg);
    let mut me = RustDecider::new(followup_cfg);
    let mut steps = 0_usize;
    let mut errs = 0_usize;
    while !g.is_over() && steps < 300 {
        steps += 1;
        if g.active_player != Side::Me {
            let ost = g.project_state(Side::Opponent, rs);
            let oa = opp.decide(&ost, rs, reg);
            if !g.replay_action(Side::Opponent, &oa, rs, reg).ok {
                errs += 1;
                break;
            }
            continue;
        }
        let st = g.project_state(Side::Me, rs);
        let act = me.decide(&st, rs, reg);
        let r = g.do_me_action(&act, Some(&mut opp), rs, reg);
        if !r.ok {
            errs += 1;
            let _ = g.do_me_action(&end_turn_action(), Some(&mut opp), rs, reg);
        }
    }
    let y = match g.over.as_ref().map(|o| o.winner.as_str()) {
        Some("me") => 1.0,
        Some("opponent") => -1.0,
        _ => 0.0,
    };
    let hp_diff = g.sides[0].health - g.sides[1].health;
    (y, hp_diff, errs)
}

fn main() -> Result<(), String> {
    let n_games: usize = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(4200);
    let use_twopick_burst: bool = std::env::args()
        .nth(2)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0) != 0;
    let out_tag = std::env::args()
        .nth(3)
        .unwrap_or_else(|| "p2-v2".into());
    let out_dir_buf = Path::new("logs/twopick").join(&out_tag);
    let out_dir = out_dir_buf.as_path();
    fs::create_dir_all(out_dir).map_err(|e| e.to_string())?;
    let write_tables = std::env::args()
        .nth(4)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(1) != 0;

    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let data_dir = Path::new("data/twopick");
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    let rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    // 按用户指定锁定：全职业默认 2 次重随（classOverrides 为空），不限卡。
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
    // 1) 生成双选 OpponentPrior（Fast 模式 140,000 副 = 每职业 20,000 副）
    // =========================================================================
    let prior_per_cls = 20_000_usize;
    let fast_pol = DraftPolicyConfig::for_mode(DraftMode::Fast);
    let tp0 = Instant::now();
    let prior_by_cls: Vec<(usize, BTreeMap<String, usize>, f64, f64, [f64; 8])> = (1..=7)
        .into_par_iter()
        .map(|cls| {
            let mut counts: BTreeMap<String, usize> = BTreeMap::new();
            let mut rare_sum = 0.0;
            let mut cost_sum = 0.0;
            let mut curve = [0.0_f64; 8];
            for i in 0..prior_per_cls {
                let d = draft_full_deck(
                    &pool,
                    &rules,
                    &params,
                    &dps,
                    &eval,
                    &fast_pol,
                    Some(cls),
                    1_200_000 + (cls as u64) * 100_000 + i as u64,
                )
                .unwrap();
                for id in d.picked {
                    *counts.entry(id.clone()).or_insert(0) += 1;
                    if let Some(c) = pool.get_by_id(&id) {
                        rare_sum += c.rarity as f64;
                        cost_sum += c.cost as f64;
                        curve[c.cost.clamp(0, 7) as usize] += 1.0;
                    }
                }
            }
            let n = prior_per_cls as f64;
            for x in &mut curve {
                *x /= n;
            }
            (cls, counts, rare_sum / (n * 30.0), cost_sum / (n * 30.0), curve)
        })
        .collect();
    let mut prior_classes_json = BTreeMap::new();
    for (cls, counts, rar, cost, curve) in prior_by_cls {
        let rates: BTreeMap<String, f64> = counts
            .into_iter()
            .map(|(id, n)| (id, (n as f64 / prior_per_cls as f64 * 10000.0).round() / 10000.0))
            .collect();
        prior_classes_json.insert(
            CLASSES[cls].to_string(),
            json!({
                "classId": cls,
                "decks": prior_per_cls,
                "meanRarity": rar,
                "meanCost": cost,
                "meanCurve": curve,
                "expectedCopies": rates
            }),
        );
    }
    let prior_json = json!({
        "version": rules.version,
        "source": "Fast_DP_greedy_simulation_prior",
        "experimental": true,
        "note": "仅作模拟先验，真实玩家选入率需录盘校准",
        "rulesVerified": rules.verified,
        "decksPerClass": prior_per_cls,
        "classes": prior_classes_json
    });
    if write_tables {
        fs::write(
            data_dir.join("opponent-prior.json"),
            serde_json::to_string_pretty(&prior_json).unwrap(),
        )
        .map_err(|e| e.to_string())?;
    }
    println!(
        "[1/4] OpponentPrior 生成完成 (default 2 rerolls, no ban): {} 副，耗时 {:.2}s",
        prior_per_cls * 7,
        tp0.elapsed().as_secs_f64()
    );

    // =========================================================================
    // 2) 双选对局 + 轻量首步去重反事实分叉采集 + 爆发表观测 + APPROX 监控
    // =========================================================================
    let train_draft_pol = DraftPolicyConfig::for_mode(DraftMode::Train);
    let mut eval_opts = twopick_eval_opts(None);
    eval_opts.use_twopick_burst = use_twopick_burst;
    let me_spec = DeciderSpec {
        arm: "te".into(),
        eval_opts: eval_opts.clone(),
        te_opts: cardbot_core::decide::turn_ends::TurnEndsOpts {
            node_cap: 1000,
            key_card_top_k: 0,
            lethal_order: true,
            ..Default::default()
        },
        use_turn_cache: true,
        ..Default::default()
    };
    let fast_te_spec = DeciderSpec {
        arm: "te".into(),
        eval_opts: eval_opts.clone(),
        te_opts: cardbot_core::decide::turn_ends::TurnEndsOpts {
            node_cap: 400,
            key_card_top_k: 0,
            lethal_order: true,
            ..Default::default()
        },
        use_turn_cache: true,
        ..Default::default()
    };
    let heur_spec = DeciderSpec {
        arm: "heurTuned".into(),
        eval_opts: eval_opts.clone(),
        ..Default::default()
    };
    let me_cfg = CompiledDecider::from_spec(&me_spec, &Default::default())?;
    let fast_te_cfg = CompiledDecider::from_spec(&fast_te_spec, &Default::default())?;
    let heur_cfg = CompiledDecider::from_spec(&heur_spec, &Default::default())?;

    let tc0 = Instant::now();
    let game_outs: Vec<GameOut> = (0..n_games)
        .into_par_iter()
        .map(|gid| {
            let me_cls = (gid % 7) + 1;
            let opp_cls = ((gid / 7 + gid) % 7) + 1;
            let seat_str = if (gid / 7) % 2 == 0 { "first" } else { "second" };
            let seed = 2_000_000_u32 + gid as u32;
            let my_draft = draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &train_draft_pol,
                Some(me_cls),
                3_000_000 + gid as u64 * 2,
            )
            .unwrap();
            let opp_draft = draft_full_deck(
                &pool,
                &rules,
                &params,
                &dps,
                &eval,
                &fast_pol,
                Some(opp_cls),
                3_000_001 + gid as u64 * 2,
            )
            .unwrap();

            let my_deck = deck_spec_from_ids(format!("tp-m-{gid}"), me_cls, &my_draft.picked, &pool);
            let opp_deck = deck_spec_from_ids(format!("tp-o-{gid}"), opp_cls, &opp_draft.picked, &pool);
            let seat = parse_seat(seat_str);

            let mut opp_dec = RustDecider::new(&fast_te_cfg);
            let mut g = MockGame::new_with_both_mulligans(
                &my_deck,
                &opp_deck,
                seed,
                seat,
                45,
                None,
                None,
                Some(&mut opp_dec),
                &rs,
                &reg,
            );
            let km = twopick_mulligan(&g.hands[0], seat, &my_draft.picked, &eval);
            apply_twopick_mulligan(&mut g, 0, &km, seed as u64, &rs, &reg);
            let ko = twopick_mulligan(&g.hands[1], if seat == cardbot_core::core::state::Seat::First { cardbot_core::core::state::Seat::Second } else { cardbot_core::core::state::Seat::First }, &opp_draft.picked, &eval);
            apply_twopick_mulligan(&mut g, 1, &ko, seed as u64 + 7, &rs, &reg);

            // 使用独立 Random 流挑选每局最多 3 个反事实分叉回合。
            let mut pick_rng = derive_rng(seed as u64, 0, 0, gid as u32, DraftStream::PolicyNoise);
            let mut fork_turns: HashSet<i32> = HashSet::new();
            for _ in 0..4 {
                fork_turns.insert(2 + pick_rng.gen_range(9) as i32); // T2..T10
            }

            let drafted_set: HashSet<String> = my_draft.picked.iter().cloned().collect();
            let mut drawn_set: HashSet<String> = HashSet::new();
            let mut played_set: HashSet<String> = HashSet::new();
            let mut samples = Vec::new();
            let mut burst = Vec::new();
            let mut valid_groups = 0_usize;
            let mut no_info_groups = 0_usize;
            let mut dpid_counter = 0_usize;
            let mut decider_errors = 0_usize;
            let mut my_dec = RustDecider::new(&me_cfg);
            let mut forked_turns: HashSet<i32> = HashSet::new();

            // 记录我方每回合爆发观测（回合开始 -> 该回合结束，零额外模拟开销）。
            let mut cur_b_turn: i32 = -1;
            let mut b_start_hp: i32 = 0;
            let mut b_old_uids: HashSet<String> = HashSet::new();
            let mut b_vis_dmg: i32 = 0;
            let mut b_hid_dmg: i32 = 0;
            let mut b_ctx: (usize, usize, usize, usize) = (0, 0, 0, 0);

            let mut steps = 0_usize;
            while !g.is_over() && steps < 300 {
                steps += 1;
                if g.active_player != Side::Me {
                    let ost = g.project_state(Side::Opponent, &rs);
                    let oa = opp_dec.decide(&ost, &rs, &reg);
                    if !g.replay_action(Side::Opponent, &oa, &rs, &reg).ok {
                        decider_errors += 1;
                        break;
                    }
                    continue;
                }

                let st = g.project_state(Side::Me, &rs);
                if st.turn != cur_b_turn {
                    cur_b_turn = st.turn;
                    b_start_hp = st.opponent.health;
                    b_old_uids = st.me.board.iter().map(|u| u.uid.to_string()).collect();
                    b_vis_dmg = 0;
                    b_hid_dmg = 0;
                    let pp = st.me.max_resource.clamp(0, 10) as usize;
                    let evo_from = if seat == cardbot_core::core::state::Seat::Second { 4 } else { 5 };
                    let sep_from = if seat == cardbot_core::core::state::Seat::Second { 6 } else { 7 };
                    let evo = usize::from(
                        (st.me.ep_remaining > 0 && st.turn >= evo_from)
                            || (st.me.sep_remaining > 0 && (st.me.super_evolve_unlocked || st.turn >= sep_from)),
                    );
                    let guards = st
                        .opponent
                        .board
                        .iter()
                        .filter(|u| u.health > 0 && cardbot_core::core::states::is_active_guard(u))
                        .take(2)
                        .count();
                    let hand = (st.me.hand_count.max(0) / 3).min(2) as usize;
                    b_ctx = (pp, evo, guards, hand);
                }
                for h in st.me.hand_slice() {
                    if !h.card_id.is_empty() {
                        drawn_set.insert(h.card_id.to_string());
                    }
                }

                // 检查是否在该回合起始执行反事实分叉采样。
                if fork_turns.contains(&st.turn) && !forked_turns.contains(&st.turn) {
                    forked_turns.insert(st.turn);
                    let te_opts = cardbot_core::decide::turn_ends::TurnEndsOpts {
                        node_cap: 1000,
                        top_k: 24,
                        per_first: 0, // 轻量首步去重，避免 per_first=1 全节点 moves.clone() 拖慢吞吐
                        key_card_top_k: 0,
                        lethal_order: true,
                        ..Default::default()
                    };
                    let tr = enumerate_turn_ends(
                        &st,
                        &rs,
                        &reg,
                        &eval_opts,
                        None,
                        0.0,
                        &Default::default(),
                        &te_opts,
                        None,
                    );
                    // 按首步动作签名去重，保留每个首步最优项。
                    let mut seen_first = HashSet::new();
                    let mut distinct = Vec::new();
                    for cand in &tr.top_vals {
                        let sig = cand.moves.first().map(|m| {
                            format!(
                                "{}:{:?}:{:?}:{:?}:{:?}",
                                m.action_type, m.hand_index, m.attacker_index, m.target_index, m.mode
                            )
                        }).unwrap_or_else(|| "END_TURN".into());
                        if seen_first.insert(sig) {
                            distinct.push(cand);
                        }
                    }
                    if distinct.len() >= 2 {
                        let dpid = (gid * 10 + dpid_counter) as f32;
                        dpid_counter += 1;
                        let mut grp = Vec::new();
                        let mut ys = HashSet::new();
                        let mut picked_cands: Vec<_> = distinct.iter().copied().take(3).collect();
                        if distinct.len() >= 4 {
                            picked_cands.push(*distinct.last().unwrap());
                        }
                        for cand in picked_cands {
                            let mut bg = g.clone();
                            let mut ok_branch = true;
                            for m in &cand.moves {
                                if bg.is_over() || bg.active_player != Side::Me {
                                    break;
                                }
                                let cur = bg.project_state(Side::Me, &rs);
                                if !cardbot_core::core::legality::validate_action(&cur, m, &rs, &reg) {
                                    ok_branch = false;
                                    break;
                                }
                                if !bg.do_me_action(m, Some(&mut RustDecider::new(&fast_te_cfg)), &rs, &reg).ok {
                                    ok_branch = false;
                                    break;
                                }
                            }
                            if !ok_branch {
                                continue;
                            }
                            let leaf_st = bg.project_state(Side::Me, &rs);
                            let full_vec = phi_vector_gs(&leaf_st, &eval_opts, &reg);
                            let mut vec93 = [0.0_f32; MODEL_INPUTS];
                            vec93.copy_from_slice(&full_vec[..MODEL_INPUTS]);
                            let leaf_phi = position_value_gs(&leaf_st, &eval_opts, &reg) as f32;
                            if !bg.is_over() && bg.active_player == Side::Me {
                                let _ = bg.do_me_action(&end_turn_action(), Some(&mut RustDecider::new(&fast_te_cfg)), &rs, &reg);
                            }
                            let (y, hp_diff, errs) = finish_branch(bg, &heur_cfg, &heur_cfg, &rs, &reg);
                            decider_errors += errs;
                            ys.insert(y.to_bits());
                            grp.push(SampleRow {
                                vec: vec93,
                                y: y as f32,
                                dpid,
                                gid: gid as f32,
                                leaf_phi,
                                hp_diff: hp_diff as f32,
                            });
                        }
                        if grp.len() >= 2 && ys.len() >= 2 {
                            valid_groups += 1;
                            samples.extend(grp);
                        } else if grp.len() >= 2 {
                            no_info_groups += 1;
                        }
                    }
                }

                let act = my_dec.decide(&st, &rs, &reg);
                if act.action_type == "PLAY_CARD" {
                    if let Some(cid) = act.card_id.as_ref() {
                        played_set.insert(cid.to_string());
                    }
                }
                let opp_hp_before = g.sides[1].health;
                let atk_old = act
                    .attacker_index
                    .and_then(|ai| st.me.board.get(ai))
                    .is_some_and(|u| b_old_uids.contains(u.uid.as_ref()));
                let is_end = act.action_type == "END_TURN";
                let r = g.do_me_action(&act, Some(&mut opp_dec), &rs, &reg);
                let dmg = (opp_hp_before - g.sides[1].health).max(0);
                // 注意：若 is_end 触发了对方的反击伤害，不应计入我方回合伤害。
                if !is_end {
                    if act.action_type == "ATTACK" && act.target_kind.as_deref() == Some("LEADER") && atk_old {
                        b_vis_dmg += dmg;
                    } else {
                        b_hid_dmg += dmg;
                    }
                }
                if is_end || g.is_over() {
                    let rem_hp = b_start_hp - b_vis_dmg;
                    if rem_hp > 0 {
                        burst.push(BurstObs {
                            cls: me_cls,
                            pp: b_ctx.0,
                            evo: b_ctx.1,
                            guards: b_ctx.2,
                            hand: b_ctx.3,
                            rem_hp,
                            hidden_dmg: b_hid_dmg,
                        });
                    }
                }
                if !r.ok {
                    decider_errors += 1;
                    let _ = g.do_me_action(&end_turn_action(), Some(&mut opp_dec), &rs, &reg);
                }
            }

            let (me_win, opp_win, draw) = match g.over.as_ref().map(|o| o.winner.as_str()) {
                Some("me") => (1.0, 0.0, false),
                Some("opponent") => (0.0, 1.0, false),
                _ => (0.5, 0.5, true),
            };
            let mut card_stats = HashMap::new();
            for id in &drafted_set {
                card_stats.insert(
                    id.clone(),
                    (true, drawn_set.contains(id), played_set.contains(id), me_win),
                );
            }
            let _ = (apply_action_locally as fn(_, _, _, _) -> _, enumerate_actions as fn(_, _, _) -> _);
            GameOut {
                gid,
                samples,
                burst,
                me_win,
                opp_win,
                draw,
                me_cls,
                valid_groups,
                no_info_groups,
                card_stats,
                elapsed_turns: g.turn_by_side[0],
                decider_errors,
            }
        })
        .collect();
    let coll_sec = tc0.elapsed().as_secs_f64();

    // 写入二进制训练数据（兼容 tools/train/tmp_fit_pw_mlp.py）
    let mut fx = BufWriter::new(File::create(out_dir.join("data.x.f32")).map_err(|e| e.to_string())?);
    let mut fy = BufWriter::new(File::create(out_dir.join("data.y.f32")).map_err(|e| e.to_string())?);
    let mut total_rows = 0_usize;
    let mut valid_groups = 0_usize;
    let mut no_info_groups = 0_usize;
    let mut total_errs = 0_usize;
    let mut wins = 0.0_f64;
    let mut draws = 0_usize;
    let mut total_turns = 0_i64;
    let mut cls_usage: BTreeMap<String, CardUsageStat> = BTreeMap::new();

    const CAP: usize = 40;
    let mut burst_cells: HashMap<String, ([u32; CAP], [u32; CAP])> = HashMap::new();
    let mut burst_turns = 0_usize;

    for go in &game_outs {
        wins += go.me_win;
        if go.draw {
            draws += 1;
        }
        total_turns += go.elapsed_turns as i64;
        valid_groups += go.valid_groups;
        no_info_groups += go.no_info_groups;
        total_errs += go.decider_errors;
        for row in &go.samples {
            for &x in &row.vec {
                fx.write_all(&x.to_le_bytes()).map_err(|e| e.to_string())?;
            }
            for v in [row.y, row.dpid, row.gid, row.leaf_phi, row.hp_diff] {
                fy.write_all(&v.to_le_bytes()).map_err(|e| e.to_string())?;
            }
            total_rows += 1;
        }
        for (id, &(dr, dn, pl, w)) in &go.card_stats {
            let e = cls_usage.entry(id.clone()).or_default();
            if dr {
                e.drafted_decks += 1;
                e.won_when_drafted += w;
            }
            if dn {
                e.drawn_games += 1;
                e.won_when_drawn += w;
            }
            if pl {
                e.played_games += 1;
                e.won_when_played += w;
            }
        }
        for ob in &go.burst {
            burst_turns += 1;
            let ctx = ((ob.pp * 2 + ob.evo) * 3 + ob.guards) * 3 + ob.hand;
            for key in [
                format!("c{}-x{ctx}", ob.cls),
                format!("c{}-p{}", ob.cls, ob.pp),
                format!("p{}", ob.pp),
            ] {
                let entry = burst_cells.entry(key).or_insert(([0; CAP], [0; CAP]));
                let max_d = (ob.rem_hp.max(0) as usize).min(CAP);
                for d in 1..=max_d {
                    entry.0[d - 1] += 1;
                    if ob.hidden_dmg >= d as i32 {
                        entry.1[d - 1] += 1;
                    }
                }
            }
        }
        let _ = (go.gid, go.opp_win, go.me_cls);
    }
    fx.flush().map_err(|e| e.to_string())?;
    fy.flush().map_err(|e| e.to_string())?;

    let meta = json!({
        "dim": MODEL_INPUTS,
        "names": &PHI_VECTOR_NAMES[..MODEL_INPUTS],
        "rows": total_rows,
        "games": n_games,
        "validGroups": valid_groups,
        "noInfoGroups": no_info_groups,
        "twopick": true,
        "disableConstructedBurst": true,
        "useTwopickBurst": use_twopick_burst,
        "rulesRerollDefault": 2,
        "unrestrictedPool": true
    });
    fs::write(
        out_dir.join("data.json"),
        serde_json::to_string_pretty(&meta).unwrap(),
    )
    .map_err(|e| e.to_string())?;

    println!(
        "[2/4] 双选反事实采样完成: {n_games} 局, 耗时 {coll_sec:.2}s ({:.2} games/s), mean_turns={:.2}, rows={total_rows}, valid_groups={valid_groups}, no_info={no_info_groups}, errs={total_errs}",
        n_games as f64 / coll_sec,
        total_turns as f64 / n_games as f64
    );

    // 生成双选版 BurstTable（无偏生存曲线，单调不增，两级平滑权重 8）
    let mut table: BTreeMap<String, Vec<u16>> = BTreeMap::new();
    for cls in 1..=7 {
        for pp in 0..=10 {
            let Some(pooled) = burst_cells.get(&format!("p{pp}")) else {
                continue;
            };
            let local = burst_cells.get(&format!("c{cls}-p{pp}"));
            for ctx in (pp * 18)..((pp + 1) * 18) {
                let exact = burst_cells.get(&format!("c{cls}-x{ctx}"));
                let mut prev = 1.0_f64;
                let mut tail = Vec::new();
                for d in 0..CAP {
                    if pooled.0[d] == 0 {
                        break;
                    }
                    let base = pooled.1[d] as f64 / pooled.0[d] as f64;
                    let sm = |c: Option<&([u32; CAP], [u32; CAP])>, p: f64| match c {
                        Some((n, w)) => (w[d] as f64 + 8.0 * p) / (n[d] as f64 + 8.0),
                        None => p,
                    };
                    let p = sm(exact, sm(local, base));
                    prev = prev.min(p);
                    if prev < 0.00005 {
                        break;
                    }
                    tail.push((prev * 10000.0).round() as u16);
                }
                if !tail.is_empty() {
                    table.insert(format!("{cls}:{ctx}"), tail);
                }
            }
        }
    }
    let burst_json = json!({
        "version": 1,
        "rulesVersion": rules.version,
        "games": n_games,
        "turns": burst_turns,
        "cap": CAP,
        "experimental": true,
        "cells": table.len(),
        "table": table
    });
    if write_tables {
        fs::write(
            data_dir.join("burst-table.json"),
            serde_json::to_string(&burst_json).map_err(|e| e.to_string())?,
        )
        .map_err(|e| e.to_string())?;
    }
    println!(
        "[3/4] 双选 BurstTable 生成完成: {burst_turns} 回合, {} 个上下文单元",
        table.len()
    );

    // 8 张 APPROX 金虹使用率监控（同时按同稀有度总体和同费段 cost>=8 基线对照）
    let mut hr_drafted = 0_usize;
    let mut hr_drawn = 0_usize;
    let mut hr_played = 0_usize;
    let mut hi_drawn = 0_usize;
    let mut hi_played = 0_usize;
    for c in pool.cards.iter().filter(|c| c.rarity >= 3) {
        if let Some(s) = cls_usage.get(&c.id) {
            hr_drafted += s.drafted_decks;
            hr_drawn += s.drawn_games;
            hr_played += s.played_games;
            if c.cost >= 8 {
                hi_drawn += s.drawn_games;
                hi_played += s.played_games;
            }
        }
    }
    let hr_play_rate = if hr_drawn > 0 {
        hr_played as f64 / hr_drawn as f64
    } else {
        0.0
    };
    let hi_play_rate = if hi_drawn > 0 {
        hi_played as f64 / hi_drawn as f64
    } else {
        0.0
    };
    let mut approx_rows = Vec::new();
    for id in APPROX_HIGH_RARITY_IDS {
        let card_meta = pool.get_by_id(id);
        let name = card_meta.map(|c| c.name.as_str()).unwrap_or("?");
        let cls = card_meta.map(|c| c.cls_name.as_str()).unwrap_or("?");
        let cost = card_meta.map(|c| c.cost).unwrap_or(0);
        let ref_rate = if cost >= 8 { hi_play_rate } else { hr_play_rate };
        let s = cls_usage.get(id).cloned().unwrap_or_default();
        let play_rate = if s.drawn_games > 0 {
            s.played_games as f64 / s.drawn_games as f64
        } else {
            0.0
        };
        let wr_drawn = if s.drawn_games > 0 {
            s.won_when_drawn / s.drawn_games as f64
        } else {
            0.0
        };
        let wr_played = if s.played_games > 0 {
            s.won_when_played / s.played_games as f64
        } else {
            0.0
        };
        let flag = if s.drawn_games >= 15 && play_rate < ref_rate * 0.5 {
            "LOW_USAGE_ALERT"
        } else if s.drawn_games < 15 {
            "LOW_SAMPLE"
        } else {
            "NORMAL"
        };
        approx_rows.push(json!({
            "id": id,
            "name": name,
            "cls": cls,
            "cost": cost,
            "draftedDecks": s.drafted_decks,
            "drawnGames": s.drawn_games,
            "playedGames": s.played_games,
            "playRateWhenDrawn": (play_rate * 1000.0).round() / 1000.0,
            "peerBaselinePlayRate": (ref_rate * 1000.0).round() / 1000.0,
            "winRateWhenDrawn": (wr_drawn * 1000.0).round() / 1000.0,
            "winRateWhenPlayed": (wr_played * 1000.0).round() / 1000.0,
            "status": flag
        }));
    }
    let summary = json!({
        "games": n_games,
        "meWinRate": wins / n_games as f64,
        "draws": draws,
        "meanTurns": total_turns as f64 / n_games as f64,
        "collectSeconds": coll_sec,
        "gamesPerSecond": n_games as f64 / coll_sec,
        "rows": total_rows,
        "validGroups": valid_groups,
        "noInfoGroups": no_info_groups,
        "deciderErrors": total_errs,
        "baselineHighRarity": {
            "drafted": hr_drafted,
            "drawn": hr_drawn,
            "played": hr_played,
            "playRateWhenDrawn": hr_play_rate
        },
        "approxHighRarityMonitor": approx_rows
    });
    fs::write(
        out_dir.join("summary.json"),
        serde_json::to_string_pretty(&summary).unwrap(),
    )
    .map_err(|e| e.to_string())?;
    println!("[4/4] APPROX 金虹监控汇总已写入 {}", out_dir.join("summary.json").display());
    println!(
        "  金虹基线上手打出率: 全部 {:.1}% | >=8费 {:.1}%",
        hr_play_rate * 100.0,
        hi_play_rate * 100.0
    );
    for r in approx_rows {
        println!(
            "  {} {} ({}, C={}): drafted={} drawn={} played={} rate={:.1}% (peer={:.1}%) [{}]",
            r["id"].as_str().unwrap(),
            r["name"].as_str().unwrap(),
            r["cls"].as_str().unwrap(),
            r["cost"],
            r["draftedDecks"],
            r["drawnGames"],
            r["playedGames"],
            r["playRateWhenDrawn"].as_f64().unwrap() * 100.0,
            r["peerBaselinePlayRate"].as_f64().unwrap() * 100.0,
            r["status"].as_str().unwrap(),
        );
    }
    Ok(())
}
