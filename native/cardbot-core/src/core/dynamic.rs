use crate::core::effects::effects_of_card;
use crate::core::registry::{CardRegistry, CompiledCostMod, StaticCard};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_vec, grant_flags, CardType, CounterKey, CounterView, HandCard, PlayerState, Unit,
};
use crate::core::states::SUPER_EVOLVE_IMMUNE;
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

/// 对齐 `src/core/dynamic.js` 的 `resolveValue(spec, player, owner)`。
pub fn resolve_value_json(
  spec: Option<&Value>,
  player: Option<&PlayerState>,
  card_counters: Option<CounterView<'_>>,
) -> f64 {
  let Some(spec) = spec else { return 0.0 };
  if spec.is_null() {
    return 0.0;
  }
  if let Some(n) = spec.as_f64() {
    return if n.is_finite() { n } else { 0.0 };
  }
  let Some(obj) = spec.as_object() else {
    return 0.0;
  };
  if let Some(fixed) = obj.get("fixed").and_then(|v| v.as_f64()) {
    return if fixed.is_finite() { fixed } else { 0.0 };
  }
  let Some(counter) = obj.get("counter").and_then(|v| v.as_str()) else {
    return 0.0;
  };
  let from_card = obj.get("from").and_then(|v| v.as_str()) == Some("card");
  let raw_opt = if from_card {
    card_counters.and_then(|m| m.get(counter))
  } else {
    player.and_then(|p| p.counters.get(counter).copied())
  };
  let Some(raw) = raw_opt else {
    return 0.0;
  };
  let times = obj.get("times").and_then(|v| v.as_f64()).unwrap_or(1.0);
  let mut v = (raw as f64) * times;
  if let Some(mx) = obj.get("max").and_then(|x| x.as_f64()) {
    if v > mx {
      v = mx;
    }
  }
  if let Some(mn) = obj.get("min").and_then(|x| x.as_f64()) {
    if v < mn {
      v = mn;
    }
  }
  v
}

pub fn sum_of_specs(
  specs: Option<&Value>,
  player: Option<&PlayerState>,
  card_counters: Option<CounterView<'_>>,
) -> f64 {
  let Some(arr) = specs.and_then(|v| v.as_array()) else {
    return 0.0;
  };
  arr
    .iter()
    .map(|x| resolve_value_json(Some(x), player, card_counters))
    .sum()
}

#[inline]
fn static_card_fast<'a>(card: &HandCard, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
  if card.silenced || card.custom_effects.is_some() {
    return None;
  }
  card
    .card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| {
      if card.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&card.card_id)
      }
    })
}

