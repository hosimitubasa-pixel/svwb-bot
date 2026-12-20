use crate::core::deck::{apply_deck_ops, DeckCard};
use crate::core::legality::enumerate_actions;
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, PlayerState, Seat};
use crate::decide::heuristic::EvalOpts;
use crate::decide::rollout::{decide_rollout, RolloutOpts};
use crate::decide::te_leaf::TeLeafConfig;
use crate::decide::turn_ends::{enumerate_turn_ends, TurnEndsOpts};
use crate::sim::batch::{
  run_eval_matches_batch, run_pair_matches_batch, EvalMatchTask, EvalMatchesBatchRequest,
  PairMatchTask, PairMatchesBatchRequest,
};
use crate::sim::decider::{CompiledDecider, DeciderArm, DeciderSpec, RustDecider};
use crate::sim::mock_game::{build_pile, DeckSpec, MockGame, MulliganSpec, Side};
use crate::sim::rng::LcgRng;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

fn repo_path(rel: &str) -> std::path::PathBuf {
  Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)
}

fn load_ctx() -> (CardRegistry, Ruleset) {
  let mut reg = CardRegistry::load_from_paths(
    &repo_path("data/cards/sv-cards.json"),
    &repo_path("data/emblems.json"),
  )
  .expect("加载卡库失败");
  let rs = Ruleset::load_from_path(&repo_path("data/rulesets/svwb.json")).expect("加载规则集失败");
  reg.compile_fast_batches(&rs);
  (reg, rs)
}

fn load_deck(rel: &str) -> DeckSpec {
  let raw = fs::read_to_string(repo_path(rel)).expect("读取卡组失败");
  serde_json::from_str(&raw).expect("解析卡组失败")
}

#[test]
fn test_lcg_rng_and_shuffle_parity() {
  let mut rng = LcgRng::new(20260401);
  // 对齐 JS: s = (1664525 * 20260401 + 1013904223) >>> 0; s / 4294967296
  let s1: u32 = 20260401_u32.wrapping_mul(1664525).wrapping_add(1013904223);
  let r1 = rng.next_f64();
  assert!((r1 - (s1 as f64) / 4294967296.0).abs() < 1e-15);

  let mut arr = (0..40).collect::<Vec<usize>>();
  let mut rng2 = LcgRng::new(123456);
  rng2.shuffle(&mut arr);
  assert_eq!(arr.len(), 40);
  // 校验是合法置换
  let mut sorted = arr.clone();
  sorted.sort();
  assert_eq!(sorted, (0..40).collect::<Vec<_>>());
}

#[test]
fn test_starting_hand_and_mulligan_rng_isolation() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");

  let g_no_mull = MockGame::new(&d1, &d2, 42, Seat::First, 45, None, None, &rs, &reg);
  let mull = MulliganSpec {
    keep_card_ids: vec![],
    keep_names: vec![],
    max_cost: Some(2),
    rng_xor: Some(0x9e3779b9),
    ..MulliganSpec::default()
  };
  let g_with_mull = MockGame::new(&d1, &d2, 42, Seat::First, 45, Some(&mull), None, &rs, &reg);

  // 对手起手与主 RNG 应完全不受我方换牌影响
  assert_eq!(g_no_mull.hands[1].len(), g_with_mull.hands[1].len());
  for (a, b) in g_no_mull.hands[1].iter().zip(g_with_mull.hands[1].iter()) {
    assert_eq!(a.card_id, b.card_id);
  }
  assert_eq!(g_no_mull.hands[0].len(), rs.hand_start + 1);
  assert_eq!(g_with_mull.hands[0].len(), rs.hand_start + 1);
  let g_sec = MockGame::new(&d1, &d2, 42, Seat::Second, 45, None, None, &rs, &reg);
  assert_eq!(g_sec.hands[0].len(), rs.hand_start + rs.hand_second_extra + 1);
  assert_eq!(g_sec.hands[0].len(), 5);
}

#[test]
fn test_extra_pp_second_seat_refresh() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");
  let opp_cfg = crate::sim::decider::CompiledDecider::from_spec(
    &DeciderSpec {
      arm: "builtin".to_string(),
      ..DeciderSpec::default()
    },
    &HashMap::new(),
  )
  .unwrap();
  let mut opp_dec = RustDecider::new(&opp_cfg);

  let mut game = MockGame::new(
    &d1,
    &d2,
    7,
    Seat::Second,
    45,
    None,
    Some(&mut opp_dec),
    &rs,
    &reg,
  );
  // 我方后手，第1回合结束后，extraPp.available 应为 true
  assert!(game.sides[0].extra_pp.as_ref().is_some_and(|x| x.available));
  // 检查使用 extra_pp 后 resource 增加并在下回合刷新
  let xp_type = rs.extra_pp_action_type().unwrap().to_string();
  let act_xp = Action {
    action_type: std::borrow::Cow::Owned(xp_type),
    ..Action::default()
  };
  let r = game.do_me_action(&act_xp, Some(&mut opp_dec), &rs, &reg);
  assert!(r.ok);
  assert_eq!(game.sides[0].resource, 2);

  // 推进到第6回合时检查 extra_pp 次数刷新逻辑
  for _ in 0..5 {
    if game.is_over() {
      break;
    }
    let end_r = game.do_me_action(
      &Action {
        action_type: std::borrow::Cow::Borrowed("END_TURN"),
        ..Action::default()
      },
      Some(&mut opp_dec),
      &rs,
      &reg,
    );
    assert!(end_r.ok);
  }
  if !game.is_over() && game.turn_by_side[0] >= 6 {
    assert!(game.sides[0].extra_pp.as_ref().is_some_and(|x| x.available));
  }
}

#[test]
fn test_apply_deck_ops_variants() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let mut pile: Vec<DeckCard> = build_pile(&d1, &reg);
  assert_eq!(pile.len(), 40);
  let player = PlayerState::default();

  // dedupeDeck 应去重所有重复 card_id
  let ops_dedupe = [json!({ "op": "dedupeDeck", "to": "selfDeck" })];
  let empty_spent = HashSet::new();
  apply_deck_ops(
    &mut pile,
    &ops_dedupe,
    &rs,
    &reg,
    Some(&player),
    None,
    None,
    &empty_spent,
    None,
    None,
    None,
  );
  let mut seen = std::collections::HashSet::new();
  for c in &pile {
    assert!(seen.insert(c.card_id.clone()));
  }
  assert!(!pile.is_empty() && pile.len() < 40);

  // deckBuff 应增益牌库中随从攻防
  let first_atk = pile
    .iter()
    .find(|c| c.is_follower(&rs))
    .map(|c| c.attack)
    .unwrap();
  let ops_buff = [json!({ "op": "deckBuff", "to": "selfDeckFollowerAll", "deltaAttack": 2, "deltaHealth": 1 })];
  apply_deck_ops(
    &mut pile,
    &ops_buff,
    &rs,
    &reg,
    Some(&player),
    None,
    None,
    &empty_spent,
    None,
    None,
    None,
  );
  let after_atk = pile
    .iter()
    .find(|c| c.is_follower(&rs))
    .map(|c| c.attack)
    .unwrap();
  assert_eq!(after_atk, first_atk + 2);
}

#[test]
fn test_full_game_simulation_and_parallel_batches() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");

  let eval_req = EvalMatchesBatchRequest {
    capture_decisions: false,
    my_deck: d1.clone(),
    my_decider: DeciderSpec {
      arm: "heurTuned".to_string(),
      eval_opts: EvalOpts::default(),
      ..DeciderSpec::default()
    },
    opp_decks: vec![d2.clone()],
    opp_deciders: vec![DeciderSpec {
      arm: "heurTuned".to_string(),
      eval_opts: EvalOpts::default(),
      ..DeciderSpec::default()
    }],
    opp_mulligans: None,
    mulligan: None,
    max_turns: 45,
    collect_cards: true,
    tasks: (0..4)
      .map(|i| EvalMatchTask {
        game_idx: i,
        opp_index: 0,
        opp_id: Some("opp-0".to_string()),
        seed: 20260401 + (i as u32),
        seat: if i % 2 == 0 {
          "first".to_string()
        } else {
          "second".to_string()
        },
      })
      .collect(),
  };

  let res = run_eval_matches_batch(&eval_req, &rs, &reg, &HashMap::new()).unwrap();
  assert_eq!(res.len(), 4);
  for r in &res {
    assert_eq!(r.rejects, 0);
    assert_eq!(r.decider_errors, 0);
    assert!(!r.opening_ids.is_empty());
    assert!(r.winner == "me" || r.winner == "opponent" || r.winner == "draw");
  }

  // A generated 30-card draft must be playable without a deck conversion step.
  let draft_deck = |cls: usize| -> DeckSpec {
    let raw = crate::allstar::draft(serde_json::json!({"seed":37,"class":cls}).to_string()).unwrap();
    let mut v = serde_json::from_str::<serde_json::Value>(&raw).unwrap();
    serde_json::from_value(v["deck"].take()).unwrap()
  };
  let mut draft_req = eval_req.clone();
  draft_req.tasks.truncate(1);
  for cls in 1..=7 {
    draft_req.my_deck = draft_deck(cls);
    draft_req.opp_decks = vec![draft_deck(cls % 7 + 1)];
    let matches = run_eval_matches_batch(&draft_req, &rs, &reg, &HashMap::new()).unwrap();
    assert_eq!(
      (matches[0].rejects, matches[0].decider_errors),
      (0, 0),
      "class {cls}"
    );
  }

  let mut traced_req = eval_req.clone();
  traced_req.capture_decisions = true;
  let traced = run_eval_matches_batch(&traced_req, &rs, &reg, &HashMap::new()).unwrap();
  for (plain, game) in res.iter().zip(&traced) {
    assert!(plain.decisions.is_none());
    assert_eq!((&plain.winner, plain.hp_diff, plain.turns), (&game.winner, game.hp_diff, game.turns));
    let steps = game.decisions.as_ref().unwrap();
    assert_eq!(steps[0]["side"], if game.seat == "first" { "me" } else { "opponent" });
    for d in steps {
      assert_eq!(d["ok"], true);
      assert!(d["legal"].as_array().unwrap().contains(&d["chosen"]));
      assert_eq!(d["before"]["hand"].as_array().unwrap().len() as u64, d["before"]["actor"]["handCount"].as_u64().unwrap());
      assert!(d["before"]["foe"].get("hand").is_none());
    }
  }

  let pair_req = PairMatchesBatchRequest {
    roster_decks: vec![d1, d2],
    a_deciders: vec![
      DeciderSpec {
        arm: "te".to_string(),
        te_opts: TurnEndsOpts {
          node_cap: 1500,
          ..TurnEndsOpts::default()
        },
        ..DeciderSpec::default()
      },
      DeciderSpec {
        arm: "heurTuned".to_string(),
        ..DeciderSpec::default()
      },
    ],
    b_deciders: vec![
      DeciderSpec {
        arm: "heurTuned".to_string(),
        ..DeciderSpec::default()
      },
      DeciderSpec {
        arm: "builtin".to_string(),
        ..DeciderSpec::default()
      },
    ],
    roster_mulligans: None,
    max_turns: 45,
    tasks: vec![PairMatchTask {
      match_idx: 0,
      a_idx: 0,
      b_idx: 1,
      seed: 99,
      seat: "first".to_string(),
    }],
  };
  let pair_res = run_pair_matches_batch(&pair_req, &rs, &reg, &HashMap::new()).unwrap();
  assert_eq!(pair_res.len(), 1);
  assert_eq!(pair_res[0].rejects, 0);
  assert_eq!(pair_res[0].decider_errors, 0);
}

#[test]
fn test_seat_specific_mulligan_first_second_rules() {
  use crate::core::state::HandCard;
  use crate::sim::mock_game::MulliganRule;
  let mull = MulliganSpec {
    first: Some(MulliganRule {
      keep_card_ids: vec!["111".to_string()],
      keep_names: vec![],
      max_cost: Some(1),
    }),
    second: Some(MulliganRule {
      keep_card_ids: vec!["222".to_string()],
      keep_names: vec![],
      max_cost: Some(3),
    }),
    ..MulliganSpec::default()
  };
  let hc1 = HandCard {
    card_id: std::sync::Arc::from("111"),
    cost: 4,
    ..HandCard::default()
  };
  let hc2 = HandCard {
    card_id: std::sync::Arc::from("222"),
    cost: 5,
    ..HandCard::default()
  };
  let hc3 = HandCard {
    card_id: std::sync::Arc::from("333"),
    cost: 2,
    ..HandCard::default()
  };
  assert!(mull.keep_for_seat(&hc1, Seat::First));
  assert!(!mull.keep_for_seat(&hc1, Seat::Second));
  assert!(!mull.keep_for_seat(&hc2, Seat::First));
  assert!(mull.keep_for_seat(&hc2, Seat::Second));
  assert!(!mull.keep_for_seat(&hc3, Seat::First));
  assert!(mull.keep_for_seat(&hc3, Seat::Second));
}

#[test]
fn test_11014120_anomaly_summon_deck_from_top_and_super_evolve() {
  let (reg, rs) = load_ctx();
  let deck_spec = load_deck("data/decks/zzzzz-meta-精灵-异形连击妖.json");

  let mut g = MockGame::new(&deck_spec, &deck_spec, 12345, Seat::First, 45, None, None, &rs, &reg);
  let anomaly_idx = *reg.by_id.get("11014120").expect("11014120") as usize;
  let anomaly_dc = DeckCard::from_static(&reg.cards[anomaly_idx]);
  g.hands[0] = vec![std::sync::Arc::new(anomaly_dc.to_hand_card(&rs))];
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.turn_by_side[0] = 7;
  g.sides[0].sep_remaining = 2;
  g.sides[0].super_evolve_unlocked = true;
  g.sides[0].board_mut().clear();

  // 牌库顶依次放：1张精灵随从(10612120 咆哮狼人), 1张中立护符(10503210 大游戏世界), 2张精灵随从(10911110 发芽组员, 10612120)
  g.piles[0].clear();
  for id in ["10612120", "10503210", "10911110", "10612120"] {
    let idx = *reg.by_id.get(id).unwrap() as usize;
    g.piles[0].push(DeckCard::from_static(&reg.cards[idx]));
  }

  // 打出异形：顶1狼人直接上场，顶2大游戏世界进手牌
  let play_act = Action {
    action_type: std::borrow::Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    ..Action::default()
  };
  let r1 = g.do_me_action(&play_act, None, &rs, &reg);
  assert!(r1.ok, "play 11014120 failed: {:?}", r1.note);
  assert_eq!(g.sides[0].board.len(), 2, "异形本体 + 顶1狼人应在场");
  assert_eq!(g.sides[0].board[1].card_id.as_ref(), "10612120");
  assert_eq!(g.hands[0].len(), 1, "大游戏世界(非精灵随从)应留在手牌");
  assert_eq!(g.hands[0][0].card_id.as_ref(), "10503210");

  // 超进化异形：再抽2张(发芽组员+狼人)全部作为精灵随从直接上场
  let sevo_act = Action {
    action_type: std::borrow::Cow::Borrowed("EVOLVE"),
    attacker_index: Some(0),
    mode: Some(std::borrow::Cow::Borrowed("super")),
    ..Action::default()
  };
  let r2 = g.do_me_action(&sevo_act, None, &rs, &reg);
  assert!(r2.ok, "super evolve 11014120 failed: {:?}", r2.note);
  assert_eq!(g.sides[0].board.len(), 4, "超进化后应再拉出2只精灵随从");
  assert!(g.piles[0].is_empty(), "牌库顶4张应全被消耗");
  assert_eq!(g.hands[0].len(), 1, "手牌不应多出随从");
}

#[test]
fn test_evidence_amulet_stack_rulings_11003210() {
  let (reg, rs) = load_ctx();
  let deck_spec = load_deck("data/decks/zzzzz-meta-精灵-异形连击妖.json");
  let hand_of = |id: &str| {
    let idx = *reg.by_id.get(id).unwrap_or_else(|| panic!("卡库里没有 {}", id)) as usize;
    std::sync::Arc::new(DeckCard::from_static(&reg.cards[idx]).to_hand_card(&rs))
  };

  // ── 裁定 A：证据减到 0 是「被破坏」而不是「消失」⇒ 自指的【消失时】不发动（不回血）。
  let mut g = MockGame::new(&deck_spec, &deck_spec, 777, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[0].amulets_mut().clear();
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.hands[0] = vec![hand_of("11003210")];
  let play = Action {
    action_type: std::borrow::Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    ..Action::default()
  };
  let r1 = g.do_me_action(&play, None, &rs, &reg);
  assert!(r1.ok, "打出 11003210 失败: {:?}", r1.note);
  assert_eq!(g.sides[0].amulets.len(), 1, "证据护符占 1 格");
  assert_eq!(g.sides[0].amulets[0].stack, Some(1), "入场即 stack=1");

  g.sides[0].health = 15;
  let activate = Action {
    action_type: std::borrow::Cow::Borrowed("ACTIVATE"),
    amulet_index: Some(0),
    ..Action::default()
  };
  let r2 = g.do_me_action(&activate, None, &rs, &reg);
  assert!(r2.ok, "启动 11003210 失败: {:?}", r2.note);
  assert_eq!(g.sides[0].amulets.len(), 0, "证据归 0 后护符离场");
  assert_eq!(
    g.sides[0].health, 15,
    "证据归 0 属破坏而非消失，自指的【消失时】不应回血"
  );

  // ── 裁定 B：场上是 11003210 时打出 90001210（异名接管栏位）⇒ 旧卡【消失时】发动。
  let mut g2 = MockGame::new(&deck_spec, &deck_spec, 778, Seat::First, 45, None, None, &rs, &reg);
  g2.sides[0].board_mut().clear();
  g2.sides[0].amulets_mut().clear();
  g2.sides[0].resource = 10;
  g2.sides[0].max_resource = 10;
  g2.hands[0] = vec![hand_of("11003210")];
  let r3 = g2.do_me_action(&play, None, &rs, &reg);
  assert!(r3.ok, "打出 11003210 失败: {:?}", r3.note);
  g2.sides[0].health = 15;

  g2.hands[0] = vec![hand_of("90001210")];
  let r4 = g2.do_me_action(&play, None, &rs, &reg);
  assert!(r4.ok, "打出 90001210 失败: {:?}", r4.note);
  assert_eq!(g2.sides[0].amulets.len(), 1, "异名证据接管同一栏位");
  assert_eq!(g2.sides[0].amulets[0].card_id.as_ref(), "90001210");
  assert_eq!(g2.sides[0].amulets[0].stack, Some(2), "层数 1 + 1 = 2");
  assert_eq!(
    g2.sides[0].health, 17,
    "旧卡离场（消失）⇒ 11003210 的【消失时】回复主战者 2 点"
  );
}

#[test]
fn test_shuffle_remaining_piles_and_clone_crn() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");
  let base = MockGame::new(&d1, &d2, 20260401, Seat::First, 45, None, None, &rs, &reg);

  let orig_me: Vec<String> = base.piles[0].iter().map(|c| c.card_id.to_string()).collect();
  let orig_opp: Vec<String> = base.piles[1].iter().map(|c| c.card_id.to_string()).collect();
  assert!(orig_me.len() > 20 && orig_opp.len() > 20);

  let mut g1 = base.clone();
  g1.shuffle_remaining_piles(101);
  let mut g2 = base.clone();
  g2.shuffle_remaining_piles(202);
  let mut g3 = base.clone();
  g3.shuffle_remaining_piles(101);

  let me1: Vec<String> = g1.piles[0].iter().map(|c| c.card_id.to_string()).collect();
  let me2: Vec<String> = g2.piles[0].iter().map(|c| c.card_id.to_string()).collect();
  let me3: Vec<String> = g3.piles[0].iter().map(|c| c.card_id.to_string()).collect();
  let opp1: Vec<String> = g1.piles[1].iter().map(|c| c.card_id.to_string()).collect();
  let opp2: Vec<String> = g2.piles[1].iter().map(|c| c.card_id.to_string()).collect();

  assert_eq!(me1, me3, "同 seed CRN 应逐位一致");
  assert_ne!(me1, orig_me, "洗牌后必须改变原剩余牌库顺序");
  assert_ne!(me1, me2, "不同 seed 必须产出不同我方牌库顺序");
  assert_ne!(opp1, opp2, "不同 seed 必须产出不同敌方牌库顺序");

  let mut s_orig = orig_me.clone();
  let mut s_me1 = me1.clone();
  s_orig.sort();
  s_me1.sort();
  assert_eq!(s_orig, s_me1, "洗牌后牌库多集必须完全守恒");
  assert_eq!(
    base.piles[0].iter().map(|c| c.card_id.to_string()).collect::<Vec<_>>(),
    orig_me,
    "clone 分支洗牌绝不污染原局面"
  );
}

#[test]
fn test_lose_last_words_10951120_and_10941110() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");

  // Part A: 10951120 幽冥中尉（死亡只复活1次，召唤体 no_last_words=true 且失去谢幕曲）
  let mut g = MockGame::new(&d1, &d2, 777, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.hands[0].clear();
  g.sides[0].hand_count = 0;

  let ghost_idx = *reg.by_id.get("10951120").unwrap() as usize;
  let ghost_hc = DeckCard::from_static(&reg.cards[ghost_idx]).to_hand_card(&rs);
  let mut ghost_u = crate::core::step_engine::build_unit_from_card(
    &ghost_hc,
    &rs,
    &reg,
    "test-ghost",
    true,
    Some(&g.sides[0]),
  );
  ghost_u.can_attack = true;
  ghost_u.summoned_this_turn = Some(false);
  g.sides[0].board_mut().push(ghost_u);

  let big_idx = *reg.by_id.get("10754120").unwrap_or_else(|| reg.by_id.get("10954110").unwrap()) as usize;
  for i in 0..2 {
    let mut foe_u = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(&reg.cards[big_idx]).to_hand_card(&rs),
      &rs,
      &reg,
      format!("foe-big-{}", i),
      false,
      Some(&g.sides[1]),
    );
    foe_u.attack = 5;
    foe_u.health = 5;
    foe_u.max_health = 5;
    g.sides[1].board_mut().push(foe_u);
  }

  let atk1 = Action {
    action_type: std::borrow::Cow::Borrowed("ATTACK"),
    attacker_index: Some(0),
    target_kind: Some(std::borrow::Cow::Borrowed("UNIT")),
    target_index: Some(0),
    ..Action::default()
  };
  let r1 = g.do_me_action(&atk1, None, &rs, &reg);
  assert!(r1.ok, "1st attack failed: {:?}", r1.note);
  assert_eq!(g.sides[0].board.len(), 1, "幽冥中尉第1次阵亡后应复活1只");
  let spawned = &g.sides[0].board[0];
  assert_eq!(spawned.card_id.as_ref(), "10951120");
  assert_eq!(spawned.attack, 2, "复活体应为 2/1");
  assert!(spawned.no_last_words, "复活体必须带 no_last_words 标记");
  assert!(
    !spawned.keywords.iter().any(|k| k == "谢幕曲"),
    "复活体关键词不得含谢幕曲"
  );
  assert!(spawned.can_attack, "复活体应带突进当回合可攻");

  let atk2 = Action {
    action_type: std::borrow::Cow::Borrowed("ATTACK"),
    attacker_index: Some(0),
    target_kind: Some(std::borrow::Cow::Borrowed("UNIT")),
    target_index: Some(1),
    ..Action::default()
  };
  let r2 = g.do_me_action(&atk2, None, &rs, &reg);
  assert!(r2.ok, "2nd attack failed: {:?}", r2.note);
  assert_eq!(g.sides[0].board.len(), 0, "第2次阵亡后不得再无限复活");

  // Part B: 10941110 碎裂的盗匪（阵亡回手后失去谢幕曲，但保留入场曲条件疾驰）
  let mut g2 = MockGame::new(&d1, &d2, 778, Seat::First, 45, None, None, &rs, &reg);
  g2.sides[0].board_mut().clear();
  g2.sides[1].board_mut().clear();
  g2.hands[0].clear();
  g2.sides[0].hand_count = 0;
  g2.sides[0].resource = 10;
  g2.sides[0].max_resource = 10;
  g2.sides[0].cold_mut().attacked_leader_last_turn = true;

  let brig_idx = *reg.by_id.get("10941110").unwrap() as usize;
  let brig_hc = DeckCard::from_static(&reg.cards[brig_idx]).to_hand_card(&rs);
  let mut brig_u = crate::core::step_engine::build_unit_from_card(
    &brig_hc,
    &rs,
    &reg,
    "test-brig",
    true,
    Some(&g2.sides[0]),
  );
  brig_u.can_attack = true;
  brig_u.summoned_this_turn = Some(false);
  g2.sides[0].board_mut().push(brig_u);

  let mut foe2 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(&reg.cards[big_idx]).to_hand_card(&rs),
    &rs,
    &reg,
    "foe-big-b",
    false,
    Some(&g2.sides[1]),
  );
  foe2.attack = 5;
  foe2.health = 5;
  foe2.max_health = 5;
  g2.sides[1].board_mut().push(foe2);

  assert!(g2.do_me_action(&atk1, None, &rs, &reg).ok);
  assert_eq!(g2.hands[0].len(), 1, "首次阵亡应加入 1 张碎裂的盗匪到手牌");
  assert!(g2.hands[0][0].no_last_words, "回手复制体必须 no_last_words=true");
  assert!(
    !g2.hands[0][0].keywords.iter().any(|k| k == "谢幕曲"),
    "回手复制体关键词不得含谢幕曲"
  );

  let play_brig = Action {
    action_type: std::borrow::Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    ..Action::default()
  };
  assert!(g2.do_me_action(&play_brig, None, &rs, &reg).ok);
  assert_eq!(g2.sides[0].board.len(), 1);
  assert!(g2.sides[0].board[0].no_last_words);
  assert!(
    g2.sides[0].board[0].can_attack,
    "保留入场曲条件疾驰：上回合打脸后复制体打下仍可立即攻击"
  );
  assert!(g2.do_me_action(&atk1, None, &rs, &reg).ok);
  assert_eq!(g2.hands[0].len(), 0, "回手复制体阵亡后不得再次回手无限循环");
}

