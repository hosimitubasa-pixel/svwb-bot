use crate::core::ops::{
  compile_phase_value, is_valid_expanded_op, CompileStats, CompiledOp, PhaseId,
};
use crate::core::state::{
  intern_counter_key, CounterKey, HandCardInput, PlayerInput,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

/// 对齐 `src/core/dynamic.js` 的 `resolveValue` 数值来源说明。
#[derive(Debug, Clone)]
pub enum ValueSpec {
  Fixed(f64),
  Counter {
    counter: String,
    times: f64,
    max: Option<f64>,
    min: Option<f64>,
    from_card: bool,
  },
}

impl ValueSpec {
  pub fn parse(val: &Value) -> Option<Self> {
    if val.is_null() {
      return None;
    }
    if let Some(n) = val.as_f64() {
      return Some(Self::Fixed(if n.is_finite() { n } else { 0.0 }));
    }
    let obj = val.as_object()?;
    if let Some(fixed) = obj.get("fixed").and_then(|v| v.as_f64()) {
      return Some(Self::Fixed(fixed));
    }
    let counter = obj.get("counter").and_then(|v| v.as_str())?;
    let times = obj.get("times").and_then(|v| v.as_f64()).unwrap_or(1.0);
    let max = obj.get("max").and_then(|v| v.as_f64());
    let min = obj.get("min").and_then(|v| v.as_f64());
    let from_card = obj.get("from").and_then(|v| v.as_str()) == Some("card");
    Some(Self::Counter {
      counter: counter.to_string(),
      times,
      max,
      min,
      from_card,
    })
  }

  pub fn resolve(&self, player: &PlayerInput, card: Option<&HandCardInput>) -> f64 {
    match self {
      Self::Fixed(v) => *v,
      Self::Counter {
        counter,
        times,
        max,
        min,
        from_card,
      } => {
        let raw_opt = if *from_card {
          card.and_then(|c| c.counters.get(counter).copied())
        } else {
          player.counters.get(counter).copied()
        };
        let Some(raw) = raw_opt else {
          return 0.0;
        };
        if !raw.is_finite() {
          return 0.0;
        }
        let mut v = raw * *times;
        if let Some(mx) = max {
          if v > *mx {
            v = *mx;
          }
        }
        if let Some(mn) = min {
          if v < *mn {
            v = *mn;
          }
        }
        v
      }
    }
  }
}

pub fn parse_value_specs(arr: Option<&Value>) -> Vec<ValueSpec> {
  let Some(items) = arr.and_then(|v| v.as_array()) else {
    return Vec::new();
  };
  items.iter().filter_map(ValueSpec::parse).collect()
}

pub fn has_spellboost_in_x(x_val: Option<&Value>) -> bool {
  let Some(x_obj) = x_val.and_then(|v| v.as_object()) else {
    return false;
  };
  let Some(per) = x_obj.get("per") else {
    return false;
  };
  // 对齐 JS heuristic.js: `eff.x?.per?.counter === 'spellboost'`
  per.get("counter").and_then(|v| v.as_str()) == Some("spellboost")
}

pub mod phase_bits {
  pub const ON_PLAY: u32 = 1 << 0;
  pub const ON_EVOLVE: u32 = 1 << 1;
  pub const ON_SUPER_EVOLVE: u32 = 1 << 2;
  pub const ACTIVATE: u32 = 1 << 3;
  pub const LAST_WORDS: u32 = 1 << 4;
  pub const ON_TURN_END: u32 = 1 << 5;
  pub const ON_TURN_START: u32 = 1 << 6;
  pub const ON_OPPONENT_TURN_END: u32 = 1 << 7;
  pub const ON_ATTACK: u32 = 1 << 8;
  pub const ON_CLASH: u32 = 1 << 9;
  pub const ON_DAMAGED: u32 = 1 << 10;
  pub const ON_UNIT_ENTER: u32 = 1 << 11;
  pub const ON_PLAY_MINION: u32 = 1 << 12;
  pub const ON_OWN_CARD_PLAYED: u32 = 1 << 13;
  pub const ON_SPELL_CAST: u32 = 1 << 14;
  pub const ON_ENHANCE_USE: u32 = 1 << 15;
  pub const ON_ALLY_ACTIVATE: u32 = 1 << 16;
  pub const ON_VANISH: u32 = 1 << 17;
  pub const ON_FUSE: u32 = 1 << 18;
  pub const ON_LEADER_HEAL: u32 = 1 << 19;
  pub const ON_TRANSCEND: u32 = 1 << 20;
  pub const ON_DRAW: u32 = 1 << 21;
  pub const HAND_ACTIVE: u32 = 1 << 22;
}

pub mod zone_bits {
  pub const FOE: u8 = 1;
  pub const FOE_LEADER: u8 = 2;
  pub const OWN: u8 = 4;
}

const CHOSEN_FIELDS_REG: [&str; 8] = [
  "damage",
  "destroy",
  "vanish",
  "buff",
  "grant",
  "grantDeathSummon",
  "transform",
  "setHealth",
];

pub const EMBLEM_SUPPRESS_ENHANCE: u8 = 1;
pub const EMBLEM_SUPPRESS_ON_PLAY: u8 = 2;

pub mod op_flags {
  pub const HAS_SUMMON: u16 = 1 << 0;
  pub const HAS_UNDEAD: u16 = 1 << 1;
  pub const HAS_TO_HAND: u16 = 1 << 2;
  pub const HAS_DRAW: u16 = 1 << 3;
  pub const HAS_DAMAGE_OR_OTHER: u16 = 1 << 4;
  pub const HAS_RANDOM_PICK: u16 = 1 << 5;
  pub const HAS_WHEN: u16 = 1 << 6;
  pub const HAS_CONSUME_GATE: u16 = 1 << 7;
}

fn gate_has_consume(gate: &Value) -> bool {
  let Some(obj) = gate.as_object() else {
    return false;
  };
  if obj.get("consume").and_then(|v| v.as_bool()) == Some(true) {
    return true;
  }
  if let Some(arr) = obj.get("all").and_then(|v| v.as_array()) {
    if arr.iter().any(gate_has_consume) {
      return true;
    }
  }
  if let Some(arr) = obj.get("any").and_then(|v| v.as_array()) {
    if arr.iter().any(gate_has_consume) {
      return true;
    }
  }
  false
}

pub fn compute_op_flags(ops: &[Value]) -> u16 {
  let mut flags = 0_u16;
  for op_val in ops {
    if op_val.get("when").is_some_and(|w| !w.is_null()) {
      flags |= op_flags::HAS_WHEN;
    }
    if op_val.get("pickGroup").is_some_and(|v| !v.is_null()) {
      flags |= op_flags::HAS_RANDOM_PICK;
    }
    if let Some(g) = op_val.get("gate").filter(|g| !g.is_null()) {
      if gate_has_consume(g) {
        flags |= op_flags::HAS_CONSUME_GATE;
      }
    }
    match op_val.get("op").and_then(|v| v.as_str()) {
      Some("summon") | Some("selfCopy") => flags |= op_flags::HAS_SUMMON,
      Some("undeadReturn") => flags |= op_flags::HAS_UNDEAD | op_flags::HAS_DAMAGE_OR_OTHER,
      Some("toHand") | Some("transformHand") => flags |= op_flags::HAS_TO_HAND,
      Some("draw") => {
        flags |= op_flags::HAS_DRAW;
        if op_val.get("gate").is_some_and(|g| !g.is_null()) {
          flags |= op_flags::HAS_DAMAGE_OR_OTHER;
        }
      }
      _ => flags |= op_flags::HAS_DAMAGE_OR_OTHER,
    }
  }
  flags
}

pub mod hand_active_bits {
  pub const ON_EARTH_RITE: u8 = 1 << 0;
  pub const ON_UNIT_ENTER: u8 = 1 << 1;
  pub const ON_EVOLVE: u8 = 1 << 2;
  pub const ON_ALLY_DEATH: u8 = 1 << 3;
  pub const ON_SPELL_CAST: u8 = 1 << 4;
  pub const ON_DRAW: u8 = 1 << 5;
  pub const OTHER: u8 = 1 << 7;

  #[inline]
  pub fn bit_for_phase(phase: &str) -> u8 {
    match phase {
      "onEarthRite" => ON_EARTH_RITE,
      "onUnitEnter" => ON_UNIT_ENTER,
      "onEvolve" => ON_EVOLVE,
      "onAllyDeath" => ON_ALLY_DEATH,
      "onSpellCast" => ON_SPELL_CAST,
      "onDraw" => ON_DRAW,
      _ => OTHER,
    }
  }
}

#[derive(Debug, Clone)]
pub enum CompiledCostMod {
  Fixed(f64),
  Counter {
    key: CounterKey,
    times: f64,
    max: Option<f64>,
    min: Option<f64>,
    from_card: bool,
  },
}

impl CompiledCostMod {
  pub fn from_value_spec(vs: &ValueSpec) -> Self {
    match vs {
      ValueSpec::Fixed(v) => Self::Fixed(*v),
      ValueSpec::Counter {
        counter,
        times,
        max,
        min,
        from_card,
      } => Self::Counter {
        key: intern_counter_key(counter),
        times: *times,
        max: *max,
        min: *min,
        from_card: *from_card,
      },
    }
  }
}

#[derive(Debug, Clone)]
pub struct StaticModeBranch {
  pub always_live: bool,
  pub any_gates: Option<Vec<crate::core::fast_ops::FastGate>>,
}

#[derive(Debug, Clone)]
pub struct StaticModesSpec {
  pub live_indices: Vec<usize>,
  pub branches: Vec<StaticModeBranch>,
  pub board_card_min: Option<usize>,
  pub modes_all_gate: Option<crate::core::fast_ops::FastGate>,
  pub has_complex_all_gate: bool,
  pub enhance_all_modes: bool,
  pub mode_count: usize,
  pub combos: Vec<Vec<usize>>,
}

fn binomial_usize(n: usize, k: usize) -> usize {
  if k > n {
    return 0;
  }
  let mut r = 1_usize;
  for i in 0..k {
    r = r * (n - i) / (i + 1);
  }
  r
}

fn build_combos_vec(list: &[usize], k: usize) -> Vec<Vec<usize>> {
  fn walk(list: &[usize], k: usize, start: usize, acc: &mut Vec<usize>, out: &mut Vec<Vec<usize>>) {
    if acc.len() == k {
      out.push(acc.clone());
      return;
    }
    for i in start..list.len() {
      acc.push(list[i]);
      walk(list, k, i + 1, acc, out);
      acc.pop();
    }
  }
  let mut out = Vec::new();
  let mut acc = Vec::with_capacity(k);
  walk(list, k, 0, &mut acc, &mut out);
  out
}

fn build_static_modes_spec(eff_opt: Option<&Value>) -> Option<StaticModesSpec> {
  let eff = eff_opt?;
  let decl = eff.get("onPlay")?;
  let modes = decl.get("modes")?.as_array()?;
  if modes.len() < 2 {
    return None;
  }
  let live_indices: Vec<usize> = modes
    .iter()
    .enumerate()
    .filter(|(_, m)| {
      let Some(obj) = m.as_object() else {
        return false;
      };
      obj.values().any(|v| {
        if let Some(arr) = v.as_array() {
          !arr.is_empty()
        } else if let Some(inner) = v.as_object() {
          !inner.is_empty()
        } else {
          false
        }
      })
    })
    .map(|(i, _)| i)
    .collect();
  if live_indices.is_empty() {
    return None;
  }
  let branches: Vec<StaticModeBranch> = modes
    .iter()
    .map(|m| {
      let Some(obj) = m.as_object() else {
        return StaticModeBranch {
          always_live: true,
          any_gates: None,
        };
      };
      let mut saw_gate = false;
      let mut any_ok = false;
      for v in obj.values() {
        let Some(list) = v.as_array() else { continue };
        for op in list {
          let Some(op_obj) = op.as_object() else {
            continue;
          };
          if op_obj.get("gate").is_none_or(|g| g.is_null()) {
            any_ok = true;
          } else {
            saw_gate = true;
          }
        }
      }
      StaticModeBranch {
        always_live: !saw_gate || any_ok,
        any_gates: None,
      }
    })
    .collect();
  let board_card_min = decl
    .get("allWhen")
    .and_then(|a| a.get("boardCardMin"))
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite() && *f > 0.0)
    .map(|f| f.ceil() as usize);
  let has_complex_all_gate = decl
    .get("modesAllGate")
    .is_some_and(|v| v.is_object());
  let enhance_all_modes = eff
    .get("enhance")
    .and_then(|eh| eh.get("allModes"))
    .and_then(|v| v.as_bool())
    == Some(true);
  let mode_count = decl
    .get("modeCount")
    .and_then(|v| v.as_u64())
    .unwrap_or(1) as usize;
  let combos = if mode_count > 1
    && mode_count < live_indices.len()
    && binomial_usize(live_indices.len(), mode_count) <= 64
  {
    build_combos_vec(&live_indices, mode_count)
  } else {
    Vec::new()
  };
  Some(StaticModesSpec {
    live_indices,
    branches,
    board_card_min,
    modes_all_gate: None,
    has_complex_all_gate,
    enhance_all_modes,
    mode_count,
    combos,
  })
}

