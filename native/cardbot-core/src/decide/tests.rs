use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::GameState;
use crate::decide::clear_plan::{max_lethal_upper, plan_clear, ClearPlanConfig};
use crate::decide::combo_gate::{combo_bonus_of, combo_need_of};
use crate::decide::evolve_target::{evolve_target_quality, foe_heal_score, EvolveTargetOpts};
use crate::decide::heuristic::EvalOpts;
use crate::decide::phi_learned::PhiModel;
use crate::decide::rollout::{decide_rollout, RolloutOpts};
use crate::decide::search::opponent_swing;
use crate::decide::te_leaf::{
  board_threat, deer_eot_pool, eval_te_leaf, project_eot_foe_health, projected_foe_atk,
  unit_threat, TeLeafConfig, TeRootSnapshot, ThreatConfig,
};
use crate::decide::turn_ends::{enumerate_turn_ends, TieBreak, TurnEndsOpts, TurnPlanCache};
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;

fn repo_path(rel: &str) -> std::path::PathBuf {
  Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").join(rel)
}

fn load_env() -> (CardRegistry, Ruleset) {
  let mut reg = CardRegistry::load_from_paths(
    &repo_path("data/cards/sv-cards.json"),
    &repo_path("data/emblems.json"),
  )
  .unwrap();
  let rs = Ruleset::load_from_path(&repo_path("data/rulesets/svwb.json")).unwrap();
  reg.compile_fast_batches(&rs);
  (reg, rs)
}

/// `profile_*` 系列测试共用的中局局面（nodeCap=8000 下 `nodes≈900`）。
fn profile_state_val() -> serde_json::Value {
  json!({
    "turn": 7,
    "mySeat": "second",
    "me": {
      "health": 16, "maxHealth": 20, "resource": 7, "maxResource": 7,
      "epRemaining": 1, "sepRemaining": 1, "evolvedThisTurn": false, "superEvolveUnlocked": true,
      "deckCount": 20, "cemeteryCount": 8,
      "cemeteryNames": ["魔女的炼金炉", "解谜旋律", "小型怪兽", "戏法女巫", "诺茵华薇儿的审讯"],
      "enterLog": { "魔女的炼金炉": ["土之印"], "迷歌侦探": [] },
      "counters": { "combo": 0, "evolved": 2 },
      "hand": [
        { "cardId": "10031210", "name": "魔女的炼金炉", "type": "amulet", "cost": 1, "originalCost": 1, "tribe": ["土之印"] },
        { "cardId": "11032310", "name": "解谜旋律", "type": "spell", "cost": 1, "originalCost": 1 },
        { "cardId": "10732120", "name": "甜蜜猎食者", "type": "follower", "cost": 2, "originalCost": 2, "attack": 2, "health": 2 },
        { "cardId": "10733110", "name": "甜美存在", "type": "follower", "cost": 4, "originalCost": 4, "attack": 4, "health": 4 },
        { "cardId": "10734110", "name": "万食的安纳提玛·拉拉安瑟姆", "type": "follower", "cost": 6, "originalCost": 6, "attack": 6, "health": 6 },
        { "cardId": "10534110", "name": "漫步的《愚者》·琳库露", "type": "follower", "cost": 1, "originalCost": 1, "attack": 1, "health": 1, "counters": { "spellboost": 2 } }
      ],
      "board": [
        { "uid": "m0", "cardId": "10732120", "name": "甜蜜猎食者", "attack": 2, "health": 2, "maxHealth": 2, "canAttack": true, "summonedThisTurn": false },
        { "uid": "m1", "cardId": "11034110", "name": "迷歌侦探", "attack": 4, "health": 4, "maxHealth": 4, "canAttack": true, "summonedThisTurn": false }
      ],
      "amulets": [
        { "uid": "a0", "cardId": "90001210", "name": "神域的物证", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["证据"] }
      ],
      "emblems": [
        { "name": "诺茵华薇儿的审讯", "expired": false, "countdown": 2 }
      ]
    },
    "opponent": {
      "health": 18, "maxHealth": 20, "deckCount": 21,
      "cemeteryNames": ["随从A", "随从B", "随从C"],
      "board": [
        { "uid": "o0", "cardId": "e1", "attack": 3, "health": 3, "maxHealth": 3, "grants": ["guard"] },
        { "uid": "o1", "cardId": "e2", "attack": 4, "health": 5, "maxHealth": 5, "grants": [] }
      ]
    }
  })
}

#[test]
fn test_unit_and_board_threat_ordering_and_silence() {
  let (reg, _) = load_env();
  let state_val = json!({
    "turn": 5,
    "mySeat": "first",
    "me": { "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5 },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "u1", "cardId": "x1", "attack": 2, "health": 2, "keywords": [], "grants": [] },
        { "uid": "u2", "cardId": "10714120", "attack": 6, "health": 5, "keywords": ["守护", "疾驰"], "grants": ["canHitLeader", "guard"] },
        { "uid": "u3", "cardId": "10714120", "attack": 6, "health": 5, "silenced": true, "keywords": [], "grants": [] }
      ]
    }
  });
  let gs = GameState::from_json(&state_val, &reg);
  let tcfg = ThreatConfig::default();
  let t1 = unit_threat(&gs.opponent.board[0], &tcfg, &reg);
  let t2 = unit_threat(&gs.opponent.board[1], &tcfg, &reg);
  let t3 = unit_threat(&gs.opponent.board[2], &tcfg, &reg);
  assert!(t2 > t3 && t3 > t1, "t1={}, t2={}, t3={}", t1, t2, t3);

  let (total, count) = board_threat(&gs.opponent.board, &tcfg, &reg);
  assert!(total >= t2);
  assert!(count >= 2);
}

#[test]
fn test_evolve_target_and_foe_heal_score() {
  let (reg, _) = load_env();
  let mut st_val = json!({
    "turn": 6,
    "mySeat": "second",
    "me": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "m0", "cardId": "x_charge", "attack": 2, "health": 2, "grants": ["canHitLeader"] },
        { "uid": "m1", "cardId": "x_rush", "attack": 2, "health": 2, "grants": ["rush"] }
      ],
      "emblems": [{ "name": "漫步的《愚者》·琳库露", "expired": false }]
    },
    "opponent": {
      "health": 18,
      "maxHealth": 20,
      "hand": [{ "cardId": "10534110", "name": "test", "cost": 2 }],
      "board": [],
      "emblems": []
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let opts = EvolveTargetOpts::default();
  let ex: HashSet<String> = gs.me.emblems.iter().map(|e| e.name.clone()).collect();
  let q_charge = evolve_target_quality(&gs.me.board[0], &opts, 0.0, Some(&ex), &reg);
  let q_rush = evolve_target_quality(&gs.me.board[1], &opts, 0.0, Some(&ex), &reg);
  assert!(q_charge > q_rush);

  // 高治疗压力下突进降权为 0
  let q_rush_hi_heal = evolve_target_quality(&gs.me.board[1], &opts, opts.foe_heal_pivot, Some(&ex), &reg);
  assert_eq!(q_rush_hi_heal, 0.0);

  st_val["opponent"]["hand"] = json!([]);
  let gs2 = GameState::from_json(&st_val, &reg);
  let fh = foe_heal_score(&gs2.opponent, &reg);
  assert!(fh >= 0.0);
}

#[test]
fn test_combo_gate_lookup() {
  let (reg, _) = load_env();
  let any_combo = reg
    .cards
    .iter()
    .find(|sc| sc.combo_need.is_some())
    .expect("卡库应包含至少一张 combo_need 卡");
  assert_eq!(
    combo_need_of(&any_combo.id_str, &reg, true),
    any_combo.combo_need
  );
  assert_eq!(
    combo_need_of(&any_combo.id_str, &reg, false),
    any_combo.combo_need_raw
  );
  assert_eq!(combo_bonus_of(&any_combo.id_str, &reg), any_combo.combo_bonus);
  assert_eq!(combo_need_of("NON_EXISTENT_999", &reg, true), None);
  assert_eq!(combo_bonus_of("NON_EXISTENT_999", &reg), 0);
}

#[test]
fn test_opponent_swing_guard_and_lethal() {
  let (reg, _) = load_env();
  let st_guard = json!({
    "turn": 5,
    "mySeat": "first",
    "me": {
      "health": 5,
      "maxHealth": 20,
      "board": [
        { "uid": "mg", "cardId": "g1", "attack": 2, "health": 4, "grants": ["guard"] }
      ]
    },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "oa", "cardId": "a1", "attack": 6, "health": 3, "grants": [] }
      ]
    }
  });
  let gs_guard = GameState::from_json(&st_guard, &reg);
  let sw_guard = opponent_swing(&gs_guard);
  assert!(!sw_guard.lethal, "单个敌方单位被我方守护挡住不应立即斩杀");

  let st_lethal = json!({
    "turn": 5,
    "mySeat": "first",
    "me": { "health": 5, "maxHealth": 20, "board": [] },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "oa", "cardId": "a1", "attack": 6, "health": 3, "grants": [] }
      ]
    }
  });
  let gs_lethal = GameState::from_json(&st_lethal, &reg);
  let sw_lethal = opponent_swing(&gs_lethal);
  assert!(sw_lethal.lethal, "无守护面对 6 攻应判定致命");
}

