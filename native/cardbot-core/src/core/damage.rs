use crate::core::deck::DeckCard;
use crate::core::dynamic::{
  add_counter, add_earth_sigil, bump_counters, bump_hand_counters, card_counter_names,
  card_x_value, cls_name_matches, earth_sigil_total, evolve_by_effect, gate_satisfied,
  pay_consume_gate, resolve_value_json, GateCtx,
};
use crate::core::effects::effects_of_unit;
use crate::core::emblem::{gain_emblem, remove_emblem};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_vec, grant_flags, ActorRef, CardType, ExpireMark, HandCard, PlayerState, TurnEndHurt,
  Unit, UnitRare,
};
use crate::core::states::{
  has_grant, has_last_words_effects, leader_damage_up_of, LEADER_DAMAGE_UP_MAX, SUPER_EVOLVE_IMMUNE,
};
use crate::core::summon::resolve_actor_ref;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone, Default)]
pub struct DamageExtras {
  pub prev_destroyed: i32,
  pub discarded: i32,
  pub deck_vanished: i32,
}

#[derive(Debug, Clone, Default)]
pub struct DamageOpsResult {
  pub foe_deaths: Vec<Unit>,
  pub self_deaths: Vec<Unit>,
  pub damaged: Vec<ActorRef>,
}

#[derive(Debug, Clone)]
pub struct BouncedUnit {
  pub card_id: Arc<str>,
  pub name: Arc<str>,
  pub owner_is_self: bool,
}

#[derive(Debug, Clone)]
pub struct CopiedIntent {
  pub from: String,
  pub count: i32,
}

pub struct DamageFullCtx<'a> {
  pub rng: Option<&'a mut dyn FnMut() -> f64>,
  pub piles_own: Option<&'a [DeckCard]>,
  pub piles_foe: Option<&'a [DeckCard]>,
  pub bounced: Option<&'a mut Vec<BouncedUnit>>,
  pub copied: Option<&'a mut Vec<CopiedIntent>>,
  pub deck_vanished: i32,
}

pub struct DamageOpts<'a> {
  pub card: Option<&'a HandCard>,
  pub entrant: Option<&'a ActorRef>,
  pub attack_target: Option<&'a ActorRef>,
  pub attack_leader: bool,
  pub skip_after_undead_return: bool,
  pub spent: &'a mut HashSet<String>,
  pub hand_cards_own: Option<&'a [Arc<HandCard>]>,
  pub hand_cards_foe: Option<&'a [Arc<HandCard>]>,
  pub chosen_target: Option<usize>,
  pub chosen_zone: Option<&'a str>,
  pub chosen_hand_index: Option<usize>,
  pub full: Option<DamageFullCtx<'a>>,
}

/// 目标池位置描述符，避免跨数组/borrow 冲突。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZoneTarget {
  SelfBoard(usize),
  SelfAmulet(usize),
  FoeBoard(usize),
  FoeAmulet(usize),
}

fn read_unit<'a>(t: ZoneTarget, self_side: &'a PlayerState, foe: &'a PlayerState) -> Option<&'a Unit> {
  match t {
    ZoneTarget::SelfBoard(i) => self_side.board.get(i),
    ZoneTarget::SelfAmulet(i) => self_side.amulets.get(i),
    ZoneTarget::FoeBoard(i) => foe.board.get(i),
    ZoneTarget::FoeAmulet(i) => foe.amulets.get(i),
  }
}

fn read_unit_mut<'a>(
  t: ZoneTarget,
  self_side: &'a mut PlayerState,
  foe: &'a mut PlayerState,
) -> Option<&'a mut Unit> {
  match t {
    ZoneTarget::SelfBoard(i) => self_side.board_mut().get_mut(i),
    ZoneTarget::SelfAmulet(i) => self_side.amulets_mut().get_mut(i),
    ZoneTarget::FoeBoard(i) => foe.board_mut().get_mut(i),
    ZoneTarget::FoeAmulet(i) => foe.amulets_mut().get_mut(i),
  }
}

fn actor_to_zone_target(
  r: &ActorRef,
  self_side: &PlayerState,
  foe: &PlayerState,
) -> Option<ZoneTarget> {
  match r {
    ActorRef::SelfBoard(uid) => self_side
      .board
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZoneTarget::SelfBoard),
    ActorRef::SelfAmulet(uid) => self_side
      .amulets
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZoneTarget::SelfAmulet),
    ActorRef::FoeBoard(uid) => foe
      .board
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZoneTarget::FoeBoard),
    ActorRef::FoeAmulet(uid) => foe
      .amulets
      .iter()
      .position(|u| u.uid == *uid)
      .map(ZoneTarget::FoeAmulet),
    ActorRef::SelfEmblem(_) | ActorRef::Detached(_) => None,
  }
}

#[inline]
fn is_same_unit_as_actor(
  t: ZoneTarget,
  actor: Option<&ActorRef>,
  self_side: &PlayerState,
  foe: &PlayerState,
) -> bool {
  let Some(a) = actor else { return false };
  actor_to_zone_target(a, self_side, foe) == Some(t)
}

#[inline]
fn zone_target_to_actor(t: ZoneTarget, self_side: &PlayerState, foe: &PlayerState) -> Option<ActorRef> {
  match t {
    ZoneTarget::SelfBoard(i) => self_side.board.get(i).map(|u| ActorRef::SelfBoard(u.uid.clone())),
    ZoneTarget::SelfAmulet(i) => self_side
      .amulets
      .get(i)
      .map(|u| ActorRef::SelfAmulet(u.uid.clone())),
    ZoneTarget::FoeBoard(i) => foe.board.get(i).map(|u| ActorRef::FoeBoard(u.uid.clone())),
    ZoneTarget::FoeAmulet(i) => foe.amulets.get(i).map(|u| ActorRef::FoeAmulet(u.uid.clone())),
  }
}

/// 对单位造成伤害，处理超进化免伤与屏障（对齐 `src/core/damage.js` `damageUnit`）。
pub fn damage_unit(u: &mut Unit, dmg: i32) -> bool {
  if SUPER_EVOLVE_IMMUNE && has_grant(u, grant_flags::IMMUNE_DAMAGE) {
    return false;
  }
  if has_grant(u, grant_flags::BARRIER) {
    u.grants &= !grant_flags::BARRIER;
    u.temp_grants &= !grant_flags::BARRIER;
    return false;
  }
  u.health -= dmg;
  u.health <= 0
}

/// 对主战者造成伤害，叠加 `damageUp`（对齐 `src/core/damage.js` `hurtLeader`）。
pub fn hurt_leader(side: &mut PlayerState, amount: i32) -> i32 {
  let base = amount.max(0);
  let real = base + leader_damage_up_of(side);
  side.health -= real;
  real
}

/// 分配 N 点伤害：按登场先后顺序逐点往下扣（对齐 `src/core/damage.js` `distributeDamage`）。
pub fn distribute_damage(
  board: &mut [Unit],
  pool: i32,
  leader: Option<&mut PlayerState>,
  on_hit_uids: &mut Vec<Arc<str>>,
) -> i32 {
  let mut left = pool.max(0);
  while left > 0 {
    let Some(target) = board.iter_mut().find(|u| u.health > 0) else {
      break;
    };
    let dead = damage_unit(target, 1);
    if !dead {
      on_hit_uids.push(target.uid.clone());
    }
    left -= 1;
  }
  if left > 0 {
    if let Some(l) = leader {
      hurt_leader(l, left);
    }
  }
  left
}

fn distribute_damage_side(
  foe: &mut PlayerState,
  pool: i32,
  hit_leader: bool,
  on_hit_uids: &mut Vec<Arc<str>>,
) -> i32 {
  let mut left = pool.max(0);
  while left > 0 {
    let pos = foe.board.iter().position(|u| u.health > 0);
    let Some(idx) = pos else {
      break;
    };
    let target = &mut foe.board_mut()[idx];
    let dead = damage_unit(target, 1);
    if !dead {
      on_hit_uids.push(target.uid.clone());
    }
    left -= 1;
  }
  if left > 0 && hit_leader {
    hurt_leader(foe, left);
  }
  left
}

/// 回退「回合结束前」的临时增益与手牌临时费用修正（对齐 `src/core/damage.js` `revertTempBuffs`）。
pub fn revert_temp_buffs(player: &mut PlayerState) {
  let has_board_temp = player
    .board
    .iter()
    .any(|u| u.temp_grants != 0 || u.temp_attack_times != 0 || !u.temp_buffs().is_empty());
  if has_board_temp {
    for u in player.board_mut().iter_mut() {
      if u.temp_grants != 0 {
        u.temp_grants = 0;
      }
      if u.temp_attack_times != 0 {
        u.attacks_per_turn = (u.attacks_per_turn.max(1) - u.temp_attack_times).max(1);
        u.attacks_left = u.attacks_left.max(0).min(u.attacks_per_turn);
        u.temp_attack_times = 0;
      }
      if !u.temp_buffs().is_empty() {
        let buffs = std::mem::take(&mut u.rare_mut().temp_buffs);
        for (da, dh) in buffs {
          u.attack = (u.attack - da).max(0);
          u.health -= dh;
          if dh > 0 {
            u.max_health -= dh;
          }
        }
      }
    }
  }
  if player
    .hand
    .as_ref()
    .is_some_and(|h| h.iter().any(|hc| hc.temp_cost_base.is_some()))
  {
    if let Some(hand) = player.hand_mut() {
      for hc in hand.iter_mut() {
        if hc.temp_cost_base.is_some() {
          let hc_mut = Arc::make_mut(hc);
          if let Some(base) = hc_mut.temp_cost_base.take() {
            hc_mut.cost = base;
          }
        }
      }
    }
  }
}

/// 把「到特定时点离场」的标记落地（对齐 `src/core/damage.js` `expireMarkedDeaths`）。
pub fn expire_marked_deaths(player: &mut PlayerState, at: &str) -> Vec<Unit> {
  if !player
    .board
    .iter()
    .any(|u| u.health > 0 && u.expire().is_some_and(|e| e.at == at))
  {
    return Vec::new();
  }
  let mut out = Vec::new();
  for u in player.board_mut().iter_mut() {
    if u.health <= 0 {
      continue;
    }
    let Some(exp) = u.expire() else {
      continue;
    };
    if exp.at != at {
      continue;
    }
    let is_destroy = exp.mode == "destroy";
    u.health = 0;
    if !is_destroy {
      u.vanished = true;
    }
    u.rare_mut().expire = None;
    out.push(u.clone());
  }
  out
}

/// 监听时点的入场者过滤（对齐 `src/core/damage.js` `entrantMatches`）。
pub fn entrant_matches(when: &Value, entrant: Option<&Unit>, ruleset: &Ruleset) -> bool {
  let Some(ent) = entrant else { return false };
  let Some(w) = when.as_object() else {
    return false;
  };
  if let Some(tr) = w.get("tribe").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if !ent.tribe.iter().any(|t| t == tr) {
      return false;
    }
  }
  if let Some(kw) = w.get("keyword").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    let marks = ruleset.grants_of(kw);
    let by_mark = !marks.is_empty()
      && marks.iter().all(|m| {
        let bit = grant_flags::from_name(m);
        (bit != 0 && (ent.grants & bit) != 0)
          || ent.extra_grants().iter().any(|eg| eg == m)
          || ent.keywords.iter().any(|ek| ek == m)
      });
    if !by_mark && !ent.keywords.iter().any(|k| k == kw) {
      return false;
    }
  }
  if let Some(nm) = w.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if ent.name.as_ref() != nm {
      return false;
    }
  }
  if let Some(ty) = w.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    if ent.card_type.as_str() != ty {
      return false;
    }
  }
  if let Some(mc) = w.get("minCost") {
    if !mc.is_null() {
      let Some(need) = mc.as_f64().filter(|f| f.is_finite()) else {
        return false;
      };
      if (ent.original_cost as f64) < need {
        return false;
      }
    }
  }
  if let Some(ce) = w.get("costEq") {
    if !ce.is_null() {
      let Some(need) = ce.as_f64().filter(|f| f.is_finite()) else {
        return false;
      };
      if (ent.original_cost as f64) != need {
        return false;
      }
    }
  }
  if w.get("superEvolved").and_then(|v| v.as_bool()) == Some(true) && !ent.super_evolved {
    return false;
  }
  true
}

#[inline]
fn is_injured_unit(u: Option<&Unit>) -> bool {
  let Some(u) = u else { return false };
  u.health > 0 && u.health < u.max_health
}

/// 挂「回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害」（对齐 `applyGrantTurnEndOp`）。
pub fn apply_grant_turn_end_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let leader = op.get("leader").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  let unit = op.get("unit").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  if leader <= 0 && unit <= 0 {
    return;
  }
  let mark = |u: &mut Unit| {
    if u.health <= 0 {
      return;
    }
    u.rare_mut().turn_end_hurt = Some(TurnEndHurt { leader, unit });
  };
  let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
  match to {
    "selfUnit" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      }
    }
    "enemyFollowerAll" => {
      let idxs = pool_for_cls_indices(&foe.board, op, reg);
      if !idxs.is_empty() {
        let fb = foe.board_mut();
        for i in idxs {
          mark(&mut fb[i]);
        }
      }
    }
    "enemyFollowerRandom" => {
      let cnt = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
      let idxs = pool_for_cls_indices(&foe.board, op, reg);
      let picked = pick_target_indices(&foe.board, &idxs, cnt);
      if !picked.is_empty() {
        let fb = foe.board_mut();
        for i in picked {
          mark(&mut fb[i]);
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      } else {
        let cnt = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let idxs = pool_for_cls_indices(&foe.board, op, reg);
        let picked = pick_target_indices(&foe.board, &idxs, cnt);
        if !picked.is_empty() {
          let fb = foe.board_mut();
          for i in picked {
            mark(&mut fb[i]);
          }
        }
      }
    }
    _ => {}
  }
}