#[derive(Debug, Clone)]
pub struct PreExpandedEntry {
  pub phase: &'static str,
  pub who: &'static str,
  pub ops: Vec<Value>,
  pub flags: u16,
  pub fast: Option<Arc<crate::core::fast_ops::CompiledBatch>>,
}

#[derive(Debug, Clone)]
pub struct EnhanceExpandedEntry {
  pub cost: i32,
  pub ops: Vec<Value>,
  pub flags: u16,
  pub fast: Option<Arc<crate::core::fast_ops::CompiledBatch>>,
}

#[inline]
pub fn zone_bit_of_target(to: Option<&str>) -> u8 {
  match to {
    Some("enemyFollowerChosen") => zone_bits::FOE,
    Some("enemyAnyChosen") => zone_bits::FOE | zone_bits::FOE_LEADER,
    Some("selfFollowerChosen") => zone_bits::OWN,
    Some("boardCardChosen") => zone_bits::FOE | zone_bits::OWN,
    _ => 0,
  }
}

#[inline]
pub fn zones_mask_of_ops(ops: &[Value]) -> u8 {
  let mut mask = 0_u8;
  for op in ops {
    mask |= zone_bit_of_target(op.get("to").and_then(|v| v.as_str()));
  }
  mask
}

pub fn zones_mask_of_decl(decl: Option<&Value>) -> u8 {
  let Some(obj) = decl.and_then(|v| v.as_object()) else {
    return 0;
  };
  let mut mask = 0_u8;
  for f in CHOSEN_FIELDS_REG {
    let Some(val) = obj.get(f) else { continue };
    if let Some(arr) = val.as_array() {
      for d in arr {
        mask |= zone_bit_of_target(d.get("to").and_then(|x| x.as_str()));
      }
    } else if val.is_object() {
      mask |= zone_bit_of_target(val.get("to").and_then(|x| x.as_str()));
    }
  }
  mask
}

pub fn play_chosen_zones_mask_of(eff: &Value) -> u8 {
  let mut mask = zones_mask_of_decl(eff.get("onPlay"));
  mask |= zones_mask_of_decl(eff.get("enhance").and_then(|e| e.get("onPlay")));
  if let Some(modes) = eff
    .get("onPlay")
    .and_then(|p| p.get("modes"))
    .and_then(|m| m.as_array())
  {
    for m in modes {
      mask |= zones_mask_of_decl(Some(m));
    }
  }
  mask
}

/// 在字符串中扫描 `X为<digits>或以上` 与 `(?:X)?为<digits>或以上`（复刻 JS 正则）。
pub fn scan_spellboost_x_threshold(text: &str) -> Option<f64> {
  if text.is_empty() {
    return None;
  }
  let mut has_x_prefix = false;
  let mut idx = 0;
  while let Some(pos) = text[idx..].find("X为") {
    let after = &text[idx + pos + "X为".len()..];
    let digits_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len > 0 && after[digits_len..].starts_with("或以上") {
      has_x_prefix = true;
      break;
    }
    idx += pos + "X为".len();
  }
  if !has_x_prefix {
    return None;
  }

  let mut max_th = 0.0_f64;
  let mut search_idx = 0;
  while let Some(pos) = text[search_idx..].find("为") {
    let abs_pos = search_idx + pos;
    let after = &text[abs_pos + "为".len()..];
    let digits_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits_len > 0 && after[digits_len..].starts_with("或以上") {
      if let Ok(val) = after[..digits_len].parse::<f64>() {
        if val > max_th {
          max_th = val;
        }
      }
    }
    search_idx = abs_pos + "为".len();
  }
  if max_th > 0.0 {
    Some(max_th)
  } else {
    None
  }
}

pub fn persistent_tier_of_effects(eff: &Value) -> u8 {
  let Some(obj) = eff.as_object() else {
    return 0;
  };
  let truthy = |k: &str| obj.get(k).is_some_and(|v| !v.is_null() && *v != Value::Bool(false));
  if truthy("onTurnEnd")
    || truthy("onAllyTurnEnd")
    || truthy("onMyTurnEnd")
    || truthy("onEnemyTurnEnd")
  {
    return 3;
  }
  if truthy("onAttack") || truthy("onAllyAttack") {
    return 2;
  }
  if truthy("lastWords") || truthy("onDeath") || truthy("onAllyDeath") {
    return 1;
  }
  0
}

pub fn extract_only_emblem_names(phase_val: Option<&Value>) -> Option<Vec<String>> {
  let obj = phase_val?.as_object()?;
  let non_null: Vec<&String> = obj
    .iter()
    .filter(|(_, v)| !v.is_null())
    .map(|(k, _)| k)
    .collect();
  if non_null.len() != 1 || non_null[0] != "emblemGain" {
    return None;
  }
  let gains = obj.get("emblemGain")?.as_array()?;
  if gains.is_empty() {
    return None;
  }
  let mut names = Vec::with_capacity(gains.len());
  for g in gains {
    let nm = g.get("name").and_then(|v| v.as_str()).unwrap_or("");
    if nm.is_empty() {
      return None;
    }
    names.push(nm.to_string());
  }
  Some(names)
}