#[test]
fn test_deer_eot_projection_board_order_barrier_immune() {
  let (reg, _) = load_env();
  let mk = |foe_board: serde_json::Value| {
    json!({
      "turn": 6,
      "mySeat": "first",
      "me": {
        "health": 5,
        "maxHealth": 20,
        "board": [
          { "uid": "d0", "cardId": "10714120", "attack": 6, "health": 5 }
        ]
      },
      "opponent": { "health": 20, "maxHealth": 20, "board": foe_board }
    })
  };

  // 1) 池 = 存活未沉默鹿王的攻击力之和；6 点按登场顺序扫干净两只 3/3。
  let gs = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "x_a", "attack": 3, "health": 3 },
      { "uid": "e1", "cardId": "x_b", "attack": 3, "health": 3 }
    ])),
    &reg,
  );
  assert_eq!(deer_eot_pool(&gs.me.board), 6);
  let hp = project_eot_foe_health(&gs.opponent.board, 6).expect("有伤害就应有投影");
  assert_eq!(hp, vec![0, 0], "6 点应按顺序扫掉两只 3/3");
  assert_eq!(projected_foe_atk(&gs.opponent.board, 6), 0);

  // 2) 屏障白挡一点：6/6 只吃 5 点 → 剩 1 血，仍然在场（不能被当成已清）。
  let gs_bar = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "x_a", "attack": 6, "health": 6, "grants": ["barrier"] }
    ])),
    &reg,
  );
  assert_eq!(
    project_eot_foe_health(&gs_bar.opponent.board, 6).unwrap(),
    vec![1]
  );
  assert_eq!(projected_foe_atk(&gs_bar.opponent.board, 6), 6);

  // 3) 免伤单位占着「第一个活着的位置」⇒ 整池伤害被吞掉，血量不变。
  let gs_imm = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "x_a", "attack": 6, "health": 3, "grants": ["immuneDamage"] }
    ])),
    &reg,
  );
  assert_eq!(
    project_eot_foe_health(&gs_imm.opponent.board, 6).unwrap(),
    vec![3]
  );

  // 4) 被沉默的鹿王不产出伤害池。
  let gs_sil = GameState::from_json(
    &mk(json!([{ "uid": "e0", "cardId": "x_a", "attack": 3, "health": 3 }])),
    &reg,
  );
  let mut gs_sil = gs_sil;
  gs_sil.me.board_mut()[0].silenced = true;
  assert_eq!(deer_eot_pool(&gs_sil.me.board), 0);
  assert!(project_eot_foe_health(&gs_sil.opponent.board, 0).is_none());
}

#[test]
fn test_opponent_swing_uses_deer_eot_projection() {
  let (reg, _) = load_env();
  let state = json!({
    "turn": 6,
    "mySeat": "first",
    "me": {
      "health": 5,
      "maxHealth": 20,
      "board": [
        { "uid": "d0", "cardId": "10714120", "attack": 6, "health": 5 }
      ]
    },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "e0", "cardId": "x_a", "attack": 6, "health": 3 },
        { "uid": "e1", "cardId": "x_b", "attack": 6, "health": 3 }
      ]
    }
  });
  let gs = GameState::from_json(&state, &reg);
  // 原始 12 点场攻对 5 血是必死；鹿王回合末 6 点扫干净后对手空场。
  let sw = opponent_swing(&gs);
  assert!(!sw.lethal, "鹿王回合末扫场后不应判为必死");
  assert_eq!(sw.gain, 0.0);

  // 已经翻到对手回合（END_TURN 早结算过）时不得再投影一次。
  let mut gs_after = gs.clone();
  gs_after.active_player = crate::core::state::ActivePlayer::Opponent;
  let sw_after = opponent_swing(&gs_after);
  assert!(sw_after.lethal, "翻面后不该重复投影鹿王伤害");
}

#[test]
fn test_threat_floor_drain_and_value_engine() {
  let (reg, _) = load_env();
  let mk = |board: serde_json::Value| {
    json!({
      "turn": 6,
      "mySeat": "first",
      "me": { "health": 20, "maxHealth": 20 },
      "opponent": { "health": 20, "maxHealth": 20, "board": board }
    })
  };
  let tcfg = ThreatConfig::default();

  // 4/3 白板：4 + 1.5 = 5.5 < 6 —— 靠高攻地板抬到门槛，才能和 3/3 士兵区分。
  let gs = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "x_a", "attack": 4, "health": 3 },
      { "uid": "e1", "cardId": "x_b", "attack": 3, "health": 3 }
    ])),
    &reg,
  );
  let t_43 = unit_threat(&gs.opponent.board[0], &tcfg, &reg);
  let t_33 = unit_threat(&gs.opponent.board[1], &tcfg, &reg);
  assert!(t_33 < tcfg.min_threat, "3/3 仍是杂鱼：{t_33}");
  assert!(t_43 >= tcfg.min_threat, "4/3 高攻残血不能掉出门槛：{t_43}");

  // 虹吸：同等身材更高威胁（每脚都在给对手回血）。
  let gs_drain = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "x_a", "attack": 4, "health": 3, "grants": ["drain"] }
    ])),
    &reg,
  );
  let t_drain = unit_threat(&gs_drain.opponent.board[0], &tcfg, &reg);
  assert!(t_drain > t_43, "虹吸 4/3 应高于白板 4/3：{t_drain} vs {t_43}");

  // 剑王 10624110：持续铺崽的价值引擎，比同身材白板更该解。
  let gs_king = GameState::from_json(
    &mk(json!([
      { "uid": "e0", "cardId": "10624110", "attack": 4, "health": 5 },
      { "uid": "e1", "cardId": "x_b", "attack": 4, "health": 5 }
    ])),
    &reg,
  );
  let t_king = unit_threat(&gs_king.opponent.board[0], &tcfg, &reg);
  let t_plain = unit_threat(&gs_king.opponent.board[1], &tcfg, &reg);
  assert!(t_king > t_plain, "剑王应高于同身材白板：{t_king} vs {t_plain}");
}

#[test]
fn test_bane_and_drain_keyword_weights() {
  use crate::core::state::grant_flags;
  use crate::decide::heuristic::{grants_value_mask_fast, ResolvedKeywords};
  let rk = ResolvedKeywords::DEFAULT;
  let bane = grants_value_mask_fast(grant_flags::BANE, &[], &rk);
  let drain = grants_value_mask_fast(grant_flags::DRAIN, &[], &rk);
  assert!((bane - 1.5).abs() < 1e-9, "必杀 bit8 权重应为 1.5：{bane}");
  assert!((drain - 2.5).abs() < 1e-9, "虹吸 bit9 权重应为 2.5：{drain}");
  assert!(drain > bane, "虹吸不需要换掉就能赚，应高于必杀");
}

#[test]
fn test_eval_te_leaf_early_exit_and_terms() {
  let (reg, rs) = load_env();
  let root_val = json!({
    "turn": 6,
    "mySeat": "second",
    "me": {
      "health": 18,
      "maxHealth": 20,
      "resource": 6,
      "maxResource": 6,
      "epRemaining": 2,
      "sepRemaining": 2,
      "hand": [{ "cardId": "10131110", "name": "c1", "cost": 2 }],
      "board": [],
      "emblems": []
    },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": [
        { "uid": "ob1", "cardId": "e1", "attack": 6, "health": 6, "grants": ["guard"] }
      ]
    }
  });
  let root_gs = GameState::from_json(&root_val, &rs_or_reg(&reg));
  let _ = rs;
  let cleared_val = json!({
    "turn": 6,
    "mySeat": "second",
    "me": {
      "health": 18,
      "maxHealth": 20,
      "resource": 0,
      "maxResource": 6,
      "epRemaining": 2,
      "sepRemaining": 2,
      "hand": [{ "cardId": "10131110", "name": "c1", "cost": 2 }],
      "board": [],
      "emblems": []
    },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "board": []
    }
  });
  let cleared_gs = GameState::from_json(&cleared_val, &reg);

  // 未激活配置时严格原样返回 base_v
  let inactive = TeLeafConfig::default();
  assert!(!inactive.is_active());
  let root_empty = TeRootSnapshot::from_state(&root_gs, &inactive, &reg);
  assert_eq!(
    eval_te_leaf(&root_gs, &[], 12.34, &inactive, &root_empty, &rs, &reg),
    12.34
  );

  // 启用 big_left_w=2.0 时，清光大怪应高于留怪局面
  let mut active = TeLeafConfig::default();
  active.big_left_w = 2.0;
  let root_snap = TeRootSnapshot::from_state(&root_gs, &active, &reg);
  let v_uncleared = eval_te_leaf(&root_gs, &[], 0.0, &active, &root_snap, &rs, &reg);
  let v_cleared = eval_te_leaf(&cleared_gs, &[], 0.0, &active, &root_snap, &rs, &reg);
  assert!(
    v_cleared > v_uncleared,
    "cleared={}, uncleared={}",
    v_cleared,
    v_uncleared
  );

  // 终局早退
  assert_eq!(
    eval_te_leaf(&cleared_gs, &[], 1000.0, &active, &root_snap, &rs, &reg),
    1000.0
  );
}

fn rs_or_reg(reg: &CardRegistry) -> &CardRegistry {
  reg
}

