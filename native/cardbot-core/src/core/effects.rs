use crate::core::fast_ops::CompiledBatch;
use crate::core::registry::{compute_op_flags, CardRegistry, PreExpandedEntry, StaticCard};
use crate::core::state::{Emblem, HandCard, Unit};
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::HashSet;

pub const REPLAY_ON_PLAY_LIMIT: u8 = 2;

#[inline]
pub fn effects_for<'a>(card_id: &str, reg: &'a CardRegistry) -> Option<&'a Value> {
  if card_id.is_empty() {
    return None;
  }
  reg
    .get_by_id(card_id)
    .and_then(|sc| sc.raw_effects.as_ref())
}

#[inline]
pub fn effects_of_card<'a>(card: &'a HandCard, reg: &'a CardRegistry) -> Option<&'a Value> {
  if card.silenced {
    return None;
  }
  if let Some(custom) = card.custom_effects.as_ref() {
    return Some(custom);
  }
  static_card_of(card.card_idx, &card.card_id, reg).and_then(|sc| sc.raw_effects.as_ref())
}

#[inline]
pub fn effects_of_unit<'a>(unit: &'a Unit, reg: &'a CardRegistry) -> Option<&'a Value> {
  if unit.silenced {
    return None;
  }
  if let Some(custom) = unit.custom_effects() {
    return Some(custom);
  }
  static_card_of(unit.card_idx, &unit.card_id, reg).and_then(|sc| sc.raw_effects.as_ref())
}

#[inline]
pub fn effects_of_emblem<'a>(emblem: &'a Emblem, reg: &'a CardRegistry) -> Option<&'a Value> {
  if let Some(eff) = emblem.effects.as_ref() {
    return Some(eff);
  }
  reg
    .emblem_by_name(&emblem.name)
    .and_then(|d| d.raw_effects.as_ref())
}

#[inline]
fn static_card_of<'a>(card_idx: Option<u16>, card_id: &str, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
  if let Some(idx) = card_idx {
    if let Some(sc) = reg.cards.get(idx as usize) {
      return Some(sc);
    }
  }
  if !card_id.is_empty() {
    reg.get_by_id(card_id)
  } else {
    None
  }
}

#[inline]
pub fn find_pre_expanded<'a>(list: &'a [PreExpandedEntry], phase: &str, who: Option<&str>) -> Option<&'a PreExpandedEntry> {
  let who_s = who.unwrap_or("");
  list.iter().find(|e| e.phase == phase && e.who == who_s)
}

#[inline]
pub fn expand_for_unit_cached_fast<'a>(
  unit: &Unit,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
  if unit.silenced || (phase == "onDeath" && unit.no_last_words) {
    return (Cow::Borrowed(&[]), 0, None);
  }
  if let Some(custom) = unit.custom_effects() {
    let v = expand_effects(
      Some(custom),
      &ExpandOpts {
        phase: Some(phase),
        who,
        ..ExpandOpts::default()
      },
      reg,
    );
    let fl = compute_op_flags(&v);
    return (Cow::Owned(v), fl, None);
  }
  if let Some(sc) = static_card_of(unit.card_idx, &unit.card_id, reg) {
    if let Some(e) = find_pre_expanded(&sc.pre_expanded, phase, who) {
      return (Cow::Borrowed(e.ops.as_slice()), e.flags, e.fast.as_deref());
    }
  }
  (Cow::Borrowed(&[]), 0, None)
}

#[inline]
pub fn expand_for_unit_cached_flags<'a>(
  unit: &Unit,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16) {
  let (ops, fl, _) = expand_for_unit_cached_fast(unit, phase, who, reg);
  (ops, fl)
}

#[inline]
pub fn expand_for_unit_cached<'a>(
  unit: &Unit,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> Cow<'a, [Value]> {
  expand_for_unit_cached_flags(unit, phase, who, reg).0
}

#[inline]
pub fn expand_for_card_cached_fast<'a>(
  card: &HandCard,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
  if card.silenced {
    return (Cow::Borrowed(&[]), 0, None);
  }
  if let Some(custom) = card.custom_effects.as_ref() {
    let v = expand_effects(
      Some(custom),
      &ExpandOpts {
        phase: Some(phase),
        who,
        ..ExpandOpts::default()
      },
      reg,
    );
    let fl = compute_op_flags(&v);
    return (Cow::Owned(v), fl, None);
  }
  if let Some(sc) = static_card_of(card.card_idx, &card.card_id, reg) {
    if let Some(e) = find_pre_expanded(&sc.pre_expanded, phase, who) {
      return (Cow::Borrowed(e.ops.as_slice()), e.flags, e.fast.as_deref());
    }
  }
  (Cow::Borrowed(&[]), 0, None)
}

#[inline]
pub fn expand_for_card_cached_flags<'a>(
  card: &HandCard,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16) {
  let (ops, fl, _) = expand_for_card_cached_fast(card, phase, who, reg);
  (ops, fl)
}

#[inline]
pub fn expand_for_card_cached<'a>(
  card: &HandCard,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> Cow<'a, [Value]> {
  expand_for_card_cached_flags(card, phase, who, reg).0
}

#[inline]
pub fn expand_for_idx_cached_fast<'a>(
  card_idx: Option<u16>,
  card_id: &str,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
  if let Some(sc) = static_card_of(card_idx, card_id, reg) {
    if let Some(e) = find_pre_expanded(&sc.pre_expanded, phase, who) {
      return (Cow::Borrowed(e.ops.as_slice()), e.flags, e.fast.as_deref());
    }
  }
  (Cow::Borrowed(&[]), 0, None)
}

#[inline]
pub fn expand_for_idx_cached_flags<'a>(
  card_idx: Option<u16>,
  card_id: &str,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16) {
  let (ops, fl, _) = expand_for_idx_cached_fast(card_idx, card_id, phase, who, reg);
  (ops, fl)
}

#[inline]
pub fn expand_for_idx_cached<'a>(
  card_idx: Option<u16>,
  card_id: &str,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> Cow<'a, [Value]> {
  expand_for_idx_cached_flags(card_idx, card_id, phase, who, reg).0
}

#[inline]
pub fn expand_for_id_cached<'a>(
  card_id: &str,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> Cow<'a, [Value]> {
  expand_for_idx_cached(None, card_id, phase, who, reg)
}

#[inline]
pub fn expand_for_emblem_cached_fast<'a>(
  emblem: &Emblem,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16, Option<&'a CompiledBatch>) {
  if let Some(eff) = emblem.effects.as_ref() {
    let v = expand_effects(
      Some(eff),
      &ExpandOpts {
        phase: Some(phase),
        who,
        ..ExpandOpts::default()
      },
      reg,
    );
    let fl = compute_op_flags(&v);
    return (Cow::Owned(v), fl, None);
  }
  if let Some(ed) = reg.emblem_by_name(&emblem.name) {
    if let Some(e) = find_pre_expanded(&ed.pre_expanded, phase, who) {
      return (Cow::Borrowed(e.ops.as_slice()), e.flags, e.fast.as_deref());
    }
  }
  (Cow::Borrowed(&[]), 0, None)
}

#[inline]
pub fn expand_for_emblem_cached_flags<'a>(
  emblem: &Emblem,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> (Cow<'a, [Value]>, u16) {
  let (ops, fl, _) = expand_for_emblem_cached_fast(emblem, phase, who, reg);
  (ops, fl)
}

#[inline]
pub fn expand_for_emblem_cached<'a>(
  emblem: &Emblem,
  phase: &str,
  who: Option<&str>,
  reg: &'a CardRegistry,
) -> Cow<'a, [Value]> {
  expand_for_emblem_cached_flags(emblem, phase, who, reg).0
}

#[inline]
pub fn evolution_phases_fixed(
  replaces_on_evolve: bool,
  mode: Option<&str>,
) -> ([&'static str; 2], usize) {
  if mode != Some("super") {
    (["onEvolve", ""], 1)
  } else if replaces_on_evolve {
    (["onSuperEvolve", ""], 1)
  } else {
    (["onEvolve", "onSuperEvolve"], 2)
  }
}

pub fn evolution_phases(effects: Option<&Value>, mode: Option<&str>) -> Vec<&'static str> {
  if mode != Some("super") {
    return vec!["onEvolve"];
  }
  let replaces = effects
    .and_then(|e| e.get("onSuperEvolve"))
    .and_then(|s| s.get("replacesOnEvolve"))
    .and_then(|b| b.as_bool())
    == Some(true);
  if replaces {
    vec!["onSuperEvolve"]
  } else {
    vec!["onEvolve", "onSuperEvolve"]
  }
}

#[derive(Debug, Clone, Default)]
pub struct ExpandOpts<'a> {
  pub phase: Option<&'a str>,
  pub who: Option<&'a str>,
  pub chosen_target: Option<usize>,
  pub chosen_zone: Option<&'a str>,
  pub mode_index: Option<usize>,
  pub mode_indexes: Option<&'a [usize]>,
  pub enhance_paid: Option<i32>,
  pub enhance_bool: bool,
  pub draw_cost: Option<i32>,
  pub replay_depth: u8,
}

fn is_damage_target(to: &str) -> bool {
  if matches!(to,"otherTargetRandom"|"distributeHandCount"|"highestHealthFollowers"|"highestHealthLeaders"|"byGuardHealth") {return true;}
  matches!(
    to,
    "enemyLeader"
      | "selfLeader"
      | "bothLeader"
      | "lowestLeader"
      | "enemyFollowerAll"
      | "enemyFollowerRandom"
      | "enemyFollowerChosen"
      | "enemyAnyChosen"
      | "enemyTargetRandom"
      | "allFollower"
      | "otherFollowerAll"
      | "enemyAll"
      | "attackTarget"
      | "boardCardChosen"
      | "selfUnit"
  )
}

