use super::*;
use serde_json::Value;
use std::collections::HashSet;
use std::path::Path;

fn load_rules_and_pool() -> (TwoPickRules, TwoPickPool) {
    let rules = TwoPickRules::load_from_path(Path::new("../../data/rulesets/twopick-current.json"))
        .unwrap();
    let raw = std::fs::read_to_string("../../data/cards/sv-cards.json").unwrap();
    let cards: Vec<Value> = serde_json::from_str(&raw).unwrap();
    let snap = audit_and_build_snapshot(&cards, &rules).unwrap();
    let pool = TwoPickPool::from_snapshot(snap).unwrap();
    (rules, pool)
}

fn exp_params(neutral: f64) -> OfferParams {
    OfferParams {
        normal_neutral_rate: neutral,
        reroll_neutral_rate: neutral,
        reroll_rarity_weights: Some(RarityWeights::uniform()),
        experimental: true,
    }
}

#[test]
fn test_01_opening_class_only_restriction() {
    let (rules, pool) = load_rules_and_pool();
    for seed in 1..=20 {
        let opening = draw_opening_offers(&pool, &rules, seed, 0).unwrap();
        assert_eq!(opening.len(), 7);
        for (idx, pair) in opening.iter().enumerate() {
            let cls = idx + 1;
            for id in pair {
                let c = pool.get_by_id(id).unwrap();
                assert_eq!(c.cls, cls, "开局不得混入中立或他职业");
                assert!(c.rarity >= 3, "开局须为金/虹");
                assert!(c.opening_allowed);
            }
            assert_ne!(pair[0], pair[1]);
        }
    }
}

#[test]
fn test_02_opening_legendary_guarantee() {
    let (rules, pool) = load_rules_and_pool();
    for seed in 1..=30 {
        let opening = draw_opening_offers(&pool, &rules, seed, 0).unwrap();
        for pair in &opening {
            let legs = pair
                .iter()
                .filter(|id| pool.get_by_id(id).unwrap().rarity == 4)
                .count();
            assert!(legs >= rules.opening.min_legendary);
        }
    }
}

#[test]
fn test_03_fourteen_round_rarities_and_final_legendary() {
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    assert_eq!(rules.round_count, 14);
    for r in 0..14 {
        for seed in 1..=10 {
            let offer = draw_normal_offer(&pool, &rules, &params, 5, r, seed, 0).unwrap();
            let mut seen = HashSet::new();
            let mut legs = 0;
            for id in offer.iter().flatten() {
                assert!(seen.insert(id.clone()), "同轮四张不得重复");
                let c = pool.get_by_id(id).unwrap();
                assert!(c.cls == 5 || c.cls == 0);
                assert!(
                    rules.rounds[r].allows_rarity(c.rarity),
                    "第 {} 轮稀有度 {} 不匹配 {:?}",
                    r + 1,
                    c.rarity,
                    rules.rounds[r]
                );
                if c.rarity == 4 {
                    legs += 1;
                }
            }
            if r == 13 {
                assert!(legs >= 1, "第 14 轮必须至少展示 1 张虹卡");
            }
        }
    }
}

#[test]
fn test_04_final_deck_size_30_and_class_reroll_override() {
    let (mut rules, pool) = load_rules_and_pool();
    rules.reroll.class_overrides.insert("精灵".into(), 4);
    rules.reroll.class_overrides.insert("2".into(), 1);
    assert_eq!(rules.effective_reroll_count(1).unwrap(), 4);
    assert_eq!(rules.effective_reroll_count(2).unwrap(), 1);
    assert_eq!(rules.effective_reroll_count(5).unwrap(), 2);

    let params = exp_params(0.08);
    let opening = draw_opening_offers(&pool, &rules, 77, 0).unwrap();
    let mut st = DraftState::start(&pool, &rules, &params, 1, opening[0].clone(), 77, 0).unwrap();
    assert_eq!(st.rerolls_left, 4);
    for _ in 0..14 {
        let done = apply_pick(&mut st, 0, &pool, &rules, &params, 77, 0).unwrap();
        if done {
            break;
        }
    }
    assert_eq!(st.picked.len(), 30);
    assert_eq!(st.round, 14);
}

#[test]
fn test_05_and_06_reroll_consumes_count_without_advancing_round() {
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let opening = draw_opening_offers(&pool, &rules, 99, 0).unwrap();
    let mut st = DraftState::start(&pool, &rules, &params, 3, opening[2].clone(), 99, 0).unwrap();
    assert_eq!(st.round, 0);
    assert_eq!(st.rerolls_left, 2);
    let out1 = apply_reroll(&mut st, &pool, &rules, &params, 99, 0).unwrap();
    assert_eq!(st.round, 0, "重随不得推进轮次");
    assert_eq!(st.rerolls_left, 1);
    assert_eq!(out1.reroll_index, 1);
    let out2 = apply_reroll(&mut st, &pool, &rules, &params, 99, 0).unwrap();
    assert_eq!(st.round, 0);
    assert_eq!(st.rerolls_left, 0);
    assert_eq!(out2.reroll_index, 2);
    assert!(apply_reroll(&mut st, &pool, &rules, &params, 99, 0).is_err());
}

