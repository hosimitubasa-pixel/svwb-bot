//! Card events shared by the search projection and full matches.
use super::deck::DeckCard;
use super::draw::hand_max_of;
use super::dynamic::{add_counter, bump_counters};
use super::registry::CardRegistry;
use super::ruleset::Ruleset;
use super::state::{grant_flags, Action, CardType, HandCard, PlayerState};
use std::sync::Arc;

pub fn self_enter_stat_effects(
  p: &mut PlayerState,
  uid: &str,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let Some(idx) = p.board.iter().position(|u| u.uid.as_ref() == uid) else {
    return;
  };
  let u_snap = &p.board[idx];
  if u_snap.silenced || u_snap.card_type != CardType::Follower {
    return;
  }
  let cid = u_snap.cid_num();
  match cid {
    90034120 => {
      shikigami_enter(p, uid);
    }
    10661110 => {
      p.health = (p.health + 2).min(p.max_health.max(p.health));
    }
    11012110 => {
      let own1 = p
        .board
        .iter()
        .chain(p.amulets.iter())
        .filter(|x| x.uid.as_ref() != uid && x.original_cost == 1)
        .count();
      if own1 >= 2 {
        let u = &mut p.board_mut()[idx];
        u.attack += 2;
        u.health += 1;
        u.max_health += 1;
      }
    }
    10931110 => {
      let cnt = p.counters.get("enter:沉溺的实验体").copied().unwrap_or(0);
      // 自身入场已在 UNIT_ENTER 中计入，因此「其他张数为5或以上」对应总计数 >= 6。
      if cnt >= 6 {
        let u = &mut p.board_mut()[idx];
        u.attack += 3;
        u.health += 3;
        u.max_health += 3;
      }
    }
    10313110 => {
      let cap = if ruleset.board_max > 0 {
        ruleset.board_max
      } else {
        5
      };
      let mut cur_hp = p.board[idx].health;
      let mut guard_iter = 0_usize;
      while cur_hp > 1 && p.board.len() + p.amulets.len() < cap && guard_iter < 4 {
        guard_iter += 1;
        let next_hp = cur_hp - 1;
        let mut copy = p.board[idx].clone();
        let new_uid = format!("{}-dup{}", uid, guard_iter);
        Arc::make_mut(&mut copy.identity).uid = Arc::from(new_uid);
        copy.health = next_hp;
        copy.max_health = (copy.max_health - guard_iter as i32).max(next_hp);
        copy.summoned_this_turn = Some(true);
        copy.has_attacked_this_turn = false;
        let nm = copy.name.clone();
        let tr = copy.tribe.clone();
        let oc = copy.original_cost;
        p.board_mut().push(copy);
        bump_counters(
          p,
          "UNIT_ENTER",
          Some(CardType::Follower),
          Some(&nm),
          Some(&tr),
          Some(oc),
          ruleset,
          reg,
        );
        cur_hp = next_hp;
      }
    }
    _ => {}
  }
}

pub fn drain_pending_triggers(
  me: &mut PlayerState,
  opp: &mut PlayerState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  next_uid: &mut dyn FnMut() -> String,
  on_enter: &mut dyn FnMut(&mut PlayerState, &mut PlayerState, &super::state::Unit),
) {
  let tia_n = std::mem::take(&mut me.pending_tia_eve);
  if tia_n > 0 {
    let cap = hand_max_of(ruleset);
    if let Some(sc) = reg.get_by_id("90014110") {
      if let Some(mut hand_arc) = me.hand.take() {
        let hand_vec = Arc::make_mut(&mut hand_arc);
        for _ in 0..tia_n {
          if hand_vec.len() >= cap {
            break;
          }
          hand_vec.push(Arc::new(DeckCard::from_static(sc).to_hand_card(ruleset)));
        }
        me.hand_count = hand_vec.len() as i32;
        me.hand = Some(hand_arc);
      } else {
        me.hand_count = (me.hand_count + i32::from(tia_n)).min(cap as i32);
      }
    }
  }

  let lufure_n = std::mem::take(&mut me.pending_lufure_fairy);
  let borale_n = std::mem::take(&mut me.pending_borale_summon);
  let mut ops = Vec::new();
  if lufure_n > 0 {
    ops.push(serde_json::json!({
      "op": "summon",
      "cardId": "90011110",
      "name": "妖精",
      "cost": 1,
      "attack": 1,
      "health": 1,
      "count": i32::from(lufure_n),
      "tribe": ["妖精"],
      "cls": "精灵",
      "keywords": ["突进"]
    }));
  }
  if borale_n > 0 {
    if let Some(sc) = reg.get_by_id("10644120") {
      ops.push(serde_json::json!({
        "op": "summon",
        "cardId": "10644120",
        "name": sc.name,
        "cost": sc.cost,
        "attack": sc.atk,
        "health": sc.life,
        "count": i32::from(borale_n),
        "cls": sc.cls,
        "keywords": ["毁灭"]
      }));
    }
  }
  if !ops.is_empty() {
    let mut spent = std::collections::HashSet::new();
    let added = super::summon::apply_summon_ops(
      me,
      opp,
      &ops,
      ruleset,
      reg,
      next_uid,
      None,
      &mut spent,
      &mut None,
    );
    for u in &added {
      if u.card_type != CardType::Amulet {
        on_enter(me, opp, u);
      }
    }
  }
}

