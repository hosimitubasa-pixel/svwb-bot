use crate::core::state::{grant_flags, PlayerState, TurnEndHurt, Unit};
use serde_json::Value;

pub const SUPER_EVOLVE_IMMUNE: bool = true;
pub const SUPER_EVOLVE_ATTACK_DAMAGE: bool = true;
pub const LEADER_DAMAGE_UP_MAX: i32 = 20;

#[inline]
pub fn has_grant(u: &Unit, flag: u32) -> bool {
  ((u.grants | u.temp_grants) & flag) != 0
}

/// 有效【守护】：同时持有【潜行】或【威慑】时，自身无法被主动指定，不阻挡攻击也不强制嘲讽。
#[inline]
pub fn is_active_guard(u: &Unit) -> bool {
  has_grant(u, grant_flags::GUARD) && !has_grant(u, grant_flags::STEALTH | grant_flags::WARD)
}

#[inline]
pub fn has_grant_name(u: &Unit, name: &str) -> bool {
  let bit = grant_flags::from_name(name);
  if bit != 0 {
    has_grant(u, bit)
  } else {
    u.extra_grants().iter().any(|g| g == name)
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AttackPolicy {
  pub followers: bool,
  pub leader: bool,
}

#[inline]
pub fn attack_policy_of(u: &Unit) -> AttackPolicy {
  let hard = has_grant(u, grant_flags::CANNOT_ATTACK);
  let followers = !hard && !has_grant(u, grant_flags::CANNOT_HIT_FOLLOWER);
  let leader = !hard && !has_grant(u, grant_flags::CANNOT_HIT_LEADER);
  AttackPolicy { followers, leader }
}

#[inline]
pub fn cannot_attack_at_all(u: &Unit) -> bool {
  let p = attack_policy_of(u);
  !p.followers && !p.leader
}

#[inline]
pub fn turn_end_hurt_of(u: &Unit) -> Option<TurnEndHurt> {
  let h = u.turn_end_hurt()?;
  if h.leader <= 0 && h.unit <= 0 {
    None
  } else {
    Some(h)
  }
}

#[inline]
pub fn leader_damage_up_of(side: &PlayerState) -> i32 {
  if side.damage_up <= 0 {
    0
  } else {
    side.damage_up.min(LEADER_DAMAGE_UP_MAX)
  }
}

pub fn has_last_words_effects(eff: Option<&Value>) -> bool {
  let Some(lw) = eff.and_then(|e| e.get("lastWords")) else {
    return false;
  };
  if let Some(arr) = lw.as_array() {
    return !arr.is_empty();
  }
  let Some(obj) = lw.as_object() else {
    return false;
  };
  obj.values().any(|v| {
    if let Some(arr) = v.as_array() {
      !arr.is_empty()
    } else if let Some(m) = v.as_object() {
      !m.is_empty()
    } else {
      false
    }
  })
}