#[test]
fn test_07_and_08_exclude_modes_previous_vs_cumulative() {
    let (mut rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    rules.reroll.base_count = 12;

    // cumulative：连续重随永不出现本轮曾出现过的任何卡。
    rules.reroll.exclude_mode = ExcludeMode::Cumulative;
    let opening = draw_opening_offers(&pool, &rules, 5, 0).unwrap();
    let mut st = DraftState::start(&pool, &rules, &params, 1, opening[0].clone(), 5, 0).unwrap();
    let mut seen: HashSet<String> = st.current_offers.iter().flatten().cloned().collect();
    for _ in 0..8 {
        let out = apply_reroll(&mut st, &pool, &rules, &params, 5, 0).unwrap();
        for id in out.offers.iter().flatten() {
            assert!(seen.insert(id.clone()), "cumulative 模式不应重复本轮已展示卡 {id}");
        }
    }

    // previous_offer：每次重随只排除直前 4 张，允许更早展示过的卡在后续重随重新出现。
    rules.reroll.exclude_mode = ExcludeMode::PreviousOffer;
    let mut saw_repeat_from_earlier = false;
    for seed in 1..=20 {
        let op = draw_opening_offers(&pool, &rules, seed, 0).unwrap();
        let mut s = DraftState::start(&pool, &rules, &params, 1, op[0].clone(), seed, 0).unwrap();
        let mut prev: HashSet<String> = s.current_offers.iter().flatten().cloned().collect();
        let mut earlier: HashSet<String> = prev.clone();
        for _ in 0..10 {
            let out = apply_reroll(&mut s, &pool, &rules, &params, seed, 0).unwrap();
            let cur: HashSet<String> = out.offers.iter().flatten().cloned().collect();
            assert!(cur.is_disjoint(&prev), "不得包含直前一次展示的卡");
            if !cur.is_disjoint(&earlier) {
                saw_repeat_from_earlier = true;
            }
            earlier.extend(prev);
            prev = cur;
        }
    }
    assert!(
        saw_repeat_from_earlier,
        "previous_offer 模式在多次重随中应允许更早展示的卡再次出现"
    );
}

#[test]
fn test_09_reroll_breaks_round_rarity() {
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let mut saw_non_bronze = false;
    for seed in 1..=10 {
        let op = draw_opening_offers(&pool, &rules, seed, 0).unwrap();
        let mut st = DraftState::start(&pool, &rules, &params, 2, op[1].clone(), seed, 0).unwrap();
        // 第 1 轮原始为铜卡。
        assert!(st
            .current_offers
            .iter()
            .flatten()
            .all(|id| pool.get_by_id(id).unwrap().rarity == 1));
        let out = apply_reroll(&mut st, &pool, &rules, &params, seed, 0).unwrap();
        if out
            .offers
            .iter()
            .flatten()
            .any(|id| pool.get_by_id(id).unwrap().rarity != 1)
        {
            saw_non_bronze = true;
        }
    }
    assert!(saw_non_bronze, "重随应突破第 1 轮铜卡限制");
}

#[test]
fn test_10_reproducible_seed() {
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let run = || {
        let op = draw_opening_offers(&pool, &rules, 20261219, 3).unwrap();
        let mut st =
            DraftState::start(&pool, &rules, &params, 6, op[5].clone(), 20261219, 3).unwrap();
        apply_reroll(&mut st, &pool, &rules, &params, 20261219, 3).unwrap();
        apply_pick(&mut st, 1, &pool, &rules, &params, 20261219, 3).unwrap();
        (st.picked, st.current_offers)
    };
    assert_eq!(run(), run());
}

#[test]
fn test_11_independent_event_rng_streams_for_crn() {
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let op = draw_opening_offers(&pool, &rules, 42, 0).unwrap();

    // 分支 A：直接选左进入第 2 轮。
    let mut branch_a =
        DraftState::start(&pool, &rules, &params, 4, op[3].clone(), 42, 0).unwrap();
    apply_pick(&mut branch_a, 0, &pool, &rules, &params, 42, 0).unwrap();

    // 分支 B：先重随 2 次消耗额外随机数，再选左进入第 2 轮。
    let mut branch_b =
        DraftState::start(&pool, &rules, &params, 4, op[3].clone(), 42, 0).unwrap();
    apply_reroll(&mut branch_b, &pool, &rules, &params, 42, 0).unwrap();
    apply_reroll(&mut branch_b, &pool, &rules, &params, 42, 0).unwrap();
    apply_pick(&mut branch_b, 0, &pool, &rules, &params, 42, 0).unwrap();

    assert_eq!(
        branch_a.current_offers, branch_b.current_offers,
        "分支 B 额外重随不得破坏第 2 轮 NormalOffer 的随机配对"
    );
}

#[test]
fn test_12_uncalibrated_defaults_and_invalid_rules_rejected() {
    let (rules, _) = load_rules_and_pool();
    assert!(!rules.verified);
    assert!(
        OfferParams::from_rules(&rules).is_err(),
        "未标定概率不得静默解释为均匀抽取"
    );

    let bad_deck = r#"{
      "version": "bad",
      "verified": false,
      "deckSize": 40,
      "openingSize": 2,
      "roundCount": 14,
      "rounds": ["bronze","silver","bronze","silver","bronze","gold","bronze","silver","bronze","silver","bronze","silver","bronze","gold_legendary"],
      "opening": {"allowNeutral": false, "minLegendary": 1},
      "finalRound": {"minLegendaryShown": 1},
      "reroll": {"baseCount": 2, "excludeMode": "previous_offer", "rarityMode": "all", "rarityWeights": null, "neutralRate": null},
      "normalOffer": {"neutralRate": null}
    }"#;
    assert!(TwoPickRules::from_json_str(bad_deck).is_err());

    let mut bad_prob = rules.clone();
    bad_prob.normal_offer.neutral_rate = Some(1.5);
    assert!(bad_prob.validate().is_err());

    let mut bad_overlap = rules;
    bad_overlap.excluded_card_ids.push("10714110".into());
    bad_overlap.additional_card_ids.push("10714110".into());
    assert!(bad_overlap.validate().is_err());
}