/// 求值动态数值来源（对齐 `src/core/damage.js` `evalAmount`）。
fn eval_amount(
  spec: &Value,
  self_side: &PlayerState,
  self_unit: Option<&Unit>,
  foe: &PlayerState,
  card: Option<&HandCard>,
  extras: &DamageExtras,
  reg: &CardRegistry,
) -> i32 {
  let Some(obj) = spec.as_object() else {
    return 0;
  };
  let ref_name = obj.get("ref").and_then(|v| v.as_str()).unwrap_or("");
  let raw: f64 = match ref_name {
    "selfAttack" => self_unit.map_or(0, |u| u.attack.max(0)) as f64,
    "selfCost" => self_unit
      .map(|u| u.cost)
      .or_else(|| card.map(|c| c.cost))
      .unwrap_or(0)
      .max(0) as f64,
    "boardCount" => {
      let s_live = self_side.board.iter().filter(|u| u.health > 0).count();
      let f_live = foe.board.iter().filter(|u| u.health > 0).count();
      (s_live + f_live) as f64
    }
    "selfBoardCount" => self_side.board.iter().filter(|u| u.health > 0).count() as f64,
    "selfOtherCardCount" => {
      let su_uid = self_unit.map(|u| u.uid.as_ref());
      let others = self_side
        .board
        .iter()
        .filter(|u| u.health > 0 && su_uid.is_none_or(|s| u.uid.as_ref() != s))
        .count();
      let amulets = self_side.amulets.iter().filter(|a| !a.expired).count();
      (others + amulets) as f64
    }
    "selfOtherFollowerCount" => {
      let su_uid = self_unit.map(|u| u.uid.as_ref());
      self_side
        .board
        .iter()
        .filter(|u| u.health > 0 && su_uid.is_none_or(|s| u.uid.as_ref() != s))
        .count() as f64
    }
    "selfFollowerHighCostCount" => {
      let need = obj.get("minCost").and_then(|v| v.as_f64()).unwrap_or(5.0) as i32;
      self_side
        .board
        .iter()
        .filter(|u| u.health > 0 && u.original_cost >= need)
        .count() as f64
    }
    "boardDiff" => {
      let s_live = self_side.board.iter().filter(|u| u.health > 0).count() as i32;
      let f_live = foe.board.iter().filter(|u| u.health > 0).count() as i32;
      (f_live - s_live).max(0) as f64
    }
    "handAmuletCount" => self_side
      .hand
      .as_ref()
      .map_or(0, |h| {
        h.iter()
          .filter(|c| c.card_type == Some(CardType::Amulet))
          .count()
      }) as f64,
    "handFollowerTribeCount" => {
      let tribe = obj.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      self_side.hand.as_ref().map_or(0, |h| {
        h.iter()
          .filter(|c| {
            c.card_type == Some(CardType::Follower)
              && (tribe.is_empty()
                || c
                  .tribe
                  .as_ref()
                  .is_some_and(|ts| ts.iter().any(|t| t == tribe)))
          })
          .count()
      }) as f64
    }
    "handTribeFollowerMaxAttack" => {
      let tribe = obj.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      self_side.hand.as_ref().map_or(0, |h| {
        h.iter()
          .filter(|c| {
            c.card_type == Some(CardType::Follower)
              && (tribe.is_empty()
                || c
                  .tribe
                  .as_ref()
                  .is_some_and(|ts| ts.iter().any(|t| t == tribe)))
          })
          .map(|c| c.attack)
          .max()
          .unwrap_or(0)
      }) as f64
    }
    "earthSigil" => {
      let kw = obj.get("keyword").and_then(|v| v.as_str());
      earth_sigil_total(self_side, kw).max(0) as f64
    }
    "enterTribeDistinct" => {
      let tribe = obj.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      let mut n = 0_i32;
      for tribes in self_side.enter_log.values() {
        if !tribe.is_empty() && !tribes.iter().any(|t| t == tribe) {
          continue;
        }
        n += 1;
      }
      n as f64
    }
    "enterByName" => {
      let nm = obj.get("name").and_then(|v| v.as_str()).unwrap_or("");
      if nm.is_empty() {
        0.0
      } else {
        self_side
          .counters
          .get(&format!("enter:{}", nm))
          .copied()
          .unwrap_or(0)
          .max(0) as f64
      }
    }
    "cardX" => {
      if let Some(u) = self_unit {
        u.x.max(0) as f64
      } else if let Some(c) = card {
        card_x_value(c, Some(self_side), reg).max(0) as f64
      } else {
        0.0
      }
    }
    "fusionKindCount" => self_unit.map_or(0, |u| u.fused_kind_count.max(0)) as f64,
    "emblemCount" => self_side.emblems.iter().filter(|e| !e.expired).count() as f64,
    "boardTribeCount" => {
      let tribe = obj.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      let hit = |u: &Unit| -> bool {
        tribe.is_empty() || u.tribe.iter().any(|t| t == tribe)
      };
      let units = self_side
        .board
        .iter()
        .filter(|u| u.health > 0 && hit(u))
        .count();
      // 堆叠护符（证据）占一个栏位但代表 N 张：按 `stack` 累加，否则「证据×2」会被
      // 数成 1（11053310 诺克坦的审讯的 X 直接少算一半）。
      let amulets: usize = self_side
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && hit(a))
        .map(|a| a.stack.unwrap_or(1).max(1) as usize)
        .sum();
      (units + amulets) as f64
    }
    "prevDestroyed" => extras.prev_destroyed.max(0) as f64,
    "deckVanished" => extras.deck_vanished.max(0) as f64,
    "lastDiscard" => extras.discarded.max(0) as f64,
    "foeLeaderHpMissing" => (foe.max_health - foe.health).max(0) as f64,
    _ => {
      let c_ctrs = card
        .map(|c| c.counters.view())
        .or_else(|| self_unit.and_then(|u| u.counters_map().map(|m| m.view())));
      resolve_value_json(Some(spec), Some(self_side), c_ctrs)
    }
  };

  let signed = if obj.get("negate").and_then(|v| v.as_bool()) == Some(true) {
    -raw
  } else {
    raw
  };
  if signed.is_finite() {
    signed as i32
  } else {
    0
  }
}

fn filter_pool_indices(pool: &[Unit], where_val: Option<&Value>, reg: &CardRegistry) -> Vec<usize> {
  let w = where_val.and_then(|v| v.as_object());
  let mut out = Vec::new();
  for (i, u) in pool.iter().enumerate() {
    if u.card_type == CardType::Amulet {
      if u.destroyed || u.expired {
        continue;
      }
    } else if u.health <= 0 {
      continue;
    }
    if let Some(w) = w {
      if let Some(mx) = w.get("maxAttack").and_then(|v| v.as_f64()) {
        if (u.attack as f64) > mx {
          continue;
        }
      }
      if let Some(mn) = w.get("minAttack").and_then(|v| v.as_f64()) {
        if (u.attack as f64) < mn {
          continue;
        }
      }
      if let Some(mx) = w.get("maxHealth").and_then(|v| v.as_f64()) {
        if (u.health as f64) > mx {
          continue;
        }
      }
      if let Some(mn) = w.get("minHealth").and_then(|v| v.as_f64()) {
        if (u.health as f64) < mn {
          continue;
        }
      }
      if w.get("damaged").and_then(|v| v.as_bool()) == Some(true) && u.health >= u.max_health {
        continue;
      }
      if w.get("damaged").and_then(|v| v.as_bool()) == Some(false) && u.health < u.max_health {
        continue;
      }
      if let Some(lw) = w.get("lastWords").and_then(|v| v.as_bool()) {
        if lw != (!u.no_last_words && has_last_words_effects(effects_of_unit(u, reg))) {
          continue;
        }
      }
      if let Some(tr) = w.get("tribe").and_then(|v| v.as_str()) {
        if !u.tribe.iter().any(|t| t == tr) {
          continue;
        }
      }
      if let Some(etr) = w.get("excludeTribe").and_then(|v| v.as_str()) {
        if u.tribe.iter().any(|t| t == etr) {
          continue;
        }
      }
      if let Some(nm) = w.get("name").and_then(|v| v.as_str()) {
        if u.name.as_ref() != nm {
          continue;
        }
      }
      if let Some(ni) = w.get("nameIncludes").and_then(|v| v.as_str()) {
        let needle = ni.trim();
        if needle.is_empty() || !u.name.contains(needle) {
          continue;
        }
      }
      if let Some(kw) = w.get("keyword").and_then(|v| v.as_str()) {
        let k = kw.trim();
        let bit = grant_flags::from_keyword(k);
        if k.is_empty() || (!u.keywords.iter().any(|x| x == k) && (bit == 0 || !has_grant(u, bit))) {
          continue;
        }
      }
    }
    out.push(i);
  }
  out
}

fn pool_for_cls_indices(pool: &[Unit], op: &Value, reg: &CardRegistry) -> Vec<usize> {
  let mut idxs = filter_pool_indices(pool, op.get("where"), reg);
  if let Some(cls) = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    idxs.retain(|&i| cls_name_matches(&pool[i].cls, cls));
  }
  idxs
}

fn pick_target_indices(pool: &[Unit], candidates: &[usize], count: f64) -> Vec<usize> {
  if !count.is_finite() || count <= 0.0 || candidates.is_empty() {
    return Vec::new();
  }
  let want = count.trunc() as usize;
  let mut rem: Vec<usize> = candidates.to_vec();
  let mut picked = Vec::with_capacity(want.min(rem.len()));
  for _ in 0..want {
    if rem.is_empty() {
      break;
    }
    rem.sort_by(|&a, &b| {
      pool[a]
        .health
        .cmp(&pool[b].health)
        .then_with(|| pool[a].attack.cmp(&pool[b].attack))
    });
    picked.push(rem.remove(0));
  }
  picked
}

fn pick_threat_indices(pool: &[Unit], candidates: &[usize], count: f64) -> Vec<usize> {
  if !count.is_finite() || count <= 0.0 || candidates.is_empty() {
    return Vec::new();
  }
  let want = count.trunc() as usize;
  let mut rem: Vec<usize> = candidates.to_vec();
  let mut picked = Vec::with_capacity(want.min(rem.len()));
  let score = |u: &Unit| -> f64 { (u.attack as f64) * 1.5 + (u.health as f64) * 0.5 };
  for _ in 0..want {
    if rem.is_empty() {
      break;
    }
    rem.sort_by(|&a, &b| {
      let ix = if has_grant(&pool[a], grant_flags::IMMUNE_DESTROY) {
        1
      } else {
        0
      };
      let iy = if has_grant(&pool[b], grant_flags::IMMUNE_DESTROY) {
        1
      } else {
        0
      };
      ix.cmp(&iy)
        .then_with(|| {
          score(&pool[b])
            .partial_cmp(&score(&pool[a]))
            .unwrap_or(std::cmp::Ordering::Equal)
        })
        .then_with(|| pool[b].attack.cmp(&pool[a].attack))
    });
    picked.push(rem.remove(0));
  }
  picked
}

fn best_own_indices(pool: &[Unit], mut candidates: Vec<usize>, count_opt: Option<usize>) -> Vec<usize> {
  candidates.sort_by(|&a, &b| {
    pool[b]
      .attack
      .cmp(&pool[a].attack)
      .then_with(|| pool[b].health.cmp(&pool[a].health))
  });
  match count_opt {
    Some(n) => candidates.into_iter().take(n).collect(),
    None => candidates,
  }
}

fn chosen_target_raw(
  self_side: &PlayerState,
  foe: &PlayerState,
  op: &Value,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) -> Option<ZoneTarget> {
  let (idx, zone) = if let Some(raw_idx) = op.get("chosenTarget").and_then(|v| v.as_u64()) {
    (
      raw_idx as usize,
      op.get("chosenZone").and_then(|v| v.as_str()).unwrap_or(""),
    )
  } else if let Some(ci) = chosen_target {
    let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
    let z = crate::core::effects::pin_zone(to, chosen_target, chosen_zone)?;
    (ci, z)
  } else {
    return None;
  };
  match zone {
    "own" => (idx < self_side.board.len()).then_some(ZoneTarget::SelfBoard(idx)),
    "foeAmulet" => (idx < foe.amulets.len()).then_some(ZoneTarget::FoeAmulet(idx)),
    "ownAmulet" => (idx < self_side.amulets.len()).then_some(ZoneTarget::SelfAmulet(idx)),
    _ => (idx < foe.board.len()).then_some(ZoneTarget::FoeBoard(idx)),
  }
}

fn chosen_unit_target(
  self_side: &PlayerState,
  foe: &PlayerState,
  op: &Value,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) -> Option<ZoneTarget> {
  let zt = chosen_target_raw(self_side, foe, op, chosen_target, chosen_zone)?;
  let u = read_unit(zt, self_side, foe)?;
  if matches!(zt, ZoneTarget::SelfAmulet(_) | ZoneTarget::FoeAmulet(_)) && !u.destroyed || u.health > 0 {
    Some(zt)
  } else {
    None
  }
}

fn self_amulet_first_idx(
  op: &Value,
  self_side: &PlayerState,
  self_unit: Option<&ActorRef>,
  foe: &PlayerState,
) -> Option<usize> {
  if op.get("selfAmuletFirst").and_then(|v| v.as_bool()) != Some(true) {
    return None;
  }
  let mut found = None;
  for (i, a) in self_side.amulets.iter().enumerate() {
    if is_same_unit_as_actor(ZoneTarget::SelfAmulet(i), self_unit, self_side, foe) {
      continue;
    }
    if a.destroyed {
      continue;
    }
    found = Some(i);
  }
  let idx = found?;
  if has_grant(&self_side.amulets[idx], grant_flags::IMMUNE_DESTROY) {
    None
  } else {
    Some(idx)
  }
}

fn morph_unit(u: &mut Unit, op: &Value, ruleset: &Ruleset, keywords: &[String]) {
  if u.health <= 0 {
    return;
  }
  match op.get("cardId") {
    Some(Value::String(s)) => u.card_id = Arc::from(s.as_str()),
    Some(Value::Number(n)) => u.card_id = Arc::from(n.to_string()),
    _ => {}
  }
  if let Some(nm) = op.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
    u.name = Arc::from(nm);
  }
  u.attack = op.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  let hp = op.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  u.health = hp;
  u.max_health = hp;
  u.keywords = if keywords.is_empty() {
    empty_arc_vec()
  } else {
    Arc::new(keywords.to_vec())
  };
  let mut g = 0_u32;
  for k in keywords {
    g |= ruleset.grants_mask_of(k);
  }
  u.grants = g;
  if !u.extra_grants().is_empty() {
    u.rare_mut().extra_grants.clear();
  }
  u.evolved = false;
  if !u.has_attacked_this_turn && u.attack > 0 && (u.grants & grant_flags::RUSH) != 0 {
    u.can_attack = true;
  }
}

fn apply_transform_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  ruleset: &Ruleset,
  self_unit: Option<&ActorRef>,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let keywords: Vec<String> = op
    .get("keywords")
    .and_then(|v| v.as_array())
    .map(|arr| {
      arr
        .iter()
        .filter_map(|x| x.as_str().map(|s| s.to_string()))
        .collect()
    })
    .unwrap_or_default();
  let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
  if to == "otherFollowerAll" {
    let su_zt = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe));
    if !self_side.board.is_empty() {
      for (i, u) in self_side.board_mut().iter_mut().enumerate() {
        if su_zt != Some(ZoneTarget::SelfBoard(i)) {
          morph_unit(u, op, ruleset, &keywords);
        }
      }
    }
    if !foe.board.is_empty() {
      for (i, u) in foe.board_mut().iter_mut().enumerate() {
        if su_zt != Some(ZoneTarget::FoeBoard(i)) {
          morph_unit(u, op, ruleset, &keywords);
        }
      }
    }
    return;
  }
  if to == "selfFollowerAll" {
    if !self_side.board.is_empty() {
      for u in self_side.board_mut().iter_mut() {
        morph_unit(u, op, ruleset, &keywords);
      }
    }
    return;
  }
  if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
    if let Some(u) = read_unit_mut(zt, self_side, foe) {
      morph_unit(u, op, ruleset, &keywords);
    }
  }
}

fn apply_hand_cost_op(self_side: &mut PlayerState, op: &Value) {
  let Some(delta_f) = op.get("delta").and_then(|v| v.as_f64()) else {
    return;
  };
  if !delta_f.is_finite() || delta_f == 0.0 {
    return;
  }
  let delta = delta_f as i32;
  let perm = op.get("permanent").and_then(|v| v.as_bool()) == Some(true);
  let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
  let req_ty = op.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
  let req_tribe = op
    .get("tribe")
    .and_then(|v| v.as_str())
    .filter(|s| !s.is_empty());

  let Some(hand) = self_side.hand_mut() else {
    return;
  };
  for hc in hand.iter_mut() {
    if let Some(c) = req_cls {
      if hc.cls.as_ref() != c {
        continue;
      }
    }
    if let Some(t) = req_ty {
      if hc.card_type.map(|ct| ct.as_str()) != Some(t) {
        continue;
      }
    }
    if let Some(tr) = req_tribe {
      if !hc.tribe.as_ref().is_some_and(|ts| ts.iter().any(|x| x == tr)) {
        continue;
      }
    }
    let hc_mut = Arc::make_mut(hc);
    let now = hc_mut.cost;
    if let Some(base) = hc_mut.temp_cost_base {
      if perm {
        hc_mut.temp_cost_base = Some((base + delta).max(0));
      }
    } else if !perm {
      hc_mut.temp_cost_base = Some(now);
    }
    hc_mut.cost = (now + delta).max(0);
  }
}