pub fn heal_self_leader_in_effects(eff: &Value) -> bool {
  eff
    .get("heal")
    .and_then(|v| v.as_array())
    .is_some_and(|arr| {
      arr.iter().any(|h| {
        h.as_object()
          .is_some_and(|m| m.get("to").and_then(|v| v.as_str()) == Some("selfLeader"))
      })
    })
}

pub fn emblem_combo_gate_in_effects(eff: &Value) -> Option<i32> {
  let ote = eff.get("onTurnEnd")?;
  if !ote.is_object() && !ote.is_array() {
    return None;
  }
  let mut need: Option<i32> = None;
  fn scan(val: &Value, need: &mut Option<i32>) {
    match val {
      Value::Array(arr) => {
        for v in arr {
          scan(v, need);
        }
      }
      Value::Object(m) => {
        if let Some(g) = m.get("gate").and_then(|v| v.as_object()) {
          if g.get("src").and_then(|v| v.as_str()) == Some("counter")
            && g.get("key").and_then(|v| v.as_str()) == Some("combo")
          {
            if let Some(min_f) = g.get("min").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
              let min_i = min_f as i32;
              *need = Some(need.map_or(min_i, |cur| cur.max(min_i)));
            }
          }
        }
        for v in m.values() {
          scan(v, need);
        }
      }
      _ => {}
    }
  }
  scan(ote, &mut need);
  need
}

fn scan_combo_need_raw(eff: Option<&Value>, keyword_values: &[String]) -> Option<i32> {
  let mut need: Option<i32> = None;
  for kv in keyword_values {
    if let Some(rest) = kv.strip_prefix("连击_") {
      if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()) {
        if let Ok(n) = rest.parse::<i32>() {
          need = Some(need.map_or(n, |cur| cur.max(n)));
        }
      }
    }
  }
  fn walk(val: &Value, need: &mut Option<i32>) {
    match val {
      Value::Array(arr) => {
        for v in arr {
          walk(v, need);
        }
      }
      Value::Object(m) => {
        if let Some(g) = m.get("gate").and_then(|v| v.as_object()) {
          if g.get("src").and_then(|v| v.as_str()) == Some("counter")
            && g.get("key").and_then(|v| v.as_str()) == Some("combo")
          {
            if let Some(min_f) = g.get("min").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
              let min_i = min_f as i32;
              *need = Some(need.map_or(min_i, |cur| cur.max(min_i)));
            }
          }
        }
        for v in m.values() {
          walk(v, need);
        }
      }
      _ => {}
    }
  }
  if let Some(e) = eff {
    walk(e, &mut need);
  }
  need
}

fn compute_combo_need(eff: Option<&Value>, keyword_values: &[String]) -> (Option<i32>, Option<i32>) {
  let raw = scan_combo_need_raw(eff, keyword_values);
  let Some(raw_val) = raw else {
    return (None, None);
  };
  let is_discount = eff
    .and_then(|e| e.get("handActive"))
    .filter(|ha| ha.is_object())
    .is_some_and(|ha| scan_combo_need_raw(Some(ha), keyword_values).is_some());
  if is_discount {
    let on_play_need = scan_combo_need_raw(eff.and_then(|e| e.get("onPlay")), &[])
      .filter(|&v| v != 0);
    (on_play_need, Some(raw_val))
  } else {
    (Some(raw_val), Some(raw_val))
  }
}

fn compute_combo_bonus(eff: Option<&Value>) -> i32 {
  let Some(counters) = eff
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("counter"))
    .and_then(|c| c.as_array())
  else {
    return 0;
  };
  let mut bonus = 0_i32;
  for item in counters {
    if item.get("name").and_then(|v| v.as_str()) == Some("combo") {
      if let Some(amt) = item.get("amount").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) {
        bonus += amt as i32;
      }
    }
  }
  bonus
}

fn leader_heal_weight_of_raw(text: &str, raw_skill_text: &str, eff: Option<&Value>) -> f64 {
  if let Some(heal_arr) = eff.and_then(|e| e.get("heal")).and_then(|h| h.as_array()) {
    if !heal_arr.is_empty() {
      let mut w = 0.0_f64;
      for h in heal_arr {
        if h.get("to").and_then(|v| v.as_str()) != Some("selfLeader") {
          continue;
        }
        if h.get("amount").and_then(|v| v.as_f64()).is_some_and(|a| a.is_finite() && a > 0.0) {
          w += 1.0;
        }
      }
      return w;
    }
  }
  let txt = if !text.is_empty() { text } else { raw_skill_text };
  if txt.is_empty() {
    return 0.0;
  }
  let mut match_idx: Option<usize> = None;
  let mut pos = 0;
  while let Some(found) = txt[pos..].find("回复") {
    let abs = pos + found;
    let after = &txt[abs + "回复".len()..];
    let after2 = after.strip_prefix("自己的").unwrap_or(after);
    if after2.starts_with("主战者") || after2.starts_with("生命值") {
      match_idx = Some(abs);
      break;
    }
    pos = abs + "回复".len();
  }
  let Some(at) = match_idx else {
    return 0.0;
  };
  let before = &txt[..at];
  if let Some(ridx) = before.rfind("<ridx=") {
    if !before[ridx..].contains("</ridx>") {
      return 1.0 / 3.0;
    }
  }
  1.0
}

fn compute_phase_mask(eff: Option<&Value>) -> u32 {
  let Some(obj) = eff.and_then(|v| v.as_object()) else {
    return 0;
  };
  let mut mask = 0_u32;
  let has = |k: &str| obj.get(k).is_some_and(|v| !v.is_null());
  if has("onPlay") { mask |= phase_bits::ON_PLAY; }
  if has("onEvolve") { mask |= phase_bits::ON_EVOLVE; }
  if has("onSuperEvolve") { mask |= phase_bits::ON_SUPER_EVOLVE; }
  if has("activate") { mask |= phase_bits::ACTIVATE; }
  if has("lastWords") { mask |= phase_bits::LAST_WORDS; }
  if has("onTurnEnd") { mask |= phase_bits::ON_TURN_END; }
  if has("onTurnStart") { mask |= phase_bits::ON_TURN_START; }
  if has("onOpponentTurnEnd") { mask |= phase_bits::ON_OPPONENT_TURN_END; }
  if has("onAttack") { mask |= phase_bits::ON_ATTACK; }
  if has("onClash") { mask |= phase_bits::ON_CLASH; }
  if has("onDamaged") { mask |= phase_bits::ON_DAMAGED; }
  if has("onUnitEnter") { mask |= phase_bits::ON_UNIT_ENTER; }
  if has("onPlayMinion") { mask |= phase_bits::ON_PLAY_MINION; }
  if has("onOwnCardPlayed") { mask |= phase_bits::ON_OWN_CARD_PLAYED; }
  if has("onSpellCast") { mask |= phase_bits::ON_SPELL_CAST; }
  if has("onEnhanceUse") { mask |= phase_bits::ON_ENHANCE_USE; }
  if has("onAllyActivate") { mask |= phase_bits::ON_ALLY_ACTIVATE; }
  if has("onVanish") { mask |= phase_bits::ON_VANISH; }
  if has("onFuse") { mask |= phase_bits::ON_FUSE; }
  if has("onLeaderHeal") { mask |= phase_bits::ON_LEADER_HEAL; }
  if has("onTranscend") { mask |= phase_bits::ON_TRANSCEND; }
  if has("onDraw") { mask |= phase_bits::ON_DRAW; }
  if has("handActive") { mask |= phase_bits::HAND_ACTIVE; }
  mask
}

#[derive(Debug, Clone)]
pub struct StaticCard {
  pub idx: u16,
  pub id: u32,
  pub id_str: String,
  pub id_arc: Arc<str>,
  pub name: String,
  pub name_arc: Arc<str>,
  pub enter_key_arc: Arc<str>,
  pub cls: String,
  pub cls_arc: Arc<str>,
  pub card_type: String,
  pub cost: i32,
  pub atk: i32,
  pub life: i32,
  pub tribe: Vec<String>,
  pub tribe_arc: Arc<Vec<String>>,
  pub text: String,
  pub text_arc: Arc<str>,
  pub cost_mods: Vec<ValueSpec>,
  pub has_spellboost_cost: bool,
  pub is_spellboost_x: bool,
  pub x_base: f64,
  pub has_evolve_effect: bool,
  pub persistent_tier: u8,
  pub combo_need: Option<i32>,
  pub combo_need_raw: Option<i32>,
  pub combo_bonus: i32,
  pub leader_heal_weight: f64,
  pub heal_self_leader_effect: bool,
  pub has_on_evolve: bool,
  pub has_on_super_evolve: bool,
  pub on_evolve_only_emblem_names: Option<Vec<String>>,
  pub on_super_evolve_only_emblem_names: Option<Vec<String>>,
  pub on_play_has_draw: bool,
  pub on_activate_has_draw: bool,
  pub text_has_x_damage: bool,
  pub spellboost_x_threshold: Option<f64>,
  pub phase_mask: u32,
  pub self_phase_mask: u32,
  pub play_chosen_zones_mask: u8,
  pub has_modes: bool,
  pub has_fusion: bool,
  pub has_activate: bool,
  pub has_summon_hand_copy: bool,
  pub has_return_hand_to_deck: bool,
  pub has_evolve_replay: bool,
  pub has_accelerate: bool,
  pub has_crystallize: bool,
  pub has_dynamic_cost: bool,
  pub has_dynamic_project: bool,
  pub vanish_on_leave: bool,
  pub has_expire: bool,
  pub static_countdown: Option<i32>,
  pub has_gated_or_deferred_grant: bool,
  pub has_spellboost_counter: bool,
  pub activate_cost: i32,
  pub activate_self_destroy: bool,
  pub super_evolve_replaces_evolve: bool,
  pub has_own_card_played_countdown: bool,
  pub once_per_turn: bool,
  pub activate_zones_mask: u8,
  pub evolve_zones_mask: u8,
  pub super_evolve_zones_mask: u8,
  pub counter_names: HashSet<String>,
  pub raw_effects: Option<Value>,
  pub phases: HashMap<PhaseId, Vec<CompiledOp>>,
  pub pre_expanded: Vec<PreExpandedEntry>,
  pub pre_expanded_modes: Vec<PreExpandedEntry>,
  pub pre_expanded_enhances: Vec<EnhanceExpandedEntry>,
  pub pre_expanded_all_modes: Option<PreExpandedEntry>,
  pub compiled_cost_mods: Vec<CompiledCostMod>,
  pub x_per_mods: Vec<CompiledCostMod>,
  pub compiled_enhance_costs: Vec<i32>,
  pub accelerate_cost: Option<i32>,
  pub crystallize_cost: Option<i32>,
  pub hand_active_phase_mask: u8,
  pub modes_spec: Option<StaticModesSpec>,
}