#[test]
fn test_13_hidden_information_isolation() {
    use crate::core::legality::enumerate_actions;
    use crate::core::registry::CardRegistry;
    use crate::core::ruleset::Ruleset;
    use crate::core::state::Seat;
    use crate::decide::heuristic::EvalOpts;
    use crate::decide::phi_vector::phi_vector_gs;
    use crate::decide::te_leaf::{eval_te_leaf, TeLeafConfig, TeRootSnapshot};
    use crate::decide::turn_ends::{enumerate_turn_ends, TurnEndsOpts};
    use crate::sim::mock_game::{DeckSpec, MockGame, Side};

    let rs = Ruleset::load_from_path(Path::new("../../data/rulesets/svwb.json")).unwrap();
    let mut reg = CardRegistry::load_from_paths(
        Path::new("../../data/cards/sv-cards.json"),
        Path::new("../../data/emblems.json"),
    )
    .unwrap();
    reg.compile_fast_batches(&rs);

    let deck_raw = std::fs::read_to_string("../../data/decks/svwb-梦魇-14.json").unwrap();
    let deck_a: DeckSpec = serde_json::from_str(&deck_raw).unwrap();
    let mut g_base = MockGame::new(&deck_a, &deck_a, 202612, Seat::First, 45, None, None, &rs, &reg);
    g_base.turn_by_side[0] = 6;
    g_base.turn_by_side[1] = 6;
    g_base.sides[0].resource = 6;
    g_base.sides[0].max_resource = 6;
    g_base.sides[0].ep_remaining = 1;
    g_base.sides[0].sep_remaining = 1;
    g_base.sides[1].resource = 6;
    g_base.sides[1].max_resource = 6;
    g_base.sides[1].ep_remaining = 1;

    // 构造 4 类私有信息扰动（保持公开局面完全一致）。
    let card = |id: &str| {
        let sc = reg.get_by_id(id).unwrap();
        std::sync::Arc::new(crate::core::deck::DeckCard::from_static(sc).to_hand_card(&rs))
    };
    let deck_card = |id: &str| {
        let sc = reg.get_by_id(id).unwrap();
        crate::core::deck::DeckCard::from_static(sc)
    };

    // 1) 改变对手手牌内容（保持张数不变）
    let mut g_opp_hand = g_base.clone();
    for slot in &mut g_opp_hand.hands[1] {
        *slot = card("10944120");
    }
    // 2) 改变对手未知牌库组成（保持张数不变）
    let mut g_opp_deck = g_base.clone();
    for slot in &mut g_opp_deck.piles[1] {
        *slot = deck_card("10704110");
    }
    // 3) 改变对手未来抽牌顺序
    let mut g_opp_order = g_base.clone();
    g_opp_order.piles[1].reverse();
    // 4) 改变我方未来抽牌顺序
    let mut g_my_order = g_base.clone();
    g_my_order.piles[0].reverse();

    let eval_opts = EvalOpts::default();
    let te_cfg = TeLeafConfig::default();
    let te_opts = TurnEndsOpts {
        node_cap: 400,
        reply_top_k: 3,
        key_card_top_k: 0,
        ..TurnEndsOpts::default()
    };

    let base_st = g_base.project_state(Side::Me, &rs);
    let base_phi = phi_vector_gs(&base_st, &eval_opts, &reg);
    let base_acts: Vec<_> = enumerate_actions(&base_st, &rs, &reg)
        .into_iter()
        .map(|a| serde_json::to_string(&a).unwrap())
        .collect();
    let base_snap = TeRootSnapshot::from_state(&base_st, &te_cfg, &reg);
    let base_leaf = eval_te_leaf(&base_st, &[], 0.0, &te_cfg, &base_snap, &rs, &reg);
    let base_te = enumerate_turn_ends(&base_st, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &te_opts, None);

    for (label, g) in [
        ("opp_hand", g_opp_hand),
        ("opp_deck", g_opp_deck),
        ("opp_order", g_opp_order),
        ("my_order", g_my_order),
    ] {
        let st = g.project_state(Side::Me, &rs);
        let phi = phi_vector_gs(&st, &eval_opts, &reg);
        assert_eq!(phi, base_phi, "{label}: public features 必须完全一致");

        let acts: Vec<_> = enumerate_actions(&st, &rs, &reg)
            .into_iter()
            .map(|a| serde_json::to_string(&a).unwrap())
            .collect();
        assert_eq!(acts, base_acts, "{label}: legal actions 必须完全一致");

        let snap = TeRootSnapshot::from_state(&st, &te_cfg, &reg);
        let leaf = eval_te_leaf(&st, &[], 0.0, &te_cfg, &snap, &rs, &reg);
        assert_eq!(leaf.to_bits(), base_leaf.to_bits(), "{label}: leaf evaluation 必须完全一致");

        let te = enumerate_turn_ends(&st, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &te_opts, None);
        assert_eq!(te.index, base_te.index, "{label}: decision index 必须完全一致");
        assert_eq!(te.value.to_bits(), base_te.value.to_bits(), "{label}: decision value 必须完全一致");
        assert_eq!(te.nodes, base_te.nodes, "{label}: search nodes 必须完全一致");
    }
}

fn load_battle_env() -> (
    crate::core::registry::CardRegistry,
    crate::core::ruleset::Ruleset,
) {
    let rs = crate::core::ruleset::Ruleset::load_from_path(Path::new("../../data/rulesets/svwb.json")).unwrap();
    let mut reg = crate::core::registry::CardRegistry::load_from_paths(
        Path::new("../../data/cards/sv-cards.json"),
        Path::new("../../data/emblems.json"),
    )
    .unwrap();
    reg.compile_fast_batches(&rs);
    (reg, rs)
}

fn run_te_and_apply(
    st: &crate::core::state::GameState,
    opts: &crate::decide::turn_ends::TurnEndsOpts,
    rs: &crate::core::ruleset::Ruleset,
    reg: &crate::core::registry::CardRegistry,
) -> (
    crate::decide::turn_ends::TurnEndsResult,
    crate::core::state::GameState,
) {
    let eval_opts = crate::decide::heuristic::EvalOpts::default();
    let te_cfg = crate::decide::te_leaf::TeLeafConfig::default();
    let res = crate::decide::turn_ends::enumerate_turn_ends(
        st, rs, reg, &eval_opts, None, 0.0, &te_cfg, opts, None,
    );
    let mut after = st.clone();
    for m in &res.moves {
        after = crate::core::legality::apply_action_locally(&after, m, rs, reg);
    }
    (res, after)
}

fn real_hand(
    id: &str,
    reg: &crate::core::registry::CardRegistry,
    rs: &crate::core::ruleset::Ruleset,
) -> std::sync::Arc<crate::core::state::HandCard> {
    let sc = reg.get_by_id(id).unwrap();
    std::sync::Arc::new(crate::core::deck::DeckCard::from_static(sc).to_hand_card(rs))
}