#[test]
fn test_te_decider_uses_per_first_cap_when_non_exact() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");
  let mut g = MockGame::new(&d1, &d2, 20264247, Seat::Second, 45, None, None, &rs, &reg);
  g.sides[0].resource = 7;
  g.sides[0].max_resource = 7;
  g.turn_by_side[0] = 7;
  g.sides[0].health = 10;

  let u_idx = *reg.by_id.get("10724120").unwrap_or_else(|| reg.by_id.get("10754110").unwrap()) as usize;
  for k in 0..3 {
    let mut mu = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(&reg.cards[u_idx]).to_hand_card(&rs),
      &rs,
      &reg,
      format!("mu-{}", k),
      true,
      Some(&g.sides[0]),
    );
    mu.attack = 4;
    mu.health = 5;
    mu.can_attack = true;
    mu.summoned_this_turn = Some(false);
    g.sides[0].board_mut().push(mu);

    let mut fu = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(&reg.cards[u_idx]).to_hand_card(&rs),
      &rs,
      &reg,
      format!("fu-{}", k),
      false,
      Some(&g.sides[1]),
    );
    fu.attack = 5;
    fu.health = 5;
    g.sides[1].board_mut().push(fu);
  }

  let st = g.project_state(Side::Me, &rs);
  let cfg = CompiledDecider {
    arm: DeciderArm::Te,
    eval_opts: EvalOpts::default(),
    model: None,
    lambda: 0.0,
    te_config: TeLeafConfig::default(),
    te_opts: TurnEndsOpts {
      node_cap: 120,
      per_first_cap: 10,
      ..TurnEndsOpts::default()
    },
    rollout_opts: RolloutOpts::default(),
    use_turn_cache: false,
  };
  let te_res = enumerate_turn_ends(
    &st,
    &rs,
    &reg,
    &cfg.eval_opts,
    None,
    0.0,
    &cfg.te_config,
    &cfg.te_opts,
    None,
  );
  assert!(!te_res.exact, "测试场面应触发 node_cap 截断使 exact=false");
  assert!(te_res.index.is_some());

  let mut dec = RustDecider::new(&cfg);
  let picked = dec.decide(&st, &rs, &reg);
  assert_ne!(
    picked.action_type.as_ref(),
    "END_TURN",
    "开启 per_first_cap 时即便 exact=false 也应采用 turn_ends 最优动作而非丢弃"
  );

  // 同时验证 decide_rollout 在敌场总攻 >= 我方血量且存在动作时绝不选 END_TURN 挂机
  let ro = decide_rollout(
    &st,
    &rs,
    &reg,
    &cfg.eval_opts,
    None,
    0.0,
    &cfg.rollout_opts,
  );
  assert_ne!(
    ro.action.as_ref().map(|a| a.action_type.as_ref()),
    Some("END_TURN"),
    "面临敌方场攻致死威胁且有可操作动作时 decide_rollout 不得挂机 END_TURN"
  );
  let _ = enumerate_actions(&st, &rs, &reg);
}

#[test]
fn test_undead_return_deterministic_order() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::CemeteryEntry;
  let (reg, rs) = load_ctx();
  let deck_spec = load_deck("data/decks/svwb-梦魇-13.json");

  let two_cost_ids = ["10951120", "11054120", "11051110"];
  let two_cost_followers: Vec<_> = two_cost_ids
    .iter()
    .map(|id| {
      let idx = *reg.by_id.get(*id).expect("missing 2-cost follower") as usize;
      &reg.cards[idx]
    })
    .collect();

  // 1) MockGame 使用 10954110 (count=3) 验证3个同费随从复活顺序 20 次完全稳定
  let resurrect_idx = *reg.by_id.get("10954110").expect("10954110") as usize;
  let resurrect_dc = DeckCard::from_static(&reg.cards[resurrect_idx]);
  // 2) apply_action_locally 使用 10551120 (count=1) + 我方 11032120 风暴支配者(onUnitEnter 巨像 -> 敌方随从打 3)
  let single_res_idx = *reg.by_id.get("10551120").expect("10551120") as usize;
  let single_res_dc = DeckCard::from_static(&reg.cards[single_res_idx]);
  let storm_idx = *reg.by_id.get("11032120").expect("11032120") as usize;
  let target_idx = *reg.by_id.get("10951120").expect("10951120") as usize;

  let mut mg_orders = Vec::new();
  let mut sim_foe_hps = Vec::new();
  for _ in 0..20 {
    let mut g = MockGame::new(&deck_spec, &deck_spec, 777, Seat::First, 45, None, None, &rs, &reg);
    g.hands[0] = vec![
      std::sync::Arc::new(resurrect_dc.to_hand_card(&rs)),
      std::sync::Arc::new(single_res_dc.to_hand_card(&rs)),
    ];
    g.sides[0].resource = 10;
    g.sides[0].max_resource = 10;
    g.sides[0].board_mut().clear();
    g.sides[1].board_mut().clear();
    g.destroyed[0].clear();
    g.sides[0].cemetery_entries_mut().clear();
    for (idx, sc) in two_cost_followers.iter().enumerate() {
      let entry = CemeteryEntry {
        card_id: sc.id_str.clone(),
        name: sc.name.clone(),
        cost: sc.cost,
        attack: sc.atk,
        max_health: sc.life,
        tribe: if idx == 0 { vec!["巨像".to_string()] } else { Vec::new() },
      };
      g.destroyed[0].push(entry.clone());
      g.sides[0].cemetery_entries_mut().push(entry);
    }

    let mut st_before = g.project_state(Side::Me, &rs);
    let storm_unit = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(&reg.cards[storm_idx]).to_hand_card(&rs),
      &rs,
      &reg,
      "storm-0".to_string(),
      false,
      Some(&st_before.me),
    );
    st_before.me.board_mut().push(storm_unit);
    let mut foe_unit = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(&reg.cards[target_idx]).to_hand_card(&rs),
      &rs,
      &reg,
      "foe-0".to_string(),
      false,
      Some(&st_before.opponent),
    );
    foe_unit.attack = 1;
    foe_unit.health = 5;
    foe_unit.max_health = 5;
    std::sync::Arc::make_mut(&mut st_before.opponent)
      .board_mut()
      .push(foe_unit);

    let act_sim = Action {
      action_type: std::borrow::Cow::Borrowed("PLAY_CARD"),
      hand_index: Some(1),
      ..Action::default()
    };
    let st_after = apply_action_locally(&st_before, &act_sim, &rs, &reg);
    sim_foe_hps.push(st_after.opponent.board[0].health);

    let act_mg = Action {
      action_type: std::borrow::Cow::Borrowed("PLAY_CARD"),
      hand_index: Some(0),
      ..Action::default()
    };
    let r = g.do_me_action(&act_mg, None, &rs, &reg);
    assert!(r.ok, "play 10954110 failed: {:?}", r.note);
    assert_eq!(g.sides[0].board.len(), 4);
    mg_orders.push(
      g.sides[0].board[1..4]
        .iter()
        .map(|u| u.card_id.to_string())
        .collect::<Vec<_>>(),
    );
  }

  let expected: Vec<String> = two_cost_ids.iter().map(|s| (*s).to_string()).collect();
  for i in 0..20 {
    assert_eq!(mg_orders[i], expected, "MockGame 亡者召还3名顺序应严格保持首次入墓顺序");
    assert_eq!(sim_foe_hps[i], 2, "apply_action_locally 亡者召还1名应始终命中首次入墓巨像触发打3");
  }
}

#[test]
fn test_eval_batch_with_opp_mulligans() {
  let (reg, rs) = load_ctx();
  let d1 = load_deck("data/decks/svwb-tour-01.json");
  let d2 = load_deck("data/decks/svwb-tour-02.json");

  let opp_mull = MulliganSpec {
    keep_card_ids: vec![],
    keep_names: vec![],
    max_cost: Some(2),
    rng_xor: Some(0x9e3779b9),
    ..MulliganSpec::default()
  };
  let base_req = EvalMatchesBatchRequest {
    capture_decisions: false,
    my_deck: d1.clone(),
    my_decider: DeciderSpec {
      arm: "heurTuned".to_string(),
      eval_opts: EvalOpts::default(),
      ..DeciderSpec::default()
    },
    opp_decks: vec![d2.clone()],
    opp_deciders: vec![DeciderSpec {
      arm: "heurTuned".to_string(),
      eval_opts: EvalOpts::default(),
      ..DeciderSpec::default()
    }],
    opp_mulligans: Some(vec![Some(opp_mull)]),
    mulligan: None,
    max_turns: 45,
    collect_cards: false,
    tasks: (0..4)
      .map(|i| EvalMatchTask {
        game_idx: i,
        opp_index: 0,
        opp_id: Some("opp-0".to_string()),
        seed: 20265201 + (i as u32),
        seat: if i % 2 == 0 {
          "first".to_string()
        } else {
          "second".to_string()
        },
      })
      .collect(),
  };

  let res = run_eval_matches_batch(&base_req, &rs, &reg, &HashMap::new()).unwrap();
  assert_eq!(res.len(), 4);
  for r in &res {
    assert_eq!(r.rejects, 0);
    assert_eq!(r.decider_errors, 0);
    assert!(r.winner == "me" || r.winner == "opponent" || r.winner == "draw");
  }
}

#[test]
fn combo_replacement_and_evolve_targets_match_full_game() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::{grant_flags, CardType, Unit};
  use std::sync::Arc;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  let unit = |id: &str, n: usize| {
    Unit::from_json(
      &json!({
        "uid": format!("u{n}"), "cardId": id, "type":"follower",
        "attack":1, "health":10, "maxHealth":10, "summonedThisTurn":true
      }),
      CardType::Follower,
      &reg,
    )
    .unwrap()
  };
  let mut game = MockGame::new(&deck, &deck, 1, Seat::First, 45, None, None, &rs, &reg);
  game.turn_by_side[0] = 7;
  game.sides[0].resource = 10;
  game.sides[0].max_resource = 10;
  game.sides[0].ep_remaining = 2;
  game.sides[0].sep_remaining = 2;
  game.sides[0].super_evolve_unlocked = true;
  game.sides[0].board = Arc::new(vec![
    unit("10913110", 0),
    unit("10911110", 1),
    unit("10911110", 2),
  ]);
  game.sides[1].board = Arc::new(vec![unit("10911110", 3), unit("10911110", 4)]);
  for id in ["10914110", "10211120"] {
    for combo in [1, 2, 3] {
      let mut g = game.clone();
      g.hands[0] = vec![Arc::new(
        DeckCard::from_static(&reg.cards[reg.by_id[id] as usize]).to_hand_card(&rs),
      )];
      crate::core::dynamic::add_counter(&mut g.sides[0], "combo", combo);
      let st = g.project_state(Side::Me, &rs);
      let plays: Vec<_> = enumerate_actions(&st, &rs, &reg)
        .into_iter()
        .filter(|a| a.action_type == "PLAY_CARD")
        .collect();
      assert_eq!(plays.len(), if combo < 2 { 2 } else { 1 });
      let act = &plays[0];
      assert_eq!(act.target_index, if combo < 2 { Some(0) } else { None });
      let next = apply_action_locally(&st, act, &rs, &reg);
      assert!(g.do_me_action(act, None, &rs, &reg).ok);
      for board in [&next.opponent.board, &g.sides[1].board] {
        assert_eq!(board[0].health, 6);
        assert_eq!(board[1].health, if combo < 2 { 10 } else { 6 });
      }
    }
  }
  let st = game.project_state(Side::Me, &rs);
  let evolutions: Vec<_> = enumerate_actions(&st, &rs, &reg)
    .into_iter()
    .filter(|a| a.action_type == "EVOLVE" && a.attacker_index == Some(0))
    .collect();
  assert_eq!(evolutions.len(), 4);
  for act in evolutions {
    let i = act.target_index.unwrap();
    assert_ne!(i, 0);
    let mut g = game.clone();
    assert!(g.do_me_action(&act, None, &rs, &reg).ok);
    let next = apply_action_locally(&st, &act, &rs, &reg);
    for board in [&next.me.board, &g.sides[0].board] {
      assert_eq!((board[i].attack, board[i].health), (2, 11));
      assert!(board[i].can_attack && board[i].grants & grant_flags::RUSH != 0);
      assert_eq!(board[3 - i].attack, 1);
    }
  }
}

#[test]
fn summoned_followers_get_printed_tribe_before_enter_effects() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::grant_flags;
  use std::sync::Arc;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  for (id, count, attack, mask) in [
    ("10773110", 2, 1, grant_flags::RUSH),
    ("10824120", 3, 3, grant_flags::RUSH),
    ("10122130", 1, 1, grant_flags::RUSH),
    ("10123140", 4, 3, grant_flags::RUSH | grant_flags::GUARD),
    ("10852110", 3, 1, grant_flags::RUSH | grant_flags::DRAIN),
  ] {
    let mut g = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
    let card = &reg.cards[reg.by_id[id] as usize];
    g.hands[0] = vec![Arc::new(DeckCard::from_static(card).to_hand_card(&rs))];
    g.sides[0].resource = 10;
    g.sides[0].max_resource = 10;
    let st = g.project_state(Side::Me, &rs);
    let play = enumerate_actions(&st, &rs, &reg)
      .into_iter()
      .find(|a| a.action_type == "PLAY_CARD")
      .unwrap();
    let next = apply_action_locally(&st, &play, &rs, &reg);
    assert!(g.do_me_action(&play, None, &rs, &reg).ok);
    for board in [&next.me.board, &g.sides[0].board] {
      assert_eq!(board.len(), count + 1, "{id}");
      assert_eq!(board[1].attack, attack, "{id}");
      if id == "10824120" {
        assert_eq!(board[0].attack, card.atk + 3);
      }
      for u in &board[1..] {
        assert_eq!(u.grants & mask, mask, "{id}");
        assert!(u.can_attack, "{id}");
        assert_eq!(*u.tribe, reg.get_by_id(&u.card_id).unwrap().tribe, "{id}");
      }
    }
  }
}

#[test]
fn end_turn_hand_discount_checks_own_combo_before_reset() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  let card = DeckCard::from_static(&reg.cards[reg.by_id["10913310"] as usize]).to_hand_card(&rs);
  for (combo, expected) in [(2, 4), (3, 3), (4, 3)] {
    let mut g = MockGame::new(&deck, &deck, 1, Seat::First, 45, None, None, &rs, &reg);
    for hand in &mut g.hands {
      *hand = vec![std::sync::Arc::new(card.clone())];
    }
    crate::core::dynamic::add_counter(&mut g.sides[0], "combo", combo);
    assert!(g.apply_to_side(Side::Me, &super::decider::end_turn_action(), &rs, &reg).ok);
    assert_eq!(g.hands[0][0].cost, expected);
    assert_eq!(g.hands[1][0].cost, 4);
  }
}

#[test]
fn reviewed_cards_normal_and_enhanced() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::{grant_flags as flags, CardType, Unit};
  use std::sync::Arc;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  let unit = || {
    Unit::from_json(
      &json!({"cardId":"10911110","type":"follower","attack":1,
    "health":20,"maxHealth":20,"uid":"test"}),
      CardType::Follower,
      &reg,
    )
    .unwrap()
  };
  for (id, cost) in [
    ("10522310", 4),
    ("10523310", 5),
    ("10551110", 6),
    ("10571110", 7),
    ("10621310", 7),
    ("10921310", 6),
    ("10932110", 8),
    ("10952310", 4),
    ("11031310", 8),
    ("11041120", 7),
    ("11061120", 0),
    ("11061310", 0),
    ("90021340", 0),
    ("10521120", 0),
  ] {
    for &high in if matches!(id, "11061120" | "11061310" | "90021340") {
      &[false][..]
    } else {
      &[false, true][..]
    } {
      let mut g = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
      let card = reg.get_by_id(id).unwrap();
      let hand =
        |key: &str| Arc::new(DeckCard::from_static(reg.get_by_id(key).unwrap()).to_hand_card(&rs));
      g.hands[0] = vec![hand(id)];
      if id == "10521120" {
        g.hands[0].push(hand("10522310"));
        if high {
          g.hands[0].push(hand("10523310"));
        }
      }
      if matches!(id, "11061310" | "90021340") {
        g.sides[0].board = Arc::new(vec![unit()]);
      }
      g.sides[1].board = Arc::new(vec![unit()]);
      g.sides[0].resource = if high && cost > 0 { cost } else { card.cost };
      g.sides[0].max_resource = 10;
      let before = g.project_state(Side::Me, &rs);
      let action = enumerate_actions(&before, &rs, &reg)
        .into_iter()
        .find(|a| a.action_type == "PLAY_CARD")
        .unwrap();
      let next = apply_action_locally(&before, &action, &rs, &reg);
      assert!(g.do_me_action(&action, None, &rs, &reg).ok);
      let after = g.project_state(Side::Me, &rs);
      if id == "11061120" {
        for hit in 1..=2 {
          let st = g.project_state(Side::Me, &rs);
          let atk = enumerate_actions(&st, &rs, &reg)
            .into_iter()
            .find(|a| a.action_type == "ATTACK")
            .unwrap();
          assert!(g.do_me_action(&atk, None, &rs, &reg).ok);
          let monk = &g.sides[0].board[0];
          assert_eq!(
            (monk.attack, monk.health),
            (card.atk + 2 * hit, card.life + 2 * hit)
          );
          assert_eq!(monk.grants & flags::BARRIER, 0);
        }
        assert!(
          !enumerate_actions(&g.project_state(Side::Me, &rs), &rs, &reg)
            .iter()
            .any(|a| a.action_type == "ATTACK")
        );
      }
      for state in [&after, &next] {
        let b = &state.me.board;
        let has = |i: usize, mask| b[i].grants & mask == mask;
        let n = |a, b| if high { b } else { a };
        match id {
          "10522310" => assert_eq!(b.len() as i32, n(2, 4)),
          "10523310" => assert_eq!(state.me.hand.as_ref().unwrap().len() as i32, n(2, 4)),
          "10551110" => {
            assert_eq!(b[0].health, card.life + n(0, 6));
            assert_eq!(has(0, flags::DESTROY | flags::BARRIER), high);
          }
          "10571110" | "11031310" => {
            let start = if id == "10571110" { 1 } else { 0 };
            assert_eq!(b.len(), 3);
            for i in start..3 {
              assert_eq!(has(i, flags::CAN_HIT_LEADER), high, "{id}");
            }
          }
          "10621310" => {
            assert_eq!(b.len(), 3);
            for u in b.iter() {
              assert_eq!((u.attack, u.health), if high { (4, 4) } else { (2, 2) });
            }
          }
          "10921310" => {
            assert_eq!(b.len() as i32, n(1, 5));
            assert!((0..b.len()).all(|i| has(i, flags::GUARD)));
          }
          "10932110" => {
            assert_eq!(b.len() as i32, n(3, 4));
            for i in 1..b.len() {
              assert_eq!(has(i, flags::GUARD), high);
            }
          }
          "10952310" => {
            assert_eq!(state.opponent.board[0].health, n(17, 14));
            assert_eq!(state.me.health, before.me.health - n(1, 2));
          }
          "11041120" => {
            assert_eq!(state.opponent.board[0].health, n(17, 11));
            assert_eq!(b[0].attack, card.atk + n(0, 5));
          }
          "11061120" => assert_eq!(b[0].attacks_per_turn, 2),
          "11061310" => assert!(has(0, flags::BARRIER)),
          "90021340" => assert!(has(0, flags::GUARD)),
          "10521120" => assert_eq!(has(0, flags::GUARD), high),
          _ => unreachable!(),
        }
      }
    }
  }
}

#[test]
fn remaining_cards_targeting_and_events() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::{grant_flags as f, CardType, Unit};
  use std::sync::Arc;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  let hand =
    |id: &str| Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  let unit = |id: &str, h: i32, c: i32| {
    Unit::from_json(&json!({"uid":format!("{id}-{c}-{h}"),"cardId":id,"type":"follower","cost":c,"originalCost":c,"attack":1,"health":h,"maxHealth":h}),CardType::Follower,&reg).unwrap()
  };
  let game = |id: &str, pp: i32| {
    let mut g = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
    g.hands[0] = vec![hand(id)];
    g.turn_by_side[0] = 8;
    g.sides[0].resource = pp;
    g.sides[0].max_resource = 10;
    g.sides[0].ep_remaining = 2;
    g.sides[0].sep_remaining = 2;
    g.sides[0].super_evolve_unlocked = true;
    g.sides[0].health = 12;
    g
  };
  let run = |g: &mut MockGame, kind: &str| {
    let st = g.project_state(Side::Me, &rs);
    let act = enumerate_actions(&st, &rs, &reg)
      .into_iter()
      .find(|a| a.action_type == kind)
      .unwrap();
    let next = apply_action_locally(&st, &act, &rs, &reg);
    assert!(g.do_me_action(&act, None, &rs, &reg).ok);
    next
  };
  for pp in [2, 5] {
    let mut g = game("10862310", pp);
    g.sides[1].board = Arc::new(vec![
      unit("10911110", 4, 1),
      unit("10911110", 3, 2),
      unit("10911110", 2, 3),
    ]);
    let plays: Vec<_> = enumerate_actions(&g.project_state(Side::Me, &rs), &rs, &reg)
      .into_iter()
      .filter(|a| a.action_type == "PLAY_CARD")
      .map(|a| a.target_index)
      .collect();
    assert_eq!(
      plays,
      if pp == 2 {
        vec![Some(1), Some(2)]
      } else {
        vec![None]
      }
    );
    let n = run(&mut g, "PLAY_CARD");
    for p in [&n.opponent, &g.sides[1]] {
      assert_eq!(p.board.len(), if pp == 2 { 2 } else { 1 });
      assert_eq!(p.board[0].health, 4);
    }
  }
  for pp in [3, 6] {
    let mut g = game("11011310", pp);
    let n = run(&mut g, "PLAY_CARD");
    for p in [&n.me, &g.sides[0]] {
      assert_eq!(p.board.len(), if pp == 3 { 1 } else { 3 });
      assert!(p.board.iter().all(|u| u.evolved));
    }
  }
  let mut g = game("10753110", 7);
  let n = run(&mut g, "PLAY_CARD");
  for p in [&n.me, &g.sides[0]] {
    assert_eq!(p.board.len(), 3);
    assert!(p.board[1..]
      .iter()
      .all(|u| u.grants & f::CAN_HIT_LEADER != 0));
  }
  g.sides[1].board = Arc::new(vec![unit("10911110", 2, 1)]);
  let act = enumerate_actions(&g.project_state(Side::Me, &rs), &rs, &reg)
    .into_iter()
    .find(|a| {
      a.action_type == "EVOLVE"
        && a.attacker_index == Some(0)
        && a.mode.as_deref() == Some("super")
        && a.target_index == Some(2)
    })
    .unwrap();
  assert!(g.do_me_action(&act, None, &rs, &reg).ok);
  assert!(g.sides[1].board.is_empty());
  assert_eq!(g.sides[0].board.len(), 2);
  for pp in [1, 4] {
    let mut g = game("10561120", pp);
    let n = run(&mut g, "PLAY_CARD");
    for p in [&n.me, &g.sides[0]] {
      assert_eq!(p.board[0].grants & f::RUSH != 0, pp == 4, "draw");
    }
  }
  let mut g = game("10661110", 5);
  let n = run(&mut g, "PLAY_CARD");
  assert_eq!((g.sides[0].health, n.me.health), (14, 14));
  let mut g = game("10661110", 2);
  run(&mut g, "PLAY_CARD");
  assert_eq!(g.sides[0].amulets.len(), 1);
  assert_eq!(g.sides[0].health, 12);
  g.sides[0].amulets_mut()[0].countdown = Some(1);
  assert!(g.do_me_action(&super::decider::end_turn_action(), None, &rs, &reg).ok);
  assert_eq!(g.sides[0].board.len(), 1);
  assert_eq!(g.sides[0].health, 14);
  let mut g = game("10622310", 3);
  let n = run(&mut g, "PLAY_CARD");
  for p in [&n.me, &g.sides[0]] {
    assert_eq!(p.emblems[0].countdown, Some(4));
  }
  for count in [4, 5] {
    let mut g = game("10624120", 10);
    crate::core::dynamic::add_counter(&mut g.sides[0], "swordFaith", count);
    run(&mut g, "PLAY_CARD");
    run(&mut g, "EVOLVE");
    let atk = g.sides[0].board[0].attack;
    g.hands[0] = vec![hand("10522310")];
    let n = run(&mut g, "PLAY_CARD");
    for p in [&n.me, &g.sides[0]] {
      assert_eq!(p.board[0].attack, atk + if count == 5 { 1 } else { 0 });
      assert_eq!(
        p.counters.get("swordFaith").copied(),
        Some(if count == 5 { 1 } else { 5 })
      );
    }
  }
  let mut g = game("10514110", 2);
  run(&mut g, "PLAY_CARD");
  g.hands[0] = vec![hand("11013310")];
  let len = g.piles[1].len();
  run(&mut g, "EVOLVE");
  assert_eq!(g.hands[0].len(), 5);
  assert_eq!(len, g.piles[1].len());
  for unique in [true, false] {
    let mut g = game("10973110", 5);
    if unique {
      g.piles[0].truncate(1);
    }
    let n = run(&mut g, "PLAY_CARD");
    for p in [&n.me, &g.sides[0]] {
      assert_eq!(p.board[0].grants & f::CAN_HIT_LEADER != 0, unique, "deck");
    }
  }
  let mut g = game("11074120", 3);
  run(&mut g, "PLAY_CARD");
  g.hands[0] = vec![hand("10933110"), hand("10522310")];
  let n = run(&mut g, "FUSION");
  for p in [&n.me, &g.sides[0]] {
    assert_ne!(p.board[0].grants & f::RUSH, 0, "fuse");
  }
  let mut g = game("90074320", 0);
  g.sides[0].board = Arc::new(vec![unit("10911110", 1, 1), unit("10973110", 2, 5)]);
  let n = run(&mut g, "PLAY_CARD");
  for h in [n.me.hand_slice(), g.hands[0].as_slice()] {
    assert_eq!(h[0].card_id.as_ref(), "10973110");
    assert_eq!(h[0].cost, 2);
  }
  for cnt in [1, 2] {
    let mut g = game("11013310", 3);
    g.sides[0].board = Arc::new((1..=cnt).map(|h| unit("10911110", h, 1)).collect());
    let n = run(&mut g, "PLAY_CARD");
    for h in [n.me.hand_slice(), g.hands[0].as_slice()] {
      assert_eq!(h[0].keywords.iter().any(|k| k == "疾驰"), cnt == 2, "mouse");
    }
  }
  let mut g = game("90064320", 1);
  g.sides[0].amulets = Arc::new(vec![Unit::from_json(
    &json!({"uid":"am","cardId":"90001210","type":"amulet","countdown":2}),
    CardType::Amulet,
    &reg,
  )
  .unwrap()]);
  let hp = g.sides[1].health;
  let n = run(&mut g, "PLAY_CARD");
  assert!(n.me.amulets.is_empty() && g.sides[0].amulets.is_empty());
  assert_eq!((n.opponent.health, g.sides[1].health), (hp - 2, hp - 2));
  assert_eq!(g.hands[0][0].card_id.as_ref(), "90064320");
}