#[derive(Debug, Clone)]
pub struct EmblemDef {
  pub name: String,
  pub countdown: Option<i32>,
  pub body: String,
  pub grant_card_id: Option<String>,
  pub combo_gate: Option<i32>,
  pub phase_mask: u32,
  pub static_flags: u8,
  pub once_per_turn: bool,
  pub raw_effects: Option<Value>,
  pub phases: HashMap<PhaseId, Vec<CompiledOp>>,
  pub pre_expanded: Vec<PreExpandedEntry>,
}

#[derive(Debug, Clone)]
pub struct CardRegistry {
  pub cards: Vec<StaticCard>,
  pub by_id: HashMap<String, u16>,
  pub patched_ids: HashSet<String>,
  pub emblems: Vec<EmblemDef>,
  pub emblems_by_name: HashMap<String, usize>,
  pub leader_heal_by_name: HashMap<String, f64>,
  pub stats: CompileStats,
}

#[derive(Deserialize)]
struct RawCard {
  id: Value,
  #[serde(default)]
  name: String,
  #[serde(default)]
  cls: String,
  #[serde(rename = "type", default)]
  card_type: String,
  #[serde(default)]
  cost: i32,
  #[serde(default)]
  atk: i32,
  #[serde(default)]
  life: i32,
  #[serde(default)]
  tribe: Vec<String>,
  #[serde(default)]
  text: String,
  #[serde(rename = "rawSkillText", default)]
  raw_skill_text: String,
  #[serde(rename = "keywordValues", default)]
  keyword_values: Vec<String>,
  #[serde(default)]
  effects: Option<Value>,
}

#[derive(Deserialize)]
struct RawEmblemFile {
  #[serde(default)]
  emblems: Vec<RawEmblem>,
}

#[derive(Deserialize)]
struct RawEmblem {
  name: String,
  #[serde(default)]
  countdown: Option<i32>,
  #[serde(default)]
  body: String,
  #[serde(default)]
  grants: Vec<Value>,
  #[serde(default)]
  effects: Option<Value>,
}

fn value_to_id_str(v: &Value) -> Option<(String, u32)> {
  if let Some(n) = v.as_u64() {
    Some((n.to_string(), n as u32))
  } else if let Some(s) = v.as_str() {
    let id = s.parse::<u32>().unwrap_or(0);
    Some((s.to_string(), id))
  } else {
    None
  }
}

fn ensure_obj(v: &mut Value) -> &mut Map<String, Value> {
  if !v.is_object() {
    *v = Value::Object(Map::new());
  }
  v.as_object_mut().expect("object ensured")
}

fn clone_section_obj(base: &Map<String, Value>, key: &str) -> Map<String, Value> {
  base
    .get(key)
    .and_then(|v| v.as_object())
    .cloned()
    .unwrap_or_default()
}

fn clone_section_arr(base: &Map<String, Value>, key: &str) -> Vec<Value> {
  base
    .get(key)
    .and_then(|v| v.as_array())
    .cloned()
    .unwrap_or_default()
}