fn apply_silence_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let silence = |u: &mut Unit| {
    if u.health <= 0 {
      return;
    }
    u.silenced = true;
    if u.vanish_on_leave {
      u.vanish_on_leave=false;
      if u.expire().is_some_and(|m|m.mode=="vanish" && m.at=="ownTurnEnd") {
        u.rare_mut().expire=None;
      }
    }
    u.grants = 0;
    if !u.extra_grants().is_empty() {
      u.rare_mut().extra_grants.clear();
    }
    if !u.keywords.is_empty() {
      Arc::make_mut(&mut u.keywords).clear();
    }
    if u.attacks_per_turn > 1 {
      u.attacks_per_turn = 1;
      let left = u.attacks_left.min(1);
      u.attacks_left = left;
      if left <= 0 {
        u.can_attack = false;
      }
    }
  };
  let want = op
    .get("count")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite() && *f > 0.0)
    .map(|f| f.trunc() as usize)
    .unwrap_or(1);

  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "enemyFollowerAll" => {
      if !foe.board.is_empty() {
        for u in foe.board_mut().iter_mut() {
          silence(u);
        }
      }
    }
    "selfFollowerAll" => {
      if !self_side.board.is_empty() {
        for u in self_side.board_mut().iter_mut() {
          silence(u);
        }
      }
    }
    "selfUnit" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          silence(u);
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          silence(u);
        }
        let rest = want.saturating_sub(1);
        if rest > 0 {
          let pool: Vec<usize> = foe
            .board
            .iter()
            .enumerate()
            .filter(|(i, u)| u.health > 0 && ZoneTarget::FoeBoard(*i) != zt)
            .map(|(i, _)| i)
            .collect();
          let picked = pick_target_indices(&foe.board, &pool, rest as f64);
          if !picked.is_empty() {
            let fb = foe.board_mut();
            for i in picked {
              silence(&mut fb[i]);
            }
          }
        }
      } else {
        let pool: Vec<usize> = foe
          .board
          .iter()
          .enumerate()
          .filter(|(_, u)| u.health > 0)
          .map(|(i, _)| i)
          .collect();
        let picked = pick_target_indices(&foe.board, &pool, want as f64);
        if !picked.is_empty() {
          let fb = foe.board_mut();
          for i in picked {
            silence(&mut fb[i]);
          }
        }
      }
    }
    "selfFollowerChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          silence(u);
        }
        let rest = want.saturating_sub(1);
        if rest > 0 {
          let pool: Vec<usize> = self_side
            .board
            .iter()
            .enumerate()
            .filter(|(i, u)| u.health > 0 && ZoneTarget::SelfBoard(*i) != zt)
            .map(|(i, _)| i)
            .collect();
          let picked = pick_target_indices(&self_side.board, &pool, rest as f64);
          if !picked.is_empty() {
            let sb = self_side.board_mut();
            for i in picked {
              silence(&mut sb[i]);
            }
          }
        }
      } else {
        let pool: Vec<usize> = self_side
          .board
          .iter()
          .enumerate()
          .filter(|(_, u)| u.health > 0)
          .map(|(i, _)| i)
          .collect();
        let picked = pick_target_indices(&self_side.board, &pool, want as f64);
        if !picked.is_empty() {
          let sb = self_side.board_mut();
          for i in picked {
            silence(&mut sb[i]);
          }
        }
      }
    }
    _ => {}
  }
}

fn apply_destroy_op<'r, 'f>(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  attack_target: Option<&ActorRef>,
  entrant: Option<&ActorRef>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
  mut rng: Option<&'r mut (dyn FnMut() -> f64 + 'f)>,
) -> i32 {
  let via_vanish = op.get("via").and_then(|v| v.as_str()) == Some("vanish");
  let summon_copy = op.get("summonCopy").and_then(|v| v.as_bool()) == Some(true);
  let mut killed = 0_i32;

  let mut kill_unit = |target_side_is_foe: bool, idx: usize, s: &mut PlayerState, f: &mut PlayerState| {
    let target_snapshot = {
      let arr = if target_side_is_foe { &f.board } else { &s.board };
      let Some(u) = arr.get(idx) else { return };
      if u.health <= 0 {
        return;
      }
      if !via_vanish && has_grant(u, grant_flags::IMMUNE_DESTROY) {
        return;
      }
      u.clone()
    };

    if summon_copy {
      let cap = if ruleset.board_max > 0 {
        ruleset.board_max
      } else {
        5
      };
      if s.board.len() + s.amulets.len() < cap {
        let g_marks = target_snapshot.grants;
        let t_marks = target_snapshot.temp_grants;
        let can_act = (g_marks & (grant_flags::RUSH | grant_flags::CAN_HIT_LEADER)) != 0
          || (t_marks & (grant_flags::RUSH | grant_flags::CAN_HIT_LEADER)) != 0;
        let copy_atk = target_snapshot.attack.max(0);
        let copy_hp = target_snapshot.health.max(1);
        let mut copy = Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            uid: Arc::from(format!("copy-{}-{}", target_snapshot.uid, s.board.len())),
            card_id: if target_snapshot.card_id.is_empty() {
              Arc::from("copy")
            } else {
              target_snapshot.card_id.clone()
            },
            name: if target_snapshot.name.is_empty() {
              Arc::from("copy")
            } else {
              target_snapshot.name.clone()
            },
            cls: target_snapshot.cls.clone(),
            tribe: target_snapshot.tribe.clone(),
            keywords: target_snapshot.keywords.clone(),
          }),
          card_id_num: target_snapshot.card_id_num,
          card_idx: target_snapshot.card_idx,
          card_type: CardType::Follower,
          cost: target_snapshot.cost,
          original_cost: target_snapshot.original_cost,
          attack: copy_atk,
          health: copy_hp,
          max_health: copy_hp.max(target_snapshot.max_health),
          health_defined: true,
          attacks_per_turn: target_snapshot.attacks_per_turn.max(1),
          attacks_left: target_snapshot.attacks_per_turn.max(1),
          can_attack: copy_atk > 0 && can_act,
          has_attacked_this_turn: false,
          grants: g_marks,
          temp_grants: t_marks,
          no_last_words: target_snapshot.no_last_words,
          evolved: target_snapshot.evolved,
          super_evolved: target_snapshot.super_evolved,
          rare: if target_snapshot.extra_grants().is_empty() {
            None
          } else {
            Some(Box::new(UnitRare {
              extra_grants: target_snapshot.extra_grants().to_vec(),
              ..UnitRare::default()
            }))
          },
          ..Unit::default()
        };
        copy.summoned_this_turn = Some(true);
        let nm = copy.name.clone();
        let tr = copy.tribe.clone();
        let oc = copy.original_cost;
        s.board_mut().push(copy);
        bump_counters(
          s,
          "UNIT_ENTER",
          Some(CardType::Follower),
          Some(&nm),
          Some(&tr),
          Some(oc),
          ruleset,
          reg,
        );
      }
    }

    let u_mut = if target_side_is_foe {
      &mut f.board_mut()[idx]
    } else {
      &mut s.board_mut()[idx]
    };
    u_mut.health = 0;
    if via_vanish {
      u_mut.vanished = true;
    }
    killed += 1;
  };

  let mark_amulet_gone = |a: &mut Unit| -> bool {
    if a.destroyed {
      return false;
    }
    if via_vanish {
      a.vanished = true;
    }
    a.destroyed = true;
    true
  };

  let wipe_amulets = |side: &mut PlayerState| -> i32 {
    if side.amulets.is_empty() {
      return 0;
    }
    let tribe = op
      .get("where")
      .and_then(|w| w.get("tribe"))
      .and_then(|v| v.as_str());
    let mut n = 0_i32;
    for a in side.amulets_mut().iter_mut() {
      if let Some(tr) = tribe {
        if !a.tribe.iter().any(|t| t == tr) {
          continue;
        }
      }
      if mark_amulet_gone(a) {
        n += 1;
      }
    }
    n
  };

  let count = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "attackTarget" => {
      if let Some(zt) = attack_target.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        match zt {
          ZoneTarget::FoeBoard(i) => kill_unit(true, i, self_side, foe),
          ZoneTarget::SelfBoard(i) => kill_unit(false, i, self_side, foe),
          _ => {}
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        match zt {
          ZoneTarget::FoeBoard(i) => kill_unit(true, i, self_side, foe),
          ZoneTarget::SelfBoard(i) => kill_unit(false, i, self_side, foe),
          ZoneTarget::SelfAmulet(i) => {
            if let Some(a) = self_side.amulets_mut().get_mut(i) {
              if via_vanish || !has_grant(a, grant_flags::IMMUNE_DESTROY) {
                if mark_amulet_gone(a) {
                  killed += 1;
                }
              }
            }
          }
          ZoneTarget::FoeAmulet(i) => {
            if let Some(a) = foe.amulets_mut().get_mut(i) {
              if via_vanish || !has_grant(a, grant_flags::IMMUNE_DESTROY) {
                if mark_amulet_gone(a) {
                  killed += 1;
                }
              }
            }
          }
        }
      } else if let Some(ai) = self_amulet_first_idx(op, self_side, self_unit, foe) {
        self_side.amulets_mut()[ai].destroyed = true;
        killed += 1;
      } else {
        let is_own = op.get("zone").and_then(|v| v.as_str()) == Some("own");
        let excl_self = op.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true);
        if is_own {
          let mut idxs = pool_for_cls_indices(&self_side.board, op, reg);
          idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
          for i in pick_target_indices(&self_side.board, &idxs, count) {
            kill_unit(false, i, self_side, foe);
          }
        } else {
          let mut idxs = pool_for_cls_indices(&foe.board, op, reg);
          if excl_self {
            idxs.retain(|&i| {
              !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), self_unit, self_side, foe)
            });
          }
          for i in pick_threat_indices(&foe.board, &idxs, count) {
            kill_unit(true, i, self_side, foe);
          }
        }
      }
    }
    "enemyFollowerRandom" => {
      let mut idxs = pool_for_cls_indices(&foe.board, op, reg);
      if op.get("pickMode").and_then(|v| v.as_str()) == Some("maxAttack") {
        idxs.sort_by(|&a, &b| foe.board[b].attack.cmp(&foe.board[a].attack));
        let want = if count.is_finite() && count > 0.0 {
          count as usize
        } else {
          1
        };
        for i in idxs.into_iter().take(want) {
          kill_unit(true, i, self_side, foe);
        }
      } else {
        for i in pick_target_indices(&foe.board, &idxs, count) {
          kill_unit(true, i, self_side, foe);
        }
      }
    }
    "enemyFollowerSameName" => {
      let anchor_name = if op.get("anchor").and_then(|v| v.as_str()) == Some("chosen") {
        chosen_target_raw(self_side, foe, op, chosen_target, chosen_zone)
          .and_then(|zt| read_unit(zt, self_side, foe))
          .map(|u| u.name.clone())
      } else {
        self_unit
          .and_then(|r| resolve_actor_ref(r, self_side, foe))
          .map(|u| u.name.clone())
      };
      if let Some(want) = anchor_name.filter(|s| !s.is_empty()) {
        let idxs: Vec<usize> = pool_for_cls_indices(&foe.board, op, reg)
          .into_iter()
          .filter(|&i| foe.board[i].name == want)
          .collect();
        for i in idxs {
          kill_unit(true, i, self_side, foe);
        }
      }
    }
    "randomEnemyFollowerExceptAttackTarget" => {
      let mut idxs = pool_for_cls_indices(&foe.board, op, reg);
      idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), attack_target, self_side, foe));
      for i in pick_target_indices(&foe.board, &idxs, count) {
        kill_unit(true, i, self_side, foe);
      }
    }
    "selfFollowerChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if !is_same_unit_as_actor(zt, self_unit, self_side, foe) {
          match zt {
            ZoneTarget::SelfBoard(i) => kill_unit(false, i, self_side, foe),
            ZoneTarget::FoeBoard(i) => kill_unit(true, i, self_side, foe),
            _ => {}
          }
          return killed;
        }
      }
      let mut idxs = pool_for_cls_indices(&self_side.board, op, reg);
      idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      for i in pick_target_indices(&self_side.board, &idxs, count) {
        kill_unit(false, i, self_side, foe);
      }
    }
    "selfFollowerRandom" => {
      let mut idxs = pool_for_cls_indices(&self_side.board, op, reg);
      idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      for i in pick_target_indices(&self_side.board, &idxs, count) {
        kill_unit(false, i, self_side, foe);
      }
    }
    "selfCardRandom" => {
      let mut candidates: Vec<(bool, usize, i32, i32)> = Vec::new();
      let mut board_idxs = pool_for_cls_indices(&self_side.board, op, reg);
      board_idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      for i in board_idxs {
        candidates.push((false, i, self_side.board[i].health, self_side.board[i].attack));
      }
      let mut amu_idxs = pool_for_cls_indices(&self_side.amulets, op, reg);
      amu_idxs.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfAmulet(i), self_unit, self_side, foe));
      for i in amu_idxs {
        candidates.push((true, i, self_side.amulets[i].health, self_side.amulets[i].attack));
      }
      let want = if count.is_finite() && count > 0.0 { count.trunc() as usize } else { 0 };
      let mut amulets_killed = 0_i32;
      if want > 0 && !candidates.is_empty() {
        if let Some(rng_fn) = rng.as_deref_mut() {
          for _ in 0..want {
            if candidates.is_empty() {
              break;
            }
            let r = rng_fn().clamp(0.0, 0.999999999);
            let pick_at = ((r * (candidates.len() as f64)).floor() as usize).min(candidates.len() - 1);
            let (is_amulet, idx, _, _) = candidates.remove(pick_at);
            if is_amulet {
              if let Some(a) = self_side.amulets_mut().get_mut(idx) {
                if mark_amulet_gone(a) {
                  amulets_killed += 1;
                }
              }
            } else {
              kill_unit(false, idx, self_side, foe);
            }
          }
        } else {
          candidates.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.3.cmp(&b.3)));
          for (is_amulet, idx, _, _) in candidates.into_iter().take(want) {
            if is_amulet {
              if let Some(a) = self_side.amulets_mut().get_mut(idx) {
                if mark_amulet_gone(a) {
                  amulets_killed += 1;
                }
              }
            } else {
              kill_unit(false, idx, self_side, foe);
            }
          }
        }
      }
      if amulets_killed > 0 {
        return killed + amulets_killed;
      }
    }
    "otherFollowerRandom" => {
      // 将 self + foe 统一映射到组合索引空间以维持 pickTargets 排序语义
      let mut combined: Vec<(bool, usize, i32, i32)> = Vec::new();
      for i in pool_for_cls_indices(&self_side.board, op, reg) {
        if !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe) {
          combined.push((false, i, self_side.board[i].health, self_side.board[i].attack));
        }
      }
      for i in pool_for_cls_indices(&foe.board, op, reg) {
        if !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), self_unit, self_side, foe) {
          combined.push((true, i, foe.board[i].health, foe.board[i].attack));
        }
      }
      let want = if count.is_finite() && count > 0.0 {
        count.trunc() as usize
      } else {
        0
      };
      for _ in 0..want {
        if combined.is_empty() {
          break;
        }
        combined.sort_by(|a, b| a.2.cmp(&b.2).then_with(|| a.3.cmp(&b.3)));
        let (is_foe, idx, _, _) = combined.remove(0);
        kill_unit(is_foe, idx, self_side, foe);
      }
    }
    "otherFollowerAll" => {
      for i in 0..self_side.board.len() {
        if !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe) {
          kill_unit(false, i, self_side, foe);
        }
      }
      for i in 0..foe.board.len() {
        if !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), self_unit, self_side, foe) {
          kill_unit(true, i, self_side, foe);
        }
      }
    }
    "allFollower" => {
      for i in 0..self_side.board.len() {
        kill_unit(false, i, self_side, foe);
      }
      for i in 0..foe.board.len() {
        kill_unit(true, i, self_side, foe);
      }
    }
    "enemyInjuredAll" => {
      for i in 0..foe.board.len() {
        if is_injured_unit(foe.board.get(i)) {kill_unit(true,i,self_side,foe);}
      }
    }
    "enemyFollowerAll" => {
      for i in pool_for_cls_indices(&foe.board, op, reg) {
        kill_unit(true, i, self_side, foe);
      }
    }
    "selfFollowerAll" => {
      for i in pool_for_cls_indices(&self_side.board, op, reg) {
        kill_unit(false, i, self_side, foe);
      }
    }
    "entrant" => {
      if let Some(zt) = entrant.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        match zt {
          ZoneTarget::SelfBoard(i) => kill_unit(false, i, self_side, foe),
          ZoneTarget::FoeBoard(i) => kill_unit(true, i, self_side, foe),
          _ => {}
        }
      }
    }
    "selfCard" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        match zt {
          ZoneTarget::SelfAmulet(i) => {
            let a = &mut self_side.amulets_mut()[i];
            a.health = 0;
            if mark_amulet_gone(a) {
              killed += 1;
            }
          }
          ZoneTarget::SelfBoard(i) => {
            if self_side.board[i].card_type == CardType::Amulet {
              let u = &mut self_side.board_mut()[i];
              u.health = 0;
              if mark_amulet_gone(u) {
                killed += 1;
              }
            } else {
              kill_unit(false, i, self_side, foe);
            }
          }
          ZoneTarget::FoeAmulet(i) => {
            let a = &mut foe.amulets_mut()[i];
            a.health = 0;
            if mark_amulet_gone(a) {
              killed += 1;
            }
          }
          ZoneTarget::FoeBoard(i) => kill_unit(true, i, self_side, foe),
        }
      }
    }
    "allAmulet" => {
      killed += wipe_amulets(self_side);
      killed += wipe_amulets(foe);
    }
    "enemyAmuletAll" => {
      killed += wipe_amulets(foe);
    }
    "selfAmuletAll" => {
      killed += wipe_amulets(self_side);
    }
    "selfAmuletPick" => {
      let tribe = op
        .get("where")
        .and_then(|w| w.get("tribe"))
        .and_then(|v| v.as_str());
      let mut left = op
        .get("count")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite() && *f > 0.0)
        .map(|f| f as i32)
        .unwrap_or(1);
      if left > 0 {
        let sa = self_side.amulets_mut();
        for a in sa.iter_mut() {
          if left <= 0 {
            break;
          }
          if a.destroyed || a.expired || !tribe.is_none_or(|tr| a.tribe.iter().any(|t| t == tr)) {
            continue;
          }
          // 堆叠护符（证据）消耗的是**层数**，不是整张卡：证据 ×2 启动一次只是变成 ×1，
          // 栏位保留、`has_activated_this_turn` 保持 true（本回合不许再启动剩下的 ×1）。
          let cur = a.stack.unwrap_or(1).max(1);
          if cur > left {
            a.stack = Some(cur - left);
            left = 0;
          } else {
            left -= cur;
            a.stack = Some(0);
            // 层数减到 0 是**规则状态**离场：按 11003210 裁定「证据变为0时，不会消失而是
            // 被破坏」，所以只打 destroyed、不打 vanished——否则自指的【消失时】会误发动。
            if !a.destroyed {
              a.destroyed = true;
              killed += 1;
            }
          }
        }
      }
    }
    "selfOtherCardAll" => {
      for i in pool_for_cls_indices(&self_side.board, op, reg) {
        if !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe) {
          kill_unit(false, i, self_side, foe);
        }
      }
      if !self_side.amulets.is_empty() {
        for a in self_side.amulets_mut().iter_mut() {
          if mark_amulet_gone(a) {
            killed += 1;
          }
        }
      }
    }
    _ => {}
  }

  killed
}