#[inline]
fn eval_compiled_mod(
  m: &CompiledCostMod,
  player: Option<&PlayerState>,
  card_counters: CounterView<'_>,
) -> f64 {
  match m {
    CompiledCostMod::Fixed(v) => {
      if v.is_finite() {
        *v
      } else {
        0.0
      }
    }
    CompiledCostMod::Counter {
      key,
      times,
      max,
      min,
      from_card,
    } => {
      let raw_opt = if *from_card {
        card_counters.get(key.as_str())
      } else {
        player.and_then(|p| p.counters.get(key.as_str()).copied())
      };
      let Some(raw) = raw_opt else {
        return 0.0;
      };
      let mut v = (raw as f64) * *times;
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

pub fn effective_cost(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> i32 {
  if card.silenced {
    return card.cost;
  }
  if let Some(sc) = static_card_fast(card, reg) {
    if sc.compiled_cost_mods.is_empty() {
      return card.cost;
    }
    let cc = card.counters.view();
    let mut sum = 0.0;
    for m in &sc.compiled_cost_mods {
      sum += eval_compiled_mod(m, Some(me), cc);
    }
    return ((card.cost as f64) + sum).max(0.0).trunc() as i32;
  }
  let base = card.cost as f64;
  let Some(eff) = effects_of_card(card, reg) else {
    return card.cost;
  };
  let Some(mods) = eff.get("cost") else {
    return card.cost;
  };
  let sum = sum_of_specs(Some(mods), Some(me), Some(card.counters.view()));
  (base + sum).max(0.0).trunc() as i32
}

pub fn active_enhance_cost(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> i32 {
  if card.silenced {
    return 0;
  }
  let pp = me.resource;
  if let Some(sc) = static_card_fast(card, reg) {
    if sc.compiled_enhance_costs.is_empty() {
      return 0;
    }
    let mut best = 0_i32;
    for &ci in &sc.compiled_enhance_costs {
      if pp >= ci && ci > best {
        best = ci;
      }
    }
    return best;
  }
  let Some(eff) = effects_of_card(card, reg) else {
    return 0;
  };
  if let Some(arr) = eff.get("enhances").and_then(|v| v.as_array()) {
    if !arr.is_empty() {
      let mut best = 0_i32;
      for e in arr {
        if let Some(c) = e.get("cost").and_then(|v| v.as_f64()) {
          if c.is_finite() && c > 0.0 {
            let ci = c as i32;
            if pp >= ci && ci > best {
              best = ci;
            }
          }
        }
      }
      return best;
    }
  }
  if let Some(c) = eff
    .get("enhance")
    .and_then(|e| e.get("cost"))
    .and_then(|v| v.as_f64())
  {
    if c.is_finite() && c > 0.0 {
      let ci = c as i32;
      return if pp >= ci { ci } else { 0 };
    }
  }
  0
}

#[inline]
pub fn uses_enhance(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> bool {
  active_enhance_cost(card, me, reg) > 0
}

pub fn play_cost(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> i32 {
  let ec = active_enhance_cost(card, me, reg);
  if ec > 0 {
    ec
  } else {
    effective_cost(card, me, reg)
  }
}

#[derive(Debug, Clone, Copy)]
pub struct PlayModeOption {
  pub mode: &'static str,
  pub cost: i32,
  pub card_type: Option<CardType>,
}

pub fn play_modes_fixed(
  card: &HandCard,
  me: &PlayerState,
  reg: &CardRegistry,
) -> ([Option<PlayModeOption>; 3], usize) {
  let mut out = [None, None, None];
  out[0] = Some(PlayModeOption {
    mode: "normal",
    cost: play_cost(card, me, reg),
    card_type: card.card_type,
  });
  let mut len = 1_usize;

  // 若无 custom_effects，静态快速读取 accelerate_cost / crystallize_cost
  if let Some(sc) = static_card_fast(card, reg) {
    if let Some(acc) = sc.accelerate_cost {
      out[len] = Some(PlayModeOption {
        mode: "accelerate",
        cost: acc,
        card_type: Some(CardType::Spell),
      });
      len += 1;
    }
    if let Some(cry) = sc.crystallize_cost {
      out[len] = Some(PlayModeOption {
        mode: "crystallize",
        cost: cry,
        card_type: Some(CardType::Amulet),
      });
      len += 1;
    }
    return (out, len);
  }

  let eff = effects_of_card(card, reg);
  if let Some(acc_cost) = eff
    .and_then(|e| e.get("accelerate"))
    .and_then(|a| a.get("cost"))
    .and_then(|c| c.as_f64())
  {
    if acc_cost.is_finite() {
      out[len] = Some(PlayModeOption {
        mode: "accelerate",
        cost: acc_cost as i32,
        card_type: Some(CardType::Spell),
      });
      len += 1;
    }
  }
  if let Some(cry_cost) = eff
    .and_then(|e| e.get("crystallize"))
    .and_then(|a| a.get("cost"))
    .and_then(|c| c.as_f64())
  {
    if cry_cost.is_finite() {
      out[len] = Some(PlayModeOption {
        mode: "crystallize",
        cost: cry_cost as i32,
        card_type: Some(CardType::Amulet),
      });
      len += 1;
    }
  }
  (out, len)
}

pub fn play_modes_of(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> Vec<PlayModeOption> {
  let (arr, len) = play_modes_fixed(card, me, reg);
  arr[..len].iter().flatten().copied().collect()
}

pub fn play_as_card<'a>(
  card: &'a HandCard,
  mode: Option<&str>,
  reg: &CardRegistry,
) -> Cow<'a, HandCard> {
  let Some(m) = mode else {
    return Cow::Borrowed(card);
  };
  if m == "normal" {
    return Cow::Borrowed(card);
  }
  let eff = effects_of_card(card, reg);
  if m == "accelerate" {
    if let Some(acc) = eff.and_then(|e| e.get("accelerate")) {
      if acc.is_object() {
        let on_play = acc.get("onPlay").cloned().unwrap_or_else(|| json!({}));
        let mut cloned = card.clone();
        cloned.card_type = Some(CardType::Spell);
        cloned.custom_effects = Some(Arc::new(json!({ "onPlay": on_play })));
        return Cow::Owned(cloned);
      }
    }
  } else if m == "crystallize" {
    if let Some(cry) = eff.and_then(|e| e.get("crystallize")) {
      if cry.is_object() {
        let amulet_eff = cry.get("amulet").cloned().unwrap_or_else(|| json!({}));
        let mut cloned = card.clone();
        cloned.card_type = Some(CardType::Amulet);
        cloned.custom_effects = Some(Arc::new(amulet_eff));
        return Cow::Owned(cloned);
      }
    }
  }
  Cow::Borrowed(card)
}

pub fn card_x_value(card: &HandCard, me: Option<&PlayerState>, reg: &CardRegistry) -> i32 {
  if card.silenced {
    return 0;
  }
  if let Some(sc) = static_card_fast(card, reg) {
    if sc.x_base == 0.0 && sc.x_per_mods.is_empty() {
      return 0;
    }
    let cc = card.counters.view();
    let mut per_sum = 0.0;
    for m in &sc.x_per_mods {
      per_sum += eval_compiled_mod(m, me, cc);
    }
    return (sc.x_base + per_sum) as i32;
  }
  let Some(x) = effects_of_card(card, reg).and_then(|e| e.get("x")) else {
    return 0;
  };
  let Some(obj) = x.as_object() else {
    return 0;
  };
  let base = obj.get("base").and_then(|v| v.as_f64()).unwrap_or(0.0);
  let per_sum = match obj.get("per") {
    Some(Value::Array(arr)) => arr
      .iter()
      .map(|s| resolve_value_json(Some(s), me, Some(card.counters.view())))
      .sum::<f64>(),
    Some(v @ Value::Object(_)) => resolve_value_json(Some(v), me, Some(card.counters.view())),
    _ => 0.0,
  };
  (base + per_sum) as i32
}

pub fn project_unit(card: &HandCard, me: &PlayerState, reg: &CardRegistry) -> (i32, i32, i32) {
  let eff = effects_of_card(card, reg);
  let on_play = eff.and_then(|e| e.get("onPlay"));
  let atk_delta = sum_of_specs(
    on_play.and_then(|p| p.get("atk")),
    Some(me),
    Some(card.counters.view()),
  ) as i32;
  let hp_delta = sum_of_specs(
    on_play.and_then(|p| p.get("hp")),
    Some(me),
    Some(card.counters.view()),
  ) as i32;
  let x = card_x_value(card, Some(me), reg);
  (card.attack + atk_delta, card.health + hp_delta, x)
}

#[inline]
pub fn add_counter(player: &mut PlayerState, name: &str, amount: i32) {
  if name.is_empty() || amount == 0 {
    return;
  }
  player.counters_mut().add(name, amount);
}

#[inline]
fn hand_card_has_counter(card: &HandCard, name: &str, reg: &CardRegistry) -> bool {
  if card.silenced {
    return false;
  }
  if card.custom_effects.is_some() {
    return card_counter_names(card, reg).contains(name);
  }
  let sc_opt = card
    .card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| reg.get_by_id(&card.card_id));
  if name == "spellboost" {
    return sc_opt.is_some_and(|sc| sc.has_spellboost_counter);
  }
  sc_opt.is_some_and(|sc| sc.counter_names.contains(name))
}

pub fn card_counter_names(card: &HandCard, reg: &CardRegistry) -> HashSet<String> {
  if let Some(custom) = card.custom_effects.as_ref() {
    let mut found = HashSet::new();
    fn walk(v: &Value, found: &mut HashSet<String>) {
      match v {
        Value::Array(arr) => {
          for x in arr {
            walk(x, found);
          }
        }
        Value::Object(m) => {
          if let Some(c) = m.get("counter").and_then(|x| x.as_str()) {
            if !c.is_empty() {
              found.insert(c.to_string());
            }
          }
          for val in m.values() {
            walk(val, found);
          }
        }
        _ => {}
      }
    }
    if !card.silenced {
      walk(custom, &mut found);
    }
    return found;
  }
  if card.silenced {
    return HashSet::new();
  }
  reg
    .get_by_id(&card.card_id)
    .map(|sc| sc.counter_names.clone())
    .unwrap_or_default()
}

pub fn prepare_ougi(p: &mut PlayerState, card: &HandCard, turn: i32) {
  if card.text.contains("奥义") {
    let value = turn + card.counters.get("ougiSlot").copied().unwrap_or(0);
    p.counters_mut().insert("currentOugi", value);
  }
}

pub fn boost_ougi(hand: &mut [Arc<HandCard>], delta: i32) {
  for card in hand {
    if card.text.contains("奥义") {
      Arc::make_mut(card).counters.add("ougiSlot", delta);
    }
  }
}

pub fn bump_hand_counters(
  player: &mut PlayerState,
  name: &str,
  amount: i32,
  reg: &CardRegistry,
) {
  if name.is_empty() || amount == 0 {
    return;
  }
  if name=="ougiSlot" {
    if let Some(hand)=player.hand_mut() {boost_ougi(hand,amount);}
    return;
  }
  // 单次扫描：先用位图记录命中手牌，再只对命中项做 COW 写。
  let Some(hand_ro) = player.hand.as_deref() else {
    return;
  };
  let hlen = hand_ro.len();
  if hlen == 0 {
    return;
  }
  if hlen <= 16 {
    let mut mask = 0_u16;
    for (i, c) in hand_ro.iter().enumerate() {
      if hand_card_has_counter(c, name, reg) {
        mask |= 1_u16 << i;
      }
    }
    if mask == 0 {
      return;
    }
    if let Some(hand) = player.hand_mut() {
      let mut m = mask;
      while m != 0 {
        let i = m.trailing_zeros() as usize;
        Arc::make_mut(&mut hand[i]).counters.add(name, amount);
        m &= m - 1;
      }
    }
    return;
  }
  if !hand_ro.iter().any(|c| hand_card_has_counter(c, name, reg)) {
    return;
  }
  if let Some(hand) = player.hand_mut() {
    for h in hand.iter_mut() {
      if hand_card_has_counter(h, name, reg) {
        Arc::make_mut(h).counters.add(name, amount);
      }
    }
  }
}

#[inline]
pub fn bump_counters(
  player: &mut PlayerState,
  action_type: &str,
  card_type: Option<CardType>,
  card_name: Option<&str>,
  card_tribe: Option<&[String]>,
  card_original_cost: Option<i32>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  bump_counters_fast(
    player,
    action_type,
    card_type,
    card_name,
    None,
    card_tribe,
    None,
    card_original_cost,
    None,
    ruleset,
    reg,
  );
}

pub fn bump_counters_fast(
  player: &mut PlayerState,
  action_type: &str,
  card_type: Option<CardType>,
  card_name: Option<&str>,
  card_name_arc: Option<&Arc<str>>,
  card_tribe: Option<&[String]>,
  card_tribe_arc: Option<&Arc<Vec<String>>>,
  card_original_cost: Option<i32>,
  enter_key_arc: Option<&Arc<str>>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let type_str = card_type.map(|t| t.as_str());
  let apply_inc = |p: &mut PlayerState, inc: &crate::core::ruleset::CounterIncEntry| {
    if let Some(req_ty) = &inc.card_type {
      if type_str != Some(req_ty.as_str()) {
        return;
      }
    }
    if inc.to_hand {
      bump_hand_counters(p, &inc.name, 1, reg);
    } else {
      add_counter(p, &inc.name, 1);
    }
  };
  match action_type {
    "PLAY_CARD" => {
      for inc in &ruleset.play_card_incs {
        apply_inc(player, inc);
      }
    }
    "UNIT_ENTER" => {
      for inc in &ruleset.unit_enter_incs {
        apply_inc(player, inc);
      }
    }
    "EVOLVE" => {
      if let Some(hand) = player.hand_mut() { boost_ougi(hand, 1); }
      for inc in &ruleset.evolve_incs {
        apply_inc(player, inc);
      }
    }
    _ => {
      for (on, inc) in &ruleset.other_incs {
        if on == action_type {
          apply_inc(player, inc);
        }
      }
    }
  }

  if action_type == "UNIT_ENTER" && card_type == Some(CardType::Follower) {
    if let Some(ek) = enter_key_arc {
      player.counters_mut().add_key(CounterKey::Shared(ek.clone()), 1);
    } else if let Some(nm) = card_name.filter(|s| !s.is_empty()) {
      add_counter(player, &format!("enter:{}", nm), 1);
    }
  }
  if action_type == "UNIT_ENTER" {
    if let Some(nm) = card_name.filter(|s| !s.is_empty()) {
      if !player.enter_log.contains_key(nm) {
        if let Some(na) = card_name_arc {
          let ta = card_tribe_arc.cloned().unwrap_or_else(empty_arc_vec);
          player.enter_log_mut().insert_arc(na.clone(), ta);
        } else {
          player
            .enter_log_mut()
            .insert(nm.to_string(), card_tribe.map(|t| t.to_vec()).unwrap_or_default());
        }
      }
    }
  }
  if action_type == "PLAY_CARD" {
    if let Some(raw) = card_original_cost {
      if (0..=30).contains(&raw) {
        let prev = player.counters.get("costUsed").copied().unwrap_or(0);
        let next = prev | (1_i32 << raw);
        if next != prev || !player.counters.contains_key("costUsed") {
          player
            .counters_mut()
            .insert_key(CounterKey::Static("costUsed"), next);
        }
      }
    }
  }
}

pub fn reset_turn_counters(player: &mut PlayerState, ruleset: &Ruleset) {
  for key in ["shikiAtk","shikiLife"] {
    if player.counters.get(key).is_some() {player.counters_mut().insert(key,0);}
  }
  for name in &ruleset.turn_scope_counters {
    if player.counters.get(name).copied() != Some(0) {
      player.counters_mut().insert(name, 0);
    }
  }
}

// ── 土之印 ───────────────────────────────────────────────────────────────────

#[inline]
pub fn unit_has_earth_sigil(unit: &Unit, keyword: Option<&str>) -> bool {
  let Some(kw) = keyword else { return false };
  unit.card_type == CardType::Amulet && unit.keywords.iter().any(|k| k == kw)
}

/// Extra PP is reserved on activation and committed only when paying beyond base PP.
#[inline]
pub(crate) fn pay_turn_resource(s: &mut PlayerState, pay: i32, ruleset: &Ruleset) -> i32 {
  let before = s.resource.max(0);
  let cost = pay.max(0);
  s.resource = before - cost;
  if let Some(x) = s.extra_pp.as_mut() {
    if x.pending && cost > before - ruleset.extra_pp_grant() {
      x.pending = false;
      x.uses = (x.uses.max(0) + 1).min(ruleset.extra_pp_total());
      x.available = false;
    }
  }
  cost
}

pub fn earth_sigil_total(player: &PlayerState, keyword: Option<&str>) -> i32 {
  let Some(kw) = keyword else { return 0 };
  player
    .amulets
    .iter()
    .filter(|u| unit_has_earth_sigil(u, Some(kw)))
    .map(|u| u.stack.unwrap_or(0).max(0))
    .sum()
}

pub fn init_earth_sigil(unit: &mut Unit, ruleset: &Ruleset) {
  let kw = ruleset.earth_sigil_keyword();
  if !unit_has_earth_sigil(unit, kw) {
    return;
  }
  if unit.stack.unwrap_or(0) <= 0 {
    unit.stack = Some(1);
  }
}

// ── 证据 ───────────────────────────────────────────────────────────────────

/// 【证据】的关键词。
///
/// 与【土之印】不同，证据的堆叠规则没有 ruleset 配置位（土之印读
/// `ruleset.counters.earthRite.keyword`），只能按关键词识别。这条关键词本身就是规则的
/// 代名词：证据护符彼此等价，合计只占**一个**栏位，层数记在 `stack` 上。
pub const EVIDENCE_KEYWORD: &str = "证据";

/// 场上的单位是否是【证据】护符。
#[inline]
pub fn is_evidence_amulet(unit: &Unit) -> bool {
  unit.card_type == CardType::Amulet
    && (unit.tribe.iter().any(|t| t.as_str() == EVIDENCE_KEYWORD)
      || unit.keywords.iter().any(|k| k.as_str() == EVIDENCE_KEYWORD))
}

/// 待入场的卡是否是【证据】护符。
///
/// 入场前还造不出 `Unit`（手牌 / 静态卡 / 召唤 op 三条入口都只有卡面字段），所以这里直接
/// 从 tribe / keywords 判。`card_type` 为 `None` 时按护符处理：调用方拿不到类型的入口
/// 本来就只有护符专用通道（如 `AMULET_ROSTER_SUMMON`）。
#[inline]
pub fn is_evidence_amulet_card(
  tribe: Option<&[String]>,
  keywords: &[String],
  card_type: Option<CardType>,
) -> bool {
  if card_type.is_some_and(|t| t != CardType::Amulet) {
    return false;
  }
  tribe.is_some_and(|ts| ts.iter().any(|t| t == EVIDENCE_KEYWORD))
    || keywords.iter().any(|k| k == EVIDENCE_KEYWORD)
}

/// 己方护符区是否已有可承接的【证据】栏位（未破坏、未过期）。
///
/// 满场判定要用它：证据护符入场是**合并进已有栏位**、不占新格，所以「场上已有证据」
/// 时即便 `board.len() + amulets.len() >= board_max` 也必须放行。
#[inline]
pub fn has_evidence_amulet_slot(player: &PlayerState) -> bool {
  player
    .amulets
    .iter()
    .any(|a| !a.destroyed && !a.expired && is_evidence_amulet(a))
}

/// 可堆叠护符（土之印 / 证据）入场时的 `stack` 初始化。
#[inline]
pub fn init_stackable_amulet(unit: &mut Unit, ruleset: &Ruleset) {
  init_earth_sigil(unit, ruleset);
  if unit.stack.unwrap_or(0) <= 0 && is_evidence_amulet(unit) {
    unit.stack = Some(1);
  }
}

/// 待入场的卡是否是【土之印】护符。
#[inline]
pub fn is_earth_sigil_amulet_card(
  keywords: &[String],
  card_type: Option<CardType>,
  earth_kw: Option<&str>,
) -> bool {
  let Some(kw) = earth_kw else { return false };
  if card_type.is_some_and(|t| t != CardType::Amulet) {
    return false;
  }
  keywords.iter().any(|k| k == kw)
}

/// 己方护符区是否已有可承接的【土之印】栏位（未破坏、未过期）。
#[inline]
pub fn has_earth_sigil_slot(player: &PlayerState, earth_kw: Option<&str>) -> bool {
  let Some(kw) = earth_kw else { return false };
  player
    .amulets
    .iter()
    .any(|a| !a.destroyed && !a.expired && unit_has_earth_sigil(a, Some(kw)))
}

/// 把护符放进己方护符区，同类堆叠护符（证据 / 土之印）只占一个栏位。
///
/// 行为按 90001210 / 11003210 与土之印的 SVWB 官方裁定：
/// - 场上没有同类栏位：追加新栏位（`stack` 由 `init_stackable_amulet` 初始化）。
/// - 场上已有证据（**无论同名还是异名**）：旧卡标记 `vanished = true` 返回给调用方走
///   收尸通道触发【消失时】能力；新卡接管该栏位（含 uid），`stack` 累加，并重置
///   `has_activated_this_turn = false`（合并后本回合可再次启动）。
/// - 场上已有土之印护符：同样由新入场的土之印护符接管该栏位（`stack` 累加，旧卡标记
///   `vanished = true` 返回，`has_activated_this_turn = false` 可再次启动）。
///   注：单纯通过 `add_earth_sigil` 增加层数不经过此函数，不刷新启动状态。
///
/// 返回值：`(栏位下标, 是否合并进已有栏位, 被顶掉并离场的旧卡)`。
pub fn place_amulet_with_stacking(
  player: &mut PlayerState,
  mut unit: Unit,
  ruleset: &Ruleset,
) -> (usize, bool, Option<Unit>) {
  init_stackable_amulet(&mut unit, ruleset);
  let earth_kw = ruleset.earth_sigil_keyword();
  if is_evidence_amulet(&unit) {
    let add_layers = unit.stack.unwrap_or(1).max(1);
    let found = player
      .amulets
      .iter()
      .position(|a| !a.destroyed && !a.expired && is_evidence_amulet(a));
    if let Some(idx) = found {
      let replaced = {
        let slot = &mut player.amulets_mut()[idx];
        let prev = slot.stack.unwrap_or(1).max(1);
        let mut old = slot.clone();
        old.vanished = true;
        old.destroyed = true;
        // 无论同名还是异名，新卡均接管栏位（含 uid）并解开本回合启动锁。
        *slot = unit;
        slot.stack = Some(prev + add_layers);
        slot.has_activated_this_turn = false;
        Some(old)
      };
      return (idx, true, replaced);
    }
  } else if unit_has_earth_sigil(&unit, earth_kw) {
    let add_layers = unit.stack.unwrap_or(1).max(1);
    let found = player
      .amulets
      .iter()
      .position(|a| !a.destroyed && !a.expired && unit_has_earth_sigil(a, earth_kw) && a.stack.unwrap_or(0) > 0)
      .or_else(|| {
        player
          .amulets
          .iter()
          .position(|a| !a.destroyed && !a.expired && unit_has_earth_sigil(a, earth_kw))
      });
    if let Some(idx) = found {
      let replaced = {
        let slot = &mut player.amulets_mut()[idx];
        let prev = slot.stack.unwrap_or(0).max(0);
        let mut old = slot.clone();
        old.vanished = true;
        old.destroyed = true;
        *slot = unit;
        slot.stack = Some(prev + add_layers);
        slot.has_activated_this_turn = false;
        Some(old)
      };
      return (idx, true, replaced);
    }
  }
  let idx = player.amulets.len();
  player.amulets_mut().push(unit);
  (idx, false, None)
}

pub fn add_earth_sigil(
  player: &mut PlayerState,
  delta: i32,
  keyword: Option<&str>,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> i32 {
  let Some(kw) = keyword else { return 0 };
  if delta == 0 {
    return 0;
  }
  let pos = player
    .amulets
    .iter()
    .position(|u| unit_has_earth_sigil(u, Some(kw)) && u.stack.unwrap_or(0) > 0)
    .or_else(|| {
      player
        .amulets
        .iter()
        .position(|u| unit_has_earth_sigil(u, Some(kw)))
    });
  if let Some(idx) = pos {
    let ams = player.amulets_mut();
    let prev = ams[idx].stack.unwrap_or(0);
    let next = (prev + delta).max(0);
    ams[idx].stack = Some(next);
    return next - prev;
  }
  let Some(tpl) = ruleset.counters.get("earthRite").and_then(|c| c.sigil.as_ref()) else {
    return 0;
  };
  if player.board.len() + player.amulets.len() >= ruleset.board_max {
    return 0;
  }
  let mut kws = tpl.keywords.clone();
  if !kws.iter().any(|k| k == kw) {
    kws.insert(0, kw.to_string());
  }
  let mut n = player.amulets.len();
  while player
    .amulets
    .iter()
    .any(|a| a.uid.as_ref() == format!("sigil-{}", n))
  {
    n += 1;
  }
  let mut u = Unit::default();
  let sc_opt = reg.by_id.get(&tpl.card_id).copied().and_then(|i| reg.cards.get(i as usize).map(|sc| (i, sc)));
  u.uid = Arc::from(format!("sigil-{}", n));
  u.card_id = sc_opt.map(|(_, sc)| sc.id_arc.clone()).unwrap_or_else(|| Arc::from(tpl.card_id.as_str()));
  u.card_idx = sc_opt.map(|(i, _)| i);
  u.name = sc_opt.map(|(_, sc)| sc.name_arc.clone()).unwrap_or_else(|| Arc::from(tpl.name.as_str()));
  u.original_cost = tpl.cost;
  u.cost = tpl.cost;
  u.attack = 0;
  u.health = 0;
  u.max_health = 0;
  u.can_attack = false;
  u.summoned_this_turn = Some(false);
  u.attacks_per_turn = 1;
  u.attacks_left = 0;
  u.keywords = Arc::new(kws);
  u.card_type = CardType::Amulet;
  u.stack = Some(delta);
  player.amulets_mut().push(u);
  delta
}

pub fn consume_earth_sigil(
  player: &mut PlayerState,
  need: i32,
  keyword: Option<&str>,
) -> (bool, Vec<Unit>) {
  let Some(kw) = keyword else {
    return (false, Vec::new());
  };
  if need < 0 {
    return (false, Vec::new());
  }
  let total = earth_sigil_total(player, Some(kw));
  if total < need {
    return (false, Vec::new());
  }
  let mut left = need;
  let mut broken_indices = Vec::new();
  if left > 0 {
    let ams = player.amulets_mut();
    for (i, u) in ams.iter_mut().enumerate() {
      if left <= 0 {
        break;
      }
      if !unit_has_earth_sigil(u, Some(kw)) {
        continue;
      }
      let have = u.stack.unwrap_or(0).max(0);
      let take = left.min(have);
      if take <= 0 {
        continue;
      }
      let next = have - take;
      u.stack = Some(next);
      left -= take;
      if next <= 0 {
        broken_indices.push(i);
      }
    }
  }
  let mut broken = Vec::new();
  if !broken_indices.is_empty() {
    let ams = player.amulets_mut();
    for idx in broken_indices.into_iter().rev() {
      broken.push(ams.remove(idx));
    }
    broken.reverse();
  }
  if need > 0 {
    player.earth_rite_fired += 1;
  }
  (true, broken)
}

// ── 门槛判定（全量 29 种 gateCore） ──────────────────────────────────────────

pub struct GateCtx<'a> {
  pub ruleset: Option<&'a Ruleset>,
  pub card: Option<&'a HandCard>,
  pub hand_cards_own: Option<&'a [Arc<HandCard>]>,
  pub hand_cards_foe: Option<&'a [Arc<HandCard>]>,
  pub reg: Option<&'a CardRegistry>,
}

impl<'a> Default for GateCtx<'a> {
  fn default() -> Self {
    Self {
      ruleset: None,
      card: None,
      hand_cards_own: None,
      hand_cards_foe: None,
      reg: None,
    }
  }
}

pub fn gate_passes(
  gate: Option<&Value>,
  player: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  ctx: &GateCtx<'_>,
) -> bool {
  let Some(gate) = gate else { return true };
  if gate.is_null() {
    return true;
  }
  let Some(obj) = gate.as_object() else {
    return true;
  };
  if let Some(all_arr) = obj.get("all").and_then(|v| v.as_array()) {
    return all_arr
      .iter()
      .all(|g| gate_passes(Some(g), player, self_unit, foe, ctx));
  }
  if let Some(any_arr) = obj.get("any").and_then(|v| v.as_array()) {
    return any_arr
      .iter()
      .any(|g| gate_passes(Some(g), player, self_unit, foe, ctx));
  }
  let r = gate_core(obj, player, self_unit, foe, ctx);
  if obj.get("negate").and_then(|v| v.as_bool()) == Some(true) {
    !r
  } else {
    r
  }
}

fn gate_core(
  gate: &Map<String, Value>,
  player: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  ctx: &GateCtx<'_>,
) -> bool {
  let src = gate.get("src").and_then(|v| v.as_str()).unwrap_or("");
  match src {
    "evolved" => {
      let Some(u) = self_unit else { return false };
      let want = gate.get("want").and_then(|v| v.as_bool()) != Some(false);
      u.evolved == want
    }
    "boardHas" => {
      let Some(p) = player else { return false };
      if gate.get("evolved").and_then(|v| v.as_str()) == Some("super") {
        p.board.iter().any(|u| u.super_evolved)
      } else {
        p.board.iter().any(|u| u.evolved)
      }
    }
    "lifeGtFoe" => match (player, foe) {
      (Some(p), Some(f)) => p.health > f.health,
      _ => false,
    },
    "handTopCostSumGtFoe" => {
      let (Some(own), Some(foe_h)) = (ctx.hand_cards_own, ctx.hand_cards_foe) else {
        return false;
      };
      let Some(top_f) = gate.get("top").and_then(|v| v.as_f64()).or(Some(3.0)) else {
        return false;
      };
      if !top_f.is_finite() || top_f < 1.0 {
        return false;
      }
      let top = top_f as usize;
      let top_sum = |arr: &[Arc<HandCard>]| -> i32 {
        let mut costs: Vec<i32> = arr
          .iter()
          .map(|c| c.original_cost.unwrap_or(c.cost))
          .collect();
        costs.sort_unstable_by(|a, b| b.cmp(a));
        costs.into_iter().take(top).sum()
      };
      top_sum(own) > top_sum(foe_h)
    }
    "ownUnitCost" => {
      let Some(p) = player else { return false };
      let Some(need) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      p.board.iter().any(|u| (u.original_cost as f64) >= need)
    }
    "ownCardCost" => {
      let Some(p) = player else { return false };
      let Some(need) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      p.board.iter().any(|u| (u.original_cost as f64) >= need)
        || p.amulets.iter().any(|u| (u.original_cost as f64) >= need)
    }
    "ownCardCostCount" => {
      let Some(p) = player else { return false };
      let (Some(need), Some(min)) = (
        gate.get("eq").and_then(|v| v.as_f64()),
        gate.get("min").and_then(|v| v.as_f64()),
      ) else {
        return false;
      };
      let skip_uid = if gate.get("excludeSelf").and_then(|v| v.as_bool()) == Some(true) {
        self_unit.map(|u| u.uid.as_ref())
      } else {
        None
      };
      let mut n = 0_i32;
      for u in p.board.iter().chain(p.amulets.iter()) {
        if skip_uid.is_some_and(|s| u.uid.as_ref() == s) {
          continue;
        }
        if (u.original_cost as f64) == need {
          n += 1;
        }
      }
      (n as f64) >= min
    }
    "otherCardCost" => {
      let Some(need) = gate.get("eq").and_then(|v| v.as_f64()) else {
        return false;
      };
      let self_uid = self_unit.map(|u| u.uid.as_ref());
      let check = |list: &[Unit]| -> bool {
        list.iter().any(|u| {
          if self_uid.is_some_and(|s| u.uid.as_ref() == s) {
            return false;
          }
          (u.original_cost as f64) == need
        })
      };
      player.is_some_and(|p| check(&p.board) || check(&p.amulets))
        || foe.is_some_and(|f| check(&f.board) || check(&f.amulets))
    }
    "selfLifeMax" => {
      let Some(p) = player else { return false };
      let Some(max) = gate.get("max").and_then(|v| v.as_f64()) else {
        return false;
      };
      (p.health as f64) <= max
    }
    "attackedLeaderLastTurn" => player.is_some_and(|p| p.cold.attacked_leader_last_turn),
    "superEvolveUnlocked" => player.is_some_and(|p| p.super_evolve_unlocked),
    "costCoverage" => {
      let (Some(from_f), Some(to_f)) = (
        gate.get("from").and_then(|v| v.as_f64()),
        gate.get("to").and_then(|v| v.as_f64()),
      ) else {
        return false;
      };
      if from_f > to_f {
        return false;
      }
      let mask = player
        .and_then(|p| p.counters.get("costUsed").copied())
        .unwrap_or(0);
      let mut need = 0_i32;
      let lo = (from_f.trunc() as i32).max(0);
      let hi = (to_f.trunc() as i32).min(30);
      for c in lo..=hi {
        need |= 1_i32 << c;
      }
      need != 0 && (mask & need) == need
    }
    "noAttackThisTurn" => !player.is_some_and(|p| p.attacked_this_turn),
    "deckUnique" => player.and_then(|p| p.cold.deck_unique) == Some(true),
    "handCount" => {
      let n = player.map_or(0_f64, |p| {
        p.hand
          .as_ref()
          .map_or(p.hand_count as f64, |h| h.len() as f64)
      });
      let lo = gate.get("min").and_then(|v| v.as_f64());
      let hi = gate.get("max").and_then(|v| v.as_f64());
      if lo.is_none() && hi.is_none() {
        return false;
      }
      if lo.is_some_and(|l| n < l) {
        return false;
      }
      if hi.is_some_and(|h| n > h) {
        return false;
      }
      true
    }
    "handSameCost" => {
      let Some(p) = player else { return false };
      let Some(need) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      if need <= 0.0 {
        return false;
      }
      let costs: Vec<i32> = if let Some(h) = p.hand.as_ref() {
        h.iter().map(|c| c.original_cost.unwrap_or(c.cost)).collect()
      } else if let Some(hc) = p.cold.hand_costs.as_ref() {
        hc.clone()
      } else {
        return false;
      };
      let mut seen: HashMap<i32, i32> = HashMap::new();
      for cost in costs {
        let cnt = seen.entry(cost).or_insert(0);
        *cnt += 1;
        if (*cnt as f64) >= need {
          return true;
        }
      }
      false
    }
    "boardHasName" => {
      let Some(p) = player else { return false };
      let name = gate.get("name").and_then(|v| v.as_str()).unwrap_or("");
      if name.is_empty() {
        return false;
      }
      p.board.iter().any(|u| (!u.health_defined || u.health > 0) && u.name.as_ref() == name)
        || p.amulets.iter().any(|u| (!u.health_defined || u.health > 0) && u.name.as_ref() == name)
    }
    "cardCostNot" => {
      let Some(not_val) = gate.get("value").and_then(|v| v.as_f64()) else {
        return false;
      };
      let cost = self_unit
        .map(|u| u.cost as f64)
        .or_else(|| ctx.card.map(|c| c.cost as f64));
      cost.is_some_and(|c| c != not_val)
    }
    "cardCostEq" => {
      let Some(want) = gate.get("value").and_then(|v| v.as_f64()) else {
        return false;
      };
      let cost = self_unit
        .map(|u| u.cost as f64)
        .or_else(|| ctx.card.map(|c| c.cost as f64));
      cost.is_some_and(|c| c == want)
    }
    "activatedTribe" => {
      let Some(p) = player else { return false };
      let tribe = gate.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      if tribe.is_empty() {
        !p.activated_tribes_this_turn.is_empty()
      } else {
        p.activated_tribes_this_turn.contains(tribe)
      }
    }
    "counter" => {
      let key = gate.get("key").and_then(|v| v.as_str()).unwrap_or("");
      if key.is_empty() {
        return false;
      }
      let n = player
        .and_then(|p| p.counters.get(key).copied())
        .unwrap_or(0) as f64;
      let min = gate.get("min").and_then(|v| v.as_f64());
      let max = gate.get("max").and_then(|v| v.as_f64());
      if max.is_some_and(|h| n > h) {
        return false;
      }
      if min.is_some_and(|l| n < l) {
        return false;
      }
      min.is_some() || max.is_some()
    }
    "ougi" => {
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      player.and_then(|p|p.counters.get("currentOugi")).copied().unwrap_or(0) as f64 >= min
    }
    "earthSigil" => {
      let Some(p) = player else { return false };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let kw = gate.get("keyword").and_then(|v| v.as_str());
      (earth_sigil_total(p, kw) as f64) >= min
    }
    "ownAmuletCount" => {
      let Some(p) = player else { return false };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let cnt = p.amulets.iter().filter(|u| !u.health_defined || u.health > 0).count();
      (cnt as f64) >= min
    }
    "maxPp" => {
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let mr = player.map_or(0, |p| p.max_resource);
      (mr as f64) >= min
    }
    "bothMaxPp" => {
      let (Some(p), Some(f)) = (player, foe) else {
        return false;
      };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      (p.max_resource as f64) >= min && (f.max_resource as f64) >= min
    }
    "handSpellCount" => {
      let Some(p) = player else { return false };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let n = if let Some(h) = p.hand.as_ref() {
        h.iter()
          .filter(|c| c.card_type == Some(CardType::Spell))
          .count() as f64
      } else if let Some(sc) = p.cold.hand_spell_count {
        sc as f64
      } else {
        return false;
      };
      n >= min
    }
    "handTribeAmulet" => {
      let Some(p) = player else { return false };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let tribe = gate.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      if tribe.is_empty() {
        return false;
      }
      let ty = gate
        .get("type")
        .and_then(|v| v.as_str())
        .and_then(CardType::from_str_opt)
        .unwrap_or(CardType::Amulet);
      let n = if let Some(h) = p.hand.as_ref() {
        h.iter()
          .filter(|c| {
            c.card_type == Some(ty)
              && c.tribe
                .as_ref()
                .is_some_and(|ts| ts.iter().any(|t| t == tribe))
          })
          .count() as f64
      } else if let Some(map) = p.cold.hand_tribe_amulet_counts.as_ref() {
        map.get(tribe).copied().unwrap_or(0) as f64
      } else {
        return false;
      };
      n >= min
    }
    "cardX" => {
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let xv = if let Some(u) = self_unit {
        u.x
      } else if let (Some(c), Some(reg)) = (ctx.card, ctx.reg) {
        card_x_value(c, player, reg)
      } else {
        0
      };
      (xv as f64) >= min
    }
    "enterByName" => {
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let name = gate.get("name").and_then(|v| v.as_str()).unwrap_or("");
      if name.is_empty() {
        return false;
      }
      let n = player
        .and_then(|p| p.counters.get(&format!("enter:{}", name)).copied())
        .unwrap_or(0);
      (n as f64) >= min
    }
    "sourceFused" => {
      let fc = self_unit
        .map(|u| u.fused_count)
        .or_else(|| ctx.card.map(|c| c.fused))
        .unwrap_or(0);
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      (fc as f64) >= min
    }
    "enterTribeDistinct" => {
      let Some(p) = player else { return false };
      let Some(min) = gate.get("min").and_then(|v| v.as_f64()) else {
        return false;
      };
      let tribe = gate.get("tribe").and_then(|v| v.as_str()).unwrap_or("");
      let mut n = 0_i32;
      for tribes in p.enter_log.values() {
        if !tribe.is_empty() && !tribes.iter().any(|t| t == tribe) {
          continue;
        }
        n += 1;
      }
      (n as f64) >= min
    }
    _ => false,
  }
}

pub fn consume_gate_sig(gate: Option<&Value>, ruleset: &Ruleset) -> Option<String> {
  let obj = gate?.as_object()?;
  if obj.get("consume").and_then(|v| v.as_bool()) != Some(true) {
    return None;
  }
  let min = obj.get("min").and_then(|v| v.as_f64())?;
  if !min.is_finite() || min < 0.0 {
    return None;
  }
  let src = obj.get("src").and_then(|v| v.as_str()).unwrap_or("");
  if src == "counter" {
    let key = obj.get("key").and_then(|v| v.as_str()).unwrap_or("");
    if key.is_empty() {
      None
    } else {
      Some(format!("counter|{}|{}", key, min))
    }
  } else if src == "earthSigil" {
    let kw = obj
      .get("keyword")
      .and_then(|v| v.as_str())
      .filter(|s| !s.is_empty())
      .or_else(|| ruleset.earth_sigil_keyword())
      .unwrap_or("");
    Some(format!("earthSigil|{}|{}", kw, min))
  } else {
    None
  }
}

pub fn gate_satisfied(
  gate: Option<&Value>,
  self_p: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  ruleset: &Ruleset,
  spent: &HashSet<String>,
  ctx: &GateCtx<'_>,
) -> bool {
  if let Some(sig) = consume_gate_sig(gate, ruleset) {
    if spent.contains(&sig) {
      return true;
    }
  }
  gate_passes(gate, self_p, self_unit, foe, ctx)
}

pub fn pay_consume_gate(
  gate: Option<&Value>,
  self_p: &mut PlayerState,
  ruleset: &Ruleset,
  spent: &mut HashSet<String>,
) -> bool {
  let Some(obj) = gate.and_then(|g| g.as_object()) else {
    return false;
  };
  let Some(min_f) = obj.get("min").and_then(|v| v.as_f64()) else {
    return false;
  };
  if !min_f.is_finite() || min_f < 0.0 {
    return false;
  }
  let min = min_f as i32;
  let Some(sig) = consume_gate_sig(gate, ruleset) else {
    return false;
  };
  if spent.contains(&sig) {
    return true;
  }
  let src = obj.get("src").and_then(|v| v.as_str()).unwrap_or("");
  if src == "counter" {
    let key = obj.get("key").and_then(|v| v.as_str()).unwrap_or("");
    if key.is_empty() {
      return false;
    }
    let cur = self_p.counters.get(key).copied().unwrap_or(0);
    if cur < min {
      return false;
    }
    add_counter(self_p, key, -min);
    spent.insert(sig);
    return true;
  }
  if src == "earthSigil" {
    let kw = obj
      .get("keyword")
      .and_then(|v| v.as_str())
      .filter(|s| !s.is_empty())
      .or_else(|| ruleset.earth_sigil_keyword());
    let (ok, _) = consume_earth_sigil(self_p, min, kw);
    if !ok {
      return false;
    }
    spent.insert(sig);
    return true;
  }
  false
}

pub fn evolve_by_effect(unit: &mut Unit, mode: &str, ruleset: &Ruleset) -> bool {
  let Some(evo) = ruleset.evolution.as_ref() else {
    return false;
  };
  let Some(by_eff) = evo.by_effect.as_ref() else {
    return false;
  };
  let want = if mode == "super" { "super" } else { "normal" };
  if !by_eff.modes.iter().any(|m| m == want) {
    return false;
  }
  if by_eff.requires_target_not_evolved && unit.evolved {
    return false;
  }
  let Some(spec) = (if want == "super" {
    evo.super_evolve.as_ref()
  } else {
    evo.evolve.as_ref()
  }) else {
    return false;
  };

  unit.attack += spec.atk;
  unit.max_health += spec.life;
  unit.health += spec.life;
  unit.evolved = true;
  if want == "super" {
    unit.super_evolved = true;
    if SUPER_EVOLVE_IMMUNE {
      unit.temp_grants |= grant_flags::IMMUNE_DAMAGE | grant_flags::IMMUNE_DESTROY;
    }
  }
  unit.grants |= spec.grants_mask;
  if (spec.grants_mask & grant_flags::RUSH) != 0 && !unit.has_attacked_this_turn {
    unit.can_attack = true;
  }
  true
}

pub fn transform_artifact(
  card: &mut HandCard,
  material: &HandCard,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) {
  let id = match card.cid_num() {
    90071210 => "90072110",
    90071220 => "90072120",
    90072110 | 90072120 => match material.cost {
      1 => "90073110",
      2 => "90073120",
      3.. => "90073130",
      _ => return,
    },
    _ => return,
  };
  if let Some(sc) = reg.get_by_id(id) {
    *card = super::deck::DeckCard::from_static(sc).to_hand_card(ruleset);
  }
}

pub fn fusion_material_ok(mat: &HandCard, material: Option<&str>) -> bool {
  let Some(mat_kind) = material else {
    return true;
  };
  if mat_kind.is_empty() || mat_kind == "any" {
    return true;
  }
  let has_cls = !mat.cls.is_empty();
  let has_tribe = mat.tribe.is_some();
  let by_tribe = |want: &str| -> bool {
    if has_tribe {
      mat
        .tribe
        .as_ref()
        .is_some_and(|ts| ts.iter().any(|t| t.contains(want)))
    } else {
      true
    }
  };
  match mat_kind {
    "elf" => {
      if has_cls {
        mat.cls.contains("精灵")
      } else {
        true
      }
    }
    "treasure" => by_tribe("财宝"),
    "artifactAmulet" => mat.card_type==Some(CardType::Amulet) && has_tribe && by_tribe("创造物"),
    "creature" => has_tribe && by_tribe("创造物"),
    "machine" => by_tribe("机械"),
    "nature" => by_tribe("自然"),
    "amulet" => match mat.card_type {
      Some(CardType::Amulet) => true,
      Some(CardType::Follower) | Some(CardType::Spell) => false,
      _ => match mat.type_id {
        Some(2) | Some(3) => true,
        Some(_) => false,
        None => true,
      },
    },
    _ => true,
  }
}

#[inline]
pub fn cls_name_matches(a: &str, b: &str) -> bool {
  let x = a.trim();
  let y = b.trim();
  if x.is_empty() || y.is_empty() {
    return false;
  }
  x == y || x.starts_with(y) || y.starts_with(x)
}

pub fn unit_grants_for(
  card: &HandCard,
  ruleset: &Ruleset,
  player: Option<&PlayerState>,
  reg: &CardRegistry,
) -> u32 {
  if card.silenced {
    return 0;
  }
  if card.custom_effects.is_none() {
    let sc_opt = card
      .card_idx
      .and_then(|i| reg.cards.get(i as usize))
      .or_else(|| {
        if card.card_id.is_empty() {
          None
        } else {
          reg.get_by_id(&card.card_id)
        }
      });
    if sc_opt.is_some_and(|sc| !sc.has_gated_or_deferred_grant) {
      if card.keywords.is_empty() {
        return 0;
      }
      let mut out_mask = 0_u32;
      for k in card.keywords.iter() {
        out_mask |= ruleset.grants_mask_of(k);
      }
      return out_mask;
    }
  }
  let eff = effects_of_card(card, reg);
  let mut gated: HashMap<String, Vec<Value>> = HashMap::new();
  if let Some(arr) = eff
    .and_then(|e| e.get("onPlay"))
    .and_then(|p| p.get("grant"))
    .and_then(|g| g.as_array())
  {
    for g in arr {
      let Some(kw) = g.get("keyword").and_then(|v| v.as_str()) else {
        continue;
      };
      let Some(gate) = g.get("gate") else {
        continue;
      };
      if gate.is_null() {
        continue;
      }
      let to = g.get("to").and_then(|v| v.as_str()).unwrap_or("selfUnit");
      if to != "selfUnit" {
        continue;
      }
      gated.entry(kw.to_string()).or_default().push(gate.clone());
    }
  }

  let mut deferred: HashSet<String> = HashSet::new();
  for phase in [
    "onEvolve",
    "onSuperEvolve",
    "onAttack",
    "onTurnEnd",
    "lastWords",
    "onEnhance",
  ] {
    if let Some(arr) = eff
      .and_then(|e| e.get(phase))
      .and_then(|p| p.get("grant"))
      .and_then(|g| g.as_array())
    {
      for g in arr {
        let Some(kw) = g.get("keyword").and_then(|v| v.as_str()) else {
          continue;
        };
        let to = g.get("to").and_then(|v| v.as_str()).unwrap_or("selfUnit");
        if to != "selfUnit" {
          continue;
        }
        deferred.insert(kw.to_string());
      }
    }
  }

  let mut out_mask = 0_u32;
  for k in card.keywords.iter() {
    if !gated.contains_key(k) && !deferred.contains(k) {
      out_mask |= ruleset.grants_mask_of(k);
    }
  }
  if let Some(p) = player {
    let ctx = GateCtx {
      ruleset: Some(ruleset),
      reg: Some(reg),
      ..GateCtx::default()
    };
    for (kw, gates) in &gated {
      if gates
        .iter()
        .any(|gt| gate_passes(Some(gt), Some(p), None, None, &ctx))
      {
        out_mask |= ruleset.grants_mask_of(kw);
      }
    }
  }
  out_mask
}

#[derive(Debug, Clone)]
pub struct HandCopyEntry {
  pub hand_index: usize,
  pub cost: i32,
  pub tribe: Vec<String>,
  pub cls: String,
  pub follower: bool,
}

pub fn summon_hand_copy_pool(
  entries: &[HandCopyEntry],
  where_obj: Option<&Value>,
) -> Vec<HandCopyEntry> {
  let w = where_obj.and_then(|v| v.as_object());
  let max_cost = w
    .and_then(|m| m.get("maxCost"))
    .and_then(|v| v.as_f64())
    .map(|f| f as i32);
  let min_cost = w
    .and_then(|m| m.get("minCost"))
    .and_then(|v| v.as_f64())
    .map(|f| f as i32);
  let tribe = w
    .and_then(|m| m.get("tribe"))
    .and_then(|v| v.as_str())
    .map(|s| s.to_string());
  let cls = w
    .and_then(|m| m.get("cls"))
    .and_then(|v| v.as_str())
    .map(|s| s.to_string());

  let mut out: Vec<HandCopyEntry> = entries
    .iter()
    .filter(|e| {
      if !e.follower {
        return false;
      }
      if max_cost.is_some_and(|mx| e.cost > mx) {
        return false;
      }
      if min_cost.is_some_and(|mn| e.cost < mn) {
        return false;
      }
      if let Some(tr) = tribe.as_deref() {
        if !e.tribe.iter().any(|t| t == tr) {
          return false;
        }
      }
      if let Some(c) = cls.as_deref() {
        if !cls_name_matches(&e.cls, c) {
          return false;
        }
      }
      true
    })
    .cloned()
    .collect();

  // Rust slice::sort 是稳定归并排序，与 JS Array.prototype.sort 一致
  out.sort_by(|x, y| y.cost.cmp(&x.cost));
  out
}
