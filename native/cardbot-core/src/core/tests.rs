use crate::core::damage::{
  apply_damage_ops, damage_unit, distribute_damage, hurt_leader, revert_temp_buffs, DamageOpts,
};
use crate::core::dynamic::{add_earth_sigil, earth_sigil_total};
use crate::core::emblem::{gain_emblem, tick_emblems};
use crate::core::legality::{apply_action_locally, enumerate_actions, leader_face_damage};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  grant_flags, Action, ActivePlayer, CardType, GameState, PlayerState, Unit,
};
use crate::core::states::has_grant;
use serde_json::json;
use std::collections::HashSet;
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

fn find_act(acts: &[Action], prefix: &str) -> Action {
  acts
    .iter()
    .find(|a| a.action_key().starts_with(prefix))
    .cloned()
    .unwrap_or_else(|| panic!("未找到前缀为 {} 的动作", prefix))
}

#[test]
fn test_rule01_super_evolve_immune_and_kill_face_damage() {
  let (reg, rs) = load_ctx();
  let st_val = json!({
    "turn": 7,
    "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 0, "maxResource": 7,
      "epRemaining": 2, "sepRemaining": 2, "evolvedThisTurn": false,
      "board": [
        { "uid": "m1", "cardId": "10131110", "name": "我方怪", "attack": 2, "health": 2, "canAttack": false, "summonedThisTurn": true }
      ]
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [
        { "uid": "e1", "cardId": "x1", "name": "敌方大怪", "attack": 5, "health": 5 }
      ]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let acts = enumerate_actions(&gs, &rs, &reg);
  let se = find_act(&acts, "EVOLVE:a0:msuper");
  let after_se = apply_action_locally(&gs, &se, &rs, &reg);
  assert_eq!(after_se.me.sep_remaining, 1);
  assert!(after_se.me.board[0].super_evolved);
  assert_eq!(after_se.me.board[0].attack, 5);
  assert_eq!(after_se.me.board[0].health, 5);
  assert!(after_se.me.board[0].can_attack);
  assert!(has_grant(&after_se.me.board[0], grant_flags::IMMUNE_DAMAGE));
  assert!(has_grant(&after_se.me.board[0], grant_flags::IMMUNE_DESTROY));

  // 超进化随从攻击敌方 5/5，当回合免伤不掉血，击杀敌方随从打脸 1 点
  let atk_acts = enumerate_actions(&after_se, &rs, &reg);
  let atk = find_act(&atk_acts, "ATTACK:a0:tUNIT0");
  let after_atk = apply_action_locally(&after_se, &atk, &rs, &reg);
  assert_eq!(after_atk.opponent.board.len(), 0);
  assert_eq!(after_atk.opponent.health, 19);
  assert_eq!(after_atk.me.board.len(), 1);
  assert_eq!(after_atk.me.board[0].health, 5);

  // 回合末回收 tempGrants 免疫
  let end_act = find_act(&enumerate_actions(&after_atk, &rs, &reg), "END_TURN");
  let after_end = apply_action_locally(&after_atk, &end_act, &rs, &reg);
  assert!(!has_grant(&after_end.me.board[0], grant_flags::IMMUNE_DAMAGE));
  assert!(!has_grant(&after_end.me.board[0], grant_flags::IMMUNE_DESTROY));
}

#[test]
fn test_rule02_guard_stealth_and_ignore_guard() {
  let (reg, rs) = load_ctx();
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 0, "maxResource": 5,
      "board": [
        { "uid": "u1", "cardId": "x1", "attack": 4, "health": 4, "canAttack": true, "summonedThisTurn": false, "grants": ["ignoreGuard"] },
        { "uid": "u2", "cardId": "x2", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false, "grants": [] }
      ]
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [
        { "uid": "g1", "cardId": "y1", "attack": 2, "health": 4, "grants": ["guard"] },
        { "uid": "gs", "cardId": "y2", "attack": 2, "health": 2, "grants": ["guard", "stealth"] },
        { "uid": "gw", "cardId": "y3", "attack": 2, "health": 3, "grants": ["guard", "ward"] }
      ]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let keys: Vec<String> = enumerate_actions(&gs, &rs, &reg)
    .into_iter()
    .map(|a| a.action_key())
    .collect();
  // u1 带 ignoreGuard 可直接打脸；u2 只能打明牌守护 g1，不打 gs 与 gw
  assert!(keys.contains(&"ATTACK:a0:tLEADER".to_string()));
  assert!(!keys.contains(&"ATTACK:a1:tLEADER".to_string()));
  assert!(keys.contains(&"ATTACK:a1:tUNIT0".to_string()));
  assert!(!keys.contains(&"ATTACK:a1:tUNIT1".to_string()));
  assert!(!keys.contains(&"ATTACK:a1:tUNIT2".to_string()));
  // 我方有 ignoreGuard 时 leader_face_damage 统计所有可打脸单位总攻 (4 + 3)
  assert_eq!(leader_face_damage(&gs), 7);

  // 仅剩【守护+威慑】gw 时，不可被指定，不阻挡打脸也不计入有效守护
  let gw_only = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 0, "maxResource": 5,
      "board": [
        { "uid": "u2", "cardId": "x2", "attack": 3, "health": 3, "canAttack": true, "summonedThisTurn": false, "grants": [] }
      ]
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [
        { "uid": "gw", "cardId": "y3", "attack": 2, "health": 3, "grants": ["guard", "ward"] }
      ]
    }
  });
  let gs2 = GameState::from_json(&gw_only, &reg);
  let keys2: Vec<String> = enumerate_actions(&gs2, &rs, &reg)
    .into_iter()
    .map(|a| a.action_key())
    .collect();
  assert!(keys2.contains(&"ATTACK:a0:tLEADER".to_string()));
  assert!(!keys2.contains(&"ATTACK:a0:tUNIT0".to_string()));
  assert_eq!(leader_face_damage(&gs2), 3);
}