fn apply_transform_random_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  ruleset: &Ruleset,
  self_unit: Option<&ActorRef>,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
  full: Option<&mut DamageFullCtx<'_>>,
) {
  let Some(full_ctx) = full else {
    return;
  };
  let want_foe_deck = op.get("deck").and_then(|v| v.as_str()) == Some("foe");
  let Some(src) = (if want_foe_deck {
    full_ctx.piles_foe
  } else {
    full_ctx.piles_own
  }) else {
    return;
  };
  if src.is_empty() {
    return;
  }

  let mut targets: Vec<ZoneTarget> = Vec::new();
  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "selfFollowerAll" => {
      for (i, u) in self_side.board.iter().enumerate() {
        if u.health > 0 {
          targets.push(ZoneTarget::SelfBoard(i));
        }
      }
    }
    "otherFollowerAll" => {
      for (i, u) in self_side.board.iter().enumerate() {
        if u.health > 0
          && !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
        {
          targets.push(ZoneTarget::SelfBoard(i));
        }
      }
      for (i, u) in foe.board.iter().enumerate() {
        if u.health > 0
          && !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), self_unit, self_side, foe)
        {
          targets.push(ZoneTarget::FoeBoard(i));
        }
      }
    }
    _ => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        targets.push(zt);
      }
    }
  }
  if targets.is_empty() {
    return;
  }

  let filter_minion = op.get("filter").and_then(|v| v.as_str()) == Some("minion");
  let pool: Vec<&DeckCard> = if filter_minion {
    src.iter().filter(|c| c.is_minion_raw()).collect()
  } else {
    src.iter().collect()
  };
  if pool.is_empty() {
    return;
  }

  for zt in targets {
    let raw = full_ctx.rng.as_mut().map_or(0.0, |f| f());
    let frac = if raw.is_finite() {
      raw.clamp(0.0, 0.999999)
    } else {
      0.0
    };
    let pick_idx = (frac * (pool.len() as f64)).floor() as usize;
    let Some(pick) = pool.get(pick_idx.min(pool.len() - 1)).copied() else {
      continue;
    };
    if pick.name.is_empty() || pick.health <= 0 {
      continue;
    }
    if let Some(u) = read_unit_mut(zt, self_side, foe) {
      if u.health <= 0 {
        continue;
      }
      u.card_id = pick.card_id.clone();
      u.card_id_num = pick.card_id_num;
      u.card_idx = pick.card_idx;
      u.name = pick.name.clone();
      u.attack = pick.attack;
      u.health = pick.health;
      u.max_health = pick.health;
      u.keywords = pick.keywords.clone();
      let mut g = 0_u32;
      for k in pick.keywords.iter() {
        g |= ruleset.grants_mask_of(k);
      }
      u.grants = g;
      if !u.extra_grants().is_empty() {
        u.rare_mut().extra_grants.clear();
      }
      u.evolved = false;
      if !u.has_attacked_this_turn && u.attack > 0 && (u.grants & grant_flags::RUSH) != 0 {
        u.can_attack = true;
      }
    }
  }
}

fn apply_bounce_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
  mut bounced_out: Option<&mut Vec<BouncedUnit>>,
) {
  // 收集 (owner_is_foe, is_amulet, uid)
  let mut picked: Vec<(bool, bool, Arc<str>)> = Vec::new();
  let mut take = |zt: ZoneTarget| {
    let Some(u) = read_unit(zt, self_side, foe) else {
      return;
    };
    if u.health <= 0 {
      return;
    }
    let (is_foe, is_amulet, uid) = match zt {
      ZoneTarget::SelfBoard(_) => (false, false, u.uid.clone()),
      ZoneTarget::SelfAmulet(_) => (false, true, u.uid.clone()),
      ZoneTarget::FoeBoard(_) => (true, false, u.uid.clone()),
      ZoneTarget::FoeAmulet(_) => (true, true, u.uid.clone()),
    };
    if picked
      .iter()
      .any(|(f, a, id)| *f == is_foe && *a == is_amulet && *id == uid)
    {
      return;
    }
    picked.push((is_foe, is_amulet, uid));
  };

  let count = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "enemyFollowerChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        take(zt);
      } else {
        let pool = pool_for_cls_indices(&foe.board, op, reg);
        for i in pick_target_indices(&foe.board, &pool, count) {
          take(ZoneTarget::FoeBoard(i));
        }
      }
    }
    "selfFollowerChosen" => {
      let excl = op.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true);
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if !(excl && is_same_unit_as_actor(zt, self_unit, self_side, foe)) {
          take(zt);
          // break
        } else {
          let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
          pool.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
          for i in pick_target_indices(&self_side.board, &pool, count) {
            take(ZoneTarget::SelfBoard(i));
          }
        }
      } else {
        let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
        if excl {
          pool.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
        }
        for i in pick_target_indices(&self_side.board, &pool, count) {
          take(ZoneTarget::SelfBoard(i));
        }
      }
    }
    "enemyFollowerAll" => {
      for i in pool_for_cls_indices(&foe.board, op, reg) {
        take(ZoneTarget::FoeBoard(i));
      }
    }
    "selfOtherCardChosen" => {
      let excl = op.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true);
      let mut followers = pool_for_cls_indices(&self_side.board, op, reg);
      if excl {
        followers.retain(|&i| {
          !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
        });
      }
      let mut amulets = pool_for_cls_indices(&self_side.amulets, op, reg);
      if excl {
        amulets.retain(|&i| {
          !is_same_unit_as_actor(ZoneTarget::SelfAmulet(i), self_unit, self_side, foe)
        });
      }
      let mut left = if count.is_finite() && count > 0.0 {
        count
      } else {
        0.0
      };
      for i in pick_target_indices(&self_side.board, &followers, left) {
        take(ZoneTarget::SelfBoard(i));
        left -= 1.0;
      }
      if left > 0.0 {
        for i in pick_target_indices(&self_side.amulets, &amulets, left) {
          take(ZoneTarget::SelfAmulet(i));
        }
      }
    }
    "selfCard" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        take(zt);
      }
    }
    _ => return,
  }

  for (is_foe, is_amulet, uid) in picked {
    let side = if is_foe { &mut *foe } else { &mut *self_side };
    let arr = if is_amulet {
      side.amulets_mut()
    } else {
      side.board_mut()
    };
    if let Some(pos) = arr.iter().position(|u| u.uid == uid) {
      if arr[pos].vanish_on_leave {
        arr[pos].vanished=true;
        arr[pos].health=0;
        continue;
      }
      let mut gone = arr.remove(pos);
      gone.bounced = true;
      if let Some(out) = bounced_out.as_deref_mut() {
        out.push(BouncedUnit {
          card_id: gone.card_id.clone(),
          name: gone.name.clone(),
          owner_is_self: !is_foe,
        });
      }
    }
  }
}

pub(crate) fn heal_for_stat_gain(side: &mut PlayerState, n: i32) {
  if n > 0 {
    side.health = (side.health + n).min(side.max_health).max(side.health);
    side.leader_heal_pulse += n;
  }
}

#[inline]
pub(crate) fn record_unit_stat_gain_trigger(
  u: &mut Unit,
  d_atk: i32,
  d_hp: i32,
  heals: &mut Vec<Arc<str>>,
  tia_uids: &mut Vec<Arc<str>>,
  lufure_uids: &mut Vec<Arc<str>>,
) {
  if u.silenced || (d_atk <= 0 && d_hp <= 0) {
    return;
  }
  match u.cid_num() {
    10361120 => heals.push(u.uid.clone()),
    10814120 if !u.stat_gain_used_this_turn => {
      u.stat_gain_used_this_turn = true;
      tia_uids.push(u.uid.clone());
    }
    10812110 if !u.stat_gain_used_this_turn => {
      u.stat_gain_used_this_turn = true;
      lufure_uids.push(u.uid.clone());
    }
    _ => {}
  }
}

pub(crate) fn evolve_stat_events(side: &mut PlayerState, idx: usize, super_mode: bool) {
  if !side.board[idx].silenced {
    match side.board[idx].cid_num() {
      10361120 => heal_for_stat_gain(side, 1),
      10814120 if !side.board[idx].stat_gain_used_this_turn => {
        side.board_mut()[idx].stat_gain_used_this_turn = true;
        side.pending_tia_eve = side.pending_tia_eve.saturating_add(1);
      }
      10812110 if !side.board[idx].stat_gain_used_this_turn => {
        side.board_mut()[idx].stat_gain_used_this_turn = true;
        side.pending_lufure_fairy = side.pending_lufure_fairy.saturating_add(1);
      }
      _ => {}
    }
  }
  if side.board[idx].cid_num() == 10173130 && !side.board[idx].silenced {
    for u in side
      .board_mut()
      .iter_mut()
      .filter(|u| u.tribe.iter().any(|t| t == "人偶"))
    {
      u.grants |= grant_flags::GUARD;
      let mut effect = u
        .custom_effects()
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
      let hits = &mut effect["lastWords"]["damage"];
      if !hits.is_array() {
        *hits = serde_json::json!([]);
      }
      hits
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({"to":"enemyLeader","amount":2}));
      u.rare_mut().custom_effects = Some(Arc::new(effect));
    }
  }
  if super_mode && side.board.iter().any(|u| u.cid_num() == 10252110) {
    let mut extra = 0;
    for (i, u) in side.board_mut().iter_mut().enumerate() {
      if i != idx && !u.silenced && u.health > 0 && u.cid_num() == 10252110 {
        u.attack += 2;
        extra += 2;
      }
    }
    side.board_mut()[idx].attack += extra;
    if side.board[idx].cid_num() == 10361120 && !side.board[idx].silenced {
      heal_for_stat_gain(side, extra / 2);
    }
  }
}