fn is_destroy_target(to: &str) -> bool {
  if to=="enemyInjuredAll" {return true;}
  matches!(
    to,
    "enemyFollowerChosen"
      | "enemyFollowerRandom"
      | "selfFollowerChosen"
      | "selfFollowerRandom"
      | "selfCardRandom"
      | "attackTarget"
      | "randomEnemyFollowerExceptAttackTarget"
      | "otherFollowerRandom"
      | "otherFollowerAll"
      | "allFollower"
      | "enemyFollowerAll"
      | "selfFollowerAll"
      | "selfOtherCardAll"
      | "enemyFollowerSameName"
      | "allAmulet"
      | "enemyAmuletAll"
      | "selfAmuletAll"
      | "selfAmuletPick"
      | "boardCardChosen"
      | "entrant"
      | "selfCard"
  )
}

fn is_silence_target(to: &str) -> bool {
  matches!(
    to,
    "enemyFollowerChosen"
      | "selfFollowerChosen"
      | "boardCardChosen"
      | "enemyFollowerAll"
      | "selfFollowerAll"
      | "selfUnit"
  )
}

fn is_leader_damage_up_target(to: &str) -> bool {
  matches!(to, "foeLeader" | "selfLeader")
}

fn is_bounce_target(to: &str) -> bool {
  matches!(
    to,
    "enemyFollowerChosen"
      | "selfFollowerChosen"
      | "selfOtherCardChosen"
      | "enemyFollowerAll"
      | "selfCard"
  )
}

fn is_restore_what(what: &str) -> bool {
  matches!(what, "pp" | "maxPp" | "ep" | "sep")
}

fn is_buff_target(to: &str) -> bool {
  if matches!(to,"enemyFollowerRandomCombo"|"selfFollowerRandomRush") { return true; }
  matches!(
    to,
    "enemyFollowerChosen"
      | "enemyFollowerAll"
      | "selfFollowerChosen"
      | "selfFollowerAll"
      | "selfFollowerRandom"
      | "selfFollowerLeftmost"
      | "otherSelfFollowerAll"
      | "selfUnit"
      | "boardCardChosen"
      | "entrant"
      | "selfDeckFollowerAll"
  )
}

fn is_grant_target(to: &str) -> bool {
  matches!(
    to,
    "selfUnit"
      | "selfFollowerChosen"
      | "selfFollowerAll"
      | "selfFollowerRandom"
      | "selfFollowerLeftmost"
      | "otherSelfFollowerAll"
      | "enemyFollowerChosen"
      | "enemyFollowerAll"
      | "enemyFollowerRandom"
      | "boardCardChosen"
      | "attackTarget"
      | "entrant"
  )
}

fn is_attack_times_target(to: &str) -> bool {
  matches!(
    to,
    "selfUnit"
      | "selfFollowerChosen"
      | "selfFollowerAll"
      | "otherSelfFollowerAll"
      | "enemyFollowerAll"
      | "entrant"
  )
}

fn is_transform_target(to: &str) -> bool {
  matches!(
    to,
    "boardCardChosen"
      | "selfFollowerChosen"
      | "enemyFollowerChosen"
      | "otherFollowerAll"
      | "selfFollowerAll"
  )
}

fn is_heal_target(to: &str) -> bool {
  matches!(to, "selfLeader" | "selfUnit" | "selfFollowerAll" | "selfUnitAndLeaderByRecovery")
}

fn is_leader_max_target(to: &str) -> bool {
  matches!(to, "selfLeader" | "enemyLeader" | "allLeader")
}

fn is_turn_end_target(to: &str) -> bool {
  matches!(
    to,
    "enemyFollowerChosen"
      | "enemyFollowerRandom"
      | "enemyFollowerAll"
      | "boardCardChosen"
      | "selfUnit"
  )
}

fn where_of(spec: Option<&Value>) -> Option<Value> {
  let obj = spec?.as_object()?;
  let mut out = Map::new();
  for k in ["maxAttack", "minAttack", "maxHealth", "minHealth"] {
    if let Some(v) = obj.get(k).and_then(|x| x.as_f64()) {
      if v.is_finite() {
        out.insert(k.to_string(), json!(v));
      }
    }
  }
  if let Some(b) = obj.get("lastWords").and_then(|x| x.as_bool()) {
    out.insert("lastWords".to_string(), json!(b));
  }
  for k in ["tribe", "excludeTribe", "name", "nameIncludes", "keyword"] {
    if let Some(s) = obj.get(k).and_then(|x| x.as_str()) {
      let tr = s.trim();
      if !tr.is_empty() {
        out.insert(k.to_string(), json!(tr));
      }
    }
  }
  if let Some(b) = obj.get("damaged").and_then(|x| x.as_bool()) {
    out.insert("damaged".to_string(), json!(b));
  }
  if out.is_empty() {
    None
  } else {
    Some(Value::Object(out))
  }
}

fn carry_settle_conds(op: &mut Map<String, Value>, src: &Map<String, Value>) {
  if src.get("requiresUnitTarget").and_then(|x| x.as_bool()) == Some(true) {
    op.insert("requiresUnitTarget".to_string(), json!(true));
  }
  if src.get("requiresLeaderTarget").and_then(|x| x.as_bool()) == Some(true) {
    op.insert("requiresLeaderTarget".to_string(), json!(true));
  }
  if src.get("requiresDamagedTarget").and_then(|x| x.as_bool()) == Some(true) {
    op.insert("requiresDamagedTarget".to_string(), json!(true));
  }
  if let Some(n) = src.get("repeat").and_then(|x| x.as_f64()) {
    if n.is_finite() && n > 1.0 && n <= 10.0 {
      op.insert("repeat".to_string(), json!(n));
    }
  }
}

pub(crate) fn pin_zone(
  to: &str,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) -> Option<&'static str> {
  chosen_target?;
  match to {
    "boardCardChosen" => Some(match chosen_zone {
      Some("own") => "own",
      Some("ownAmulet") => "ownAmulet",
      Some("foeAmulet") => "foeAmulet",
      _ => "foe",
    }),
    "enemyAnyChosen" => {
      if chosen_zone == Some("foeLeader") {
        Some("foeLeader")
      } else if chosen_zone.is_none() || chosen_zone == Some("foe") {
        Some("foe")
      } else {
        None
      }
    }
    "enemyFollowerChosen" => {
      if chosen_zone.is_none() || chosen_zone == Some("foe") {
        Some("foe")
      } else {
        None
      }
    }
    "selfFollowerChosen" => {
      if chosen_zone == Some("own") {
        Some("own")
      } else {
        None
      }
    }
    "enemyFollowerSameName" => {
      if chosen_zone == Some("own") {
        None
      } else {
        Some("foe")
      }
    }
    _ => None,
  }
}

fn pin_op(
  op: &mut Map<String, Value>,
  to: &str,
  chosen_target: Option<usize>,
  chosen_zone: Option<&str>,
) {
  if let Some(z) = pin_zone(to, chosen_target, chosen_zone) {
    if let Some(idx) = chosen_target {
      op.insert("chosenTarget".to_string(), json!(idx));
      op.insert("chosenZone".to_string(), json!(z));
    }
  }
}

fn gate_insert(op: &mut Map<String, Value>, src: &Map<String, Value>) {
  if let Some(g) = src.get("gate") {
    if !g.is_null() {
      op.insert("gate".to_string(), g.clone());
    }
  }
}

fn merge_gate(a: Option<&Value>, b: &Value) -> Value {
  match a {
    None | Some(Value::Null) => b.clone(),
    Some(av) => json!({ "all": [av, b] }),
  }
}

fn self_phase_ops(val: &Value) -> Option<Value> {
  let obj = val.as_object()?;
  let mut own = Map::new();
  for (k, v) in obj {
    if matches!(k.as_str(), "ally" | "allyOther" | "enemy") {
      continue;
    }
    own.insert(k.clone(), v.clone());
  }
  if own.is_empty() {
    None
  } else {
    Some(Value::Object(own))
  }
}

fn draw_branch<'a>(val: &'a Value, cost: Option<i32>) -> Option<&'a Value> {
  let obj = val.as_object()?;
  let n = cost?;
  if n <= 0 {
    return None;
  }
  if let Some(mn) = obj.get("minCost").and_then(|v| v.as_f64()) {
    if (n as f64) < mn {
      return None;
    }
  }
  if let Some(mx) = obj.get("maxCost").and_then(|v| v.as_f64()) {
    if (n as f64) > mx {
      return None;
    }
  }
  if n % 2 == 1 {
    obj.get("odd")
  } else {
    obj.get("even")
  }
}

fn mode_indices_picked(mode_count: usize, opts: &ExpandOpts<'_>) -> Vec<usize> {
  if let Some(arr) = opts.mode_indexes {
    if !arr.is_empty() {
      let mut sel: Vec<usize> = arr
        .iter()
        .copied()
        .filter(|&i| i < mode_count)
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
      sel.sort_unstable();
      if !sel.is_empty() {
        return sel;
      }
    }
  }
  let wanted = opts.mode_index.unwrap_or(0);
  vec![if wanted < mode_count { wanted } else { 0 }]
}