#[test]
fn combo_elf_long_game() {
  use crate::decide::te_leaf::{eval_te_leaf, TeRootSnapshot};
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-精灵-连击妖终极4.json");
  let mut g = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
  g.hands[0] = vec![std::sync::Arc::new(
    DeckCard::from_static(reg.get_by_id("10714110").unwrap()).to_hand_card(&rs),
  )];
  g.turn_by_side[0] = 7;
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.sides[0].ep_remaining = 2;
  let play = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(0),
    ..Action::default()
  };
  let evo = Action {
    action_type: "EVOLVE".into(),
    attacker_index: Some(0),
    ..Action::default()
  };
  assert!(g.do_me_action(&play, None, &rs, &reg).ok);
  assert!(g.do_me_action(&evo, None, &rs, &reg).ok);
  assert_eq!(g.sides[0].counters.get("anaEmblems"), Some(&1));
  crate::core::dynamic::add_counter(&mut g.sides[0], "combo", 1);
  let visible=g.project_state(Side::Me,&rs);
  let projected=crate::core::legality::settle_to_opp_draw(&visible,&rs,&reg);
  assert_eq!(projected.me.counters.get("anaTriggers"),Some(&1));
  g.apply_to_side(Side::Me, &super::decider::end_turn_action(), &rs, &reg);
  assert_eq!(g.sides[0].counters.get("anaTriggers"), Some(&1));
  crate::core::dynamic::reset_turn_counters(&mut g.sides[0], &rs);
  let mut s = g.project_state(Side::Me, &rs);
  let cfg = TeLeafConfig { combo_elf_long_game: true, face_w: 2.0, ..Default::default() };
  let root = TeRootSnapshot::from_state(&s, &cfg, &reg);
  let score = |s: &crate::core::state::GameState, path: &[Action]| eval_te_leaf(s, path, 0.0, &cfg, &root, &rs, &reg);
  let base = score(&s, &[]);
  let sister = Action { card_id_num: 10913110, ..play.clone() };
  assert_eq!(score(&s, &[sister.clone()]) - base, -42.0);
  assert_eq!(score(&s, &[play.clone(), play, sister]) - base, 0.0);
  *s.me.deck_count.as_mut().unwrap() -= 2;
  assert_eq!(score(&s, &[]) - base, 5.0);
  crate::core::dynamic::add_counter(&mut s.me, "anaEmblems", 1);
  assert_eq!(score(&s, &[]) - base, 37.0);
  std::sync::Arc::make_mut(&mut s.opponent).health -= 4;
  let storm = Action { fresh_storm_damage: 4, ..Action::default() };
  assert_eq!(score(&s, &[storm.clone()]) - score(&s, &[]), -6.0);
  std::sync::Arc::make_mut(&mut s.opponent).health = 0;
  assert_eq!(score(&s, &[storm]), score(&s, &[]));
}

#[test]
fn allstar_pool_play_smoke() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let base = MockGame::new(&deck, &deck, 104, Seat::First, 45, None, None, &rs, &reg);
  let card =
    |id: &str| std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  let cards: Vec<serde_json::Value> =
    serde_json::from_str(include_str!("../../../../data/cards/allstar-20261214.json")).unwrap();
  let mut unavailable = Vec::new();
  assert_eq!(cards.len(), 468);
  for c in &cards {
    assert!(reg.get_by_id(c["id"].as_str().unwrap()).is_some());
  }
  for sc in &reg.cards {
    let id = sc.id_str.as_str();
    let mut played = false;
    for rich in [true, false] {
      let mut g = base.clone();
      let fusion_only = matches!(id, "90071210" | "90071220");
      g.hands[0] = vec![card(id), card("90072110"), card("90072120")];
      if fusion_only {
        g.hands[0].push(card(if id == "90071210" {
          "90071220"
        } else {
          "90071210"
        }));
      }
      g.sides[0].resource = 10;
      g.sides[0].max_resource = 10;
      if rich {
        crate::core::dynamic::add_earth_sigil(&mut g.sides[0], 3, Some("土之印"), &rs, &reg);
        if sc.cost > 10 {
          std::sync::Arc::make_mut(&mut g.hands[0][0]).cost = 10;
        }
        for side in 0..2 {
          for x in ["10361120", "90051140", "11054110"] {
            let unit = crate::core::step_engine::build_unit_from_card(
              &card(x),
              &rs,
              &reg,
              format!("{side}-{x}"),
              false,
              None,
            );
            g.sides[side].board_mut().push(unit);
          }
        }
      }
      let st = g.project_state(Side::Me, &rs);
      let actions = enumerate_actions(&st, &rs, &reg);
      if fusion_only {
        assert!(!actions
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0)));
      }
      let expected = if fusion_only { "FUSION" } else { "PLAY_CARD" };
      for a in actions
        .into_iter()
        .filter(|a| a.action_type == expected && a.hand_index == Some(0))
      {
        let mut trial = g.clone();
        let r = trial.apply_to_side(Side::Me, &a, &rs, &reg);
        assert!(r.ok, "{id} {:?} {:?}", a, r.note);
        let _ = crate::core::legality::apply_action_locally(&st, &a, &rs, &reg);
        played = true;
      }
    }
    if !played {
      unavailable.push(id);
    }
  }
  assert!(unavailable.is_empty(), "{unavailable:?}");
}

#[test]
fn allstar_effect_paths() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let card =
    |id: &str| std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  let game = |id: &str| {
    let mut g = MockGame::new(&deck, &deck, 103, Seat::First, 45, None, None, &rs, &reg);
    g.hands[0] = vec![card(id)];
    g.sides[0].resource = 10;
    g.sides[0].max_resource = 10;
    g.sides[0].health = 10;
    g
  };
  let play = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(0),
    ..Action::default()
  };
  for (boost, expected) in [(0, false), (1, true)] {
    let mut ougi = game("10413110");
    ougi.turn_by_side[0] = 9;
    let mut enemy = crate::core::step_engine::build_unit_from_card(
      &card("11054110"),
      &rs,
      &reg,
      "ougi-target",
      false,
      None,
    );
    enemy.health = 10;
    enemy.max_health = 10;
    ougi.sides[1].board_mut().push(enemy);
    ougi.sides[0].counters_mut().insert("evolved", 11);
    crate::core::dynamic::boost_ougi(&mut ougi.hands[0], boost);
    assert!(ougi.apply_to_side(Side::Me, &play, &rs, &reg).ok);
    assert_eq!(ougi.sides[0].board[0].evolved, expected);
    assert_eq!(ougi.sides[1].board[0].health, if expected { 3 } else { 10 });
  }
  let mut multi = game("10474110");
  let mut dummy =
    crate::core::step_engine::build_unit_from_card(&card("11054110"), &rs, &reg, "multi", false, None);
  dummy.max_health = 10;
  dummy.health = 10;
  multi.sides[1].board_mut().push(dummy);
  assert!(multi.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  assert_eq!(multi.sides[1].board[0].health, 4);
  let mut shift = game("10134310");
  std::sync::Arc::make_mut(&mut shift.hands[0][0]).cost = 10;
  shift.hands[0].push(card("10361120"));
  let size = shift.piles[0].len();
  assert!(shift.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  assert_eq!(shift.hands[0].len(), 5);
  assert_eq!(shift.piles[0].len(), size - 4);
  assert_eq!(shift.sides[0].resource, 10);
  let mut city = game("10352210");
  let opening_mode = Action {
    mode_index: Some(0),
    ..play.clone()
  };
  assert!(city.apply_to_side(Side::Me, &opening_mode, &rs, &reg).ok);
  let mut ally =
    crate::core::step_engine::build_unit_from_card(&card("10361120"), &rs, &reg, "knight", false, None);
  ally.attack = 1;
  city.sides[0].board_mut().push(ally);
  let st = city.project_state(Side::Me, &rs);
  let city_actions = enumerate_actions(&st, &rs, &reg);
  let buff = city_actions
    .iter()
    .find(|a| a.action_type == "ACTIVATE" && a.mode_index == Some(1))
    .unwrap();
  let predicted = crate::core::legality::apply_action_locally(&st, buff, &rs, &reg);
  assert_eq!((predicted.me.board[0].attack, predicted.me.health), (2, 11));
  assert!(city.apply_to_side(Side::Me, buff, &rs, &reg).ok);
  assert_eq!(
    (city.sides[0].board[0].attack, city.sides[0].health),
    (2, 11)
  );
  let mut rabbit = game("10962120");
  let crystal = Action {
    play_mode: Some("crystallize".into()),
    ..play.clone()
  };
  assert!(rabbit.apply_to_side(Side::Me, &crystal, &rs, &reg).ok);
  assert_eq!(rabbit.sides[0].amulets[0].countdown, Some(3));
  let act = Action {
    action_type: "ACTIVATE".into(),
    amulet_index: Some(0),
    ..Action::default()
  };
  assert!(rabbit.apply_to_side(Side::Me, &act, &rs, &reg).ok);
  assert_eq!(rabbit.sides[0].amulets[0].countdown, Some(2));
  // Evidence losing its last stack is destruction. The interrogation explicitly banishes it.
  let mut evidence = game("11053110");
  evidence.hands[0].extend([card("11003210"), card("11053310")]);
  for _ in 0..2 {
    assert!(evidence.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  }
  let mut exhausted = evidence.clone();
  assert!(exhausted.apply_to_side(Side::Me, &act, &rs, &reg).ok);
  assert_eq!(exhausted.sides[0].health, 10);
  let forecast = crate::core::legality::apply_action_locally(
    &evidence.project_state(Side::Me, &rs),
    &play,
    &rs,
    &reg,
  );
  assert_eq!(forecast.me.health, 14);
  assert!(evidence.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  assert_eq!(evidence.sides[0].health, 14);
  let mut watchers = game("11052110");
  assert!(watchers.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  watchers.sides[0].resource = 7;
  watchers.hands[0] = vec![card("11053110")];
  assert!(watchers.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  let zombie = |p: &crate::core::state::PlayerState| {
    let z = p.board.iter().find(|u| u.cid_num() == 90051140).unwrap();
    (
      z.attack,
      z.health,
      z.grants & crate::core::state::grant_flags::RUSH != 0,
    )
  };
  let (atk, hp, _) = zombie(&watchers.sides[0]);
  let ending = super::decider::end_turn_action();
  let forecast = crate::core::legality::apply_action_locally(
    &watchers.project_state(Side::Me, &rs),
    &ending,
    &rs,
    &reg,
  );
  assert_eq!(forecast.me.health, 12);
  assert_eq!(zombie(&forecast.me), (atk + 2, hp + 2, true));
  watchers.apply_to_side(Side::Me, &ending, &rs, &reg);
  assert_eq!(watchers.sides[0].health, 12);
  assert_eq!(zombie(&watchers.sides[0]), (atk + 2, hp + 2, true));
  let mut g = game("10342110");
  assert!(g.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  let u = &mut g.sides[0].board_mut()[0];
  u.max_health = 5;
  u.health = 2;
  let end = super::decider::end_turn_action();
  let step = crate::core::legality::apply_action_locally;
  let next = step(&g.project_state(Side::Me, &rs), &end, &rs, &reg);
  assert_eq!(next.me.health, 13);
  g.apply_to_side(Side::Me, &end, &rs, &reg);
  assert_eq!(g.sides[0].health, 13);
  let mut g = game("10353310");
  let mut modes = play.clone();
  modes.mode_indexes = Some(vec![0, 3]);
  let enemy =
    crate::core::step_engine::build_unit_from_card(&card("11054110"), &rs, &reg, "foe", false, None);
  g.sides[1].board_mut().push(enemy.clone());
  assert!(g.apply_to_side(Side::Me, &modes, &rs, &reg).ok);
  assert_eq!(g.sides[0].resource, 8);
  assert!(g.sides[1].board.is_empty());
  let mut tutoring = game("10353310");
  tutoring.piles[0] = ["10313310", "10753310", "11052110"]
    .iter()
    .map(|id| DeckCard::from_static(reg.get_by_id(id).unwrap()))
    .collect();
  modes.mode_indexes = Some(vec![1, 2]);
  assert!(tutoring.apply_to_side(Side::Me, &modes, &rs, &reg).ok);
  assert_eq!(
    tutoring.hands[0]
      .iter()
      .map(|c| c.cid_num())
      .collect::<Vec<_>>(),
    vec![11052110, 10753310]
  );
  assert_eq!(
    tutoring.sides[0].counters.get("modeFaith").copied(),
    Some(1)
  );
  let mut g = game("10313310");
  g.sides[1].board_mut().push(enemy.clone());
  assert!(g.apply_to_side(Side::Me, &play, &rs, &reg).ok);
  assert_eq!(g.sides[1].board[0].health, enemy.health - 1);
  let mut g = game("90071210");
  g.hands[0].push(card("90071220"));
  let st = g.project_state(Side::Me, &rs);
  let acts = crate::core::legality::enumerate_actions(&st, &rs, &reg);
  assert!(!acts.iter().any(|a| a.action_type == "PLAY_CARD"));
  let fuse = acts
    .iter()
    .find(|a| a.action_type == "FUSION" && a.hand_index == Some(0))
    .unwrap();
  assert_eq!(
    step(&st, fuse, &rs, &reg).me.hand_slice()[0].cid_num(),
    90072110
  );
  assert!(g.apply_to_side(Side::Me, fuse, &rs, &reg).ok);
  assert_eq!(g.hands[0][0].cid_num(), 90072110);
}

#[test]
fn test_nocturne_summoned_ghost_vanish_spawns_guard() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let nocturne_sc = reg.get_by_id("11054110").expect("11054110");
  let ghost_sc = reg.get_by_id("90051130").expect("90051130");

  // 1) MockGame：我方打出诺克坦召唤怨灵，回合末怨灵消失，诺克坦召唤 3/5 守护骸骨士兵
  let mut g = MockGame::new(&deck, &deck, 101, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(nocturne_sc).to_hand_card(&rs))];
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  let r = g.apply_to_side(
    Side::Me,
    &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), ..Action::default() },
    &rs,
    &reg,
  );
  assert!(r.ok, "play 11054110 failed: {:?}", r.note);
  assert!(
    g.sides[0].board.iter().any(|u| u.cid_num() == 90051130 && u.vanish_on_leave),
    "summoned ghost must inherit vanish_on_leave"
  );
  // 2) apply_action_locally 浅模拟路径也必须继承 vanish_on_leave
  let st_before = g.project_state(Side::Me, &rs);
  assert!(
    st_before.me.board.iter().any(|u| u.cid_num() == 90051130 && u.vanish_on_leave),
    "projected ghost keeps vanish_on_leave"
  );

  let end = super::decider::end_turn_action();
  let projected = crate::core::legality::apply_action_locally(&st_before, &end, &rs, &reg);
  assert_eq!(
    projected
      .me
      .board
      .iter()
      .filter(|u| u.cid_num() == 90051110)
      .count(),
    1
  );
  assert!(!projected.me.board.iter().any(|u| u.cid_num() == 90051130));
  let mut target = g.sides[0].board[0].clone();
  target.uid = "combat-target".into();
  target.attack = 3;
  g.sides[1].board_mut().push(target);
  let attack = Action {
    action_type: "ATTACK".into(),
    attacker_index: Some(1),
    target_kind: Some("UNIT".into()),
    target_index: Some(0),
    ..Action::default()
  };
  let after =
    crate::core::legality::apply_action_locally(&g.project_state(Side::Me, &rs), &attack, &rs, &reg);
  assert_eq!(
    after
      .me
      .board
      .iter()
      .filter(|u| u.cid_num() == 90051110)
      .count(),
    1
  );
  let mut bounced = g.clone();
  bounced.hands[0] = vec![std::sync::Arc::new(
    DeckCard::from_static(reg.get_by_id("10112130").unwrap()).to_hand_card(&rs),
  )];
  bounced.sides[0].resource = 10;
  let bounce = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(0),
    target_zone: Some("own".into()),
    target_index: Some(1),
    ..Action::default()
  };
  assert!(bounced.apply_to_side(Side::Me, &bounce, &rs, &reg).ok);
  assert!(!bounced.hands[0].iter().any(|c| c.cid_num() == 90051130));
  assert!(bounced.sides[0]
    .board
    .iter()
    .any(|u| u.cid_num() == 90051110));
  let mut combat = g.clone();
  let hit = combat.apply_to_side(Side::Me, &attack, &rs, &reg);
  assert!(hit.ok, "{:?}", hit.note);
  assert_eq!(
    combat.sides[0]
      .board
      .iter()
      .filter(|u| u.cid_num() == 90051110)
      .count(),
    1
  );
  g.sides[1].board_mut().clear();

  // 回合结束：怨灵消失并召唤 3/5 守护骸骨士兵
  g.apply_to_side(Side::Me, &super::decider::end_turn_action(), &rs, &reg);
  assert!(
    g.sides[0].board.iter().any(|u| u.cid_num() == 90051110
      && u.attack == 3
      && u.health == 5
      && crate::core::states::has_grant(u, crate::core::state::grant_flags::GUARD)),
    "nocturne should spawn 3/5 guard skeleton when ghost vanishes on own turn"
  );

  // 3) 对手回合己方消失时不应触发诺克坦
  let mut g2 = MockGame::new(&deck, &deck, 102, Seat::First, 45, None, None, &rs, &reg);
  g2.sides[0].board_mut().clear();
  g2.sides[1].board_mut().clear();
  let mut n_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(nocturne_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "n-0".to_string(),
    false,
    None,
  );
  n_u.health = 4;
  let mut ghost_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(ghost_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "g-0".to_string(),
    false,
    None,
  );
  ghost_u.vanish_on_leave = true;
  g2.sides[0].board_mut().push(n_u);
  g2.sides[0].board_mut().push(ghost_u);
  g2.active_player = Side::Opponent;
  let foe_attacker_sc = reg.get_by_id("10021110").expect("10021110");
  let mut foe_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(foe_attacker_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "f-0".to_string(),
    false,
    None,
  );
  foe_u.can_attack = true;
  foe_u.attacks_left = 1;
  g2.sides[1].board_mut().push(foe_u);
  let r_atk = g2.apply_to_side(
    Side::Opponent,
    &Action {
      action_type: "ATTACK".into(),
      attacker_index: Some(0),
      target_kind: Some("UNIT".into()),
      target_index: Some(1),
      ..Action::default()
    },
    &rs,
    &reg,
  );
  assert!(r_atk.ok, "opp attack ghost failed: {:?}", r_atk.note);
  assert!(
    !g2.sides[0].board.iter().any(|u| u.cid_num() == 90051110),
    "nocturne must NOT spawn skeleton when ally vanishes during opponent turn"
  );
}

#[test]
fn test_istendad_aoe_and_emblem_destroys_lastwords_amulet() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let ist_sc = reg.get_by_id("10954110").expect("10954110");
  let col_sc = reg.get_by_id("10952110").expect("10952110");
  let foe_sc = reg.get_by_id("10714110").expect("10714110"); // 3/3

  let mut g = MockGame::new(&deck, &deck, 201, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[0].amulets_mut().clear();
  g.sides[1].board_mut().clear();
  g.turn_by_side[0] = 7;
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.sides[0].sep_remaining = 1;

  // 对手两随从：一个 1/2 应被伊斯坦戴德入场 2 点 AOE 炸死，另一个 5/5 留场等纹章破坏
  let mut f_low = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(foe_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "fl-0".to_string(),
    false,
    None,
  );
  f_low.attack = 1;
  f_low.health = 2;
  f_low.max_health = 2;
  let mut f_hi = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(foe_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "fh-0".to_string(),
    false,
    None,
  );
  f_hi.attack = 5;
  f_hi.health = 5;
  f_hi.max_health = 5;
  g.sides[1].board_mut().push(f_low);
  g.sides[1].board_mut().push(f_hi);

  // 手牌放结晶上尉 + 伊斯坦戴德
  g.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(col_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(ist_sc).to_hand_card(&rs)),
  ];
  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), play_mode: Some("crystallize".into()), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[0].amulets.len(), 1);

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  // 入场 AOE 2 打死了 1/2 随从，5/5 变 5/3
  assert_eq!(g.sides[1].board.len(), 1);
  assert_eq!(g.sides[1].board[0].health, 3);

  // 超进化伊斯坦戴德获得纹章
  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "EVOLVE".into(), attacker_index: Some(0), mode: Some("super".into()), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert!(g.sides[0].emblems.iter().any(|e| e.name == "伊斯坦戴德 对 玛尔奇盖特"));

  // 回合结束：己方场上无谢幕曲随从，纹章破坏结晶上尉护符（召出 4/6 守护本体）并破坏敌方残存随从
  g.apply_to_side(Side::Me, &super::decider::end_turn_action(), &rs, &reg);
  assert!(g.sides[0].amulets.is_empty(), "crystallized colonel amulet should be destroyed by emblem");
  assert!(
    g.sides[0].board.iter().any(|u| u.cid_num() == 10952110 && u.attack == 4 && u.health == 6),
    "destroying colonel amulet should summon 4/6 Colonel"
  );
  assert!(g.sides[1].board.is_empty(), "emblem should also destroy random enemy follower");
}

#[test]
fn test_macmillan_944_undead_aura_and_zombie_lose_last_words() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let mac_sc = reg.get_by_id("10754120").expect("10754120");
  let foe_sc = reg.get_by_id("10714110").expect("10714110");

  let mut g = MockGame::new(&deck, &deck, 301, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  crate::core::dynamic::add_counter(&mut g.sides[0], "shadow", 10);
  g.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(mac_sc).to_hand_card(&rs))];

  let mut foe_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(foe_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "foe-0".to_string(),
    false,
    None,
  );
  foe_u.attack = 5;
  foe_u.health = 10;
  foe_u.max_health = 10;
  g.sides[1].board_mut().push(foe_u);

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  // 944 唤灵10 召唤3个腐臭僵尸 -> 每个被光环+1/+0(3/2)、获突进与守护、且打对手脸3点
  assert_eq!(g.sides[0].board.len(), 4);
  assert_eq!(g.sides[1].health, 17);
  for z in &g.sides[0].board[1..4] {
    assert_eq!(z.cid_num(), 90051140);
    assert_eq!((z.attack, z.health), (3, 2));
    assert!(
      crate::core::states::has_grant(z, crate::core::state::grant_flags::GUARD),
      "zombie must get guard from 944"
    );
    assert!(z.can_attack, "zombie must get rush from 944");
    assert!(!z.no_last_words);
  }

  // 第1个僵尸撞死 -> 亡语召1个失去谢幕曲的新僵尸(no_last_words=true)，继续受944光环变3/2再打脸1
  assert!(
    g.apply_to_side(
      Side::Me,
      &Action {
        action_type: "ATTACK".into(),
        attacker_index: Some(1),
        target_kind: Some("UNIT".into()),
        target_index: Some(0),
        ..Action::default()
      },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[1].health, 16);
  let spawned = g.sides[0].board.last().expect("respawned zombie");
  assert_eq!(spawned.cid_num(), 90051140);
  assert_eq!((spawned.attack, spawned.health), (3, 2));
  assert!(spawned.no_last_words, "respawned zombie must lose last words");

  // 把这个失去谢幕曲的新僵尸撞死 -> 不再复活
  let last_idx = g.sides[0].board.len() - 1;
  assert!(
    g.apply_to_side(
      Side::Me,
      &Action {
        action_type: "ATTACK".into(),
        attacker_index: Some(last_idx),
        target_kind: Some("UNIT".into()),
        target_index: Some(0),
        ..Action::default()
      },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[0].board.len(), 3);
  assert_eq!(g.sides[1].health, 16);
}

#[test]
fn test_garodath_modes_self_dmg_and_aoe8() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let garo_sc = reg.get_by_id("10954120").expect("10954120");
  let foe_sc = reg.get_by_id("10714110").expect("10714110");

  // 模式 0：疾驰 + 自伤 2
  let mut g0 = MockGame::new(&deck, &deck, 401, Seat::First, 45, None, None, &rs, &reg);
  g0.sides[0].board_mut().clear();
  g0.sides[1].board_mut().clear();
  g0.sides[0].resource = 10;
  g0.sides[0].max_resource = 10;
  g0.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(garo_sc).to_hand_card(&rs))];
  assert!(
    g0.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), mode_index: Some(0), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g0.sides[0].health, 18);
  assert!(
    g0.apply_to_side(
      Side::Me,
      &Action {
        action_type: "ATTACK".into(),
        attacker_index: Some(0),
        target_kind: Some("LEADER".into()),
        ..Action::default()
      },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g0.sides[1].health, 12);

  // 模式 1：守护 + 敌方全体打 8
  let mut g1 = MockGame::new(&deck, &deck, 402, Seat::First, 45, None, None, &rs, &reg);
  g1.sides[0].board_mut().clear();
  g1.sides[1].board_mut().clear();
  g1.sides[0].resource = 10;
  g1.sides[0].max_resource = 10;
  g1.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(garo_sc).to_hand_card(&rs))];
  let mut foe_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(foe_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "f-0".to_string(),
    false,
    None,
  );
  foe_u.health = 7;
  foe_u.max_health = 7;
  g1.sides[1].board_mut().push(foe_u);
  assert!(
    g1.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), mode_index: Some(1), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert!(crate::core::states::has_grant(
    &g1.sides[0].board[0],
    crate::core::state::grant_flags::GUARD
  ));
  assert!(g1.sides[1].board.is_empty(), "mode 1 should deal 8 AOE damage to enemy followers");
}