fn apply_buff_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  entrant: Option<&ActorRef>,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let d_atk = op.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  let d_hp = op.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
  let is_temp = op.get("until").and_then(|v| v.as_str()) == Some("endOfTurn");

  let mut heals = Vec::new();
  let mut tia_uids = Vec::new();
  let mut lufure_uids = Vec::new();
  let mut bump = |u: &mut Unit| {
    if u.health <= 0 {
      return;
    }
    if let Some(c) = req_cls {
      if !cls_name_matches(&u.cls, c) {
        return;
      }
    }
    record_unit_stat_gain_trigger(u, d_atk, d_hp, &mut heals, &mut tia_uids, &mut lufure_uids);
    u.attack = (u.attack + d_atk).max(0);
    u.health += d_hp;
    if d_hp > 0 {
      u.max_health += d_hp;
    }
    if is_temp {
      u.rare_mut().temp_buffs.push((d_atk, d_hp));
    }
  };

  let count_opt = op
    .get("count")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite())
    .map(|f| f.max(0.0) as usize);
  let count_f = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);

  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "selfUnit" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          bump(u);
        }
      }
    }
    "entrant" => {
      if let Some(zt) = entrant.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          bump(u);
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          bump(u);
        }
      } else {
        let pool: Vec<usize> = foe
          .board
          .iter()
          .enumerate()
          .filter(|(_, u)| u.health > 0)
          .map(|(i, _)| i)
          .collect();
        let picked = pick_target_indices(&foe.board, &pool, count_f);
        if !picked.is_empty() {
          let fb = foe.board_mut();
          for i in picked {
            bump(&mut fb[i]);
          }
        }
      }
    }
    "enemyFollowerAll" => {
      let idxs = pool_for_cls_indices(&foe.board, op, reg);
      if !idxs.is_empty() {
        let fb = foe.board_mut();
        for i in idxs {
          bump(&mut fb[i]);
        }
      }
    }
    "selfFollowerAll" => {
      let idxs = pool_for_cls_indices(&self_side.board, op, reg);
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          bump(&mut sb[i]);
        }
      }
    }
    "otherSelfFollowerAll" => {
      let idxs: Vec<usize> = pool_for_cls_indices(&self_side.board, op, reg)
        .into_iter()
        .filter(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe))
        .collect();
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          bump(&mut sb[i]);
        }
      }
    }
    "selfFollowerChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          bump(u);
        }
      } else {
        let pool: Vec<usize> = self_side
          .board
          .iter()
          .enumerate()
          .filter(|(i, u)| {
            u.health > 0
              && !is_same_unit_as_actor(ZoneTarget::SelfBoard(*i), self_unit, self_side, foe)
          })
          .map(|(i, _)| i)
          .collect();
        let picked = best_own_indices(&self_side.board, pool, count_opt);
        if !picked.is_empty() {
          let sb = self_side.board_mut();
          for i in picked {
            bump(&mut sb[i]);
          }
        }
      }
    }
    "selfFollowerRandom" => {
      let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
      pool.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      let picked = pick_target_indices(&self_side.board, &pool, count_f);
      if !picked.is_empty() {
        let sb = self_side.board_mut();
        for i in picked {
          bump(&mut sb[i]);
        }
      }
    }
    "selfFollowerLeftmost" => {
      let want = count_opt.unwrap_or(1).max(1);
      let picked: Vec<usize> = pool_for_cls_indices(&self_side.board, op, reg)
        .into_iter()
        .take(want)
        .collect();
      if !picked.is_empty() {
        let sb = self_side.board_mut();
        for i in picked {
          bump(&mut sb[i]);
        }
      }
    }
    _ => {}
  }
  for uid in heals {
    let own=self_side.board.iter().any(|u|u.uid==uid);
    heal_for_stat_gain(if own {self_side} else {foe},1);
  }
  for uid in tia_uids {
    if self_side.board.iter().any(|u| u.uid == uid) {
      self_side.pending_tia_eve = self_side.pending_tia_eve.saturating_add(1);
    }
  }
  for uid in lufure_uids {
    if self_side.board.iter().any(|u| u.uid == uid) {
      self_side.pending_lufure_fairy = self_side.pending_lufure_fairy.saturating_add(1);
    }
  }
}

fn apply_grant_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  ruleset: &Ruleset,
  self_unit: Option<&ActorRef>,
  entrant: Option<&ActorRef>,
  attack_target: Option<&ActorRef>,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let Some(kw) = op.get("keyword").and_then(|v| v.as_str()) else {
    return;
  };
  let marks = ruleset.grants_of(kw);
  if marks.is_empty() {
    return;
  }
  let mut marks_mask = 0_u32;
  let mut marks_extra = Vec::new();
  for m in marks {
    let bit = grant_flags::from_name(m);
    if bit != 0 {
      marks_mask |= bit;
    } else {
      marks_extra.push(m.clone());
    }
  }
  let has_rush = (marks_mask & grant_flags::RUSH) != 0;
  let card_id_filter = op.get("cardId").and_then(|v| match v {
    Value::String(s) => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  });
  let name_filter = op.get("name").and_then(|v| v.as_str());
  let has_until = op
    .get("until")
    .is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v.as_str() != Some(""));

  let tag = |u: &mut Unit| {
    if u.health <= 0 {
      return;
    }
    if let Some(cid) = card_id_filter.as_deref() {
      if u.card_id.as_ref() != cid {
        return;
      }
    }
    if let Some(nm) = name_filter {
      if u.name.as_ref() != nm {
        return;
      }
    }
    if has_rush && u.attack > 0 && !u.has_attacked_this_turn {
      u.can_attack = true;
    }
    if has_until {
      u.temp_grants |= marks_mask;
      if !marks_extra.is_empty() {
        let eg = &mut u.rare_mut().extra_grants;
        for m in &marks_extra {
          if !eg.contains(m) {
            eg.push(m.clone());
          }
        }
      }
      return;
    }
    u.grants |= marks_mask;
    if !marks_extra.is_empty() {
      let eg = &mut u.rare_mut().extra_grants;
      for m in &marks_extra {
        if !eg.contains(m) {
          eg.push(m.clone());
        }
      }
    }
  };

  let limit_pool = |mut pool: Vec<usize>| -> Vec<usize> {
    if let Some(lim) = op.get("limit").and_then(|v| v.as_f64()) {
      if lim.is_finite() && lim > 0.0 {
        let l = lim as usize;
        if pool.len() > l {
          return pool.split_off(pool.len() - l);
        }
      }
    }
    pool
  };

  let count_opt = op
    .get("count")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite())
    .map(|f| f.max(0.0) as usize);
  let count_f = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);

  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "selfUnit" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          tag(u);
        }
      }
    }
    "attackTarget" => {
      if let Some(zt) = attack_target.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          tag(u);
        }
      }
    }
    "selfFollowerAll" => {
      let idxs = limit_pool(pool_for_cls_indices(&self_side.board, op, reg));
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          tag(&mut sb[i]);
        }
      }
    }
    "otherSelfFollowerAll" => {
      let idxs: Vec<usize> = limit_pool(pool_for_cls_indices(&self_side.board, op, reg))
        .into_iter()
        .filter(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe))
        .collect();
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          tag(&mut sb[i]);
        }
      }
    }
    "selfFollowerChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          tag(u);
        }
      } else {
        let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
        pool.retain(|&i| {
          !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
        });
        let picked = best_own_indices(&self_side.board, pool, count_opt);
        if !picked.is_empty() {
          let sb = self_side.board_mut();
          for i in picked {
            tag(&mut sb[i]);
          }
        }
      }
    }
    "enemyFollowerAll" => {
      let idxs = pool_for_cls_indices(&foe.board, op, reg);
      if !idxs.is_empty() {
        let fb = foe.board_mut();
        for i in idxs {
          tag(&mut fb[i]);
        }
      }
    }
    "enemyFollowerRandom" => {
      let pool = pool_for_cls_indices(&foe.board, op, reg);
      let picked = pick_target_indices(&foe.board, &pool, count_f);
      if !picked.is_empty() {
        let fb = foe.board_mut();
        for i in picked {
          tag(&mut fb[i]);
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          tag(u);
        }
      } else {
        let pool = pool_for_cls_indices(&foe.board, op, reg);
        let picked = pick_target_indices(&foe.board, &pool, count_f);
        if !picked.is_empty() {
          let fb = foe.board_mut();
          for i in picked {
            tag(&mut fb[i]);
          }
        }
      }
    }
    "selfFollowerRandom" => {
      let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
      pool.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      let picked = pick_target_indices(&self_side.board, &pool, count_f);
      if !picked.is_empty() {
        let sb = self_side.board_mut();
        for i in picked {
          tag(&mut sb[i]);
        }
      }
    }
    "entrant" => {
      if let Some(zt) = entrant.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          if req_cls.is_none_or(|c| cls_name_matches(&u.cls, c)) {
            tag(u);
          }
        }
      }
    }
    "selfFollowerLeftmost" => {
      let want = count_opt.unwrap_or(1).max(1);
      let picked: Vec<usize> = pool_for_cls_indices(&self_side.board, op, reg)
        .into_iter()
        .take(want)
        .collect();
      if !picked.is_empty() {
        let sb = self_side.board_mut();
        for i in picked {
          tag(&mut sb[i]);
        }
      }
    }
    _ => {}
  }
}

fn apply_expire_op(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  self_unit: Option<&ActorRef>,
  entrant: Option<&ActorRef>,
  attack_target: Option<&ActorRef>,
  reg: &CardRegistry,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  let at = op
    .get("at")
    .and_then(|v| v.as_str())
    .unwrap_or("ownTurnEnd")
    .to_string();
  let mode = if op.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
    "destroy".to_string()
  } else {
    "vanish".to_string()
  };
  let mark = |u: &mut Unit| {
    if u.health <= 0 {
      return;
    }
    u.rare_mut().expire = Some(ExpireMark {
      at: at.clone(),
      mode: mode.clone(),
    });
  };
  let count_f = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);

  match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
    "selfUnit" => {
      if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      }
    }
    "attackTarget" => {
      if let Some(zt) = attack_target.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      }
    }
    "selfFollowerAll" => {
      let idxs = pool_for_cls_indices(&self_side.board, op, reg);
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          mark(&mut sb[i]);
        }
      }
    }
    "otherSelfFollowerAll" => {
      let idxs: Vec<usize> = pool_for_cls_indices(&self_side.board, op, reg)
        .into_iter()
        .filter(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe))
        .collect();
      if !idxs.is_empty() {
        let sb = self_side.board_mut();
        for i in idxs {
          mark(&mut sb[i]);
        }
      }
    }
    "selfFollowerChosen" | "selfFollowerRandom" => {
      let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
      pool.retain(|&i| !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe));
      let picked = pick_target_indices(&self_side.board, &pool, count_f);
      if !picked.is_empty() {
        let sb = self_side.board_mut();
        for i in picked {
          mark(&mut sb[i]);
        }
      }
    }
    "enemyFollowerAll" => {
      let idxs = pool_for_cls_indices(&foe.board, op, reg);
      if !idxs.is_empty() {
        let fb = foe.board_mut();
        for i in idxs {
          mark(&mut fb[i]);
        }
      }
    }
    "enemyFollowerRandom" => {
      let pool = pool_for_cls_indices(&foe.board, op, reg);
      let picked = pick_target_indices(&foe.board, &pool, count_f);
      if !picked.is_empty() {
        let fb = foe.board_mut();
        for i in picked {
          mark(&mut fb[i]);
        }
      }
    }
    "enemyFollowerChosen" | "boardCardChosen" => {
      if let Some(zt) = chosen_unit_target(self_side, foe, op, chosen_target, chosen_zone) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      } else {
        let pool = pool_for_cls_indices(&foe.board, op, reg);
        let picked = pick_target_indices(&foe.board, &pool, count_f);
        if !picked.is_empty() {
          let fb = foe.board_mut();
          for i in picked {
            mark(&mut fb[i]);
          }
        }
      }
    }
    "entrant" => {
      if let Some(zt) = entrant.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
        if let Some(u) = read_unit_mut(zt, self_side, foe) {
          mark(u);
        }
      }
    }
    _ => {}
  }
}

fn apply_discard_op(
  player: &mut PlayerState,
  foe: &mut PlayerState,
  op: &Value,
  opts: &mut DamageOpts<'_>,
) -> i32 {
  let count_id = |p: &PlayerState, cid: u32| {
    p.hand_slice()
      .iter()
      .filter(|c| c.cid_num() == cid && !c.silenced)
      .count()
  };
  let before = count_id(player, 10142110);
  let before_borale = count_id(player, 10644120);
  let before_abyss = count_id(player, 90044330);
  let n = remove_discarded(player, op, opts.chosen_hand_index);
  if op["vanish"] != true {
    if before_borale > 0 {
      let disc_borale = before_borale.saturating_sub(count_id(player, 10644120));
      if disc_borale > 0 {
        player.pending_borale_summon = player
          .pending_borale_summon
          .saturating_add(disc_borale.min(5) as u8);
      }
    }
    if before_abyss > 0 {
      let disc_abyss = before_abyss.saturating_sub(count_id(player, 90044330));
      if disc_abyss > 0 {
        let amt = disc_abyss as i32;
        hurt_leader(foe, amt);
        heal_for_stat_gain(player, amt);
      }
    }
  }
  if before > 0 && op["vanish"] != true {
    for _ in count_id(player, 10142110)..before {
      let len = player.board.len();
      if len == 0 {
        break;
      }
      let r = opts
        .full
        .as_mut()
        .and_then(|f| f.rng.as_mut())
        .map_or(0., |f| f());
      let u = &mut player.board_mut()[((r * len as f64) as usize).min(len - 1)];
      u.attack += 1;
      if !u.silenced {
        match u.cid_num() {
          10361120 => heal_for_stat_gain(player, 1),
          10814120 if !u.stat_gain_used_this_turn => {
            u.stat_gain_used_this_turn = true;
            player.pending_tia_eve = player.pending_tia_eve.saturating_add(1);
          }
          10812110 if !u.stat_gain_used_this_turn => {
            u.stat_gain_used_this_turn = true;
            player.pending_lufure_fairy = player.pending_lufure_fairy.saturating_add(1);
          }
          _ => {}
        }
      }
    }
  }
  n
}

fn remove_discarded(player: &mut PlayerState, op: &Value, chosen_hand_index: Option<usize>) -> i32 {
  let Some(want_f) = op.get("count").and_then(|v| v.as_f64()) else {
    return 0;
  };
  let want = if want_f.is_finite() {
    want_f.trunc() as i32
  } else {
    0
  };
  if want <= 0 {
    return 0;
  }
  let want_u = want as usize;
  let vanish = op.get("vanish").and_then(|v| v.as_bool()) == Some(true);
  let where_obj = op.get("where").and_then(|v| v.as_object());

  let bump_discard_cemetery = |p: &mut PlayerState, n: i32| {
    if !vanish {
      if p.cold.cemetery_is_object {
        p.cold_mut().cemetery_nan = true;
      } else {
        p.cemetery_count += n;
      }
    }
  };

  let Some(hand) = player.hand.as_mut().map(Arc::make_mut) else {
    if where_obj.is_some() {
      return 0;
    }
    let n = player.hand_count.max(0).min(want);
    player.hand_count = (player.hand_count.max(0) - want).max(0);
    return n;
  };

  let matches_card = |c: &HandCard| -> bool {
    let Some(w) = where_obj else { return true };
    if let Some(tr) = w.get("tribe").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
      if !c.tribe.as_ref().is_some_and(|ts| ts.iter().any(|t| t == tr)) {
        return false;
      }
    }
    if let Some(ty) = w.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
      let c_ty = c.card_type.map(|t| t.as_str()).unwrap_or("");
      let same = c_ty == ty
        || (c_ty == "minion" && ty == "follower")
        || (c_ty == "follower" && ty == "minion");
      if !same {
        return false;
      }
    }
    if let Some(kw) = w.get("keyword").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
      if !c.keywords.iter().any(|k| k == kw) {
        return false;
      }
    }
    true
  };

  if op.get("pickMode").and_then(|v| v.as_str()) == Some("minCost") {
    let mut idx = None;
    let mut best = i32::MAX;
    for (i, c) in hand.iter().enumerate() {
      if !matches_card(c) {
        continue;
      }
      if c.cost < best {
        best = c.cost;
        idx = Some(i);
      }
    }
    let Some(i) = idx else { return 0 };
    hand.remove(i);
    player.hand_count = hand.len() as i32;
    bump_discard_cemetery(player, 1);
    return 1;
  }

  if op.get("all").and_then(|v| v.as_bool()) == Some(true) && where_obj.is_some() {
    let mut keep = Vec::with_capacity(hand.len());
    let mut n = 0_i32;
    for c in hand.drain(..) {
      if matches_card(&c) {
        n += 1;
      } else {
        keep.push(c);
      }
    }
    *hand = keep;
    if n <= 0 {
      return 0;
    }
    player.hand_count = hand.len() as i32;
    bump_discard_cemetery(player, n);
    return n;
  }

  if where_obj.is_some() {
    let Some(pos) = hand.iter().position(|c| matches_card(c)) else {
      return 0;
    };
    hand.remove(pos);
    player.hand_count = hand.len() as i32;
    bump_discard_cemetery(player, 1);
    return 1;
  }

  let slots_free = player.board.len() + player.amulets.len() < 5;
  let n = hand.len().min(want_u);
  if n == 0 {
    return 0;
  }
  if want_u == 1 {
    let pick = chosen_hand_index
      .filter(|&i| i < hand.len())
      .or_else(|| {
        if slots_free {
          hand.iter().position(|c| c.cid_num() == 10644120 && !c.silenced)
        } else {
          None
        }
      })
      .or_else(|| hand.iter().position(|c| c.cid_num() == 90044330 && !c.silenced))
      .unwrap_or(hand.len() - 1);
    hand.remove(pick);
    player.hand_count = hand.len() as i32;
    bump_discard_cemetery(player, 1);
    return 1;
  }
  let new_len = hand.len() - n;
  hand.truncate(new_len);
  player.hand_count = hand.len() as i32;
  bump_discard_cemetery(player, n as i32);
  n as i32
}