/// 复刻 `src/core/effects.js` 的 `CARD_EFFECT_PATCH`。
fn apply_card_effect_patch(id_str: &str, effects: Option<Value>) -> (Option<Value>, bool) {
  let has_patch = matches!(
    id_str,
    "10503210"
      | "10614120"
      | "10954120"
      | "10603210"
      | "10704110"
      | "10674110"
      | "10924110"
      | "10974120"
      | "10754120"
      | "10863210"
      | "10711120"
      | "10853310"
      | "10832110"
      | "10773310"
      | "10922310"
      | "10771310"
      | "10962310"
      | "10623310"
      | "10633310"
      | "10923310"
      | "10903210"
  );
  if !has_patch {
    return (effects, false);
  }
  let mut root = effects.unwrap_or_else(|| Value::Object(Map::new()));
  let root_map = ensure_obj(&mut root);
  match id_str {
    "10503210" => {
      root_map.insert(
        "onOwnCardPlayed".to_string(),
        json!({ "countdownDec": [{ "matchPlayedOriginalCost": true }] }),
      );
    }
    "10614120" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let arr = clone_section_arr(&on_play, "toHand")
        .into_iter()
        .map(|mut item| {
          let m = ensure_obj(&mut item);
          m.insert(
            "gate".to_string(),
            json!({ "src": "counter", "key": "evolved", "min": 10 }),
          );
          item
        })
        .collect::<Vec<_>>();
      on_play.insert("toHand".to_string(), Value::Array(arr));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10954120" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let old_modes = clone_section_arr(&on_play, "modes");
      let mut m0 = old_modes
        .first()
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
      m0.insert("damage".to_string(), json!([{ "to": "selfLeader", "amount": 2 }]));
      let mut m1 = old_modes
        .get(1)
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();
      m1.insert(
        "damage".to_string(),
        json!([{ "to": "enemyFollowerAll", "amount": 8 }]),
      );
      on_play.insert(
        "modes".to_string(),
        Value::Array(vec![Value::Object(m0), Value::Object(m1)]),
      );
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10603210" => {
      root_map.insert(
        "onTurnEnd".to_string(),
        json!({ "damage": [{ "to": "allFollower", "amount": 2, "where": { "excludeTribe": "侵蚀者" } }] }),
      );
    }
    "10704110" => {
      let mut on_attack = clone_section_obj(root_map, "onAttack");
      let mut grants = clone_section_arr(&on_attack, "grant");
      grants.push(json!({
        "to": "attackTarget",
        "keyword": "无法攻击随从或主战者",
        "count": 1,
        "requiresUnitTarget": true
      }));
      on_attack.insert("grant".to_string(), Value::Array(grants));
      on_attack.insert(
        "expire".to_string(),
        json!([{ "to": "attackTarget", "mode": "vanish", "at": "ownTurnEnd", "count": 1, "requiresUnitTarget": true }]),
      );
      root_map.insert("onAttack".to_string(), Value::Object(on_attack));
    }
    "10674110" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let mut summon = clone_section_arr(&on_play, "summon");
      summon.push(json!({
        "cardId": "10672110",
        "name": "拙劣的人偶",
        "cost": 5,
        "attack": 2,
        "health": 1,
        "count": 1,
        "keywords": ["入场曲"]
      }));
      on_play.insert("summon".to_string(), Value::Array(summon));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
      root_map.insert(
        "onUnitEnter".to_string(),
        json!({ "allyOther": { "selfEvolve": [{ "to": "entrant", "times": 1, "mode": "normal", "when": { "minCost": 5 } }] } }),
      );
    }
    "10924110" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let summon = clone_section_arr(&on_play, "summon")
        .into_iter()
        .map(|mut item| {
          if item.get("name").and_then(|v| v.as_str()) == Some("令人战栗的海盗旗") {
            let m = ensure_obj(&mut item);
            m.insert("countdown".to_string(), json!(2));
          }
          item
        })
        .collect::<Vec<_>>();
      on_play.insert("summon".to_string(), Value::Array(summon));
      on_play.insert(
        "amuletCountdown".to_string(),
        json!([{ "name": "令人战栗的海盗旗", "delta": -5, "count": 99 }]),
      );
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10974120" => {
      root_map.insert(
        "onUnitEnter".to_string(),
        json!({ "ally": { "destroy": [{ "to": "enemyFollowerRandom", "count": 1, "when": { "tribe": "创造物" } }] } }),
      );
    }
    "10754120" => {
      root_map.insert(
        "onUnitEnter".to_string(),
        json!({
          "ally": {
            "buff": [{ "to": "entrant", "deltaAttack": 1, "deltaHealth": 0, "when": { "tribe": "亡者", "ownTurn": true } }],
            "grant": [
              { "to": "entrant", "keyword": "突进", "count": 1, "when": { "tribe": "亡者", "ownTurn": true } },
              { "to": "entrant", "keyword": "守护", "count": 1, "when": { "tribe": "亡者", "ownTurn": true } }
            ],
            "damage": [{ "to": "enemyLeader", "amount": 1, "when": { "tribe": "亡者", "ownTurn": true } }]
          }
        }),
      );
    }
    "10863210" => {
      let mut on_turn_end = clone_section_obj(root_map, "onTurnEnd");
      let mut heal = clone_section_arr(&on_turn_end, "heal");
      heal.push(json!({ "to": "selfLeader", "amount": 1, "gate": { "src": "boardHas", "evolved": "super" } }));
      on_turn_end.insert("heal".to_string(), Value::Array(heal));
      root_map.insert("onTurnEnd".to_string(), Value::Object(on_turn_end));
    }
    "10711120" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      on_play.insert("returnHandToDeck".to_string(), json!([{ "count": 1 }]));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10853310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      on_play.insert("returnHandToDeck".to_string(), json!([{ "count": 1 }]));
      on_play.insert(
        "draw".to_string(),
        json!([
          { "count": 2, "costDelta": -1, "gate": { "src": "superEvolveUnlocked" } },
          { "count": 2, "gate": { "src": "superEvolveUnlocked", "negate": true } }
        ]),
      );
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10832110" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let mut draw = clone_section_arr(&on_play, "draw");
      draw.push(json!({ "to": "foe", "count": 1 }));
      on_play.insert("draw".to_string(), Value::Array(draw));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10773310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let old_dmg = clone_section_arr(&on_play, "damage");
      let mut dmg = vec![json!({ "to": "enemyFollowerAll", "amountSpec": { "ref": "enterTribeDistinct", "tribe": "创造物" } })];
      dmg.extend(old_dmg);
      on_play.insert("damage".to_string(), Value::Array(dmg));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10922310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      on_play.insert(
        "toHand".to_string(),
        json!([{ "cardId": "10922310", "name": "燃尽之缘", "type": "spell", "cost": 1, "count": 1, "gate": { "src": "cardCostEq", "value": 3 } }]),
      );
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10771310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      on_play.insert(
        "modesAllGate".to_string(),
        json!({ "src": "enterTribeDistinct", "tribe": "创造物", "min": 3 }),
      );
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10962310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      on_play.insert("modesAllGate".to_string(), json!({ "src": "ownCardCost", "min": 6 }));
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
    }
    "10623310" => {
      let mut enhance = clone_section_obj(root_map, "enhance");
      enhance.insert("allModes".to_string(), json!(true));
      root_map.insert("enhance".to_string(), Value::Object(enhance));
    }
    "10633310" => {
      let mut on_play = clone_section_obj(root_map, "onPlay");
      let old_modes = clone_section_arr(&on_play, "modes");
      if let Some(first) = old_modes.first() {
        let mut m0 = first.as_object().cloned().unwrap_or_default();
        let summon = clone_section_arr(&m0, "summon")
          .into_iter()
          .map(|mut s| {
            let sm = ensure_obj(&mut s);
            sm.insert("keywords".to_string(), json!(["突进", "疾驰"]));
            s
          })
          .collect::<Vec<_>>();
        m0.insert("summon".to_string(), Value::Array(summon));
        let mut new_modes = vec![Value::Object(m0)];
        new_modes.extend(old_modes.into_iter().skip(1));
        on_play.insert("modes".to_string(), Value::Array(new_modes));
      }
      root_map.insert("onPlay".to_string(), Value::Object(on_play));
      let mut enhance = clone_section_obj(root_map, "enhance");
      enhance.insert("allModes".to_string(), json!(true));
      root_map.insert("enhance".to_string(), Value::Object(enhance));
    }
    "10923310" => {
      root_map.insert(
        "enhance".to_string(),
        json!({
          "cost": 6,
          "replaceOnPlay": true,
          "onPlay": {
            "damage": [{ "to": "enemyFollowerAll", "amount": 4 }],
            "summon": [{ "cardId": "90021210", "name": "令人战栗的海盗旗", "count": 2, "type": "amulet", "countdown": 7 }]
          }
        }),
      );
    }
    "10903210" => {
      root_map.insert(
        "onTurnEnd".to_string(),
        json!({ "destroy": [{ "to": "selfCard", "gate": { "src": "costCoverage", "from": 1, "to": 8 } }] }),
      );
      let mut lw = clone_section_obj(root_map, "lastWords");
      let buff = clone_section_arr(&lw, "buff")
        .into_iter()
        .map(|mut b| {
          let bm = ensure_obj(&mut b);
          bm.insert("afterUndeadReturn".to_string(), json!(true));
          b
        })
        .collect::<Vec<_>>();
      lw.insert("undeadReturn".to_string(), json!([{ "cost": 99, "count": 4 }]));
      lw.insert("buff".to_string(), Value::Array(buff));
      root_map.insert("lastWords".to_string(), Value::Object(lw));
    }
    _ => {}
  }
  (Some(root), true)
}

fn compile_effects_map(
  eff_val: Option<&Value>,
  stats: &mut CompileStats,
) -> HashMap<PhaseId, Vec<CompiledOp>> {
  let mut phases = HashMap::new();
  let Some(obj) = eff_val.and_then(|v| v.as_object()) else {
    return phases;
  };
  for (k, v) in obj {
    if let Some(pid) = PhaseId::from_top_key(k) {
      let mut ops = Vec::new();
      compile_phase_value(v, &mut ops, stats);
      phases.insert(pid, ops);
    } else {
      match k.as_str() {
        "enhance" | "accelerate" | "crystallize" => {
          let mut tmp = Vec::new();
          compile_phase_value(v, &mut tmp, stats);
        }
        "enhances" => {
          if let Some(arr) = v.as_array() {
            let mut tmp = Vec::new();
            for item in arr {
              compile_phase_value(item, &mut tmp, stats);
            }
          }
        }
        _ => {}
      }
    }
  }
  phases
}

fn phase_has_valid_ops(
  phases: &HashMap<PhaseId, Vec<CompiledOp>>,
  pid: PhaseId,
  on_play_ops: Option<&Vec<CompiledOp>>,
) -> bool {
  let Some(ops) = phases.get(&pid) else {
    return false;
  };
  for op in ops {
    if matches!(op.kind, crate::core::ops::CompiledOpKind::ReplayOnPlay) {
      if let Some(play_ops) = on_play_ops {
        if play_ops.iter().any(is_valid_expanded_op) {
          return true;
        }
      }
    } else if is_valid_expanded_op(op) {
      return true;
    }
  }
  false
}

fn collect_counter_names(val: &Value, found: &mut HashSet<String>) {
  match val {
    Value::Array(arr) => {
      for x in arr {
        collect_counter_names(x, found);
      }
    }
    Value::Object(map) => {
      if let Some(c) = map.get("counter").and_then(|v| v.as_str()) {
        if !c.is_empty() {
          found.insert(c.to_string());
        }
      }
      for v in map.values() {
        collect_counter_names(v, found);
      }
    }
    _ => {}
  }
}

impl CardRegistry {
  pub fn load_from_paths(cards_path: &Path, emblems_path: &Path) -> Result<Self, String> {
    let cards_raw = fs::read_to_string(cards_path)
      .map_err(|e| format!("读取卡库失败 {}: {}", cards_path.display(), e))?;
    let raw_cards: Vec<RawCard> = serde_json::from_str(&cards_raw)
      .map_err(|e| format!("解析卡库 JSON 失败 {}: {}", cards_path.display(), e))?;

    let emblems_raw = fs::read_to_string(emblems_path)
      .map_err(|e| format!("读取纹章库失败 {}: {}", emblems_path.display(), e))?;
    let raw_emblems: RawEmblemFile = serde_json::from_str(&emblems_raw)
      .map_err(|e| format!("解析纹章库 JSON 失败 {}: {}", emblems_path.display(), e))?;

    Self::from_raw(raw_cards, raw_emblems)
  }