#[test]
fn test_midnm2_plan_strategy() {
  use crate::decide::te_leaf::{eval_te_leaf, TeRootSnapshot};
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let royal_deck = load_deck("data/decks/svwb-龟-证据皇家-01.json");
  let bishop_deck = load_deck("data/decks/svwb-主教-17.json");

  let midnm_cfg = TeLeafConfig {
    midnm_plan: true,
    midnm_crystallize_w: 16.0,
    midnm_wide_w: 5.0,
    midnm_istendad_sevo_w: 34.0,
    midnm_tohime_sevo_w: 28.0,
    midnm_macmillan_shadow_w: 14.0,
    midnm_gremory_evo_w: 18.0,
    ..Default::default()
  };

  // 1) midnm_plan = false 时对评分零影响
  let mut g_off = MockGame::new(&deck, &royal_deck, 501, Seat::First, 45, None, None, &rs, &reg);
  g_off.turn_by_side[0] = 3;
  let st_off = g_off.project_state(Side::Me, &rs);
  let off_cfg = TeLeafConfig::default();
  let root_off = TeRootSnapshot::from_state(&st_off, &off_cfg, &reg);
  assert_eq!(eval_te_leaf(&st_off, &[], 12.5, &off_cfg, &root_off, &rs, &reg), 12.5);

  // 2) T3 结晶渊底上校加分
  let mut g_cry = MockGame::new(&deck, &royal_deck, 502, Seat::First, 45, None, None, &rs, &reg);
  g_cry.sides[0].board_mut().clear();
  g_cry.sides[1].board_mut().clear();
  g_cry.turn_by_side[0] = 3;
  g_cry.sides[0].resource = 3;
  g_cry.sides[0].max_resource = 3;
  let col_sc = reg.get_by_id("10952110").expect("10952110");
  g_cry.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(col_sc).to_hand_card(&rs))];
  let st_cry_root = g_cry.project_state(Side::Me, &rs);
  let root_cry = TeRootSnapshot::from_state(&st_cry_root, &midnm_cfg, &reg);
  assert!(
    g_cry.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), play_mode: Some("crystallize".into()), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  let st_cry_end = g_cry.project_state(Side::Me, &rs);
  let v_cry_base = eval_te_leaf(&st_cry_root, &[], 0.0, &midnm_cfg, &root_cry, &rs, &reg);
  let v_cry_end = eval_te_leaf(&st_cry_end, &[], 0.0, &midnm_cfg, &root_cry, &rs, &reg);
  assert!(v_cry_end - v_cry_base >= 16.0, "crystallize should add >= 16: {} vs {}", v_cry_end, v_cry_base);

  // 3) 对皇家（长线）：手握伊斯坦戴德且无纹章，超进化伊斯坦戴德获得纹章 > 超进化徒姬，且场上谢幕曲护符提供额外协同加分
  let mut g_long = MockGame::new(&deck, &royal_deck, 503, Seat::First, 45, None, None, &rs, &reg);
  g_long.sides[0].board_mut().clear();
  g_long.sides[1].board_mut().clear();
  g_long.turn_by_side[0] = 7;
  g_long.sides[0].sep_remaining = 2;
  let ist_sc = reg.get_by_id("10954110").expect("10954110");
  let toh_sc = reg.get_by_id("10754110").expect("10754110");
  g_long.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(ist_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(toh_sc).to_hand_card(&rs)),
  ];
  let st_long_root = g_long.project_state(Side::Me, &rs);
  let root_long = TeRootSnapshot::from_state(&st_long_root, &midnm_cfg, &reg);

  let mut st_long_ist = st_long_root.clone();
  let me_ist = &mut st_long_ist.me;
  me_ist.sep_remaining = 1;
  std::sync::Arc::make_mut(&mut me_ist.emblems).push(crate::core::state::Emblem {
    eid: 1,
    name: "伊斯坦戴德 对 玛尔奇盖特".into(),
    countdown: None,
    expired: false,
    body: String::new(),
    stacking: "replace".into(),
    grant_card_id: Some("10954110".into()),
    unfired: Vec::new(),
    sim_fired: Default::default(),
    effects: None,
  });
  let mut st_long_toh = st_long_root.clone();
  let me_toh = &mut st_long_toh.me;
  me_toh.sep_remaining = 1;
  let mut toh_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(toh_sc).to_hand_card(&rs),
    &rs, &reg, "t-0", false, None,
  );
  toh_u.super_evolved = true;
  toh_u.evolved = true;
  me_toh.board_mut().push(toh_u);

  let v_long_ist = eval_te_leaf(&st_long_ist, &[], 0.0, &midnm_cfg, &root_long, &rs, &reg);
  let v_long_toh = eval_te_leaf(&st_long_toh, &[], 0.0, &midnm_cfg, &root_long, &rs, &reg);
  assert!(v_long_ist > v_long_toh, "long matchup should prefer Istendad SEVO ({}) over Tohime SEVO ({})", v_long_ist, v_long_toh);

  // 4) 对主教（短线）：超进化徒姬 > 浪费超进化在其他非核心单位上
  let mut g_short = MockGame::new(&deck, &bishop_deck, 504, Seat::First, 45, None, None, &rs, &reg);
  g_short.sides[0].board_mut().clear();
  g_short.sides[1].board_mut().clear();
  g_short.turn_by_side[0] = 6;
  g_short.sides[0].sep_remaining = 2;
  g_short.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(toh_sc).to_hand_card(&rs))];
  let st_short_root = g_short.project_state(Side::Me, &rs);
  let root_short = TeRootSnapshot::from_state(&st_short_root, &midnm_cfg, &reg);
  let mut st_short_toh = st_short_root.clone();
  let mut toh_u2 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(toh_sc).to_hand_card(&rs),
    &rs, &reg, "t-1", false, None,
  );
  toh_u2.super_evolved = true;
  toh_u2.evolved = true;
  let me_short_toh = &mut st_short_toh.me;
  me_short_toh.sep_remaining = 1;
  me_short_toh.board_mut().push(toh_u2);
  let mut st_short_waste = st_short_root.clone();
  st_short_waste.me.sep_remaining = 1;
  let v_short_toh = eval_te_leaf(&st_short_toh, &[], 0.0, &midnm_cfg, &root_short, &rs, &reg);
  let v_short_waste = eval_te_leaf(&st_short_waste, &[], 0.0, &midnm_cfg, &root_short, &rs, &reg);
  assert!(v_short_toh > v_short_waste, "short matchup should prefer Tohime SEVO ({}) over wasted SEVO ({})", v_short_toh, v_short_waste);

  // 5) 禁止把进化浪费在 1/1 骸骨士兵
  let mut st_skel = st_long_root.clone();
  let skel_sc = reg.get_by_id("90051110").expect("90051110");
  let mut skel_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(skel_sc).to_hand_card(&rs),
    &rs, &reg, "s-0", false, None,
  );
  skel_u.evolved = true;
  st_skel.me.board_mut().push(skel_u);
  let v_skel = eval_te_leaf(&st_skel, &[], 0.0, &midnm_cfg, &root_long, &rs, &reg);
  let v_root = eval_te_leaf(&st_long_root, &[], 0.0, &midnm_cfg, &root_long, &rs, &reg);
  assert!(v_skel < v_root, "evolving 1/1 skeleton should be penalized ({} < {})", v_skel, v_root);

  // 6) T1 结晶不加分
  let mut g_t1 = MockGame::new(&deck, &royal_deck, 505, Seat::Second, 45, None, None, &rs, &reg);
  g_t1.sides[0].board_mut().clear();
  g_t1.sides[1].board_mut().clear();
  g_t1.turn_by_side[0] = 1;
  g_t1.sides[0].resource = 2;
  g_t1.sides[0].max_resource = 1;
  g_t1.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(col_sc).to_hand_card(&rs))];
  let st_t1_root = g_t1.project_state(Side::Me, &rs);
  let root_t1 = TeRootSnapshot::from_state(&st_t1_root, &midnm_cfg, &reg);
  assert!(
    g_t1.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), play_mode: Some("crystallize".into()), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  let st_t1_end = g_t1.project_state(Side::Me, &rs);
  assert_eq!(
    eval_te_leaf(&st_t1_end, &[], 0.0, &midnm_cfg, &root_t1, &rs, &reg),
    eval_te_leaf(&st_t1_root, &[], 0.0, &midnm_cfg, &root_t1, &rs, &reg),
    "T1 crystallize must not receive early crystallize bonus"
  );

  // 7) 对精灵（短线）：超进化徒姬优先于伊斯坦戴德，且抢血压血给奖励；非核心消耗 SEP 受罚
  let elf_deck = load_deck("data/training-decks/z-meta-精灵-连击妖终极6.json");
  let mut g_elf = MockGame::new(&deck, &elf_deck, 506, Seat::First, 45, None, None, &rs, &reg);
  g_elf.sides[0].board_mut().clear();
  g_elf.sides[1].board_mut().clear();
  g_elf.turn_by_side[0] = 6;
  g_elf.sides[0].sep_remaining = 2;
  g_elf.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(ist_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(toh_sc).to_hand_card(&rs)),
  ];
  let st_elf_root = g_elf.project_state(Side::Me, &rs);
  let root_elf = TeRootSnapshot::from_state(&st_elf_root, &midnm_cfg, &reg);

  let mut st_elf_toh = st_elf_root.clone();
  st_elf_toh.me.sep_remaining = 1;
  let mut toh_e = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(toh_sc).to_hand_card(&rs),
    &rs, &reg, "te-0", false, None,
  );
  toh_e.super_evolved = true;
  toh_e.evolved = true;
  st_elf_toh.me.board_mut().push(toh_e);
  let mut st_elf_waste = st_elf_root.clone();
  st_elf_waste.me.sep_remaining = 0;
  let v_elf_toh = eval_te_leaf(&st_elf_toh, &[], 0.0, &midnm_cfg, &root_elf, &rs, &reg);
  let v_elf_waste = eval_te_leaf(&st_elf_waste, &[], 0.0, &midnm_cfg, &root_elf, &rs, &reg);
  assert!(v_elf_toh > v_elf_waste, "elf should prefer Tohime SEVO ({}) over wasted SEP ({})", v_elf_toh, v_elf_waste);

  let mut st_elf_dmg = st_elf_root.clone();
  std::sync::Arc::make_mut(&mut st_elf_dmg.opponent).health -= 5;
  assert!(
    eval_te_leaf(&st_elf_dmg, &[], 0.0, &midnm_cfg, &root_elf, &rs, &reg)
      > eval_te_leaf(&st_elf_root, &[], 0.0, &midnm_cfg, &root_elf, &rs, &reg),
    "dealing face damage vs elf should be rewarded"
  );

  // 8) 进化留给猫咪走绳师横铺 + 对皇家友军>=2时允许超进化徒姬
  let midnm_cat_cfg = TeLeafConfig { midnm_cat_evo_w: 20.0, ..midnm_cfg };
  let cat_sc = reg.get_by_id("10752110").expect("10752110");
  let raz_sc = reg.get_by_id("10751120").expect("10751120");
  let mut g_cat = MockGame::new(&deck, &royal_deck, 507, Seat::First, 45, None, None, &rs, &reg);
  g_cat.sides[0].board_mut().clear();
  g_cat.sides[1].board_mut().clear();
  g_cat.turn_by_side[0] = 5;
  g_cat.sides[0].resource = 5;
  g_cat.sides[0].max_resource = 5;
  g_cat.sides[0].ep_remaining = 2;
  g_cat.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(cat_sc).to_hand_card(&rs))];
  let st_cat_root = g_cat.project_state(Side::Me, &rs);
  let root_cat = TeRootSnapshot::from_state(&st_cat_root, &midnm_cat_cfg, &reg);

  let mut st_cat_evo = st_cat_root.clone();
  st_cat_evo.me.ep_remaining = 1;
  let mut cat_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(cat_sc).to_hand_card(&rs), &rs, &reg, "c-0", false, None,
  );
  cat_u.evolved = true;
  st_cat_evo.me.board_mut().push(cat_u);

  let mut st_raz_evo = st_cat_root.clone();
  st_raz_evo.me.ep_remaining = 1;
  let mut raz_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, "r-0", false, None,
  );
  raz_u.evolved = true;
  st_raz_evo.me.board_mut().push(raz_u);

  assert!(
    eval_te_leaf(&st_cat_evo, &[], 0.0, &midnm_cat_cfg, &root_cat, &rs, &reg)
      > eval_te_leaf(&st_raz_evo, &[], 0.0, &midnm_cat_cfg, &root_cat, &rs, &reg),
    "evolving Cat should beat spending EP on Raze while holding Cat"
  );

  // 对皇家有 >=2 友军时超进化徒姬获得完整奖励
  let mut st_long_wide_toh = st_long_toh.clone();
  let ally1 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, "a-1", false, None,
  );
  let ally2 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, "a-2", false, None,
  );
  st_long_wide_toh.me.board_mut().push(ally1);
  st_long_wide_toh.me.board_mut().push(ally2);
  let v_wide_toh = eval_te_leaf(&st_long_wide_toh, &[], 0.0, &midnm_cat_cfg, &root_long, &rs, &reg);
  assert!(v_wide_toh > v_long_toh + 25.0, "wide allies should unlock Tohime SEVO reward vs royal");

  // 9) 铺场终结者满格溢出惩罚：先攻击送掉随从腾格后再拍徒姬 / 伊斯坦戴德应优于直接溢出
  let midnm_full_cfg = TeLeafConfig {
    midnm_slot_overflow_w: 10.0,
    midnm_extra_pp_t5_w: 12.0,
    ..midnm_cat_cfg
  };
  let mut st_full_root = st_elf_root.clone();
  for k in 0..3 {
    let a = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("s-{k}"), false, None,
    );
    st_full_root.me.board_mut().push(a);
  }
  let root_full = TeRootSnapshot::from_state(&st_full_root, &midnm_full_cfg, &reg);
  let mut st_full_end = st_full_root.clone();
  for k in 3..5 {
    let a = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("e-{k}"), false, None,
    );
    st_full_end.me.board_mut().push(a);
  }
  let path_no_atk = [Action {
    action_type: "PLAY_CARD".into(),
    card_id_num: 10754110,
    ..Action::default()
  }];
  let path_atk_first = [
    Action { action_type: "ATTACK".into(), ..Action::default() },
    Action { action_type: "PLAY_CARD".into(), card_id_num: 10754110, ..Action::default() },
  ];
  let v_toh_no_atk = eval_te_leaf(&st_full_end, &path_no_atk, 0.0, &midnm_full_cfg, &root_full, &rs, &reg);
  let v_toh_atk_first = eval_te_leaf(&st_full_end, &path_atk_first, 0.0, &midnm_full_cfg, &root_full, &rs, &reg);
  assert!(
    v_toh_atk_first > v_toh_no_atk + 5.0,
    "attacking to free slots before Tohime ({}) should beat overflowing ({})",
    v_toh_atk_first,
    v_toh_no_atk
  );

  let path_ist_no_atk = [Action {
    action_type: "PLAY_CARD".into(),
    card_id_num: 10954110,
    ..Action::default()
  }];
  let path_ist_atk_first = [
    Action { action_type: "ATTACK".into(), ..Action::default() },
    Action { action_type: "PLAY_CARD".into(), card_id_num: 10954110, ..Action::default() },
  ];
  let v_ist_no_atk = eval_te_leaf(&st_full_end, &path_ist_no_atk, 0.0, &midnm_full_cfg, &root_full, &rs, &reg);
  let v_ist_atk_first = eval_te_leaf(&st_full_end, &path_ist_atk_first, 0.0, &midnm_full_cfg, &root_full, &rs, &reg);
  assert!(
    v_ist_atk_first > v_ist_no_atk + 15.0,
    "attacking to free slots before Istendad ({}) should beat overflowing ({})",
    v_ist_atk_first,
    v_ist_no_atk
  );

  // 10) 后手 T5 第1个额外PP未用惩罚
  let mut g_t5 = MockGame::new(&deck, &elf_deck, 508, Seat::Second, 45, None, None, &rs, &reg);
  g_t5.sides[0].board_mut().clear();
  g_t5.sides[1].board_mut().clear();
  g_t5.turn_by_side[0] = 5;
  g_t5.turn_by_side[1] = 5;
  g_t5.sides[0].resource = 0;
  g_t5.sides[0].max_resource = 5;
  let st_t5_root = g_t5.project_state(Side::Me, &rs);
  let root_t5 = TeRootSnapshot::from_state(&st_t5_root, &midnm_full_cfg, &reg);
  let mut st_t5_unused = st_t5_root.clone();
  st_t5_unused.me.extra_pp = Some(crate::core::state::ExtraPpState {
    available: true,
    pending: false,
    used_this_turn: false,
    uses: 0,
    total: Some(1),
  });
  let mut st_t5_used = st_t5_unused.clone();
  st_t5_used.me.extra_pp = Some(crate::core::state::ExtraPpState {
    available: false,
    pending: false,
    used_this_turn: false,
    uses: 1,
    total: Some(1),
  });
  let v_t5_unused = eval_te_leaf(&st_t5_unused, &[], 0.0, &midnm_full_cfg, &root_t5, &rs, &reg);
  let v_t5_used = eval_te_leaf(&st_t5_used, &[], 0.0, &midnm_full_cfg, &root_t5, &rs, &reg);
  assert!(
    v_t5_used > v_t5_unused + 8.0,
    "using 1st ExtraPP by T5 ({}) should beat wasting it ({})",
    v_t5_used,
    v_t5_unused
  );

  // 11) 怨灵（90051130）禁止吃进化/超进化 + 无核 SEP 保护（midnm_sep_guard_w）
  let v4_cfg = TeLeafConfig {
    midnm_sep_guard_w: 20.0,
    midnm_elf_board_w: 5.0,
    midnm_royal_board_w: 5.0,
    ..midnm_full_cfg.clone()
  };
  let ghost_sc = reg.get_by_id("90051130").expect("90051130");
  let mut g_v4_sep = MockGame::new(&deck, &elf_deck, 509, Seat::First, 45, None, None, &rs, &reg);
  g_v4_sep.sides[0].board_mut().clear();
  g_v4_sep.sides[1].board_mut().clear();
  g_v4_sep.turn_by_side[0] = 6;
  g_v4_sep.sides[0].sep_remaining = 2;
  g_v4_sep.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(raz_sc).to_hand_card(&rs))];
  let st_sep_root = g_v4_sep.project_state(Side::Me, &rs);
  let root_sep = TeRootSnapshot::from_state(&st_sep_root, &v4_cfg, &reg);

  let mut st_ghost_evo = st_sep_root.clone();
  st_ghost_evo.me.sep_remaining = 1;
  let mut ghost_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(ghost_sc).to_hand_card(&rs), &rs, &reg, "g-0", false, None,
  );
  ghost_u.super_evolved = true;
  ghost_u.evolved = true;
  st_ghost_evo.me.board_mut().push(ghost_u);

  let mut st_raz_sevo = st_sep_root.clone();
  st_raz_sevo.me.sep_remaining = 1;
  let mut raz_su = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, "rs-0", false, None,
  );
  raz_su.super_evolved = true;
  raz_su.evolved = true;
  st_raz_sevo.me.board_mut().push(raz_su);

  let v_sep_hold = eval_te_leaf(&st_sep_root, &[], 0.0, &v4_cfg, &root_sep, &rs, &reg);
  let v_raz_sevo = eval_te_leaf(&st_raz_sevo, &[], 0.0, &v4_cfg, &root_sep, &rs, &reg);
  let v_ghost_sevo = eval_te_leaf(&st_ghost_evo, &[], 0.0, &v4_cfg, &root_sep, &rs, &reg);
  assert!(
    v_sep_hold > v_raz_sevo + 20.0 && v_raz_sevo > v_ghost_sevo + 10.0,
    "holding SEP ({}) > non-core Raze SEVO ({}) > Ghost SEVO ({})",
    v_sep_hold, v_raz_sevo, v_ghost_sevo
  );

  // 12) 对精灵（midnm_elf_board_w）T6 清光敌场优于放任 3 怪站场
  let mut st_elf_3opp = st_sep_root.clone();
  for k in 0..3 {
    let f = crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("ef-{k}"), false, None,
    );
    std::sync::Arc::make_mut(&mut st_elf_3opp.opponent).board_mut().push(f);
  }
  let v_elf_0opp = eval_te_leaf(&st_sep_root, &[], 0.0, &v4_cfg, &root_sep, &rs, &reg);
  let v_elf_3opp = eval_te_leaf(&st_elf_3opp, &[], 0.0, &v4_cfg, &root_sep, &rs, &reg);
  assert!(
    v_elf_0opp > v_elf_3opp + 15.0,
    "clearing Elf board ({}) should strongly beat leaving 3 bodies ({})",
    v_elf_0opp, v_elf_3opp
  );

  // 13) 对皇家（midnm_royal_board_w）维持随从数不落后优于敌方宽场
  let mut g_v4_roy = MockGame::new(&deck, &royal_deck, 510, Seat::First, 45, None, None, &rs, &reg);
  g_v4_roy.sides[0].board_mut().clear();
  g_v4_roy.sides[1].board_mut().clear();
  g_v4_roy.turn_by_side[0] = 6;
  let st_roy_root = g_v4_roy.project_state(Side::Me, &rs);
  let root_roy = TeRootSnapshot::from_state(&st_roy_root, &v4_cfg, &reg);
  let mut st_roy_even = st_roy_root.clone();
  for k in 0..2 {
    st_roy_even.me.board_mut().push(crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("rm-{k}"), false, None,
    ));
    std::sync::Arc::make_mut(&mut st_roy_even.opponent).board_mut().push(crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("ro-{k}"), false, None,
    ));
  }
  let mut st_roy_behind = st_roy_root.clone();
  for k in 0..3 {
    std::sync::Arc::make_mut(&mut st_roy_behind.opponent).board_mut().push(crate::core::step_engine::build_unit_from_card(
      &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, format!("rb-{k}"), false, None,
    ));
  }
  let v_roy_even = eval_te_leaf(&st_roy_even, &[], 0.0, &v4_cfg, &root_roy, &rs, &reg);
  let v_roy_behind = eval_te_leaf(&st_roy_behind, &[], 0.0, &v4_cfg, &root_roy, &rs, &reg);
  assert!(
    v_roy_even > v_roy_behind + 10.0,
    "matching Royal board ({}) should beat trailing wide Royal board ({})",
    v_roy_even, v_roy_behind
  );

  // 14) 格莫瑞负权禁进化（含屏蔽 emblem_w）+ 优先猫咪/制造麻烦的唤灵师 + 短线持徒姬拍伊斯坦戴德仍奖 + 危急时1/1禁交SEP
  let tn_sc = reg.get_by_id("10552110").expect("10552110");
  let grem_sc = reg.get_by_id("11054120").expect("11054120");
  let neg_grem_cfg = TeLeafConfig {
    midnm_gremory_evo_w: -18.0,
    midnm_cat_evo_w: 24.0,
    emblem_w: 20.0,
    ..v4_cfg.clone()
  };

  let mut g_evo_prio = MockGame::new(&deck, &elf_deck, 511, Seat::Second, 45, None, None, &rs, &reg);
  g_evo_prio.sides[0].board_mut().clear();
  g_evo_prio.sides[1].board_mut().clear();
  g_evo_prio.turn_by_side[0] = 4;
  g_evo_prio.sides[0].resource = 4;
  g_evo_prio.sides[0].max_resource = 4;
  g_evo_prio.sides[0].ep_remaining = 2;
  g_evo_prio.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(tn_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(grem_sc).to_hand_card(&rs)),
  ];
  let st_prio_root = g_evo_prio.project_state(Side::Me, &rs);
  let root_prio = TeRootSnapshot::from_state(&st_prio_root, &neg_grem_cfg, &reg);

  let mut st_grem_evo = st_prio_root.clone();
  st_grem_evo.me.ep_remaining = 1;
  let mut grem_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(grem_sc).to_hand_card(&rs), &rs, &reg, "gr-0", false, None,
  );
  grem_u.evolved = true;
  st_grem_evo.me.board_mut().push(grem_u);
  std::sync::Arc::make_mut(&mut st_grem_evo.me.emblems).push(crate::core::state::Emblem {
    eid: 2,
    name: "末日变换·格莫瑞".into(),
    countdown: None,
    expired: false,
    body: String::new(),
    stacking: "replace".into(),
    grant_card_id: Some("11054120".into()),
    unfired: Vec::new(),
    sim_fired: Default::default(),
    effects: None,
  });

  let mut st_tn_evo = st_prio_root.clone();
  st_tn_evo.me.ep_remaining = 1;
  let mut tn_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(tn_sc).to_hand_card(&rs), &rs, &reg, "tn-0", false, None,
  );
  tn_u.evolved = true;
  st_tn_evo.me.board_mut().push(tn_u);

  let mut st_raz_only = st_prio_root.clone();
  st_raz_only.me.ep_remaining = 1;
  let mut raz_u2 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(raz_sc).to_hand_card(&rs), &rs, &reg, "rz-0", false, None,
  );
  raz_u2.evolved = true;
  st_raz_only.me.board_mut().push(raz_u2);

  let v_no_evo = eval_te_leaf(&st_prio_root, &[], 0.0, &neg_grem_cfg, &root_prio, &rs, &reg);
  let v_grem_evo = eval_te_leaf(&st_grem_evo, &[], 0.0, &neg_grem_cfg, &root_prio, &rs, &reg);
  let v_tn_evo = eval_te_leaf(&st_tn_evo, &[], 0.0, &neg_grem_cfg, &root_prio, &rs, &reg);
  let v_raz_only = eval_te_leaf(&st_raz_only, &[], 0.0, &neg_grem_cfg, &root_prio, &rs, &reg);
  assert!(v_grem_evo < v_no_evo - 15.0, "Gremory evo ({}) should be strongly penalized vs no-evo ({})", v_grem_evo, v_no_evo);
  assert!(v_tn_evo > v_raz_only + 25.0 && v_tn_evo > v_grem_evo + 40.0, "TN evo ({}) should beat Raze ({}) and Gremory ({})", v_tn_evo, v_raz_only, v_grem_evo);

  // 短线持徒姬但打出并超进化伊斯坦戴德仍获得奖励
  let mut st_elf_ist = st_elf_root.clone();
  st_elf_ist.me.sep_remaining = 1;
  std::sync::Arc::make_mut(&mut st_elf_ist.me.emblems).push(crate::core::state::Emblem {
    eid: 3,
    name: "伊斯坦戴德 对 玛尔奇盖特".into(),
    countdown: None,
    expired: false,
    body: String::new(),
    stacking: "replace".into(),
    grant_card_id: Some("10954110".into()),
    unfired: Vec::new(),
    sim_fired: Default::default(),
    effects: None,
  });
  let v_elf_ist = eval_te_leaf(&st_elf_ist, &[], 0.0, &neg_grem_cfg, &root_elf, &rs, &reg);
  let v_elf_base_waste = eval_te_leaf(&st_elf_waste, &[], 0.0, &neg_grem_cfg, &root_elf, &rs, &reg);
  assert!(
    v_elf_ist > v_elf_base_waste + 20.0,
    "short matchup Istendad SEVO even with Tohime in hand ({}) should beat non-core SEVO ({})",
    v_elf_ist, v_elf_base_waste
  );

  // 低血（!safe）下超进化 90051130 怨灵依然受重罚（-32）
  let mut st_unsafe_base = st_sep_root.clone();
  let mut big_foe = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(ist_sc).to_hand_card(&rs), &rs, &reg, "bf-0", false, None,
  );
  big_foe.attack = 25;
  std::sync::Arc::make_mut(&mut st_unsafe_base.opponent).board_mut().push(big_foe);
  let mut st_unsafe_ghost_sevo = st_unsafe_base.clone();
  st_unsafe_ghost_sevo.me.sep_remaining = 1;
  let mut ghost_su = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(ghost_sc).to_hand_card(&rs), &rs, &reg, "gu-0", false, None,
  );
  ghost_su.super_evolved = true;
  ghost_su.evolved = true;
  st_unsafe_ghost_sevo.me.board_mut().push(ghost_su);
  let v_unsafe_base = eval_te_leaf(&st_unsafe_base, &[], 0.0, &neg_grem_cfg, &root_sep, &rs, &reg);
  let v_unsafe_ghost = eval_te_leaf(&st_unsafe_ghost_sevo, &[], 0.0, &neg_grem_cfg, &root_sep, &rs, &reg);
  assert!(
    v_unsafe_base > v_unsafe_ghost + 25.0,
    "unsafe Ghost SEVO ({}) must still be heavily penalized vs base ({})",
    v_unsafe_ghost, v_unsafe_base
  );
}

