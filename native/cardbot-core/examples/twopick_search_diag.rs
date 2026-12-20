//! 重放历史全明星复核样本（79 漏斩 / 222 匹配进化闲置 / 896 致命结束回合），
//! 采集 TE 搜索在不同 `node_cap` 下的诊断分类数据。
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_search_diag -- logs/traces/allstar-261215`

use cardbot_core::{
    core::{legality::enumerate_actions, registry::CardRegistry, ruleset::Ruleset, state::Action},
    decide::{
        heuristic::EvalOpts,
        te_leaf::TeLeafConfig,
        turn_ends::{enumerate_turn_ends, TurnEndsOpts},
    },
    sim::{
        batch::parse_seat,
        decider::{CompiledDecider, DeciderSpec, RustDecider},
        mock_game::{MockGame, Side},
    },
};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;

fn matches_state(g: &MockGame, b: &Value) -> bool {
    for (k, j) in ["actor", "foe"].iter().enumerate() {
        let p = &g.sides[k];
        let v = &b[j];
        if v["hp"] != p.health
            || v["pp"] != p.resource
            || v["ep"] != p.ep_remaining
            || v["sep"] != p.sep_remaining
            || v["deckCount"] != g.piles[k].len()
            || v["handCount"] != g.hands[k].len()
        {
            return false;
        }
        for (zone, units) in [("board", &p.board), ("amulets", &p.amulets)] {
            if v[zone].as_array().unwrap().len() != units.len() {
                return false;
            }
            for (i, u) in units.iter().enumerate() {
                if v[zone][i]
                    != json!([
                        u.name.as_ref(),
                        u.uid.as_ref(),
                        u.attack,
                        u.health,
                        u.max_health,
                        u.grants,
                        u.can_attack,
                        u.attacks_left,
                        u.evolved,
                        u.super_evolved,
                        u.countdown
                    ])
                {
                    return false;
                }
            }
        }
        if v["emblems"]
            != json!(p
                .emblems
                .iter()
                .map(|e| e.name.as_str())
                .collect::<Vec<_>>())
        {
            return false;
        }
    }
    b["hand"]
        == json!(g.hands[0]
            .iter()
            .map(|h| json!([h.name.as_ref(), h.cost, h.attack, h.health]))
            .collect::<Vec<_>>())
}

fn main() -> Result<(), String> {
    let root = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "logs/traces/allstar-261215".into());
    let mode = std::env::args().nth(2).unwrap_or_else(|| "diag".into());
    let reply_k: usize = std::env::args()
        .nth(3)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let lethal_ord: bool = std::env::args()
        .nth(4)
        .and_then(|s| s.parse::<u8>().ok())
        .unwrap_or(0) != 0;
    let evo_res: usize = std::env::args()
        .nth(5)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);

    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let heur_cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "heurTuned".into(),
            ..Default::default()
        },
        &Default::default(),
    )?;

    // 读取 audit-replay.jsonl 建立 (seed, seat, class) -> (lethal_step, evo_step, risk_step)
    let replay_text = fs::read_to_string(format!("{root}/audit-replay.jsonl"))
        .map_err(|e| e.to_string())?;
    let mut targets_map: HashMap<(u64, String, u64), (Option<usize>, Option<usize>, Option<usize>)> =
        HashMap::new();
    for line in replay_text.lines().filter(|l| !l.trim().is_empty()) {
        let v: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        let seed = v["seed"].as_u64().unwrap();
        let seat = v["seat"].as_str().unwrap().to_string();
        let cls = v["class"].as_u64().unwrap();
        let t = &v["targets"];
        let ch = &v["checks"];
        let lethal_step = t.get("faceSum").and_then(|x| x.as_u64()).and_then(|n| {
            let k = n.to_string();
            ch.get(&k)
                .filter(|c| !c["lethal"].is_null())
                .map(|_| n as usize)
        }).or_else(|| {
            t.get("one").and_then(|x| x.as_u64()).and_then(|n| {
                let k = n.to_string();
                ch.get(&k)
                    .filter(|c| !c["lethal"].is_null())
                    .map(|_| n as usize)
            })
        });
        let evo_step = t.get("skipEvo").and_then(|x| x.as_u64()).and_then(|n| {
            let k = n.to_string();
            ch.get(&k).map(|_| n as usize)
        });
        let risk_step = t.get("risk").and_then(|x| x.as_u64()).and_then(|n| {
            let k = n.to_string();
            ch.get(&k)
                .filter(|c| c["endLoss"].as_bool() == Some(true))
                .map(|_| n as usize)
        });
        if lethal_step.is_some() || evo_step.is_some() || risk_step.is_some() {
            targets_map.insert((seed, seat, cls), (lethal_step, evo_step, risk_step));
        }
    }

    let input_text = fs::read_to_string(format!("{root}/audit-input.jsonl"))
        .map_err(|e| e.to_string())?;
    let lines: Vec<&str> = input_text.lines().filter(|l| !l.trim().is_empty()).collect();

    let caps: Vec<usize> = if mode == "quick" {
        vec![1000, 4000]
    } else {
        vec![1000, 2000, 4000, 8000]
    };

    let results: Vec<Value> = lines
        .par_iter()
        .filter_map(|line| {
            let r: Value = serde_json::from_str(line).ok()?;
            let seed = r["seed"].as_u64()?;
            let seat = r["seat"].as_str()?.to_string();
            let cls = r["cls"].as_u64()?;
            let &(lethal_step, evo_step, risk_step) =
                targets_map.get(&(seed, seat.clone(), cls))?;

            let mut bot = RustDecider::new(&heur_cfg);
            let mut g = MockGame::new_with_both_mulligans(
                &serde_json::from_value(r["mine"].clone()).ok()?,
                &serde_json::from_value(r["enemy"].clone()).ok()?,
                seed as u32 + 2,
                parse_seat(&seat),
                45,
                None,
                None,
                Some(&mut bot),
                &rs,
                &reg,
            );

            let mut entry = json!({ "seed": seed, "seat": seat, "cls": cls });
            let eval_opts = EvalOpts::default();
            let te_cfg = TeLeafConfig::default();

            for (n, raw) in r["actions"].as_array()?.iter().enumerate() {
                if g.is_over() {
                    break;
                }
                let is_l = lethal_step == Some(n);
                let is_e = evo_step == Some(n);
                let is_r = risk_step == Some(n);
                if (is_l || is_e || is_r)
                    && matches!(r["states"].get(&n.to_string()), Some(b) if matches_state(&g, b))
                {
                    let st = g.project_state(Side::Me, &rs);
                    if is_l {
                        let mut per_cap = json!({});
                        for &cap in &caps {
                            let te_opts = TurnEndsOpts {
                                node_cap: cap,
                                reply_top_k: reply_k,
                                key_card_top_k: 0,
                                collect_diag: true,
                                lethal_order: lethal_ord,
                                evo_reserve_cap: evo_res,
                                ..TurnEndsOpts::default()
                            };
                            let res = enumerate_turn_ends(
                                &st, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &te_opts, None,
                            );
                            let found_lethal = res.value >= te_opts.lethal - 1.0;
                            let mut g_check = g.clone();
                            for m in &res.moves {
                                if !g_check.apply_to_side(Side::Me, m, &rs, &reg).ok {
                                    break;
                                }
                            }
                            let actual_kill = g_check.over.as_ref().is_some_and(|o| o.winner == "me")
                                || g_check.sides[1].health <= 0;
                            per_cap[cap.to_string()] = json!({
                                "foundLethal": found_lethal,
                                "actualKill": actual_kill,
                                "exact": res.exact,
                                "nodes": res.nodes,
                                "ms": res.ms,
                                "firstType": res.moves.first().map(|m| m.action_type.as_ref()).unwrap_or("END_TURN"),
                            });
                        }
                        entry["lethal"] = per_cap;
                    }
                    if is_e {
                        let acts = enumerate_actions(&st, &rs, &reg);
                        let evo_legal = acts.iter().filter(|a| a.action_type == "EVOLVE").count();
                        let mut per_cap = json!({});
                        for &cap in &caps {
                            let te_opts = TurnEndsOpts {
                                node_cap: cap,
                                reply_top_k: reply_k,
                                key_card_top_k: 0,
                                collect_diag: true,
                                lethal_order: lethal_ord,
                                evo_reserve_cap: evo_res,
                                ..TurnEndsOpts::default()
                            };
                            let res = enumerate_turn_ends(
                                &st, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &te_opts, None,
                            );
                            let chose_evo = res.moves.iter().any(|m| m.action_type == "EVOLVE");
                            let d = res.diag.as_ref().unwrap();
                            // 分类 A/B/C/D/E/F/G
                            let cat = if evo_legal == 0 {
                                if st.me.board.iter().all(|u| u.evolved) {
                                    "G_no_valid_target"
                                } else {
                                    "A_evo_not_generated"
                                }
                            } else if d.evo_expanded_count == 0 {
                                if d.node_cap_hit {
                                    "C_budget_exhausted_before_evo"
                                } else {
                                    "B_generated_but_not_expanded"
                                }
                            } else if chose_evo {
                                "OK_te_chose_evo"
                            } else if d.node_cap_hit && d.evo_terminal_count == 0 {
                                "C_budget_exhausted_mid_evo"
                            } else {
                                match (d.best_evo_score, d.best_no_evo_score) {
                                    (Some(ev), Some(nv)) if nv > ev => "F_or_D_no_evo_scored_higher",
                                    _ => "E_other",
                                }
                            };
                            per_cap[cap.to_string()] = json!({
                                "cat": cat,
                                "choseEvo": chose_evo,
                                "evoLegal": d.evo_legal_count,
                                "evoGen": d.evo_generated_count,
                                "evoExp": d.evo_expanded_count,
                                "evoPruned": d.evo_pruned_count,
                                "evoTerm": d.evo_terminal_count,
                                "bestEvo": d.best_evo_score,
                                "bestNoEvo": d.best_no_evo_score,
                                "exact": res.exact,
                                "nodes": res.nodes,
                                "capHit": d.node_cap_hit,
                                "ms": res.ms,
                                "ep": d.remaining_ep,
                                "sep": d.remaining_sep,
                                "val": res.value,
                                "turn": st.turn,
                                "myHp": st.me.health,
                                "oppHp": st.opponent.health,
                            });
                        }
                        entry["evo"] = per_cap;
                    }
                    if is_r {
                        let te_opts = TurnEndsOpts {
                            node_cap: 1000,
                            reply_top_k: reply_k,
                            key_card_top_k: 0,
                            lethal_order: lethal_ord,
                            evo_reserve_cap: evo_res,
                            ..TurnEndsOpts::default()
                        };
                        let res = enumerate_turn_ends(
                            &st, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &te_opts, None,
                        );
                        let mut g_check = g.clone();
                        for m in &res.moves {
                            if !g_check.apply_to_side(Side::Me, m, &rs, &reg).ok {
                                break;
                            }
                        }
                        let mut opp_bot = RustDecider::new(&heur_cfg);
                        let end_act = Action {
                            action_type: "END_TURN".into(),
                            ..Action::default()
                        };
                        g_check.do_me_action(&end_act, Some(&mut opp_bot), &rs, &reg);
                        let died = g_check.over.as_ref().is_some_and(|o| o.winner == "opponent");
                        entry["risk"] = json!({
                            "diedAfterTe": died,
                            "choseEmpty": res.moves.is_empty(),
                            "nodes": res.nodes,
                            "exact": res.exact,
                            "value": res.value,
                            "ms": res.ms,
                        });
                    }
                }
                let mut a: Action = serde_json::from_value(raw.clone()).ok()?;
                if let Some(i) = a.hand_index {
                    if let Some(h) = g.hands[0].get(i) {
                        a.card_id = Some(h.card_id.clone());
                        a.card_id_num = h.cid_num();
                        a.card_idx = h.card_idx;
                    }
                }
                if !g.do_me_action(&a, Some(&mut bot), &rs, &reg).ok {
                    break;
                }
            }
            Some(entry)
        })
        .collect();

    // 汇总打印
    let mut lethal_n = 0usize;
    let mut risk_n = 0usize;
    let mut risk_died = 0usize;
    let mut risk_empty = 0usize;
    let mut evo_n = 0usize;
    let mut lethal_hits: BTreeMap<usize, usize> = BTreeMap::new();
    let mut lethal_actual: BTreeMap<usize, usize> = BTreeMap::new();
    let mut lethal_trunc: BTreeMap<usize, usize> = BTreeMap::new();
    let mut evo_cats: BTreeMap<usize, BTreeMap<String, usize>> = BTreeMap::new();
    let mut evo_by_cls: BTreeMap<u64, BTreeMap<String, usize>> = BTreeMap::new();
    let mut evo_unexp_scores: Vec<f64> = Vec::new();
    let mut evo_score_gaps: Vec<f64> = Vec::new();

    let mut e_other_samples: Vec<Value> = Vec::new();
    let mut lethal_miss_samples: Vec<Value> = Vec::new();
    for e in &results {
        if let Some(l) = e.get("lethal") {
            lethal_n += 1;
            for &cap in &caps {
                let c = &l[cap.to_string()];
                if c["foundLethal"].as_bool() == Some(true) {
                    *lethal_hits.entry(cap).or_insert(0) += 1;
                } else if cap == 1000 {
                    lethal_miss_samples.push(json!({"seed": e["seed"], "seat": e["seat"], "cls": e["cls"], "detail": c}));
                }
                if c["actualKill"].as_bool() == Some(true) {
                    *lethal_actual.entry(cap).or_insert(0) += 1;
                }
                if c["exact"].as_bool() == Some(false) {
                    *lethal_trunc.entry(cap).or_insert(0) += 1;
                }
            }
        }
        if let Some(ev) = e.get("evo") {
            evo_n += 1;
            let cls = e["cls"].as_u64().unwrap_or(0);
            for &cap in &caps {
                let c = &ev[cap.to_string()];
                let cat = c["cat"].as_str().unwrap_or("?").to_string();
                *evo_cats.entry(cap).or_default().entry(cat.clone()).or_insert(0) += 1;
                if cap == 4000 {
                    *evo_by_cls.entry(cls).or_default().entry(cat.clone()).or_insert(0) += 1;
                    if cat == "E_other" && e_other_samples.len() < 10 {
                        e_other_samples.push(json!({"seed": e["seed"], "seat": e["seat"], "cls": cls, "detail": c}));
                    }
                    if let (Some(bev), Some(bnv)) = (c["bestEvo"].as_f64(), c["bestNoEvo"].as_f64()) {
                        if bnv > bev {
                            evo_score_gaps.push(bnv - bev);
                        }
                    }
                    if cat == "C_budget_exhausted_before_evo" {
                        evo_unexp_scores.push(c["evoLegal"].as_f64().unwrap_or(0.0));
                    }
                }
            }
        }
        if let Some(rk) = e.get("risk") {
            risk_n += 1;
            if rk["diedAfterTe"].as_bool() == Some(true) {
                risk_died += 1;
            }
            if rk["choseEmpty"].as_bool() == Some(true) {
                risk_empty += 1;
            }
        }
    }

    println!("=== TE 搜索诊断汇总 (reply_top_k={reply_k}, lethal_order={lethal_ord}, evo_reserve_cap={evo_res}) ===");
    println!("匹配案例: lethal={lethal_n}, evo={evo_n}, risk={risk_n}");
    for &cap in &caps {
        println!(
            "  lethal@{cap}: found_lethal={}/{lethal_n}, actual_kill={}/{lethal_n}, truncated={}",
            lethal_hits.get(&cap).copied().unwrap_or(0),
            lethal_actual.get(&cap).copied().unwrap_or(0),
            lethal_trunc.get(&cap).copied().unwrap_or(0),
        );
    }
    println!(
        "  risk@1000(reply_top_k={reply_k}): died_after_te={risk_died}/{risk_n}, chose_empty={risk_empty}/{risk_n}"
    );
    for &cap in &caps {
        println!("  evo@{cap}: {:?}", evo_cats.get(&cap).cloned().unwrap_or_default());
    }
    if !evo_by_cls.is_empty() {
        println!("  evo@4000 按职业: {:?}", evo_by_cls);
    }
    if !evo_score_gaps.is_empty() {
        evo_score_gaps.sort_by(|a, b| a.total_cmp(b));
        let mid = evo_score_gaps[evo_score_gaps.len() / 2];
        println!(
            "  evo@4000 未进化高于进化分差: n={}, min={:.2}, median={:.2}, max={:.2}",
            evo_score_gaps.len(),
            evo_score_gaps[0],
            mid,
            evo_score_gaps[evo_score_gaps.len() - 1]
        );
    }
    if !e_other_samples.is_empty() {
        println!("  E_other 样本 ({}):", e_other_samples.len());
        for s in &e_other_samples {
            println!("    {s}");
        }
    }
    if !lethal_miss_samples.is_empty() {
        println!("  lethal@1000 未识别样本 ({}):", lethal_miss_samples.len());
        for s in lethal_miss_samples.iter().take(10) {
            println!("    {s}");
        }
    }
    Ok(())
}