#[test]
fn test_rule03_earth_sigil_stack_and_hand_passive() {
  let (reg, rs) = load_ctx();
  let mut p = PlayerState::default();
  p.amulets_mut().push(Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: std::sync::Arc::from("s1"),
      card_id: std::sync::Arc::from("90031210"),
      name: std::sync::Arc::from("大地之魔片"),
      keywords: std::sync::Arc::new(vec!["土之印".to_string()]),
      ..Default::default()
    }),
    card_type: CardType::Amulet,
    stack: Some(1),
    ..Unit::default()
  });
  let added = add_earth_sigil(&mut p, 3, rs.earth_sigil_keyword(), &rs, &reg);
  assert_eq!(added, 3);
  assert_eq!(p.amulets.len(), 1);
  assert_eq!(earth_sigil_total(&p, rs.earth_sigil_keyword()), 4);
}

#[test]
fn test_rule04_consume_gate_batch_spent_shared() {
  let (reg, rs) = load_ctx();
  let mut me = PlayerState::default();
  let mut foe = PlayerState::default();
  me.counters_mut().insert("cemetery".to_string(), 6);
  let ops = vec![
    json!({ "op": "damage", "to": "enemyLeader", "amount": 2, "gate": { "src": "counter", "key": "cemetery", "min": 6, "consume": true } }),
    json!({ "op": "damage", "to": "enemyLeader", "amount": 3, "gate": { "src": "counter", "key": "cemetery", "min": 6, "consume": true } }),
  ];
  let mut spent = HashSet::new();
  let mut opts = DamageOpts {
    card: None,
    entrant: None,
    attack_target: None,
    attack_leader: false,
    skip_after_undead_return: false,
    spent: &mut spent,
    hand_cards_own: None,
    hand_cards_foe: None,
    chosen_target: None,
    chosen_zone: None,
    chosen_hand_index: None,
    full: None,
  };
  apply_damage_ops(&mut me, &mut foe, &ops, None, &rs, &reg, &mut opts);
  assert_eq!(me.counters.get("cemetery").copied(), Some(0));
  assert_eq!(foe.health, -5);
}

#[test]
fn test_rule05_distribute_damage_and_barrier() {
  let mut board = vec![
    Unit {
      identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
        uid: std::sync::Arc::from("b1"),
        ..Default::default()
      }),
      attack: 2,
      health: 2,
      max_health: 2,
      grants: grant_flags::BARRIER,
      ..Unit::default()
    },
    Unit {
      identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
        uid: std::sync::Arc::from("b2"),
        ..Default::default()
      }),
      attack: 1,
      health: 2,
      max_health: 2,
      ..Unit::default()
    },
  ];
  let mut leader = PlayerState {
    health: 20,
    max_health: 20,
    ..PlayerState::default()
  };
  let mut hits = Vec::new();
  // 5 点分配伤：1 点破 b1 屏障，2 点打死 b1，2 点打死 b2 => 5 点耗尽
  distribute_damage(&mut board, 5, Some(&mut leader), &mut hits);
  assert_eq!(board[0].health, 0);
  assert_eq!(board[1].health, 0);
  assert_eq!(leader.health, 20);

  // 额外 1 点伤害打屏障再打脸测试
  let mut u = Unit {
    health: 3,
    grants: grant_flags::BARRIER,
    ..Unit::default()
  };
  assert!(!damage_unit(&mut u, 10));
  assert_eq!(u.health, 3);
  assert!(!has_grant(&u, grant_flags::BARRIER));
  assert!(damage_unit(&mut u, 3));
}