  fn from_raw(raw_cards: Vec<RawCard>, raw_emblems: RawEmblemFile) -> Result<Self, String> {
    let mut stats = CompileStats::default();
    let mut cards = Vec::with_capacity(raw_cards.len());
    let mut by_id = HashMap::with_capacity(raw_cards.len());
    let mut patched_ids = HashSet::new();
    let mut leader_heal_by_name = HashMap::new();

    for rc in raw_cards {
      let Some((id_str, id_num)) = value_to_id_str(&rc.id) else {
        continue;
      };
      let (eff_opt, was_patched) = apply_card_effect_patch(&id_str, rc.effects);
      if was_patched {
        patched_ids.insert(id_str.clone());
      }
      let eff_ref = eff_opt.as_ref();
      let cost_mods = parse_value_specs(eff_ref.and_then(|e| e.get("cost")));
      let has_spellboost_cost = cost_mods.iter().any(|s| {
        matches!(s, ValueSpec::Counter { counter, .. } if counter == "spellboost")
      });
      let x_val = eff_ref.and_then(|e| e.get("x"));
      let is_spellboost_x = has_spellboost_in_x(x_val);
      let x_base = x_val
        .and_then(|x| x.get("base"))
        .and_then(|b| b.as_f64())
        .unwrap_or(0.0);

      let phases = compile_effects_map(eff_ref, &mut stats);
      let on_play_ops = phases.get(&PhaseId::OnPlay);
      let has_evolve_effect = phase_has_valid_ops(&phases, PhaseId::OnEvolve, on_play_ops)
        || phase_has_valid_ops(&phases, PhaseId::OnSuperEvolve, on_play_ops);
      let persistent_tier = eff_ref.map_or(0, persistent_tier_of_effects);
      let (combo_need, combo_need_raw) = compute_combo_need(eff_ref, &rc.keyword_values);
      let combo_bonus = compute_combo_bonus(eff_ref);
      let leader_heal_weight = leader_heal_weight_of_raw(&rc.text, &rc.raw_skill_text, eff_ref);
      if !rc.name.is_empty() && !leader_heal_by_name.contains_key(&rc.name) && leader_heal_weight > 0.0 {
        leader_heal_by_name.insert(rc.name.clone(), leader_heal_weight);
      }
      let heal_self_leader_effect = eff_ref.is_some_and(heal_self_leader_in_effects);
      let on_evolve_val = eff_ref.and_then(|e| e.get("onEvolve")).filter(|v| !v.is_null() && **v != Value::Bool(false));
      let on_super_evolve_val = eff_ref.and_then(|e| e.get("onSuperEvolve")).filter(|v| !v.is_null() && **v != Value::Bool(false));
      let has_on_evolve = on_evolve_val.is_some();
      let has_on_super_evolve = on_super_evolve_val.is_some();
      let on_evolve_only_emblem_names = extract_only_emblem_names(on_evolve_val);
      let on_super_evolve_only_emblem_names = extract_only_emblem_names(on_super_evolve_val);
      let on_play_has_draw = eff_ref
        .and_then(|e| e.get("onPlay"))
        .and_then(|p| p.get("draw"))
        .and_then(|d| d.as_array())
        .is_some_and(|a| !a.is_empty());
      let on_activate_has_draw = eff_ref
        .and_then(|e| e.get("activate"))
        .and_then(|a| a.get("onActivate"))
        .and_then(|p| p.get("draw"))
        .and_then(|d| d.as_array())
        .is_some_and(|a| !a.is_empty());
      let text_has_x_damage = rc.text.contains("造成X点伤害");
      let spellboost_x_threshold = scan_spellboost_x_threshold(&rc.text);
      let phase_mask = compute_phase_mask(eff_ref);
      let play_chosen_zones_mask = eff_ref.map_or(0, play_chosen_zones_mask_of);
      let has_modes = eff_ref
        .and_then(|e| e.get("onPlay"))
        .and_then(|p| p.get("modes"))
        .and_then(|m| m.as_array())
        .is_some_and(|a| a.len() >= 2);
      let has_fusion = eff_ref
        .and_then(|e| e.get("fusion"))
        .is_some_and(|v| !v.is_null());
      let has_activate = eff_ref
        .and_then(|e| e.get("activate"))
        .is_some_and(|v| !v.is_null());
      let has_summon_hand_copy = eff_ref
        .and_then(|e| e.get("onPlay"))
        .and_then(|p| p.get("summonHandCopy"))
        .is_some_and(|v| !v.is_null());
      let has_return_hand_to_deck = eff_ref
        .and_then(|e| e.get("onPlay"))
        .and_then(|p| p.get("returnHandToDeck"))
        .is_some_and(|v| !v.is_null());
      let has_evolve_replay = eff_ref.is_some_and(|fx| {
        fx.get("onEvolve")
          .and_then(|s| s.get("replayOnPlay"))
          .and_then(|b| b.as_bool())
          == Some(true)
          || fx
            .get("onSuperEvolve")
            .and_then(|s| s.get("replayOnPlay"))
            .and_then(|b| b.as_bool())
            == Some(true)
      });
      let has_accelerate = eff_ref
        .and_then(|e| e.get("accelerate"))
        .and_then(|a| a.get("cost"))
        .and_then(|c| c.as_f64())
        .is_some_and(|c| c.is_finite());
      let has_crystallize = eff_ref
        .and_then(|e| e.get("crystallize"))
        .and_then(|a| a.get("cost"))
        .and_then(|c| c.as_f64())
        .is_some_and(|c| c.is_finite());
      let has_dynamic_cost = has_accelerate
        || has_crystallize
        || eff_ref.is_some_and(|e| {
          e.get("cost").is_some_and(|v| !v.is_null())
            || e.get("enhance").is_some_and(|v| !v.is_null())
            || e.get("enhances").is_some_and(|v| !v.is_null())
        });
      let has_dynamic_project = eff_ref.is_some_and(|e| {
        e.get("x").is_some_and(|v| !v.is_null())
          || e.get("onPlay")
            .is_some_and(|p| {
              p.get("atk").is_some_and(|v| !v.is_null())
                || p.get("hp").is_some_and(|v| !v.is_null())
            })
      });
      let timing = eff_ref.and_then(|e| e.get("selfTiming"));
      let vanish_on_leave = timing
        .and_then(|t| t.get("vanishOnLeave"))
        .and_then(|v| v.as_bool())
        == Some(true);
      let has_expire = timing
        .and_then(|t| t.get("expire"))
        .is_some_and(|ev| ev.is_object());
      let static_countdown = eff_ref
        .and_then(|e| e.get("countdown"))
        .and_then(|v| v.as_f64())
        .filter(|cd| cd.is_finite() && *cd > 0.0)
        .map(|cd| cd as i32);

      let has_gated_grant = eff_ref
        .and_then(|e| e.get("onPlay"))
        .and_then(|p| p.get("grant"))
        .and_then(|g| g.as_array())
        .is_some_and(|arr| {
          arr.iter().any(|g| {
            g.get("keyword").and_then(|v| v.as_str()).is_some()
              && g.get("gate").is_some_and(|gt| !gt.is_null())
              && g.get("to").and_then(|v| v.as_str()).unwrap_or("selfUnit") == "selfUnit"
          })
        });
      let has_deferred_grant = eff_ref.is_some_and(|e| {
        ["onEvolve", "onSuperEvolve", "onAttack", "onTurnEnd", "lastWords", "onEnhance"]
          .iter()
          .any(|&ph| {
            e.get(ph)
              .and_then(|p| p.get("grant"))
              .and_then(|g| g.as_array())
              .is_some_and(|arr| {
                arr.iter().any(|g| {
                  g.get("keyword").and_then(|v| v.as_str()).is_some()
                    && g.get("to").and_then(|v| v.as_str()).unwrap_or("selfUnit") == "selfUnit"
                })
              })
          })
      });
      let has_gated_or_deferred_grant = has_gated_grant || has_deferred_grant;
      let activate_cost = eff_ref
        .and_then(|e| e.get("activate"))
        .and_then(|a| a.get("cost"))
        .and_then(|v| v.as_f64())
        .unwrap_or(0.0) as i32;
      let activate_self_destroy = eff_ref
        .and_then(|e| e.get("activate"))
        .and_then(|a| a.get("selfDestroy"))
        .and_then(|v| v.as_bool())
        == Some(true);
      let super_evolve_replaces_evolve = eff_ref
        .and_then(|e| e.get("onSuperEvolve"))
        .and_then(|s| s.get("replacesOnEvolve"))
        .and_then(|b| b.as_bool())
        == Some(true);
      let has_own_card_played_countdown = eff_ref
        .and_then(|e| e.get("onOwnCardPlayed"))
        .and_then(|p| p.get("countdownDec"))
        .and_then(|v| v.as_array())
        .is_some_and(|arr| !arr.is_empty());
      let once_per_turn = eff_ref
        .and_then(|e| e.get("oncePerTurn"))
        .and_then(|v| v.as_bool())
        == Some(true);

      let mut counter_names = HashSet::new();
      if let Some(e) = eff_ref {
        collect_counter_names(e, &mut counter_names);
      }
      let has_spellboost_counter = counter_names.contains("spellboost");

      let compiled_cost_mods: Vec<CompiledCostMod> =
        cost_mods.iter().map(CompiledCostMod::from_value_spec).collect();
      let x_per_mods: Vec<CompiledCostMod> = match x_val.and_then(|x| x.get("per")) {
        Some(Value::Array(arr)) => arr
          .iter()
          .filter_map(ValueSpec::parse)
          .map(|vs| CompiledCostMod::from_value_spec(&vs))
          .collect(),
        Some(v @ Value::Object(_)) => ValueSpec::parse(v)
          .map(|vs| vec![CompiledCostMod::from_value_spec(&vs)])
          .unwrap_or_default(),
        _ => Vec::new(),
      };
      let compiled_enhance_costs: Vec<i32> = if let Some(eff) = eff_ref {
        if let Some(arr) = eff
          .get("enhances")
          .and_then(|v| v.as_array())
          .filter(|a| !a.is_empty())
        {
          arr
            .iter()
            .filter_map(|e| {
              e.get("cost")
                .and_then(|v| v.as_f64())
                .filter(|c| c.is_finite() && *c > 0.0)
                .map(|c| c as i32)
            })
            .collect()
        } else if let Some(c) = eff
          .get("enhance")
          .and_then(|e| e.get("cost"))
          .and_then(|v| v.as_f64())
          .filter(|c| c.is_finite() && *c > 0.0)
        {
          vec![c as i32]
        } else {
          Vec::new()
        }
      } else {
        Vec::new()
      };
      let accelerate_cost = eff_ref
        .and_then(|e| e.get("accelerate"))
        .and_then(|a| a.get("cost"))
        .and_then(|c| c.as_f64())
        .filter(|c| c.is_finite())
        .map(|c| c as i32);
      let crystallize_cost = eff_ref
        .and_then(|e| e.get("crystallize"))
        .and_then(|a| a.get("cost"))
        .and_then(|c| c.as_f64())
        .filter(|c| c.is_finite())
        .map(|c| c as i32);
      let hand_active_phase_mask = eff_ref
        .and_then(|e| e.get("handActive"))
        .and_then(|v| v.as_object())
        .map_or(0, |obj| {
          let mut m = 0_u8;
          for k in obj.keys() {
            m |= hand_active_bits::bit_for_phase(k);
          }
          m
        });
      let modes_spec = build_static_modes_spec(eff_ref);

      let idx = u16::try_from(cards.len())
        .map_err(|_| "卡牌数量超出 u16::MAX".to_string())?;
      by_id.insert(id_str.clone(), idx);
      let enter_key_arc: Arc<str> = Arc::from(format!("enter:{}", rc.name));
      cards.push(StaticCard {
        idx,
        id: id_num,
        id_arc: Arc::from(id_str.as_str()),
        id_str,
        name_arc: Arc::from(rc.name.as_str()),
        enter_key_arc,
        name: rc.name,
        cls_arc: Arc::from(rc.cls.as_str()),
        cls: rc.cls,
        card_type: rc.card_type,
        cost: rc.cost,
        atk: rc.atk,
        life: rc.life,
        tribe_arc: Arc::new(rc.tribe.clone()),
        tribe: rc.tribe,
        text_arc: Arc::from(rc.text.as_str()),
        text: rc.text,
        cost_mods,
        has_spellboost_cost,
        is_spellboost_x,
        x_base,
        has_evolve_effect,
        persistent_tier,
        combo_need,
        combo_need_raw,
        combo_bonus,
        leader_heal_weight,
        heal_self_leader_effect,
        has_on_evolve,
        has_on_super_evolve,
        on_evolve_only_emblem_names,
        on_super_evolve_only_emblem_names,
        on_play_has_draw,
        on_activate_has_draw,
        text_has_x_damage,
        spellboost_x_threshold,
        phase_mask,
        self_phase_mask: 0,
        play_chosen_zones_mask,
        has_modes,
        has_fusion,
        has_activate,
        has_summon_hand_copy,
        has_return_hand_to_deck,
        has_evolve_replay,
        has_accelerate,
        has_crystallize,
        has_dynamic_cost,
        has_dynamic_project,
        vanish_on_leave,
        has_expire,
        static_countdown,
        has_gated_or_deferred_grant,
        has_spellboost_counter,
        activate_cost,
        activate_self_destroy,
        super_evolve_replaces_evolve,
        has_own_card_played_countdown,
        once_per_turn,
        activate_zones_mask: 0,
        evolve_zones_mask: 0,
        super_evolve_zones_mask: 0,
        counter_names,
        raw_effects: eff_opt,
        phases,
        pre_expanded: Vec::new(),
        pre_expanded_modes: Vec::new(),
        pre_expanded_enhances: Vec::new(),
        pre_expanded_all_modes: None,
        compiled_cost_mods,
        x_per_mods,
        compiled_enhance_costs,
        accelerate_cost,
        crystallize_cost,
        hand_active_phase_mask,
        modes_spec,
      });
    }

    let mut emblems = Vec::with_capacity(raw_emblems.emblems.len());
    let mut emblems_by_name = HashMap::with_capacity(raw_emblems.emblems.len());
    for re in raw_emblems.emblems {
      let phases = compile_effects_map(re.effects.as_ref(), &mut stats);
      let grant_card_id = re
        .grants
        .first()
        .and_then(|g| g.get("cardId"))
        .and_then(value_to_id_str)
        .map(|(s, _)| s);
      let combo_gate = re.effects.as_ref().and_then(emblem_combo_gate_in_effects);
      let phase_mask = compute_phase_mask(re.effects.as_ref());
      let once_per_turn = re
        .effects
        .as_ref()
        .and_then(|e| e.get("oncePerTurn"))
        .and_then(|v| v.as_bool())
        == Some(true);
      let mut static_flags = 0_u8;
      if let Some(arr) = re
        .effects
        .as_ref()
        .and_then(|e| e.get("statics"))
        .and_then(|v| v.as_array())
      {
        for item in arr {
          match item.as_str() {
            Some("suppressEnhance") => static_flags |= EMBLEM_SUPPRESS_ENHANCE,
            Some("suppressOnPlay") => static_flags |= EMBLEM_SUPPRESS_ON_PLAY,
            _ => {}
          }
        }
      }
      let idx = emblems.len();
      emblems_by_name.insert(re.name.clone(), idx);
      emblems.push(EmblemDef {
        name: re.name,
        countdown: re.countdown,
        body: re.body,
        grant_card_id,
        combo_gate,
        phase_mask,
        static_flags,
        once_per_turn,
        raw_effects: re.effects,
        phases,
        pre_expanded: Vec::new(),
      });
    }

    let mut reg = Self {
      cards,
      by_id,
      patched_ids,
      emblems,
      emblems_by_name,
      leader_heal_by_name,
      stats,
    };

    const PRE_KEYS: &[(&str, &str, u32)] = &[
      ("onPlay", "", phase_bits::ON_PLAY),
      ("onEvolve", "", phase_bits::ON_EVOLVE),
      ("onSuperEvolve", "", phase_bits::ON_SUPER_EVOLVE),
      ("onActivate", "", phase_bits::ACTIVATE),
      ("onDeath", "", phase_bits::LAST_WORDS),
      ("onAttack", "", phase_bits::ON_ATTACK),
      ("onAttack", "allyOther", phase_bits::ON_ATTACK),
      ("onAttack", "ally", phase_bits::ON_ATTACK),
      ("onAttack", "enemy", phase_bits::ON_ATTACK),
      ("onClash", "", phase_bits::ON_CLASH),
      ("onTurnStart", "", phase_bits::ON_TURN_START),
      ("onTurnEnd", "", phase_bits::ON_TURN_END),
      ("onOpponentTurnEnd", "", phase_bits::ON_OPPONENT_TURN_END),
      ("onVanish", "self", phase_bits::ON_VANISH),
      ("onUnitEnter", "allyOther", phase_bits::ON_UNIT_ENTER),
      ("onUnitEnter", "ally", phase_bits::ON_UNIT_ENTER),
      ("onUnitEnter", "enemy", phase_bits::ON_UNIT_ENTER),
      ("onPlayMinion", "allyOther", phase_bits::ON_PLAY_MINION),
      ("onPlayMinion", "ally", phase_bits::ON_PLAY_MINION),
      ("onPlayMinion", "enemy", phase_bits::ON_PLAY_MINION),
      ("onSpellCast", "allyOther", phase_bits::ON_SPELL_CAST),
      ("onSpellCast", "ally", phase_bits::ON_SPELL_CAST),
      ("onSpellCast", "enemy", phase_bits::ON_SPELL_CAST),
      ("onAllyActivate", "allyOther", phase_bits::ON_ALLY_ACTIVATE),
      ("onAllyActivate", "ally", phase_bits::ON_ALLY_ACTIVATE),
      ("onAllyActivate", "enemy", phase_bits::ON_ALLY_ACTIVATE),
      ("onEnhanceUse", "allyOther", phase_bits::ON_ENHANCE_USE),
      ("onEnhanceUse", "ally", phase_bits::ON_ENHANCE_USE),
      ("onEnhanceUse", "enemy", phase_bits::ON_ENHANCE_USE),
      ("onDamaged", "allyOther", phase_bits::ON_DAMAGED),
      ("onDamaged", "ally", phase_bits::ON_DAMAGED),
      ("onDamaged", "enemy", phase_bits::ON_DAMAGED),
      ("onFuse", "allyOther", phase_bits::ON_FUSE),
      ("onFuse", "ally", phase_bits::ON_FUSE),
      ("onFuse", "enemy", phase_bits::ON_FUSE),
      ("onLeaderHeal", "allyOther", phase_bits::ON_LEADER_HEAL),
      ("onLeaderHeal", "ally", phase_bits::ON_LEADER_HEAL),
      ("onLeaderHeal", "enemy", phase_bits::ON_LEADER_HEAL),
    ];

    let build_map = |eff_opt: Option<&Value>, mask: u32| -> Vec<PreExpandedEntry> {
      let mut m = Vec::new();
      if eff_opt.is_none() || mask == 0 {
        return m;
      }
      for &(phase, who, bit) in PRE_KEYS {
        if (mask & bit) == 0 && !(phase == "onEvolve" || phase == "onSuperEvolve") {
          continue;
        }
        let opts = crate::core::effects::ExpandOpts {
          phase: Some(phase),
          who: if who.is_empty() { None } else { Some(who) },
          ..Default::default()
        };
        let ops = crate::core::effects::expand_effects(eff_opt, &opts, &reg);
        if !ops.is_empty() {
          let flags = compute_op_flags(&ops);
          m.push(PreExpandedEntry {
            phase,
            who,
            ops,
            flags,
            fast: None,
          });
        }
      }
      m
    };

    let card_maps: Vec<_> = reg
      .cards
      .iter()
      .map(|c| {
        let base_map = build_map(c.raw_effects.as_ref(), c.phase_mask);
        let modes_map = if let Some(modes_arr) = c
          .raw_effects
          .as_ref()
          .and_then(|e| e.get("onPlay"))
          .and_then(|p| p.get("modes"))
          .and_then(|v| v.as_array())
        {
          let mut mm = Vec::with_capacity(modes_arr.len());
          for mi in 0..modes_arr.len() {
            let opts = crate::core::effects::ExpandOpts {
              phase: Some("onPlay"),
              mode_index: Some(mi),
              ..Default::default()
            };
            let ops = crate::core::effects::expand_effects(c.raw_effects.as_ref(), &opts, &reg);
            let flags = compute_op_flags(&ops);
            mm.push(PreExpandedEntry {
              phase: "onPlay",
              who: "",
              ops,
              flags,
              fast: None,
            });
          }
          mm
        } else {
          Vec::new()
        };
        let all_modes_entry = if let Some(ref ms) = c.modes_spec {
          if ms.live_indices.len() > 1 {
            let opts = crate::core::effects::ExpandOpts {
              phase: Some("onPlay"),
              mode_indexes: Some(ms.live_indices.as_slice()),
              ..Default::default()
            };
            let ops = crate::core::effects::expand_effects(c.raw_effects.as_ref(), &opts, &reg);
            let flags = compute_op_flags(&ops);
            Some(PreExpandedEntry {
              phase: "onPlay",
              who: "",
              ops,
              flags,
              fast: None,
            })
          } else {
            None
          }
        } else {
          None
        };
        let enh_map = if !c.has_modes {
          let mut costs: Vec<i32> = Vec::new();
          if let Some(eff) = c.raw_effects.as_ref() {
            if let Some(ec) = eff.get("enhance").and_then(|e| e.get("cost")).and_then(|v| v.as_f64()) {
              if ec.is_finite() && ec.fract() == 0.0 && ec > 0.0 {
                costs.push(ec as i32);
              }
            }
            if let Some(arr) = eff.get("enhances").and_then(|v| v.as_array()) {
              for item in arr {
                if let Some(ec) = item.get("cost").and_then(|v| v.as_f64()) {
                  if ec.is_finite() && ec.fract() == 0.0 && ec > 0.0 {
                    let ci = ec as i32;
                    if !costs.contains(&ci) {
                      costs.push(ci);
                    }
                  }
                }
              }
            }
          }
          costs
            .into_iter()
            .map(|cost| {
              let opts = crate::core::effects::ExpandOpts {
                phase: Some("onPlay"),
                enhance_paid: Some(cost),
                enhance_bool: true,
                ..Default::default()
              };
              let ops = crate::core::effects::expand_effects(c.raw_effects.as_ref(), &opts, &reg);
              let flags = compute_op_flags(&ops);
              EnhanceExpandedEntry {
                cost,
                ops,
                flags,
                fast: None,
              }
            })
            .collect()
        } else {
          Vec::new()
        };
        (base_map, modes_map, enh_map, all_modes_entry)
      })
      .collect();
    let emb_maps: Vec<_> = reg
      .emblems
      .iter()
      .map(|e| build_map(e.raw_effects.as_ref(), e.phase_mask))
      .collect();
    for (c, (m, mm, em, am)) in reg.cards.iter_mut().zip(card_maps) {
      let mut spm = 0_u32;
      let mut act_z = 0_u8;
      let mut evo_z = 0_u8;
      let mut sevo_z = 0_u8;
      for entry in &m {
        if entry.who.is_empty() {
          match entry.phase {
            "onPlay" => spm |= phase_bits::ON_PLAY,
            "onEvolve" => {
              spm |= phase_bits::ON_EVOLVE;
              evo_z = zones_mask_of_ops(&entry.ops);
            }
            "onSuperEvolve" => {
              spm |= phase_bits::ON_SUPER_EVOLVE;
              sevo_z = zones_mask_of_ops(&entry.ops);
            }
            "onActivate" => {
              spm |= phase_bits::ACTIVATE;
              act_z = zones_mask_of_ops(&entry.ops);
            }
            "onDeath" => spm |= phase_bits::LAST_WORDS,
            "onAttack" => spm |= phase_bits::ON_ATTACK,
            "onClash" => spm |= phase_bits::ON_CLASH,
            "onTurnStart" => spm |= phase_bits::ON_TURN_START,
            "onTurnEnd" => spm |= phase_bits::ON_TURN_END,
            "onDamaged" => spm |= phase_bits::ON_DAMAGED,
            _ => {}
          }
        }
      }
      c.self_phase_mask = spm;
      c.activate_zones_mask = act_z;
      c.evolve_zones_mask = evo_z;
      c.super_evolve_zones_mask = sevo_z;
      c.pre_expanded = m;
      c.pre_expanded_modes = mm;
      c.pre_expanded_enhances = em;
      c.pre_expanded_all_modes = am;
    }
    for (e, m) in reg.emblems.iter_mut().zip(emb_maps) {
      e.pre_expanded = m;
    }

    Ok(reg)
  }