#[test]
fn test_14_deterministic_lethal_coverage() {
    use crate::core::state::GameState;
    use crate::decide::turn_ends::TurnEndsOpts;
    use serde_json::json;

    let (reg, rs) = load_battle_env();
    let opts = TurnEndsOpts {
        node_cap: 1000,
        key_card_top_k: 0,
        lethal_order: true,
        collect_diag: true,
        ..TurnEndsOpts::default()
    };

    // 1) 直接场攻斩杀 + 5) 多随从攻击顺序
    let s_face = GameState::from_json(
        &json!({
            "turn": 6, "mySeat": "first",
            "me": { "health": 10, "resource": 0, "maxResource": 6, "epRemaining": 0, "sepRemaining": 0,
                "board": [
                    { "uid": "a1", "cardId": "10001130", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false },
                    { "uid": "a2", "cardId": "10001130", "attack": 4, "health": 4, "canAttack": true, "summonedThisTurn": false }
                ] },
            "opponent": { "health": 7, "maxHealth": 20, "board": [
                { "uid": "f1", "cardId": "10001130", "attack": 5, "health": 1, "canAttack": false }
            ] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_face, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "直接场攻多随从斩杀失败");

    // 2) 进化斩杀
    let s_evo = GameState::from_json(
        &json!({
            "turn": 5, "mySeat": "first",
            "me": { "health": 12, "resource": 0, "maxResource": 5, "epRemaining": 1, "sepRemaining": 0,
                "board": [
                    { "uid": "a1", "cardId": "10001130", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false }
                ] },
            "opponent": { "health": 5, "maxHealth": 20, "board": [] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_evo, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "进化斩杀失败");
    assert!(r.diag.as_ref().unwrap().evo_legal_count >= 1);

    // 3) 超进化斩杀
    let s_sevo = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 12, "resource": 0, "maxResource": 7, "epRemaining": 0, "sepRemaining": 1, "superEvolveUnlocked": true,
                "board": [
                    { "uid": "a1", "cardId": "10001130", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false }
                ] },
            "opponent": { "health": 6, "maxHealth": 20, "board": [] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_sevo, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "超进化斩杀失败");

    // 4) 解守护后斩杀
    let s_guard = GameState::from_json(
        &json!({
            "turn": 6, "mySeat": "first",
            "me": { "health": 12, "resource": 0, "maxResource": 6, "epRemaining": 0, "sepRemaining": 0,
                "board": [
                    { "uid": "a1", "cardId": "10001130", "attack": 2, "health": 3, "canAttack": true, "summonedThisTurn": false },
                    { "uid": "a2", "cardId": "10001130", "attack": 5, "health": 5, "canAttack": true, "summonedThisTurn": false }
                ] },
            "opponent": { "health": 5, "maxHealth": 20, "board": [
                { "uid": "g1", "cardId": "10021110", "attack": 1, "health": 2, "keywords": ["守护"], "grants": ["guard"] }
            ] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_guard, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "解守护后斩杀失败");

    // 6) 疾驰斩杀（使用卡池内疾驰随从 11071120 异界来访者 4/4）
    let mut s_storm = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 12, "resource": 7, "maxResource": 7, "epRemaining": 0, "sepRemaining": 0, "board": [] },
            "opponent": { "health": 4, "maxHealth": 20, "board": [] }
        }),
        &reg,
    );
    s_storm.me.hand = Some(std::sync::Arc::new(vec![real_hand("11071120", &reg, &rs)]));
    s_storm.me.hand_count = 1;
    let (r, after) = run_te_and_apply(&s_storm, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "疾驰随从斩杀失败: val={} opp_hp={} moves={:?}", r.value, after.opponent.health, r.moves);

    // 7) 法术直伤斩杀 + 9) 多阶段目标选择（黄金短剑 90021310）
    let mut s_spell = GameState::from_json(
        &json!({
            "turn": 6, "mySeat": "first",
            "me": { "health": 12, "resource": 5, "maxResource": 6, "epRemaining": 0, "sepRemaining": 0, "board": [] },
            "opponent": { "health": 2, "maxHealth": 20, "board": [
                { "uid": "f1", "cardId": "10021110", "attack": 2, "health": 1 }
            ] }
        }),
        &reg,
    );
    s_spell.me.hand = Some(std::sync::Arc::new(vec![real_hand("90021310", &reg, &rs), real_hand("90021310", &reg, &rs)]));
    s_spell.me.hand_count = 2;
    let (r, after) = run_te_and_apply(&s_spell, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "法术直伤斩杀失败");

    // 8) 打出疾驰牌后再进化攻击斩杀（11071120 4/4 + EP => 6攻）
    let mut s_play_evo = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 12, "resource": 7, "maxResource": 7, "epRemaining": 1, "sepRemaining": 0, "board": [] },
            "opponent": { "health": 6, "maxHealth": 20, "board": [] }
        }),
        &reg,
    );
    s_play_evo.me.hand = Some(std::sync::Arc::new(vec![real_hand("11071120", &reg, &rs)]));
    s_play_evo.me.hand_count = 1;
    let (r, after) = run_te_and_apply(&s_play_evo, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "打牌后进化斩杀失败");
    assert!(r.moves.iter().any(|m| m.action_type == "EVOLVE"));
}