#[test]
fn test_roster15_new_teleaf_plans() {
  use crate::decide::te_leaf::{eval_te_leaf, TeRootSnapshot};
  let (reg, rs) = load_ctx();

  // 1) 造物仇1: 种类奖励 & 先打造物再拍引擎的顺序惩罚
  let art_deck = load_deck("data/decks/svwb-复仇者-14.json");
  let art_cfg = TeLeafConfig {
    artifact_plan: true,
    artifact_type_w: 12.0,
    artifact_order_w: 16.0,
    artifact_core_evo_w: 18.0,
    ..Default::default()
  };
  let mut g_art = MockGame::new(&art_deck, &art_deck, 601, Seat::First, 45, None, None, &rs, &reg);
  g_art.sides[0].board_mut().clear();
  g_art.sides[1].board_mut().clear();
  let st_art0 = g_art.project_state(Side::Me, &rs);
  let root_art = TeRootSnapshot::from_state(&st_art0, &art_cfg, &reg);
  let mut st_art3 = st_art0.clone();
  for nm in ["解析的创造物", "古老的创造物", "神秘的创造物"] {
    st_art3.me.enter_log_mut().insert(nm.to_string(), vec!["创造物".to_string()]);
  }
  let v_art3 = eval_te_leaf(&st_art3, &[], 0.0, &art_cfg, &root_art, &rs, &reg);
  assert!(v_art3 > 40.0, "reaching 3 artifact types should get bonus + threshold bonus: {}", v_art3);
  let bad_order = [
    Action { action_type: "PLAY_CARD".into(), card_id: Some("90071130".into()), card_id_num: 90071130, ..Action::default() },
    Action { action_type: "PLAY_CARD".into(), card_id: Some("10774120".into()), card_id_num: 10774120, ..Action::default() },
  ];
  let good_order = [bad_order[1].clone(), bad_order[0].clone()];
  assert!(
    eval_te_leaf(&st_art3, &good_order, 0.0, &art_cfg, &root_art, &rs, &reg)
      > eval_te_leaf(&st_art3, &bad_order, 0.0, &art_cfg, &root_art, &rs, &reg),
    "engine before artifact play order should score higher"
  );

  // 2) 快攻梦魇1: 血量领先奖励 + 前期剩余 PP 罚分
  let aggro_deck = load_deck("data/decks/svwb-梦魇-16.json");
  let aggro_cfg = TeLeafConfig {
    aggro_nm_plan: true,
    aggro_nm_tempo_w: 10.0,
    aggro_nm_burn_evo_w: 16.0,
    aggro_nm_hp_lead_w: 6.0,
    ..Default::default()
  };
  let mut g_ag = MockGame::new(&aggro_deck, &aggro_deck, 602, Seat::First, 45, None, None, &rs, &reg);
  g_ag.turn_by_side[0] = 3;
  g_ag.sides[0].health = 18;
  g_ag.sides[1].health = 14;
  g_ag.sides[0].resource = 2;
  let raz_sc = reg.get_by_id("10751120").unwrap();
  let lim_sc = reg.get_by_id("10851130").unwrap();
  g_ag.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(lim_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(raz_sc).to_hand_card(&rs)),
  ];
  let st_ag0 = g_ag.project_state(Side::Me, &rs);
  let root_ag = TeRootSnapshot::from_state(&st_ag0, &aggro_cfg, &reg);
  let mut st_ag_spent = st_ag0.clone();
  st_ag_spent.me.resource = 0;
  assert!(
    eval_te_leaf(&st_ag_spent, &[], 0.0, &aggro_cfg, &root_ag, &rs, &reg)
      > eval_te_leaf(&st_ag0, &[], 0.0, &aggro_cfg, &root_ag, &rs, &reg),
    "spending PP rather than floating 2 PP with playable 2-drop should score higher"
  );

  // 3) 打脸龙: 打脸连击链奖励 + 弃牌弃掉波菈莱奖励 vs 弃掉终结卡罚分 + 全关零回归
  let fd_deck = load_deck("data/decks/svwb-龙-13.json");
  let fd_cfg = TeLeafConfig {
    face_dragon_plan: true,
    face_dragon_chain_w: 16.0,
    face_dragon_discard_guard_w: 14.0,
    face_dragon_core_evo_w: 20.0,
    ..Default::default()
  };
  let mut g_fd = MockGame::new(&fd_deck, &fd_deck, 603, Seat::First, 45, None, None, &rs, &reg);
  g_fd.turn_by_side[0] = 4;
  g_fd.sides[0].resource = 0;
  let gilva_sc = reg.get_by_id("11044120").unwrap();
  let band_sc = reg.get_by_id("10941110").unwrap();
  g_fd.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(gilva_sc).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(band_sc).to_hand_card(&rs)),
  ];
  let st_fd0 = g_fd.project_state(Side::Me, &rs);
  let root_fd = TeRootSnapshot::from_state(&st_fd0, &fd_cfg, &reg);
  let mut st_fd_hit = st_fd0.clone();
  st_fd_hit.me.attacked_leader_this_turn = true;
  assert!(
    eval_te_leaf(&st_fd_hit, &[], 0.0, &fd_cfg, &root_fd, &rs, &reg)
      > eval_te_leaf(&st_fd0, &[], 0.0, &fd_cfg, &root_fd, &rs, &reg),
    "attacking leader to keep face-dragon chain alive should be rewarded"
  );
  let off_cfg = TeLeafConfig::default();
  let off_root = TeRootSnapshot::from_state(&st_fd0, &off_cfg, &reg);
  assert_eq!(eval_te_leaf(&st_fd_hit, &[], 7.5, &off_cfg, &off_root, &rs, &reg), 7.5);
}

#[test]
fn test_trouble_necromancer_10552110_play_and_evolve() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let tn_sc = reg.get_by_id("10552110").expect("10552110");

  let mut g = MockGame::new(&deck, &deck, 701, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.turn_by_side[0] = 5;
  g.sides[0].resource = 5;
  g.sides[0].max_resource = 5;
  g.sides[0].ep_remaining = 2;
  g.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(tn_sc).to_hand_card(&rs))];

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[0].board.len(), 3, "入场曲应召出怨灵和骸骨士兵共3怪");
  let ghost_idx = g.sides[0]
    .board
    .iter()
    .position(|u| u.cid_num() == 90051130)
    .expect("应召出怨灵");
  assert!(
    g.sides[0].board.iter().any(|u| u.cid_num() == 90051110),
    "应召出骸骨士兵"
  );
  assert!(
    g.apply_to_side(
      Side::Me,
      &Action {
        action_type: "ATTACK".into(),
        attacker_index: Some(ghost_idx),
        target_kind: Some("LEADER".into()),
        ..Action::default()
      },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[1].health, 19, "怨灵具备疾驰可直接打脸");

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action {
        action_type: "EVOLVE".into(),
        attacker_index: Some(0),
        mode: Some("normal".into()),
        ..Action::default()
      },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[0].board.len(), 4, "进化时应再召出1个腐臭的僵尸");
  assert!(
    g.sides[0].board.iter().any(|u| u.cid_num() == 90051140),
    "场上应存在腐臭的僵尸"
  );
}

#[test]
fn test_sophina_10564110_turn_end_debuff_and_modes() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-主教-17.json");
  let sophina_sc = reg.get_by_id("10564110").expect("10564110");
  let angel_sc = reg.get_by_id("11002110").expect("11002110");
  let guard_sc = reg.get_by_id("10732120").expect("10732120");

  // 1) mode 0: 自进化成 4/4，回合末其他双方随从 -1/-1（敌方 1/1 死亡且索菲娜自身不受影响）
  let mut g = MockGame::new(&deck, &deck, 702, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.turn_by_side[0] = 4;
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.sides[0].ep_remaining = 2;

  let ally_before = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(angel_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "ally1",
    false,
    None,
  );
  g.sides[0].board_mut().push(ally_before);
  let mut foe_11 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(guard_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "foe11",
    false,
    None,
  );
  foe_11.attack = 1;
  foe_11.health = 1;
  foe_11.max_health = 1;
  let foe_33 = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(angel_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "foe33",
    false,
    None,
  );
  g.sides[1].board_mut().push(foe_11);
  g.sides[1].board_mut().push(foe_33);
  g.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(sophina_sc).to_hand_card(&rs))];

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), mode_index: Some(0), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[0].board.len(), 2);
  let soph = g.sides[0].board.iter().find(|u| u.cid_num() == 10564110).unwrap();
  assert!(soph.evolved, "mode 0 应自进化");
  assert_eq!((soph.attack, soph.health), (4, 4));
  assert_eq!(g.sides[0].ep_remaining, 2, "效果进化不消耗 EP");

  // 浅模拟和 MockGame end_turn 均应结算回合结束 -1/-1
  let end = super::decider::end_turn_action();
  let proj = crate::core::legality::apply_action_locally(&g.project_state(Side::Me, &rs), &end, &rs, &reg);
  let proj_soph = proj.me.board.iter().find(|u| u.cid_num() == 10564110).unwrap();
  assert_eq!((proj_soph.attack, proj_soph.health), (4, 4), "索菲娜自身不应减身材");
  assert_eq!(proj.opponent.board.len(), 1, "浅模拟敌方 1/1 应于回合末死亡");
  assert_eq!((proj.opponent.board[0].attack, proj.opponent.board[0].health), (1, 1), "敌方 2/2 减 -1/-1 = 1/1");

  assert!(g.apply_to_side(Side::Me, &end, &rs, &reg).ok);
  let g_soph = g.sides[0].board.iter().find(|u| u.cid_num() == 10564110).unwrap();
  let g_ally = g.sides[0].board.iter().find(|u| u.cid_num() == 11002110).unwrap();
  assert_eq!((g_soph.attack, g_soph.health), (4, 4));
  assert_eq!((g_ally.attack, g_ally.health), (1, 1), "己方其他 2/2 随从应 -1/-1");
  assert_eq!(g.sides[1].board.len(), 1, "敌方 1/1 应于回合末清场");
  assert_eq!((g.sides[1].board[0].attack, g.sides[1].board[0].health), (1, 1));

  // 2) mode 1: 随机使1个未进化其他【守护】随从进化并 +1/+1，索菲娜未进化回合末不减全场
  let mut g2 = MockGame::new(&deck, &deck, 703, Seat::First, 45, None, None, &rs, &reg);
  g2.sides[0].board_mut().clear();
  g2.sides[1].board_mut().clear();
  g2.turn_by_side[0] = 4;
  g2.sides[0].resource = 10;
  g2.sides[0].max_resource = 10;
  let ally_guard = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(guard_sc).to_hand_card(&rs),
    &rs,
    &reg,
    "allyG",
    false,
    None,
  );
  g2.sides[0].board_mut().push(ally_guard);
  g2.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(sophina_sc).to_hand_card(&rs))];

  assert!(
    g2.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), mode_index: Some(1), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  let g2_guard = g2.sides[0].board.iter().find(|u| u.cid_num() == 10732120).unwrap();
  let g2_soph = g2.sides[0].board.iter().find(|u| u.cid_num() == 10564110).unwrap();
  assert!(g2_guard.evolved, "mode 1 应进化其他未进化守护随从");
  assert_eq!((g2_guard.attack, g2_guard.health), (4, 6), "1/3 + 2/2进化 + 1/1 = 4/6");
  assert!(!g2_soph.evolved, "mode 1 索菲娜自身不进化");
  assert!(g2.apply_to_side(Side::Me, &end, &rs, &reg).ok);
  assert_eq!(g2.sides[0].board.iter().find(|u| u.cid_num() == 10732120).unwrap().health, 6, "未进化索菲娜回合末不触发 -1/-1");
}

#[test]
fn test_rituelle_10864120_emblem_summons_evolved() {
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-主教-17.json");
  let rit_sc = reg.get_by_id("10864120").expect("10864120");

  let mut g = MockGame::new(&deck, &deck, 704, Seat::First, 45, None, None, &rs, &reg);
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.turn_by_side[0] = 5;
  g.sides[0].resource = 10;
  g.sides[0].max_resource = 10;
  g.sides[0].ep_remaining = 2;
  g.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(rit_sc).to_hand_card(&rs))];

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "PLAY_CARD".into(), hand_index: Some(0), mode_index: Some(1), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert_eq!(g.sides[1].health, 17, "mode 1 应对敌方主战者造成 3 点伤害");
  assert_eq!(g.sides[0].board.len(), 1);
  assert_eq!(g.sides[0].board[0].health, 1, "入场曲应对本随从造成 3 点伤害 (4-3=1)");

  assert!(
    g.apply_to_side(
      Side::Me,
      &Action { action_type: "EVOLVE".into(), attacker_index: Some(0), mode: Some("normal".into()), ..Action::default() },
      &rs,
      &reg,
    ).ok
  );
  assert!(
    g.sides[0].emblems.iter().any(|e| !e.expired && e.name == "希望的光彩·莉迪耶尔"),
    "进化应获得莉迪耶尔纹章"
  );
  g.sides[0].board_mut().clear();
  let evos_before = g.sides[0].counters.get("evolved").copied().unwrap_or(0);

  // 浅模拟 end_turn 同步验证
  let proj = crate::core::legality::apply_action_locally(&g.project_state(Side::Me, &rs), &super::decider::end_turn_action(), &rs, &reg);
  assert!(!proj.me.board.iter().any(|u| u.cid_num() == 10864120), "不能提前触发下个己方回合的倒计时");
  let start = crate::core::legality::settle_to_opp_draw(&g.project_state(Side::Opponent, &rs), &rs, &reg);
  let proj_revived = start.opponent.board.iter().find(|u| u.cid_num() == 10864120).expect("浅模拟吟唱1纹章应召出莉迪耶尔");
  assert!(proj_revived.evolved);
  assert_eq!((proj_revived.attack, proj_revived.health), (4, 6));

  g.tick_countdowns(Side::Me, &rs, &reg);
  let revived = g.sides[0].board.iter().find(|u| u.cid_num() == 10864120).expect("吟唱1纹章谢幕曲应召唤莉迪耶尔");
  assert!(revived.evolved, "纹章召出的莉迪耶尔应为进化后状态");
  assert_eq!((revived.attack, revived.health), (4, 6), "不触发入场曲自伤，应为 4/6 进化体");
  assert_eq!(g.sides[0].counters.get("evolved").copied().unwrap_or(0), evos_before + 1, "应计数一次进化且不循环触发进化时纹章");
  assert_eq!(g.sides[0].emblems.iter().filter(|e| e.name == "希望的光彩·莉迪耶尔").count(), 0, "纹章召唤不触发进化时能力");
}

#[test]
fn test_rabbit_and_lala_new_teleaf_knobs() {
  use crate::decide::te_leaf::{eval_te_leaf, TeLeafConfig, TeRootSnapshot};
  let (reg, rs) = load_ctx();

  // 1) 兔教新参数：rabbit_core_guard_w, rabbit_testimony_mode0_w, rabbit_plan_w
  let d_rb = load_deck("data/decks/svwb-主教-17.json");
  let mut g_rb = MockGame::new(&d_rb, &d_rb, 705, Seat::First, 45, None, None, &rs, &reg);
  g_rb.turn_by_side[0] = 6;
  g_rb.sides[0].health = 8;
  g_rb.sides[0].board_mut().clear();
  g_rb.sides[1].board_mut().clear();
  g_rb.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("10564110").unwrap()).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("11063310").unwrap()).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("10864110").unwrap()).to_hand_card(&rs)),
  ];
  let foe_u = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(reg.get_by_id("10861110").unwrap()).to_hand_card(&rs),
    &rs,
    &reg,
    "f1",
    false,
    None,
  );
  g_rb.sides[1].board_mut().push(foe_u);
  let st_rb0 = g_rb.project_state(Side::Me, &rs);

  let rb_cfg = TeLeafConfig {
    rabbit_core_guard_w: 14.0,
    rabbit_testimony_mode0_w: 12.0,
    rabbit_plan_w: 12.0,
    ..TeLeafConfig::default()
  };
  let root_rb = TeRootSnapshot::from_state(&st_rb0, &rb_cfg, &reg);

  // mode 1 在手牌 <=5 且无低费饲料时应受到惩罚，低于 mode 0（未带纹章且有敌方随从）
  let act_m0 = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(1),
    card_id: Some("11063310".into()),
    mode_index: Some(0),
    ..Action::default()
  };
  let act_m1 = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(1),
    card_id: Some("11063310".into()),
    mode_index: Some(1),
    ..Action::default()
  };
  assert!(
    eval_te_leaf(&st_rb0, &[act_m0.clone()], 0.0, &rb_cfg, &root_rb, &rs, &reg)
      > eval_te_leaf(&st_rb0, &[act_m1.clone()], 0.0, &rb_cfg, &root_rb, &rs, &reg),
    "无饲料且手牌<=5时徒然的证言 mode 0 应严格优于 mode 1"
  );

  // 核心卡索菲娜在无打出动作却从手牌消失应罚分
  let mut st_vanished = st_rb0.clone();
  st_vanished.me.hand_mut().unwrap().remove(0);
  assert!(
    eval_te_leaf(&st_vanished, &[act_m1], 0.0, &rb_cfg, &root_rb, &rs, &reg) < -10.0,
    "意外吞掉索菲娜核心应触发 rabbit_core_guard_w 罚分"
  );

  // 全 0 默认配置必须精确返回 base_v 逐位不变
  let off_cfg = TeLeafConfig::default();
  let off_root = TeRootSnapshot::from_state(&st_rb0, &off_cfg, &reg);
  assert_eq!(eval_te_leaf(&st_vanished, &[act_m0], 13.25, &off_cfg, &off_root, &rs, &reg), 13.25);

  // 2) 拉拉证据土新参数：chimera_order_w, chimera_sigil_gate_w, lala_sigil_ramp_w, lala_t56_push_w
  let d_lala = load_deck("data/decks/zzzzz-meta-巫师-拉拉证据土.json");
  let mut g_la = MockGame::new(&d_lala, &d_lala, 706, Seat::Second, 45, None, None, &rs, &reg);
  g_la.turn_by_side[0] = 5;
  g_la.sides[0].resource = 5;
  g_la.sides[0].max_resource = 5;
  g_la.sides[0].health = 18;
  g_la.sides[0].board_mut().clear();
  g_la.sides[1].board_mut().clear();
  if let Some(xp) = g_la.sides[0].extra_pp.as_mut() {
    xp.available = true;
    xp.used_this_turn = false;
  }
  // 场上放 2 层土之印
  let mut sig = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(reg.get_by_id("10031210").unwrap()).to_hand_card(&rs),
    &rs,
    &reg,
    "sig0",
    false,
    None,
  );
  sig.stack = Some(2);
  g_la.sides[0].amulets_mut().push(sig);
  g_la.hands[0] = vec![
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("10734110").unwrap()).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("11034120").unwrap()).to_hand_card(&rs)),
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("10732120").unwrap()).to_hand_card(&rs)),
  ];
  let st_la0 = g_la.project_state(Side::Me, &rs);

  let la_cfg = TeLeafConfig {
    chimera_order_w: 16.0,
    chimera_sigil_gate_w: 10.0,
    lala_sigil_ramp_w: 6.0,
    lala_t56_push_w: 18.0,
    ..TeLeafConfig::default()
  };
  let root_la = TeRootSnapshot::from_state(&st_la0, &la_cfg, &reg);
  assert!(root_la.lala_ready_t560, "后手T5持有ExPP与土印时应识别为 lala_ready_t560");

  // 顺序对比：先甜蜜猎食者再奇美拉 vs 先奇美拉再甜蜜猎食者
  let act_chi = Action { action_type: "PLAY_CARD".into(), card_id: Some("11034120".into()), ..Action::default() };
  let act_swp = Action { action_type: "PLAY_CARD".into(), card_id: Some("10732120".into()), ..Action::default() };
  assert!(
    eval_te_leaf(&st_la0, &[act_swp.clone(), act_chi.clone()], 0.0, &la_cfg, &root_la, &rs, &reg)
      > eval_te_leaf(&st_la0, &[act_chi, act_swp], 0.0, &la_cfg, &root_la, &rs, &reg),
    "先叠土再拍奇美拉必须严格高于先奇美拉后叠土"
  );
  // T5 跳币拍出拉拉获纹章应远优于不出拉拉
  let act_lala = Action { action_type: "PLAY_CARD".into(), card_id: Some("10734110".into()), ..Action::default() };
  let mut st_lala_emb = st_la0.clone();
  st_lala_emb.me.emblems_mut().push(crate::core::state::Emblem {
    eid: 1,
    name: "万食的安纳提玛·拉拉安瑟姆".into(),
    ..Default::default()
  });
  assert!(
    eval_te_leaf(&st_lala_emb, &[act_lala], 0.0, &la_cfg, &root_la, &rs, &reg)
      > eval_te_leaf(&st_la0, &[], 0.0, &la_cfg, &root_la, &rs, &reg),
    "T5-T6 满足条件拍拉拉得纹章必须高于未下拉拉"
  );
}