#[test]
fn test_rule06_emblem_limit_stacking_and_tick_last_words() {
  let (reg, rs) = load_ctx();
  let mut p = PlayerState::default();
  for i in 0..5 {
    let r = gain_emblem(
      &mut p,
      &json!({ "name": format!("纹章{}", i), "countdown": 1 }),
      &rs,
      &reg,
    );
    assert!(r.gained);
  }
  // 满 5 个后第 6 个被拒
  let r6 = gain_emblem(&mut p, &json!({ "name": "纹章5", "countdown": 2 }), &rs, &reg);
  assert!(!r6.gained);
  assert_eq!(r6.reason, "full");

  // 倒计数归零摘除
  let exp = tick_emblems(&mut p);
  assert_eq!(exp.len(), 5);
  assert_eq!(p.emblems.len(), 0);
}

#[test]
fn test_rule07_silence_clears_grants_keywords_and_attacks_per_turn() {
  let (reg, rs) = load_ctx();
  let mut me = PlayerState::default();
  let mut foe = PlayerState::default();
  foe.board_mut().push(Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: std::sync::Arc::from("t1"),
      card_id: std::sync::Arc::from("10131110"),
      name: std::sync::Arc::from("墙怪"),
      keywords: std::sync::Arc::new(vec!["守护".to_string(), "威慑".to_string()]),
      ..Default::default()
    }),
    attack: 4,
    health: 4,
    max_health: 4,
    grants: grant_flags::GUARD | grant_flags::WARD,
    attacks_per_turn: 3,
    attacks_left: 3,
    ..Unit::default()
  });
  let ops = vec![json!({ "op": "silence", "to": "enemyFollowerAll" })];
  let mut spent = HashSet::new();
  let mut opts = DamageOpts {
    card: None,
    entrant: None,
    attack_target: None,
    attack_leader: false,
    skip_after_undead_return: false,
    spent: &mut spent,
    hand_cards_own: None,
    hand_cards_foe: None,
    chosen_target: None,
    chosen_zone: None,
    chosen_hand_index: None,
    full: None,
  };
  apply_damage_ops(&mut me, &mut foe, &ops, None, &rs, &reg, &mut opts);
  let t = &foe.board[0];
  assert!(t.silenced);
  assert_eq!(t.grants, 0);
  assert!(t.keywords.is_empty());
  assert_eq!(t.attacks_per_turn, 1);
  assert_eq!(t.attacks_left, 1);
}

