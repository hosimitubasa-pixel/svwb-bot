use crate::core::dynamic::{
  bump_counters, evolve_by_effect, gate_satisfied, has_evidence_amulet_slot, init_earth_sigil,
  has_earth_sigil_slot, is_earth_sigil_amulet_card, is_evidence_amulet_card, pay_consume_gate,
  place_amulet_with_stacking, GateCtx,
};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, empty_arc_vec, grant_flags, parse_card_id_num, ActorRef, CardType, ExpireMark,
  PlayerState, Unit, UnitRare,
};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

pub fn resolve_actor_ref<'a>(
  r: &'a ActorRef,
  self_side: &'a PlayerState,
  foe: &'a PlayerState,
) -> Option<&'a Unit> {
  match r {
    ActorRef::SelfBoard(uid) => self_side.board.iter().find(|u| u.uid == *uid),
    ActorRef::SelfAmulet(uid) => self_side.amulets.iter().find(|u| u.uid == *uid),
    ActorRef::FoeBoard(uid) => foe.board.iter().find(|u| u.uid == *uid),
    ActorRef::FoeAmulet(uid) => foe.amulets.iter().find(|u| u.uid == *uid),
    ActorRef::SelfEmblem(_) => None,
    ActorRef::Detached(u) => Some(u),
  }
}

pub fn resolve_actor_ref_mut<'a>(
  r: &'a mut ActorRef,
  self_side: &'a mut PlayerState,
  foe: &'a mut PlayerState,
) -> Option<&'a mut Unit> {
  match r {
    ActorRef::SelfBoard(uid) => self_side.board_mut().iter_mut().find(|u| u.uid == *uid),
    ActorRef::SelfAmulet(uid) => self_side.amulets_mut().iter_mut().find(|u| u.uid == *uid),
    ActorRef::FoeBoard(uid) => foe.board_mut().iter_mut().find(|u| u.uid == *uid),
    ActorRef::FoeAmulet(uid) => foe.amulets_mut().iter_mut().find(|u| u.uid == *uid),
    ActorRef::SelfEmblem(_) => None,
    ActorRef::Detached(u) => Some(u),
  }
}

/// 折叠「召唤随机1个『A』或『B』」（对齐 `src/core/summon.js` `collapseRandomSummons`）。
pub fn collapse_random_summons(
  ops: &[Value],
  rng: &mut Option<&mut dyn FnMut() -> f64>,
) -> Vec<Value> {
  let mut out = Vec::with_capacity(ops.len());
  // 用 BTreeMap 或插入序Vec保持与 JS Map 插入顺序一致
  let mut order: Vec<String> = Vec::new();
  let mut pools: BTreeMap<String, Vec<Value>> = BTreeMap::new();

  for op in ops {
    if op.get("op").and_then(|v| v.as_str()) == Some("summon")
      && op.get("randomOne").and_then(|v| v.as_bool()) == Some(true)
    {
      let key = match op.get("randomGroup") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => "1".to_string(),
      };
      if !pools.contains_key(&key) {
        order.push(key.clone());
      }
      pools.entry(key).or_default().push(op.clone());
      continue;
    }
    out.push(op.clone());
  }

  for key in order {
    if let Some(pool) = pools.get(&key) {
      if pool.is_empty() {
        continue;
      }
      let at = if let Some(rand_fn) = rng.as_mut() {
        let r = rand_fn();
        ((r * (pool.len() as f64)).floor() as isize).clamp(0, (pool.len() - 1) as isize) as usize
      } else {
        0
      };
      out.push(pool[at].clone());
    }
  }
  out
}

const INHERENT_SUMMON_KEYWORDS: &[&str] = &[
  "守护",
  "突进",
  "疾驰",
  "毁灭",
  "必杀",
  "吸血",
  "虹吸",
  "灵气",
  "威慑",
  "屏障",
];