#[test]
fn test_tempoelf_and_horizontal_summon_fixes() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::{grant_flags as gf, Unit};
  use std::sync::Arc;

  let (reg, rs) = load_ctx();
  let deck = load_deck("data/training-decks/wgp2026-beita-tempoelf.json");
  let deck_art = load_deck("data/decks/z-meta-复仇者-融合仇2.json");
  let hand_of = |id: &str| {
    Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs))
  };
  let end_act = || super::decider::end_turn_action();
  let check_sync = |g: &mut MockGame, act: &Action| -> crate::core::state::GameState {
    let st0 = g.project_state(Side::Me, &rs);
    let sim = apply_action_locally(&st0, act, &rs, &reg);
    let r = g.apply_to_side(Side::Me, act, &rs, &reg);
    assert!(r.ok, "apply_to_side failed {:?}: {:?}", act.action_type, r.note);
    sim
  };

  // 1) 蒂亚 (10814120) 产伊芙 (90014110)：爆能4、进化、队友Buff、每回合1次、次回合刷新
  {
    // 1a) 爆能 4 触发产伊芙
    let mut g = MockGame::new(&deck, &deck, 11, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [4, 4];
    g.sides[0].resource = 4;
    g.sides[0].max_resource = 4;
    g.sides[0].board_mut().clear();
    g.hands[0] = vec![hand_of("10814120")];
    let play0 = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      ..Action::default()
    };
    let sim = check_sync(&mut g, &play0);
    for h in [sim.me.hand_slice(), g.hands[0].as_slice()] {
      assert_eq!(h.len(), 1);
      assert_eq!(h[0].card_id.as_ref(), "90014110");
      assert_eq!(h[0].original_cost, Some(3));
      assert_eq!(h[0].attack, 3);
      assert_eq!(h[0].health, 3);
    }

    // 1b) 2费拍蒂亚 -> 进化蒂亚产伊芙 -> 同回合再给蒂亚+1/+1不再产第二只 -> 敌回合结束回自己回合后再Buff重新触发
    let mut g2 = MockGame::new(&deck, &deck, 12, Seat::First, 45, None, None, &rs, &reg);
    g2.turn_by_side = [5, 5];
    g2.sides[0].resource = 2;
    g2.sides[0].max_resource = 10;
    g2.sides[0].ep_remaining = 2;
    g2.sides[0].board_mut().clear();
    g2.hands[0] = vec![hand_of("10814120"), hand_of("10814120"), hand_of("10814120")];
    let sim_p = check_sync(&mut g2, &play0);
    assert_eq!(sim_p.me.hand_slice().len(), 2);
    assert_eq!(g2.hands[0].len(), 2);

    let evo = Action {
      action_type: "EVOLVE".into(),
      attacker_index: Some(0),
      mode: Some("normal".into()),
      ..Action::default()
    };
    let sim_e = check_sync(&mut g2, &evo);
    for h in [sim_e.me.hand_slice(), g2.hands[0].as_slice()] {
      assert_eq!(h.iter().filter(|c| c.card_id.as_ref() == "90014110").count(), 1);
    }

    // 同回合再拍第二只蒂亚（4费爆能4）：新蒂亚产1张，旧蒂亚同回合已用过次数不再额外多产（总共新增1张=手牌伊芙共2张）
    g2.sides[0].resource = 4;
    let sim_p2 = check_sync(&mut g2, &play0);
    for h in [sim_p2.me.hand_slice(), g2.hands[0].as_slice()] {
      assert_eq!(h.iter().filter(|c| c.card_id.as_ref() == "90014110").count(), 2);
    }

    // 切到下一己方回合，再打第三只蒂亚（4费爆能4）给全员+1/+1：前两只蒂亚在新回合都刷新并各产1张伊芙（+新蒂亚1张=+3张，总计5张）
    g2.hands[1].clear();
    g2.piles[1].clear();
    assert!(g2.do_me_action(&end_act(), None, &rs, &reg).ok);
    g2.sides[0].resource = 10;
    g2.hands[0].retain(|c| c.card_id.as_ref() == "10814120" || c.card_id.as_ref() == "90014110");
    let before_eves = g2.hands[0]
      .iter()
      .filter(|c| c.card_id.as_ref() == "90014110")
      .count();
    let sim_p3 = check_sync(&mut g2, &play0);
    for h in [sim_p3.me.hand_slice(), g2.hands[0].as_slice()] {
      let after_eves = h.iter().filter(|c| c.card_id.as_ref() == "90014110").count();
      assert_eq!(after_eves - before_eves, 3);
    }
  }

  // 2) 诺榭 (11014110) 双召搭档犬 (original_cost=4) + 好奇的老鼠 (11012110, original_cost=1 且满足1费>=2变3/2)
  {
    let mut g = MockGame::new(&deck, &deck, 13, Seat::First, 45, None, None, &rs, &reg);
    g.sides[0].resource = 6;
    g.sides[0].max_resource = 6;
    let f1 = Unit::from_json(
      &json!({"uid":"f1","cardId":"90011110","name":"妖精","type":"follower","cost":1,"originalCost":1,"attack":1,"health":1,"maxHealth":1}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap();
    let a1 = Unit::from_json(
      &json!({"uid":"a1","cardId":"10503210","name":"大游戏世界","type":"amulet","cost":1,"originalCost":1,"countdown":3}),
      crate::core::state::CardType::Amulet,
      &reg,
    )
    .unwrap();
    g.sides[0].board = Arc::new(vec![f1]);
    g.sides[0].amulets = Arc::new(vec![a1]);
    g.hands[0] = vec![hand_of("11014110")];
    let sim = check_sync(
      &mut g,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      },
    );
    for b in [&sim.me.board, &g.sides[0].board] {
      let dog = b.iter().find(|u| u.cid_num() == 11013110).expect("partner dog");
      assert_eq!(dog.original_cost, 4);
      let mouse = b.iter().find(|u| u.cid_num() == 11012110).expect("mouse");
      assert_eq!(mouse.original_cost, 1);
      assert_eq!((mouse.attack, mouse.health), (3, 2), "mouse must buff to 3/2");
    }
  }

  // 3) 鸟兽述怀 (11012310) 纹章己方回合开始召鼠 original_cost=1 且变 3/2
  {
    let mut g = MockGame::new(&deck, &deck, 14, Seat::First, 45, None, None, &rs, &reg);
    g.sides[0].resource = 5;
    g.sides[0].max_resource = 5;
    g.sides[0].board = Arc::new(vec![Unit::from_json(
      &json!({"uid":"f1","cardId":"90011110","name":"妖精","type":"follower","cost":1,"originalCost":1,"attack":1,"health":1,"maxHealth":1}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap()]);
    g.sides[0].amulets_mut().clear();
    g.hands[0] = vec![hand_of("11012310")];
    let sim_p = check_sync(
      &mut g,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      },
    );
    assert_eq!(sim_p.me.amulets.len(), 1);
    assert_eq!(sim_p.me.amulets[0].original_cost, 1);
    g.hands[1].clear();
    g.piles[1].clear();
    let sim_opp = g.project_state(Side::Opponent, &rs);
    let sim_e = apply_action_locally(&g.project_state(Side::Me, &rs), &end_act(), &rs, &reg);
    assert!(g.do_me_action(&end_act(), None, &rs, &reg).ok);
    assert!(!sim_e.me.board.iter().any(|u|u.cid_num()==11012110), "回合结束不能提前召唤下回合的老鼠");
    let next = crate::core::legality::settle_to_opp_draw(&sim_opp, &rs, &reg);
    for b in [&next.opponent.board, &g.sides[0].board] {
      let mouse = b.iter().find(|u| u.cid_num() == 11012110).expect("emblem mouse");
      assert_eq!(mouse.original_cost, 1);
      assert_eq!((mouse.attack, mouse.health), (3, 2));
    }
  }

  // 4) 横向修复回归：涂鸦师双召、解析创造物召唤抽1、个性店主回血、毁灭怪腕融合打8、梦魇骸骨亡者+梦魇、波菈莱弃牌召唤
  {
    // 4a) 涂鸦师 10772120 + 个性店主 10771110
    let mut g = MockGame::new(&deck_art, &deck_art, 15, Seat::First, 45, None, None, &rs, &reg);
    g.sides[0].health = 10;
    g.sides[0].max_health = 20;
    g.sides[0].resource = 6;
    g.sides[0].max_resource = 6;
    for nm in ["解析的创造物", "古老的创造物", "神秘的创造物"] {
      g.sides[0]
        .enter_log_mut()
        .insert(nm.to_string(), vec!["创造物".to_string()]);
    }
    let shop = Unit::from_json(
      &json!({"uid":"shop","cardId":"10771110","name":"个性店主","type":"follower","cost":4,"originalCost":4,"attack":3,"health":3,"maxHealth":3}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap();
    g.sides[0].board = Arc::new(vec![shop]);
    g.sides[1].board = Arc::new(vec![Unit::from_json(
      &json!({"uid":"efoe","cardId":"10911110","type":"follower","cost":1,"attack":2,"health":2,"maxHealth":2}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap()]);
    g.hands[0] = vec![hand_of("10772120")];
    let sim = check_sync(
      &mut g,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        target_index: Some(0),
        target_zone: Some("foe".into()),
        ..Action::default()
      },
    );
    for (hp, b) in [(sim.me.health, &sim.me.board), (g.sides[0].health, &g.sides[0].board)] {
      assert_eq!(hp, 12, "个性店主应在古老+神秘2个创造物进场时回2血");
      let anc = b.iter().find(|u| u.cid_num() == 90071140).expect("古老的创造物");
      assert_eq!(anc.original_cost, 1);
      assert!(anc.tribe.iter().any(|t| t == "创造物"));
      assert_ne!(anc.grants & gf::RUSH, 0);
      assert!(b.iter().any(|u| u.cid_num() == 90071150 && u.tribe.iter().any(|t| t == "创造物")));
    }

    // 4b) 解析的创造物 (90071130) 经由双子无人机少女 (10971120) 召唤进场也触发抽 1
    let mut g_ana = MockGame::new(&deck_art, &deck_art, 16, Seat::First, 45, None, None, &rs, &reg);
    g_ana.sides[0].resource = 4;
    g_ana.sides[0].max_resource = 4;
    g_ana.sides[0].board_mut().clear();
    g_ana.hands[0] = vec![hand_of("10971120")];
    let before_deck = g_ana.piles[0].len() as i32;
    let sim_ana = check_sync(
      &mut g_ana,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      },
    );
    assert_eq!(sim_ana.me.deck_count, Some(before_deck - 1));
    assert_eq!(g_ana.hands[0].len(), 1);

    // 4c) 毁灭怪腕 (11072310) 融合召物证且打 8
    let mut g_arm = MockGame::new(&deck_art, &deck_art, 17, Seat::First, 45, None, None, &rs, &reg);
    g_arm.sides[0].resource = 5;
    g_arm.sides[0].max_resource = 5;
    g_arm.sides[0].amulets_mut().clear();
    g_arm.sides[1].board = Arc::new(vec![Unit::from_json(
      &json!({"uid":"big","cardId":"10911110","type":"follower","cost":5,"attack":5,"health":8,"maxHealth":8}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap()]);
    g_arm.hands[0] = vec![hand_of("11072310"), hand_of("10503210")];
    let fuse_act = enumerate_actions(&g_arm.project_state(Side::Me, &rs), &rs, &reg)
      .into_iter()
      .find(|a| a.action_type == "FUSION")
      .expect("FUSION legal");
    let sim_f = check_sync(&mut g_arm, &fuse_act);
    assert_eq!(sim_f.me.amulets.len(), 1);
    assert_eq!(g_arm.sides[0].amulets.len(), 1);
    let sim_aoe = check_sync(
      &mut g_arm,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      },
    );
    assert!(sim_aoe.opponent.board.is_empty());
    assert!(g_arm.sides[1].board.is_empty());

    // 4d) 梦魇 10752310 召唤骸骨士兵带 tribe=["亡者"], cls="梦魇"
    let mut g_nm = MockGame::new(&deck, &deck, 18, Seat::First, 45, None, None, &rs, &reg);
    g_nm.sides[0].resource = 7;
    g_nm.sides[0].max_resource = 7;
    g_nm.sides[0].board_mut().clear();
    g_nm.hands[0] = vec![hand_of("10752310")];
    let sim_nm = check_sync(
      &mut g_nm,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      },
    );
    for b in [&sim_nm.me.board, &g_nm.sides[0].board] {
      let skel = b.iter().find(|u| u.cid_num() == 90051110).expect("骸骨士兵");
      assert!(skel.tribe.iter().any(|t| t == "亡者"));
      assert_eq!(skel.cls.as_ref(), "梦魇");
      assert!(skel.evolved);
    }

    // 4e) 波菈莱 (10644120) 被弃牌后召唤进场
    let mut g_dis = MockGame::new(&deck, &deck, 19, Seat::First, 45, None, None, &rs, &reg);
    g_dis.sides[0].resource = 3;
    g_dis.sides[0].max_resource = 3;
    g_dis.sides[0].board_mut().clear();
    g_dis.hands[0] = vec![hand_of("10641110"), hand_of("10644120")];
    let sim_dis = check_sync(
      &mut g_dis,
      &Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        target_hand_index: Some(1),
        ..Action::default()
      },
    );
    for b in [&sim_dis.me.board, &g_dis.sides[0].board] {
      assert!(b.iter().any(|u| u.cid_num() == 10644120), "弃波菈莱应将其召唤至战场");
    }
  }
}

#[test]
fn test_tempo_elf_plan_teleaf() {
  use crate::core::state::Unit;
  use crate::decide::te_leaf::{eval_te_leaf, TeLeafConfig, TeRootSnapshot};
  use std::sync::Arc;

  let (reg, rs) = load_ctx();
  let deck = load_deck("data/training-decks/wgp2026-beita-tempoelf.json");
  let hand_of = |id: &str| {
    Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs))
  };
  let unit = |id: &str, uid: &str, atk: i32, hp: i32| {
    Unit::from_json(
      &json!({"uid":uid,"cardId":id,"type":"follower","cost":1,"originalCost":1,"attack":atk,"health":hp,"maxHealth":hp}),
      crate::core::state::CardType::Follower,
      &reg,
    )
    .unwrap()
  };

  let cfg: TeLeafConfig = serde_json::from_value(json!({
    "tempoElfPlan": true,
    "comboGateW": 8.0
  }))
  .unwrap();
  assert!(cfg.tempo_elf_plan && cfg.is_active());

  // 1) 曲千代面对 >=2 敌怪时：combo>=3 必须明显高于 combo<3 硬拍
  let mut g1 = MockGame::new(&deck, &deck, 31, Seat::First, 45, None, None, &rs, &reg);
  g1.turn_by_side[0] = 5;
  g1.sides[0].resource = 5;
  g1.sides[0].max_resource = 5;
  g1.sides[0].board_mut().clear();
  g1.sides[1].board = Arc::new(vec![unit("10911110", "e1", 2, 2), unit("10911110", "e2", 2, 2)]);
  g1.hands[0] = vec![hand_of("90011110"), hand_of("90011110"), hand_of("10914110")];
  let st1 = g1.project_state(Side::Me, &rs);
  let root1 = TeRootSnapshot::from_state(&st1, &cfg, &reg);
  let a_f1 = Action { action_type: "PLAY_CARD".into(), card_id: Some("90011110".into()), ..Action::default() };
  let a_qu = Action { action_type: "PLAY_CARD".into(), card_id: Some("10914110".into()), ..Action::default() };
  let mut st1_c3 = st1.clone();
  Arc::make_mut(&mut st1_c3.opponent).board_mut().clear();
  let mut st1_raw = st1.clone();
  st1_raw.me.board_mut().push(unit("10914110", "qu1", 2, 2));
  assert!(
    eval_te_leaf(&st1_c3, &[a_f1.clone(), a_f1.clone(), a_qu.clone()], 0.0, &cfg, &root1, &rs, &reg)
      > eval_te_leaf(&st1_raw, &[a_qu.clone()], 0.0, &cfg, &root1, &rs, &reg),
    "曲千代凑齐连击3必须高于面对2怪裸拍"
  );

  // 2) 倒吊人进化弃核心护栏：手里有诺榭且4手牌时进化倒吊人必须被重罚
  let mut g2 = MockGame::new(&deck, &deck, 32, Seat::First, 45, None, None, &rs, &reg);
  g2.turn_by_side[0] = 5;
  g2.sides[0].board = Arc::new(vec![unit("10514110", "hm0", 3, 3)]);
  g2.sides[1].board_mut().clear();
  g2.hands[0] = vec![hand_of("11014110"), hand_of("10814110"), hand_of("10914110"), hand_of("10501110")];
  let st2 = g2.project_state(Side::Me, &rs);
  let root2 = TeRootSnapshot::from_state(&st2, &cfg, &reg);
  let mut st2_evo = st2.clone();
  st2_evo.me.board_mut()[0].evolved = true;
  st2_evo.me.hand_mut().as_mut().unwrap().clear();
  st2_evo.me.hand_count = 5;
  assert!(
    eval_te_leaf(&st2, &[], 0.0, &cfg, &root2, &rs, &reg)
      > eval_te_leaf(&st2_evo, &[Action { action_type: "EVOLVE".into(), ..Action::default() }], 0.0, &cfg, &root2, &rs, &reg),
    "手握核心牌与4手牌时进化倒吊人必须受罚"
  );

  // 3) 大游戏世界 T5+ 晚拍抑制
  let mut g3 = MockGame::new(&deck, &deck, 33, Seat::First, 45, None, None, &rs, &reg);
  g3.turn_by_side[0] = 6;
  g3.sides[0].board_mut().clear();
  g3.sides[0].amulets_mut().clear();
  g3.sides[1].board_mut().clear();
  g3.hands[0] = vec![hand_of("10503210")];
  let st3 = g3.project_state(Side::Me, &rs);
  let root3 = TeRootSnapshot::from_state(&st3, &cfg, &reg);
  let mut st3_world = st3.clone();
  st3_world.me.amulets_mut().push(
    Unit::from_json(
      &json!({"uid":"w1","cardId":"10503210","type":"amulet","cost":1,"originalCost":1,"countdown":4}),
      crate::core::state::CardType::Amulet,
      &reg,
    )
    .unwrap(),
  );
  let a_world = Action { action_type: "PLAY_CARD".into(), card_id: Some("10503210".into()), ..Action::default() };
  assert!(
    eval_te_leaf(&st3, &[], 0.0, &cfg, &root3, &rs, &reg)
      > eval_te_leaf(&st3_world, &[a_world.clone()], 0.0, &cfg, &root3, &rs, &reg),
    "T6 晚拍未爆大游戏世界应受抑制"
  );

  // 4) 诺榭超进化优先 vs 1 费白板交超进化
  let mut g4 = MockGame::new(&deck, &deck, 34, Seat::First, 45, None, None, &rs, &reg);
  g4.turn_by_side[0] = 7;
  g4.sides[0].sep_remaining = 1;
  g4.sides[0].board = Arc::new(vec![unit("10501110", "w0", 1, 1)]);
  g4.sides[1].board_mut().clear();
  g4.hands[0] = vec![hand_of("11014110")];
  let st4 = g4.project_state(Side::Me, &rs);
  let root4 = TeRootSnapshot::from_state(&st4, &cfg, &reg);
  let a_no = Action { action_type: "PLAY_CARD".into(), card_id: Some("11014110".into()), ..Action::default() };
  let a_sevo = Action { action_type: "EVOLVE".into(), mode: Some("super".into()), super_evolve: Some(true), ..Action::default() };
  let mut st4_good = st4.clone();
  let mut noshe_sevo = unit("11014110", "n1", 8, 7);
  noshe_sevo.evolved = true;
  noshe_sevo.super_evolved = true;
  st4_good.me.board_mut().push(noshe_sevo);
  st4_good.me.sep_remaining = 0;

  let mut st4_bad = st4.clone();
  st4_bad.me.board_mut()[0].evolved = true;
  st4_bad.me.board_mut()[0].super_evolved = true;
  st4_bad.me.board_mut().push(unit("11014110", "n1", 5, 4));
  st4_bad.me.sep_remaining = 0;

  assert!(
    eval_te_leaf(&st4_good, &[a_no.clone(), a_sevo.clone()], 0.0, &cfg, &root4, &rs, &reg)
      > eval_te_leaf(&st4_bad, &[a_sevo, a_no.clone()], 0.0, &cfg, &root4, &rs, &reg),
    "打出诺榭时必须把超进化交给诺榭而非1费白板"
  );

  // 5) 先打老鼠再补1费触发顺序罚分；且去掉无条件1c>=2奖励后，老鼠换掉敌方3/2不再反被扣分
  let mut g5 = MockGame::new(&deck, &deck, 35, Seat::First, 45, None, None, &rs, &reg);
  g5.turn_by_side[0] = 3;
  g5.sides[0].board = Arc::new(vec![unit("90011110", "f0", 1, 1), unit("11012110", "m0", 3, 2)]);
  g5.sides[1].board = Arc::new(vec![unit("10911110", "e0", 3, 2)]);
  g5.hands[0] = vec![hand_of("90011110"), hand_of("11012110")];
  let mut st5_before = g5.project_state(Side::Me, &rs);
  st5_before.me.board_mut().truncate(1);
  let root5 = TeRootSnapshot::from_state(&st5_before, &cfg, &reg);
  let a_ms = Action { action_type: "PLAY_CARD".into(), card_id: Some("11012110".into()), ..Action::default() };
  let st5_same_end = g5.project_state(Side::Me, &rs);
  assert!(
    eval_te_leaf(&st5_same_end, &[a_f1.clone(), a_ms.clone()], 0.0, &cfg, &root5, &rs, &reg)
      > eval_te_leaf(&st5_same_end, &[a_ms, a_f1], 0.0, &cfg, &root5, &rs, &reg),
    "同一终局场面下，先垫1费再打老鼠必须严格优于先打老鼠后垫1费"
  );
  let mut st5_traded = g5.project_state(Side::Me, &rs);
  st5_traded.me.board_mut().truncate(1); // 老鼠换掉敌方3/2后己方仅剩1个1费随从
  Arc::make_mut(&mut st5_traded.opponent).board_mut().clear();
  let st5_idle = g5.project_state(Side::Me, &rs); // 2个1费但放任敌方3/2存活
  let sc_traded = eval_te_leaf(&st5_traded, &[], 0.0, &cfg, &root5, &rs, &reg);
  let sc_idle = eval_te_leaf(&st5_idle, &[], 0.0, &cfg, &root5, &rs, &reg);
  assert!(
    (sc_traded - sc_idle).abs() < 1e-6,
    "去掉无条件1c>=2奖分后，老鼠换掉敌方随从使1费降到<2不应再被额外扣分: traded={} idle={}",
    sc_traded,
    sc_idle
  );

  // 6) 先手T6超进化未解锁时拍诺榭，不受+14未超进化惩罚；T6大游戏世界助曲千代c3时不吃晚拍罚分
  let mut g6 = MockGame::new(&deck, &deck, 36, Seat::First, 45, None, None, &rs, &reg);
  g6.turn_by_side[0] = 6;
  g6.sides[0].sep_remaining = 2;
  g6.sides[0].board_mut().clear();
  g6.sides[1].board_mut().clear();
  g6.hands[0] = vec![hand_of("11014110")];
  let st6 = g6.project_state(Side::Me, &rs);
  let root6 = TeRootSnapshot::from_state(&st6, &cfg, &reg);
  let mut st6_played = st6.clone();
  st6_played.me.hand_mut().as_mut().unwrap().clear();
  st6_played.me.hand_count = 0;
  st6_played.me.board_mut().push(unit("11014110", "n6", 5, 4));
  let cfg_plain = TeLeafConfig::default();
  let root6_plain = TeRootSnapshot::from_state(&st6, &cfg_plain, &reg);
  let diff_tempo = eval_te_leaf(&st6_played, &[a_no.clone()], 0.0, &cfg, &root6, &rs, &reg)
    - eval_te_leaf(&st6, &[], 0.0, &cfg, &root6, &rs, &reg);
  let diff_plain = eval_te_leaf(&st6_played, &[a_no], 0.0, &cfg_plain, &root6_plain, &rs, &reg)
    - eval_te_leaf(&st6, &[], 0.0, &cfg_plain, &root6_plain, &rs, &reg);
  assert!(
    diff_tempo >= diff_plain - 0.01,
    "先手T6未解锁超进化拍诺榭不得触发未超进化罚分: tempo={} plain={}",
    diff_tempo,
    diff_plain
  );
  let mut st3_qu = st3_world.clone();
  st3_qu.me.board_mut().push(unit("10914110", "q1", 2, 2));
  assert!(
    eval_te_leaf(
      &st3_qu,
      &[a_world.clone(), Action { action_type: "PLAY_CARD".into(), card_id: Some("90011110".into()), ..Action::default() }, a_qu.clone()],
      0.0,
      &cfg,
      &root3,
      &rs,
      &reg
    ) > eval_te_leaf(&st3_world, &[a_world], 0.0, &cfg, &root3, &rs, &reg),
    "T6 大游戏世界协助曲千代凑齐连击3时不应被晚拍罚分拖累"
  );
}

#[test]
fn test_return_hand_shallow_sim_and_te_choice() {
  use crate::core::legality::{apply_action_locally, enumerate_actions};
  use crate::decide::heuristic::EvalOpts;
  use crate::decide::te_leaf::TeLeafConfig;

  let (reg, rs) = load_ctx();
  let deck = load_deck("data/training-decks/wgp2026-beita-tempoelf.json");
  let hand_of = |id: &str| {
    std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs))
  };

  // 1) 精灵陷阱师 (10711120) 浅模拟与真引擎手牌移除/同步一致
  let mut g1 = MockGame::new(&deck, &deck, 41, Seat::First, 45, None, None, &rs, &reg);
  g1.sides[0].resource = 3;
  g1.sides[0].max_resource = 3;
  g1.sides[0].board_mut().clear();
  g1.hands[0] = vec![hand_of("10711120"), hand_of("10501110"), hand_of("10814110")];
  let st1 = g1.project_state(Side::Me, &rs);
  let acts1 = enumerate_actions(&st1, &rs, &reg);
  let pick_whirl = acts1
    .iter()
    .find(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0) && a.target_hand_index == Some(1))
    .expect("应枚举洗回1号位挥毫的分支")
    .clone();
  let st1_sim = apply_action_locally(&st1, &pick_whirl, &rs, &reg);
  assert!(g1.apply_to_side(Side::Me, &pick_whirl, &rs, &reg).ok);
  let st1_real = g1.project_state(Side::Me, &rs);
  let sim_h: Vec<u32> = st1_sim.me.hand_slice().iter().map(|c| c.cid_num()).collect();
  let real_h: Vec<u32> = st1_real.me.hand_slice().iter().map(|c| c.cid_num()).collect();
  assert_eq!(sim_h, vec![10814110, 90011110, 90011110], "浅模拟必须移除挥毫并保留赛德斯+2妖精");
  assert_eq!(st1_sim.me.hand_count, st1_real.me.hand_count);
  assert_eq!(st1_sim.me.deck_count, st1_real.me.deck_count);
  assert!(real_h.contains(&10814110) && !real_h.contains(&10501110));

  // 2) 忧郁少女·莫埃尔 (10811130) 浅模拟同样正确移除所选手牌并更新牌库计数
  let mut g2 = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
  g2.sides[0].resource = 3;
  g2.sides[0].max_resource = 3;
  g2.sides[0].board_mut().clear();
  g2.hands[0] = vec![hand_of("10811130"), hand_of("10501110"), hand_of("10814110")];
  let st2 = g2.project_state(Side::Me, &rs);
  let deck_before2 = st2.me.deck_count.unwrap_or(0);
  let act2 = Action {
    action_type: "PLAY_CARD".into(),
    hand_index: Some(0),
    card_id: Some("10811130".into()),
    target_hand_index: Some(1),
    ..Action::default()
  };
  let st2_sim = apply_action_locally(&st2, &act2, &rs, &reg);
  assert_eq!(
    st2_sim.me.hand_slice().iter().map(|c| c.cid_num()).collect::<Vec<_>>(),
    vec![10814110],
    "莫埃尔浅模拟应洗回1号位挥毫并保留赛德斯"
  );
  // 赛德斯和未知抽牌各一张。洗回和抽牌抵消，牌库张数不变。
  assert_eq!(st2_sim.me.hand_count, 2);
  assert_eq!(st2_sim.me.deck_count, Some(deck_before2));

  // 3) te 搜索面对 [精灵陷阱师, 赛德斯, 挥毫的怪物] 时必须越过前两个洗赛德斯的分支，选择 idx=2 洗回挥毫
  let mut g3 = MockGame::new(&deck, &deck, 43, Seat::First, 45, None, None, &rs, &reg);
  g3.turn_by_side[0] = 6;
  g3.sides[0].resource = 1;
  g3.sides[0].max_resource = 1;
  g3.sides[0].board_mut().clear();
  g3.sides[1].board_mut().clear();
  g3.hands[0] = vec![hand_of("10711120"), hand_of("10814110"), hand_of("10501110")];
  let st3 = g3.project_state(Side::Me, &rs);
  let cfg3: TeLeafConfig = serde_json::from_value(serde_json::json!({
    "tempoElfPlan": true,
    "comboGateW": 8.0
  }))
  .unwrap();
  let res3 = enumerate_turn_ends(
    &st3,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &cfg3,
    &TurnEndsOpts::default(),
    None,
  );
  let first_move = res3.moves.first().expect("te 应给出动作");
  assert_eq!(first_move.action_type.as_ref(), "PLAY_CARD");
  assert_eq!(first_move.card_id.as_deref(), Some("10711120"));
  assert_eq!(
    first_move.target_hand_index,
    Some(2),
    "浅模拟支持 returnHand 后，te 必须选择洗回非核心的挥毫(idx=2)而非赛德斯"
  );
  let st3_after = apply_action_locally(&st3, first_move, &rs, &reg);
  assert!(
    st3_after.me.hand_slice().iter().any(|c| c.cid_num() == 10814110),
    "执行 te 首步后手中必须保留赛德斯"
  );
}

