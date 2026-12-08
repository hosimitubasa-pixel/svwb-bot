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
  board_threat, eval_te_leaf, unit_threat, TeLeafConfig, TeRootSnapshot, ThreatConfig,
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