/// 将一组伤害与衍生效果操作落到场上并批末收尸（对齐 `src/core/damage.js` `applyDamageOps`）。
pub fn apply_damage_ops(
  self_side: &mut PlayerState,
  foe: &mut PlayerState,
  ops: &[Value],
  self_unit: Option<&ActorRef>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  opts: &mut DamageOpts<'_>,
) -> DamageOpsResult {
  let mut result = DamageOpsResult::default();
  if ops.is_empty() {
    return result;
  }

  let has_repeat = ops.iter().any(|op| {
    let n = op.get("repeat").and_then(|v| v.as_f64()).unwrap_or(0.0);
    n.is_finite() && n > 1.0 && n <= 10.0
  });
  let has_seq = ops
    .iter()
    .any(|op| op.get("seq").and_then(|v| v.as_f64()).is_some_and(|f| f.is_finite()));

  let ordered_owned: Vec<Value>;
  let ordered_slice: &[Value] = if !has_repeat && !has_seq {
    ops
  } else {
    let mut flat = Vec::with_capacity(ops.len());
    for op in ops {
      let n = op.get("repeat").and_then(|v| v.as_f64()).unwrap_or(0.0);
      if n.is_finite() && n > 1.0 && n <= 10.0 {
        let rep = n.trunc() as usize;
        for _ in 0..rep {
          flat.push(op.clone());
        }
      } else {
        flat.push(op.clone());
      }
    }
    if has_seq {
      let mut indexed: Vec<(usize, Value)> = flat.into_iter().enumerate().collect();
      indexed.sort_by(|(ia, a), (ib, b)| {
        let sa = a.get("seq").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let sb = b.get("seq").and_then(|v| v.as_f64()).unwrap_or(0.0);
        sa.partial_cmp(&sb)
          .unwrap_or(std::cmp::Ordering::Equal)
          .then_with(|| ia.cmp(ib))
      });
      ordered_owned = indexed.into_iter().map(|(_, x)| x).collect();
    } else {
      ordered_owned = flat;
    }
    &ordered_owned
  };

  let mut prev_destroyed = 0_i32;
  let mut discarded_so_far = 0_i32;

  let will_break_self_amulet = ordered_slice.iter().any(|op| {
    op.get("op").and_then(|v| v.as_str()) == Some("destroy")
      && op.get("to").and_then(|v| v.as_str()) == Some("boardCardChosen")
      && op.get("gate").is_none_or(|g| g.is_null())
      && op.get("requiresPrevDestroy").and_then(|v| v.as_bool()) != Some(true)
      && self_amulet_first_idx(op, self_side, self_unit, foe).is_some()
  });

  let strike_target =
    |zt: ZoneTarget, amt: i32, s: &mut PlayerState, f: &mut PlayerState, dmg_out: &mut Vec<ActorRef>| {
      let actor = zone_target_to_actor(zt, s, f);
      if let Some(u) = read_unit_mut(zt, s, f) {
        let before = u.health;
        let dead = damage_unit(u, amt);
        if !dead && u.health < before {
          if let Some(a) = actor {
            dmg_out.push(a);
          }
        }
      }
    };

  for raw_op in ordered_slice {
    if let Some(gate) = raw_op.get("gate").filter(|g| !g.is_null()) {
      let pass = {
        let su_ref = self_unit.and_then(|r| resolve_actor_ref(r, self_side, foe));
        let gctx = GateCtx {
          ruleset: Some(ruleset),
          card: opts.card,
          hand_cards_own: opts.hand_cards_own,
          hand_cards_foe: opts.hand_cards_foe,
          reg: Some(reg),
        };
        gate_satisfied(
          Some(gate),
          Some(self_side),
          su_ref,
          Some(foe),
          ruleset,
          opts.spent,
          &gctx,
        )
      };
      if !pass {
        continue;
      }
      if gate.get("consume").and_then(|v| v.as_bool()) == Some(true)
        && !pay_consume_gate(Some(gate), self_side, ruleset, opts.spent)
      {
        continue;
      }
    }

    let live_target_zt = opts
      .attack_target
      .and_then(|r| actor_to_zone_target(r, self_side, foe))
      .filter(|&zt| read_unit(zt, self_side, foe).is_some_and(|u| u.health > 0));
    if raw_op.get("requiresUnitTarget").and_then(|v| v.as_bool()) == Some(true)
      && live_target_zt.is_none()
    {
      continue;
    }
    if raw_op.get("requiresLeaderTarget").and_then(|v| v.as_bool()) == Some(true)
      && (live_target_zt.is_some() || !opts.attack_leader)
    {
      continue;
    }
    if raw_op.get("requiresDamagedTarget").and_then(|v| v.as_bool()) == Some(true)
      && !is_injured_unit(live_target_zt.and_then(|zt| read_unit(zt, self_side, foe)))
    {
      continue;
    }

    if let Some(when) = raw_op.get("when").filter(|w| !w.is_null()) {
      let ent = opts.entrant.and_then(|r| resolve_actor_ref(r, self_side, foe));
      if !entrant_matches(when, ent, ruleset) {
        continue;
      }
    }

    if raw_op.get("requiresPrevDestroy").and_then(|v| v.as_bool()) == Some(true)
      && prev_destroyed == 0
    {
      continue;
    }
    if raw_op.get("requiresPrevSelfAmulet").and_then(|v| v.as_bool()) == Some(true)
      && !will_break_self_amulet
    {
      continue;
    }

    // 仅在真正含动态 Spec 时克隆并物化数值
    let op_owned: Option<Value> = if raw_op.get("amountSpec").is_some_and(|v| v.is_object())
      || raw_op.get("deltaAttackSpec").is_some_and(|v| v.is_object())
      || raw_op.get("deltaHealthSpec").is_some_and(|v| v.is_object())
      || raw_op.get("countSpec").is_some_and(|v| v.is_object())
    {
      let dyn_extras = DamageExtras {
        prev_destroyed,
        discarded: discarded_so_far,
        deck_vanished: opts.full.as_ref().map_or(0, |f| f.deck_vanished),
      };
      let su_ref = self_unit.and_then(|r| resolve_actor_ref(r, self_side, foe));
      let amt = raw_op
        .get("amountSpec")
        .filter(|v| v.is_object())
        .map(|s| eval_amount(s, self_side, su_ref, foe, opts.card, &dyn_extras, reg));
      let da = raw_op
        .get("deltaAttackSpec")
        .filter(|v| v.is_object())
        .map(|s| eval_amount(s, self_side, su_ref, foe, opts.card, &dyn_extras, reg));
      let dh = raw_op
        .get("deltaHealthSpec")
        .filter(|v| v.is_object())
        .map(|s| eval_amount(s, self_side, su_ref, foe, opts.card, &dyn_extras, reg));
      let cnt = raw_op
        .get("countSpec")
        .filter(|v| v.is_object())
        .map(|s| eval_amount(s, self_side, su_ref, foe, opts.card, &dyn_extras, reg));
      let mut m_val = raw_op.clone();
      if let Some(m) = m_val.as_object_mut() {
        if let Some(v) = amt {
          m.insert("amount".to_string(), Value::from(v));
        }
        if let Some(v) = da {
          m.insert("deltaAttack".to_string(), Value::from(v));
        }
        if let Some(v) = dh {
          m.insert("deltaHealth".to_string(), Value::from(v));
        }
        if let Some(v) = cnt {
          m.insert("count".to_string(), Value::from(v));
        }
      }
      Some(m_val)
    } else {
      None
    };
    let op: &Value = op_owned.as_ref().unwrap_or(raw_op);

    let op_name = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
    match op_name {
      "silence" => {
        apply_silence_op(self_side, foe, op, self_unit, opts.chosen_target, opts.chosen_zone);
      }
      "leaderDamageUp" => {
        let amt = op.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if amt != 0 {
          match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
            "foeLeader" => {
              foe.damage_up = (foe.damage_up + amt).clamp(0, LEADER_DAMAGE_UP_MAX);
            }
            "selfLeader" => {
              self_side.damage_up = (self_side.damage_up + amt).clamp(0, LEADER_DAMAGE_UP_MAX);
            }
            _ => {}
          }
        }
      }
      "destroy" => {
        prev_destroyed = apply_destroy_op(
          self_side,
          foe,
          op,
          self_unit,
          opts.attack_target,
          opts.entrant,
          ruleset,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
          opts.full.as_mut().and_then(|f| f.rng.as_deref_mut()),
        );
      }
      "bounce" => {
        apply_bounce_op(
          self_side,
          foe,
          op,
          self_unit,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
          opts.full.as_mut().and_then(|f| f.bounced.as_deref_mut()),
        );
      }
      "copyCard" => {
        if let Some(copied) = opts.full.as_mut().and_then(|f| f.copied.as_deref_mut()) {
          let from = op
            .get("from")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
          let count = op.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
          copied.push(CopiedIntent { from, count });
        }
      }
      "counter" => {
        let name = op.get("name").and_then(|v| v.as_str()).unwrap_or("");
        let amount = op.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "hand" => bump_hand_counters(self_side, name, amount, reg),
          "handOne" => {
            let mut best_idx: Option<usize> = None;
            let mut best_val = i32::MAX;
            for (i, h) in self_side.hand_slice().iter().enumerate() {
              if !card_counter_names(h, reg).contains(name) {
                continue;
              }
              let cur = h.counters.get(name).copied().unwrap_or(0);
              if best_idx.is_none() || cur < best_val {
                best_val = cur;
                best_idx = Some(i);
              }
            }
            if let Some(bi) = best_idx {
              if let Some(hand) = self_side.hand_mut() {
                Arc::make_mut(&mut hand[bi]).counters.add(name, amount);
              }
            }
          }
          _ => add_counter(self_side, name, amount),
        }
      }
      "earthSigil" => {
        let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
        add_earth_sigil(
          self_side,
          delta,
          ruleset.earth_sigil_keyword(),
          ruleset,
          reg,
        );
      }
      "buff" => {
        if opts.skip_after_undead_return
          && op.get("afterUndeadReturn").and_then(|v| v.as_bool()) == Some(true)
        {
          continue;
        }
        if matches!(op["to"].as_str(), Some("enemyFollowerRandomCombo"|"selfFollowerRandomRush")) {
          let rush = op["to"]=="selfFollowerRandomRush";
          let count = if rush {1} else {self_side.counters.get("combo").copied().unwrap_or(0)};
          let target = if rush {&mut *self_side} else {&mut *foe};
          for _ in 0..count {
            let mut pool = pool_for_cls_indices(&target.board, op, reg);
            pool.retain(|&i| target.board[i].health>0);
            if pool.is_empty() {break}
            let rand = opts.full.as_mut().and_then(|f|f.rng.as_mut()).map_or(0.,|f|f());
            let i=pool[((rand*pool.len() as f64) as usize).min(pool.len()-1)];
            let u=&mut target.board_mut()[i];
            if rush {
              u.attack+=2;
              u.health+=2;
              u.max_health+=2;
              u.grants |= grant_flags::RUSH;
              if !u.has_attacked_this_turn {u.can_attack=true;}
            } else {
              u.health-=1;
              u.max_health-=1;
            }
          }
          continue;
        }
        apply_buff_op(
          self_side,
          foe,
          op,
          self_unit,
          opts.entrant,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
        );
      }
      "setAttack" => {
        let atk = op
          .get("attack")
          .and_then(|v| v.as_f64())
          .unwrap_or(0.0)
          .max(0.0) as i32;
        let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let set_a = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(c) = req_cls {
            if !cls_name_matches(&u.cls, c) {
              return;
            }
          }
          u.attack = atk;
        };
        match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
          "enemyFollowerAll" => {
            if !foe.board.is_empty() {
              foe.board_mut().iter_mut().for_each(set_a);
            }
          }
          "selfFollowerAll" => {
            if !self_side.board.is_empty() {
              self_side.board_mut().iter_mut().for_each(set_a);
            }
          }
          "selfUnit" => {
            if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
              if let Some(u) = read_unit_mut(zt, self_side, foe) {
                set_a(u);
              }
            }
          }
          _ => {}
        }
      }
      "setHealth" => {
        let hp = op
          .get("health")
          .and_then(|v| v.as_f64())
          .unwrap_or(1.0)
          .max(1.0) as i32;
        let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let set_h = |u: &mut Unit| {
          if u.health <= 0 {
            return;
          }
          if let Some(c) = req_cls {
            if !cls_name_matches(&u.cls, c) {
              return;
            }
          }
          u.health = hp;
        };
        let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
        match to {
          "enemyFollowerAll" => {
            if !foe.board.is_empty() {
              foe.board_mut().iter_mut().for_each(set_h);
            }
          }
          "selfFollowerAll" => {
            if !self_side.board.is_empty() {
              self_side.board_mut().iter_mut().for_each(set_h);
            }
          }
          "selfUnit" => {
            if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
              if let Some(u) = read_unit_mut(zt, self_side, foe) {
                set_h(u);
              }
            }
          }
          "enemyFollowerChosen" | "selfFollowerChosen" | "boardCardChosen" => {
            if let Some(zt) =
              chosen_unit_target(self_side, foe, op, opts.chosen_target, opts.chosen_zone)
            {
              if let Some(u) = read_unit_mut(zt, self_side, foe) {
                set_h(u);
              }
            } else {
              let pool: &[Unit] = if to == "selfFollowerChosen" {
                &self_side.board
              } else {
                &foe.board
              };
              let mut best_i = None;
              let mut best_a = i32::MIN;
              for (i, u) in pool.iter().enumerate() {
                if u.health > 0 && (best_i.is_none() || u.attack > best_a) {
                  best_a = u.attack;
                  best_i = Some(i);
                }
              }
              if let Some(i) = best_i {
                let board = if to == "selfFollowerChosen" {
                  self_side.board_mut()
                } else {
                  foe.board_mut()
                };
                set_h(&mut board[i]);
              }
            }
          }
          _ => {}
        }
      }
      "handBuff" => {
        let req_ty = op.get("type").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let req_tr = op.get("tribe").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let hand_ro = self_side.hand_slice();
        if !hand_ro.is_empty() {
          let mut pool: Vec<usize> = hand_ro
            .iter()
            .enumerate()
            .filter(|(_, h)| {
              if let Some(t) = req_ty {
                let h_ty = h.card_type.map(|ct| ct.as_str()).unwrap_or("");
                let same = h_ty == t
                  || (h_ty == "minion" && t == "follower")
                  || (h_ty == "follower" && t == "minion");
                if !same {
                  return false;
                }
              }
              if let Some(tr) = req_tr {
                if !h.tribe.as_ref().is_some_and(|ts| ts.iter().any(|x| x == tr)) {
                  return false;
                }
              }
              true
            })
            .map(|(i, _)| i)
            .collect();
          if !pool.is_empty() {
            pool.sort_by(|&a, &b| {
              let a_storm = hand_ro[a].keywords.iter().any(|k| k == "疾驰");
              let b_storm = hand_ro[b].keywords.iter().any(|k| k == "疾驰");
              b_storm
                .cmp(&a_storm)
                .then_with(|| hand_ro[b].attack.cmp(&hand_ro[a].attack))
            });
            let n = op
              .get("count")
              .and_then(|v| v.as_f64())
              .unwrap_or(1.0)
              .max(1.0) as usize;
            let da = op.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
            let dh = op.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
            if let Some(hand) = self_side.hand_mut() {
              for i in pool.into_iter().take(n) {
                let h_mut = Arc::make_mut(&mut hand[i]);
                h_mut.attack += da;
                h_mut.health += dh;
              }
            }
          }
        }
      }
      "removeKeyword" => {
        if op.get("to").and_then(|v| v.as_str()) == Some("selfUnit") {
          if let Some(kw) = op.get("keyword").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let mask = ruleset.grants_mask_of(kw);
            let extra = ruleset.grants_of(kw).to_vec();
            if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
              if let Some(u) = read_unit_mut(zt, self_side, foe) {
                if u.keywords.iter().any(|k| k == kw) {
                  Arc::make_mut(&mut u.keywords).retain(|k| k != kw);
                }
                u.grants &= !mask;
                if !extra.is_empty() && !u.extra_grants().is_empty() {
                  u.rare_mut().extra_grants.retain(|eg| !extra.iter().any(|m| m == eg));
                }
              }
            }
          }
        }
      }
      "grantDeathSummon" => {
        let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let zt = match to {
          "entrant" => opts
            .entrant
            .and_then(|r| actor_to_zone_target(r, self_side, foe)),
          "selfUnit" => self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)),
          "selfFollowerChosen" => chosen_unit_target(
            self_side,
            foe,
            op,
            opts.chosen_target,
            opts.chosen_zone,
          )
          .or_else(|| {
            let pool: Vec<usize> = (0..self_side.board.len()).collect();
            best_own_indices(&self_side.board, pool, Some(1))
              .into_iter()
              .next()
              .map(ZoneTarget::SelfBoard)
          }),
          _ => None,
        };
        if let Some(target) = zt {
          if let Some(u) = read_unit_mut(target, self_side, foe) {
            if u.health > 0 && !u.name.is_empty() {
              let card_id_val = if u.card_id.is_empty() {
                Value::Null
              } else {
                Value::String(u.card_id.to_string())
              };
              let nm_s = u.name.to_string();
              let atk_v = u.attack;
              let hp_v = u.health;
              let kws_v = u.keywords.clone();
              u.rare_mut().death_summon_self = Some(serde_json::json!({
                "cardId": card_id_val,
                "name": nm_s,
                "attack": atk_v,
                "health": hp_v,
                "keywords": kws_v.as_slice(),
              }));
            }
          }
        }
      }
      "grant" => {
        apply_grant_op(
          self_side,
          foe,
          op,
          ruleset,
          self_unit,
          opts.entrant,
          opts.attack_target,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
        );
      }
      "expire" => {
        apply_expire_op(
          self_side,
          foe,
          op,
          self_unit,
          opts.entrant,
          opts.attack_target,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
        );
      }
      "grantTurnEnd" => {
        apply_grant_turn_end_op(
          self_side,
          foe,
          op,
          self_unit,
          reg,
          opts.chosen_target,
          opts.chosen_zone,
        );
      }
      "heal" => {
        let amount = op.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0);
        if amount.is_finite() && amount > 0.0 {
          let amt = amount as i32;
          match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
            "selfUnitAndLeaderByRecovery" => {
              if let Some(ZoneTarget::SelfBoard(i)) = self_unit.and_then(|r|actor_to_zone_target(r,self_side,foe)) {
                let u=&mut self_side.board_mut()[i];
                let recovered=(u.max_health-u.health).max(0);
                if u.health>0 && recovered>0 {
                  u.health=u.max_health;
                  self_side.health=(self_side.health+recovered).min(self_side.max_health);
                  self_side.leader_heal_pulse+=1;
                }
              }
            }
            "selfLeader" => {
              let cap = self_side.max_health.max(self_side.health);
              self_side.health = self_side.health.max((self_side.health + amt).min(cap));
              self_side.leader_heal_pulse += 1;
            }
            "selfFollowerAll" => {
              if !self_side.board.is_empty() {
                for u in self_side.board_mut().iter_mut() {
                  if u.health > 0 {
                    u.health = (u.health + amt).min(u.max_health);
                  }
                }
              }
            }
            "selfUnit" => {
              if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
                if let Some(u) = read_unit_mut(zt, self_side, foe) {
                  if u.health > 0 {
                    u.health = (u.health + amt).min(u.max_health);
                  }
                }
              }
            }
            _ => {}
          }
        }
      }
      "transform" => {
        apply_transform_op(
          self_side,
          foe,
          op,
          ruleset,
          self_unit,
          opts.chosen_target,
          opts.chosen_zone,
        );
      }
      "transformRandom" => {
        apply_transform_random_op(
          self_side,
          foe,
          op,
          ruleset,
          self_unit,
          opts.chosen_target,
          opts.chosen_zone,
          opts.full.as_mut(),
        );
      }
      "restore" => {
        let amt = op.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if amt != 0 {
          match op.get("what").and_then(|v| v.as_str()).unwrap_or("") {
            "maxPp" => {
              let cap = ruleset.resource_max.max(self_side.max_resource);
              let before = self_side.max_resource;
              self_side.max_resource = (before + amt).min(cap);
              let gained = self_side.max_resource - before;
              if gained > 0 {
                self_side.resource = (self_side.resource + gained).min(self_side.max_resource);
              }
            }
            "pp" => {
              let cap = self_side.max_resource.max(self_side.resource);
              self_side.resource = (self_side.resource + amt).min(cap);
            }
            "ep" => {
              let start = ruleset.evolution.as_ref().map_or(2, |e| e.ep_start);
              let cap = self_side.cold.max_ep_remaining.unwrap_or(start).max(start);
              self_side.ep_remaining = (self_side.ep_remaining + amt).min(cap);
            }
            "sep" => {
              let start = ruleset.evolution.as_ref().map_or(2, |e| e.sep_start);
              let cap = self_side.cold.max_sep_remaining.unwrap_or(start).max(start);
              self_side.sep_remaining = (self_side.sep_remaining + amt).min(cap);
            }
            _ => {}
          }
        }
      }
      "selfEvolve" => {
        let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let evo_target = match to {
          "entrant" => opts
            .entrant
            .and_then(|r| actor_to_zone_target(r, self_side, foe)),
          "selfFollowerChosen" => {
            let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
            if op.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
              pool.retain(|&i| {
                !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
              });
            }
            if op.get("unevolvedOnly").and_then(|v| v.as_bool()) == Some(true) {
              pool.retain(|&i| !self_side.board[i].evolved);
            }
            let sorted = best_own_indices(&self_side.board, pool, None);
            if let Some(pinned) =
              chosen_unit_target(self_side, foe, op, opts.chosen_target, opts.chosen_zone)
            {
              if let ZoneTarget::SelfBoard(pi) = pinned {
                if sorted.contains(&pi) {
                  Some(pinned)
                } else {
                  sorted.first().copied().map(ZoneTarget::SelfBoard)
                }
              } else {
                sorted.first().copied().map(ZoneTarget::SelfBoard)
              }
            } else {
              sorted.first().copied().map(ZoneTarget::SelfBoard)
            }
          }
          "selfFollowerRandom" => {
            let mut pool = pool_for_cls_indices(&self_side.board, op, reg);
            if op.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
              pool.retain(|&i| {
                !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
              });
            }
            if op.get("unevolvedOnly").and_then(|v| v.as_bool()) == Some(true) {
              pool.retain(|&i| !self_side.board[i].evolved);
            }
            if pool.is_empty() {
              None
            } else if let Some(rand_fn) = opts.full.as_mut().and_then(|f| f.rng.as_mut()) {
              let k = ((rand_fn() * (pool.len() as f64)) as usize).min(pool.len() - 1);
              Some(ZoneTarget::SelfBoard(pool[k]))
            } else {
              let sorted = best_own_indices(&self_side.board, pool, None);
              sorted.first().copied().map(ZoneTarget::SelfBoard)
            }
          }
          _ => self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)),
        };
        if let Some(zt) = evo_target {
          let mode = op.get("mode").and_then(|v| v.as_str()).unwrap_or("normal");
          let times = op.get("times").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
          let d_atk = op.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
          let d_hp = op.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
          let mut evo_done = false;
          let is_super = mode == "super";
          for _ in 0..times.max(1) {
            let ok = if let Some(u) = read_unit_mut(zt, self_side, foe) {
              evolve_by_effect(u, mode, ruleset)
            } else {
              false
            };
            if !ok {
              break;
            }
            evo_done = true;
            bump_counters(self_side, "EVOLVE", None, None, None, None, ruleset, reg);
            if let ZoneTarget::SelfBoard(bi) = zt {
              let uid = self_side.board[bi].uid.clone();
              self_side
                .cold_mut()
                .pending_effect_evolves
                .push((uid, is_super));
            }
          }
          if evo_done && (d_atk != 0 || d_hp != 0) {
            if let Some(u) = read_unit_mut(zt, self_side, foe) {
              if u.health > 0 {
                u.attack = (u.attack + d_atk).max(0);
                u.health += d_hp;
                if d_hp > 0 {
                  u.max_health += d_hp;
                }
              }
            }
          }
        }
      }
      "evolveBoard" => {
        let all = op.get("all").and_then(|v| v.as_bool()) == Some(true);
        let mode = if op.get("mode").and_then(|v| v.as_str()) == Some("super") {
          "super"
        } else {
          "normal"
        };
        let is_super = mode == "super";
        let mut pool: Vec<usize> = self_side
          .board
          .iter()
          .enumerate()
          .filter(|(i, u)| {
            u.health > 0
              && (if is_super { !u.super_evolved } else { !u.evolved })
              && (all || !is_same_unit_as_actor(ZoneTarget::SelfBoard(*i), self_unit, self_side, foe))
          })
          .map(|(i, _)| i)
          .collect();
        pool.sort_by(|&a, &b| self_side.board[a].health.cmp(&self_side.board[b].health));
        let want = if all {
          pool.len()
        } else {
          op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as usize
        };
        let mut targets: Vec<ZoneTarget> = pool.into_iter().take(want).map(ZoneTarget::SelfBoard).collect();
        if op.get("alsoSelf").and_then(|v| v.as_bool()) == Some(true) {
          if let Some(sz) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
            let need_self = read_unit(sz, self_side, foe)
              .is_some_and(|u| if is_super { !u.super_evolved } else { !u.evolved });
            if need_self {
              targets.insert(0, sz);
            }
          }
        }
        for zt in targets {
          let ok = if let Some(u) = read_unit_mut(zt, self_side, foe) {
            evolve_by_effect(u, mode, ruleset)
          } else {
            false
          };
          if ok {
            bump_counters(self_side, "EVOLVE", None, None, None, None, ruleset, reg);
            if let ZoneTarget::SelfBoard(bi) = zt {
              let uid = self_side.board[bi].uid.clone();
              self_side
                .cold_mut()
                .pending_effect_evolves
                .push((uid, is_super));
            }
          }
        }
      }
      "discard" => {
        discarded_so_far += apply_discard_op(self_side, foe, op, opts);
      }
      "emblemGain" => {
        if let Some(emb_def) = op.get("emblem").filter(|v| !v.is_null()) {
          match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
            "both" => {
              gain_emblem(self_side, emb_def, ruleset, reg);
              gain_emblem(foe, emb_def, ruleset, reg);
            }
            "foe" => {
              gain_emblem(foe, emb_def, ruleset, reg);
            }
            _ => {
              gain_emblem(self_side, emb_def, ruleset, reg);
            }
          }
        }
      }
      "emblemRemove" => {
        if op.get("all").and_then(|v| v.as_bool()) == Some(true) {
          match op.get("to").and_then(|v| v.as_str()).unwrap_or("self") {
            "both" => {
              self_side.emblems_mut().clear();
              foe.emblems_mut().clear();
            }
            "foe" => {
              foe.emblems_mut().clear();
            }
            _ => {
              self_side.emblems_mut().clear();
            }
          }
        } else if let Some(nm) = op
          .get("emblemName")
          .and_then(|v| v.as_str())
          .filter(|s| !s.is_empty())
        {
          remove_emblem(self_side, nm);
        }
      }
      "attackTimes" => {
        let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(1.0) as i32;
        if delta > 0 {
          let has_until = op
            .get("until")
            .is_some_and(|v| !v.is_null() && v != &Value::Bool(false) && v.as_str() != Some(""));
          let bump_at = |u: &mut Unit| {
            if u.health <= 0 {
              return;
            }
            u.attacks_per_turn = u.attacks_per_turn.max(1) + delta;
            u.attacks_left = u.attacks_left.max(0) + delta;
            u.can_attack = u.attacks_left > 0;
            if has_until {
              u.temp_attack_times += delta;
            }
          };
          match op.get("to").and_then(|v| v.as_str()).unwrap_or("") {
            "selfUnit" => {
              if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
                if let Some(u) = read_unit_mut(zt, self_side, foe) {
                  bump_at(u);
                }
              }
            }
            "entrant" => {
              let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
              if let Some(zt) = opts
                .entrant
                .and_then(|r| actor_to_zone_target(r, self_side, foe))
              {
                if let Some(u) = read_unit_mut(zt, self_side, foe) {
                  if req_cls.is_none_or(|c| cls_name_matches(&u.cls, c)) {
                    bump_at(u);
                  }
                }
              }
            }
            "selfFollowerAll" => {
              if self_side.board.iter().any(|u| u.health > 0) {
                self_side.board_mut().iter_mut().for_each(bump_at);
              }
            }
            "otherSelfFollowerAll" => {
              let indices: Vec<usize> = (0..self_side.board.len())
                .filter(|&i| {
                  self_side.board[i].health > 0
                    && !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe)
                })
                .collect();
              if !indices.is_empty() {
                let board = self_side.board_mut();
                for i in indices {
                  bump_at(&mut board[i]);
                }
              }
            }
            "selfFollowerChosen" => {
              if let Some(zt) =
                chosen_unit_target(self_side, foe, op, opts.chosen_target, opts.chosen_zone)
              {
                if let Some(u) = read_unit_mut(zt, self_side, foe) {
                  bump_at(u);
                }
              } else {
                let pool: Vec<usize> = self_side
                  .board
                  .iter()
                  .enumerate()
                  .filter(|(i, u)| {
                    u.health > 0
                      && !is_same_unit_as_actor(
                        ZoneTarget::SelfBoard(*i),
                        self_unit,
                        self_side,
                        foe,
                      )
                  })
                  .map(|(i, _)| i)
                  .collect();
                let want = op
                  .get("count")
                  .and_then(|v| v.as_f64())
                  .unwrap_or(1.0)
                  .max(1.0) as usize;
                let sel = best_own_indices(&self_side.board, pool, Some(want));
                if !sel.is_empty() {
                  let board = self_side.board_mut();
                  for i in sel {
                    bump_at(&mut board[i]);
                  }
                }
              }
            }
            "enemyFollowerAll" => {
              if foe.board.iter().any(|u| u.health > 0) {
                foe.board_mut().iter_mut().for_each(bump_at);
              }
            }
            _ => {}
          }
        }
      }
      "handCost" => {
        if op["until"]=="opponentTurnEnd" {apply_hand_cost_op(foe,op);}
        else {apply_hand_cost_op(self_side, op);}
      }
      "cemetery" => {
        let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if delta != 0 {
          let side = if op.get("to").and_then(|v| v.as_str()) == Some("enemy") {
            &mut *foe
          } else {
            &mut *self_side
          };
          if side.cold.cemetery_is_object {
            side.cold_mut().cemetery_nan = true;
          } else {
            side.cemetery_count = (side.cemetery_count + delta).max(0);
          }
        }
      }
      "leaderMaxHealth" => {
        let ratio = op.get("ratio").and_then(|v| v.as_f64());
        let absolute = op.get("set").and_then(|v| v.as_f64());
        let has_ratio = ratio.is_some_and(|r| r.is_finite() && r > 0.0 && r < 1.0);
        let has_set = absolute.is_some_and(|s| s.is_finite() && s > 0.0);
        let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
        let both = to == "allLeader" || to == "bothLeader";
        let targets: Vec<bool> = if both {
          vec![false, true]
        } else {
          vec![to != "selfLeader"]
        };
        for is_foe in targets {
          let side = if is_foe { &mut *foe } else { &mut *self_side };
          let base = side.max_health;
          let next = if has_ratio {
            ((base as f64) * ratio.unwrap()).floor().max(1.0) as i32
          } else if has_set {
            (absolute.unwrap().trunc() as i32).max(1)
          } else {
            let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
            if delta == 0 {
              continue;
            }
            (base + delta).max(0)
          };
          side.max_health = next;
          side.health = side.health.min(next);
        }
      }
      "emblemCountdown" => {
        let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if delta != 0 {
          let named = op.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
          let is_all = op.get("scope").and_then(|v| v.as_str()) == Some("all");
          let su_eid = match self_unit {
            Some(ActorRef::SelfEmblem(eid)) => Some(*eid),
            _ => None,
          };
            let mut keep = Vec::with_capacity(self_side.emblems.len());
            for mut e in self_side.emblems.iter().cloned() {
              let hit = if let Some(nm) = named {
                e.name == nm
              } else if is_all {
                true
              } else {
                su_eid.is_some_and(|id| e.eid == id)
              };
              if hit {
                if let Some(cur) = e.countdown {
                  let next = cur + delta;
                  e.countdown = Some(next);
                  if next <= 0 {
                    continue;
                  }
                }
              }
              keep.push(e);
            }
            *self_side.emblems_mut() = keep;
        }
      }
      "amuletCountdown" => {
        let delta = op.get("delta").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if delta != 0 {
          if let Some(want_raw) = op.get("name").and_then(|v| v.as_str()).filter(|s| !s.is_empty())
          {
            let want = want_raw.trim();
            let n = op
              .get("count")
              .and_then(|v| v.as_f64())
              .unwrap_or(1.0)
              .max(1.0) as usize;
            let mut pool: Vec<usize> = self_side
              .amulets
              .iter()
              .enumerate()
              .filter(|(_, a)| !a.expired && a.name.as_ref() == want && a.countdown.is_some())
              .map(|(i, _)| i)
              .collect();
            if !pool.is_empty() {
              pool.sort_by(|&a, &b| {
                self_side.amulets[a]
                  .countdown
                  .unwrap_or(0)
                  .cmp(&self_side.amulets[b].countdown.unwrap_or(0))
              });
              let mut remove_idxs = Vec::new();
              let amulets = self_side.amulets_mut();
              for i in pool.into_iter().take(n) {
                if let Some(cur) = amulets[i].countdown {
                  let next = cur + delta;
                  amulets[i].countdown = Some(next);
                  if next <= 0 {
                    remove_idxs.push(i);
                  }
                }
              }
              remove_idxs.sort_unstable_by(|a, b| b.cmp(a));
              for i in remove_idxs {
                let a = amulets.remove(i);
                result.self_deaths.push(a);
              }
            }
          } else {
            let mult = op
              .get("count")
              .and_then(|v| v.as_f64())
              .filter(|f| f.is_finite())
              .map(|f| f as i32)
              .unwrap_or(1);
            let amount = delta * mult;
            if amount != 0 {
              if let Some(ZoneTarget::SelfAmulet(i)) =
                self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe))
              {
                if let Some(cur) = self_side.amulets[i].countdown {
                  let next = cur + amount;
                  let amulets = self_side.amulets_mut();
                  amulets[i].countdown = Some(next);
                  if next <= 0 {
                    let a = amulets.remove(i);
                    result.self_deaths.push(a);
                  }
                }
              }
            }
          }
        }
      }
      _ => {
        // default switch(op.to) 伤害结算
        let amount = op.get("amount").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let count_f = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let distribute = op.get("distribute").and_then(|v| v.as_bool()) == Some(true);
        let to = op.get("to").and_then(|v| v.as_str()).unwrap_or("");
        match to {
          "enemyLeader" => {
            hurt_leader(foe, amount);
          }
          "selfLeader" => {
            hurt_leader(self_side, amount);
          }
          "selfUnit" => {
            if let Some(zt) = self_unit.and_then(|r| actor_to_zone_target(r, self_side, foe)) {
              strike_target(zt, amount, self_side, foe, &mut result.damaged);
            }
          }
          "bothLeader" => {
            hurt_leader(self_side, amount);
            hurt_leader(foe, amount);
          }
          "otherTargetRandom" => {
            let mut pool = Vec::new();
            for (i,u) in self_side.board.iter().enumerate() {
              let z = ZoneTarget::SelfBoard(i);
              if u.health > 0 && !is_same_unit_as_actor(z,self_unit,self_side,foe) { pool.push(z); }
            }
            for (i,u) in foe.board.iter().enumerate() {
              if u.health > 0 {pool.push(ZoneTarget::FoeBoard(i));}
            }
            let r=opts.full.as_mut().and_then(|f|f.rng.as_mut()).map_or(0.,|f|f());
            match (r*(pool.len()+2) as f64) as usize {
              0 => {hurt_leader(foe,amount);}
              1 => {hurt_leader(self_side,amount);}
              n => strike_target(pool[n-2],amount,self_side,foe,&mut result.damaged),
            }
          }
          "distributeHandCount" => {
            let mut hit=Vec::new();
            distribute_damage_side(foe,self_side.hand_count,false,&mut hit);
            result.damaged.extend(hit.into_iter().map(ActorRef::FoeBoard));
          }
          "highestHealthFollowers" => {
            let high=self_side.board.iter().chain(foe.board.iter()).map(|u|u.health).max().unwrap_or(0);
            for i in 0..self_side.board.len() {
              if self_side.board[i].health==high {strike_target(ZoneTarget::SelfBoard(i),amount,self_side,foe,&mut result.damaged);}
            }
            for i in 0..foe.board.len() {
              if foe.board[i].health==high {strike_target(ZoneTarget::FoeBoard(i),amount,self_side,foe,&mut result.damaged);}
            }
          }
          "highestHealthLeaders" => {
            if self_side.max_resource>=7 {
              let high=self_side.health.max(foe.health);
              if self_side.health==high {hurt_leader(self_side,amount);}
              if foe.health==high {hurt_leader(foe,amount);}
            }
          }
          "byGuardHealth" => {
            if let Some(u)=opts.chosen_target.and_then(|i|self_side.board.get(i)).filter(|u|has_grant(u,grant_flags::GUARD)) {
              let hp=u.health;
              let pool:Vec<_>=foe.board.iter().enumerate().filter(|(_,u)|u.health>0).map(|(i,_)|i).collect();
              if !pool.is_empty() {
                let r=opts.full.as_mut().and_then(|f|f.rng.as_mut()).map_or(0.,|f|f());
                let i=pool[((r*pool.len() as f64) as usize).min(pool.len()-1)];
                strike_target(ZoneTarget::FoeBoard(i),hp,self_side,foe,&mut result.damaged);
              }
            }
          }
          "lowestLeader" => {
            let lo = self_side.health.min(foe.health);
            if self_side.health <= lo {
              hurt_leader(self_side, amount);
            }
            if foe.health <= lo {
              hurt_leader(foe, amount);
            }
          }
          "enemyAll" => {
            if distribute {
              let mut hit_uids = Vec::new();
              distribute_damage_side(foe, amount, true, &mut hit_uids);
              for uid in hit_uids {
                result.damaged.push(ActorRef::FoeBoard(uid));
              }
            } else {
              hurt_leader(foe, amount);
              for i in 0..foe.board.len() {
                strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
          }
          "enemyFollowerAll" => {
            if distribute {
              let mut hit_uids = Vec::new();
              distribute_damage_side(foe, amount, false, &mut hit_uids);
              for uid in hit_uids {
                result.damaged.push(ActorRef::FoeBoard(uid));
              }
            } else {
              for i in 0..foe.board.len() {
                strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
          }
          "allFollower" => {
            for i in pool_for_cls_indices(&self_side.board, op, reg) {
              strike_target(ZoneTarget::SelfBoard(i), amount, self_side, foe, &mut result.damaged);
            }
            for i in pool_for_cls_indices(&foe.board, op, reg) {
              strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
            }
          }
          "otherFollowerAll" => {
            for i in 0..self_side.board.len() {
              if !is_same_unit_as_actor(ZoneTarget::SelfBoard(i), self_unit, self_side, foe) {
                strike_target(ZoneTarget::SelfBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
            for i in 0..foe.board.len() {
              if !is_same_unit_as_actor(ZoneTarget::FoeBoard(i), self_unit, self_side, foe) {
                strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
          }
          "enemyAnyChosen" => {
            let is_foe_leader = op
              .get("chosenZone")
              .and_then(|v| v.as_str())
              .map_or_else(
                || {
                  crate::core::effects::pin_zone(
                    "enemyAnyChosen",
                    opts.chosen_target,
                    opts.chosen_zone,
                  ) == Some("foeLeader")
                },
                |z| z == "foeLeader",
              );
            if is_foe_leader {
              hurt_leader(foe, amount);
            } else if let Some(zt) =
              chosen_unit_target(self_side, foe, op, opts.chosen_target, opts.chosen_zone)
            {
              strike_target(zt, amount, self_side, foe, &mut result.damaged);
            } else {
              let alive: Vec<usize> = foe
                .board
                .iter()
                .enumerate()
                .filter(|(_, u)| u.health > 0)
                .map(|(i, _)| i)
                .collect();
              if !alive.is_empty() {
                for i in pick_target_indices(&foe.board, &alive, count_f) {
                  strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
                }
              } else {
                hurt_leader(foe, amount);
              }
            }
          }
          "enemyFollowerChosen" | "boardCardChosen" => {
            if let Some(zt) =
              chosen_unit_target(self_side, foe, op, opts.chosen_target, opts.chosen_zone)
            {
              strike_target(zt, amount, self_side, foe, &mut result.damaged);
              let want = if count_f.is_finite() && count_f > 0.0 {
                count_f.trunc() as usize
              } else {
                1
              };
              let rest = want.saturating_sub(1);
              if rest > 0 {
                let pool: Vec<usize> = foe
                  .board
                  .iter()
                  .enumerate()
                  .filter(|(i, u)| u.health > 0 && ZoneTarget::FoeBoard(*i) != zt)
                  .map(|(i, _)| i)
                  .collect();
                for i in pick_target_indices(&foe.board, &pool, rest as f64) {
                  strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
                }
              }
            } else {
              let alive: Vec<usize> = foe
                .board
                .iter()
                .enumerate()
                .filter(|(_, u)| u.health > 0)
                .map(|(i, _)| i)
                .collect();
              for i in pick_target_indices(&foe.board, &alive, count_f) {
                strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
          }
          "attackTarget" => {
            if let Some(zt) = live_target_zt {
              strike_target(zt, amount, self_side, foe, &mut result.damaged);
            } else if opts.attack_target.is_none() && opts.attack_leader {
              hurt_leader(foe, amount);
            } else {
              let alive: Vec<usize> = foe
                .board
                .iter()
                .enumerate()
                .filter(|(_, u)| u.health > 0)
                .map(|(i, _)| i)
                .collect();
              for i in pick_target_indices(&foe.board, &alive, count_f) {
                strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
              }
            }
          }
          "enemyFollowerRandom" => {
            let alive: Vec<usize> = foe
              .board
              .iter()
              .enumerate()
              .filter(|(_, u)| u.health > 0)
              .map(|(i, _)| i)
              .collect();
            for i in pick_target_indices(&foe.board, &alive, count_f) {
              strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
            }
          }
          "enemyTargetRandom" => {
            let alive: Vec<usize> = foe
              .board
              .iter()
              .enumerate()
              .filter(|(_, u)| u.health > 0)
              .map(|(i, _)| i)
              .collect();
            let want = if count_f.is_finite() && count_f > 0.0 {
              count_f.trunc() as usize
            } else {
              0
            };
            let picked = pick_target_indices(&foe.board, &alive, want as f64);
            for &i in &picked {
              strike_target(ZoneTarget::FoeBoard(i), amount, self_side, foe, &mut result.damaged);
            }
            let rest = want.saturating_sub(picked.len());
            for _ in 0..rest {
              hurt_leader(foe, amount);
            }
          }
          _ => {}
        }
      }
    }
  }

  // 批末统一清场：board (health <= 0) + amulets (destroyed == true)，先只读扫一遍避免无死怪时克隆
  if foe.board.iter().any(|u| u.health <= 0) {
    let fb = foe.board_mut();
    let mut i = 0;
    while i < fb.len() {
      if fb[i].health <= 0 {
        result.foe_deaths.push(fb.remove(i));
      } else {
        i += 1;
      }
    }
  }

  if self_side.board.iter().any(|u| u.health <= 0) {
    let sb = self_side.board_mut();
    let mut i = 0;
    while i < sb.len() {
      if sb[i].health <= 0 {
        result.self_deaths.push(sb.remove(i));
      } else {
        i += 1;
      }
    }
  }

  if foe.amulets.iter().any(|a| a.destroyed) {
    let fa = foe.amulets_mut();
    let mut i = 0;
    while i < fa.len() {
      if fa[i].destroyed {
        result.foe_deaths.push(fa.remove(i));
      } else {
        i += 1;
      }
    }
  }

  if self_side.amulets.iter().any(|a| a.destroyed) {
    let sa = self_side.amulets_mut();
    let mut i = 0;
    while i < sa.len() {
      if sa[i].destroyed {
        result.self_deaths.push(sa.remove(i));
      } else {
        i += 1;
      }
    }
  }

  result
}