#[test]
fn test_sub50_decks_implementation_fixes() {
  use crate::core::legality::apply_action_locally;
  use crate::core::state::{grant_flags, CemeteryEntry, Emblem};
  use crate::core::step_engine::build_unit_from_card;
  use std::sync::Arc;

  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let card = |id: &str| Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  let unit = |id: &str, uid: &str, evolved: bool| {
    let mut u = build_unit_from_card(card(id).as_ref(), &rs, &reg, uid, false, None);
    u.evolved = evolved;
    u
  };
  let set_hand = |g: &mut MockGame, cards: Vec<Arc<crate::core::state::HandCard>>| {
    g.hands[0] = cards;
    g.sides[0].hand_count = g.hands[0].len() as i32;
    g.sides[0].hand = Some(Arc::new(g.hands[0].clone()));
  };

  // 1) 11042120 侦察龙人攻击 evolveBoard 跳过已进化随从并触发 10644120 波菈莱 onEvolve（MockGame & 浅模拟）
  {
    let mut g = MockGame::new(&deck, &deck, 1, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [5, 5];
    let mut scout = unit("11042120", "scout", false);
    scout.can_attack = true;
    scout.attacks_left = 1;
    scout.grants |= grant_flags::CAN_HIT_LEADER;
    let evo_dummy = unit("10771110", "evo-dummy", true);
    let borale = unit("10644120", "borale", false);
    g.sides[0].board_mut().extend([scout, evo_dummy, borale]);
    set_hand(&mut g, Vec::new());

    let atk_act = Action {
      action_type: "ATTACK".into(),
      attacker_index: Some(0),
      target_kind: Some("LEADER".into()),
      ..Action::default()
    };
    let st_before = g.project_state(Side::Me, &rs);
    let st_after = apply_action_locally(&st_before, &atk_act, &rs, &reg);
    assert!(!st_after.me.board[0].evolved, "浅模拟：侦察龙人自身不应被进化");
    assert!(st_after.me.board[2].evolved, "浅模拟：应跳过已进化随从并进化波菈莱");
    assert!(
      st_after.me.hand_slice().iter().any(|c| c.cid_num() == 90044330),
      "浅模拟：波菈莱被效果进化后应触发 onEvolve 加入天刀深渊"
    );

    assert!(g.apply_to_side(Side::Me, &atk_act, &rs, &reg).ok);
    assert!(!g.sides[0].board[0].evolved, "MockGame：侦察龙人自身不应被进化");
    assert!(g.sides[0].board[2].evolved, "MockGame：应跳过已进化随从并进化波菈莱");
    assert!(
      g.hands[0].iter().any(|c| c.cid_num() == 90044330),
      "MockGame：波菈莱被效果进化后应触发 onEvolve 加入天刀深渊"
    );
  }

  // 2) 10874110 亚修雷&莉缇雅 爆能 9：onPlay 先赋守护 -> selfEvolve -> onEvolve 破坏守护随从
  {
    let mut g = MockGame::new(&deck, &deck, 2, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [9, 9];
    g.sides[0].resource = 9;
    g.sides[0].max_resource = 9;
    set_hand(&mut g, vec![card("10874110")]);

    let no_guard = unit("10771110", "foe-0", false);
    let mut has_guard = unit("10771110", "foe-1", false);
    has_guard.grants |= grant_flags::GUARD;
    g.sides[1].board_mut().extend([no_guard, has_guard]);

    let st_before = g.project_state(Side::Me, &rs);
    let play = enumerate_actions(&st_before, &rs, &reg)
      .into_iter()
      .find(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0) && a.target_index == Some(0))
      .expect("应枚举出指定敌方随从0的爆能9亚修雷&莉缇雅动作");
    let st_after = apply_action_locally(&st_before, &play, &rs, &reg);
    assert!(st_after.me.board[0].evolved, "浅模拟：爆能9亚修雷&莉缇雅应自进化");
    assert!(
      (st_after.me.board[0].grants & grant_flags::CAN_HIT_LEADER) != 0 && st_after.me.board[0].can_attack,
      "浅模拟：爆能9亚修雷&莉缇雅应获得疾驰且可攻击"
    );
    assert!(
      st_after.opponent.board.is_empty(),
      "浅模拟：先赋守护后进化应破坏敌方全部2名守护随从"
    );

    assert!(g.apply_to_side(Side::Me, &play, &rs, &reg).ok);
    assert!(g.sides[0].board[0].evolved, "MockGame：爆能9亚修雷&莉缇雅应自进化");
    assert!(
      (g.sides[0].board[0].grants & grant_flags::CAN_HIT_LEADER) != 0 && g.sides[0].board[0].can_attack,
      "MockGame：爆能9亚修雷&莉缇雅应获得疾驰可打脸"
    );
    assert!(
      g.sides[1].board.is_empty(),
      "MockGame：先赋守护后进化应破坏敌方全部2名守护随从"
    );
  }

  // 3) 10874120 你的前辈·欧丝 EVOLVE 指定 10771110 个性店主 -> 店主进化并触发 onEvolve（召唤神秘的创造物 + 回血1）
  {
    let mut g = MockGame::new(&deck, &deck, 3, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [5, 5];
    g.sides[0].ep_remaining = 2;
    g.sides[0].health = 15;
    g.sides[0].max_health = 20;
    g.sides[0].board_mut().extend([
      unit("10874120", "os-0", false),
      unit("10771110", "shop-1", false),
    ]);

    let st_before = g.project_state(Side::Me, &rs);
    let evo = enumerate_actions(&st_before, &rs, &reg)
      .into_iter()
      .find(|a| a.action_type == "EVOLVE" && a.attacker_index == Some(0) && a.mode.as_deref() == Some("normal"))
      .expect("应枚举出欧丝进化动作");
    let st_after = apply_action_locally(&st_before, &evo, &rs, &reg);
    assert!(st_after.me.board[1].evolved, "浅模拟：欧丝进化应连锁进化个性店主");
    assert!(
      st_after.me.board.iter().any(|u| u.cid_num() == 90071150),
      "浅模拟：连锁进化的店主应触发 onEvolve 召唤神秘的创造物"
    );
    assert_eq!(
      st_after.me.health, 16,
      "浅模拟：神秘的创造物进场应触发店主 onUnitEnter 回血 1"
    );

    assert!(g.apply_to_side(Side::Me, &evo, &rs, &reg).ok);
    assert!(g.sides[0].board[1].evolved, "MockGame：欧丝进化应连锁进化个性店主");
    assert!(
      g.sides[0].board.iter().any(|u| u.cid_num() == 90071150),
      "MockGame：连锁进化的店主应触发 onEvolve 召唤神秘的创造物"
    );
    assert_eq!(
      g.sides[0].health, 16,
      "MockGame：神秘的创造物进场应触发店主 onUnitEnter 回血 1"
    );
  }

  // 4) 10724110 吉尔达利娅 collab>=20 自进化召唤双铁甲骑士 + 10863110 珂蕾特防重放（仅2点伤害非4点）
  {
    let mut g = MockGame::new(&deck, &deck, 4, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [6, 6];
    g.sides[0].resource = 10;
    g.sides[0].max_resource = 10;
    g.sides[0].counters_mut().insert("collab", 20);
    set_hand(&mut g, vec![card("10724110")]);

    let play = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      ..Action::default()
    };
    let st_before = g.project_state(Side::Me, &rs);
    let st_after = apply_action_locally(&st_before, &play, &rs, &reg);
    let knights_sim = st_after
      .me
      .board
      .iter()
      .filter(|u| u.cid_num() == 90021120)
      .count();
    assert_eq!(knights_sim, 2, "浅模拟：吉尔达利娅协作20自进化应召唤2名铁甲骑士");
    assert!(g.apply_to_side(Side::Me, &play, &rs, &reg).ok);
    let knights_mock = g.sides[0]
      .board
      .iter()
      .filter(|u| u.cid_num() == 90021120)
      .count();
    assert_eq!(knights_mock, 2, "MockGame：吉尔达利娅协作20自进化应召唤2名铁甲骑士");

    // 10863110 圣洁驱魔人·珂蕾特：移除旧补丁后仅触发一次 onEvolve 打2
    let mut gc = MockGame::new(&deck, &deck, 41, Seat::First, 45, None, None, &rs, &reg);
    gc.turn_by_side = [5, 5];
    gc.sides[0].resource = 5;
    gc.sides[0].max_resource = 5;
    gc.sides[0].board_mut().push(unit("10771110", "evolved-ally", true));
    let mut dummy = unit("10771110", "foe-hp10", false);
    dummy.health = 10;
    dummy.max_health = 10;
    gc.sides[1].board_mut().push(dummy);
    set_hand(&mut gc, vec![card("10863110")]);
    let stc_after = apply_action_locally(&gc.project_state(Side::Me, &rs), &play, &rs, &reg);
    assert_eq!(stc_after.opponent.board[0].health, 8, "浅模拟：珂蕾特自进化应恰好造成2点伤害");
    assert!(gc.apply_to_side(Side::Me, &play, &rs, &reg).ok);
    assert_eq!(gc.sides[1].board[0].health, 8, "MockGame：珂蕾特自进化应恰好造成2点伤害");
  }

  // 5) 10642310 / 10842120 选弃枚举 + 90044330 天刀深渊单次生效（打1回1 / 弃掉也打1回1）
  {
    let mut g = MockGame::new(&deck, &deck, 5, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [5, 5];
    g.sides[0].resource = 10;
    g.sides[0].max_resource = 10;
    g.sides[0].health = 15;
    g.sides[0].max_health = 20;
    g.sides[1].health = 20;
    g.sides[1].max_health = 20;
    let mut foe_u = unit("10771110", "foe-target", false);
    foe_u.health = 3;
    g.sides[1].board_mut().push(foe_u);
    set_hand(
      &mut g,
      vec![
        card("10642310"), // idx 0: 赤流
        card("10644120"), // idx 1: 波菈莱（非末尾）
        card("90044330"), // idx 2: 天刀深渊
      ],
    );

    let st = g.project_state(Side::Me, &rs);
    let legal = enumerate_actions(&st, &rs, &reg);
    let red_choices: Vec<usize> = legal
      .iter()
      .filter(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0))
      .filter_map(|a| a.target_hand_index)
      .collect();
    assert!(
      red_choices.contains(&1) && red_choices.contains(&2),
      "手牌>=3张时赤流应枚举不同弃牌目标: {red_choices:?}"
    );

    // 5a: 选弃 idx=1 (10644120 波菈莱) -> 召唤波菈莱
    let act_borale = legal
      .iter()
      .find(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0) && a.target_hand_index == Some(1))
      .cloned()
      .unwrap();
    let st_b = apply_action_locally(&st, &act_borale, &rs, &reg);
    assert!(
      st_b.me.board.iter().any(|u| u.cid_num() == 10644120),
      "浅模拟：赤流选弃波菈莱应将其召唤到场上"
    );
    let mut g_b = g.clone();
    assert!(g_b.apply_to_side(Side::Me, &act_borale, &rs, &reg).ok);
    assert!(
      g_b.sides[0].board.iter().any(|u| u.cid_num() == 10644120),
      "MockGame：赤流选弃波菈莱应将其召唤到场上"
    );

    // 5b: 10842120 琪米卡选弃 90044330 天刀深渊 -> 琪米卡自身回1 + 弃掉天刀再回1且打敌方主战者1
    let mut g_k = g.clone();
    let mut h_k = g_k.hands[0].clone();
    h_k[0] = card("10842120");
    set_hand(&mut g_k, h_k);
    let st_k = g_k.project_state(Side::Me, &rs);
    let legal_k = enumerate_actions(&st_k, &rs, &reg);
    let act_abyss_disc = legal_k
      .iter()
      .find(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0) && a.target_hand_index == Some(2))
      .cloned()
      .unwrap();
    let st_k_after = apply_action_locally(&st_k, &act_abyss_disc, &rs, &reg);
    assert_eq!(st_k_after.opponent.health, 19, "浅模拟：琪米卡弃天刀深渊应对敌主战者造成1点伤害");
    assert_eq!(st_k_after.me.health, 17, "浅模拟：琪米卡回1+天刀深渊被弃回1=共回2血");
    assert!(g_k.apply_to_side(Side::Me, &act_abyss_disc, &rs, &reg).ok);
    assert_eq!(g_k.sides[1].health, 19, "MockGame：琪米卡弃天刀深渊应对敌主战者造成1点伤害");
    assert_eq!(g_k.sides[0].health, 17, "MockGame：琪米卡回1+天刀深渊被弃回1=共回2血");

    // 5c: 直接打出 90044330 天刀深渊：仅回1血+打1伤（修复原双heal重叠）
    let mut g_play_abyss = g.clone();
    set_hand(&mut g_play_abyss, vec![card("90044330")]);
    let act_abyss = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      ..Action::default()
    };
    let st_a = apply_action_locally(&g_play_abyss.project_state(Side::Me, &rs), &act_abyss, &rs, &reg);
    assert_eq!(st_a.me.health, 16, "浅模拟：直接打出天刀深渊应仅回1血");
    assert_eq!(st_a.opponent.health, 19, "浅模拟：直接打出天刀深渊应对敌造成1伤");
    assert!(g_play_abyss.apply_to_side(Side::Me, &act_abyss, &rs, &reg).ok);
    assert_eq!(g_play_abyss.sides[0].health, 16, "MockGame：直接打出天刀深渊应仅回1血");
    assert_eq!(g_play_abyss.sides[1].health, 19, "MockGame：直接打出天刀深渊应对敌造成1伤");
  }

  // 6) 10943310 利牙：attacked_leader_last_turn=true 打 6，false 打 3
  {
    for (attacked_last, expected_hp) in [(true, 4), (false, 7)] {
      let mut g = MockGame::new(&deck, &deck, 6, Seat::First, 45, None, None, &rs, &reg);
      g.turn_by_side = [4, 4];
      g.sides[0].resource = 4;
      g.sides[0].max_resource = 4;
      g.sides[0].cold_mut().attacked_leader_last_turn = attacked_last;
      let mut foe_u = unit("10771110", "foe-hp10", false);
      foe_u.health = 10;
      foe_u.max_health = 10;
      g.sides[1].board_mut().push(foe_u);
      set_hand(&mut g, vec![card("10943310")]);
      let play = Action {
        action_type: "PLAY_CARD".into(),
        hand_index: Some(0),
        ..Action::default()
      };
      let st_after = apply_action_locally(&g.project_state(Side::Me, &rs), &play, &rs, &reg);
      assert_eq!(
        st_after.opponent.board[0].health, expected_hp,
        "浅模拟：利牙 attacked_leader_last_turn={attacked_last} 时敌随从应剩 {expected_hp} 血"
      );
      assert!(g.apply_to_side(Side::Me, &play, &rs, &reg).ok);
      assert_eq!(
        g.sides[1].board[0].health, expected_hp,
        "MockGame：利牙 attacked_leader_last_turn={attacked_last} 时敌随从应剩 {expected_hp} 血"
      );
    }
  }

  // 7) 10574120 伊鞠不从 onPlay 召唤小鬼 + 10871130 吉尔克 fromDestroyed + 10804110 Mode 2 清空双方纹章
  {
    // 7a: 10574120 尽小花·伊鞠 onPlay 不再误召伊鞠的小鬼
    let mut g_im = MockGame::new(&deck, &deck, 70, Seat::First, 45, None, None, &rs, &reg);
    g_im.turn_by_side = [5, 5];
    g_im.sides[0].resource = 5;
    g_im.sides[0].max_resource = 5;
    set_hand(&mut g_im, vec![card("10574120"), card("10644120")]);
    let play_im = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      ..Action::default()
    };
    let st_im = apply_action_locally(&g_im.project_state(Side::Me, &rs), &play_im, &rs, &reg);
    assert!(
      !st_im.me.board.iter().any(|u| u.cid_num() == 90074140),
      "浅模拟：伊鞠入场曲不应召唤伊鞠的小鬼"
    );
    assert!(g_im.apply_to_side(Side::Me, &play_im, &rs, &reg).ok);
    assert!(
      !g_im.sides[0].board.iter().any(|u| u.cid_num() == 90074140),
      "MockGame：伊鞠入场曲不应召唤伊鞠的小鬼"
    );

    // 7b: 10871130 吉尔克 fromDestroyed 返回带 创造物 标签的卡牌
    let mut g_j = MockGame::new(&deck, &deck, 71, Seat::First, 45, None, None, &rs, &reg);
    g_j.turn_by_side = [4, 4];
    g_j.sides[0].resource = 4;
    g_j.sides[0].max_resource = 4;
    g_j.sides[0].cemetery_count = 1;
    let art_sc = reg.get_by_id("90071150").unwrap();
    g_j.destroyed[0].push(CemeteryEntry {
      card_id: "90071150".to_string(),
      name: art_sc.name.clone(),
      cost: art_sc.cost,
      attack: art_sc.atk,
      max_health: art_sc.life,
      tribe: art_sc.tribe.clone(),
    });
    g_j.sides[0].enter_log = Arc::new(crate::core::state::EnterLog(vec![(
      Arc::from("90071150"),
      Arc::new(art_sc.tribe.clone()),
    )]));
    set_hand(&mut g_j, vec![card("10871130")]);
    let play_j = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      ..Action::default()
    };
    let st_j = apply_action_locally(&g_j.project_state(Side::Me, &rs), &play_j, &rs, &reg);
    assert!(
      st_j.me.hand_slice().iter().any(|c| c.tribe.as_deref().is_some_and(|v| v.iter().any(|t| t == "创造物"))),
      "浅模拟：吉尔克应从已破坏列表取回创造物到手牌"
    );
    assert!(g_j.apply_to_side(Side::Me, &play_j, &rs, &reg).ok);
    assert!(
      g_j.hands[0].iter().any(|c| c.tribe.as_deref().is_some_and(|v| v.iter().any(|t| t == "创造物"))),
      "MockGame：吉尔克应从已破坏列表取回创造物到手牌"
    );

    // 7c: 10804110 阿尔比昂巴哈姆特 Mode 2 清空双方所有纹章
    let mut g_b = MockGame::new(&deck, &deck, 72, Seat::First, 45, None, None, &rs, &reg);
    g_b.turn_by_side = [9, 9];
    g_b.sides[0].resource = 9;
    g_b.sides[0].max_resource = 9;
    let dummy_emb = |eid: u64, name: &str| Emblem {
      eid,
      name: name.to_string(),
      countdown: None,
      expired: false,
      body: String::new(),
      stacking: String::new(),
      grant_card_id: None,
      unfired: Vec::new(),
      sim_fired: HashSet::new(),
      effects: None,
    };
    g_b.sides[0].emblems_mut().push(dummy_emb(1, "emb-self"));
    g_b.sides[1].emblems_mut().push(dummy_emb(2, "emb-foe"));
    set_hand(&mut g_b, vec![card("10804110")]);
    let play_b = Action {
      action_type: "PLAY_CARD".into(),
      hand_index: Some(0),
      mode_index: Some(2),
      ..Action::default()
    };
    let st_ba = apply_action_locally(&g_b.project_state(Side::Me, &rs), &play_b, &rs, &reg);
    assert!(
      st_ba.me.emblems.is_empty() && st_ba.opponent.emblems.is_empty(),
      "浅模拟：阿尔比昂巴哈姆特 Mode 2 应清空双方纹章"
    );
    assert!(g_b.apply_to_side(Side::Me, &play_b, &rs, &reg).ok);
    assert!(
      g_b.sides[0].emblems.is_empty() && g_b.sides[1].emblems.is_empty(),
      "MockGame：阿尔比昂巴哈姆特 Mode 2 应清空双方纹章"
    );
  }

  // 8) 10853110 丝姬 EVOLVE handBuff：仅 buff 随从、优先疾驰、不 buff 法术
  {
    let mut g = MockGame::new(&deck, &deck, 8, Seat::First, 45, None, None, &rs, &reg);
    g.turn_by_side = [5, 5];
    g.sides[0].ep_remaining = 2;
    g.sides[0].board_mut().push(unit("10853110", "shiki", false));
    set_hand(
      &mut g,
      vec![
        card("10642310"), // idx 0: 法术
        card("10771110"), // idx 1: 3攻无疾驰随从
        card("10021110"), // idx 2: 1攻疾驰随从
      ],
    );

    let evo = Action {
      action_type: "EVOLVE".into(),
      attacker_index: Some(0),
      mode: Some("normal".into()),
      ..Action::default()
    };
    let st_after = apply_action_locally(&g.project_state(Side::Me, &rs), &evo, &rs, &reg);
    assert_eq!(st_after.me.hand_slice()[0].attack, 0, "浅模拟：丝姬不应 buff 法术");
    assert_eq!(st_after.me.hand_slice()[1].attack, 3, "浅模拟：有疾驰随从时不应优先 buff 非疾驰高攻随从");
    assert_eq!(st_after.me.hand_slice()[2].attack, 4, "浅模拟：应优先 buff 疾驰随从 +3/+0");

    assert!(g.apply_to_side(Side::Me, &evo, &rs, &reg).ok);
    assert_eq!(g.hands[0][0].attack, 0, "MockGame：丝姬不应 buff 法术");
    assert_eq!(g.hands[0][1].attack, 3, "MockGame：有疾驰随从时不应优先 buff 非疾驰高攻随从");
    assert_eq!(g.hands[0][2].attack, 4, "MockGame：应优先 buff 疾驰随从 +3/+0");
  }
}

#[test]
fn test_lala_decision_fixes_chimera_order_and_sep_save() {
  use crate::decide::te_leaf::{eval_te_leaf, TeLeafConfig, TeRootSnapshot};
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/zzzzz-meta-巫师-拉拉证据土.json");

  // 1) chimera_order_w 必须覆盖魔女的炼金炉(10031210)、暴食的零嘴:m0(10732310)与戏法女巫:m1(11031120)
  let mut g = MockGame::new(&deck, &deck, 801, Seat::Second, 45, None, None, &rs, &reg);
  g.turn_by_side[0] = 6;
  g.sides[0].resource = 6;
  g.sides[0].max_resource = 6;
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  let st0 = g.project_state(Side::Me, &rs);
  let cfg_chi = TeLeafConfig {
    chimera_order_w: 28.0,
    ..TeLeafConfig::default()
  };
  let root0 = TeRootSnapshot::from_state(&st0, &cfg_chi, &reg);

  let act_chi = Action {
    action_type: "PLAY_CARD".into(),
    card_id: Some("11034120".into()),
    ..Action::default()
  };
  let act_cauldron = Action {
    action_type: "PLAY_CARD".into(),
    card_id: Some("10031210".into()),
    ..Action::default()
  };
  let act_snack_m0 = Action {
    action_type: "PLAY_CARD".into(),
    card_id: Some("10732310".into()),
    mode_index: Some(0),
    ..Action::default()
  };
  let act_witch_m1 = Action {
    action_type: "PLAY_CARD".into(),
    card_id: Some("11031120".into()),
    mode_index: Some(1),
    ..Action::default()
  };
  let act_witch_m0 = Action {
    action_type: "PLAY_CARD".into(),
    card_id: Some("11031120".into()),
    mode_index: Some(0),
    ..Action::default()
  };

  assert!(
    eval_te_leaf(&st0, &[act_cauldron.clone(), act_chi.clone()], 0.0, &cfg_chi, &root0, &rs, &reg)
      - eval_te_leaf(&st0, &[act_chi.clone(), act_cauldron], 0.0, &cfg_chi, &root0, &rs, &reg)
      > 20.0,
    "先拍魔女的炼金炉再拍奇美拉必须明显优于反序"
  );
  assert!(
    eval_te_leaf(&st0, &[act_snack_m0.clone(), act_chi.clone()], 0.0, &cfg_chi, &root0, &rs, &reg)
      - eval_te_leaf(&st0, &[act_chi.clone(), act_snack_m0], 0.0, &cfg_chi, &root0, &rs, &reg)
      > 20.0,
    "先拍暴食的零嘴:m0再拍奇美拉必须明显优于反序"
  );
  assert!(
    eval_te_leaf(&st0, &[act_witch_m1.clone(), act_chi.clone()], 0.0, &cfg_chi, &root0, &rs, &reg)
      - eval_te_leaf(&st0, &[act_chi.clone(), act_witch_m1], 0.0, &cfg_chi, &root0, &rs, &reg)
      > 20.0,
    "先拍戏法女巫:m1再拍奇美拉必须明显优于反序"
  );
  assert!(
    (eval_te_leaf(&st0, &[act_witch_m0.clone(), act_chi.clone()], 0.0, &cfg_chi, &root0, &rs, &reg)
      - eval_te_leaf(&st0, &[act_chi, act_witch_m0], 0.0, &cfg_chi, &root0, &rs, &reg))
      .abs()
      < 1e-6,
    "戏法女巫:m0不产土片，不应触发 chimera_order_w 顺序罚分"
  );

  // 2) extra_pp_early_until = 4 必须惩罚 T3 使用 ExPP 且放行 T4 使用 ExPP
  let cfg_pp = TeLeafConfig {
    extra_pp_early_until: 4,
    extra_pp_early_w: 45.0,
    ..TeLeafConfig::default()
  };
  let mut g_t3 = MockGame::new(&deck, &deck, 802, Seat::Second, 45, None, None, &rs, &reg);
  g_t3.turn_by_side[0] = 3;
  if let Some(xp) = g_t3.sides[0].extra_pp.as_mut() {
    xp.uses = 0;
  }
  let st_t3_root = g_t3.project_state(Side::Me, &rs);
  let root_t3 = TeRootSnapshot::from_state(&st_t3_root, &cfg_pp, &reg);
  let mut st_t3_used = st_t3_root.clone();
  if let Some(xp) = st_t3_used.me.extra_pp.as_mut() {
    xp.uses = 1;
  }

  let mut g_t4 = MockGame::new(&deck, &deck, 803, Seat::Second, 45, None, None, &rs, &reg);
  g_t4.turn_by_side[0] = 4;
  if let Some(xp) = g_t4.sides[0].extra_pp.as_mut() {
    xp.uses = 0;
  }
  let st_t4_root = g_t4.project_state(Side::Me, &rs);
  let root_t4 = TeRootSnapshot::from_state(&st_t4_root, &cfg_pp, &reg);
  let mut st_t4_used = st_t4_root.clone();
  if let Some(xp) = st_t4_used.me.extra_pp.as_mut() {
    xp.uses = 1;
  }

  let pen_t3 = eval_te_leaf(&st_t3_root, &[], 0.0, &cfg_pp, &root_t3, &rs, &reg)
    - eval_te_leaf(&st_t3_used, &[], 0.0, &cfg_pp, &root_t3, &rs, &reg);
  let pen_t4 = eval_te_leaf(&st_t4_root, &[], 0.0, &cfg_pp, &root_t4, &rs, &reg)
    - eval_te_leaf(&st_t4_used, &[], 0.0, &cfg_pp, &root_t4, &rs, &reg);
  assert!(pen_t3 > 40.0, "T3 使用 ExPP 应受 extra_pp_early_w 惩罚, got {}", pen_t3);
  assert!(pen_t4.abs() < 1e-6, "T4 使用 ExPP 在 until=4 下应完全豁免, got {}", pen_t4);

  // 3) 尚有常规 EP(ep0=2) 时对无超进化特效的无聊顾问(11032110)超进化必须受 sep_save_w 罚分
  let mut g_sep = MockGame::new(&deck, &deck, 804, Seat::Second, 45, None, None, &rs, &reg);
  g_sep.turn_by_side[0] = 6;
  g_sep.sides[0].ep_remaining = 2;
  g_sep.sides[0].sep_remaining = 2;
  g_sep.sides[0].board_mut().clear();
  let advisor = crate::core::step_engine::build_unit_from_card(
    &DeckCard::from_static(reg.get_by_id("11032110").unwrap()).to_hand_card(&rs),
    &rs,
    &reg,
    "adv0",
    false,
    None,
  );
  g_sep.sides[0].board_mut().push(advisor);
  let st_sep_root = g_sep.project_state(Side::Me, &rs);
  let cfg_sep = TeLeafConfig {
    sep_save_w: 22.0,
    ..TeLeafConfig::default()
  };
  let root_sep = TeRootSnapshot::from_state(&st_sep_root, &cfg_sep, &reg);
  let mut st_sep_after = st_sep_root.clone();
  st_sep_after.me.sep_remaining = 1;
  st_sep_after.me.board_mut()[0].super_evolved = true;
  let act_sevo = Action {
    action_type: "EVOLVE".into(),
    mode: Some("super".into()),
    attacker_index: Some(0),
    card_id: Some("11032110".into()),
    ..Action::default()
  };
  let pen_sep = eval_te_leaf(&st_sep_root, &[], 0.0, &cfg_sep, &root_sep, &rs, &reg)
    - eval_te_leaf(&st_sep_after, &[act_sevo], 0.0, &cfg_sep, &root_sep, &rs, &reg);
  assert!(pen_sep > 18.0, "EP=2 时超进化无超进化特效随从必须触发 sep_save_w, got {}", pen_sep);
}