#[test]
fn test_enumerate_turn_ends_exact_and_plan_cache() {
  let (reg, rs) = load_env();
  let model = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json")).unwrap();
  let st_val = json!({
    "turn": 4,
    "mySeat": "first",
    "me": {
      "health": 20,
      "maxHealth": 20,
      "resource": 2,
      "maxResource": 4,
      "deckCount": 25,
      "hand": [
        { "cardId": "10131110", "name": "随从A", "type": "follower", "cost": 2, "originalCost": 2, "attack": 2, "health": 2, "keywords": [] }
      ],
      "board": [
        { "uid": "u1", "cardId": "10131110", "name": "场上随从", "attack": 2, "health": 2, "canAttack": true, "summonedThisTurn": false, "grants": [] }
      ],
      "amulets": [],
      "emblems": []
    },
    "opponent": {
      "health": 20,
      "maxHealth": 20,
      "deckCount": 25,
      "board": [
        { "uid": "e1", "cardId": "x1", "name": "敌方随从", "attack": 3, "health": 2, "grants": [] }
      ],
      "amulets": [],
      "emblems": []
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let eval_opts = EvalOpts::default();
  let te_cfg = TeLeafConfig::default();
  let mut opts = TurnEndsOpts::default();
  opts.node_cap = 2000;
  opts.dedupe = 1;
  opts.tie_break = TieBreak::ClearDeeper;

  let res = enumerate_turn_ends(
    &gs,
    &rs,
    &reg,
    &eval_opts,
    Some(&model),
    1.0,
    &te_cfg,
    &opts,
    None,
  );
  assert!(res.exact, "小分支搜索应 exact=true");
  assert!(res.nodes > 0 && res.ends > 0);
  assert!(res.index.is_some());

  // TurnPlanCache 命中与失效验证
  let mut cache = TurnPlanCache::default();
  let acts = crate::core::legality::enumerate_actions(&gs, &rs, &reg);
  if let Some(first_idx) = res.index {
    let first_act = &acts[first_idx];
    cache.record_plan(&gs, first_act, &res.moves);
    let next_gs = crate::core::legality::apply_action_locally(&gs, first_act, &rs, &reg);
    let next_acts = crate::core::legality::enumerate_actions(&next_gs, &rs, &reg);
    if !res.moves.is_empty() {
      let popped = cache.try_pop_planned(&next_gs, &next_acts);
      assert!(popped.is_some(), "未抽牌且同回合应命中计划缓存");
    }
    // 模拟抽牌导致 deckCount 变化 -> 必须失效
    let mut drawn_gs = next_gs;
    drawn_gs.me.deck_count = Some(24);
    assert!(cache.try_pop_planned(&drawn_gs, &next_acts).is_none());
  }
}

#[test]
fn test_plan_clear_and_decide_rollout() {
  let (reg, rs) = load_env();
  let st_val = json!({
    "turn": 6,
    "mySeat": "first",
    "me": {
      "health": 15,
      "maxHealth": 20,
      "resource": 5,
      "maxResource": 6,
      "epRemaining": 1,
      "sepRemaining": 1,
      "hand": [
        { "cardId": "10131110", "name": "小费怪", "type": "follower", "cost": 2, "originalCost": 2, "attack": 2, "health": 2 }
      ],
      "board": [
        { "uid": "m0", "cardId": "x0", "attack": 4, "health": 4, "canAttack": true, "grants": ["canHitLeader"] }
      ]
    },
    "opponent": {
      "health": 12,
      "maxHealth": 20,
      "board": [
        { "uid": "e0", "cardId": "y0", "attack": 3, "health": 3, "grants": [] }
      ]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let upper = max_lethal_upper(&gs, &reg);
  assert!(upper >= 4);

  let mut cp_cfg = ClearPlanConfig::default();
  cp_cfg.node_cap = 500;
  let cp = plan_clear(&gs, &rs, &reg, &cp_cfg, 3);
  assert!(cp.nodes > 0);
  assert!(cp.value.is_finite());

  let eval_opts = EvalOpts::default();
  let r_opts = RolloutOpts::default();
  let rd = decide_rollout(&gs, &rs, &reg, &eval_opts, None, 1.0, &r_opts);
  assert!(!rd.actions.is_empty());
  assert_eq!(rd.actions.len(), rd.scores.len());
  assert!(rd.action.is_some());
}

#[test]
#[ignore]
fn profile_turn_ends_breakdown() {
  use crate::core::legality::{apply_action_locally, enumerate_actions};
  use crate::decide::phi_learned::base_leaf_value_gs;
  use crate::decide::search::opponent_swing;
  use std::time::Instant;

  let (reg, rs) = load_env();
  let model = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json")).unwrap();
  let st_val = profile_state_val();
  let gs = GameState::from_json(&st_val, &reg);
  let eval_opts = EvalOpts::default();
  let te_cfg = TeLeafConfig::default();
  let mut te_opts = TurnEndsOpts::default();
  te_opts.node_cap = 8000;
  te_opts.per_first_cap = 600;
  te_opts.threat_weight = 1.0;

  let acts = enumerate_actions(&gs, &rs, &reg);
  let n_iter = 2000;

  let t0 = Instant::now();
  let mut dummy = 0_usize;
  for _ in 0..n_iter {
    let c = gs.clone();
    dummy += c.me.board.len();
  }
  let clone_us = t0.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let t1 = Instant::now();
  for _ in 0..n_iter {
    let a = enumerate_actions(&gs, &rs, &reg);
    dummy += a.len();
  }
  let enum_us = t1.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let t2 = Instant::now();
  for _ in 0..n_iter {
    let ns = apply_action_locally(&gs, &acts[0], &rs, &reg);
    dummy += ns.me.board.len();
  }
  let apply_us = t2.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let root_snap = TeRootSnapshot::from_state(&gs, &te_cfg, &reg);
  let mut active_te = te_cfg.clone();
  active_te.big_left_w = 1.35;
  active_te.fool_post_wash_draw_w = 52.0;
  let t3 = Instant::now();
  let mut d_f = 0.0;
  for _ in 0..n_iter {
    let bv = base_leaf_value_gs(&gs, &eval_opts, Some(&model), 0.5, &reg);
    let tv = eval_te_leaf(&gs, &acts[..1], bv, &active_te, &root_snap, &rs, &reg);
    let sw = opponent_swing(&gs);
    d_f += tv - sw.gain;
  }
  let eval_us = t3.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let t4 = Instant::now();
  let res = enumerate_turn_ends(
    &gs,
    &rs,
    &reg,
    &eval_opts,
    Some(&model),
    0.5,
    &active_te,
    &te_opts,
    None,
  );
  let search_ms = t4.elapsed().as_secs_f64() * 1000.0;

  let mut h_sum = 0_u128;
  let t5 = Instant::now();
  for _ in 0..n_iter {
    h_sum ^= crate::decide::turn_ends::hash_state_128(&gs, false);
  }
  let hash_us = t5.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let mut att_idx = 0_usize;
  for (i, a) in acts.iter().enumerate() {
    if a.action_type == "ATTACK" {
      att_idx = i;
      break;
    }
  }
  let t6 = Instant::now();
  for _ in 0..n_iter {
    let ns = apply_action_locally(&gs, &acts[att_idx], &rs, &reg);
    dummy += ns.opponent.health as usize;
  }
  let att_apply_us = t6.elapsed().as_secs_f64() * 1e6 / (n_iter as f64);

  let mut fb_ok = 0_usize;
  let mut fb_tot = 0_usize;
  for c in &reg.cards {
    for e in c.pre_expanded.iter().chain(c.pre_expanded_modes.iter()) {
      if !e.ops.is_empty() {
        fb_tot += 1;
        if e.fast.is_some() { fb_ok += 1; }
      }
    }
    for e in &c.pre_expanded_enhances {
      if !e.ops.is_empty() {
        fb_tot += 1;
        if e.fast.is_some() { fb_ok += 1; }
      }
    }
  }
  eprintln!(
    "[PROFILE] FastBatch compiled={}/{} | dummy={} h={} df={:.1} | clone={:.2}us enum={:.2}us play_apply={:.2}us atk_apply={:.2}us eval={:.2}us hash={:.2}us | search nodes={} pruned={} deduped={} ms={:.3}ms us/node={:.2}us",
    fb_ok, fb_tot, dummy, h_sum & 1, d_f, clone_us, enum_us, apply_us, att_apply_us, eval_us, hash_us, res.nodes, res.pruned, res.deduped, search_ms, (search_ms * 1000.0) / (res.nodes.max(1) as f64)
  );
}

/// 分桶计时：`cargo test --release -- --ignored --nocapture profile_turn_ends_buckets`
///
/// 输出 `func/root_*/node_*/leaf_*/apply_*` 各桶的 `ms`、`us/call`、`us/node`、`%func`，
/// 用于把 `C-bench-8000` 的单局面耗时拆到具体阶段；`未分桶` = 插桩未覆盖的残余。
#[test]
#[ignore]
fn profile_turn_ends_buckets() {
  use crate::profile::{self, Bucket};

  let (reg, rs) = load_env();
  let model = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json")).unwrap();
  let st_val = profile_state_val();
  let gs = GameState::from_json(&st_val, &reg);
  let eval_opts = EvalOpts::default();
  let te_cfg = TeLeafConfig::default();
  let mut te_opts = TurnEndsOpts::default();
  te_opts.node_cap = 8000;
  te_opts.per_first_cap = 600;
  te_opts.threat_weight = 1.0;

  let mut active_te = te_cfg.clone();
  active_te.big_left_w = 1.35;
  active_te.fool_post_wash_draw_w = 52.0;

  let run = || {
    enumerate_turn_ends(
      &gs,
      &rs,
      &reg,
      &eval_opts,
      Some(&model),
      0.5,
      &active_te,
      &te_opts,
      None,
    )
  };

  // 预热：让缓存/分支预测/内存页都热起来，再开始计数
  let warm = run();
  assert!(warm.nodes > 0);
  let warm_ms = warm.ms;

  profile::force_enable();
  profile::reset();
  let iters = 20_usize;
  let mut nodes = 0_usize;
  let mut wall_ms = 0.0_f64;
  let mut per_run: Vec<f64> = Vec::with_capacity(iters);
  for _ in 0..iters {
    let res = run();
    nodes += res.nodes;
    wall_ms += res.ms;
    per_run.push(res.ms);
  }
  eprintln!("{}", profile::report("turn_ends"));

  per_run.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
  let func_ms = profile::bucket_ns(Bucket::Func) as f64 / 1e6;
  eprintln!(
    "[PROF][turn_ends] 稳态: min={:.3} 中位={:.3} 均={:.3} ms/state | 首轮(冷)={:.3}ms | nodes/state={:.1} | func 桶={:.3}ms",
    per_run[0],
    per_run[iters / 2],
    wall_ms / iters as f64,
    warm_ms,
    nodes as f64 / iters as f64,
    func_ms
  );
  // 分桶必须覆盖住实测总时长（至少 50%），否则说明插桩点缺失/漂移
  assert!(
    func_ms >= wall_ms * 0.5,
    "func 桶 {:.3}ms 未覆盖实测 {:.3}ms 的一半",
    func_ms,
    wall_ms
  );
  assert!(profile::bucket_ns(Bucket::NodeEval) > 0);
  assert!(profile::bucket_ns(Bucket::NodeApply) > 0);

  // apply_exec 分解自检：动作分类桶必须覆盖每一次 execute_turn_action
  let applies = profile::count_of(Bucket::ApplyExec);
  let mut kinds = 0_u64;
  for b in [
    Bucket::PlayCard,
    Bucket::Attack,
    Bucket::Evolve,
    Bucket::Activate,
    Bucket::Fusion,
    Bucket::ExecOther,
  ] {
    kinds += profile::count_of(b);
  }
  let (slow_hits, slow_distinct) = profile::slow_card_total();
  eprintln!(
    "[PROF][turn_ends] apply: calls={} ({:.2}/node) us/apply={:.3} | 分类覆盖={} play_fast={} play_slow={} | slow_cards={}件/{}种",
    applies,
    applies as f64 / (nodes as f64 / iters as f64).max(1.0),
    profile::bucket_ns(Bucket::ApplyExec) as f64 / 1e3 / applies.max(1) as f64,
    kinds,
    profile::count_of(Bucket::PlayFast),
    profile::count_of(Bucket::PlaySlow),
    slow_hits,
    slow_distinct
  );
  assert!(applies > 0);
  assert_eq!(kinds, applies, "动作分类桶未覆盖全部 apply_exec 调用");
  profile::force_disable();
}

#[test]
fn test_phi_vector_44d_and_legacy_model_zero_regression() {
  use crate::core::state::StateInput;
  use crate::decide::phi_learned::phi_learned_score;
  use crate::decide::phi_vector::{phi_vector, phi_vector_gs, PHI_VECTOR_DIM};

  assert_eq!(PHI_VECTOR_DIM, 97);
  let (reg, _rs) = load_env();
  let st_val = json!({
    "turn": 5,
    "mySeat": "second",
    "me": {
      "health": 16,
      "maxHealth": 20,
      "resource": 5,
      "maxResource": 5,
      "epRemaining": 2,
      "sepRemaining": 1,
      "extraPp": { "available": true, "pending": false, "usedThisTurn": false, "uses": 1, "total": 2 },
      "handCount": 0,
      "deckCount": 30,
      "hand": [],
      "board": [
        { "id": "10021110", "attack": 2, "health": 3, "grants": ["guard"] },
        { "id": "10021110", "attack": 2, "health": 2, "grants": ["guard", "stealth"] }
      ],
      "amulets": [],
      "emblems": [{ "name": "test_emb", "expired": false }]
    },
    "opponent": {
      "health": 18,
      "maxHealth": 20,
      "resource": 4,
      "maxResource": 4,
      "epRemaining": 1,
      "sepRemaining": 2,
      "handCount": 4,
      "deckCount": 31,
      "board": [
        { "id": "10021110", "attack": 3, "health": 4, "grants": ["guard"] },
        { "id": "10021110", "attack": 1, "health": 1, "grants": ["guard"] }
      ],
      "amulets": [],
      "emblems": [
        { "name": "迷歌侦探的审讯", "expired": false },
        { "name": "opp_perm", "expired": false }
      ]
    }
  });

  let input: StateInput = serde_json::from_value(st_val.clone()).unwrap();
  let gs = GameState::from_json(&st_val, &reg);
  let eval_opts = EvalOpts::default();
  let v_in = phi_vector(&input, &eval_opts, &reg);
  let v_gs = phi_vector_gs(&gs, &eval_opts, &reg);
  for i in 0..PHI_VECTOR_DIM {
    assert!((v_in[i] - v_gs[i]).abs() < 1e-5, "dim {} mismatch: {} vs {}", i, v_in[i], v_gs[i]);
  }
  assert_eq!(v_gs[36], 1.0); // x.isSecond
  assert_eq!(v_gs[37], 1.0); // x.extraPpAvail
  assert_eq!(v_gs[38], 1.0); // x.extraPpLeft = 2 - 1
  assert_eq!(v_gs[39], 1.0); // x.oppEpRemaining
  assert_eq!(v_gs[40], 2.0); // x.oppSepRemaining
  assert!((v_gs[41] - 1.25).abs() < 1e-5); // x.oppEmblemCount
  assert_eq!(v_gs[42], 1.0); // x.myGuardCount (潜行随从不计有效守护)
  assert_eq!(v_gs[43], 2.0); // x.oppGuardCount

  // 扩展 66 维语义与跨途径逐维一致校验（全 7 职业细分 + 全触发点手牌/纹章桶）
  let ext_val = json!({
    "turn": 7,
    "mySeat": "second",
    "me": {
      "heroClass": "梦魇",
      "health": 16,
      "maxHealth": 20,
      "resource": 7,
      "maxResource": 7,
      "epRemaining": 1,
      "sepRemaining": 2,
      "attackedLeaderThisTurn": true,
      "counters": { "shadow": 6, "collab": 4, "evolved": 3, "combo": 2 },
      "enterLog": { "enter:af_a": ["创造物"], "enter:other": [] },
      "hand": [
        { "id": "10714110", "cost": 4, "type": "minion" },
        { "id": "10514120", "cost": 3, "type": "minion" },
        { "id": "10754110", "cost": 6, "type": "minion" },
        { "id": "10754120", "cost": 9, "type": "minion" },
        { "id": "10942110", "cost": 2, "type": "minion" },
        { "id": "10851120", "cost": 1, "type": "minion" },
        { "id": "90001210", "cost": 1, "type": "amulet", "tribe": ["证据"] }
      ],
      "board": [
        { "id": "10851120", "attack": 1, "health": 1 }
      ],
      "amulets": [
        { "id": "90001210", "tribe": ["证据"], "stack": 2 },
        { "id": "10062210", "countdown": 3 }
      ],
      "emblems": [
        { "name": "伊斯坦戴德 对 玛尔奇盖特", "expired": false },
        { "name": "诺克坦的审讯", "expired": false },
        { "name": "临时倒数纹章", "countdown": 2, "expired": false }
      ]
    },
    "opponent": {
      "heroClass": "精灵",
      "health": 18,
      "maxHealth": 20,
      "resource": 6,
      "maxResource": 6,
      "epRemaining": 1,
      "sepRemaining": 2,
      "handCount": 5,
      "deckCount": 28,
      "board": [],
      "amulets": [],
      "emblems": []
    }
  });
  let ext_in: StateInput = serde_json::from_value(ext_val.clone()).unwrap();
  let ext_gs = GameState::from_json(&ext_val, &reg);
  let ev_in = phi_vector(&ext_in, &eval_opts, &reg);
  let ev_gs = phi_vector_gs(&ext_gs, &eval_opts, &reg);
  for i in 0..PHI_VECTOR_DIM {
    assert!((ev_in[i] - ev_gs[i]).abs() < 1e-5, "ext dim {} mismatch: {} vs {}", i, ev_in[i], ev_gs[i]);
  }
  assert_eq!(ev_gs[44], 1.0); // x.oppClsElf
  assert_eq!(ev_gs[45], 0.0); // x.oppClsRoyal
  assert_eq!(ev_gs[51], 6.0); // x.myShadow
  assert_eq!(ev_gs[52], 4.0); // x.myCollab
  assert_eq!(ev_gs[53], 3.0); // x.myEvolvedTotal
  assert_eq!(ev_gs[54], 2.0); // x.myCombo
  assert_eq!(ev_gs[55], 1.0); // x.myArtifactTypes
  assert_eq!(ev_gs[56], 1.0); // x.myAttackedFace
  assert_eq!(ev_gs[57], 3.0); // x.myEvidenceStack (2 amulet + 1 hand)
  assert_eq!(ev_gs[58], 2.0); // x.myLastWordsCount (10851120 board + 10062210 amulet)
  assert_eq!(ev_gs[59], 1.0); // x.myStormHandCount (10942110)
  assert_eq!(ev_gs[60], 2.0); // x.myCheapHandCount (10851120 + 90001210)
  assert_eq!(ev_gs[61], 1.0); // x.myCoreEmblemInHand (安娜 10714110)
  assert_eq!(ev_gs[62], 1.0); // x.myEvoEngineInHand (虫风花 10514120)
  assert_eq!(ev_gs[63], 1.0); // x.mySevoCoreInHand (徒姬 10754110)
  assert_eq!(ev_gs[64], 1.0); // x.myHighImpactInHand (944 10754120)
  assert_eq!(ev_gs[65], 2.0); // 有效非审讯纹章，包含倒数

  // 旧 36 维模型在 66 维输入下：改变 36..65 维必须保持分数逐位不变
  let model36 = PhiModel::load_from_path(&repo_path("data/phi-learned-fool-v2-pw.json")).unwrap();
  let s1 = phi_learned_score(&ev_gs, &model36);
  let mut v_mod36 = ev_gs;
  for k in 36..PHI_VECTOR_DIM {
    v_mod36[k] += 99.0;
  }
  let s2 = phi_learned_score(&v_mod36, &model36);
  assert!((s1 - s2).abs() < 1e-9, "旧 36 维模型应忽略 36..65 维: {} vs {}", s1, s2);

  // 旧 44 维深层模型在 66 维输入下：改变 44..65 维必须保持分数逐位不变
  let model44 = PhiModel::load_from_path(&repo_path("data/phi-learned-boardroyal-pw.json")).unwrap();
  let m1 = phi_learned_score(&ev_gs, &model44);
  let mut v_mod44 = ev_gs;
  for k in 44..PHI_VECTOR_DIM {
    v_mod44[k] += 99.0;
  }
  let m2 = phi_learned_score(&v_mod44, &model44);
  assert!((m1 - m2).abs() < 1e-9, "旧 44 维模型应忽略 44..65 维: {} vs {}", m1, m2);

  // Keep coverage of the legacy 66-column cutoff and the current midnm model.
  let model66 = PhiModel::load_from_path(&repo_path("data/phi-learned-aggronm-pw.json")).unwrap();
  assert_eq!(model66.meta().dim, 66);
  let mut extended = ev_gs;
  extended[66..93].fill(123.0);
  let score66 = phi_learned_score(&ev_gs, &model66);
  assert_eq!(score66, phi_learned_score(&extended, &model66));
  let mut middle = ev_gs;
  middle[44..66].fill(99.0);
  assert!((score66 - phi_learned_score(&middle, &model66)).abs() > 1e-6);

  let model93 = PhiModel::load_from_path(&repo_path("data/phi-learned-midnm-pw.json")).unwrap();
  assert_eq!(model93.meta().dim, 93);
  let score93 = phi_learned_score(&ev_gs, &model93);
  let changed = phi_learned_score(&extended, &model93);
  assert!(score93.is_finite() && changed.is_finite() && (score93 - changed).abs() > 1e-6);
  let mut tail = ev_gs;
  tail[93..].fill(123.0);
  assert_eq!(score93, phi_learned_score(&tail, &model93));
}

#[test]
fn test_reply_top_k_avoids_public_lethal_and_ignores_hidden_hand() {
  let (reg, rs) = load_env();
  // 我方空费无动作/小动作 vs 对手公开场面进化打死我方：确认 reply_top_k > 0 不崩溃、不读隐藏手牌、且在有危险线时减分
  let make_state = |opp_hand: serde_json::Value| {
    json!({
      "turn": 6,
      "mySeat": "first",
      "me": {
        "health": 7,
        "maxHealth": 20,
        "resource": 2,
        "maxResource": 6,
        "epRemaining": 0,
        "sepRemaining": 0,
        "hand": [
          { "cardId": "10021110", "cost": 2, "name": "护卫士兵" }
        ],
        "board": [],
        "amulets": [],
        "emblems": []
      },
      "opponent": {
        "health": 20,
        "maxHealth": 20,
        "resource": 6,
        "maxResource": 6,
        "epRemaining": 1,
        "sepRemaining": 0,
        "handCount": 3,
        "hand": opp_hand,
        "board": [
          { "uid": "u1", "cardId": "10021110", "attack": 5, "health": 5, "canAttack": true, "grants": ["canHitLeader"] }
        ],
        "amulets": [],
        "emblems": []
      }
    })
  };
  let gs_no_hand = GameState::from_json(&make_state(json!(null)), &reg);
  let gs_with_secret = GameState::from_json(
    &make_state(json!([{ "cardId": "10944120", "cost": 1, "name": "秘密直伤" }])),
    &reg,
  );
  let eval_opts = EvalOpts::default();
  let te_cfg = TeLeafConfig::default();

  let mut opts_off = TurnEndsOpts::default();
  opts_off.reply_top_k = 0;
  let r_off = enumerate_turn_ends(&gs_no_hand, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &opts_off, None);

  let mut opts_on = TurnEndsOpts::default();
  opts_on.reply_top_k = 4;
  opts_on.reply_weight = 0.45;
  let r_on_1 = enumerate_turn_ends(&gs_no_hand, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &opts_on, None);
  let r_on_2 = enumerate_turn_ends(&gs_with_secret, &rs, &reg, &eval_opts, None, 0.0, &te_cfg, &opts_on, None);

  assert!(r_on_1.top_vals.is_empty(), "opts.top_k == 0 时返回应保持 top_vals 为空");
  assert!(
    (r_on_1.value - r_on_2.value).abs() < 1e-9,
    "2-ply 反击前瞻绝不应受对手隐藏手牌影响: {} vs {}",
    r_on_1.value,
    r_on_2.value
  );
  assert!(
    r_on_1.value <= r_off.value && r_off.value <= -1000.,
    "公开对手 5攻+EP 进化 7 血斩杀线在 1-ply 与 2-ply 均应识别: on={} off={}",
    r_on_1.value,
    r_off.value
  );
}

#[test]
fn public_key_forecast_and_followup_hide_private_cards() {
  let (reg, rs) = load_env();
  let state = |secret: serde_json::Value| {
    GameState::from_json(&json!({
      "turn": 3, "mySeat": "second",
      "me": {"health": 15, "resource": 3, "maxResource": 3,
        "hand": [{"cardId":"10522310","type":"spell","cost":2}]},
      "opponent": {"heroClass":"主教","health":18,"maxResource":2,"handCount":3,"hand":secret}
    }), &reg)
  };
  let plain = state(json!(null));
  let secret = state(json!([{"cardId":"10944110","cost":0}]));
  let opts = TurnEndsOpts {
    reply_top_k: 3, key_card_top_k: 2, followup_node_cap: 48,
    ..Default::default()
  };
  let search = |st:&GameState, options:&TurnEndsOpts| enumerate_turn_ends(
    st,&rs,&reg,&EvalOpts::default(),None,0.0,&TeLeafConfig::default(),options,None
  );
  let a = search(&plain,&opts);
  let b = search(&secret,&opts);
  assert!(!a.key_forecast.is_empty());
  assert!(a.key_forecast.iter().all(|p|p.next_pp == 3 && p.play_rate > 0.0 && p.play_rate <= 1.0));
  assert_eq!(a.key_forecast,b.key_forecast);
  assert_eq!(a.index,b.index);
  assert_eq!(a.value,b.value);
  assert!(a.value.is_finite());
  assert!(search(&plain,&TurnEndsOpts::default()).key_forecast.is_empty());
  let mut unknown = plain.clone();
  unknown.opponent_mut().cold_mut().hero_class = "未知".into();
  assert!(search(&unknown,&opts).key_forecast.is_empty());
}

#[test]
fn midnm_guards_sep_from_noncore_followers_when_holding_istendad() {
  let (reg, rs) = load_env();
  let make_st = |raz_sevo: bool, bat_sevo: bool, noc_sevo: bool, ist_sevo: bool, sep_rem: i32| {
    let mut emblems = vec![];
    let mut board = vec![
      json!({ "uid": "m_raz", "cardId": "10751120", "attack": if raz_sevo { 5 } else { 2 }, "health": if raz_sevo { 5 } else { 2 }, "superEvolved": raz_sevo }),
      json!({ "uid": "m_bat", "cardId": "90051120", "attack": if bat_sevo { 4 } else { 1 }, "health": if bat_sevo { 4 } else { 1 }, "superEvolved": bat_sevo }),
      json!({ "uid": "m_noc", "cardId": "11054110", "attack": if noc_sevo { 7 } else { 4 }, "health": if noc_sevo { 7 } else { 4 }, "superEvolved": noc_sevo }),
    ];
    let mut hand = vec![
      json!({ "cardId": "10954110", "cost": 7, "type": "minion" }),
    ];
    if ist_sevo {
      hand.clear();
      board.push(json!({ "uid": "m_ist", "cardId": "10954110", "attack": 7, "health": 7, "superEvolved": true }));
      emblems.push(json!({ "name": "伊斯坦戴德 对 玛尔奇盖特" }));
    }
    GameState::from_json(&json!({
      "turn": 7,
      "mySeat": "first",
      "me": {
        "heroClass": "梦魇",
        "health": 16,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 7,
        "epRemaining": 0,
        "sepRemaining": sep_rem,
        "hand": hand,
        "board": board,
        "amulets": [],
        "emblems": emblems
      },
      "opponent": {
        "heroClass": "精灵",
        "health": 18,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 7,
        "epRemaining": 1,
        "sepRemaining": 2,
        "handCount": 5,
        "board": [
          { "uid": "e1", "cardId": "11011110", "attack": 2, "health": 2 }
        ],
        "amulets": [],
        "emblems": []
      }
    }), &reg)
  };

  let root_st = make_st(false, false, false, false, 2);
  let hold_st = make_st(false, false, false, false, 2);
  let raz_sevo_st = make_st(true, false, false, false, 1);
  let bat_sevo_st = make_st(false, true, false, false, 1);
  let noc_sevo_st = make_st(false, false, true, false, 1);
  let ist_sevo_st = make_st(false, false, false, true, 1);

  let mut cfg = TeLeafConfig::default();
  cfg.midnm_plan = true;
  cfg.midnm_sep_guard_w = 18.0;
  cfg.midnm_istendad_sevo_w = 34.0;
  cfg.midnm_tohime_sevo_w = 28.0;
  let root = TeRootSnapshot::from_state(&root_st, &cfg, &reg);

  let s_hold = eval_te_leaf(&hold_st, &[], 0.0, &cfg, &root, &rs, &reg);
  let s_raz = eval_te_leaf(&raz_sevo_st, &[], 0.0, &cfg, &root, &rs, &reg);
  let s_bat = eval_te_leaf(&bat_sevo_st, &[], 0.0, &cfg, &root, &rs, &reg);
  let s_noc = eval_te_leaf(&noc_sevo_st, &[], 0.0, &cfg, &root, &rs, &reg);
  let s_ist = eval_te_leaf(&ist_sevo_st, &[], 0.0, &cfg, &root, &rs, &reg);

  assert!(
    s_hold > s_raz + 40.0,
    "手握伊斯坦戴德时不应随意超进拉兹: hold={} raz={}",
    s_hold, s_raz
  );
  assert!(
    s_hold > s_noc + 40.0,
    "手握伊斯坦戴德时不应随意超进6费诺克坦: hold={} noc={}",
    s_hold, s_noc
  );
  assert!(
    s_hold > s_bat + 40.0,
    "手握伊斯坦戴德时不应超进蝙蝠: hold={} bat={}",
    s_hold, s_bat
  );
  assert!(
    s_ist > s_noc + 50.0,
    "超进伊斯坦戴德必须显著优于超进诺克坦: ist={} noc={}",
    s_ist, s_noc
  );
}

#[test]
fn play_mode_dedup_and_crystallize_legality() {
  use crate::core::legality::enumerate_actions;
  use crate::core::state::Action;
  use std::borrow::Cow;

  let (reg, rs) = load_env();

  let a_none = Action {
    action_type: Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    play_mode: None,
    ..Action::default()
  };
  let a_norm = Action {
    action_type: Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    play_mode: Some(Cow::Borrowed("normal")),
    ..Action::default()
  };
  let a_cry = Action {
    action_type: Cow::Borrowed("PLAY_CARD"),
    hand_index: Some(0),
    play_mode: Some(Cow::Borrowed("crystallize")),
    ..Action::default()
  };
  assert!(a_none.same_action_key(&a_norm));
  assert_eq!(a_none.action_key_hash(), a_norm.action_key_hash());
  assert!(!a_none.same_action_key(&a_cry));
  assert_ne!(a_none.action_key_hash(), a_cry.action_key_hash());

  let make_st = |pp: i32| {
    GameState::from_json(
      &json!({
        "turn": pp.max(2),
        "mySeat": "first",
        "me": {
          "heroClass": "梦魇",
          "health": 20,
          "maxHealth": 20,
          "resource": pp,
          "maxResource": pp,
          "hand": [{ "cardId": "10952110", "type": "minion", "cost": 6 }]
        },
        "opponent": { "heroClass": "精灵", "health": 20, "maxHealth": 20, "resource": 0, "maxResource": 2 }
      }),
      &reg,
    )
  };

  for pp in 2..=5 {
    let acts = enumerate_actions(&make_st(pp), &rs, &reg);
    let plays: Vec<_> = acts.iter().filter(|a| a.action_type == "PLAY_CARD").collect();
    assert_eq!(plays.len(), 1, "pp={pp} should enumerate only crystallize");
    assert_eq!(plays[0].play_mode.as_deref(), Some("crystallize"), "pp={pp}");
  }
  for pp in 6..=10 {
    let acts = enumerate_actions(&make_st(pp), &rs, &reg);
    let plays: Vec<_> = acts.iter().filter(|a| a.action_type == "PLAY_CARD").collect();
    assert_eq!(plays.len(), 1, "pp={pp} should enumerate only normal body");
    assert_eq!(plays[0].play_mode.as_deref(), None, "pp={pp}");
  }
}

#[test]
fn settle_to_opp_draw_istendad_auto_destroys_sole_8_8() {
  use crate::core::legality::{needs_settle_to_opp_draw, settle_to_opp_draw};

  let (reg, rs) = load_env();
  let st = GameState::from_json(
    &json!({
      "turn": 7,
      "mySeat": "first",
      "me": {
        "heroClass": "梦魇",
        "health": 18,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 7,
        "epRemaining": 1,
        "sepRemaining": 0,
        "emblems": [{ "name": "伊斯坦戴德 对 玛尔奇盖特" }],
        "amulets": [
          {
            "uid": "a_col",
            "cardId": "10952110",
            "type": "amulet",
            "countdown": 4,
            "keywords": ["谢幕曲"],
            "effects": {
              "countdown": 4,
              "lastWords": {
                "summon": [{
                  "cardId": "10952110",
                  "name": "渊底上校",
                  "attack": 4,
                  "health": 6,
                  "count": 1,
                  "keywords": ["守护", "谢幕曲"]
                }]
              }
            }
          }
        ]
      },
      "opponent": {
        "heroClass": "皇家",
        "health": 20,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 7,
        "handCount": 3,
        "deckCount": 20,
        "board": [
          { "uid": "e8", "cardId": "10021110", "attack": 8, "health": 8 }
        ]
      }
    }),
    &reg,
  );

  assert!(needs_settle_to_opp_draw(&st, &reg));
  let post = settle_to_opp_draw(&st, &rs, &reg);
  assert!(post.opponent.board.is_empty(), "敌方孤立 8/8 应在回合末被伊斯坦戴德自动破坏");
  assert!(
    post.me.board.iter().any(|u| u.cid_num() == 10952110 && u.health == 6),
    "结晶渊底上校应被破坏并召唤出 4/6 守护本体"
  );

  let mut cfg = TeLeafConfig::default();
  cfg.big_left_w = 4.0;
  let res = enumerate_turn_ends(
    &st,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &cfg,
    &TurnEndsOpts::default(),
    None,
  );
  let mut st_no_emb = st.clone();
  st_no_emb.me.emblems_mut().clear();
  let res_no_emb = enumerate_turn_ends(
    &st_no_emb,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &cfg,
    &TurnEndsOpts::default(),
    None,
  );
  assert!(res.moves.is_empty(), "敌方 8/8 回合末自动解干净，空过即可无需交资源: {:?}", res.moves);
  assert!(
    res.value > res_no_emb.value + 40.0,
    "有伊斯坦戴德纹章回合末自动解 8/8 并召 4/6 守护，分值应大幅高于无纹章: with={} without={}",
    res.value,
    res_no_emb.value
  );
}

#[test]
fn settle_to_opp_draw_istendad_prefers_clearing_1_1_before_8_8() {
  let (reg, rs) = load_env();
  let st = GameState::from_json(
    &json!({
      "turn": 8,
      "mySeat": "first",
      "me": {
        "heroClass": "梦魇",
        "health": 12,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 8,
        "emblems": [{ "name": "伊斯坦戴德 对 玛尔奇盖特" }],
        "board": [
          {
            "uid": "m_rush",
            "cardId": "90051110",
            "attack": 1,
            "health": 1,
            "canAttack": true,
            "summonedThisTurn": true,
            "keywords": ["突进"],
            "grants": ["rush"]
          }
        ],
        "amulets": [
          {
            "uid": "a_col",
            "cardId": "10952110",
            "type": "amulet",
            "countdown": 4,
            "keywords": ["谢幕曲"],
            "effects": {
              "countdown": 4,
              "lastWords": {
                "summon": [{
                  "cardId": "10952110",
                  "name": "渊底上校",
                  "attack": 4,
                  "health": 6,
                  "count": 1,
                  "keywords": ["守护", "谢幕曲"]
                }]
              }
            }
          }
        ]
      },
      "opponent": {
        "heroClass": "皇家",
        "health": 20,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 8,
        "handCount": 3,
        "deckCount": 20,
        "board": [
          { "uid": "e1", "cardId": "10021110", "attack": 1, "health": 1 },
          { "uid": "e8", "cardId": "10021110", "attack": 8, "health": 8 }
        ]
      }
    }),
    &reg,
  );

  let mut cfg = TeLeafConfig::default();
  cfg.big_left_w = 3.0;
  let res = enumerate_turn_ends(
    &st,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &cfg,
    &TurnEndsOpts::default(),
    None,
  );
  assert!(
    res.moves.iter().any(|a| a.action_type == "ATTACK" && a.target_index == Some(0)),
    "必须先用 1/1 突进清掉敌方 1/1，让伊斯坦戴德精准狙杀 8/8: {:?}",
    res.moves
  );
}

#[test]
fn settle_to_opp_draw_spends_pp10_then_crystallizes_colonel() {
  let (reg, rs) = load_env();
  let st = GameState::from_json(
    &json!({
      "turn": 10,
      "mySeat": "first",
      "me": {
        "heroClass": "梦魇",
        "health": 16,
        "maxHealth": 20,
        "resource": 9,
        "maxResource": 9,
        "epRemaining": 0,
        "sepRemaining": 0,
        "emblems": [{ "name": "伊斯坦戴德 对 玛尔奇盖特" }],
        "hand": [
          { "cardId": "10954110", "type": "minion", "cost": 7 },
          { "cardId": "10952110", "type": "minion", "cost": 6 }
        ]
      },
      "opponent": {
        "heroClass": "皇家",
        "health": 20,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 9,
        "handCount": 3,
        "deckCount": 20,
        "board": [
          { "uid": "e6", "cardId": "10021110", "attack": 6, "health": 6 }
        ]
      }
    }),
    &reg,
  );

  let mut cfg = TeLeafConfig::default();
  cfg.midnm_plan = true;
  cfg.midnm_wide_w = 4.0;
  cfg.big_left_w = 3.0;
  let res = enumerate_turn_ends(
    &st,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &cfg,
    &TurnEndsOpts::default(),
    None,
  );
  let played_ist = res.moves.iter().any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10954110);
  let played_col_cry = res.moves.iter().any(|a| {
    a.action_type == "PLAY_CARD"
      && a.cid_num() == 10952110
      && a.play_mode.as_deref() == Some("crystallize")
  });
  assert!(
    played_ist && played_col_cry,
    "剩余 9 PP 下应先打 7 费怪压低剩余费用至 2 PP，再拍 2 费结晶渊底上校: {:?}",
    res.moves
  );
}

#[test]
fn settle_to_opp_draw_opp_countdown_deckout_and_no_hidden_leak() {
  use crate::core::legality::settle_to_opp_draw;

  let (reg, rs) = load_env();

  // 1) 对手 1 倒计时护符孵化疾驰随从并计入 opponent_swing
  let st_hatch = GameState::from_json(
    &json!({
      "turn": 5,
      "mySeat": "first",
      "me": { "heroClass": "皇家", "health": 5, "maxHealth": 20, "resource": 0, "maxResource": 5 },
      "opponent": {
        "heroClass": "主教",
        "health": 20,
        "maxHealth": 20,
        "resource": 0,
        "maxResource": 4,
        "handCount": 3,
        "deckCount": 20,
        "amulets": [{
          "uid": "oa1",
          "cardId": "10961110",
          "type": "amulet",
          "countdown": 1,
          "keywords": ["谢幕曲"],
          "effects": {
            "countdown": 1,
            "lastWords": {
              "summon": [{ "name": "疾驰鹰", "attack": 5, "health": 4, "count": 1, "keywords": ["疾驰"] }]
            }
          }
        }]
      }
    }),
    &reg,
  );
  let post_hatch = settle_to_opp_draw(&st_hatch, &rs, &reg);
  assert!(post_hatch.opponent.amulets.is_empty());
  assert_eq!(post_hatch.opponent.board.len(), 1);
  assert_eq!(post_hatch.opponent.board[0].attack, 5);
  assert!(opponent_swing(&post_hatch).lethal, "对手倒计时 1 孵化 5 攻怪应对 5 血我方构成致死");

  // 2) 对手 deckCount=0 抽死神判负
  let st_deckout = GameState::from_json(
    &json!({
      "turn": 10,
      "mySeat": "first",
      "me": { "heroClass": "梦魇", "health": 10, "maxHealth": 20, "resource": 0, "maxResource": 10 },
      "opponent": { "heroClass": "巫师", "health": 1, "maxHealth": 20, "resource": 0, "maxResource": 10, "handCount": 4, "deckCount": 0 }
    }),
    &reg,
  );
  let post_deckout = settle_to_opp_draw(&st_deckout, &rs, &reg);
  assert!(post_deckout.opponent.health <= 0, "对手牌库抽空应吃疲劳伤害致死: hp={}", post_deckout.opponent.health);
  let res_deckout = enumerate_turn_ends(
    &st_deckout,
    &rs,
    &reg,
    &EvalOpts::default(),
    None,
    0.0,
    &TeLeafConfig::default(),
    &TurnEndsOpts::default(),
    None,
  );
  assert!(res_deckout.value >= 1000.0, "对手抽空致死在搜索叶面应识别为斩杀胜利: {}", res_deckout.value);

  // 3) 零隐藏信息泄露：篡改对手 hand 内容不影响 settle_to_opp_draw 与搜索决策
  let make_secret = |opp_hand: serde_json::Value| {
    GameState::from_json(
      &json!({
        "turn": 6,
        "mySeat": "first",
        "me": {
          "heroClass": "梦魇",
          "health": 18,
          "maxHealth": 20,
          "resource": 2,
          "maxResource": 6,
          "emblems": [{ "name": "伊斯坦戴德 对 玛尔奇盖特" }],
          "hand": [{ "cardId": "10952110", "type": "minion", "cost": 6 }]
        },
        "opponent": {
          "heroClass": "精灵",
          "health": 18,
          "maxHealth": 20,
          "resource": 0,
          "maxResource": 5,
          "handCount": 2,
          "deckCount": 22,
          "hand": opp_hand,
          "board": [{ "uid": "ef1", "cardId": "10021110", "attack": 4, "health": 4 }]
        }
      }),
      &reg,
    )
  };
  let sa = make_secret(json!([
    { "cardId": "10011110", "cost": 1, "name": "卡片A" },
    { "cardId": "10011110", "cost": 1, "name": "卡片B" }
  ]));
  let sb = make_secret(json!([
    { "cardId": "10944120", "cost": 8, "name": "秘密高费终结者" },
    { "cardId": "10944110", "cost": 7, "name": "秘密直伤" }
  ]));
  let pa = settle_to_opp_draw(&sa, &rs, &reg);
  let pb = settle_to_opp_draw(&sb, &rs, &reg);
  assert_eq!(pa.me.health, pb.me.health);
  assert_eq!(pa.me.board.len(), pb.me.board.len());
  assert_eq!(pa.opponent.health, pb.opponent.health);
  assert_eq!(pa.opponent.board.len(), pb.opponent.board.len());
  assert_eq!(pa.opponent.deck_count, pb.opponent.deck_count);
  assert_eq!(pa.opponent.hand_count, pb.opponent.hand_count);

  let ra = enumerate_turn_ends(&sa, &rs, &reg, &EvalOpts::default(), None, 0.0, &TeLeafConfig::default(), &TurnEndsOpts::default(), None);
  let rb = enumerate_turn_ends(&sb, &rs, &reg, &EvalOpts::default(), None, 0.0, &TeLeafConfig::default(), &TurnEndsOpts::default(), None);
  assert_eq!(ra.index, rb.index);
  assert!((ra.value - rb.value).abs() < 1e-12);
}

#[test]
fn v5_boost_threshold_cost_and_ready_copies() {
  use super::heuristic::{Weights,boost_hand_value_gs};
  use crate::core::registry::boost_unlocks;
  let (mut reg,_) = load_env();
  let opts=EvalOpts {boost_dedup:true,..Default::default()};
  let w=Weights {boost_weight:1.,..Default::default()};
  let score=|reg:&CardRegistry,id:&str,n:i32,cost:i32,copies:usize| {
    let c=json!({"cardId":id,"attack":5,"cost":cost,"originalCost":cost,"counters":{"spellboost":n}});
    let st=GameState::from_json(&json!({"me":{"maxResource":4,"hand":vec![c;copies]}}),reg);
    boost_hand_value_gs(&st.me,&w,&opts,reg)
  };
  // The real card unlocks two generated spells. Test a synthetic Storm gate separately.
  assert!(score(&reg,"10834110",20,6,1)>score(&reg,"10834110",19,6,1));
  assert!(score(&reg,"10833310",5,3,1)-score(&reg,"10833310",4,3,1)>3.);
  let idx=reg.by_id["10834110"] as usize;
  reg.cards[idx].boost_unlocks=boost_unlocks(Some(&json!({"onPlay":{"grant":[
    {"keyword":"疾驰","gate":{"src":"cardX","min":20}}
  ]}})));
  let storm=|n,k|score(&reg,"10834110",n,6,k);
  assert!(storm(20,1)-storm(19,1)>7.5);
  assert_eq!(storm(20,1),storm(30,1));
  assert_eq!(storm(20,2),storm(20,1)*2.);
  assert_eq!(storm(19,2),storm(19,1));
  let cost=|n|score(&reg,"10032120",n,10,1);
  assert!(cost(6)-cost(5)>1.);
  assert!(cost(10)-cost(9)>1.);
  assert_eq!(cost(10),cost(15));
}

#[test]
fn v5_public_evolution_and_trade_damage() {
  let (reg,_)=load_env();
  let swing=|turn:i32,ep:i32,sep:i32,guard:bool,evolved:bool| {
    let board=if guard {vec![json!({"health":4,"attack":1,"grants":["guard"]})]}else{vec![]};
    let st=GameState::from_json(&json!({"turn":turn,"mySeat":"first","me":{"health":if guard {1}else{7},"board":board},
      "opponent":{"epRemaining":ep,"sepRemaining":sep,"board":[{"attack":5,"health":2,"evolved":evolved}]}}),&reg);
    opponent_swing(&st)
  };
  assert!(!swing(3,1,1,false,false).lethal);
  assert!(swing(4,1,0,false,false).lethal);
  assert!(!swing(6,1,1,false,true).lethal);
  assert!(!swing(5,0,1,false,false).lethal);
  assert!(swing(6,0,1,false,false).lethal);
  assert!(swing(6,1,1,true,false).lethal);
  assert!(!swing(6,1,0,true,false).lethal);
}

#[test]
fn v5_features_public_only_and_buckets(){
  use super::phi_vector::phi_vector_gs;
  use crate::core::registry::emblem_buckets;
  let (mut reg,_)=load_env();
  let mask=emblem_buckets(Some(&json!({"onTurnStart":{"damage":[{}],"draw":[{}]},
    "onUnitEnter":{"ally":{"summon":[{}],"heal":[{}]}},"lastWords":{"destroy":[{}],"restore":[{}]}})));
  assert_eq!(mask,63);
  for def in &reg.emblems {
    if def.raw_effects.is_some() {
      assert_ne!(def.feature_mask,0,"unclassified emblem: {}",def.name);
    }
  }
  assert_eq!(reg.emblem_by_name("飞跃的姐妹·贝尔迪俪亚&卡诗黛儿").unwrap().feature_mask,4);
  assert_eq!(reg.emblem_by_name("末日变换·格莫瑞").unwrap().feature_mask,2);
  assert_eq!(reg.emblem_by_name("希望的光彩·莉迪耶尔").unwrap().feature_mask,16);
  let name=reg.emblems[0].name.clone();
  reg.emblems[0].feature_mask=mask;
  let e=json!({"name":name,"countdown":2});
  let make=|secret:&str|GameState::from_json(&json!({"turn":8,"me":{"health":2,"maxResource":7,
    "board":[{"attack":4,"health":5,"superEvolved":true}],"emblems":[e.clone()],
    "counters":{"anaTriggers":3},"amulets":[{"countdown":3}],
    "hand":[{"cardId":"10834110","attack":7,"health":7,"keywords":["疾驰"],"cost":6}]},
    "opponent":{"health":20,"heroClass":"复仇者","maxResource":8,"handCount":5,"hand":[{"cardId":secret}],
      "emblems":[e.clone()],"playedCardIds":[11074110,11073310],"counters":{"shadow":7,"evolved":3},
      "amulets":[{"cardId":"90001210","countdown":1,"stack":2,"tribe":["证据"]}]}}),&reg);
  let opts=EvalOpts::default();
  let a=phi_vector_gs(&make("11074110"),&opts,&reg);
  let b=phi_vector_gs(&make("10834110"),&opts,&reg);
  assert_eq!(a,b);
  assert!(a[95] > 0. && a[96] > 0. && a[95] != a[96]);
  assert_eq!(&a[66..75],&[1.;9]);
  assert_eq!(&a[75..84],&[4.,5.,0.,0.,1.,0.,3.,1.,1.]);
  assert_eq!(&a[84..91],&[4.,7.,3.,1.,7.,3.,2.]);
  assert!(a[91]>0. && a[91]<=1. && a[92]>=a[91]);
  let mut less_hp=make("11074110");
  less_hp.me.health=1;
  assert!(phi_vector_gs(&less_hp,&opts,&reg)[91]>=a[91]);
}

#[test]
fn v5_conditional_storm_and_ana_projection(){
  let (reg,_)=load_env();
  let make=|combo:i32,sep:i32,hp:i32,active:&str|{
    let gs=GameState::from_json(&json!({"turn":8,"activePlayer":active,"me":{
      "health":hp,"maxResource":8,"resource":8,"sepRemaining":sep,
      "emblems":[{"name":crate::core::emblem::ANA_NAME}],
      "counters":{"anaTriggers":2,"combo":combo},
      "hand":[{"cardId":"10712110","cost":2,"attack":2},{"cardId":"10914110","attack":3,"cost":3},
        {"cardId":"10954120","attack":8,"cost":8},{"cardId":"11024110","cost":9,"attack":7,"health":5}]
    },"opponent":{"health":20}}),&reg);
    let v=super::phi_vector::phi_vector_gs(&gs,&EvalOpts::default(),&reg);
    (v[59],v[85],v[86])
  };
  assert_eq!(make(1,0,2,"me"),(1.,7.,2.));
  assert_eq!(make(2,1,10,"me"),(4.,23.,2.));
  assert_eq!(make(3,1,10,"me").2,3.);
  assert_eq!(make(3,1,10,"opponent").2,2.);
}

#[test]
fn unified_opponent_board_uses_all_survivors_and_preserves_legacy_inputs() {
  use super::phi_vector::{phi_vector,phi_vector_gs,PHI_VECTOR_NAMES};
  use super::phi_learned::{PhiModel, learned_phi_value_gs, learned_phi_value};
  let (reg,_)=load_env();
  let raw=json!({"me":{"health":20},"opponent":{"health":20,"board":[
    {"attack":1,"health":1},{"attack":2,"health":2,"effects":{"onTurnEnd":{"draw":1}}},
    {"attack":2,"health":2,"silenced":true,"effects":{"onTurnEnd":{"draw":1}}}
  ]}});
  let gs=GameState::from_json(&raw,&reg);
  let input:crate::core::state::StateInput=serde_json::from_value(raw).unwrap();
  let units=&gs.opponent.board;
  let value=|b:&[crate::core::state::Unit]|super::te_leaf::opponent_board_value(b,&reg);
  assert!(value(&units[..1])>0.);
  assert!(value(&units[1..2])>value(&units[2..]));
  let legacy=EvalOpts::default();
  let new=EvalOpts{unified_board:true,..Default::default()};
  let w=super::heuristic::Weights::default();
  let expected=(value(units)*w.unit_weight*w.opp_unit_discount) as f32;
  let mut v=phi_vector_gs(&gs,&new,&reg);
  assert_eq!(v[1],expected);
  assert_eq!(phi_vector(&input,&new,&reg)[1],expected);
  let old=phi_vector_gs(&gs,&legacy,&reg);
  assert_ne!(old[1],expected);
  v[1]=old[1];
  assert_eq!(v,old);
  let mut weights=vec![0.;93]; weights[1]=1.;
  let mut raw=json!({"names":PHI_VECTOR_NAMES[..93].to_vec(),"w":weights,"mu":vec![0.;93],"sd":vec![1.;93]});
  let old_model=PhiModel::load_from_str(&raw.to_string()).unwrap();
  raw["unifiedBoard"]=json!(true);
  let new_model=PhiModel::load_from_str(&raw.to_string()).unwrap();
  assert_eq!(learned_phi_value_gs(&gs,&new,&old_model,&reg),old[1] as f64);
  assert_eq!(learned_phi_value_gs(&gs,&legacy,&new_model,&reg),expected as f64);
  assert_eq!(learned_phi_value(&input,&legacy,&new_model,&reg),expected as f64);
  raw["boardScale"]=json!(1.25);
  raw["restoreBigLeft"]=json!(true);
  let tuned=PhiModel::load_from_str(&raw.to_string()).unwrap();
  assert!(tuned.meta().restore_big_left);
  assert_eq!(learned_phi_value_gs(&gs,&legacy,&tuned,&reg),expected as f64);
  let score=|m|super::phi_learned::base_leaf_value_gs(&gs,&legacy,Some(m),1.,&reg);
  assert!((score(&new_model)-score(&tuned)-0.25*expected as f64).abs()<1e-5);
  raw["boardScale"]=json!(-1);
  assert!(PhiModel::load_from_str(&raw.to_string()).is_err());
}

#[test]
fn progress_profiles_match_public_and_native_features_and_keep_legacy_scores() {
  use super::phi_vector::{phi_vector, phi_vector_gs, PHI_VECTOR_NAMES, MODEL_INPUTS, PROFILE_SLOT};
  use super::phi_learned::{PhiModel, phi_learned_score};
  use crate::core::state::{StateInput, GameState};
  let (reg, _) = load_env();
  let value = json!({"me":{"health":20,"maxHealth":20,
    "hand":[{"cardId":"11074110","fused":3,"fusedKinds":["100","100",200]},
            {"cardId":"11074110","fused":1},{"cardId":"11073310","fusedKinds":["1","2","3"]}],
    "counters":{"enter:沉溺的实验体":5,"anaTriggers":7}},
    "opponent":{"health":9,"maxHealth":10,"counters":{"enter:沉溺的实验体":11}}});
  let input: StateInput = serde_json::from_value(value.clone()).unwrap();
  let opts = EvalOpts::default();
  let native = phi_vector_gs(&GameState::from_json(&value,&reg),&opts,&reg);
  let public = phi_vector(&input,&opts,&reg);
  assert_eq!([native[32],native[86],native[93],native[94]],[10.,7.,2.,5.]);
  assert_eq!(&public[93..], &native[93..]);
  for index in [PROFILE_SLOT,93,94] {
    let mut names = PHI_VECTOR_NAMES[..MODEL_INPUTS].to_vec();
    names[PROFILE_SLOT]=PHI_VECTOR_NAMES[index];
    let mut weights=vec![0.;MODEL_INPUTS];
    weights[PROFILE_SLOT]=3.;
    let model=PhiModel::load_from_str(&json!({"names":names,"w":weights,
      "mu":vec![1.;MODEL_INPUTS],"sd":vec![2.;MODEL_INPUTS]}).to_string()).unwrap();
    assert_eq!(phi_learned_score(&native,&model),1.5*(native[index] as f64-1.));
  }
  for index in [PROFILE_SLOT,93,94] {
    let mut names=PHI_VECTOR_NAMES[..MODEL_INPUTS].to_vec();
    names[PROFILE_SLOT]=PHI_VECTOR_NAMES[index];
    names.extend_from_slice(&PHI_VECTOR_NAMES[95..]);
    let mut w=vec![0.;95];
    w[PROFILE_SLOT]=1.;
    w[93]=2.;
    w[94]=4.;
    let mut raw=json!({"names":names,"w":w,"mu":vec![0.;95],"sd":vec![1.;95]});
    let m=PhiModel::load_from_str(&raw.to_string()).unwrap();
    let expected=native[index]+2.*native[95]+4.*native[96];
    assert!((phi_learned_score(&native,&m)-expected as f64).abs()<1e-5);
    raw["names"][94]=json!(PHI_VECTOR_NAMES[95]);
    assert!(PhiModel::load_from_str(&raw.to_string()).is_err());
  }
  let mut empty=value;
  empty["me"]["hand"]=json!([]);
  empty["me"]["counters"]=json!({});
  let v=phi_vector_gs(&GameState::from_json(&empty,&reg),&opts,&reg);
  assert_eq!(&v[93..95],&[0.,0.]);
}