pub fn modes_played(p: &mut PlayerState, id: u32, action: &Action) {
  if action.mode_index.is_some() || action.mode_indexes.as_ref().is_some_and(|v| !v.is_empty()) {
    add_counter(p, "modeFaith", 1);
  }
  if id == 10354110 && p.counters.get("modeFaith").copied().unwrap_or(0) >= 10 {
    add_counter(p, "modeFaith", -10);
    add_counter(p, "modeBonus", 1);
  }
}

pub fn shikigami_loss(p: &mut PlayerState, dead: &[super::state::Unit], reg: &CardRegistry) {
  for u in dead {
    if !u.vanished && u.tribe.iter().any(|t| t == "式神") {
      if let Some(sc) = reg.get_by_id(&u.card_id) {
        add_counter(p, "shikiAtk", sc.atk);
        add_counter(p, "shikiLife", sc.life);
      }
    }
  }
}

pub fn shikigami_enter(p: &mut PlayerState, uid: &str) {
  let atk = p.counters.get("shikiAtk").copied().unwrap_or(0);
  let hp = p.counters.get("shikiLife").copied().unwrap_or(0);
  if atk == 0 && hp == 0 {
    return;
  }
  if let Some(u) = p
    .board_mut()
    .iter_mut()
    .find(|u| u.uid.as_ref() == uid && u.cid_num() == 90034120 && !u.silenced)
  {
    u.attack += atk;
    u.health += hp;
    u.max_health += hp;
  }
}

pub fn draw_on_own_turn(p: &mut PlayerState) {
  if !p.board.iter().any(|u| u.cid_num() == 10561120) {
    return;
  }
  for u in p.board_mut() {
    if u.cid_num() == 10561120 && !u.silenced && u.health > 0 {
      u.grants |= grant_flags::RUSH;
      if !u.has_attacked_this_turn && u.attack > 0 {
        u.can_attack = true;
      }
    }
  }
}

pub fn sword_evolve(p: &mut PlayerState) {
  if p.counters.get("swordFaith").copied().unwrap_or(0) >= 5 {
    add_counter(p, "swordFaith", -5);
    add_counter(p, "swordBlessing", 1);
  }
}

pub fn enhance(p: &mut PlayerState, id: u32, uid: Option<&str>) {
  if id == 10424110 {
    if let Some(i) = p.board.iter().position(|u| Some(u.uid.as_ref()) == uid) {
      let board = p.board_mut();
      board[i].grants |= grant_flags::CAN_HIT_LEADER;
      board[i].can_attack = true;
      if let Some(copy) = board[i + 1..].iter_mut().find(|u| u.cid_num() == id) {
        copy.grants |= grant_flags::DESTROY;
      }
    }
  }
  if id == 10622310 {
    for e in p.emblems_mut() {
      if e.name == "威风的行军" && !e.expired {
        if let Some(c) = &mut e.countdown {
          *c += 2;
        }
      }
    }
  }
  add_counter(p, "swordFaith", 1);
  let n = p.counters.get("swordBlessing").copied().unwrap_or(0);
  if n > 0 {
    for u in p.board_mut() {
      if u.health > 0 {
        u.attack += n;
        u.health += n;
        u.max_health += n;
      }
    }
  }
}

pub fn hand_after_play(
  id: u32,
  action: &Action,
  p: &PlayerState,
  hand: &mut Vec<Arc<HandCard>>,
  start: usize,
  rs: &Ruleset,
  reg: &CardRegistry,
) {
  if id == 11013310
    && p
      .board
      .iter()
      .chain(p.amulets.iter())
      .filter(|u| u.original_cost == 1)
      .count()
      >= 2
  {
    for h in hand.iter_mut().skip(start) {
      if h.cid_num() == 11012110 {
        let h = Arc::make_mut(h);
        Arc::make_mut(&mut h.keywords).push("疾驰".into());
      }
    }
  }
  if id == 90074320 && hand.len() < hand_max_of(rs) {
    let Some(u) = action.target_index.and_then(|i| p.board.get(i)) else {
      return;
    };
    if u.original_cost < 5 || action.target_zone.as_deref() != Some("own") {
      return;
    }
    if let Some(sc) = reg.get_by_id(&u.card_id) {
      let mut copy = DeckCard::from_static(sc).to_hand_card(rs);
      copy.cost = (copy.cost - 3).max(0);
      hand.push(Arc::new(copy));
    }
  }
}