#[test]
fn test_15_public_defense_and_diag_switch() {
    use crate::core::state::GameState;
    use crate::decide::turn_ends::TurnEndsOpts;
    use serde_json::json;

    let (reg, rs) = load_battle_env();
    let opts = TurnEndsOpts {
        node_cap: 1000,
        key_card_top_k: 0,
        lethal_order: true,
        reply_top_k: 4,
        reply_threat_ratio: 0.0,
        collect_diag: true,
        ..TurnEndsOpts::default()
    };

    // 1) 通过交换解除致命威胁（面对 5/2，我方 2/3 不能直接空过）
    let s_trade = GameState::from_json(
        &json!({
            "turn": 5, "mySeat": "first",
            "me": { "health": 5, "resource": 0, "maxResource": 5, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "a1", "cardId": "10001130", "attack": 2, "health": 3, "canAttack": true, "summonedThisTurn": false } ] },
            "opponent": { "health": 20, "maxHealth": 20, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "f1", "cardId": "10001130", "attack": 5, "health": 2, "canAttack": true, "summonedThisTurn": false } ] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_trade, &opts, &rs, &reg);
    assert!(after.opponent.board.is_empty(), "应通过交换解掉致命威胁，实际 moves={:?}", r.moves);

    // 2) 通过守护保命（下护卫随从挡住 5/5 致死）
    let mut s_guard = GameState::from_json(
        &json!({
            "turn": 5, "mySeat": "first",
            "me": { "health": 5, "resource": 5, "maxResource": 5, "epRemaining": 0, "sepRemaining": 0, "board": [] },
            "opponent": { "health": 20, "maxHealth": 20, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "f1", "cardId": "10001130", "attack": 5, "health": 5, "canAttack": true, "summonedThisTurn": false } ] }
        }),
        &reg,
    );
    s_guard.me.hand = Some(std::sync::Arc::new(vec![real_hand("10921120", &reg, &rs)]));
    s_guard.me.hand_count = 1;
    let (r, after) = run_te_and_apply(&s_guard, &opts, &rs, &reg);
    assert!(
        after.me.board.iter().any(|u| crate::core::states::is_active_guard(u)) || after.opponent.board.is_empty(),
        "应出守护保命，实际 moves={:?}", r.moves
    );

    // 3) 通过回血保命（黄金之杯 90021320 回复 4 血逃离 5 攻斩杀）
    let mut s_heal = GameState::from_json(
        &json!({
            "turn": 5, "mySeat": "first",
            "me": { "health": 5, "resource": 2, "maxResource": 5, "epRemaining": 0, "sepRemaining": 0, "board": [] },
            "opponent": { "health": 20, "maxHealth": 20, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "f1", "cardId": "10001130", "attack": 5, "health": 5, "canAttack": true, "summonedThisTurn": false } ] }
        }),
        &reg,
    );
    s_heal.me.hand = Some(std::sync::Arc::new(vec![real_hand("90021320", &reg, &rs)]));
    s_heal.me.hand_count = 1;
    let (r, after) = run_te_and_apply(&s_heal, &opts, &rs, &reg);
    assert!(after.me.health > 5, "应回血脱离公开致命线，实际 hp={} moves={:?}", after.me.health, r.moves);

    // 4) 通过进化返场解怪保命（我方 3/3 进化成 5/5 换掉 5/5）
    let s_evo_def = GameState::from_json(
        &json!({
            "turn": 5, "mySeat": "first",
            "me": { "health": 5, "resource": 0, "maxResource": 5, "epRemaining": 1, "sepRemaining": 0,
                "board": [ { "uid": "a1", "cardId": "10001130", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false } ] },
            "opponent": { "health": 20, "maxHealth": 20, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "f1", "cardId": "10001130", "attack": 5, "health": 5, "canAttack": true, "summonedThisTurn": false } ] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_evo_def, &opts, &rs, &reg);
    assert!(after.opponent.board.is_empty(), "应通过进化返场解除致命威胁，实际 moves={:?}", r.moves);

    // 5) 自己存在确定斩杀时优先结束比赛（即便我方 1 血面对高场攻）
    let s_win_first = GameState::from_json(
        &json!({
            "turn": 6, "mySeat": "first",
            "me": { "health": 1, "resource": 0, "maxResource": 6, "epRemaining": 0, "sepRemaining": 0,
                "board": [ { "uid": "a1", "cardId": "10001130", "attack": 5, "health": 5, "canAttack": true, "summonedThisTurn": false } ] },
            "opponent": { "health": 5, "maxHealth": 20, "epRemaining": 1, "sepRemaining": 1,
                "board": [ { "uid": "f1", "cardId": "10001130", "attack": 10, "health": 10, "canAttack": true, "summonedThisTurn": false } ] }
        }),
        &reg,
    );
    let (r, after) = run_te_and_apply(&s_win_first, &opts, &rs, &reg);
    assert!(r.value >= opts.lethal - 1.0 && after.opponent.health <= 0, "有斩杀时应直接结束比赛");

    // 6) collect_diag = false 时不返回 diag
    let mut opts_no_diag = opts;
    opts_no_diag.collect_diag = false;
    let (r_off, _) = run_te_and_apply(&s_win_first, &opts_no_diag, &rs, &reg);
    assert!(r_off.diag.is_none());
}

#[test]
fn test_16_p1_eval_dp_draft_modes_and_burst_isolation() {
    use crate::core::state::GameState;
    use crate::decide::phi_vector::phi_vector_gs;
    use serde_json::json;

    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let raw_cards: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string("../../data/cards/sv-cards.json").unwrap(),
    )
    .unwrap();
    let entries = pool
        .cards
        .iter()
        .map(|pc| {
            let raw = raw_cards.iter().find(|c| c["id"] == pc.id).unwrap();
            crate::twopick::eval::score_raw_card_structural(raw)
        })
        .collect();
    let eval = TwoPickEvaluator::from_table(crate::twopick::eval::BaseScoreTable {
        version: rules.version.clone(),
        source: "test".into(),
        experimental: true,
        cards: entries,
    });

    // 1) Bellman DP：同轮次重随次数越多，期望价值不降低；铜卡轮重随门槛高于/等于理论预期且低于极强金虹组合。
    let mut rules_ov = rules.clone();
    rules_ov.reroll.class_overrides.insert("1".into(), 4);
    let dp_elf = RerollDpTable::build(1, &pool, &rules_ov, &params, &eval).unwrap();
    for r in 0..14 {
        for k in 1..=4 {
            assert!(dp_elf.dp[r][k] + 1e-9 >= dp_elf.dp[r][k - 1]);
        }
    }
    let bronze_t = dp_elf.reroll_threshold(0, 4);
    let final_t = dp_elf.reroll_threshold(13, 4);
    assert!(
        dp_elf.normal_expected[0] < dp_elf.normal_expected[13],
        "末轮金虹期望分应高于首轮铜卡"
    );
    // 铜卡轮重随可突破稀有度上浮，因此相对本轮均分门槛显著高于末轮金虹保底轮。
    assert!(
        bronze_t - dp_elf.normal_expected[0] > final_t - dp_elf.normal_expected[13],
        "铜卡轮重随吸引力相对本轮均分应高于末轮金虹保底轮"
    );

    // 2) 四档选牌都能稳定产出合法 30 张牌组且确定性可复现。
    let dps: Vec<_> = (1..=7)
        .map(|c| RerollDpTable::build(c, &pool, &rules_ov, &params, &eval).unwrap())
        .collect();
    for mode in [DraftMode::Fast, DraftMode::Train, DraftMode::Eval, DraftMode::Live] {
        let mut pol = DraftPolicyConfig::for_mode(mode);
        if matches!(mode, DraftMode::Eval | DraftMode::Live) {
            pol.rollouts = 16;
            pol.time_budget_ms = 500;
        }
        let d1 = draft_full_deck(&pool, &rules_ov, &params, &dps, &eval, &pol, Some(1), 888).unwrap();
        let d2 = draft_full_deck(&pool, &rules_ov, &params, &dps, &eval, &pol, Some(1), 888).unwrap();
        assert_eq!(d1.picked.len(), 30);
        if mode != DraftMode::Live {
            assert_eq!(d1.picked, d2.picked, "{mode:?} 应确定性可复现");
        }
    }

    // 3) 构筑爆发表隔离：disable_constructed_burst = true 时特征 91/92=0、95/96=0.5，且不受公开出牌影响。
    let (reg, _rs) = load_battle_env();
    let opts = twopick_eval_opts(None);
    assert!(opts.disable_constructed_burst);
    let s1 = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 10, "maxResource": 7, "resource": 7 },
            "opponent": { "heroClass": "复仇者", "health": 15, "maxResource": 7, "handCount": 5, "playedCardIds": [] }
        }),
        &reg,
    );
    let s2 = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 10, "maxResource": 7, "resource": 7 },
            "opponent": { "heroClass": "复仇者", "health": 15, "maxResource": 7, "handCount": 5, "playedCardIds": [11074110, 11073310] }
        }),
        &reg,
    );
    let v1 = phi_vector_gs(&s1, &opts, &reg);
    let v2 = phi_vector_gs(&s2, &opts, &reg);
    for (v, label) in [(v1, "s1"), (v2, "s2")] {
        assert_eq!(v[91], 0.0, "{label} col 91");
        assert_eq!(v[92], 0.0, "{label} col 92");
        assert_eq!(v[95], 0.5, "{label} col 95");
        assert_eq!(v[96], 0.5, "{label} col 96");
    }
    assert_eq!(v1[91..93], v2[91..93]);
    assert_eq!(v1[95..97], v2[95..97]);
}