  #[inline]
  pub fn get_by_id(&self, id: &str) -> Option<&StaticCard> {
    self.by_id.get(id).and_then(|&idx| self.cards.get(idx as usize))
  }

  #[inline]
  pub fn emblem_by_name(&self, name: &str) -> Option<&EmblemDef> {
    self.emblems_by_name.get(name).and_then(|&idx| self.emblems.get(idx))
  }

  /// 在静态卡片与纹章加载完成后，二次遍历预编译高频 PreExpanded ops 批次，并返回 `(compiled, total)`。
  pub fn compile_fast_batches(&mut self, ruleset: &crate::core::ruleset::Ruleset) -> (usize, usize) {
    let reg_snap = self.clone();
    let mut compiled = 0_usize;
    let mut total = 0_usize;
    let try_compile = |ops: &[Value]| -> Option<Arc<crate::core::fast_ops::CompiledBatch>> {
      crate::core::fast_ops::compile_fast_batch(ops, &reg_snap, ruleset).map(Arc::new)
    };
    for c in &mut self.cards {
      for e in &mut c.pre_expanded {
        if !e.ops.is_empty() {
          total += 1;
          e.fast = try_compile(&e.ops);
          if e.fast.is_some() {
            compiled += 1;
          }
        }
      }
      for e in &mut c.pre_expanded_modes {
        if !e.ops.is_empty() {
          total += 1;
          e.fast = try_compile(&e.ops);
          if e.fast.is_some() {
            compiled += 1;
          }
        }
      }
      for e in &mut c.pre_expanded_enhances {
        if !e.ops.is_empty() {
          total += 1;
          e.fast = try_compile(&e.ops);
          if e.fast.is_some() {
            compiled += 1;
          }
        }
      }
      if let Some(ref mut am) = c.pre_expanded_all_modes {
        if !am.ops.is_empty() {
          total += 1;
          am.fast = try_compile(&am.ops);
          if am.fast.is_some() {
            compiled += 1;
          }
        }
      }
      let raw_eff = c.raw_effects.clone();
      if let Some(ref mut ms) = c.modes_spec {
        if ms.has_complex_all_gate {
          if let Some(mag) = raw_eff
            .as_ref()
            .and_then(|e| e.get("onPlay"))
            .and_then(|p| p.get("modesAllGate"))
            .filter(|v| v.is_object())
          {
            if let Some(fg) = crate::core::fast_ops::compile_gate_readonly(Some(mag), ruleset) {
              ms.modes_all_gate = Some(fg);
              ms.has_complex_all_gate = false;
            }
          }
        }
        if let Some(modes_arr) = raw_eff
          .as_ref()
          .and_then(|e| e.get("onPlay"))
          .and_then(|p| p.get("modes"))
          .and_then(|v| v.as_array())
        {
          for (bi, br) in ms.branches.iter_mut().enumerate() {
            if br.always_live {
              continue;
            }
            let Some(m_obj) = modes_arr.get(bi).and_then(|v| v.as_object()) else {
              continue;
            };
            let mut gates = Vec::new();
            let mut all_ok = true;
            for v in m_obj.values() {
              let Some(list) = v.as_array() else { continue };
              for op in list {
                let Some(op_obj) = op.as_object() else { continue };
                if let Some(g) = op_obj.get("gate").filter(|g| !g.is_null()) {
                  if let Some(fg) = crate::core::fast_ops::compile_gate_readonly(Some(g), ruleset)
                  {
                    gates.push(fg);
                  } else {
                    all_ok = false;
                    break;
                  }
                }
              }
              if !all_ok {
                break;
              }
            }
            if all_ok {
              br.any_gates = Some(gates);
            }
          }
        }
      }
    }
    for em in &mut self.emblems {
      for e in &mut em.pre_expanded {
        if !e.ops.is_empty() {
          total += 1;
          e.fast = try_compile(&e.ops);
          if e.fast.is_some() {
            compiled += 1;
          }
        }
      }
    }
    (compiled, total)
  }
}