#[test]
fn test_rule08_suppress_enhance_emblem_and_normal_enhance() {
  let (reg, rs) = load_ctx();
  // 用带爆能的随从，在无压制纹章 vs 有 suppressEnhance 纹章下测试费用扣除
  let card = reg
    .cards
    .iter()
    .find(|c| {
      c.card_type == "minion"
        && c.cost < 5
        && c
          .raw_effects
          .as_ref()
          .and_then(|e| e.get("enhance"))
          .and_then(|x| x.get("cost"))
          .and_then(|v| v.as_f64())
          .is_some_and(|ec| ec > c.cost as f64 && ec <= 8.0)
    })
    .expect("应找到带爆能强化的小费随从");
  let enh_cost = card
    .raw_effects
    .as_ref()
    .unwrap()
    .get("enhance")
    .unwrap()
    .get("cost")
    .unwrap()
    .as_f64()
    .unwrap() as i32;

  let st_val = json!({
    "turn": 8, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 8, "maxResource": 8,
      "hand": [{ "cardId": card.id_str, "name": card.name, "type": "follower", "cost": card.cost, "originalCost": card.cost, "attack": card.atk, "health": card.life }],
      "board": [], "amulets": [],
      "emblems": [{ "name": "压制测试", "effects": { "statics": ["suppressEnhance"] } }]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let act = find_act(&enumerate_actions(&gs, &rs, &reg), "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &act, &rs, &reg);
  // 被压制后只付基础费用而非 enh_cost
  assert_eq!(after.me.resource, 8 - card.cost);

  let mut gs_no_emb = gs.clone();
  gs_no_emb.me.emblems_mut().clear();
  let act2 = find_act(&enumerate_actions(&gs_no_emb, &rs, &reg), "PLAY_CARD:h0");
  let after2 = apply_action_locally(&gs_no_emb, &act2, &rs, &reg);
  assert_eq!(after2.me.resource, 8 - enh_cost);
}

#[test]
fn test_rule09_modes_pruning_and_selection() {
  let (reg, rs) = load_ctx();
  // 10954120 伽罗塔德 对 泽特：模式 0 自伤2 / 模式 1 敌全场打8
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "hand": [{ "cardId": "10954120", "name": "伽罗塔德", "type": "spell", "cost": 2, "originalCost": 2 }],
      "board": [], "amulets": []
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [{ "uid": "e1", "cardId": "x1", "attack": 5, "health": 5 }]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let acts = enumerate_actions(&gs, &rs, &reg);
  let m0 = find_act(&acts, "PLAY_CARD:h0:i0");
  let m1 = find_act(&acts, "PLAY_CARD:h0:i1");
  let a0 = apply_action_locally(&gs, &m0, &rs, &reg);
  let a1 = apply_action_locally(&gs, &m1, &rs, &reg);
  assert_eq!(a0.me.health, 18);
  assert_eq!(a1.opponent.board.len(), 0);
}

#[test]
fn test_rule10_amulet_activate_self_destroy_and_last_words() {
  let (reg, rs) = load_ctx();
  // 带 selfDestroy 的自定义护符 + 谢幕曲打敌方主战者 3 点
  let st_val = json!({
    "turn": 3, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 3, "maxResource": 3,
      "hand": [], "board": [],
      "amulets": [{
        "uid": "a1", "cardId": "custom_act", "name": "自爆护符", "cardType": "amulet",
        "health": 1, "maxHealth": 1, "hasActivatedThisTurn": false,
        "effects": {
          "activate": { "cost": 1, "selfDestroy": true, "onActivate": {} },
          "lastWords": { "damage": [{ "to": "enemyLeader", "amount": 3 }] }
        }
      }]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let act = find_act(&enumerate_actions(&gs, &rs, &reg), "ACTIVATE:u0");
  let after = apply_action_locally(&gs, &act, &rs, &reg);
  assert_eq!(after.me.resource, 2);
  assert_eq!(after.me.amulets.len(), 0);
  assert_eq!(after.opponent.health, 17);
}

#[test]
fn test_rule10b_stacked_evidence_amulet_once_per_turn_and_restack_reset() {
  let (reg, rs) = load_ctx();
  // 场上「神域的物证 ×2」，手牌还有 1 张「神域的物证」(90001210)。
  // 规则：证据护符合计只占 1 格；启动一次只扣 1 层且本回合锁死；新证据入场叠回 ×2
  // 并把本回合的启动锁解开（可以再启动一次）。
  let st_val = json!({
    "turn": 4, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "deckCount": 20,
      "hand": [
        { "cardId": "90001210", "name": "神域的物证", "type": "amulet", "cost": 1, "originalCost": 1, "tribe": ["证据"], "keywords": ["证据", "启动"] }
      ],
      "board": [],
      "amulets": [
        { "uid": "ev1", "cardId": "90001210", "name": "神域的物证", "cardType": "amulet", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["证据"], "keywords": ["证据", "启动"], "stack": 2, "hasActivatedThisTurn": false }
      ]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs0 = GameState::from_json(&st_val, &reg);

  // 1. 启动一次：层数 2 -> 1，仍占 1 格，本回合已启动锁为 true
  let act1 = find_act(&enumerate_actions(&gs0, &rs, &reg), "ACTIVATE:u0");
  let gs1 = apply_action_locally(&gs0, &act1, &rs, &reg);
  assert_eq!(gs1.me.amulets.len(), 1);
  assert_eq!(gs1.me.amulets[0].stack, Some(1));
  assert!(gs1.me.amulets[0].has_activated_this_turn);

  // 2. 只剩「证据×1」，本回合不应再出现 ACTIVATE
  let next_actions_1 = enumerate_actions(&gs1, &rs, &reg);
  assert!(
    !next_actions_1.iter().any(|a| a.action_type == "ACTIVATE"),
    "证据×2 启动变为 ×1 后，本回合不应允许再次启动"
  );

  // 3. 打出手牌中的新「神域的物证」：叠到同一栏位变为 ×2，并重置本回合启动锁
  let play_ev = find_act(&next_actions_1, "PLAY_CARD:h0");
  let gs2 = apply_action_locally(&gs1, &play_ev, &rs, &reg);
  assert_eq!(gs2.me.amulets.len(), 1, "证据护符应合并进同一栏位");
  assert_eq!(gs2.me.amulets[0].stack, Some(2));
  assert!(!gs2.me.amulets[0].has_activated_this_turn);

  // 4. 叠回 ×2 后本回合可以再次启动
  let next_actions_2 = enumerate_actions(&gs2, &rs, &reg);
  assert!(
    next_actions_2.iter().any(|a| a.action_type == "ACTIVATE"),
    "新证据进场叠回 ×2 后，本回合应允许再次启动"
  );
}

#[test]
fn test_rule10c_evidence_amulet_merges_on_full_board() {
  let (reg, rs) = load_ctx();
  // 满场（4 随从 + 1 证据护符 = 5 格）时仍能打出新的证据护符：它合并进已有栏位。
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "deckCount": 20,
      "hand": [
        { "cardId": "90001210", "name": "神域的物证", "type": "amulet", "cost": 1, "originalCost": 1, "tribe": ["证据"], "keywords": ["证据", "启动"] }
      ],
      "board": [
        { "uid": "b1", "cardId": "x1", "attack": 1, "health": 1 },
        { "uid": "b2", "cardId": "x2", "attack": 1, "health": 1 },
        { "uid": "b3", "cardId": "x3", "attack": 1, "health": 1 },
        { "uid": "b4", "cardId": "x4", "attack": 1, "health": 1 }
      ],
      "amulets": [
        { "uid": "ev1", "cardId": "90001210", "name": "神域的物证", "cardType": "amulet", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["证据"], "keywords": ["证据", "启动"], "stack": 1, "hasActivatedThisTurn": true }
      ]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let acts = enumerate_actions(&gs, &rs, &reg);
  let play_ev = find_act(&acts, "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &play_ev, &rs, &reg);
  assert_eq!(after.me.amulets.len(), 1);
  assert_eq!(after.me.amulets[0].stack, Some(2));
  assert!(!after.me.amulets[0].has_activated_this_turn);
}

#[test]
fn test_rule10d_board_tribe_count_uses_stack() {
  let (reg, rs) = load_ctx();
  // 11053310 诺克坦的审讯：X = 自己的战场上的证据数。证据×3 必须算 3。
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "deckCount": 20,
      "hand": [
        { "cardId": "11053310", "name": "诺克坦的审讯", "type": "spell", "cost": 1, "originalCost": 1 }
      ],
      "board": [],
      "amulets": [
        { "uid": "ev1", "cardId": "90001210", "name": "神域的物证", "cardType": "amulet", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["证据"], "keywords": ["证据", "启动"], "stack": 3 }
      ]
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [{ "uid": "e1", "cardId": "y1", "attack": 5, "health": 5 }]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let act = find_act(&enumerate_actions(&gs, &rs, &reg), "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &act, &rs, &reg);
  assert_eq!(after.opponent.board.len(), 1);
  assert_eq!(
    after.opponent.board[0].health, 2,
    "X 应为证据层数 3（而非栏位数 1），5/5 应剩 2"
  );
}

#[test]
fn test_rule11_10503210_great_game_world_countdown_dec() {
  let (reg, rs) = load_ctx();
  let st_val = json!({
    "turn": 4, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 2, "maxResource": 4,
      "deckCount": 20,
      "hand": [{ "cardId": "10131110", "name": "二费卡", "type": "follower", "cost": 2, "originalCost": 2, "attack": 2, "health": 2 }],
      "board": [],
      "amulets": [{ "uid": "gw1", "cardId": "10503210", "name": "大游戏世界", "cardType": "amulet", "health": 1, "countdown": 1 }]
    },
    "opponent": {
      "health": 20, "maxHealth": 20,
      "board": [{ "uid": "e1", "cardId": "x", "cost": 2, "originalCost": 2, "attack": 2, "health": 5 }]
    }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let act = find_act(&enumerate_actions(&gs, &rs, &reg), "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &act, &rs, &reg);
  // 敌方场上有原始费用为 2 的随从 -> 大游戏世界 countdown 从 1 减为 0 -> 触发谢幕曲抽 2 张
  assert_eq!(after.me.amulets.len(), 0);
  assert_eq!(after.me.deck_count, Some(18));
}

#[test]
fn test_rule12_revert_temp_buffs_at_end_turn() {
  let mut p = PlayerState::default();
  p.board_mut().push(Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: std::sync::Arc::from("u1"),
      ..Default::default()
    }),
    attack: 5,
    health: 5,
    max_health: 5,
    attacks_per_turn: 3,
    attacks_left: 2,
    temp_attack_times: 2,
    temp_grants: grant_flags::IMMUNE_DAMAGE,
    rare: Some(Box::new(crate::core::state::UnitRare {
      temp_buffs: vec![(3, 2)],
      ..crate::core::state::UnitRare::default()
    })),
    ..Unit::default()
  });
  revert_temp_buffs(&mut p);
  let u = &p.board[0];
  assert_eq!(u.attack, 2);
  assert_eq!(u.health, 3);
  assert_eq!(u.max_health, 3);
  assert_eq!(u.attacks_per_turn, 1);
  assert_eq!(u.attacks_left, 1);
  assert_eq!(u.temp_grants, 0);
}

#[test]
fn test_rule13_leader_max_health_ratio_and_zero_no_clamp() {
  let (reg, rs) = load_ctx();
  let mut me = PlayerState {
    health: 20,
    max_health: 20,
    ..PlayerState::default()
  };
  let mut foe = PlayerState {
    health: 15,
    max_health: 15,
    ..PlayerState::default()
  };
  let mut spent = HashSet::new();
  let mut opts = DamageOpts {
    card: None,
    entrant: None,
    attack_target: None,
    attack_leader: false,
    skip_after_undead_return: false,
    spent: &mut spent,
    hand_cards_own: None,
    hand_cards_foe: None,
    chosen_target: None,
    chosen_zone: None,
    chosen_hand_index: None,
    full: None,
  };
  // 15 减半向下取整 = 7
  apply_damage_ops(
    &mut me,
    &mut foe,
    &[json!({ "op": "leaderMaxHealth", "to": "enemyLeader", "ratio": 0.5 })],
    None,
    &rs,
    &reg,
    &mut opts,
  );
  assert_eq!(foe.max_health, 7);
  assert_eq!(foe.health, 7);

  // delta 削减至 0 不锁 1
  apply_damage_ops(
    &mut me,
    &mut foe,
    &[json!({ "op": "leaderMaxHealth", "to": "enemyLeader", "delta": -10 })],
    None,
    &rs,
    &reg,
    &mut opts,
  );
  assert_eq!(foe.max_health, 0);
  assert_eq!(foe.health, 0);
}

#[test]
fn test_rule14_fusion_and_single_per_turn_limit() {
  let (reg, rs) = load_ctx();
  // 取一张真实带【融合】的卡（材料 any 或指定）
  let fusion_card = reg
    .cards
    .iter()
    .find(|c| {
      c.raw_effects
        .as_ref()
        .and_then(|e| e.get("fusion"))
        .and_then(|f| f.get("material"))
        .and_then(|m| m.as_str())
        == Some("any")
    })
    .or_else(|| {
      reg
        .cards
        .iter()
        .find(|c| c.raw_effects.as_ref().and_then(|e| e.get("fusion")).is_some())
    })
    .expect("应存在融合卡");

  let st_val = json!({
    "turn": 3, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 3, "maxResource": 3,
      "hand": [
        { "cardId": fusion_card.id_str, "name": fusion_card.name, "type": "follower", "cost": 8, "originalCost": 8 },
        { "cardId": "mat1", "name": "材料1", "type": "amulet", "cost": 1, "cls": "精灵", "tribe": ["财宝", "创造物", "机械", "自然"] },
        { "cardId": "mat2", "name": "材料2", "type": "amulet", "cost": 1, "cls": "精灵", "tribe": ["财宝", "创造物", "机械", "自然"] }
      ],
      "board": [], "amulets": []
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let fus = find_act(&enumerate_actions(&gs, &rs, &reg), "FUSION:h0");
  let after = apply_action_locally(&gs, &fus, &rs, &reg);
  assert_eq!(after.me.hand.as_ref().unwrap().len(), 2);
  assert_eq!(after.me.hand.as_ref().unwrap()[0].fused, 1);
  assert!(after.me.hand.as_ref().unwrap()[0].fused_this_turn);
  // 同回合不能第二次融合同一张卡
  assert!(
    !enumerate_actions(&after, &rs, &reg)
      .iter()
      .any(|a| a.action_type == "FUSION")
  );
}

#[test]
fn test_rule15_extra_pp_and_end_turn_flow() {
  let (reg, rs) = load_ctx();
  let st_val = json!({
    "turn": 2, "mySeat": "second", "activePlayer": "me",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 2, "maxResource": 2,
      "extraPp": { "available": true, "pending": false, "usedThisTurn": false, "uses": 0 },
      "hand": [],
      "board": [
        { "uid": "b1", "cardId": "x1", "attack": 2, "health": 3, "maxHealth": 3, "canAttack": false, "summonedThisTurn": true, "tempBuffs": [{ "attack": 1, "health": 1 }] }
      ],
      "amulets": [], "counters": { "combo": 2 }
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let xpp = find_act(&enumerate_actions(&gs, &rs, &reg), "USE_EXTRA_PP");
  let plan = crate::decide::turn_ends::enumerate_turn_ends(
    &gs, &rs, &reg, &Default::default(), None, 0.0, &Default::default(), &Default::default(), None,
  );
  assert!(!plan.moves.iter().any(|a| a.action_type == "USE_EXTRA_PP"));
  let after_pp = apply_action_locally(&gs, &xpp, &rs, &reg);
  assert_eq!(after_pp.me.resource, 3);
  assert!(after_pp.me.extra_pp.as_ref().unwrap().pending);
  assert_eq!(after_pp.me.extra_pp.as_ref().unwrap().uses, 0);
  let mut paid = after_pp.me.clone();
  crate::core::dynamic::pay_turn_resource(&mut paid, 2, &rs);
  assert_eq!(paid.extra_pp.as_ref().unwrap().uses, 0);
  assert!(paid.extra_pp.as_ref().unwrap().pending);
  crate::core::dynamic::pay_turn_resource(&mut paid, 1, &rs);
  assert_eq!(paid.extra_pp.as_ref().unwrap().uses, 1);
  assert!(!paid.extra_pp.as_ref().unwrap().pending);
  assert!(!after_pp.me.extra_pp.as_ref().unwrap().available);
  // 不能再次启用
  assert!(
    !enumerate_actions(&after_pp, &rs, &reg)
      .iter()
      .any(|a| a.action_type == "USE_EXTRA_PP")
  );

  let et = find_act(&enumerate_actions(&after_pp, &rs, &reg), "END_TURN");
  let after_et = apply_action_locally(&after_pp, &et, &rs, &reg);
  assert_eq!(after_et.active_player, ActivePlayer::Opponent);
  // Combo and attack readiness reset on the owner's next turn, not on passing.
  let mut opponent_turn = after_et.clone();
  let own = std::mem::replace(&mut opponent_turn.me, (*after_et.opponent).clone());
  opponent_turn.opponent = std::sync::Arc::new(own);
  opponent_turn.my_seat = gs.my_seat.other();
  opponent_turn.active_player = ActivePlayer::Me;
  let next_turn = crate::core::legality::settle_to_opp_draw(&opponent_turn, &rs, &reg);
  assert_eq!(next_turn.opponent.counters.get("combo").copied(), Some(0));
  assert_eq!(after_et.me.board[0].attack, 1);
  assert_eq!(after_et.me.board[0].health, 2);
  assert!(!after_et.me.board[0].can_attack);
  assert!(next_turn.opponent.board[0].can_attack);
  assert_eq!(next_turn.opponent.board[0].summoned_this_turn, Some(false));
}

#[test]
fn test_rule16_hurt_leader_damage_up() {
  let mut side = PlayerState {
    health: 20,
    max_health: 20,
    damage_up: 2,
    ..PlayerState::default()
  };
  let dealt = hurt_leader(&mut side, 3);
  assert_eq!(dealt, 5);
  assert_eq!(side.health, 15);
}

#[test]
fn branches_share_unit_identity_until_modified() {
  use std::sync::Arc;
  let mut original = Unit::default();
  original.name = Arc::from("original");
  let mut branch = original.clone();
  branch.health += 1;
  assert!(Arc::ptr_eq(&original.identity, &branch.identity));
  branch.name = Arc::from("transformed");
  assert_eq!(&*original.name, "original");
  assert!(!Arc::ptr_eq(&original.identity, &branch.identity));
}

#[test]
fn replacement_grants_and_activate_watchers() {
  use crate::core::state::GameState;
  let (reg, rs) = load_ctx();
  let board = json!({
    "turn":7,"mySeat":"first","activePlayer":"me",
    "me":{"resource":10,"maxResource":10,"health":20,"epRemaining":2,"sepRemaining":2,
      "hand":[],"board":[{"uid":"caster","cardId":"10042110","attack":3,"health":3}]},
    "opponent":{"health":20,"board":[
      {"uid":"a","cardId":"10911110","attack":1,"health":10},
      {"uid":"b","cardId":"10911110","attack":1,"health":10}]}
  });
  let state = GameState::from_json(&board, &reg);
  let mut tested = 0;
  for act in enumerate_actions(&state, &rs, &reg)
    .into_iter()
    .filter(|a| a.action_type == "EVOLVE")
  {
    let next = apply_action_locally(&state, &act, &rs, &reg);
    let hp: Vec<_> = next.opponent.board.iter().map(|u| u.health).collect();
    if act.mode.as_deref() == Some("super") {
      assert_eq!(hp, vec![6, 6]);
    } else {
      assert_eq!(hp.iter().sum::<i32>(), 16);
    }
    tested += 1;
  }
  assert_eq!(tested, 2);
  let mut board = board;
  board["me"]["board"] = json!([
    {"uid":"griffin","cardId":"10062120","attack":4,"health":4,"summonedThisTurn":true},
    {"uid":"hero","cardId":"10461110","attack":2,"health":2}
  ]);
  board["me"]["amulets"] = json!([{"uid":"proof","cardId":"90001210","type":"amulet",
    "name":"神域的物证","health":1,"stack":1,"tribe":["证据"]}]);
  let state = GameState::from_json(&board, &reg);
  let act = find_act(&enumerate_actions(&state, &rs, &reg), "ACTIVATE");
  let next = apply_action_locally(&state, &act, &rs, &reg);
  assert!(next.me.board[0].can_attack && has_grant(&next.me.board[0], grant_flags::CAN_HIT_LEADER));
  assert!(has_grant(&next.me.board[1], grant_flags::DRAIN));
  assert!(next.me.amulets.is_empty());

  board["me"]["board"] = json!([]);
  board["me"]["amulets"] = json!([]);
  board["me"]["hand"] = json!([{"cardId":"90021310","type":"spell","cost":1,"name":"黄金短剑"}]);
  let state = GameState::from_json(&board, &reg);
  let plays: Vec<_> = enumerate_actions(&state, &rs, &reg)
    .into_iter()
    .filter(|a| a.action_type == "PLAY_CARD")
    .collect();
  assert_eq!(plays.len(), 3);
  for act in plays {
    let next = apply_action_locally(&state, &act, &rs, &reg);
    assert_eq!(
      next.opponent.health + next.opponent.board.iter().map(|u| u.health).sum::<i32>(),
      39
    );
  }
}

#[test]
fn rampage_halves_per_fused_copy_even_on_empty_board() {
  let (reg, rs) = load_ctx();
  let card = |fused| json!({"cardId":"11074110","name":"人灭三恶·兰佩吉",
    "cost":9,"type":"minion","attack":7,"health":7,"fused":fused});
  let mut gs = GameState::from_json(&json!({"turn":9,"me":{"health":20,"resource":9,
    "maxResource":9,"hand":[card(0),card(2),card(1)]},
    "opponent":{"health":20,"maxHealth":20,"board":[]}}), &reg);
  for cap in [20,10,5] {
    gs.me.resource = 9;
    let play = enumerate_actions(&gs,&rs,&reg).into_iter()
      .find(|a| a.action_type=="PLAY_CARD" && a.hand_index==Some(0)).unwrap();
    gs = apply_action_locally(&gs,&play,&rs,&reg);
    assert_eq!((gs.opponent.max_health,gs.opponent.health),(cap,cap));
  }
}

#[test]
fn test_rule10e_same_name_evidence_replace_triggers_vanish() {
  let (reg, rs) = load_ctx();
  // 11003210 理想国·涅格尔赫亚：同名证据再次入场时，旧卡也必须消失并触发【消失时】回 2 血。
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 15, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "deckCount": 20,
      "hand": [
        { "cardId": "11003210", "name": "理想国·涅格尔赫亚", "type": "amulet", "cost": 1, "originalCost": 1, "tribe": ["证据"], "keywords": ["证据", "启动"] }
      ],
      "board": [],
      "amulets": [
        { "uid": "ev1", "cardId": "11003210", "name": "理想国·涅格尔赫亚", "cardType": "amulet", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["证据"], "keywords": ["证据", "启动"], "stack": 1, "hasActivatedThisTurn": true }
      ]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let acts = enumerate_actions(&gs, &rs, &reg);
  let play_ev = find_act(&acts, "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &play_ev, &rs, &reg);
  assert_eq!(after.me.amulets.len(), 1);
  assert_eq!(after.me.amulets[0].stack, Some(2));
  assert!(!after.me.amulets[0].has_activated_this_turn, "新证据入场后应可再次启动");
  assert_eq!(after.me.health, 17, "同名证据替换应触发旧卡消失回 2 血");
}

#[test]
fn test_rule03b_earth_sigil_amulet_merge_on_full_board_and_reset_activate() {
  let (reg, rs) = load_ctx();
  // 满场（4 随从 + 1 已启动的大地之魔片 ×2）打出魔女的炼金炉：合并进同一格、层数变为 3、重置启动锁。
  let st_val = json!({
    "turn": 5, "mySeat": "first",
    "me": {
      "health": 20, "maxHealth": 20, "resource": 5, "maxResource": 5,
      "deckCount": 20,
      "hand": [
        { "cardId": "10031210", "name": "魔女的炼金炉", "type": "amulet", "cost": 1, "originalCost": 1, "tribe": ["土之印"], "keywords": ["入场曲", "土之印", "启动"] }
      ],
      "board": [
        { "uid": "b1", "cardId": "x1", "attack": 1, "health": 1 },
        { "uid": "b2", "cardId": "x2", "attack": 1, "health": 1 },
        { "uid": "b3", "cardId": "x3", "attack": 1, "health": 1 },
        { "uid": "b4", "cardId": "x4", "attack": 1, "health": 1 }
      ],
      "amulets": [
        { "uid": "sg1", "cardId": "90031210", "name": "大地之魔片", "cardType": "amulet", "cost": 1, "health": 1, "maxHealth": 1, "tribe": ["土之印"], "keywords": ["土之印", "启动"], "stack": 2, "hasActivatedThisTurn": true }
      ]
    },
    "opponent": { "health": 20, "maxHealth": 20, "board": [] }
  });
  let gs = GameState::from_json(&st_val, &reg);
  let acts = enumerate_actions(&gs, &rs, &reg);
  let play_sg = find_act(&acts, "PLAY_CARD:h0");
  let after = apply_action_locally(&gs, &play_sg, &rs, &reg);
  assert_eq!(after.me.amulets.len(), 1, "新土之印护符应合并进已有栏位不占新格");
  assert_eq!(after.me.amulets[0].card_id.as_ref(), "10031210");
  assert_eq!(after.me.amulets[0].stack, Some(3));
  assert!(!after.me.amulets[0].has_activated_this_turn, "新土之印护符合并后应可再次启动");
}

#[test]
fn test_rule03c_add_earth_sigil_does_not_reset_activate() {
  let (reg, rs) = load_ctx();
  let mut p = PlayerState::default();
  p.amulets_mut().push(Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: std::sync::Arc::from("sg1"),
      card_id: std::sync::Arc::from("90031210"),
      name: std::sync::Arc::from("大地之魔片"),
      keywords: vec!["土之印".to_string(), "启动".to_string()].into(),
      ..Default::default()
    }),
    card_type: CardType::Amulet,
    stack: Some(1),
    has_activated_this_turn: true,
    ..Default::default()
  });
  let added = add_earth_sigil(&mut p, 2, rs.earth_sigil_keyword(), &rs, &reg);
  assert_eq!(added, 2);
  assert_eq!(earth_sigil_total(&p, rs.earth_sigil_keyword()), 3);
  assert!(p.amulets[0].has_activated_this_turn, "单纯增加土之印层数不应刷新启动状态");
}