#[test]
fn test_17_p1_mulligan_prefers_curve_over_heavy_bricks() {
    use crate::core::state::Seat;

    let (reg, rs) = load_battle_env();
    let (rules, pool) = load_rules_and_pool();
    let raw_cards: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string("../../data/cards/sv-cards.json").unwrap(),
    )
    .unwrap();
    let entries = pool
        .cards
        .iter()
        .map(|pc| {
            let raw = raw_cards.iter().find(|c| c["id"] == pc.id).unwrap();
            crate::twopick::eval::score_raw_card_structural(raw)
        })
        .collect();
    let eval = TwoPickEvaluator::from_table(crate::twopick::eval::BaseScoreTable {
        version: rules.version.clone(),
        source: "test".into(),
        experimental: true,
        cards: entries,
    });

    // 选一张低费(<=2)优质随从 + 一张高费(>=8)无低费模式随从构造起手。
    let low = eval
        .entries
        .iter()
        .find(|e| e.is_follower && e.early_cost == 2)
        .unwrap()
        .id
        .clone();
    let mid = eval
        .entries
        .iter()
        .find(|e| e.is_follower && e.early_cost == 3)
        .unwrap()
        .id
        .clone();
    let heavy = eval
        .entries
        .iter()
        .find(|e| e.is_follower && e.cost >= 8 && e.early_cost >= 7)
        .unwrap()
        .id
        .clone();
    let deck: Vec<String> = std::iter::repeat(low.clone())
        .take(10)
        .chain(std::iter::repeat(mid.clone()).take(10))
        .chain(std::iter::repeat(heavy.clone()).take(10))
        .collect();
    let hand = vec![
        real_hand(&low, &reg, &rs),
        real_hand(&mid, &reg, &rs),
        real_hand(&heavy, &reg, &rs),
        real_hand(&heavy, &reg, &rs),
    ];
    let keep = twopick_mulligan(&hand, Seat::First, &deck, &eval);
    assert_eq!(keep.len(), 4);
    assert!(keep[0], "应保留 2 费随从");
    assert!(keep[1], "应保留 3 费随从");
    assert!(!keep[2], "应换掉高费卡手牌");
    assert!(!keep[3], "应换掉高费卡手牌");
}

#[test]
fn test_18_twopick_burst_and_draft_features_isolation() {
    use crate::core::state::GameState;
    use crate::decide::phi_vector::phi_vector_gs;
    use serde_json::json;

    let (reg, _rs) = load_battle_env();
    let mut opts = twopick_eval_opts(None);
    opts.use_twopick_burst = true;
    let s1 = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 10, "maxResource": 7, "resource": 7 },
            "opponent": { "heroClass": "复仇者", "health": 15, "maxResource": 7, "handCount": 5, "hand": null }
        }),
        &reg,
    );
    let s2 = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 10, "maxResource": 7, "resource": 7 },
            "opponent": { "heroClass": "复仇者", "health": 15, "maxResource": 7, "handCount": 5,
                "hand": [{ "cardId": "11074110", "cost": 1 }] }
        }),
        &reg,
    );
    let v1 = phi_vector_gs(&s1, &opts, &reg);
    let v2 = phi_vector_gs(&s2, &opts, &reg);
    assert_eq!(v1[91], v2[91], "双选爆发表绝不读隐藏手牌");
    assert_eq!(v1[92], v2[92], "双选爆发表绝不读隐藏手牌");
    assert_eq!(v1[95], 0.5);
    assert_eq!(v1[96], 0.5);
    assert!(v1[91] >= 0.0 && v1[91] <= 1.0);
    assert!(v1[92] >= 0.0);

    // 验证 DraftModel 特征向量维度稳定为 58 + 卡池数。
    let (rules, pool) = load_rules_and_pool();
    let raw_cards: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string("../../data/cards/sv-cards.json").unwrap(),
    )
    .unwrap();
    let entries = pool
        .cards
        .iter()
        .map(|pc| {
            let raw = raw_cards.iter().find(|c| c["id"] == pc.id).unwrap();
            crate::twopick::eval::score_raw_card_structural(raw)
        })
        .collect();
    let eval = TwoPickEvaluator::from_table(crate::twopick::eval::BaseScoreTable {
        version: rules.version,
        source: "test".into(),
        experimental: true,
        cards: entries,
    });
    let sample_deck: Vec<String> = eval.entries.iter().take(30).map(|e| e.id.clone()).collect();
    let feats = crate::twopick::eval::extract_draft_features(&sample_deck, 1, &eval);
    assert_eq!(feats.len(), crate::twopick::eval::DRAFT_STRUCT_DIM + pool.cards.len());
}