fn id_str_from_val(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

fn pick_signature(branches: &[Vec<Value>]) -> String {
  branches
    .iter()
    .map(|bs| {
      bs.iter()
        .map(|o| {
          let op = o.get("op").and_then(|v| v.as_str()).unwrap_or("");
          let to = o.get("to").and_then(|v| v.as_str()).unwrap_or("");
          let amount = o
            .get("amount")
            .map(|v| v.to_string())
            .unwrap_or_default();
          let delta = o
            .get("delta")
            .map(|v| v.to_string())
            .unwrap_or_default();
          let card_id = o
            .get("cardId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
          let name = o.get("name").and_then(|v| v.as_str()).unwrap_or("");
          let count = o
            .get("count")
            .map(|v| v.to_string())
            .unwrap_or_default();
          format!("{}:{}:{}:{}:{}:{}:{}", op, to, amount, delta, card_id, name, count)
        })
        .collect::<Vec<_>>()
        .join(",")
    })
    .collect::<Vec<_>>()
    .join("/")
}

pub fn expand_effects(
  effects: Option<&Value>,
  opts: &ExpandOpts<'_>,
  reg: &CardRegistry,
) -> Vec<Value> {
  let Some(eff) = effects else {
    return Vec::new();
  };
  let Some(eff_obj) = eff.as_object() else {
    return Vec::new();
  };

  let mut ops: Vec<Value> = Vec::new();
  let mut boost_ops: Vec<Value> = Vec::new();
  let mut enhance_all_modes = false;

  if opts.enhance_bool || opts.enhance_paid.is_some_and(|p| p > 0) {
    let paid = opts.enhance_paid.map(|p| p as f64).unwrap_or(f64::INFINITY);
    if let Some(arr) = eff_obj.get("enhances").and_then(|v| v.as_array()) {
      if !arr.is_empty() {
        let mut tiers: Vec<(f64, &Value)> = arr
          .iter()
          .filter_map(|e| {
            let c = e.get("cost")?.as_f64()?;
            if c > 0.0 && c <= paid {
              Some((c, e))
            } else {
              None
            }
          })
          .collect();
        tiers.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
        for (_, t) in tiers {
          if let Some(on_play) = t.get("onPlay").filter(|v| v.is_object()) {
            let sub_eff = json!({ "onPlay": on_play });
            let sub_opts = ExpandOpts {
              chosen_target: opts.chosen_target,
              chosen_zone: opts.chosen_zone,
              ..ExpandOpts::default()
            };
            boost_ops.extend(expand_effects(Some(&sub_eff), &sub_opts, reg));
          }
        }
      }
    } else if opts.phase.is_none() || opts.phase == Some("onPlay") {
      if let Some(enh) = eff_obj.get("enhance").and_then(|v| v.as_object()) {
        let enh_cost = enh.get("cost").and_then(|v| v.as_f64());
        if enh_cost.map_or(true, |c| !c.is_finite() || paid >= c) {
          if enh.get("allModes").and_then(|v| v.as_bool()) == Some(true) {
            enhance_all_modes = true;
          }
          if let Some(boost) = enh.get("onPlay").filter(|v| v.is_object()) {
            let sub_eff = json!({ "onPlay": boost });
            let sub_opts = ExpandOpts {
              chosen_target: opts.chosen_target,
              chosen_zone: opts.chosen_zone,
              ..ExpandOpts::default()
            };
            let expanded_boost = expand_effects(Some(&sub_eff), &sub_opts, reg);
            if enh.get("replaceOnPlay").and_then(|v| v.as_bool()) == Some(true) {
              return expanded_boost;
            }
            boost_ops.extend(expanded_boost);
          }
        }
      }
    }
  }

  let owned_src: Option<Value>;
  let mut src: Option<&Value> = match opts.phase {
    Some("onEvolve") => eff_obj.get("onEvolve"),
    Some("onAttack") => match opts.who {
      Some(w) => eff_obj.get("onAttack").and_then(|v| v.get(w)),
      None => eff_obj.get("onAttack"),
    },
    Some("onActivate") => eff_obj.get("activate").and_then(|v| v.get("onActivate")),
    Some("onAllyActivate") => opts
      .who
      .and_then(|w| eff_obj.get("onAllyActivate").and_then(|v| v.get(w))),
    Some("onDeath") => eff_obj.get("lastWords"),
    Some("onTurnEnd") => eff_obj.get("onTurnEnd"),
    Some("onTurnStart") => eff_obj.get("onTurnStart"),
    Some("onOpponentTurnEnd") => eff_obj.get("onOpponentTurnEnd"),
    Some("onSuperEvolve") => eff_obj.get("onSuperEvolve"),
    Some("onTranscend") => eff_obj.get("onTranscend"),
    Some("onUnitEnter") => opts
      .who
      .and_then(|w| eff_obj.get("onUnitEnter").and_then(|v| v.get(w))),
    Some("onSpellCast") => opts
      .who
      .and_then(|w| eff_obj.get("onSpellCast").and_then(|v| v.get(w))),
    Some("onPlayMinion") => opts
      .who
      .and_then(|w| eff_obj.get("onPlayMinion").and_then(|v| v.get(w))),
    Some("onEnhanceUse") => opts
      .who
      .and_then(|w| eff_obj.get("onEnhanceUse").and_then(|v| v.get(w))),
    Some("onDamaged") => opts
      .who
      .and_then(|w| eff_obj.get("onDamaged").and_then(|v| v.get(w))),
    Some("onVanish") => {
      if opts.who == Some("self") {
        owned_src = eff_obj.get("onVanish").and_then(self_phase_ops);
        owned_src.as_ref()
      } else {
        opts
          .who
          .and_then(|w| eff_obj.get("onVanish").and_then(|v| v.get(w)))
      }
    }
    Some("onClash") => eff_obj.get("onClash"),
    Some("onDraw") => eff_obj
      .get("onDraw")
      .and_then(|v| draw_branch(v, opts.draw_cost)),
    Some("onFuse") => opts
      .who
      .and_then(|w| eff_obj.get("onFuse").and_then(|v| v.get(w))),
    Some("onLeaderHeal") => opts
      .who
      .and_then(|w| eff_obj.get("onLeaderHeal").and_then(|v| v.get(w))),
    _ => eff_obj.get("onPlay"),
  };

  if matches!(opts.phase, Some("onEvolve") | Some("onSuperEvolve")) {
    if src
      .and_then(|s| s.get("replayOnPlay"))
      .and_then(|v| v.as_bool())
      == Some(true)
    {
      src = eff_obj.get("onPlay");
    }
  }

  let Some(src_obj) = src.and_then(|v| v.as_object()) else {
    ops.extend(boost_ops);
    return ops;
  };

  // 1. silence
  if let Some(arr) = src_obj.get("silence").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(to) = s.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_silence_target(to) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("silence"));
      op.insert("to".to_string(), json!(to));
      gate_insert(&mut op, s);
      if let Some(rc) = s.get("count").and_then(|v| v.as_f64()) {
        if rc.is_finite() && rc > 0.0 {
          op.insert("count".to_string(), json!(rc.trunc() as i64));
        }
      }
      carry_settle_conds(&mut op, s);
      if let Some(w) = s.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(seq) = s.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 2. damage
  if let Some(arr) = src_obj.get("damage").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(d) = item.as_object() else { continue };
      let Some(to) = d.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_damage_target(to) {
        continue;
      }
      let amount_spec = d.get("amountSpec").filter(|v| v.is_object());
      let amount = d.get("amount").and_then(|v| v.as_f64());
      if amount_spec.is_none() && !amount.is_some_and(|a| a.is_finite() && a > 0.0) {
        continue;
      }
      let count_spec = d.get("countSpec").filter(|v| v.is_object());
      let count = if count_spec.is_some() {
        0.0
      } else {
        match d.get("count").and_then(|v| v.as_f64()) {
          Some(rc) if rc.is_finite() && rc > 0.0 => rc,
          _ => 1.0,
        }
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("damage"));
      op.insert("to".to_string(), json!(to));
      op.insert(
        "amount".to_string(),
        json!(if amount_spec.is_some() {
          0.0
        } else {
          amount.unwrap_or(0.0)
        }),
      );
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, d);
      if let Some(aspec) = amount_spec {
        op.insert("amountSpec".to_string(), aspec.clone());
      }
      if let Some(cspec) = count_spec {
        op.insert("countSpec".to_string(), cspec.clone());
      }
      if d.get("distribute").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("distribute".to_string(), json!(true));
      }
      carry_settle_conds(&mut op, d);
      if let Some(w) = where_of(d.get("where")) {
        op.insert("where".to_string(), w);
      }
      if d.get("requiresPrevSelfAmulet").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("requiresPrevSelfAmulet".to_string(), json!(true));
      }
      if let Some(w) = d.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(seq) = d.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 3. leaderDamageUp
  if let Some(arr) = src_obj.get("leaderDamageUp").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(u) = item.as_object() else { continue };
      let Some(to) = u.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_leader_damage_up_target(to) {
        continue;
      }
      let Some(amt_f) = u.get("amount").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !amt_f.is_finite() || amt_f.trunc() == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("leaderDamageUp"));
      op.insert("to".to_string(), json!(to));
      op.insert("amount".to_string(), json!(amt_f.trunc() as i64));
      gate_insert(&mut op, u);
      carry_settle_conds(&mut op, u);
      if let Some(w) = u.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(seq) = u.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      ops.push(Value::Object(op));
    }
  }

  // 4. summon
  if let Some(arr) = src_obj.get("summon").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(name) = s.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(count) = s.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let stats_from = if s.get("statsFrom").and_then(|v| v.as_str()) == Some("selfUnit") {
        Some("selfUnit")
      } else {
        None
      };
      let is_amulet = s.get("type").and_then(|v| v.as_str()) == Some("amulet");
      let health = if is_amulet {
        1.0
      } else {
        match s.get("health").and_then(|v| v.as_f64()) {
          Some(h) if h.is_finite() && h > 0.0 => h,
          _ if stats_from.is_some() => 0.0,
          _ => continue,
        }
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("summon"));
      if let Some(cid) = id_str_from_val(s.get("cardId")) {
        op.insert("cardId".to_string(), json!(cid));
      }
      op.insert("name".to_string(), json!(name));
      if is_amulet {
        op.insert("type".to_string(), json!("amulet"));
        if let Some(cd) = s.get("countdown").and_then(|v| v.as_f64()) {
          if cd.is_finite() && cd > 0.0 {
            op.insert("countdown".to_string(), json!(cd));
          }
        }
      }
      op.insert(
        "attack".to_string(),
        json!(s.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert("health".to_string(), json!(health));
      op.insert("count".to_string(), json!(count));
      if let Some(sf) = stats_from {
        op.insert("statsFrom".to_string(), json!(sf));
      }
      if let Some(c) = s.get("cost").and_then(|v| v.as_f64()) {
        if c.is_finite() && c >= 0.0 {
          op.insert("cost".to_string(), json!(c));
        }
      }
      let evolve = match s.get("evolve") {
        Some(Value::String(st)) if st == "super" => Some("super"),
        Some(Value::String(st)) if st == "normal" => Some("normal"),
        Some(Value::Bool(true)) => Some("normal"),
        _ => None,
      };
      if let Some(ev) = evolve {
        op.insert("evolve".to_string(), json!(ev));
        if let Some(eg) = s.get("evolveGate").filter(|v| v.is_object()) {
          op.insert("evolveGate".to_string(), eg.clone());
        }
        if s.get("alsoSelf").and_then(|v| v.as_bool()) == Some(true) {
          op.insert("alsoSelf".to_string(), json!(true));
        }
      }
      if s.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("loseLastWords".to_string(), json!(true));
      }
      op.insert(
        "keywords".to_string(),
        s.get("keywords")
          .filter(|v| v.is_array())
          .cloned()
          .unwrap_or_else(|| json!([])),
      );
      if let Some(tr) = s.get("tribe").and_then(|v| v.as_array()) {
        if !tr.is_empty() {
          op.insert("tribe".to_string(), Value::Array(tr.clone()));
        }
      } else if let Some(sc) = op.get("cardId").and_then(Value::as_str).and_then(|id| reg.get_by_id(id)) {
        // Summon declarations often omit the printed tribe. Both the compiled
        // and interpreted paths must see it before dispatching onUnitEnter.
        if !sc.tribe.is_empty() {
          op.insert("tribe".into(), json!(sc.tribe));
        }
      }
      if s.get("to").and_then(|v| v.as_str()) == Some("foe") {
        op.insert("to".to_string(), json!("foe"));
      }
      if s.get("randomOne").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("randomOne".to_string(), json!(true));
        if let Some(rg) = s.get("randomGroup").and_then(|v| v.as_f64()) {
          if rg.is_finite() {
            op.insert("randomGroup".to_string(), json!(rg));
          }
        }
      }
      gate_insert(&mut op, s);
      ops.push(Value::Object(op));
    }
  }

  // 5. selfCopy
  if let Some(arr) = src_obj.get("selfCopy").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(count) = s.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("selfCopy"));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, s);
      if let Some(da) = s.get("deltaAttack").and_then(|v| v.as_f64()) {
        if da.is_finite() && da.trunc() != 0.0 {
          op.insert("deltaAttack".to_string(), json!(da.trunc() as i64));
        }
      }
      if let Some(dh) = s.get("deltaHealth").and_then(|v| v.as_f64()) {
        if dh.is_finite() && dh.trunc() != 0.0 {
          op.insert("deltaHealth".to_string(), json!(dh.trunc() as i64));
        }
      }
      if s.get("preEvolve").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("preEvolve".to_string(), json!(true));
      }
      ops.push(Value::Object(op));
    }
  }

  // 6. summonDeck
  if let Some(arr) = src_obj.get("summonDeck").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(count) = s.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let Some(max_cost) = s.get("maxCost").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !max_cost.is_finite() || max_cost < 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("summonDeck"));
      op.insert("count".to_string(), json!(count));
      op.insert("maxCost".to_string(), json!(max_cost));
      op.insert(
        "distinct".to_string(),
        json!(s.get("distinct").and_then(|v| v.as_bool()) == Some(true)),
      );
      gate_insert(&mut op, s);
      if let Some(c) = s.get("cls").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("cls".to_string(), json!(c));
      }
      if s.get("evolve").and_then(|v| v.as_str()) == Some("super") {
        op.insert("evolve".to_string(), json!("super"));
      }
      if s.get("fromTop").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("fromTop".to_string(), json!(true));
      }
      ops.push(Value::Object(op));
    }
  }

  // 7. summonHandCopy
  if let Some(arr) = src_obj.get("summonHandCopy").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(count) = s.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("summonHandCopy"));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, s);
      if let Some(w) = s.get("where").and_then(|v| v.as_object()) {
        let mut where_m = Map::new();
        for k in ["maxCost", "minCost"] {
          if let Some(n) = w.get(k).and_then(|v| v.as_f64()) {
            if n.is_finite() {
              where_m.insert(k.to_string(), json!(n));
            }
          }
        }
        for k in ["tribe", "cls"] {
          if let Some(st) = w.get(k).and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            where_m.insert(k.to_string(), json!(st));
          }
        }
        if !where_m.is_empty() {
          op.insert("where".to_string(), Value::Object(where_m));
        }
      }
      ops.push(Value::Object(op));
    }
  }

  // 8. copyFoeHandCard
  if let Some(arr) = src_obj.get("copyFoeHandCard").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      if let Some(from) = s.get("from") {
        if !from.is_null() && from.as_str() != Some("foeHand") {
          continue;
        }
      }
      let count = s.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("copyCard"));
      op.insert("from".to_string(), json!("foeHand"));
      op.insert("to".to_string(), json!("selfHand"));
      op.insert("count".to_string(), json!(count.trunc() as i64));
      gate_insert(&mut op, s);
      carry_settle_conds(&mut op, s);
      ops.push(Value::Object(op));
    }
  }

  // 9. transformHand
  if let Some(arr) = src_obj.get("transformHand").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(into) = s.get("into").and_then(|v| v.as_object()) else {
        continue;
      };
      let from_deck = match into.get("fromDeck").and_then(|v| v.as_str()) {
        Some("foe") => Some("foe"),
        Some("self") => Some("self"),
        _ => None,
      };
      if from_deck.is_none() {
        let name_ok = into
          .get("name")
          .and_then(|v| v.as_str())
          .is_some_and(|x| !x.is_empty());
        let ty_ok = into
          .get("type")
          .and_then(|v| v.as_str())
          .is_some_and(|t| matches!(t, "minion" | "spell" | "amulet"));
        if !name_ok || !ty_ok {
          continue;
        }
      }
      let pick = s.get("pick").and_then(|v| v.as_str()).unwrap_or("all");
      if !matches!(pick, "all" | "random" | "chosen") {
        continue;
      }
      let into_val = if let Some(fd) = from_deck {
        json!({ "fromDeck": fd })
      } else {
        let mut im = Map::new();
        if let Some(cid) = id_str_from_val(into.get("cardId")) {
          im.insert("cardId".to_string(), json!(cid));
        }
        im.insert(
          "name".to_string(),
          json!(into.get("name").and_then(|v| v.as_str()).unwrap_or("")),
        );
        im.insert(
          "type".to_string(),
          json!(into.get("type").and_then(|v| v.as_str()).unwrap_or("")),
        );
        im.insert(
          "cost".to_string(),
          json!(into.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0)),
        );
        im.insert(
          "attack".to_string(),
          json!(into.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0)),
        );
        im.insert(
          "health".to_string(),
          json!(into.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0)),
        );
        im.insert(
          "keywords".to_string(),
          into
            .get("keywords")
            .filter(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| json!([])),
        );
        if let Some(c) = into.get("cls").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
          im.insert("cls".to_string(), json!(c));
        }
        if let Some(tr) = into.get("tribe").and_then(|v| v.as_array()) {
          im.insert("tribe".to_string(), Value::Array(tr.clone()));
        }
        Value::Object(im)
      };

      let mut op = Map::new();
      op.insert("op".to_string(), json!("transformHand"));
      op.insert("pick".to_string(), json!(pick));
      op.insert("into".to_string(), into_val);
      gate_insert(&mut op, s);
      if pick != "all" {
        let count = s.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
        if !count.is_finite() || count <= 0.0 {
          continue;
        }
        op.insert("count".to_string(), json!(count.trunc() as i64));
      }
      if s.get("costZero").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("costZero".to_string(), json!(true));
      }
      if let Some(w) = s.get("where").and_then(|v| v.as_object()) {
        let mut wm = Map::new();
        for k in ["maxCost", "minCost"] {
          if let Some(n) = w.get(k).and_then(|v| v.as_f64()) {
            if n.is_finite() {
              wm.insert(k.to_string(), json!(n));
            }
          }
        }
        for k in ["tribe", "cls"] {
          if let Some(st) = w.get(k).and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            wm.insert(k.to_string(), json!(st));
          }
        }
        if let Some(wt) = w.get("type") {
          if !wt.is_null() {
            let Some(wts) = wt.as_str() else { continue };
            if !matches!(wts, "minion" | "spell" | "amulet") {
              continue;
            }
            wm.insert("type".to_string(), json!(wts));
          }
        }
        if !wm.is_empty() {
          op.insert("where".to_string(), Value::Object(wm));
        }
      }
      carry_settle_conds(&mut op, s);
      ops.push(Value::Object(op));
    }
  }

  // 10. toHand
  if let Some(arr) = src_obj.get("toHand").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(name) = t.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(count) = t.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let Some(ty) = t.get("type").and_then(|v| v.as_str()) else {
        continue;
      };
      if !matches!(ty, "minion" | "spell" | "amulet") {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("toHand"));
      if let Some(cid) = id_str_from_val(t.get("cardId")) {
        op.insert("cardId".to_string(), json!(cid));
      }
      op.insert("name".to_string(), json!(name));
      op.insert("type".to_string(), json!(ty));
      op.insert(
        "cost".to_string(),
        json!(t.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert(
        "attack".to_string(),
        json!(t.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert(
        "health".to_string(),
        json!(t.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert("count".to_string(), json!(count));
      op.insert(
        "keywords".to_string(),
        t.get("keywords")
          .filter(|v| v.is_array())
          .cloned()
          .unwrap_or_else(|| json!([])),
      );
      if let Some(hk) = t.get("handKeyword").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("handKeyword".to_string(), json!(hk));
      }
      if t.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("loseLastWords".to_string(), json!(true));
      }
      gate_insert(&mut op, t);
      ops.push(Value::Object(op));
    }
  }

  // 11. deckAdd
  if let Some(arr) = src_obj.get("deckAdd").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(name) = t.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(count) = t.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let Some(ty) = t.get("type").and_then(|v| v.as_str()) else {
        continue;
      };
      if !matches!(ty, "minion" | "spell" | "amulet") {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("deckAdd"));
      if let Some(cid) = id_str_from_val(t.get("cardId")) {
        op.insert("cardId".to_string(), json!(cid));
      }
      op.insert("name".to_string(), json!(name));
      op.insert("type".to_string(), json!(ty));
      op.insert(
        "cost".to_string(),
        json!(t.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert(
        "attack".to_string(),
        json!(t.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert(
        "health".to_string(),
        json!(t.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert("count".to_string(), json!(count));
      op.insert(
        "keywords".to_string(),
        t.get("keywords")
          .filter(|v| v.is_array())
          .cloned()
          .unwrap_or_else(|| json!([])),
      );
      gate_insert(&mut op, t);
      ops.push(Value::Object(op));
    }
  }

  // 12. fromDestroyed
  if let Some(arr) = src_obj.get("fromDestroyed").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(count) = t.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("fromDestroyed"));
      op.insert("count".to_string(), json!(count));
      if let Some(tr) = t.get("tribe").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("tribe".to_string(), json!(tr));
      }
      gate_insert(&mut op, t);
      ops.push(Value::Object(op));
    }
  }

  // 13. undeadReturn
  if let Some(arr) = src_obj.get("undeadReturn").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(count) = t.get("count").and_then(|v| v.as_f64()) else {
        continue;
      };
      let Some(cost) = t.get("cost").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !count.is_finite() || count <= 0.0 || !cost.is_finite() || cost < 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("undeadReturn"));
      op.insert("count".to_string(), json!(count));
      op.insert("cost".to_string(), json!(cost));
      gate_insert(&mut op, t);
      ops.push(Value::Object(op));
    }
  }

  // 14. summonAmuletByRoster
  if let Some(arr) = src_obj.get("summonAmuletByRoster").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let count = t.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0);
      let pick_count = t.get("pickCount").and_then(|v| v.as_f64()).unwrap_or(1.0);
      if !count.is_finite() || count <= 0.0 || !pick_count.is_finite() || pick_count <= 0.0 {
        continue;
      }
      let cost_max_val = t.get("costMax");
      let cost_max = cost_max_val.and_then(|v| v.as_f64());
      if cost_max_val.is_some() && !cost_max.is_some_and(|c| c.is_finite() && c >= 0.0) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("summonAmuletByRoster"));
      op.insert("count".to_string(), json!(count));
      op.insert("pickCount".to_string(), json!(pick_count));
      if let Some(cm) = cost_max {
        op.insert("costMax".to_string(), json!(cm));
      }
      if t.get("pickMode").and_then(|v| v.as_str()) == Some("maxCost") {
        op.insert("pickMode".to_string(), json!("maxCost"));
      }
      if let Some(kw) = t.get("keyword").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("keyword".to_string(), json!(kw));
      }
      gate_insert(&mut op, t);
      ops.push(Value::Object(op));
    }
  }

  // 15. selfEvolve
  if let Some(arr) = src_obj.get("selfEvolve").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(e) = item.as_object() else { continue };
      let Some(times) = e.get("times").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !times.is_finite() || times <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("selfEvolve"));
      op.insert("times".to_string(), json!(times));
      op.insert(
        "mode".to_string(),
        json!(if e.get("mode").and_then(|v| v.as_str()) == Some("super") {
          "super"
        } else {
          "normal"
        }),
      );
      if let Some(to) = e.get("to").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("to".to_string(), json!(to));
      }
      gate_insert(&mut op, e);
      if let Some(w) = e.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if e.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("excludeSelf".to_string(), json!(true));
      }
      if e.get("unevolvedOnly").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("unevolvedOnly".to_string(), json!(true));
      }
      if let Some(w) = where_of(e.get("where")) {
        op.insert("where".to_string(), w);
      }
      if let Some(da) = e.get("deltaAttack").and_then(|v| v.as_f64()).filter(|x| x.is_finite() && *x != 0.0) {
        op.insert("deltaAttack".to_string(), json!(da));
      }
      if let Some(dh) = e.get("deltaHealth").and_then(|v| v.as_f64()).filter(|x| x.is_finite() && *x != 0.0) {
        op.insert("deltaHealth".to_string(), json!(dh));
      }
      if e.get("to").and_then(|v| v.as_str()) == Some("selfFollowerChosen") {
        pin_op(&mut op, "selfFollowerChosen", opts.chosen_target, opts.chosen_zone);
      }
      ops.push(Value::Object(op));
    }
  }

  // 16. evolveBoard
  if let Some(arr) = src_obj.get("evolveBoard").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(e) = item.as_object() else { continue };
      let all = e.get("all").and_then(|v| v.as_bool()) == Some(true);
      let count = e.get("count").and_then(|v| v.as_f64());
      if !all && !count.is_some_and(|c| c.is_finite() && c > 0.0) {
        continue;
      }
      let to = e
        .get("to")
        .and_then(|v| v.as_str())
        .filter(|x| !x.is_empty())
        .unwrap_or("selfBoardUnevolved");
      let mut op = Map::new();
      op.insert("op".to_string(), json!("evolveBoard"));
      op.insert("to".to_string(), json!(to));
      op.insert(
        "mode".to_string(),
        json!(if e.get("mode").and_then(|v| v.as_str()) == Some("super") {
          "super"
        } else {
          "normal"
        }),
      );
      if all {
        op.insert("all".to_string(), json!(true));
      } else if let Some(c) = count {
        op.insert("count".to_string(), json!(c.trunc() as i64));
      }
      if e.get("alsoSelf").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("alsoSelf".to_string(), json!(true));
      }
      gate_insert(&mut op, e);
      ops.push(Value::Object(op));
    }
  }

  // 17. pending emblemRemove
  let mut pending_emblem_remove: Vec<Value> = Vec::new();
  if let Some(arr) = src_obj.get("emblemRemove").and_then(|v| v.as_array()) {
    for item in arr {
      let name = if let Some(s) = item.as_str() {
        s.trim()
      } else if let Some(m) = item.as_object() {
        m.get("name")
          .or_else(|| m.get("emblemName"))
          .and_then(|v| v.as_str())
          .map(|s| s.trim())
          .unwrap_or("")
      } else {
        ""
      };
      let is_all = item
        .as_object()
        .and_then(|m| m.get("all"))
        .and_then(|v| v.as_bool())
        == Some(true);
      if name.is_empty() && !is_all {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("emblemRemove"));
      if !name.is_empty() {
        op.insert("emblemName".to_string(), json!(name));
      }
      if is_all {
        op.insert("all".to_string(), json!(true));
      }
      if let Some(m) = item.as_object() {
        if let Some(to) = m.get("to").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
          op.insert("to".to_string(), json!(to));
        }
        gate_insert(&mut op, m);
      }
      pending_emblem_remove.push(Value::Object(op));
    }
  }

  // 18. destroy & vanish
  for (field, via) in [("destroy", None), ("vanish", Some("vanish"))] {
    if let Some(arr) = src_obj.get(field).and_then(|v| v.as_array()) {
      for item in arr {
        let Some(d) = item.as_object() else { continue };
        let Some(to) = d.get("to").and_then(|v| v.as_str()) else {
          continue;
        };
        if !is_destroy_target(to) {
          continue;
        }
        let count = match d.get("count").and_then(|v| v.as_f64()) {
          Some(rc) if rc.is_finite() && rc > 0.0 => rc,
          _ => 1.0,
        };
        let mut op = Map::new();
        op.insert("op".to_string(), json!("destroy"));
        op.insert("to".to_string(), json!(to));
        op.insert("count".to_string(), json!(count));
        gate_insert(&mut op, d);
        if let Some(cs) = d.get("countSpec").filter(|v| v.is_object()) {
          op.insert("countSpec".to_string(), cs.clone());
        }
        if let Some(w) = where_of(d.get("where")) {
          op.insert("where".to_string(), w);
        }
        if d.get("requiresPrevDestroy").and_then(|v| v.as_bool()) == Some(true) {
          op.insert("requiresPrevDestroy".to_string(), json!(true));
        }
        if d.get("selfAmuletFirst").and_then(|v| v.as_bool()) == Some(true) {
          op.insert("selfAmuletFirst".to_string(), json!(true));
        }
        if let Some(z) = d.get("zone").and_then(|v| v.as_str()) {
          if z == "own" || z == "foe" {
            op.insert("zone".to_string(), json!(z));
          }
        }
        if d.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
          op.insert("excludeSelf".to_string(), json!(true));
        }
        if let Some(anc) = d.get("anchor").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
          op.insert("anchor".to_string(), json!(anc));
        }
        if let Some(seq) = d.get("seq").and_then(|v| v.as_f64()) {
          if seq.is_finite() {
            op.insert("seq".to_string(), json!(seq));
          }
        }
        carry_settle_conds(&mut op, d);
        if let Some(v) = via {
          op.insert("via".to_string(), json!(v));
        }
        if d.get("summonCopy").and_then(|v| v.as_bool()) == Some(true) {
          op.insert("summonCopy".to_string(), json!(true));
        }
        pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
        ops.push(Value::Object(op));
      }
    }
  }

  // 19. bounce
  if let Some(arr) = src_obj.get("bounce").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(d) = item.as_object() else { continue };
      let Some(to) = d.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_bounce_target(to) {
        continue;
      }
      let count = match d.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("bounce"));
      op.insert("to".to_string(), json!(to));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, d);
      if let Some(w) = where_of(d.get("where")) {
        op.insert("where".to_string(), w);
      }
      if d.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("excludeSelf".to_string(), json!(true));
      }
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 20. buff
  if let Some(arr) = src_obj.get("buff").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(b) = item.as_object() else { continue };
      let Some(to) = b.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_buff_target(to) {
        continue;
      }
      let atk_spec = b.get("deltaAttackSpec").filter(|v| v.is_object());
      let hp_spec = b.get("deltaHealthSpec").filter(|v| v.is_object());
      let delta_attack = if atk_spec.is_some() {
        0.0
      } else {
        b.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0)
      };
      let delta_health = if hp_spec.is_some() {
        0.0
      } else {
        b.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0)
      };
      if atk_spec.is_none() && hp_spec.is_none() && delta_attack == 0.0 && delta_health == 0.0 {
        continue;
      }
      let count = match b.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert(
        "op".to_string(),
        json!(if to.starts_with("selfDeck") {
          "deckBuff"
        } else {
          "buff"
        }),
      );
      op.insert("to".to_string(), json!(to));
      op.insert("deltaAttack".to_string(), json!(delta_attack));
      op.insert("deltaHealth".to_string(), json!(delta_health));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, b);
      if let Some(w) = b.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(u) = b.get("until").filter(|v| !v.is_null()) {
        op.insert("until".to_string(), u.clone());
      }
      if let Some(seq) = b.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      if let Some(s) = atk_spec {
        op.insert("deltaAttackSpec".to_string(), s.clone());
      }
      if let Some(s) = hp_spec {
        op.insert("deltaHealthSpec".to_string(), s.clone());
      }
      if let Some(w) = where_of(b.get("where")) {
        op.insert("where".to_string(), w);
      }
      if b.get("afterUndeadReturn").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("afterUndeadReturn".to_string(), json!(true));
      }
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 21. handBuff
  if let Some(arr) = src_obj.get("handBuff").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(h) = item.as_object() else { continue };
      let delta_attack = h.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0);
      let delta_health = h.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0);
      if delta_attack == 0.0 && delta_health == 0.0 {
        continue;
      }
      let ty = h
        .get("type")
        .and_then(|v| v.as_str())
        .filter(|x| !x.is_empty())
        .unwrap_or("follower");
      if !matches!(ty, "follower" | "spell" | "amulet") {
        continue;
      }
      let count = match h.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("handBuff"));
      op.insert("deltaAttack".to_string(), json!(delta_attack));
      op.insert("deltaHealth".to_string(), json!(delta_health));
      op.insert("count".to_string(), json!(count));
      op.insert("type".to_string(), json!(ty));
      gate_insert(&mut op, h);
      if let Some(tr) = h.get("tribe").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("tribe".to_string(), json!(tr));
      }
      ops.push(Value::Object(op));
    }
  }

  // 22. removeKeyword
  if let Some(arr) = src_obj.get("removeKeyword").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(r) = item.as_object() else { continue };
      let Some(kw) = r.get("keyword").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(to) = r.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_grant_target(to) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("removeKeyword"));
      op.insert("to".to_string(), json!(to));
      op.insert("keyword".to_string(), json!(kw));
      gate_insert(&mut op, r);
      if let Some(w) = r.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      ops.push(Value::Object(op));
    }
  }

  // 23. setAttack
  if let Some(arr) = src_obj.get("setAttack").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(to) = s.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_buff_target(to) {
        continue;
      }
      let Some(atk) = s.get("attack").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !atk.is_finite() || atk < 0.0 || s.get("attackSpec").is_some_and(|v| v.is_object()) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("setAttack"));
      op.insert("to".to_string(), json!(to));
      op.insert("attack".to_string(), json!(atk));
      gate_insert(&mut op, s);
      ops.push(Value::Object(op));
    }
  }

  // 24. setHealth
  if let Some(arr) = src_obj.get("setHealth").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(s) = item.as_object() else { continue };
      let Some(to) = s.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_buff_target(to) {
        continue;
      }
      let Some(hp) = s.get("health").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !hp.is_finite() || hp < 1.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("setHealth"));
      op.insert("to".to_string(), json!(to));
      op.insert("health".to_string(), json!(hp));
      gate_insert(&mut op, s);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 25. transform
  if let Some(arr) = src_obj.get("transform").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(to) = t.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_transform_target(to) {
        continue;
      }
      let Some(name) = t.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(hp) = t.get("health").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !hp.is_finite() || hp <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("transform"));
      op.insert("to".to_string(), json!(to));
      if let Some(cid) = id_str_from_val(t.get("cardId")) {
        op.insert("cardId".to_string(), json!(cid));
      }
      op.insert("name".to_string(), json!(name));
      op.insert(
        "attack".to_string(),
        json!(t.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0)),
      );
      op.insert("health".to_string(), json!(hp));
      op.insert(
        "keywords".to_string(),
        t.get("keywords")
          .filter(|v| v.is_array())
          .cloned()
          .unwrap_or_else(|| json!([])),
      );
      gate_insert(&mut op, t);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 26. transformRandom
  if let Some(arr) = src_obj.get("transformRandom").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(t) = item.as_object() else { continue };
      let Some(to) = t.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_transform_target(to) {
        continue;
      }
      let deck = if t.get("deck").and_then(|v| v.as_str()) == Some("foe") {
        "foe"
      } else {
        "self"
      };
      let filter = if t.get("filter").and_then(|v| v.as_str()) == Some("minion") {
        Value::String("minion".to_string())
      } else {
        Value::Null
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("transformRandom"));
      op.insert("to".to_string(), json!(to));
      op.insert("deck".to_string(), json!(deck));
      op.insert("filter".to_string(), filter);
      gate_insert(&mut op, t);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 27. grantDeathSummon
  if let Some(arr) = src_obj.get("grantDeathSummon").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(g) = item.as_object() else { continue };
      let to = g.get("to").and_then(|v| v.as_str()).unwrap_or("entrant");
      if !is_grant_target(to) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("grantDeathSummon"));
      op.insert("to".to_string(), json!(to));
      gate_insert(&mut op, g);
      ops.push(Value::Object(op));
    }
  }

  // 28. grant
  if let Some(arr) = src_obj.get("grant").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(g) = item.as_object() else { continue };
      let Some(to) = g.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_grant_target(to) {
        continue;
      }
      let kw = g
        .get("keyword")
        .and_then(|v| v.as_str())
        .map(|s| s.trim())
        .unwrap_or("");
      if kw.is_empty() {
        continue;
      }
      let count_spec = g.get("countSpec").filter(|v| v.is_object());
      let count = match g.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("grant"));
      op.insert("to".to_string(), json!(to));
      op.insert("keyword".to_string(), json!(kw));
      op.insert(
        "count".to_string(),
        json!(if count_spec.is_some() { 0.0 } else { count }),
      );
      gate_insert(&mut op, g);
      if let Some(cs) = count_spec {
        op.insert("countSpec".to_string(), cs.clone());
      }
      if let Some(rl) = g.get("limit").and_then(|v| v.as_f64()) {
        if rl.is_finite() && rl > 0.0 {
          op.insert("limit".to_string(), json!(rl.trunc() as i64));
        }
      }
      if let Some(w) = where_of(g.get("where")) {
        op.insert("where".to_string(), w);
      }
      if let Some(c) = g.get("cls").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("cls".to_string(), json!(c));
      }
      if let Some(u) = g.get("until").filter(|v| !v.is_null()) {
        op.insert("until".to_string(), u.clone());
      }
      if let Some(cid) = id_str_from_val(g.get("cardId")) {
        op.insert("cardId".to_string(), json!(cid));
      }
      if let Some(nm) = g.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("name".to_string(), json!(nm));
      }
      if let Some(w) = g.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(seq) = g.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      carry_settle_conds(&mut op, g);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 29. grantTurnEnd
  if let Some(arr) = src_obj.get("grantTurnEnd").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(x) = item.as_object() else { continue };
      let Some(to) = x.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_turn_end_target(to) {
        continue;
      }
      let leader = x.get("leader").and_then(|v| v.as_f64()).unwrap_or(0.0);
      let unit = x.get("unit").and_then(|v| v.as_f64()).unwrap_or(0.0);
      if leader <= 0.0 && unit <= 0.0 {
        continue;
      }
      let count = match x.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("grantTurnEnd"));
      op.insert("to".to_string(), json!(to));
      op.insert("leader".to_string(), json!(leader));
      op.insert("unit".to_string(), json!(unit));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, x);
      if let Some(cs) = x.get("countSpec").filter(|v| v.is_object()) {
        op.insert("countSpec".to_string(), cs.clone());
      }
      if let Some(w) = where_of(x.get("where")) {
        op.insert("where".to_string(), w);
      }
      if let Some(w) = x.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      carry_settle_conds(&mut op, x);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 30. vanishDeck
  if let Some(arr) = src_obj.get("vanishDeck").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(v) = item.as_object() else { continue };
      let costs: Vec<f64> = v
        .get("costs")
        .and_then(|x| x.as_array())
        .map(|a| {
          a.iter()
            .filter_map(|c| c.as_f64().filter(|n| n.is_finite() && *n >= 0.0))
            .collect()
        })
        .unwrap_or_default();
      let max_cost = v.get("maxCost").and_then(|x| x.as_f64());
      let min_cost = v.get("minCost").and_then(|x| x.as_f64());
      if costs.is_empty() && max_cost.is_none() && min_cost.is_none() {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("vanishDeck"));
      op.insert("to".to_string(), json!("selfDeck"));
      op.insert("costs".to_string(), json!(costs));
      if let Some(mc) = max_cost.filter(|n| n.is_finite() && *n >= 0.0) {
        op.insert("maxCost".to_string(), json!(mc.trunc() as i64));
      }
      if let Some(mc) = min_cost.filter(|n| n.is_finite() && *n >= 0.0) {
        op.insert("minCost".to_string(), json!(mc.trunc() as i64));
      }
      ops.push(Value::Object(op));
    }
  }

  // 31. dedupeDeck
  if let Some(arr) = src_obj.get("dedupeDeck").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(d) = item.as_object() else { continue };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("dedupeDeck"));
      op.insert("to".to_string(), json!("selfDeck"));
      gate_insert(&mut op, d);
      ops.push(Value::Object(op));
    }
  }

  // 32. deckCostHalf
  if let Some(arr) = src_obj.get("deckCostHalf").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(h) = item.as_object() else { continue };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("deckCostHalf"));
      op.insert("to".to_string(), json!("selfDeck"));
      gate_insert(&mut op, h);
      ops.push(Value::Object(op));
    }
  }

  // 33. returnHandToDeck
  if let Some(arr) = src_obj.get("returnHandToDeck").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(r) = item.as_object() else { continue };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("returnHand"));
      op.insert("to".to_string(), json!("selfDeck"));
      op.insert(
        "drawSame".to_string(),
        json!(r.get("drawSame").and_then(|v| v.as_bool()) == Some(true)),
      );
      gate_insert(&mut op, r);
      if let Some(rc) = r.get("count").and_then(|v| v.as_f64()) {
        if rc.is_finite() && rc > 0.0 {
          op.insert("count".to_string(), json!(rc.trunc() as i64));
        }
      }
      carry_settle_conds(&mut op, r);
      ops.push(Value::Object(op));
    }
  }

  // 34. expire
  if let Some(arr) = src_obj.get("expire").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(x) = item.as_object() else { continue };
      let Some(to) = x.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_grant_target(to) {
        continue;
      }
      let at = x.get("at").and_then(|v| v.as_str()).unwrap_or("ownTurnEnd");
      if at != "ownTurnEnd" {
        continue;
      }
      let count_spec = x.get("countSpec").filter(|v| v.is_object());
      let count = match x.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("expire"));
      op.insert("to".to_string(), json!(to));
      op.insert("at".to_string(), json!(at));
      op.insert(
        "mode".to_string(),
        json!(if x.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
          "destroy"
        } else {
          "vanish"
        }),
      );
      op.insert(
        "count".to_string(),
        json!(if count_spec.is_some() { 0.0 } else { count }),
      );
      gate_insert(&mut op, x);
      if let Some(cs) = count_spec {
        op.insert("countSpec".to_string(), cs.clone());
      }
      if let Some(w) = where_of(x.get("where")) {
        op.insert("where".to_string(), w);
      }
      if let Some(w) = x.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      carry_settle_conds(&mut op, x);
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 35. attackTimes
  if let Some(arr) = src_obj.get("attackTimes").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(a) = item.as_object() else { continue };
      let Some(to) = a.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_attack_times_target(to) {
        continue;
      }
      let delta = a.get("delta").and_then(|v| v.as_f64()).unwrap_or(1.0);
      if delta <= 0.0 {
        continue;
      }
      let count = match a.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc,
        _ => 1.0,
      };
      let mut op = Map::new();
      op.insert("op".to_string(), json!("attackTimes"));
      op.insert("to".to_string(), json!(to));
      op.insert("delta".to_string(), json!(delta));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, a);
      if let Some(u) = a.get("until").filter(|v| !v.is_null()) {
        op.insert("until".to_string(), u.clone());
      }
      if let Some(w) = a.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(c) = a.get("cls").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("cls".to_string(), json!(c));
      }
      pin_op(&mut op, to, opts.chosen_target, opts.chosen_zone);
      ops.push(Value::Object(op));
    }
  }

  // 36. cemetery
  if let Some(arr) = src_obj.get("cemetery").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(c) = item.as_object() else { continue };
      let Some(delta) = c.get("delta").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !delta.is_finite() || delta == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("cemetery"));
      op.insert("delta".to_string(), json!(delta));
      gate_insert(&mut op, c);
      if c.get("to").and_then(|v| v.as_str()) == Some("enemy") {
        op.insert("to".to_string(), json!("enemy"));
      }
      ops.push(Value::Object(op));
    }
  }

  // 37. leaderMaxHealth
  if let Some(arr) = src_obj.get("leaderMaxHealth").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(m) = item.as_object() else { continue };
      let Some(to) = m.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_leader_max_target(to) {
        continue;
      }
      let delta = m.get("delta").and_then(|v| v.as_f64());
      let ratio = m.get("ratio").and_then(|v| v.as_f64());
      let set_to = m.get("set").and_then(|v| v.as_f64());
      let has_ratio = ratio.is_some_and(|r| r.is_finite() && r > 0.0 && r < 1.0);
      let has_set = set_to.is_some_and(|s| s.is_finite() && s > 0.0);
      if !has_ratio && !has_set && !delta.is_some_and(|d| d.is_finite() && d != 0.0) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("leaderMaxHealth"));
      op.insert("to".to_string(), json!(to));
      op.insert("delta".to_string(), json!(delta.unwrap_or(0.0)));
      gate_insert(&mut op, m);
      if has_ratio {
        op.insert("ratio".to_string(), json!(ratio.unwrap()));
      }
      if has_set {
        op.insert("set".to_string(), json!(set_to.unwrap()));
      }
      if let Some(w) = m.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      ops.push(Value::Object(op));
    }
  }

  // 38. emblemCountdown
  if let Some(arr) = src_obj.get("emblemCountdown").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(c) = item.as_object() else { continue };
      let Some(delta) = c.get("delta").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !delta.is_finite() || delta == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("emblemCountdown"));
      op.insert("delta".to_string(), json!(delta));
      gate_insert(&mut op, c);
      if c.get("scope").and_then(|v| v.as_str()) == Some("all") {
        op.insert("scope".to_string(), json!("all"));
      }
      if let Some(nm) = c.get("name").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        op.insert("name".to_string(), json!(nm));
      }
      if let Some(w) = c.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      ops.push(Value::Object(op));
    }
  }

  // 39. amuletCountdown
  if let Some(arr) = src_obj.get("amuletCountdown").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(c) = item.as_object() else { continue };
      let Some(delta) = c.get("delta").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !delta.is_finite() || delta == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("amuletCountdown"));
      op.insert("delta".to_string(), json!(delta));
      gate_insert(&mut op, c);
      if let Some(ts) = c.get("times").filter(|v| v.is_object()) {
        op.insert("countSpec".to_string(), ts.clone());
      }
      if let Some(w) = c.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      if let Some(nm) = c.get("name").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty()) {
        op.insert("name".to_string(), json!(nm));
      }
      if let Some(cnt) = c.get("count").and_then(|v| v.as_f64()) {
        if cnt.is_finite() {
          op.insert("count".to_string(), json!(cnt));
        }
      }
      ops.push(Value::Object(op));
    }
  }

  // 40. handCost
  if let Some(arr) = src_obj.get("handCost").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(h) = item.as_object() else { continue };
      let Some(delta) = h.get("delta").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !delta.is_finite() || delta == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("handCost"));
      op.insert("delta".to_string(), json!(delta));
      gate_insert(&mut op, h);
      if let Some(u) = h.get("until").filter(|v| !v.is_null()) {
        op.insert("until".to_string(), u.clone());
      }
      for k in ["cls", "type", "tribe"] {
        if let Some(s) = h.get(k).and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
          op.insert(k.to_string(), json!(s));
        }
      }
      if h.get("permanent").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("permanent".to_string(), json!(true));
      }
      if let Some(w) = h.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      ops.push(Value::Object(op));
    }
  }

  // 41. randomUnfired / sequentialUnfired
  for key in ["randomUnfired", "sequentialUnfired"] {
    if let Some(list) = src_obj.get(key).and_then(|v| v.as_array()) {
      let mut modes: Vec<Value> = Vec::new();
      for m in list {
        if !m.is_object() {
          continue;
        }
        let sub_eff = json!({ "onPlay": m });
        let inner = expand_effects(Some(&sub_eff), &ExpandOpts::default(), reg);
        if !inner.is_empty() {
          modes.push(Value::Array(inner));
        }
      }
      if !modes.is_empty() {
        let mut op = Map::new();
        op.insert("op".to_string(), json!("randomUnfired"));
        op.insert("modes".to_string(), Value::Array(modes));
        if key == "sequentialUnfired" {
          op.insert("order".to_string(), json!("sequential"));
        }
        ops.push(Value::Object(op));
      }
    }
  }

  // 42. heal
  if let Some(arr) = src_obj.get("heal").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(h) = item.as_object() else { continue };
      let Some(to) = h.get("to").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_heal_target(to) {
        continue;
      }
      let Some(amt) = h.get("amount").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !amt.is_finite() || amt <= 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("heal"));
      op.insert("to".to_string(), json!(to));
      op.insert("amount".to_string(), json!(amt));
      gate_insert(&mut op, h);
      if let Some(w) = h.get("when").filter(|v| v.is_object()) {
        op.insert("when".to_string(), w.clone());
      }
      carry_settle_conds(&mut op, h);
      ops.push(Value::Object(op));
    }
  }

  // 43. restore
  if let Some(arr) = src_obj.get("restore").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(r) = item.as_object() else { continue };
      let Some(what) = r.get("what").and_then(|v| v.as_str()) else {
        continue;
      };
      if !is_restore_what(what) {
        continue;
      }
      let pp_spec = r.get("amountSpec").filter(|v| v.is_object());
      let amt = r.get("amount").and_then(|v| v.as_f64());
      if pp_spec.is_none() && !amt.is_some_and(|a| a.is_finite() && a != 0.0) {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("restore"));
      op.insert("what".to_string(), json!(what));
      op.insert(
        "amount".to_string(),
        json!(if pp_spec.is_some() { 0.0 } else { amt.unwrap_or(0.0) }),
      );
      gate_insert(&mut op, r);
      if let Some(ps) = pp_spec {
        op.insert("amountSpec".to_string(), ps.clone());
      }
      if r.get("requiresPrevSelfAmulet").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("requiresPrevSelfAmulet".to_string(), json!(true));
      }
      ops.push(Value::Object(op));
    }
  }

  // 44. counter
  if let Some(arr) = src_obj.get("counter").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(c) = item.as_object() else { continue };
      let Some(name) = c.get("name").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else {
        continue;
      };
      let Some(amt) = c.get("amount").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !amt.is_finite() || amt == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("counter"));
      op.insert("name".to_string(), json!(name));
      op.insert("amount".to_string(), json!(amt));
      if let Some(to) = c.get("to").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("to".to_string(), json!(to));
      }
      gate_insert(&mut op, c);
      ops.push(Value::Object(op));
    }
  }

  // 45. draw
  if let Some(arr) = src_obj.get("draw").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(d) = item.as_object() else { continue };
      let count = match d.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc.trunc() as i64,
        _ => 1,
      };
      if count <= 0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("draw"));
      op.insert("count".to_string(), json!(count));
      gate_insert(&mut op, d);
      for k in ["type", "tribe", "cls", "name", "handKeyword", "keyword"] {
        if let Some(s) = d.get(k).and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
          op.insert(k.to_string(), json!(s));
        }
      }
      for k in ["maxCost", "minCost", "costEq"] {
        if let Some(n) = d.get(k).and_then(|v| v.as_f64()) {
          if n.is_finite() && n >= 0.0 {
            op.insert(k.to_string(), json!(n.trunc() as i64));
          }
        }
      }
      if let Some(cs) = d.get("costEqSpec").filter(|v| v.is_object()) {
        op.insert("costEqSpec".to_string(), cs.clone());
      }
      if let Some(cs) = d.get("countSpec").filter(|v| v.is_object()) {
        op.insert("countSpec".to_string(), cs.clone());
      }
      if d.get("distinct").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("distinct".to_string(), json!(true));
      }
      if d.get("all").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("all".to_string(), json!(true));
      }
      if let Some(heq) = d.get("healthEq").and_then(|v| v.as_f64()) {
        if heq.is_finite() && heq > 0.0 {
          op.insert("healthEq".to_string(), json!(heq.trunc() as i64));
        }
      }
      if d.get("to").and_then(|v| v.as_str()) == Some("foe") {
        op.insert("to".to_string(), json!("foe"));
      }
      if let Some(cd) = d.get("costDelta").and_then(|v| v.as_f64()) {
        if cd.is_finite() && cd != 0.0 {
          op.insert("costDelta".to_string(), json!(cd.trunc() as i64));
        }
      }
      ops.push(Value::Object(op));
    }
  }

  // 46. earthSigil
  if let Some(arr) = src_obj.get("earthSigil").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(e) = item.as_object() else { continue };
      let Some(delta) = e.get("delta").and_then(|v| v.as_f64()) else {
        continue;
      };
      if !delta.is_finite() || delta == 0.0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("earthSigil"));
      op.insert("delta".to_string(), json!(delta));
      gate_insert(&mut op, e);
      ops.push(Value::Object(op));
    }
  }

  // 47. discard
  if let Some(arr) = src_obj.get("discard").and_then(|v| v.as_array()) {
    for item in arr {
      let Some(d) = item.as_object() else { continue };
      let count = match d.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc.trunc() as i64,
        _ => 1,
      };
      if count <= 0 {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("discard"));
      op.insert("count".to_string(), json!(count));
      op.insert(
        "from".to_string(),
        json!(d.get("from").and_then(|v| v.as_str()).unwrap_or("selfHand")),
      );
      gate_insert(&mut op, d);
      if let Some(pm) = d.get("pickMode").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
        op.insert("pickMode".to_string(), json!(pm));
      }
      if d.get("vanish").and_then(|v| v.as_bool()) == Some(true) {
        op.insert("vanish".to_string(), json!(true));
      }
      if let Some(seq) = d.get("seq").and_then(|v| v.as_f64()) {
        if seq.is_finite() {
          op.insert("seq".to_string(), json!(seq));
        }
      }
      if let Some(w) = d.get("where").and_then(|v| v.as_object()) {
        let mut wm = Map::new();
        for k in ["tribe", "type", "keyword"] {
          if let Some(st) = w.get(k).and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
            wm.insert(k.to_string(), json!(st));
          }
        }
        if !wm.is_empty() {
          op.insert("where".to_string(), Value::Object(wm));
          if d.get("all").and_then(|v| v.as_bool()) == Some(true) {
            op.insert("all".to_string(), json!(true));
          }
        }
      }
      ops.push(Value::Object(op));
    }
  }

  // 48. emblemGain & pending_emblem_remove
  if let Some(arr) = src_obj.get("emblemGain").and_then(|v| v.as_array()) {
    for item in arr {
      let name = if let Some(s) = item.as_str() {
        s.trim()
      } else if let Some(m) = item.as_object() {
        m.get("name").and_then(|v| v.as_str()).map(|s| s.trim()).unwrap_or("")
      } else {
        ""
      };
      if name.is_empty() {
        continue;
      }
      let mut op = Map::new();
      op.insert("op".to_string(), json!("emblemGain"));
      op.insert("emblemName".to_string(), json!(name));
      if let Some(m) = item.as_object() {
        if let Some(to) = m.get("to").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) {
          op.insert("to".to_string(), json!(to));
        }
        gate_insert(&mut op, m);
      }
      ops.push(Value::Object(op));
    }
  }
  ops.extend(pending_emblem_remove);

  // 49. modes
  if let Some(modes) = src_obj.get("modes").and_then(|v| v.as_array()) {
    if !modes.is_empty() {
      let picked: Vec<usize> = if enhance_all_modes {
        (0..modes.len()).collect()
      } else {
        mode_indices_picked(modes.len(), opts)
      };
      let sub_opts = ExpandOpts {
        chosen_target: opts.chosen_target,
        chosen_zone: opts.chosen_zone,
        ..ExpandOpts::default()
      };
      for &idx in &picked {
        let Some(pm) = modes.get(idx).filter(|v| v.is_object()) else {
          continue;
        };
        let sub_eff = json!({ "onPlay": pm });
        ops.extend(expand_effects(Some(&sub_eff), &sub_opts, reg));
      }
      if let Some(all_gate) = src_obj.get("modesAllGate").filter(|v| v.is_object()) {
        for (i, m) in modes.iter().enumerate() {
          if picked.contains(&i) || !m.is_object() {
            continue;
          }
          let sub_eff = json!({ "onPlay": m });
          let extra = expand_effects(Some(&sub_eff), &sub_opts, reg);
          for mut o in extra {
            if let Some(obj) = o.as_object_mut() {
              let merged = merge_gate(obj.get("gate"), all_gate);
              obj.insert("gate".to_string(), merged);
            }
            ops.push(o);
          }
        }
      }
    }
  }

  // 50. randomPick
  if let Some(rp) = src_obj.get("randomPick").and_then(|v| v.as_object()) {
    if let Some(list) = rp.get("modes").and_then(|v| v.as_array()) {
      let mut branches: Vec<Vec<Value>> = Vec::new();
      for m in list {
        if !m.is_object() {
          continue;
        }
        let sub_eff = json!({ "onPlay": m });
        let mut inner = expand_effects(Some(&sub_eff), &ExpandOpts::default(), reg);
        if m.get("replayOnPlay").and_then(|v| v.as_bool()) == Some(true) {
          let depth = opts.replay_depth;
          if depth < REPLAY_ON_PLAY_LIMIT {
            let mut next_opts = opts.clone();
            next_opts.phase = Some("onPlay");
            next_opts.replay_depth = depth + 1;
            inner.extend(expand_effects(Some(eff), &next_opts, reg));
          }
        }
        if !inner.is_empty() {
          branches.push(inner);
        }
      }
      let count = match rp.get("count").and_then(|v| v.as_f64()) {
        Some(rc) if rc.is_finite() && rc > 0.0 => rc.trunc() as usize,
        _ => 1,
      };
      if !branches.is_empty() {
        let group = format!("rp{}-{}", opts.replay_depth, ops.len());
        let sig = pick_signature(&branches);
        let seg_gate = rp.get("gate").filter(|v| v.is_object());
        let parent = json!({ "group": group, "sig": sig, "count": count });
        for (i, branch) in branches.into_iter().enumerate() {
          for mut o in branch {
            if let Some(obj) = o.as_object_mut() {
              let nested = obj.get("pickGroup").and_then(|v| v.as_str()).is_some();
              if nested {
                let mut parents = obj
                  .get("pickParents")
                  .and_then(|v| v.as_array())
                  .cloned()
                  .unwrap_or_default();
                let mut p_entry = parent.clone();
                if let Some(pm) = p_entry.as_object_mut() {
                  pm.insert("index".to_string(), json!(i));
                }
                parents.push(p_entry);
                obj.insert("pickParents".to_string(), Value::Array(parents));
              } else {
                obj.insert("pickGroup".to_string(), json!(group));
                obj.insert("pickIndex".to_string(), json!(i));
                obj.insert("pickCount".to_string(), json!(count));
                obj.insert("pickSig".to_string(), json!(sig));
              }
              if let Some(sg) = seg_gate {
                let merged = merge_gate(obj.get("gate"), sg);
                obj.insert("gate".to_string(), merged);
              }
            }
            ops.push(o);
          }
        }
      }
    }
  }

  // 51. 纹章定义补全
  for o in ops.iter_mut() {
    let Some(obj) = o.as_object_mut() else {
      continue;
    };
    if obj.get("op").and_then(|v| v.as_str()) == Some("emblemGain") && obj.get("emblem").is_none() {
      if let Some(ename) = obj.get("emblemName").and_then(|v| v.as_str()) {
        if let Some(def) = reg.emblem_by_name(ename) {
          let emb_json = json!({
            "name": def.name,
            "countdown": def.countdown,
            "body": def.body,
            "effects": def.raw_effects,
            "grantCardId": def.grant_card_id,
          });
          obj.insert("emblem".to_string(), emb_json);
        }
      }
    }
  }

  // 52. 桶级 when 下放
  if let Some(bucket_when) = src_obj.get("when").filter(|v| v.is_object()) {
    for o in ops.iter_mut() {
      if let Some(obj) = o.as_object_mut() {
        if obj.get("when").is_none() {
          obj.insert("when".to_string(), bucket_when.clone());
        }
      }
    }
  }

  ops.extend(boost_ops);
  ops
}