#[test]
fn earth_search_respects_once_per_turn_and_prefers_immediate_chimera() {
  use crate::core::legality::apply_action_locally;
  use crate::decide::te_leaf::TeRootSnapshot;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/zzzzz-meta-巫师-拉拉证据土.json");
  let mut g = MockGame::new(&deck, &deck, 801, Seat::First, 45, None, None, &rs, &reg);
  let card = |id: &str| DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs);
  g.hands[0] = vec![std::sync::Arc::new(card("11034120"))];
  let p = &mut g.sides[0];
  p.resource = 8;
  p.max_resource = 8;
  p.emblems_mut().push(crate::core::state::Emblem {
    eid: 1,
    name: "迷歌侦探·诺茵华薇儿".into(),
    ..Default::default()
  });
  for (id, uid, stack) in [("10031210", "a", 5), ("10031210", "b", 5), ("90001210", "e", 4)] {
    let mut u = crate::core::step_engine::build_unit_from_card(&card(id), &rs, &reg, uid, false, None);
    u.stack = Some(stack);
    p.amulets_mut().push(u);
  }
  g.sides[1].health = 9;
  let st = g.project_state(Side::Me, &rs);
  let cfg = TeLeafConfig { chimera_sigil_gate_w: 14.0, ..Default::default() };
  assert_eq!(TeRootSnapshot::from_state(&st, &cfg, &reg).sigils0, 10);
  assert_eq!(crate::decide::heuristic::sigil_count_gs(&st.me), 10.0);
  let compact = serde_json::from_value(json!({
    "amulets": [{"stack":10}, {"stack":4, "tribe":["证据"]}]
  })).unwrap();
  assert_eq!(crate::decide::heuristic::sigil_count(&compact), 10.0);
  let search = |s| enumerate_turn_ends(s, &rs, &reg, &EvalOpts::default(), None, 1.0, &cfg, &TurnEndsOpts::default(), None);
  let plan = search(&st);
  assert_eq!(plan.moves.len(), 1);
  assert_eq!(plan.moves[0].cid_num(), 11034120);
  let activate = |s, i| enumerate_actions(s, &rs, &reg).into_iter()
    .find(|a| a.action_type == "ACTIVATE" && a.amulet_index == Some(i)).unwrap();
  assert!(g.apply_to_side(Side::Me, &activate(&st, 0), &rs, &reg).ok);
  let mid = g.project_state(Side::Me, &rs);
  assert_eq!(mid.me.resource, 8);
  let second = activate(&mid, 1);
  let predicted = apply_action_locally(&mid, &second, &rs, &reg);
  assert_eq!(predicted.me.resource, 7);
  assert!(!enumerate_actions(&predicted, &rs, &reg).iter().any(|a| a.cid_num() == 11034120));
  assert!(g.apply_to_side(Side::Me, &second, &rs, &reg).ok);
  assert_eq!(g.sides[0].resource, predicted.me.resource);
  assert!(g.do_me_action(&crate::sim::decider::end_turn_action(), None, &rs, &reg).ok);
  let next = g.project_state(Side::Me, &rs);
  assert!(next.me.emblems[0].sim_fired.is_empty());
  assert_eq!(apply_action_locally(&next, &activate(&next, 0), &rs, &reg).me.resource, next.me.resource);
}

#[test]
fn test_lala_chimera_walk_order_342_sevo_and_overdraw() {
  use crate::core::legality::apply_action_locally;
  use crate::decide::te_leaf::{eval_te_leaf, TeRootSnapshot};
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/zzzzz-meta-巫师-拉拉证据土.json");
  let card = |id: &str| DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs);

  // 1) 9PP + 侦探纹章 + 双炼金炉 + 多低费牌在奇美拉前时，turn_ends 必须优先展开 ACTIVATE 产土再拍奇美拉
  let mut g = MockGame::new(&deck, &deck, 811, Seat::First, 45, None, None, &rs, &reg);
  g.turn_by_side[0] = 9;
  g.sides[0].resource = 9;
  g.sides[0].max_resource = 9;
  g.sides[0].board_mut().clear();
  g.sides[1].board_mut().clear();
  g.sides[1].health = 20;
  g.sides[0].emblems_mut().push(crate::core::state::Emblem {
    eid: 1,
    name: "迷歌侦探·诺茵华薇儿".into(),
    ..Default::default()
  });
  for (uid, stack) in [("f1", 1), ("f2", 1)] {
    let mut u = crate::core::step_engine::build_unit_from_card(&card("10031210"), &rs, &reg, uid, false, None);
    u.stack = Some(stack);
    g.sides[0].amulets_mut().push(u);
  }
  let foe_u = crate::core::step_engine::build_unit_from_card(&card("10732110"), &rs, &reg, "foe0", false, None);
  g.sides[1].board_mut().push(foe_u);
  g.hands[0] = vec![
    std::sync::Arc::new(card("11032310")),
    std::sync::Arc::new(card("11033310")),
    std::sync::Arc::new(card("10731120")),
    std::sync::Arc::new(card("11031120")),
    std::sync::Arc::new(card("10732310")),
    std::sync::Arc::new(card("11034120")),
  ];
  let st_chi = g.project_state(Side::Me, &rs);
  let cfg_chi = TeLeafConfig {
    chimera_order_w: 28.0,
    lala_sigil_ramp_w: 14.0,
    free_activate_w: 10.0,
    ..Default::default()
  };
  let te_opts = TurnEndsOpts {
    node_cap: 6000,
    per_first_cap: 600,
    per_first: 1,
    ..Default::default()
  };
  let plan = enumerate_turn_ends(&st_chi, &rs, &reg, &EvalOpts::default(), None, 1.0, &cfg_chi, &te_opts, None);
  assert!(!plan.moves.is_empty(), "应搜出有效行动计划");
  assert_eq!(plan.moves[0].action_type, "ACTIVATE", "首动必须先启动产土护符再拍奇美拉: {:?}", plan.moves);
  if let Some(chi_idx) = plan.moves.iter().position(|a| a.cid_num() == 11034120) {
    assert!(
      plan.moves[..chi_idx].iter().any(|a| a.action_type == "ACTIVATE"),
      "奇美拉前必须先启动炼金炉: {:?}",
      plan.moves
    );
  }

  // 2) lala_342_sevo_w 鼓励超进化迷人怪兽(10732110)，并在手里/场上有342时惩罚无特效超进化(11033110)
  let mut g_342 = MockGame::new(&deck, &deck, 812, Seat::First, 45, None, None, &rs, &reg);
  g_342.turn_by_side[0] = 7;
  g_342.sides[0].ep_remaining = 2;
  g_342.sides[0].sep_remaining = 2;
  g_342.sides[0].health = 16;
  g_342.sides[0].board_mut().clear();
  let mut sig = crate::core::step_engine::build_unit_from_card(&card("10031210"), &rs, &reg, "sig", false, None);
  sig.stack = Some(3);
  g_342.sides[0].amulets_mut().push(sig);
  g_342.sides[0].board_mut().push(crate::core::step_engine::build_unit_from_card(&card("10732110"), &rs, &reg, "m0", false, None));
  g_342.sides[0].board_mut().push(crate::core::step_engine::build_unit_from_card(&card("11033110"), &rs, &reg, "m1", false, None));
  g_342.hands[0] = vec![std::sync::Arc::new(card("10732110"))];
  let st_342 = g_342.project_state(Side::Me, &rs);
  let acts_342 = enumerate_actions(&st_342, &rs, &reg);
  let sevo_342 = acts_342
    .iter()
    .find(|a| a.action_type == "EVOLVE" && a.mode.as_deref() == Some("super") && a.attacker_index == Some(0))
    .unwrap()
    .clone();
  let sevo_op = acts_342
    .iter()
    .find(|a| a.action_type == "EVOLVE" && a.mode.as_deref() == Some("super") && a.attacker_index == Some(1))
    .unwrap()
    .clone();
  let after_342 = apply_action_locally(&st_342, &sevo_342, &rs, &reg);
  let after_op = apply_action_locally(&st_342, &sevo_op, &rs, &reg);
  let cfg_342 = TeLeafConfig { lala_342_sevo_w: 16.0, ..Default::default() };
  let root_342 = TeRootSnapshot::from_state(&st_342, &cfg_342, &reg);
  let s_342 = eval_te_leaf(&after_342, &[sevo_342.clone()], 0.0, &cfg_342, &root_342, &rs, &reg);
  let s_op = eval_te_leaf(&after_op, &[sevo_op], 0.0, &cfg_342, &root_342, &rs, &reg);
  assert!(s_342 - s_op > 20.0, "超进化 342 必须显著高于无特效随从: s_342={} s_op={}", s_342, s_op);
  let off_cfg = TeLeafConfig::default();
  let off_root = TeRootSnapshot::from_state(&st_342, &off_cfg, &reg);
  assert_eq!(eval_te_leaf(&after_342, &[sevo_342], 13.25, &off_cfg, &off_root, &rs, &reg), 13.25);

  // 3) overdraw_w 惩罚当回合爆牌及满9手次回合爆牌，不惩罚安全抽牌
  let mut g_od = MockGame::new(&deck, &deck, 813, Seat::First, 45, None, None, &rs, &reg);
  g_od.sides[1].health = 20;
  let cfg_od = TeLeafConfig { overdraw_w: 14.0, ..Default::default() };

  g_od.hands[0] = (0..8).map(|_| std::sync::Arc::new(card("11032310"))).collect();
  let mut st_8 = g_od.project_state(Side::Me, &rs);
  st_8.me.deck_count = Some(30);
  let root_8 = TeRootSnapshot::from_state(&st_8, &cfg_od, &reg);
  let mut st_8_draw2 = st_8.clone();
  st_8_draw2.me.deck_count = Some(28);
  let pen_8_draw2 = eval_te_leaf(&st_8, &[], 0.0, &cfg_od, &root_8, &rs, &reg)
    - eval_te_leaf(&st_8_draw2, &[], 0.0, &cfg_od, &root_8, &rs, &reg);
  assert!((pen_8_draw2 - 20.3).abs() < 1e-6, "8手抽2应罚 overdraw_now(14) + overdraw_next(6.3) = 20.3, got {}", pen_8_draw2);

  g_od.hands[0] = (0..6).map(|_| std::sync::Arc::new(card("11032310"))).collect();
  let mut st_6 = g_od.project_state(Side::Me, &rs);
  st_6.me.deck_count = Some(30);
  let root_6 = TeRootSnapshot::from_state(&st_6, &cfg_od, &reg);
  let mut st_6_draw2 = st_6.clone();
  st_6_draw2.me.deck_count = Some(28);
  let pen_6_draw2 = eval_te_leaf(&st_6, &[], 0.0, &cfg_od, &root_6, &rs, &reg)
    - eval_te_leaf(&st_6_draw2, &[], 0.0, &cfg_od, &root_6, &rs, &reg);
  assert!(pen_6_draw2.abs() < 1e-6, "6手抽2不应触发爆牌罚分, got {}", pen_6_draw2);
}



#[test]
fn shared_kernel_macmillan_last_words_lethal_and_grave() {
  use crate::core::{legality::apply_action_locally, step_engine::build_unit_from_card};
  use std::sync::Arc;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let mut game = MockGame::new(&deck, &deck, 353, Seat::First, 45, None, None, &rs, &reg);
  let hand = |id: &str| DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs);
  game.hands[0] = vec![Arc::new(hand("10754120"))];
  game.sides[0].resource = 10;
  game.sides[0].max_resource = 10;
  game.sides[0].counters_mut().insert("shadow", 21);
  game.sides[1].health = 7;
  let mut skeleton = build_unit_from_card(&hand("90051110"), &rs, &reg, "me-5", false, None);
  skeleton.attack = 3;
  skeleton.can_attack = true;
  skeleton.summoned_this_turn = Some(false);
  game.sides[0].board_mut().push(skeleton);
  let mut deer = build_unit_from_card(&hand("10714120"), &rs, &reg, "opponent-6", false, None);
  deer.attack = 8;
  deer.health = 8;
  game.sides[1].board_mut().push(deer);
  let mut projected = game.project_state(Side::Me, &rs);
  // Reproduce the three actions from midnm-elf-261217, game 353.
  for (step, (hp, shadow)) in [(4, 11), (1, 11), (0, 12)].into_iter().enumerate() {
    let a = enumerate_actions(&projected, &rs, &reg).into_iter().find(|a| match step {
      0 => a.action_type == "PLAY_CARD" && a.cid_num() == 10754120,
      1 => a.attacker_index == Some(0) && a.target_kind.as_deref() == Some("LEADER"),
      _ => a.attacker_index == Some(2) && a.target_kind.as_deref() == Some("UNIT"),
    }).unwrap();
    projected = apply_action_locally(&projected, &a, &rs, &reg);
    assert!(game.apply_to_side(Side::Me, &a, &rs, &reg).ok);
    let live = game.project_state(Side::Me, &rs);
    for state in [&projected, &live] {
      assert_eq!(state.opponent.health, hp);
      assert_eq!(state.me.counters.get("shadow"), Some(&shadow));
      assert_eq!(state.me.board.len(), 5);
      assert_eq!(state.me.cold.cemetery_entries.len(), usize::from(step == 2));
    }
  }
}

#[test]
fn shared_kernel_unknown_draw_never_uses_hidden_deck_or_trace() {
  use crate::core::legality::apply_action_locally;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/zzzzz-meta-巫师-拉拉证据土.json");
  let mut game = MockGame::new(&deck, &deck, 42, Seat::First, 45, None, None, &rs, &reg);
  game.hands[0] = vec![std::sync::Arc::new(DeckCard::from_static(reg.get_by_id("10031210").unwrap()).to_hand_card(&rs))];
  let start = game.project_state(Side::Me, &rs);
  let act = enumerate_actions(&start, &rs, &reg).into_iter().find(|a| a.cid_num() == 10031210).unwrap();
  super::mock_game::DECISIONS.with(|slot| *slot.borrow_mut() = Some(Vec::new()));
  let after = apply_action_locally(&start, &act, &rs, &reg);
  assert!(game.apply_to_side(Side::Me, &act, &rs, &reg).ok);
  let trace = super::mock_game::DECISIONS.with(|slot| slot.take().unwrap());
  assert_eq!(trace.len(), 1);
  assert_eq!(after.me.deck_count, Some(game.piles[0].len() as i32));
  assert_eq!(after.me.resource, game.sides[0].resource);
  assert!(after.me.hand_slice().is_empty());
  assert_eq!(after.me.hand_count, 1);
  assert_eq!(game.hands[0].len(), 1);
}

#[test]
fn shared_kernel_tuji_samples_distinct_followers_without_deck_order() {
  use crate::core::legality::apply_action_locally;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-梦魇-14.json");
  let mut g = MockGame::new(&deck, &deck, 60, Seat::First, 45, None, None, &rs, &reg);
  let card = |id: &str| DeckCard::from_static(reg.get_by_id(id).unwrap());
  g.hands[0] = vec![std::sync::Arc::new(card("10754110").to_hand_card(&rs))];
  g.sides[0].resource = 6;
  g.sides[0].max_resource = 6;
  g.piles[0] = vec![card("10951120"), card("10951120"), card("10851120"), card("10754110")];
  let mut seen = Vec::new();
  for _ in 0..2 {
    let st = g.project_state(Side::Me, &rs);
    assert!(st.opponent.cold.deck_pool.is_none());
    let a = enumerate_actions(&st, &rs, &reg).into_iter().find(|a| a.cid_num() == 10754110).unwrap();
    let next = apply_action_locally(&st, &a, &rs, &reg);
    assert_eq!(next.me.deck_count, Some(2));
    assert_eq!(next.me.cold.deck_pool.as_deref().unwrap(), &[10754110, 10951120]);
    let ids: Vec<_> = next.me.board.iter().map(|u| u.cid_num()).collect();
    assert_eq!(ids.len(), 3);
    assert!(ids.contains(&10851120) && ids.contains(&10951120));
    assert!(next.me.board.iter().skip(1).all(|u| u.can_attack));
    seen.push(ids);
    g.piles[0].reverse();
  }
  // Two copies of one eligible name must yield only one summon.
  g.piles[0] = vec![card("10951120"), card("10951120"), card("10754110")];
  let st = g.project_state(Side::Me, &rs);
  let a = enumerate_actions(&st, &rs, &reg).into_iter().find(|a| a.cid_num() == 10754110).unwrap();
  let next = apply_action_locally(&st, &a, &rs, &reg);
  assert_eq!(next.me.board.len(), 2);
  assert_eq!(next.me.deck_count, Some(2));
  assert_eq!(next.me.cold.deck_pool.as_deref().unwrap(), &[10754110, 10951120]);
  assert!(g.apply_to_side(Side::Me, &a, &rs, &reg).ok);
  assert_eq!(g.piles[0].len(), 2);
  assert_eq!(g.sides[0].board.len(), next.me.board.len());
  assert_eq!(seen[0], seen[1]);
}

#[test]
fn fusion_sephie_cost_and_experiment_threshold() {
  use crate::core::legality::apply_action_locally;
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/svwb-tour-14.json");
  let mut g = MockGame::new(&deck, &deck, 45, Seat::First, 45, None, None, &rs, &reg);
  let hand = |id: &str| std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  g.hands[0] = vec![hand("10931110"), hand("10934110"), hand("10933110")];
  g.sides[0].resource = 1;
  g.sides[0].counters_mut().insert("enter:沉溺的实验体",5);
  let st = g.project_state(Side::Me, &rs);
  let fuse = |a: &Action| a.action_type == "FUSION" && a.hand_index == Some(1) && a.material_index == Some(0);
  assert!(!enumerate_actions(&st,&rs,&reg).iter().any(fuse));
  g.sides[0].resource = 4;
  let st = g.project_state(Side::Me, &rs);
  let act = enumerate_actions(&st,&rs,&reg).into_iter().find(fuse).unwrap();
  let pred = apply_action_locally(&st,&act,&rs,&reg);
  assert!(g.apply_to_side(Side::Me,&act,&rs,&reg).ok);
  for s in [pred,g.project_state(Side::Me,&rs)] {
    assert_eq!(s.me.resource,2);
    assert_eq!(s.me.board.len(),1);
    let u=&s.me.board[0];
    assert_eq!((u.cid_num(),u.attack,u.health,u.can_attack),(10931110,5,5,true));
    assert_eq!(s.me.hand_slice()[0].fused,1);
    let acts=enumerate_actions(&s,&rs,&reg);
    assert!(!acts.iter().any(|a| a.action_type=="FUSION" && a.hand_index==Some(0)));
    assert!(acts.iter().any(|a| a.action_type=="FUSION" && a.hand_index==Some(1)));
  }
}

#[test]
fn fusion_rampage_material_watchers_and_halving() {
  use crate::core::{legality::apply_action_locally, step_engine::build_unit_from_card};
  let (reg, rs) = load_ctx();
  let deck = load_deck("data/decks/z-meta-复仇者-融合仇2.json");
  let hand = |id: &str| std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  let unit = |id: &str, uid:&str| build_unit_from_card(&hand(id),&rs,&reg,uid,false,None);
  for watcher in ["11072110","11073110","11074120"] {
    let mut g = MockGame::new(&deck, &deck, 81, Seat::First, 45, None, None, &rs, &reg);
    g.hands[0]=vec![hand("11074110"),hand("10931110"),hand("90001210")];
    g.sides[0].resource=10;
    g.sides[0].health=15;
    g.sides[0].board_mut().push(unit(watcher,"me-1"));
    g.sides[1].board_mut().extend([unit("10931110","foe-2"),unit("10931110","foe-3")]);
    let st=g.project_state(Side::Me,&rs);
    let acts=enumerate_actions(&st,&rs,&reg);
    let f:Vec<_>=acts.iter().filter(|a|a.action_type=="FUSION").collect();
    assert_eq!(f.len(),1);
    assert_eq!(f[0].material_index,Some(2));
    let pred=apply_action_locally(&st,f[0],&rs,&reg);
    assert!(g.apply_to_side(Side::Me,f[0],&rs,&reg).ok);
    for s in [pred,g.project_state(Side::Me,&rs)] {
      assert_eq!(s.me.amulets.len(),1);
      assert_eq!(s.me.amulets[0].cid_num(),90001210);
      match watcher {
        "11072110"=>assert!(s.opponent.board.iter().all(|u|u.health==1)),
        "11073110"=>assert_eq!((s.me.health,s.opponent.board.len()),(17,1)),
        _=>assert!(s.me.board[0].can_attack),
      }
      let play=enumerate_actions(&s,&rs,&reg).into_iter().find(|a|a.action_type=="PLAY_CARD" && a.hand_index==Some(0)).unwrap();
      let end=apply_action_locally(&s,&play,&rs,&reg);
      assert_eq!(end.opponent.max_health,10);
      assert!(end.opponent.board.is_empty());
    }
  }
}

#[test]
fn fusion_researcher_only_drains_after_fusion_and_does_not_trigger_amulet() {
  use crate::core::{state::grant_flags, step_engine::build_unit_from_card};
  let (reg,rs)=load_ctx();
  let deck=load_deck("data/decks/svwb-tour-14.json");
  let hand=|id:&str| std::sync::Arc::new(DeckCard::from_static(reg.get_by_id(id).unwrap()).to_hand_card(&rs));
  for fused in [false,true] {
    let mut g=MockGame::new(&deck,&deck,61,Seat::First,45,None,None,&rs,&reg);
    g.sides[0].board_mut().push(build_unit_from_card(&hand("11073110"),&rs,&reg,"me-1",false,None));
    g.sides[0].health=15;
    g.hands[0]=vec![hand("10933110"),hand("10931110")];
    g.turn_by_side[0]=7;
    g.sides[0].resource=10;
    g.sides[0].max_resource=10;
    g.sides[0].sep_remaining=2;
    g.sides[0].super_evolve_unlocked=true;
    let acts=|g:&MockGame| enumerate_actions(&g.project_state(Side::Me,&rs),&rs,&reg);
    if fused {
      let f=acts(&g).into_iter().find(|a|a.action_type=="FUSION").unwrap();
      assert!(g.apply_to_side(Side::Me,&f,&rs,&reg).ok);
      assert_eq!(g.sides[0].health,15);
      assert_eq!(g.sides[0].resource,10);
    }
    let p=acts(&g).into_iter().find(|a|a.action_type=="PLAY_CARD"&&a.hand_index==Some(0)).unwrap();
    assert!(g.apply_to_side(Side::Me,&p,&rs,&reg).ok);
    let board=&g.sides[0].board;
    let idx=board.iter().position(|u|u.cid_num()==10933110).unwrap();
    let exp=board.iter().position(|u|u.cid_num()==10931110).unwrap();
    let e=acts(&g).into_iter().find(|a|a.action_type=="EVOLVE"&&a.mode.as_deref()==Some("super")&&a.attacker_index==Some(idx)
      && a.target_index.is_none_or(|i|i==exp)).unwrap();
    assert!(g.apply_to_side(Side::Me,&e,&rs,&reg).ok);
    assert_eq!(g.sides[0].board[exp].grants & grant_flags::DRAIN != 0,fused);
  }
}

#[test]
fn harvest_snapshot_matches_replay_and_isolates_siblings() {
  let (reg, rs) = load_ctx();
  let me = load_deck("data/decks/svwb-tour-01.json");
  let foe = load_deck("data/decks/svwb-tour-02.json");
  for cache in [false, true] {
    let mut spec = DeciderSpec { arm: "te".into(), use_turn_cache: cache, ..Default::default() };
    spec.te_opts.node_cap = 32;
    let cfg = CompiledDecider::from_spec(&spec, &HashMap::new()).unwrap();
    for seat in [Seat::First, Seat::Second] {
      let fresh = || {
        let mut dec = RustDecider::new(&cfg);
        let game = MockGame::new_with_both_mulligans(
          &me, &foe, 42, seat, 15, None, None, Some(&mut dec), &rs, &reg);
        (game, dec)
      };
      let end = crate::sim::decider::end_turn_action();
      let (mut main, mut opp) = fresh();
      assert!(main.do_me_action(&end, Some(&mut opp), &rs, &reg).ok);
      let snapshot = (main.clone(), opp.clone());
      assert!(main.do_me_action(&end, Some(&mut opp), &rs, &reg).ok);
      let acts = enumerate_actions(&snapshot.0.project_state(Side::Me, &rs), &rs, &reg);
      assert!(acts.len() >= 2);
      for act in acts.iter().take(3).chain(std::iter::once(&end)) {
        let (mut replay, mut r_dec) = fresh();
        assert!(replay.do_me_action(&end, Some(&mut r_dec), &rs, &reg).ok);
        let (mut branch, mut b_dec) = snapshot.clone();
        for step in [act, &end] {
          assert!(replay.do_me_action(step, Some(&mut r_dec), &rs, &reg).ok);
          assert!(branch.do_me_action(step, Some(&mut b_dec), &rs, &reg).ok);
          for side in [Side::Me, Side::Opponent] {
            let show = |g: &MockGame| format!("{:?}", g.project_state(side, &rs));
            assert_eq!(show(&branch), show(&replay));
          }
        }
      }
    }
  }
}