#[test]
fn test_19_storm_guard_pool_class_and_ward_gate() {
    use crate::core::state::GameState;
    use crate::decide::turn_ends::{TopValEntry, TurnEndsResult};
    use crate::twopick::storm::{
        build_storm_table, eval_storm_lethal_prob, rerank_with_storm_guard, StormGuardCfg,
        StormGuardStats,
    };
    use serde_json::json;

    let (reg, rs) = load_battle_env();
    let (_, pool) = load_rules_and_pool();
    let tbl = build_storm_table(&pool, &reg, None);
    let make_te = |index: Option<usize>, value: f64, top_vals: Vec<TopValEntry>| TurnEndsResult {
        key_forecast: vec![],
        index,
        value,
        moves: vec![],
        nodes: 0,
        depth: 0,
        ends: 0,
        stops: 0,
        min_stop_depth: 0,
        stop_only_leaf: false,
        tie_break: crate::decide::turn_ends::TieBreak::First,
        stop_foe_atk: 0,
        stop_depth: 0,
        pruned: 0,
        deduped: 0,
        exact: true,
        top: top_vals.len(),
        ms: 0.0,
        clear_atk: None,
        clear_moves: None,
        clear_index: None,
        clear_best: None,
        penalty_gate_on: false,
        threat_gap: 0,
        top_vals,
        per_first: vec![],
        per_first_min: vec![],
        diag: None,
    };

    // 1) 卡池校验：无视守护卡单独标记，7 职业均建立表。
    assert_eq!(tbl.classes.len(), 7);
    let nm = tbl.threats_for_class(5);
    assert!(nm.iter().any(|t| t.id == "10851110" && t.ignore_guard), "梦魇安瑟珠应标记为无视守护");
    let dr = tbl.threats_for_class(4);
    assert!(dr.iter().any(|t| t.id == "10944110" && t.ignore_guard), "龙安缇马丽亚应标记为无视守护");
    let ry = tbl.threats_for_class(2);
    assert!(ry.iter().any(|t| t.id == "10924120" && t.attacks == vec![2, 2, 2]), "武皇应为 3 段 2 攻疾驰");
    let wz = tbl.threats_for_class(3);
    assert!(wz.iter().any(|t| t.id == "11031310" && t.cost == 8 && t.attacks == vec![2, 2, 2]), "工坊搬迁爆能8应为3段2攻疾驰");

    // 2) 职业与 PP 过滤：巫师 PP=3 无疾驰，不应产生风险；精灵 PP=4 有 2 攻疾驰狗。
    let s_wz3 = GameState::from_json(
        &json!({
            "turn": 3, "mySeat": "first",
            "me": { "health": 2, "maxResource": 3, "resource": 3 },
            "opponent": { "heroClass": "巫师", "health": 20, "maxResource": 3, "handCount": 5, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    assert_eq!(eval_storm_lethal_prob(&s_wz3, &tbl, true), (0.0, false));

    // 3) 仅无视守护威胁（梦魇 PP=4 无其他高攻疾驰时面对 2 血无守护）：不鼓励架盾防安瑟珠（但有恐怖惊遇 1 攻怨灵可阻挡，面对 1 血才可挡）。
    let s_nm_2hp = GameState::from_json(
        &json!({
            "turn": 4, "mySeat": "first",
            "me": { "health": 2, "maxResource": 4, "resource": 4, "board": [] },
            "opponent": { "heroClass": "梦魇", "health": 20, "maxResource": 4, "handCount": 5, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    let (p_nm2, _) = eval_storm_lethal_prob(&s_nm_2hp, &tbl, false);
    assert_eq!(p_nm2, 0.0, "仅无视守护安瑟珠可打 2 血时，不应计入可阻挡疾驰风险");

    // 4) 单调性：架守护必须单调降低疾驰风险，绝不产生拆守护反向激励。
    let s_no_ward = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 4, "maxResource": 7, "resource": 7, "board": [] },
            "opponent": { "heroClass": "精灵", "health": 20, "maxResource": 7, "handCount": 6, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    let s_with_ward = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 4, "maxResource": 7, "resource": 7,
                "board": [{ "uid": "w1", "cardId": "10921120", "attack": 2, "health": 5, "keywords": ["守护"], "grants": ["guard"], "canAttack": false }] },
            "opponent": { "heroClass": "精灵", "health": 20, "maxResource": 7, "handCount": 6, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    let (p_open, has_st) = eval_storm_lethal_prob(&s_no_ward, &tbl, true);
    let (p_ward, _) = eval_storm_lethal_prob(&s_with_ward, &tbl, true);
    assert!(has_st && p_open > 0.0, "精灵 PP7 对 4 血无守护应存在疾驰斩杀风险");
    assert!(p_ward < p_open && p_ward == 0.0, "1 个守护应完全挡住精灵单段疾驰");

    // 5) 隐藏信息隔离：改变对手隐藏手牌内容，风险值完全一致。
    let s_hid = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 4, "maxResource": 7, "resource": 7, "board": [] },
            "opponent": { "heroClass": "精灵", "health": 20, "maxResource": 7, "handCount": 6, "epRemaining": 0, "sepRemaining": 0,
                "hand": [{ "cardId": "10814110", "cost": 7 }] }
        }),
        &reg,
    );
    assert_eq!(eval_storm_lethal_prob(&s_no_ward, &tbl, true), eval_storm_lethal_prob(&s_hid, &tbl, true));

    // 6) 多段疾驰（皇家武皇·贝尔铁佐 10 费 2×3）：1 个守护挡 1 段，仍剩 4 伤可斩 4 血。
    let s_ry10_1w = GameState::from_json(
        &json!({
            "turn": 10, "mySeat": "first",
            "me": { "health": 4, "maxResource": 10, "resource": 10,
                "board": [{ "uid": "w1", "cardId": "10921120", "attack": 2, "health": 5, "keywords": ["守护"], "grants": ["guard"], "canAttack": false }] },
            "opponent": { "heroClass": "皇家", "health": 20, "maxResource": 10, "handCount": 5, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    let (p_ry1w, _) = eval_storm_lethal_prob(&s_ry10_1w, &tbl, false);
    assert!(p_ry1w > 0.0, "武皇 3 段攻击面对 1 个守护仍剩 4 伤应视为致命威胁");

    // 7) “没有守护就不防”门控：若候选终局均无守护，必须 skipped_no_guard_option；有守护候选时才重排。
    let mut dummy_res = make_te(
        Some(0),
        10.0,
        vec![
            TopValEntry { v: 10.0, depth: 0, moves: vec![], index: Some(0) },
            TopValEntry { v: 9.0, depth: 0, moves: vec![], index: Some(1) },
        ],
    );
    let mut st_no_g = StormGuardStats::default();
    rerank_with_storm_guard(
        &s_no_ward,
        &rs,
        &reg,
        &mut dummy_res,
        1000.0,
        &tbl,
        StormGuardCfg { weight: 30.0, include_conditional: true },
        Some(&mut st_no_g),
    );
    assert_eq!(st_no_g.skipped_no_guard_option, 1, "所有候选均无守护时必须跳过防疾驰");
    assert_eq!(dummy_res.value, 10.0);

    // 有守护候选（空过=保留现有守护，不降分；此处构造手牌打守护 vs 空过）
    let mut s_play_ward = GameState::from_json(
        &json!({
            "turn": 7, "mySeat": "first",
            "me": { "health": 4, "maxResource": 5, "resource": 5, "board": [] },
            "opponent": { "heroClass": "精灵", "health": 20, "maxResource": 7, "handCount": 6, "epRemaining": 0, "sepRemaining": 0 }
        }),
        &reg,
    );
    s_play_ward.me.hand = Some(std::sync::Arc::new(vec![real_hand("10921120", &reg, &rs)]));
    s_play_ward.me.hand_count = 1;
    let play_act = crate::core::legality::enumerate_actions(&s_play_ward, &rs, &reg)
        .into_iter()
        .find(|a| a.action_type == "PLAY_CARD")
        .expect("应能打出守护随从");
    let mut r_guard = make_te(
        Some(0),
        10.0,
        vec![
            TopValEntry { v: 10.0, depth: 0, moves: vec![], index: Some(0) },
            TopValEntry { v: 9.0, depth: 1, moves: vec![play_act], index: Some(1) },
        ],
    );
    let mut st_g = StormGuardStats::default();
    rerank_with_storm_guard(
        &s_play_ward,
        &rs,
        &reg,
        &mut r_guard,
        1000.0,
        &tbl,
        StormGuardCfg { weight: 30.0, include_conditional: true },
        Some(&mut st_g),
    );
    assert_eq!(st_g.evaluated_with_guard, 1);
    assert_eq!(r_guard.index, Some(1), "存在能防住精灵疾驰斩杀的守护候选时，应优先选择架守护");
    assert_eq!(st_g.changed_decisions, 1);

    // 8) 确定性斩杀优先于防守
    let mut r_lethal = make_te(
        Some(0),
        1500.0,
        vec![
            TopValEntry { v: 1500.0, depth: 0, moves: vec![], index: Some(0) },
            TopValEntry { v: 9.0, depth: 0, moves: vec![], index: Some(1) },
        ],
    );
    let mut st_l = StormGuardStats::default();
    rerank_with_storm_guard(
        &s_play_ward,
        &rs,
        &reg,
        &mut r_lethal,
        1000.0,
        &tbl,
        StormGuardCfg { weight: 30.0, include_conditional: true },
        Some(&mut st_l),
    );
    assert_eq!(st_l.skipped_lethal, 1);
}

#[test]
fn benchmark_rejects_invalid_opener_for_both_seats() {
    use crate::core::{state::Seat, turn_engine::Side};
    let (reg, rs) = load_battle_env();
    let (_, pool) = load_rules_and_pool();
    let eval = TwoPickEvaluator::load_from_path(
        Path::new("../../data/cards/twopick-base-scores.json"),
    ).unwrap();
    let ids = vec!["10914110".to_string(); 30];
    let deck = deck_spec_from_ids("test".to_string(), 1, &ids, &pool);
    for (seat, first) in [(Seat::First, Side::Me), (Seat::Second, Side::Opponent)] {
        let mut calls = 0;
        let outcome = benchmark::play(
            &deck, &deck, [&ids, &ids], 42, seat, &eval, &rs, &reg,
            |side, _| {
                calls += 1;
                assert_eq!(side, first);
                let mut action = crate::sim::decider::end_turn_action();
                action.action_type = "INVALID".into();
                action
            },
        );
        assert_eq!(calls, 1);
        assert_eq!(outcome, benchmark::Outcome::ActionError);
    }
}

#[test]
fn reroll_policies_preserve_d1_and_sample_deterministically() {
    use super::reroll_policy::{Environment, Policy};
    let (rules, pool) = load_rules_and_pool();
    let params = exp_params(0.08);
    let eval = TwoPickEvaluator::load_from_path(Path::new("../../data/cards/twopick-base-scores.json")).unwrap();
    let model = eval::DraftModel::load_from_path(Path::new("../../data/twopick/draft-model-v2.json")).unwrap();
    let dp = RerollDpTable::build(1, &pool, &rules, &params, &eval).unwrap();
    let env = Environment { pool: &pool, rules: &rules, params: &params, eval: &eval, model: &model, base: &dp };
    assert!(env.calibrate(0..0).is_err());
    let table = env.calibrate(100..116).unwrap();
    for seed in [42, 987] {
        let original = draft::draft_full_deck_with_model(
            &pool, &rules, &params, std::slice::from_ref(&dp), &eval,
            &DraftPolicyConfig::for_mode(DraftMode::Fast), Some(&model), Some(1), seed,
        ).unwrap();
        let d1 = env.draft(Policy::D1, &table, seed).unwrap();
        assert_eq!(d1.cards, original.picked);
        assert_eq!(d1.gains.iter().map(|g| g.0).collect::<Vec<_>>(), original.reroll_rounds);
        for policy in [Policy::D3, Policy::D5] {
            let run = env.draft(policy, &table, seed).unwrap();
            let repeat = env.draft(policy, &table, seed).unwrap();
            assert_eq!(run.cards.len(), 30);
            assert_eq!(run.cards, repeat.cards);
            assert_eq!(run.gains, repeat.gains);
            assert!(run.gains.len() <= 2);
            assert!(run.gains.iter().all(|(r,g)| (1..=14).contains(r) && g.is_finite()));
            // Replay actual offers on stream zero and verify each recorded delta.
            let opening = draw_opening_offers(&pool, &rules, seed, 0).unwrap();
            let mut st = DraftState::start(&pool, &rules, &params, 1, opening[0].clone(), seed, 0).unwrap();
            let best = |st:&DraftState| {
                let scores = st.current_offers.each_ref().map(|pair| {
                    let mut ids = st.picked.clone();
                    ids.extend_from_slice(pair);
                    model.predict_scaled(&ids, 1, &eval)
                });
                (usize::from(scores[1] > scores[0]), scores[0].max(scores[1]))
            };
            for r in 1..=14 {
                for &(_, gain) in run.gains.iter().filter(|g|g.0==r) {
                    let old = best(&st).1;
                    apply_reroll(&mut st, &pool, &rules, &params, seed, 0).unwrap();
                    assert_eq!(best(&st).1 - old, gain);
                }
                let side = best(&st).0;
                apply_pick(&mut st, side, &pool, &rules, &params, seed, 0).unwrap();
            }
            assert_eq!(st.picked, run.cards);
        }
    }
}
