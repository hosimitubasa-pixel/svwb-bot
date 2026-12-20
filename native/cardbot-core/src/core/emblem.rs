use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Emblem, PlayerState};
use serde_json::Value;
use std::collections::HashSet;

pub const DEFAULT_EMBLEM_MAX: usize = 5;

#[derive(Debug, Clone)]
pub struct EmblemGainResult {
  pub gained: bool,
  pub reason: &'static str,
}

#[inline]
pub fn is_permanent(e: &Emblem) -> bool {
  e.countdown.is_none()
}

/// 从纹章定义生成运行时实例（对齐 `src/core/emblem.js` `makeEmblem`）。
pub fn make_emblem(
  def: &Value,
  reg: &CardRegistry,
  eid: u64,
  stacking_override: Option<&str>,
  grant_card_id_override: Option<&str>,
) -> Option<Emblem> {
  let obj = def.as_object()?;
  let name = obj.get("name")?.as_str()?.to_string();
  let countdown = obj
    .get("countdown")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite())
    .map(|f| f as i32);
  let body = obj
    .get("body")
    .and_then(|v| v.as_str())
    .unwrap_or("")
    .to_string();
  let stacking = obj
    .get("stacking")
    .and_then(|v| v.as_str())
    .or(stacking_override)
    .unwrap_or("ignore")
    .to_string();
  let grant_card_id = grant_card_id_override
    .map(|s| s.to_string())
    .or_else(|| {
      obj
        .get("grants")
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|g| g.get("cardId"))
        .and_then(|v| match v {
          Value::String(s) => Some(s.clone()),
          Value::Number(n) => Some(n.to_string()),
          _ => None,
        })
    })
    .or_else(|| {
      reg
        .emblem_by_name(&name)
        .and_then(|d| d.grant_card_id.clone())
    });
  let effects = obj.get("effects").cloned().filter(|v| {
    if v.is_null() {
      return false;
    }
    !reg
      .emblem_by_name(&name)
      .and_then(|d| d.raw_effects.as_ref())
      .is_some_and(|re| re == v)
  });

  Some(Emblem {
    eid,
    name,
    countdown,
    expired: false,
    body,
    stacking,
    grant_card_id,
    unfired: Vec::new(),
    sim_fired: HashSet::new(),
    effects,
  })
}

/// 某一方当前生效的静态规则集合（对齐 `src/core/emblem.js` `emblemStatics`）。
pub fn emblem_statics(side: &PlayerState, reg: &CardRegistry) -> HashSet<String> {
  let mut out = HashSet::new();
  for e in side.emblems.iter() {
    let eff = e
      .effects
      .as_ref()
      .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.as_ref()));
    if let Some(arr) = eff
      .and_then(|x| x.get("statics"))
      .and_then(|v| v.as_array())
    {
      for item in arr {
        if let Some(s) = item.as_str() {
          out.insert(s.to_string());
        }
      }
    }
  }
  out
}

#[inline]
pub fn emblem_static_flags(side: &PlayerState, reg: &CardRegistry) -> u8 {
  let mut flags = 0_u8;
  for e in side.emblems.iter() {
    if let Some(eff) = e.effects.as_ref() {
      if let Some(arr) = eff.get("statics").and_then(|v| v.as_array()) {
        for item in arr {
          match item.as_str() {
            Some("suppressEnhance") => flags |= crate::core::registry::EMBLEM_SUPPRESS_ENHANCE,
            Some("suppressOnPlay") => flags |= crate::core::registry::EMBLEM_SUPPRESS_ON_PLAY,
            _ => {}
          }
        }
      }
    } else if let Some(def) = reg.emblem_by_name(&e.name) {
      flags |= def.static_flags;
    }
  }
  flags
}

#[inline]
pub fn has_emblem_static(side: &PlayerState, key: &str, reg: &CardRegistry) -> bool {
  emblem_statics(side, reg).contains(key)
}

pub const ANA_NAME: &str = "操量的安纳提玛·达斯特迪兹";

/// 获得一个纹章（对齐 `src/core/emblem.js` `gainEmblem`）。
pub fn gain_emblem(
  player: &mut PlayerState,
  def: &Value,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> EmblemGainResult {
  let Some(obj) = def.as_object() else {
    return EmblemGainResult {
      gained: false,
      reason: "no_def",
    };
  };
  let Some(name) = obj.get("name").and_then(|v| v.as_str()) else {
    return EmblemGainResult {
      gained: false,
      reason: "no_def",
    };
  };
  let cap = if ruleset.emblem_max > 0 {
    ruleset.emblem_max
  } else {
    DEFAULT_EMBLEM_MAX
  };
  let stacking = obj
    .get("stacking")
    .and_then(|v| v.as_str())
    .unwrap_or("ignore");

  if let Some(exist) = player.emblems_mut().iter_mut().find(|e| e.name == name) {
    if stacking == "ignore" {
      return EmblemGainResult {
        gained: false,
        reason: "exists",
      };
    }
    if stacking == "replace" {
      exist.countdown = obj
        .get("countdown")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| f as i32);
      if let Some(new_eff) = obj.get("effects").filter(|v| !v.is_null()) {
        exist.effects = Some(new_eff.clone());
      }
      return EmblemGainResult {
        gained: true,
        reason: "replaced",
      };
    }
  }

  if player.emblems.len() >= cap {
    return EmblemGainResult {
      gained: false,
      reason: "full",
    };
  }

  let eid = player.next_eid();
  if let Some(made) = make_emblem(def, reg, eid, Some(stacking), None) {
    if made.name == ANA_NAME {
      crate::core::dynamic::add_counter(player, "anaEmblems", 1);
    }
    player.emblems_mut().push(made);
    EmblemGainResult {
      gained: true,
      reason: "new",
    }
  } else {
    EmblemGainResult {
      gained: false,
      reason: "no_def",
    }
  }
}

/// 按名字主动破坏纹章（对齐 `src/core/emblem.js` `removeEmblem`）。
pub fn remove_emblem(player: &mut PlayerState, name: &str) -> Vec<Emblem> {
  if player.emblems.is_empty() || name.is_empty() {
    return Vec::new();
  }
  if !player.emblems.iter().any(|e| e.name == name) {
    return Vec::new();
  }
  let mut removed = Vec::new();
  let embs = player.emblems_mut();
  let mut i = 0;
  while i < embs.len() {
    if embs[i].name == name {
      removed.push(embs.remove(i));
    } else {
      i += 1;
    }
  }
  removed
}

/// 回合末递减所有带倒计数的纹章，归零摘除并返回（对齐 `src/core/emblem.js` `tickEmblems`）。
pub fn tick_emblems(player: &mut PlayerState) -> Vec<Emblem> {
  if player.emblems.is_empty() {
    return Vec::new();
  }
  if !player.emblems.iter().any(|e| e.countdown.is_some()) {
    return Vec::new();
  }
  let mut expired = Vec::new();
  let embs = player.emblems_mut();
  let mut i = 0;
  while i < embs.len() {
    let Some(cd) = embs[i].countdown else {
      i += 1;
      continue;
    };
    let next = cd - 1;
    if next <= 0 {
      let mut e = embs.remove(i);
      e.countdown = Some(0);
      expired.push(e);
    } else {
      embs[i].countdown = Some(next);
      i += 1;
    }
  }
  expired
}