fn value_id_string(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

/// 将召唤操作落场（对齐 `src/core/summon.js` `applySummonOps`）。
pub fn apply_summon_ops(
  side: &mut PlayerState,
  foe: &PlayerState,
  ops: &[Value],
  ruleset: &Ruleset,
  reg: &CardRegistry,
  next_uid: &mut dyn FnMut() -> String,
  self_unit: Option<&ActorRef>,
  spent: &mut HashSet<String>,
  rng: &mut Option<&mut dyn FnMut() -> f64>,
) -> Vec<Unit> {
  let mut added = Vec::new();
  let cap = if ruleset.board_max > 0 {
    ruleset.board_max
  } else {
    5
  };

  let collapsed = collapse_random_summons(ops, rng);
  for op in &collapsed {
    let kind = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "summon" && kind != "selfCopy" {
      continue;
    }

    if let Some(gate) = op.get("gate").filter(|g| !g.is_null()) {
      let pass = {
        let su_ref = self_unit.and_then(|r| resolve_actor_ref(r, side, foe));
        let gctx = GateCtx {
          ruleset: Some(ruleset),
          reg: Some(reg),
          ..GateCtx::default()
        };
        gate_satisfied(Some(gate), Some(side), su_ref, Some(foe), ruleset, spent, &gctx)
      };
      if !pass {
        continue;
      }
      if gate.get("consume").and_then(|v| v.as_bool()) == Some(true)
        && !pay_consume_gate(Some(gate), side, ruleset, spent)
      {
        continue;
      }
    }

    let Some(count_f) = op.get("count").and_then(|v| v.as_f64()) else {
      continue;
    };
    if !count_f.is_finite() || count_f <= 0.0 {
      continue;
    }
    let count = count_f as usize;

    let copy_src = if kind == "selfCopy" {
      let Some(su) = self_unit.and_then(|r| resolve_actor_ref(r, side, foe)) else {
        continue;
      };
      if su.card_type == CardType::Amulet || su.health <= 0 {
        continue;
      }
      Some(su.clone())
    } else {
      None
    };

    let sc_meta_for_op = if copy_src.is_none() {
      let cid_opt = value_id_string(op.get("cardId"));
      cid_opt.as_deref().and_then(|s| reg.get_by_id(s))
    } else {
      None
    };

    let is_amulet = copy_src.is_none()
      && (op.get("type").and_then(|v| v.as_str()) == Some("amulet")
        || sc_meta_for_op.is_some_and(|sc| sc.card_type == "amulet"));
    let no_last_words = op.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true)
      || copy_src.as_ref().is_some_and(|cs| cs.no_last_words);
    let keywords: Arc<Vec<String>> = if let Some(cs) = copy_src.as_ref() {
      if no_last_words && cs.keywords.iter().any(|k| k == "谢幕曲") {
        Arc::new(
          cs.keywords
            .iter()
            .filter(|k| k.as_str() != "谢幕曲")
            .cloned()
            .collect(),
        )
      } else {
        cs.keywords.clone()
      }
    } else {
      let mut kws: Vec<String> = op
        .get("keywords")
        .and_then(|v| v.as_array())
        .map(|arr| {
          arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .filter(|k| !no_last_words || k != "谢幕曲")
            .collect()
        })
        .unwrap_or_default();
      if let Some(sc) = sc_meta_for_op {
        for kw in &sc.keywords {
          if INHERENT_SUMMON_KEYWORDS.contains(&kw.as_str())
            && !kws.iter().any(|existing| existing == kw)
          {
            kws.push(kw.clone());
          }
        }
      }
      if kws.is_empty() {
        empty_arc_vec()
      } else {
        Arc::new(kws)
      }
    };

    let (marks, temp_marks, extra_grants) = if let Some(cs) = copy_src.as_ref() {
      (cs.grants, cs.temp_grants, cs.extra_grants().to_vec())
    } else {
      let mut m = 0_u32;
      for k in keywords.iter() {
        m |= ruleset.grants_mask_of(k);
      }
      (m, 0_u32, Vec::new())
    };

    let stats_src = if copy_src.is_none()
      && op.get("statsFrom").and_then(|v| v.as_str()) == Some("selfUnit")
    {
      self_unit.and_then(|r| resolve_actor_ref(r, side, foe)).cloned()
    } else {
      None
    };

    let d_atk = op
      .get("deltaAttack")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite())
      .map(|f| f.trunc() as i32)
      .unwrap_or(0);
    let d_hp = op
      .get("deltaHealth")
      .and_then(|v| v.as_f64())
      .filter(|f| f.is_finite())
      .map(|f| f.trunc() as i32)
      .unwrap_or(0);

    let pre_evo = copy_src.is_some() && op.get("preEvolve").and_then(|v| v.as_bool()) == Some(true);
    let evo_sub_atk = if pre_evo {
      let cs = copy_src.as_ref().unwrap();
      if cs.super_evolved {
        3
      } else if cs.evolved {
        2
      } else {
        0
      }
    } else {
      0
    };
    let evo_sub_hp = if pre_evo {
      let cs = copy_src.as_ref().unwrap();
      if cs.super_evolved {
        3
      } else if cs.evolved {
        2
      } else {
        0
      }
    } else {
      0
    };

    let src_unit = stats_src.as_ref().or(copy_src.as_ref());
    let attack = if is_amulet {
      0
    } else {
      let base_a = src_unit.map_or_else(
        || op.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32,
        |u| u.attack,
      );
      (base_a - evo_sub_atk + d_atk).max(0)
    };
    let health = if is_amulet {
      1
    } else {
      let base_h = src_unit.map_or_else(
        || op.get("health").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32,
        |u| if u.health != 0 { u.health } else { 1 },
      );
      base_h - evo_sub_hp + d_hp
    };
    if health <= 0 {
      continue;
    }
    let max_health = if is_amulet {
      1
    } else if let Some(cs) = copy_src.as_ref() {
      health.max(cs.max_health.max(cs.health) - evo_sub_hp + d_hp)
    } else {
      health
    };

    let evolve_mode = if is_amulet {
      None
    } else if op.get("evolve").and_then(|v| v.as_str()) == Some("super") {
      Some("super")
    } else if op.get("evolve").is_some_and(|v| match v {
      Value::Bool(b) => *b,
      Value::String(s) => !s.is_empty(),
      Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
      _ => false,
    }) {
      Some("normal")
    } else {
      None
    };

    let mut evolve_on = evolve_mode.is_some();
    if let Some(eg) = op.get("evolveGate").filter(|g| !g.is_null()) {
      let pass = {
        let su_ref = self_unit.and_then(|r| resolve_actor_ref(r, side, foe));
        let gctx = GateCtx {
          ruleset: Some(ruleset),
          reg: Some(reg),
          ..GateCtx::default()
        };
        gate_satisfied(Some(eg), Some(side), su_ref, Some(foe), ruleset, spent, &gctx)
      };
      evolve_on = pass
        && if eg.get("consume").and_then(|v| v.as_bool()) == Some(true) {
          pay_consume_gate(Some(eg), side, ruleset, spent)
        } else {
          true
        };
    }
    let mut also_self_done = false;

    let (id_card_id, id_name, id_orig_cost, id_cost, id_tribe, id_cls): (
      Arc<str>,
      Arc<str>,
      i32,
      i32,
      Arc<Vec<String>>,
      Arc<str>,
    ) = if let Some(cs) = copy_src.as_ref() {
      let cid = if cs.card_id.is_empty() {
        if cs.name.is_empty() {
          Arc::from("token")
        } else {
          cs.name.clone()
        }
      } else {
        cs.card_id.clone()
      };
      let nm = if cs.name.is_empty() {
        Arc::from("token")
      } else {
        cs.name.clone()
      };
      let cls_v = if cs.cls.is_empty() {
        let s = op.get("cls").and_then(|v| v.as_str()).unwrap_or("");
        if s.is_empty() {
          empty_arc_str()
        } else {
          Arc::from(s)
        }
      } else {
        cs.cls.clone()
      };
      (cid, nm, cs.original_cost, cs.cost, cs.tribe.clone(), cls_v)
    } else {
      let nm_s = op.get("name").and_then(|v| v.as_str()).unwrap_or("token");
      let cid_opt = value_id_string(op.get("cardId"));
      let cid_s = cid_opt.as_deref().unwrap_or(nm_s);
      let sc_opt = reg.get_by_id(cid_s);
      let nm = sc_opt
        .filter(|sc| sc.name == nm_s)
        .map(|sc| sc.name_arc.clone())
        .unwrap_or_else(|| Arc::from(nm_s));
      let cid = sc_opt
        .map(|sc| sc.id_arc.clone())
        .unwrap_or_else(|| Arc::from(cid_s));
      let raw_c = op.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
      let def_c = if raw_c > 0 {
        raw_c
      } else if let Some(sc) = sc_opt {
        sc.cost.max(0)
      } else if cid_s == "90001210" {
        1
      } else {
        raw_c
      };
      let op_tr_vec: Vec<String> = op
        .get("tribe")
        .and_then(|v| v.as_array())
        .map(|arr| {
          arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.to_string()))
            .collect::<Vec<_>>()
        })
        .unwrap_or_default();
      let tr = if !op_tr_vec.is_empty() {
        Arc::new(op_tr_vec)
      } else if let Some(sc) = sc_opt.filter(|sc| !sc.tribe.is_empty()) {
        sc.tribe_arc.clone()
      } else if cid_s == "90001210" {
        Arc::new(vec!["证据".to_string()])
      } else {
        empty_arc_vec()
      };
      let cls_s = op.get("cls").and_then(|v| v.as_str()).unwrap_or("");
      let cls_v = if !cls_s.is_empty() {
        Arc::from(cls_s)
      } else if let Some(sc) = sc_opt.filter(|sc| !sc.cls.is_empty()) {
        sc.cls_arc.clone()
      } else {
        empty_arc_str()
      };
      (cid, nm, def_c, def_c, tr, cls_v)
    };

    let per_turn = if let Some(cs) = copy_src.as_ref() {
      cs.attacks_per_turn.max(1)
    } else {
      op.get("attackTimes")
        .and_then(|v| v.as_f64())
        .unwrap_or(1.0)
        .max(1.0) as i32
    };
    let copied_evolved = copy_src.as_ref().is_some_and(|cs| !pre_evo && cs.evolved);
    let copied_super_evolved = copy_src
      .as_ref()
      .is_some_and(|cs| !pre_evo && cs.super_evolved);
    let card_idx = reg.by_id.get(id_card_id.as_ref()).copied();
    let sc_meta = card_idx.and_then(|i| reg.cards.get(i as usize));
    let card_id_num = sc_meta
      .map(|sc| sc.id)
      .unwrap_or_else(|| parse_card_id_num(&id_card_id));
    let (expire_mark, vanish_on_leave) = if is_amulet {
      (None, sc_meta.is_some_and(|sc| sc.vanish_on_leave))
    } else if let Some(cs) = copy_src.as_ref() {
      (cs.expire().cloned(), cs.vanish_on_leave)
    } else {
      let sc_expire = sc_meta
        .and_then(|sc| sc.raw_effects.as_ref())
        .and_then(|e| e.get("selfTiming"))
        .and_then(|t| t.get("expire"))
        .and_then(|ev| ev.as_object())
        .map(|em| ExpireMark {
          at: em
            .get("at")
            .and_then(|v| v.as_str())
            .unwrap_or("ownTurnEnd")
            .to_string(),
          mode: if em.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
            "destroy".to_string()
          } else {
            "vanish".to_string()
          },
        });
      let sc_vanish = sc_meta.is_some_and(|sc| sc.vanish_on_leave);
      (sc_expire, sc_vanish)
    };

    // 【证据】/【土之印】护符是合并进已有栏位（不占新格）：满场时也必须放行。
    let earth_kw = ruleset.earth_sigil_keyword();
    let evid_card = is_amulet
      && is_evidence_amulet_card(Some(id_tribe.as_slice()), keywords.as_slice(), Some(CardType::Amulet));
    let earth_card = is_amulet
      && is_earth_sigil_amulet_card(keywords.as_slice(), Some(CardType::Amulet), earth_kw);

    for _ in 0..count {
      // 逐次判：本次召唤自己就可能把「没有同类栏位」变成「有」，下一次它就能合并了。
      let merge_into_slot = (evid_card && has_evidence_amulet_slot(side))
        || (earth_card && has_earth_sigil_slot(side, earth_kw));
      if !merge_into_slot && side.board.len() + side.amulets.len() >= cap {
        break;
      }
      let can_act_now = (marks & (grant_flags::RUSH | grant_flags::CAN_HIT_LEADER)) != 0
        || (temp_marks & (grant_flags::RUSH | grant_flags::CAN_HIT_LEADER)) != 0;

      let mut u = Unit {
        identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
          uid: Arc::from(next_uid()),
          card_id: id_card_id.clone(),
          name: id_name.clone(),
          cls: id_cls.clone(),
          tribe: id_tribe.clone(),
          keywords: keywords.clone(),
        }),
        card_id_num,
        card_idx,
        card_type: if is_amulet {
          CardType::Amulet
        } else {
          CardType::Follower
        },
        cost: id_cost,
        original_cost: id_orig_cost,
        attack,
        health,
        max_health,
        health_defined: true,
        can_attack: !is_amulet && attack > 0 && can_act_now,
        summoned_this_turn: Some(true),
        has_attacked_this_turn: false,
        attacks_per_turn: per_turn,
        attacks_left: per_turn,
        grants: marks,
        temp_grants: temp_marks,
        no_last_words,
        evolved: copied_evolved,
        super_evolved: copied_super_evolved,
        rare: if extra_grants.is_empty() && expire_mark.is_none() {
          None
        } else {
          Some(Box::new(UnitRare {
            extra_grants: extra_grants.clone(),
            expire: expire_mark.clone(),
            ..UnitRare::default()
          }))
        },
        vanish_on_leave,
        ..Unit::default()
      };

      if is_amulet {
        let cdv = op
          .get("countdown")
          .and_then(|v| v.as_f64())
          .filter(|f| f.is_finite() && *f > 0.0)
          .map(|f| f as i32)
          .or_else(|| sc_meta.and_then(|sc| sc.static_countdown).filter(|c| *c > 0));
        if let Some(c) = cdv {
          u.countdown = Some(c);
        }
        init_earth_sigil(&mut u, ruleset);
        // 证据护符合并进已有栏位（stack 累加、重置本回合启动锁），其余护符追加新栏位。
        let (slot_idx, _, replaced) = place_amulet_with_stacking(side, u, ruleset);
        let slot_unit = side.amulets[slot_idx].clone();
        added.push(slot_unit);
        // 异名证据接管栏位时旧卡离场：这条通道（效果召唤）拿不到收尸回调，旧卡的
        // 【消失时】不会结算——已知偏差，与「效果召唤」本身不发动入场曲同一取舍。
        let _ = replaced;
      } else {
        let board_idx = side.board.len();
        side.board_mut().push(u);
        {
          let nm = side.board[board_idx].name.clone();
          let tr = side.board[board_idx].tribe.clone();
          let oc = side.board[board_idx].original_cost;
          bump_counters(
            side,
            "UNIT_ENTER",
            Some(CardType::Follower),
            Some(&nm),
            Some(&tr),
            Some(oc),
            ruleset,
            reg,
          );
        }
        if evolve_on {
          let mode = evolve_mode.unwrap_or("normal");
          if evolve_by_effect(&mut side.board_mut()[board_idx], mode, ruleset) {
            bump_counters(side, "EVOLVE", None, None, None, None, ruleset, reg);
          }
          if op.get("alsoSelf").and_then(|v| v.as_bool()) == Some(true) && !also_self_done {
            if let Some(ActorRef::SelfBoard(su_uid)) = self_unit {
              if let Some(su) = side.board_mut().iter_mut().find(|x| x.uid == *su_uid) {
                if evolve_by_effect(su, mode, ruleset) {
                  bump_counters(side, "EVOLVE", None, None, None, None, ruleset, reg);
                }
              }
            }
            also_self_done = true;
          }
        }
        // 【90061140 地害之兔】
        if side.board[board_idx].card_id.as_ref() == "90061140" && !side.board[board_idx].evolved {
          if side.hand.as_ref().is_some_and(|h| !h.is_empty()) {
            let pick_at_opt = {
              let hand_arr = side.hand_slice();
              let min_cost = hand_arr.iter().map(|hc| hc.cost).min().unwrap_or(99);
              let cands: Vec<usize> = hand_arr
                .iter()
                .enumerate()
                .filter(|(_, hc)| hc.cost == min_cost)
                .map(|(i, _)| i)
                .collect();
              if cands.is_empty() {
                None
              } else if let Some(rand_fn) = rng.as_mut() {
                let r = rand_fn();
                let k = ((r * (cands.len() as f64)).floor() as isize)
                  .clamp(0, (cands.len() - 1) as isize) as usize;
                Some(cands[k])
              } else {
                Some(cands[0])
              }
            };
            if let Some(pick_at) = pick_at_opt {
              if let Some(hand_arr) = side.hand_mut() {
                hand_arr.remove(pick_at);
              }
            }
          }
          if evolve_by_effect(&mut side.board_mut()[board_idx], "normal", ruleset) {
            bump_counters(side, "EVOLVE", None, None, None, None, ruleset, reg);
          }
        }
        // 【11024110 表里侦探·诺·莱芙】
        if side.board[board_idx].card_id.as_ref() == "11024110" {
          if let Some(ActorRef::SelfBoard(su_uid)) = self_unit {
            if let Some(su_idx) = side.board.iter().position(|x| x.uid == *su_uid) {
              if side.board[su_idx].card_id.as_ref() == "11024110" {
                let s_atk = side.board[su_idx].attack;
                let s_hp = side.board[su_idx].health;
                let board = side.board_mut();
                if s_atk < s_hp {
                  board[su_idx].grants |= grant_flags::DRAIN;
                  board[board_idx].grants |= grant_flags::BANE;
                } else if s_atk > s_hp {
                  board[su_idx].grants |= grant_flags::CAN_HIT_LEADER | grant_flags::RUSH;
                  if !board[su_idx].has_attacked_this_turn && s_atk > 0 {
                    board[su_idx].can_attack = true;
                  }
                  board[board_idx].grants |= grant_flags::GUARD;
                }
              }
            }
          }
        }

        added.push(side.board[board_idx].clone());
      }
    }
  }

  added
}
