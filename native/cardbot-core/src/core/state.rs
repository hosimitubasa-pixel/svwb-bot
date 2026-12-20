use crate::core::registry::CardRegistry;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Map, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

#[inline]
pub fn empty_arc_str() -> Arc<str> {
  static EMPTY: OnceLock<Arc<str>> = OnceLock::new();
  EMPTY.get_or_init(|| Arc::from("")).clone()
}

#[inline]
pub fn empty_arc_vec() -> Arc<Vec<String>> {
  static EMPTY: OnceLock<Arc<Vec<String>>> = OnceLock::new();
  EMPTY.get_or_init(|| Arc::new(Vec::new())).clone()
}

#[derive(Debug, Clone, Eq)]
pub enum CounterKey {
  Static(&'static str),
  Shared(Arc<str>),
}

impl Default for CounterKey {
  #[inline]
  fn default() -> Self {
    Self::Static("")
  }
}

impl PartialEq for CounterKey {
  #[inline]
  fn eq(&self, other: &Self) -> bool {
    self.as_str() == other.as_str()
  }
}

impl std::hash::Hash for CounterKey {
  #[inline]
  fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
    self.as_str().hash(state);
  }
}

impl CounterKey {
  #[inline]
  pub fn as_str(&self) -> &str {
    match self {
      Self::Static(s) => s,
      Self::Shared(a) => a.as_ref(),
    }
  }
}

#[inline]
pub fn intern_counter_key(k: &str) -> CounterKey {
  match k {
    "combo" => CounterKey::Static("combo"),
    "cemetery" => CounterKey::Static("cemetery"),
    "spellboost" => CounterKey::Static("spellboost"),
    "collab" => CounterKey::Static("collab"),
    "spells_played" => CounterKey::Static("spells_played"),
    "earthSigil" => CounterKey::Static("earthSigil"),
    "earth_rite" => CounterKey::Static("earth_rite"),
    "evo" => CounterKey::Static("evo"),
    "played" => CounterKey::Static("played"),
    "costUsed" => CounterKey::Static("costUsed"),
    _ => CounterKey::Shared(Arc::from(k)),
  }
}

#[inline]
pub fn intern_tribe_key(k: &str) -> CounterKey {
  match k {
    "*" => CounterKey::Static("*"),
    "证据" => CounterKey::Static("证据"),
    "土之印" => CounterKey::Static("土之印"),
    "机械" => CounterKey::Static("机械"),
    "自然" => CounterKey::Static("自然"),
    "财宝" => CounterKey::Static("财宝"),
    "人偶" => CounterKey::Static("人偶"),
    "创造物" => CounterKey::Static("创造物"),
    "妖精" => CounterKey::Static("妖精"),
    "士兵" => CounterKey::Static("士兵"),
    "指挥官" => CounterKey::Static("指挥官"),
    "学院" => CounterKey::Static("学院"),
    "宴乐" => CounterKey::Static("宴乐"),
    "武装" => CounterKey::Static("武装"),
    "象棋" => CounterKey::Static("象棋"),
    "八狱" => CounterKey::Static("八狱"),
    "死者" => CounterKey::Static("死者"),
    _ => CounterKey::Shared(Arc::from(k)),
  }
}

/// 栈内联已启动护符种族集合（<=4 个零堆分配，保持插入顺序对齐 JSON 对拍）。
///
/// 该字段原属 `PlayerCold`，每次 ACTIVATE 写入都会经 `Arc::make_mut` 深拷
/// 整副墓地（`cemetery_entries` 里每条含 2 个 `String` + 1 个 `Vec<String>`）；
/// 移到 `PlayerState` 本体后搜索期 `PlayerCold` 恒为只读零拷贝。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivatedTribes {
  inline: [CounterKey; 4],
  len: u8,
  overflow: Option<Box<Vec<CounterKey>>>,
}

impl Default for ActivatedTribes {
  #[inline]
  fn default() -> Self {
    Self {
      inline: std::array::from_fn(|_| CounterKey::Static("")),
      len: 0,
      overflow: None,
    }
  }
}

impl ActivatedTribes {
  #[inline]
  pub fn is_empty(&self) -> bool {
    self.len == 0 && self.overflow.as_deref().is_none_or(|v| v.is_empty())
  }

  #[inline]
  pub fn len(&self) -> usize {
    (self.len as usize) + self.overflow.as_deref().map_or(0, Vec::len)
  }

  #[inline]
  pub fn contains(&self, s: &str) -> bool {
    let ilen = (self.len as usize).min(4);
    for k in &self.inline[..ilen] {
      if k.as_str() == s {
        return true;
      }
    }
    if let Some(ov) = self.overflow.as_deref() {
      for k in ov {
        if k.as_str() == s {
          return true;
        }
      }
    }
    false
  }

  #[inline]
  pub fn push_str(&mut self, s: &str) {
    if self.contains(s) {
      return;
    }
    let key = intern_tribe_key(s);
    let ilen = self.len as usize;
    if ilen < 4 {
      self.inline[ilen] = key;
      self.len = (ilen + 1) as u8;
    } else {
      self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)))
        .push(key);
    }
  }

  #[inline]
  pub fn iter(&self) -> impl Iterator<Item = &str> {
    let ilen = (self.len as usize).min(4);
    self.inline[..ilen].iter().map(CounterKey::as_str).chain(
      self
        .overflow
        .as_deref()
        .into_iter()
        .flat_map(|v| v.iter().map(CounterKey::as_str)),
    )
  }
}

pub type SmallHandCounters = SmallCounters<1>;
pub type SmallPlayerCounters = SmallCounters<8>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SmallCounters<const N: usize = 4> {
  inline: [(CounterKey, i32); N],
  len: u8,
  overflow: Option<Box<Vec<(CounterKey, i32)>>>,
}

impl<const N: usize> Default for SmallCounters<N> {
  #[inline]
  fn default() -> Self {
    Self {
      inline: std::array::from_fn(|_| (CounterKey::Static(""), 0)),
      len: 0,
      overflow: None,
    }
  }
}

pub struct SmallCountersIter<'a> {
  inline: &'a [(CounterKey, i32)],
  overflow: &'a [(CounterKey, i32)],
  idx: usize,
}

#[derive(Debug, Clone, Copy)]
pub struct CounterView<'a> {
  inline: &'a [(CounterKey, i32)],
  overflow: &'a [(CounterKey, i32)],
}

impl<'a> CounterView<'a> {
  #[inline]
  pub fn get(&self, key: &str) -> Option<i32> {
    for (k, v) in self.inline {
      if k.as_str() == key {
        return Some(*v);
      }
    }
    for (k, v) in self.overflow {
      if k.as_str() == key {
        return Some(*v);
      }
    }
    None
  }
}

impl<'a> Iterator for SmallCountersIter<'a> {
  type Item = (&'a str, i32);

  #[inline]
  fn next(&mut self) -> Option<Self::Item> {
    let ilen = self.inline.len();
    if self.idx < ilen {
      let (k, v) = &self.inline[self.idx];
      self.idx += 1;
      Some((k.as_str(), *v))
    } else {
      let oi = self.idx - ilen;
      if oi < self.overflow.len() {
        let (k, v) = &self.overflow[oi];
        self.idx += 1;
        Some((k.as_str(), *v))
      } else {
        None
      }
    }
  }
}

impl<const N: usize> SmallCounters<N> {
  #[inline]
  pub fn new() -> Self {
    Self::default()
  }

  #[inline]
  pub fn with_capacity(_cap: usize) -> Self {
    Self::default()
  }

  #[inline]
  pub fn is_empty(&self) -> bool {
    self.len == 0 && self.overflow.as_deref().is_none_or(Vec::is_empty)
  }

  #[inline]
  pub fn len(&self) -> usize {
    (self.len as usize) + self.overflow.as_deref().map_or(0, Vec::len)
  }

  #[inline]
  pub fn clear(&mut self) {
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      self.inline[i] = (CounterKey::Static(""), 0);
    }
    self.len = 0;
    self.overflow = None;
  }

  #[inline]
  pub fn contains_key(&self, key: &str) -> bool {
    self.get(key).is_some()
  }

  #[inline]
  pub fn get(&self, key: &str) -> Option<&i32> {
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      if self.inline[i].0.as_str() == key {
        return Some(&self.inline[i].1);
      }
    }
    if let Some(ov) = self.overflow.as_deref() {
      for (k, v) in ov {
        if k.as_str() == key {
          return Some(v);
        }
      }
    }
    None
  }

  #[inline]
  pub fn insert_key(&mut self, key: CounterKey, val: i32) -> Option<i32> {
    let ks = key.as_str();
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      if self.inline[i].0.as_str() == ks {
        let old = self.inline[i].1;
        self.inline[i].1 = val;
        return Some(old);
      }
    }
    if let Some(ov) = self.overflow.as_deref_mut() {
      for (k, v) in ov.iter_mut() {
        if k.as_str() == ks {
          let old = *v;
          *v = val;
          return Some(old);
        }
      }
    }
    if ilen < N {
      self.inline[ilen] = (key, val);
      self.len = (ilen + 1) as u8;
    } else {
      self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)))
        .push((key, val));
    }
    None
  }

  #[inline]
  pub fn insert(&mut self, key: impl AsRef<str>, val: i32) -> Option<i32> {
    let ks = key.as_ref();
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      if self.inline[i].0.as_str() == ks {
        let old = self.inline[i].1;
        self.inline[i].1 = val;
        return Some(old);
      }
    }
    if let Some(ov) = self.overflow.as_deref_mut() {
      for (k, v) in ov.iter_mut() {
        if k.as_str() == ks {
          let old = *v;
          *v = val;
          return Some(old);
        }
      }
    }
    let key_owned = intern_counter_key(ks);
    if ilen < N {
      self.inline[ilen] = (key_owned, val);
      self.len = (ilen + 1) as u8;
    } else {
      self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)))
        .push((key_owned, val));
    }
    None
  }

  #[inline]
  pub fn add_key(&mut self, key: CounterKey, delta: i32) -> i32 {
    let ks = key.as_str();
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      if self.inline[i].0.as_str() == ks {
        self.inline[i].1 += delta;
        return self.inline[i].1;
      }
    }
    if let Some(ov) = self.overflow.as_deref_mut() {
      for (k, v) in ov.iter_mut() {
        if k.as_str() == ks {
          *v += delta;
          return *v;
        }
      }
    }
    if ilen < N {
      self.inline[ilen] = (key, delta);
      self.len = (ilen + 1) as u8;
    } else {
      self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)))
        .push((key, delta));
    }
    delta
  }

  #[inline]
  pub fn add(&mut self, key: &str, delta: i32) -> i32 {
    let ilen = (self.len as usize).min(N);
    for i in 0..ilen {
      if self.inline[i].0.as_str() == key {
        self.inline[i].1 += delta;
        return self.inline[i].1;
      }
    }
    if let Some(ov) = self.overflow.as_deref_mut() {
      for (k, v) in ov.iter_mut() {
        if k.as_str() == key {
          *v += delta;
          return *v;
        }
      }
    }
    let key_owned = intern_counter_key(key);
    if ilen < N {
      self.inline[ilen] = (key_owned, delta);
      self.len = (ilen + 1) as u8;
    } else {
      self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)))
        .push((key_owned, delta));
    }
    delta
  }

  #[inline]
  pub fn entry_or_insert(&mut self, key: impl AsRef<str>, default: i32) -> &mut i32 {
    let ks = key.as_ref();
    let ilen = (self.len as usize).min(N);
    if let Some(pos) = (0..ilen).find(|&i| self.inline[i].0.as_str() == ks) {
      return &mut self.inline[pos].1;
    }
    if let Some(ov) = self.overflow.as_deref() {
      if let Some(pos) = ov.iter().position(|(k, _)| k.as_str() == ks) {
        return &mut self.overflow.as_deref_mut().unwrap()[pos].1;
      }
    }
    let key_owned = intern_counter_key(ks);
    if ilen < N {
      self.inline[ilen] = (key_owned, default);
      self.len = (ilen + 1) as u8;
      &mut self.inline[ilen].1
    } else {
      let ov = self
        .overflow
        .get_or_insert_with(|| Box::new(Vec::with_capacity(4)));
      ov.push((key_owned, default));
      let last = ov.len() - 1;
      &mut ov[last].1
    }
  }

  #[inline]
  pub fn remove(&mut self, key: &str) -> Option<i32> {
    let ilen = (self.len as usize).min(N);
    if let Some(pos) = (0..ilen).find(|&i| self.inline[i].0.as_str() == key) {
      let old = self.inline[pos].1;
      if let Some(ov) = self.overflow.as_deref_mut() {
        if let Some(replacement) = ov.pop() {
          self.inline[pos] = replacement;
          if ov.is_empty() {
            self.overflow = None;
          }
          return Some(old);
        }
      }
      let new_len = ilen - 1;
      if pos != new_len {
        self.inline[pos] = std::mem::take(&mut self.inline[new_len]);
      } else {
        self.inline[pos] = (CounterKey::Static(""), 0);
      }
      self.len = new_len as u8;
      return Some(old);
    }
    if let Some(ov) = self.overflow.as_deref_mut() {
      if let Some(pos) = ov.iter().position(|(k, _)| k.as_str() == key) {
        let old = ov.swap_remove(pos).1;
        if ov.is_empty() {
          self.overflow = None;
        }
        return Some(old);
      }
    }
    None
  }

  #[inline]
  pub fn view(&self) -> CounterView<'_> {
    let ilen = (self.len as usize).min(N);
    CounterView {
      inline: &self.inline[..ilen],
      overflow: self.overflow.as_deref().map_or(&[], Vec::as_slice),
    }
  }

  #[inline]
  pub fn iter(&self) -> SmallCountersIter<'_> {
    let ilen = (self.len as usize).min(N);
    SmallCountersIter {
      inline: &self.inline[..ilen],
      overflow: self.overflow.as_deref().map_or(&[], Vec::as_slice),
      idx: 0,
    }
  }

  #[inline]
  pub fn iter_mut(&mut self) -> impl Iterator<Item = &mut i32> {
    let ilen = (self.len as usize).min(N);
    self.inline[..ilen]
      .iter_mut()
      .map(|(_, v)| v)
      .chain(self.overflow.iter_mut().flat_map(|ov| ov.iter_mut().map(|(_, v)| v)))
  }
}

impl<'a, const N: usize> IntoIterator for &'a SmallCounters<N> {
  type Item = (&'a str, i32);
  type IntoIter = SmallCountersIter<'a>;

  #[inline]
  fn into_iter(self) -> Self::IntoIter {
    self.iter()
  }
}

fn deserialize_opt_arc_str<'de, D>(deserializer: D) -> Result<Option<Arc<str>>, D::Error>
where
  D: Deserializer<'de>,
{
  let opt = Option::<String>::deserialize(deserializer)?;
  Ok(opt.map(Arc::from))
}

fn serialize_opt_arc_str<S>(val: &Option<Arc<str>>, serializer: S) -> Result<S::Ok, S::Error>
where
  S: serde::Serializer,
{
  match val {
    Some(s) => serializer.serialize_str(s.as_ref()),
    None => serializer.serialize_none(),
  }
}

#[inline]
pub fn parse_card_id_num(s: &str) -> u32 {
  if s.is_empty() {
    0
  } else {
    s.parse::<u32>().unwrap_or(0)
  }
}

/// 反序列化兼容字符串或整数的 ID（如 `"10832110"` 或 `10832110`）。
pub fn deserialize_opt_string_or_int<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
  D: Deserializer<'de>,
{
  let val = Option::<Value>::deserialize(deserializer)?;
  match val {
    None | Some(Value::Null) => Ok(None),
    Some(Value::String(s)) => Ok(Some(s)),
    Some(Value::Number(n)) => Ok(Some(n.to_string())),
    Some(other) => Ok(Some(other.to_string())),
  }
}

pub fn deserialize_opt_key_cards<'de, D>(deserializer: D) -> Result<Option<Vec<String>>, D::Error>
where
  D: Deserializer<'de>,
{
  let val = Option::<Vec<Value>>::deserialize(deserializer)?;
  match val {
    None => Ok(None),
    Some(arr) => {
      let mut out = Vec::with_capacity(arr.len());
      for v in arr {
        match v {
          Value::String(s) => out.push(s),
          Value::Number(n) => out.push(n.to_string()),
          Value::Null => {}
          other => out.push(other.to_string()),
        }
      }
      Ok(Some(out))
    }
  }
}

/// 兼容 `tribe` 字段为 `null`、`"证据"` 或 `["证据"]`。
pub fn deserialize_string_or_vec<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
  D: Deserializer<'de>,
{
  let val = Option::<Value>::deserialize(deserializer)?;
  match val {
    None | Some(Value::Null) => Ok(Vec::new()),
    Some(Value::String(s)) => Ok(vec![s]),
    Some(Value::Array(arr)) => Ok(
      arr
        .into_iter()
        .filter_map(|v| match v {
          Value::String(s) => Some(s),
          Value::Number(n) => Some(n.to_string()),
          Value::Null => None,
          other => Some(other.to_string()),
        })
        .collect(),
    ),
    Some(other) => Ok(vec![other.to_string()]),
  }
}

/// 全量 17 位场面标记 bitflags（对齐 `svwb.json` + `states.js` + `step-engine.js` + `damage.js`）。
pub mod grant_flags {
  pub const CAN_HIT_LEADER: u32 = 1 << 0;
  pub const RUSH: u32 = 1 << 1;
  pub const GUARD: u32 = 1 << 2;
  pub const STEALTH: u32 = 1 << 3;
  pub const WARD: u32 = 1 << 4;
  pub const AURA: u32 = 1 << 5;
  pub const BARRIER: u32 = 1 << 6;
  pub const DESTROY: u32 = 1 << 7;
  pub const BANE: u32 = 1 << 8;
  pub const DRAIN: u32 = 1 << 9;
  pub const CANT_BE_ATTACKED: u32 = 1 << 10;
  pub const IGNORE_GUARD: u32 = 1 << 11;
  pub const CANNOT_ATTACK: u32 = 1 << 12;
  pub const CANNOT_HIT_FOLLOWER: u32 = 1 << 13;
  pub const CANNOT_HIT_LEADER: u32 = 1 << 14;
  pub const IMMUNE_DAMAGE: u32 = 1 << 15;
  pub const IMMUNE_DESTROY: u32 = 1 << 16;

  #[inline]
  pub fn from_name(name: &str) -> u32 {
    match name {
      "canHitLeader" => CAN_HIT_LEADER,
      "rush" => RUSH,
      "guard" => GUARD,
      "stealth" => STEALTH,
      "ward" => WARD,
      "aura" => AURA,
      "barrier" => BARRIER,
      "destroy" => DESTROY,
      "bane" => BANE,
      "drain" => DRAIN,
      "cantBeAttacked" => CANT_BE_ATTACKED,
      "ignoreGuard" => IGNORE_GUARD,
      "cannotAttack" => CANNOT_ATTACK,
      "cannotHitFollower" => CANNOT_HIT_FOLLOWER,
      "cannotHitLeader" => CANNOT_HIT_LEADER,
      "immuneDamage" => IMMUNE_DAMAGE,
      "immuneDestroy" => IMMUNE_DESTROY,
      _ => 0,
    }
  }

  /// 将中文关键词名或英文 grant 名映射为对应 grant 位掩码
  #[inline]
  pub fn from_keyword(name: &str) -> u32 {
    match name {
      "守护" => GUARD,
      "疾驰" => CAN_HIT_LEADER,
      "突进" => RUSH,
      "潜行" => STEALTH,
      "威慑" => WARD,
      "灵气" => AURA,
      "屏障" => BARRIER,
      "毁灭" => DESTROY,
      "必杀" => BANE,
      "虹吸" | "吸血" => DRAIN,
      "无视守护" => IGNORE_GUARD,
      "无法攻击随从或主战者" => CANNOT_ATTACK,
      "无法攻击随从" => CANNOT_HIT_FOLLOWER,
      "无法攻击主战者" => CANNOT_HIT_LEADER,
      _ => from_name(name),
    }
  }

  pub fn to_names(mask: u32) -> Vec<String> {
    const TABLE: &[(u32, &str)] = &[
      (CAN_HIT_LEADER, "canHitLeader"),
      (RUSH, "rush"),
      (GUARD, "guard"),
      (STEALTH, "stealth"),
      (WARD, "ward"),
      (AURA, "aura"),
      (BARRIER, "barrier"),
      (DESTROY, "destroy"),
      (BANE, "bane"),
      (DRAIN, "drain"),
      (CANT_BE_ATTACKED, "cantBeAttacked"),
      (IGNORE_GUARD, "ignoreGuard"),
      (CANNOT_ATTACK, "cannotAttack"),
      (CANNOT_HIT_FOLLOWER, "cannotHitFollower"),
      (CANNOT_HIT_LEADER, "cannotHitLeader"),
      (IMMUNE_DAMAGE, "immuneDamage"),
      (IMMUNE_DESTROY, "immuneDestroy"),
    ];
    let mut out = Vec::new();
    for &(bit, name) in TABLE {
      if (mask & bit) != 0 {
        out.push(name.to_string());
      }
    }
    out
  }
}

// =========================================================================
// Phase 1 估值专用的轻量反序列化 DTO（保持零回归）
// =========================================================================

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct StateInput {
  pub turn: Option<f64>,
  pub turn_number: Option<f64>,
  pub my_seat: Option<String>,
  pub me: PlayerInput,
  pub opponent: PlayerInput,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExtraPpInput {
  pub available: bool,
  pub pending: bool,
  pub used_this_turn: bool,
  pub uses: Option<f64>,
  pub total: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlayerInput {
  pub hero_class: Option<String>,
  pub health: Option<f64>,
  pub max_health: Option<f64>,
  pub resource: Option<f64>,
  pub max_resource: Option<f64>,
  pub extra_pp: Option<ExtraPpInput>,
  pub hand_count: Option<f64>,
  pub deck_count: Option<f64>,
  pub ep_remaining: Option<f64>,
  pub sep_remaining: Option<f64>,
  pub earth_rite_fired: Option<f64>,
  pub attacked_leader_this_turn: bool,
  pub hand: Option<Vec<Option<HandCardInput>>>,
  pub board: Vec<Option<UnitInput>>,
  pub amulets: Vec<Option<AmuletInput>>,
  pub emblems: Vec<Option<EmblemInput>>,
  pub counters: HashMap<String, f64>,
  pub enter_log: HashMap<String, Vec<String>>,
  pub played_card_ids: Vec<u32>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UnitInput {
  #[serde(skip_serializing_if = "Option::is_none")]
  pub effects: Option<Value>,
  pub destroyed: bool,
  pub expired: bool,
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub card_id: Option<String>,
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub id: Option<String>,
  pub attack: Option<f64>,
  pub atk: Option<f64>,
  pub health: Option<f64>,
  pub life: Option<f64>,
  pub grants: Vec<String>,
  pub keywords: Vec<String>,
  pub evolved: bool,
  pub super_evolved: bool,
  pub silenced: bool,
  pub no_last_words: bool,
}

impl UnitInput {
  #[inline]
  pub fn atk_val(&self) -> f64 {
    self.attack.or(self.atk).unwrap_or(0.0)
  }

  #[inline]
  pub fn hp_val(&self) -> f64 {
    self.health.or(self.life).unwrap_or(0.0)
  }

  #[inline]
  pub fn resolved_card_id(&self) -> Option<&str> {
    self.card_id.as_deref().or(self.id.as_deref())
  }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HandCardInput {
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub card_id: Option<String>,
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub id: Option<String>,
  pub fused: i32,
  #[serde(deserialize_with = "deserialize_string_or_vec")]
  pub fused_kinds: Vec<String>,
  pub name: Option<String>,
  pub cost: Option<f64>,
  pub original_cost: Option<f64>,
  pub attack: Option<f64>,
  pub health: Option<f64>,
  pub text: Option<String>,
  pub silenced: bool,
  pub keywords: Vec<String>,
  #[serde(deserialize_with = "deserialize_string_or_vec")]
  pub tribe: Vec<String>,
  pub counters: HashMap<String, f64>,
  pub effects: Option<Value>,
}

impl HandCardInput {
  #[inline]
  pub fn resolved_card_id(&self) -> Option<&str> {
    self.card_id.as_deref().or(self.id.as_deref())
  }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AmuletInput {
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub card_id: Option<String>,
  #[serde(deserialize_with = "deserialize_opt_string_or_int")]
  pub id: Option<String>,
  pub stack: Option<f64>,
  pub countdown: Option<f64>,
  pub expired: bool,
  pub destroyed: bool,
  pub silenced: bool,
  pub no_last_words: bool,
  pub keywords: Vec<String>,
  #[serde(deserialize_with = "deserialize_string_or_vec")]
  pub tribe: Vec<String>,
}

impl AmuletInput {
  #[inline]
  pub fn resolved_card_id(&self) -> Option<&str> {
    self.card_id.as_deref().or(self.id.as_deref())
  }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EmblemInput {
  pub name: Option<String>,
  pub expired: bool,
  pub countdown: Option<f64>,
  pub remaining: Option<f64>,
}

// =========================================================================
// Phase 2+ 紧凑模拟状态与动作类型
// =========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CardType {
  Follower,
  Amulet,
  Spell,
  Emblem,
}

impl CardType {
  pub fn from_str_opt(s: &str) -> Option<Self> {
    match s {
      "follower" | "minion" => Some(Self::Follower),
      "amulet" => Some(Self::Amulet),
      "spell" => Some(Self::Spell),
      "emblem" => Some(Self::Emblem),
      _ => None,
    }
  }

  pub fn as_str(&self) -> &'static str {
    match self {
      Self::Follower => "follower",
      Self::Amulet => "amulet",
      Self::Spell => "spell",
      Self::Emblem => "emblem",
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Seat {
  #[default]
  First,
  Second,
}

impl Seat {
  pub fn as_str(&self) -> &'static str {
    match self {
      Self::First => "first",
      Self::Second => "second",
    }
  }

  #[inline]
  pub fn other(self) -> Self {
    match self {
      Self::First => Self::Second,
      Self::Second => Self::First,
    }
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ActivePlayer {
  #[default]
  Me,
  Opponent,
}

#[derive(Debug, Clone, Default)]
pub struct ExtraPpState {
  pub available: bool,
  pub pending: bool,
  pub used_this_turn: bool,
  pub uses: i32,
  pub total: Option<i32>,
}

/// 栈内联纹章 ID 集合（绝大多数局面 <= 8 个纹章，零堆分配）。
#[derive(Debug, Clone, Default)]
pub struct EmblemIdSet {
  ids: [u64; 8],
  len: u8,
  overflow: Option<Vec<u64>>,
}

impl EmblemIdSet {
  #[inline]
  pub fn new() -> Self {
    Self::default()
  }

  #[inline]
  pub fn from_emblems(emblems: &[Emblem]) -> Self {
    let mut s = Self::default();
    for e in emblems {
      s.insert(e.eid);
    }
    s
  }

  #[inline]
  pub fn is_empty(&self) -> bool {
    self.len == 0
  }

  #[inline]
  pub fn insert(&mut self, eid: u64) {
    let ilen = self.len as usize;
    if ilen < 8 {
      if !self.ids[..ilen].contains(&eid) {
        self.ids[ilen] = eid;
        self.len = (ilen + 1) as u8;
      }
    } else if !self.ids.contains(&eid) {
      let ov = self.overflow.get_or_insert_with(Vec::new);
      if !ov.contains(&eid) {
        ov.push(eid);
      }
    }
  }

  #[inline]
  pub fn contains(&self, eid: &u64) -> bool {
    let ilen = self.len as usize;
    if self.ids[..ilen].contains(eid) {
      return true;
    }
    self.overflow.as_ref().is_some_and(|v| v.contains(eid))
  }
}

#[derive(Debug, Clone, Default)]
pub struct CemeteryEntry {
  pub card_id: String,
  pub name: String,
  pub cost: i32,
  pub attack: i32,
  pub max_health: i32,
  pub tribe: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct ExpireMark {
  pub at: String,
  pub mode: String,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct TurnEndHurt {
  pub leader: i32,
  pub unit: i32,
}

#[derive(Debug, Clone)]
pub struct HandCard {
  pub card_id: Arc<str>,
  pub card_id_num: u32,
  pub card_idx: Option<u16>,
  pub name: Arc<str>,
  pub cls: Arc<str>,
  /// `None` 表示原对象未提供 `tribe` 字段（fusionMaterialOk 放行）；`Some(vec![])` 表示明确空族。
  pub tribe: Option<Arc<Vec<String>>>,
  pub card_type: Option<CardType>,
  pub type_id: Option<i32>,
  pub cost: i32,
  pub original_cost: Option<i32>,
  pub temp_cost_base: Option<i32>,
  pub attack: i32,
  pub health: i32,
  pub attack_times: i32,
  pub text: Arc<str>,
  pub keywords: Arc<Vec<String>>,
  pub silenced: bool,
  pub no_last_words: bool,
  pub fused: i32,
  pub fused_this_turn: bool,
  pub fused_kinds: Vec<String>,
  pub counters: SmallHandCounters,
  pub custom_effects: Option<Arc<Value>>,
}

impl Default for HandCard {
  fn default() -> Self {
    Self {
      card_id: empty_arc_str(),
      card_id_num: 0,
      card_idx: None,
      name: empty_arc_str(),
      cls: empty_arc_str(),
      tribe: None,
      card_type: None,
      type_id: None,
      cost: 0,
      original_cost: None,
      temp_cost_base: None,
      attack: 0,
      health: 0,
      attack_times: 0,
      text: empty_arc_str(),
      keywords: empty_arc_vec(),
      silenced: false,
      no_last_words: false,
      fused: 0,
      fused_this_turn: false,
      fused_kinds: Vec::new(),
      counters: SmallHandCounters::new(),
      custom_effects: None,
    }
  }
}

#[derive(Debug, Clone, Default)]
pub struct UnitRare {
  pub extra_grants: Vec<String>,
  pub temp_buffs: Vec<(i32, i32)>,
  pub counters: SmallCounters,
  pub sim_fired: HashSet<String>,
  pub custom_effects: Option<Arc<Value>>,
  pub death_summon_self: Option<Value>,
  pub turn_end_hurt: Option<TurnEndHurt>,
  pub expire: Option<ExpireMark>,
  pub unfired: Vec<usize>,
}

#[derive(Debug, Clone, Default)]
pub struct UnitIdentity {
  pub uid: Arc<str>,
  pub card_id: Arc<str>,
  pub name: Arc<str>,
  pub cls: Arc<str>,
  pub tribe: Arc<Vec<String>>,
  pub keywords: Arc<Vec<String>>,
}

// Board copies share the six reference-counted fields until a transformation
// or another effect edits the card identity.
impl std::ops::Deref for Unit {
  type Target = UnitIdentity;
  fn deref(&self) -> &Self::Target { &self.identity }
}

impl std::ops::DerefMut for Unit {
  fn deref_mut(&mut self) -> &mut Self::Target { Arc::make_mut(&mut self.identity) }
}

#[derive(Debug, Clone)]
pub struct Unit {
  pub identity: Arc<UnitIdentity>,
  pub card_id_num: u32,
  pub card_idx: Option<u16>,
  pub card_type: CardType,
  pub cost: i32,
  pub original_cost: i32,
  pub attack: i32,
  pub health: i32,
  pub max_health: i32,
  pub health_defined: bool,
  pub x: i32,
  pub can_attack: bool,
  /// 严格保留三态：`None` 在 JS `unit.summonedThisTurn !== false` 下视作 true。
  pub summoned_this_turn: Option<bool>,
  pub has_attacked_this_turn: bool,
  pub attacked_this_turn: bool,
  pub attacks_per_turn: i32,
  pub attacks_left: i32,
  pub temp_attack_times: i32,
  pub grants: u32,
  pub temp_grants: u32,
  pub evolved: bool,
  pub super_evolved: bool,
  pub silenced: bool,
  pub no_last_words: bool,
  pub has_activated_this_turn: bool,
  pub stat_gain_used_this_turn: bool,
  pub vanished: bool,
  pub vanish_on_leave: bool,
  pub destroyed: bool,
  pub expired: bool,
  pub bounced: bool,
  pub fused_count: i32,
  pub fused_kind_count: i32,
  pub countdown: Option<i32>,
  pub stack: Option<i32>,
  pub rare: Option<Box<UnitRare>>,
}

impl HandCard {
  #[inline]
  pub fn cid_num(&self) -> u32 {
    if self.card_id_num != 0 {
      self.card_id_num
    } else {
      parse_card_id_num(&self.card_id)
    }
  }
}

impl Unit {
  #[inline]
  pub fn cid_num(&self) -> u32 {
    if self.card_id_num != 0 {
      self.card_id_num
    } else {
      parse_card_id_num(&self.card_id)
    }
  }

  #[inline]
  pub fn rare_mut(&mut self) -> &mut UnitRare {
    self.rare.get_or_insert_with(|| Box::new(UnitRare::default()))
  }

  #[inline]
  pub fn extra_grants(&self) -> &[String] {
    self.rare.as_deref().map_or(&[], |r| r.extra_grants.as_slice())
  }

  #[inline]
  pub fn temp_buffs(&self) -> &[(i32, i32)] {
    self.rare.as_deref().map_or(&[], |r| r.temp_buffs.as_slice())
  }

  #[inline]
  pub fn counters_map(&self) -> Option<&SmallCounters> {
    self.rare.as_deref().map(|r| &r.counters)
  }

  #[inline]
  pub fn counter(&self, k: &str) -> i32 {
    self.rare.as_deref().and_then(|r| r.counters.get(k).copied()).unwrap_or(0)
  }

  #[inline]
  pub fn sim_fired_contains(&self, k: &str) -> bool {
    self.rare.as_deref().is_some_and(|r| r.sim_fired.contains(k))
  }

  #[inline]
  pub fn custom_effects(&self) -> Option<&Value> {
    self.rare.as_deref().and_then(|r| r.custom_effects.as_deref())
  }

  #[inline]
  pub fn custom_effects_arc(&self) -> Option<&Arc<Value>> {
    self.rare.as_deref().and_then(|r| r.custom_effects.as_ref())
  }

  #[inline]
  pub fn death_summon_self(&self) -> Option<&Value> {
    self.rare.as_deref().and_then(|r| r.death_summon_self.as_ref())
  }

  #[inline]
  pub fn turn_end_hurt(&self) -> Option<TurnEndHurt> {
    self.rare.as_deref().and_then(|r| r.turn_end_hurt)
  }

  #[inline]
  pub fn expire(&self) -> Option<&ExpireMark> {
    self.rare.as_deref().and_then(|r| r.expire.as_ref())
  }

  #[inline]
  pub fn unfired(&self) -> &[usize] {
    self.rare.as_deref().map_or(&[], |r| r.unfired.as_slice())
  }
}

impl Default for Unit {
  fn default() -> Self {
    static EMPTY: std::sync::OnceLock<Arc<UnitIdentity>> = std::sync::OnceLock::new();
    Self {
      identity: EMPTY.get_or_init(|| Arc::new(UnitIdentity::default())).clone(),
      card_id_num: 0,
      card_idx: None,
      card_type: CardType::Follower,
      cost: 0,
      original_cost: 0,
      attack: 0,
      health: 1,
      max_health: 1,
      health_defined: true,
      x: 0,
      can_attack: false,
      summoned_this_turn: Some(true),
      has_attacked_this_turn: false,
      attacked_this_turn: false,
      attacks_per_turn: 1,
      attacks_left: 1,
      temp_attack_times: 0,
      grants: 0,
      temp_grants: 0,
      evolved: false,
      super_evolved: false,
      silenced: false,
      no_last_words: false,
      has_activated_this_turn: false,
      stat_gain_used_this_turn: false,
      vanished: false,
      vanish_on_leave: false,
      destroyed: false,
      expired: false,
      bounced: false,
      fused_count: 0,
      fused_kind_count: 0,
      countdown: None,
      stack: None,
      rare: None,
    }
  }
}

#[derive(Debug, Clone, Default)]
pub struct Emblem {
  pub eid: u64,
  pub name: String,
  pub countdown: Option<i32>,
  pub expired: bool,
  pub body: String,
  pub stacking: String,
  pub grant_card_id: Option<String>,
  pub unfired: Vec<usize>,
  pub sim_fired: HashSet<String>,
  pub effects: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EnterLog(pub Vec<(Arc<str>, Arc<Vec<String>>)>);

impl EnterLog {
  #[inline]
  pub fn contains_key(&self, k: &str) -> bool {
    self.0.iter().any(|(name, _)| name.as_ref() == k)
  }

  #[inline]
  pub fn get(&self, k: &str) -> Option<&[String]> {
    self
      .0
      .iter()
      .find(|(name, _)| name.as_ref() == k)
      .map(|(_, v)| v.as_slice())
  }

  #[inline]
  pub fn values(&self) -> impl Iterator<Item = &[String]> {
    self.0.iter().map(|(_, v)| v.as_slice())
  }

  #[inline]
  pub fn insert_arc(&mut self, key: Arc<str>, tribes: Arc<Vec<String>>) {
    if let Some((_, slot)) = self
      .0
      .iter_mut()
      .find(|(name, _)| name.as_ref() == key.as_ref())
    {
      *slot = tribes;
    } else {
      self.0.push((key, tribes));
    }
  }

  #[inline]
  pub fn insert(&mut self, key: String, tribes: Vec<String>) {
    self.insert_arc(
      Arc::from(key),
      if tribes.is_empty() {
        empty_arc_vec()
      } else {
        Arc::new(tribes)
      },
    );
  }
}

#[derive(Debug, Clone)]
pub struct PlayerCold {
  pub name: Arc<str>,
  pub hero_class: Arc<str>,
  pub deck_added_count: i32,
  pub deck_unique: Option<bool>,
  pub played_card_ids: Arc<Vec<u32>>,
  /// Own unordered card IDs only. Never serialized or supplied for the rival.
  pub(crate) deck_pool: Option<Arc<Vec<u32>>>,
  pub hand_costs: Option<Vec<i32>>,
  pub hand_spell_count: Option<i32>,
  pub hand_tribe_amulet_counts: Option<HashMap<String, i32>>,
  pub cemetery_is_object: bool,
  pub cemetery_nan: bool,
  pub cemetery_entries: Vec<CemeteryEntry>,
  pub cemetery_names: Vec<String>,
  pub max_ep_remaining: Option<i32>,
  pub max_sep_remaining: Option<i32>,
  pub attacked_leader_last_turn: bool,
  pub pending_effect_evolves: Vec<(Arc<str>, bool)>,
}

impl Default for PlayerCold {
  fn default() -> Self {
    Self {
      name: empty_arc_str(),
      hero_class: empty_arc_str(),
      deck_added_count: 0,
      deck_pool: None,
      played_card_ids: Arc::default(),
      deck_unique: None,
      hand_costs: None,
      hand_spell_count: None,
      hand_tribe_amulet_counts: None,
      cemetery_is_object: false,
      cemetery_nan: false,
      cemetery_entries: Vec::new(),
      cemetery_names: Vec::new(),
      max_ep_remaining: None,
      max_sep_remaining: None,
      attacked_leader_last_turn: false,
      pending_effect_evolves: Vec::new(),
    }
  }
}

#[derive(Debug, Clone)]
pub struct PlayerState {
  pub cold: Arc<PlayerCold>,
  pub enter_log: Arc<EnterLog>,
  pub activated_tribes_this_turn: ActivatedTribes,
  pub health: i32,
  pub max_health: i32,
  pub damage_up: i32,
  pub leader_heal_pulse: i32,
  pub pending_tia_eve: u8,
  pub pending_lufure_fairy: u8,
  pub pending_borale_summon: u8,
  pub resource: i32,
  pub max_resource: i32,
  pub extra_pp: Option<ExtraPpState>,
  pub earth_rite_fired: i32,
  pub deck_count: Option<i32>,
  pub hand_count: i32,
  pub hand: Option<Arc<Vec<Arc<HandCard>>>>,
  pub board: Arc<Vec<Unit>>,
  pub amulets: Arc<Vec<Unit>>,
  pub emblems: Arc<Vec<Emblem>>,
  pub fatigue: i32,
  pub cemetery_count: i32,
  pub ep_remaining: i32,
  pub sep_remaining: i32,
  pub evolved_this_turn: bool,
  pub attacked_this_turn: bool,
  pub attacked_leader_this_turn: bool,
  pub super_evolve_unlocked: bool,
  pub counters: Arc<SmallPlayerCounters>,
}

impl Default for PlayerState {
  fn default() -> Self {
    Self {
      cold: Arc::default(),
      enter_log: Arc::default(),
      activated_tribes_this_turn: ActivatedTribes::default(),
      health: 0,
      max_health: 0,
      damage_up: 0,
      leader_heal_pulse: 0,
      pending_tia_eve: 0,
      pending_lufure_fairy: 0,
      pending_borale_summon: 0,
      resource: 0,
      max_resource: 0,
      extra_pp: None,
      earth_rite_fired: 0,
      deck_count: None,
      hand_count: 0,
      hand: None,
      board: Arc::default(),
      amulets: Arc::default(),
      emblems: Arc::default(),
      fatigue: 0,
      cemetery_count: 0,
      ep_remaining: 0,
      sep_remaining: 0,
      evolved_this_turn: false,
      attacked_this_turn: false,
      attacked_leader_this_turn: false,
      super_evolve_unlocked: false,
      counters: Arc::default(),
    }
  }
}

impl PlayerState {
  #[inline]
  pub fn cold_mut(&mut self) -> &mut PlayerCold {
    Arc::make_mut(&mut self.cold)
  }

  #[inline]
  pub fn board_mut(&mut self) -> &mut Vec<Unit> {
    Arc::make_mut(&mut self.board)
  }

  #[inline]
  pub fn amulets_mut(&mut self) -> &mut Vec<Unit> {
    Arc::make_mut(&mut self.amulets)
  }

  #[inline]
  pub fn emblems_mut(&mut self) -> &mut Vec<Emblem> {
    Arc::make_mut(&mut self.emblems)
  }

  #[inline]
  pub fn hand_mut(&mut self) -> Option<&mut Vec<Arc<HandCard>>> {
    self.hand.as_mut().map(Arc::make_mut)
  }

  #[inline]
  pub fn counters_mut(&mut self) -> &mut SmallPlayerCounters {
    Arc::make_mut(&mut self.counters)
  }

  #[inline]
  pub fn enter_log_mut(&mut self) -> &mut EnterLog {
    Arc::make_mut(&mut self.enter_log)
  }

  #[inline]
  pub fn cemetery_entries_mut(&mut self) -> &mut Vec<CemeteryEntry> {
    &mut self.cold_mut().cemetery_entries
  }

  #[inline]
  pub fn cemetery_names_mut(&mut self) -> &mut Vec<String> {
    &mut self.cold_mut().cemetery_names
  }

  #[inline]
  pub fn activated_tribes_mut(&mut self) -> &mut ActivatedTribes {
    &mut self.activated_tribes_this_turn
  }
}

/// 跨区域稳定引用：替代 JS 对象引用 `selfUnit` / `entrant` / `attackTarget`。
#[derive(Debug, Clone)]
pub enum ActorRef {
  SelfBoard(Arc<str>),
  SelfAmulet(Arc<str>),
  SelfEmblem(u64),
  FoeBoard(Arc<str>),
  FoeAmulet(Arc<str>),
  Detached(Unit),
}

#[derive(Debug, Clone)]
pub struct GameState {
  pub game_id: Arc<str>,
  pub turn: i32,
  pub active_player: ActivePlayer,
  pub my_seat: Seat,
  pub me: PlayerState,
  pub opponent: Arc<PlayerState>,
}

impl Default for GameState {
  fn default() -> Self {
    Self {
      game_id: empty_arc_str(),
      turn: 0,
      active_player: ActivePlayer::default(),
      my_seat: Seat::default(),
      me: PlayerState::default(),
      opponent: Arc::default(),
    }
  }
}

impl GameState {
  #[inline]
  pub fn opponent_mut(&mut self) -> &mut PlayerState {
    Arc::make_mut(&mut self.opponent)
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Action {
  #[serde(skip)]
  pub fresh_storm_damage: i32,
  #[serde(rename = "type")]
  pub action_type: Cow<'static, str>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub hand_index: Option<usize>,
  #[serde(
    default,
    skip_serializing_if = "Option::is_none",
    deserialize_with = "deserialize_opt_arc_str",
    serialize_with = "serialize_opt_arc_str"
  )]
  pub card_id: Option<Arc<str>>,
  #[serde(skip)]
  pub card_id_num: u32,
  #[serde(skip)]
  pub card_idx: Option<u16>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub attacker_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub amulet_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub board_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mode: Option<Cow<'static, str>>,
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub super_evolve: Option<bool>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub play_mode: Option<Cow<'static, str>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mode_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub mode_indexes: Option<Vec<usize>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub material_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub target_hand_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub target_kind: Option<Cow<'static, str>>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub target_index: Option<usize>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub target_zone: Option<Cow<'static, str>>,
}

impl Default for Action {
  fn default() -> Self {
    Self {
      fresh_storm_damage: 0,
      action_type: Cow::Borrowed("END_TURN"),
      hand_index: None,
      card_id: None,
      card_id_num: 0,
      card_idx: None,
      attacker_index: None,
      amulet_index: None,
      board_index: None,
      mode: None,
      super_evolve: None,
      play_mode: None,
      mode_index: None,
      mode_indexes: None,
      material_index: None,
      target_hand_index: None,
      target_kind: None,
      target_index: None,
      target_zone: None,
    }
  }
}

impl Action {
  #[inline]
  pub fn cid_num(&self) -> u32 {
    if self.card_id_num != 0 {
      self.card_id_num
    } else if let Some(s) = self.card_id.as_deref() {
      parse_card_id_num(s)
    } else {
      0
    }
  }

  /// 逐字符复刻 `src/core/types.js` 的 `actionKey(a)`。
  pub fn action_key(&self) -> String {
    let mut k = if self.action_type.is_empty() {
      "UNKNOWN".to_string()
    } else {
      self.action_type.as_ref().to_string()
    };
    if let Some(hi) = self.hand_index {
      k.push_str(":h");
      k.push_str(&hi.to_string());
    }
    if let Some(ai) = self.attacker_index {
      k.push_str(":a");
      k.push_str(&ai.to_string());
    }
    if let Some(ui) = self.amulet_index {
      k.push_str(":u");
      k.push_str(&ui.to_string());
    }
    if let Some(m) = &self.mode {
      if !m.is_empty() {
        k.push_str(":m");
        k.push_str(m);
      }
    }
    if let Some(mi) = self.mode_index {
      k.push_str(":i");
      k.push_str(&mi.to_string());
    }
    if let Some(mis) = &self.mode_indexes {
      if !mis.is_empty() {
        k.push_str(":I");
        for (idx, v) in mis.iter().enumerate() {
          if idx > 0 {
            k.push('+');
          }
          k.push_str(&v.to_string());
        }
      }
    }
    if let Some(fi) = self.material_index {
      k.push_str(":f");
      k.push_str(&fi.to_string());
    }
    if let Some(thi) = self.target_hand_index {
      k.push_str(":H");
      k.push_str(&thi.to_string());
    }
    if let Some(tk) = &self.target_kind {
      if !tk.is_empty() {
        k.push_str(":t");
        k.push_str(tk);
        if let Some(ti) = self.target_index {
          k.push_str(&ti.to_string());
        }
      }
    }
    if let Some(ti) = self.target_index {
      let has_tk = self.target_kind.as_deref().is_some_and(|s| !s.is_empty());
      if !has_tk {
        match self.target_zone.as_deref() {
          Some(z) if !z.is_empty() && z != "foe" => {
            k.push_str(":x");
            k.push_str(z);
            k.push_str(&ti.to_string());
          }
          _ => {
            k.push_str(":x");
            k.push_str(&ti.to_string());
          }
        }
      }
    }
    k
  }

  /// 与 `action_key()` 逐位等价但零堆分配的比较 + 64-bit 哈希。
  #[inline]
  pub fn same_action_key(&self, o: &Self) -> bool {
    let t1 = if self.action_type.is_empty() { "UNKNOWN" } else { self.action_type.as_ref() };
    let t2 = if o.action_type.is_empty() { "UNKNOWN" } else { o.action_type.as_ref() };
    if t1 != t2
      || self.hand_index != o.hand_index
      || self.attacker_index != o.attacker_index
      || self.amulet_index != o.amulet_index
      || self.material_index != o.material_index
      || self.target_hand_index != o.target_hand_index
      || self.mode_index != o.mode_index
    {
      return false;
    }
    let m1 = self.mode.as_deref().unwrap_or("");
    let m2 = o.mode.as_deref().unwrap_or("");
    if m1 != m2 {
      return false;
    }
    let pm1 = match self.play_mode.as_deref() {
      Some(s) if !s.is_empty() && s != "normal" => s,
      _ => "",
    };
    let pm2 = match o.play_mode.as_deref() {
      Some(s) if !s.is_empty() && s != "normal" => s,
      _ => "",
    };
    if pm1 != pm2 {
      return false;
    }
    let mis1 = self.mode_indexes.as_deref().unwrap_or(&[]);
    let mis2 = o.mode_indexes.as_deref().unwrap_or(&[]);
    if mis1 != mis2 {
      return false;
    }
    let tk1 = self.target_kind.as_deref().unwrap_or("");
    let tk2 = o.target_kind.as_deref().unwrap_or("");
    if tk1 != tk2 {
      return false;
    }
    if !tk1.is_empty() {
      return self.target_index == o.target_index;
    }
    if self.target_index != o.target_index {
      return false;
    }
    if self.target_index.is_some() {
      let z1 = match self.target_zone.as_deref() {
        Some(z) if !z.is_empty() && z != "foe" => z,
        _ => "",
      };
      let z2 = match o.target_zone.as_deref() {
        Some(z) if !z.is_empty() && z != "foe" => z,
        _ => "",
      };
      return z1 == z2;
    }
    true
  }

  #[inline]
  pub fn action_key_hash(&self) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    #[inline(always)]
    fn mix(h: &mut u64, v: u64) {
      *h ^= v;
      *h = h.wrapping_mul(0x100000001b3);
    }
    #[inline(always)]
    fn mix_str(h: &mut u64, s: &str) {
      for &b in s.as_bytes() {
        mix(h, b as u64);
      }
      mix(h, 0xff);
    }
    let t = if self.action_type.is_empty() { "UNKNOWN" } else { self.action_type.as_ref() };
    mix_str(&mut h, t);
    mix(&mut h, self.hand_index.map_or(u64::MAX, |v| v as u64));
    mix(&mut h, self.attacker_index.map_or(u64::MAX, |v| v as u64));
    mix(&mut h, self.amulet_index.map_or(u64::MAX, |v| v as u64));
    mix_str(&mut h, self.mode.as_deref().unwrap_or(""));
    let pm = match self.play_mode.as_deref() {
      Some(s) if !s.is_empty() && s != "normal" => s,
      _ => "",
    };
    mix_str(&mut h, pm);
    mix(&mut h, self.mode_index.map_or(u64::MAX, |v| v as u64));
    if let Some(mis) = self.mode_indexes.as_deref() {
      mix(&mut h, mis.len() as u64);
      for &idx in mis {
        mix(&mut h, idx as u64);
      }
    } else {
      mix(&mut h, 0);
    }
    mix(&mut h, self.material_index.map_or(u64::MAX, |v| v as u64));
    mix(&mut h, self.target_hand_index.map_or(u64::MAX, |v| v as u64));
    let tk = self.target_kind.as_deref().unwrap_or("");
    mix_str(&mut h, tk);
    mix(&mut h, self.target_index.map_or(u64::MAX, |v| v as u64));
    if tk.is_empty() && self.target_index.is_some() {
      let z = match self.target_zone.as_deref() {
        Some(s) if !s.is_empty() && s != "foe" => s,
        _ => "",
      };
      mix_str(&mut h, z);
    }
    h
  }
}

// ── JSON 解析辅助 ──────────────────────────────────────────────────────────────

fn json_id_str(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

fn json_i32(v: Option<&Value>, def: i32) -> i32 {
  let Some(val) = v else { return def };
  if let Some(i) = val.as_i64() {
    return i as i32;
  }
  if let Some(f) = val.as_f64() {
    return if f.is_finite() { f as i32 } else { def };
  }
  if let Some(s) = val.as_str() {
    if let Ok(i) = s.trim().parse::<i32>() {
      return i;
    }
    if let Ok(f) = s.trim().parse::<f64>() {
      return if f.is_finite() { f as i32 } else { def };
    }
  }
  def
}

fn json_opt_i32(v: Option<&Value>) -> Option<i32> {
  let val = v?;
  if val.is_null() {
    return None;
  }
  if let Some(i) = val.as_i64() {
    return Some(i as i32);
  }
  if let Some(f) = val.as_f64() {
    return if f.is_finite() { Some(f as i32) } else { None };
  }
  if let Some(s) = val.as_str() {
    if let Ok(i) = s.trim().parse::<i32>() {
      return Some(i);
    }
  }
  None
}

fn json_string_vec(v: Option<&Value>) -> Vec<String> {
  let Some(arr) = v.and_then(|x| x.as_array()) else {
    return Vec::new();
  };
  arr
    .iter()
    .filter_map(|item| match item {
      Value::String(s) => Some(s.clone()),
      Value::Number(n) => Some(n.to_string()),
      _ => None,
    })
    .collect()
}

fn json_counters<const N: usize>(v: Option<&Value>) -> SmallCounters<N> {
  let Some(obj) = v.and_then(|x| x.as_object()) else {
    return SmallCounters::new();
  };
  let mut m = SmallCounters::with_capacity(obj.len());
  for (k, val) in obj {
    if let Some(n) = json_opt_i32(Some(val)) {
      m.insert(k.as_str(), n);
    }
  }
  m
}

impl HandCard {
  pub fn from_json(v: &Value, reg: &CardRegistry) -> Option<Self> {
    let obj = v.as_object()?;
    let card_id_raw = json_id_str(obj.get("cardId"))
      .or_else(|| json_id_str(obj.get("id")))
      .unwrap_or_default();
    let card_idx = reg.by_id.get(&card_id_raw).copied();
    let sc_opt = card_idx.and_then(|i| reg.cards.get(i as usize));
    let card_id_num = sc_opt
      .map(|sc| sc.id)
      .unwrap_or_else(|| parse_card_id_num(&card_id_raw));
    let card_id = sc_opt
      .map(|sc| sc.id_arc.clone())
      .unwrap_or_else(|| Arc::from(card_id_raw.as_str()));
    let tribe = match obj.get("tribe") {
      Some(Value::Array(arr)) => Some(Arc::new(
        arr
          .iter()
          .filter_map(|x| x.as_str().map(|s| s.to_string()))
          .collect(),
      )),
      Some(Value::String(s)) => Some(Arc::new(vec![s.clone()])),
      _ => None,
    };
    let card_type = obj
      .get("type")
      .and_then(|x| x.as_str())
      .and_then(CardType::from_str_opt);
    let type_id = json_opt_i32(obj.get("typeId"));
    let cost = json_i32(obj.get("cost"), 0);
    let original_cost = json_opt_i32(obj.get("originalCost"));
    let temp_cost_base = json_opt_i32(obj.get("tempCostBase"));
    let attack = json_i32(obj.get("attack").or_else(|| obj.get("atk")), 0);
    let health = json_i32(obj.get("health").or_else(|| obj.get("life")), 0);
    let attack_times = json_i32(obj.get("attackTimes"), 1).max(1);
    let fused = json_i32(obj.get("fused"), 0);
    let fused_kinds = json_string_vec(obj.get("fusedKinds"));
    let name_str = obj.get("name").and_then(|x| x.as_str()).unwrap_or("");
    let name = if let Some(sc) = sc_opt.filter(|s| s.name == name_str) {
      sc.name_arc.clone()
    } else if name_str.is_empty() {
      empty_arc_str()
    } else {
      Arc::from(name_str)
    };
    let cls_str = obj.get("cls").and_then(|x| x.as_str()).unwrap_or("");
    let cls = if let Some(sc) = sc_opt.filter(|s| s.cls == cls_str) {
      sc.cls_arc.clone()
    } else if cls_str.is_empty() {
      empty_arc_str()
    } else {
      Arc::from(cls_str)
    };
    let text_str = obj.get("text").and_then(|x| x.as_str()).unwrap_or("");
    let text = if let Some(sc) = sc_opt.filter(|s| s.text == text_str) {
      sc.text_arc.clone()
    } else if text_str.is_empty() {
      empty_arc_str()
    } else {
      Arc::from(text_str)
    };

    Some(Self {
      card_id,
      card_id_num,
      card_idx,
      name,
      cls,
      tribe,
      card_type,
      type_id,
      cost,
      original_cost,
      temp_cost_base,
      attack,
      health,
      attack_times,
      text,
      keywords: Arc::new(json_string_vec(obj.get("keywords"))),
      silenced: obj.get("silenced").and_then(|x| x.as_bool()) == Some(true),
      no_last_words: obj.get("noLastWords").and_then(|x| x.as_bool()) == Some(true),
      fused,
      fused_this_turn: obj.get("fusedThisTurn").and_then(|x| x.as_bool()) == Some(true),
      fused_kinds,
      counters: json_counters(obj.get("counters")),
      custom_effects: obj.get("effects").cloned().map(Arc::new),
    })
  }
}

impl Unit {
  pub fn from_json(v: &Value, default_type: CardType, reg: &CardRegistry) -> Option<Self> {
    let obj = v.as_object()?;
    let card_id_raw = json_id_str(obj.get("cardId"))
      .or_else(|| json_id_str(obj.get("id")))
      .unwrap_or_default();
    let card_idx = reg.by_id.get(&card_id_raw).copied();
    let sc_opt = card_idx.and_then(|i| reg.cards.get(i as usize));
    let card_id_num = sc_opt
      .map(|sc| sc.id)
      .unwrap_or_else(|| parse_card_id_num(&card_id_raw));
    let card_id = sc_opt
      .map(|sc| sc.id_arc.clone())
      .unwrap_or_else(|| Arc::from(card_id_raw.as_str()));
    let card_type = obj
      .get("cardType")
      .and_then(|x| x.as_str())
      .and_then(CardType::from_str_opt)
      .unwrap_or(default_type);
    let cost = json_i32(obj.get("cost"), 0);
    let original_cost = json_i32(obj.get("originalCost"), cost);
    let attack = json_i32(obj.get("attack").or_else(|| obj.get("atk")), 0);
    let health_val = obj.get("health").or_else(|| obj.get("life"));
    let health_defined = health_val.is_some_and(|v| !v.is_null());
    let health = json_i32(health_val, 0);
    let max_health = json_i32(obj.get("maxHealth"), health);

    let mut grants = 0_u32;
    let mut extra_grants = Vec::new();
    for g in json_string_vec(obj.get("grants")) {
      let bit = grant_flags::from_name(&g);
      if bit != 0 {
        grants |= bit;
      } else {
        extra_grants.push(g);
      }
    }
    let mut temp_grants = 0_u32;
    for g in json_string_vec(obj.get("tempGrants")) {
      let bit = grant_flags::from_name(&g);
      if bit != 0 {
        temp_grants |= bit;
      } else if !extra_grants.contains(&g) {
        extra_grants.push(g);
      }
    }

    let expire = obj.get("expire").and_then(|ev| {
      let m = ev.as_object()?;
      Some(ExpireMark {
        at: m
          .get("at")
          .and_then(|x| x.as_str())
          .unwrap_or("ownTurnEnd")
          .to_string(),
        mode: m
          .get("mode")
          .and_then(|x| x.as_str())
          .unwrap_or("vanish")
          .to_string(),
      })
    });
    let turn_end_hurt = obj.get("turnEndHurt").and_then(|hv| {
      let m = hv.as_object()?;
      Some(TurnEndHurt {
        leader: json_i32(m.get("leader"), 0),
        unit: json_i32(m.get("unit"), 0),
      })
    });
    let temp_buffs: Vec<(i32, i32)> = obj
      .get("tempBuffs")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|item| {
            let m = item.as_object()?;
            Some((
              json_i32(m.get("attack").or_else(|| m.get("atk")), 0),
              json_i32(m.get("health").or_else(|| m.get("hp")), 0),
            ))
          })
          .collect()
      })
      .unwrap_or_default();

    let unfired: Vec<usize> = obj
      .get("unfired")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|i| i.as_u64().map(|n| n as usize))
          .collect()
      })
      .unwrap_or_default();

    let sim_fired: HashSet<String> = obj
      .get("simFired")
      .and_then(|x| x.as_object())
      .map(|m| {
        m.iter()
          .filter(|(_, val)| val.as_bool() == Some(true))
          .map(|(k, _)| k.clone())
          .collect()
      })
      .unwrap_or_default();

    let attacks_per_turn = json_i32(obj.get("attacksPerTurn"), 1).max(1);
    let attacks_left = json_i32(obj.get("attacksLeft"), attacks_per_turn);
    let uid_str = obj.get("uid").and_then(|x| x.as_str()).unwrap_or("");
    let uid = if uid_str.is_empty() { empty_arc_str() } else { Arc::from(uid_str) };
    let name_str = obj.get("name").and_then(|x| x.as_str()).unwrap_or("");
    let name = if let Some(sc) = sc_opt.filter(|s| s.name == name_str) {
      sc.name_arc.clone()
    } else if name_str.is_empty() {
      empty_arc_str()
    } else {
      Arc::from(name_str)
    };
    let cls_str = obj.get("cls").and_then(|x| x.as_str()).unwrap_or("");
    let cls = if let Some(sc) = sc_opt.filter(|s| s.cls == cls_str) {
      sc.cls_arc.clone()
    } else if cls_str.is_empty() {
      empty_arc_str()
    } else {
      Arc::from(cls_str)
    };
    let tr_vec = json_string_vec(obj.get("tribe"));
    let tribe = if let Some(sc) = sc_opt.filter(|s| s.tribe == tr_vec) {
      sc.tribe_arc.clone()
    } else if tr_vec.is_empty() {
      empty_arc_vec()
    } else {
      Arc::new(tr_vec)
    };
    let kw_vec = json_string_vec(obj.get("keywords"));
    let keywords = if kw_vec.is_empty() { empty_arc_vec() } else { Arc::new(kw_vec) };
    let death_summon_self = obj.get("deathSummonSelf").cloned();
    let custom_effects = obj.get("effects").cloned().map(Arc::new);
    let counters = json_counters(obj.get("counters"));
    let has_rare = !extra_grants.is_empty()
      || !temp_buffs.is_empty()
      || !counters.is_empty()
      || !sim_fired.is_empty()
      || custom_effects.is_some()
      || death_summon_self.is_some()
      || turn_end_hurt.is_some()
      || expire.is_some()
      || !unfired.is_empty();
    let rare = if has_rare {
      Some(Box::new(UnitRare {
        extra_grants,
        temp_buffs,
        counters,
        sim_fired,
        custom_effects,
        death_summon_self,
        turn_end_hurt,
        expire,
        unfired,
      }))
    } else {
      None
    };

    Some(Self {
      identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
        uid,
        card_id,
        name,
        cls,
        tribe,
        keywords,
      }),
      card_id_num,
      card_idx,
      card_type,
      cost,
      original_cost,
      attack,
      health,
      max_health,
      health_defined,
      x: json_i32(obj.get("x"), 0),
      can_attack: obj.get("canAttack").and_then(|x| x.as_bool()) == Some(true),
      summoned_this_turn: obj.get("summonedThisTurn").and_then(|x| x.as_bool()),
      has_attacked_this_turn: obj.get("hasAttackedThisTurn").and_then(|x| x.as_bool()) == Some(true),
      attacked_this_turn: obj.get("attackedThisTurn").and_then(|x| x.as_bool()) == Some(true),
      attacks_per_turn,
      attacks_left,
      temp_attack_times: json_i32(obj.get("tempAttackTimes"), 0),
      grants,
      temp_grants,
      evolved: obj.get("evolved").and_then(|x| x.as_bool()) == Some(true),
      super_evolved: obj.get("superEvolved").and_then(|x| x.as_bool()) == Some(true),
      silenced: obj.get("silenced").and_then(|x| x.as_bool()) == Some(true),
      no_last_words: obj.get("noLastWords").and_then(|x| x.as_bool()) == Some(true),
      has_activated_this_turn: obj.get("hasActivatedThisTurn").and_then(|x| x.as_bool())
        == Some(true),
      vanished: obj.get("vanished").and_then(|x| x.as_bool()) == Some(true),
      vanish_on_leave: obj.get("vanishOnLeave").and_then(|x| x.as_bool()) == Some(true),
      destroyed: obj.get("destroyed").and_then(|x| x.as_bool()) == Some(true),
      expired: obj.get("expired").and_then(|x| x.as_bool()) == Some(true),
      bounced: obj.get("bounced").and_then(|x| x.as_bool()) == Some(true),
      fused_count: json_i32(obj.get("fusedCount"), 0),
      fused_kind_count: json_i32(obj.get("fusedKindCount"), 0),
      countdown: json_opt_i32(obj.get("countdown")),
      stack: json_opt_i32(obj.get("stack")),
      rare,
      stat_gain_used_this_turn: false,
    })
  }
}

impl Emblem {
  pub fn from_json(v: &Value, reg: &CardRegistry) -> Option<Self> {
    let obj = v.as_object()?;
    let name = obj
      .get("name")
      .and_then(|x| x.as_str())
      .unwrap_or("")
      .to_string();
    let effects = obj.get("effects").cloned().filter(|v| {
      if v.is_null() {
        return false;
      }
      !reg
        .emblem_by_name(&name)
        .and_then(|d| d.raw_effects.as_ref())
        .is_some_and(|re| re == v)
    });
    let unfired = obj
      .get("unfired")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|i| i.as_u64().map(|n| n as usize))
          .collect()
      })
      .unwrap_or_default();
    let sim_fired = obj
      .get("simFired")
      .and_then(|x| x.as_object())
      .map(|m| {
        m.iter()
          .filter(|(_, val)| val.as_bool() == Some(true))
          .map(|(k, _)| k.clone())
          .collect()
      })
      .unwrap_or_default();
    Some(Self {
      eid: 0,
      name,
      countdown: json_opt_i32(obj.get("countdown").or_else(|| obj.get("remaining"))),
      expired: obj.get("expired").and_then(|x| x.as_bool()) == Some(true),
      body: obj
        .get("body")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string(),
      stacking: obj
        .get("stacking")
        .and_then(|x| x.as_str())
        .unwrap_or("ignore")
        .to_string(),
      grant_card_id: json_id_str(obj.get("grantCardId")),
      unfired,
      sim_fired,
      effects,
    })
  }
}

impl PlayerState {
  pub fn from_json(v: &Value, reg: &CardRegistry) -> Self {
    let Some(obj) = v.as_object() else {
      return Self::default();
    };
    let hand = obj.get("hand").and_then(|hv| {
      let arr = hv.as_array()?;
      Some(
        arr
          .iter()
          .filter_map(|item| HandCard::from_json(item, reg).map(Arc::new))
          .collect::<Vec<_>>(),
      )
    });
    let hand_count = json_opt_i32(obj.get("handCount"))
      .unwrap_or_else(|| hand.as_ref().map_or(0, |h| h.len() as i32));
    let mut board: Vec<Unit> = obj
      .get("board")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|item| Unit::from_json(item, CardType::Follower, reg))
          .collect()
      })
      .unwrap_or_default();
    for (i, u) in board.iter_mut().enumerate() {
      if u.uid.is_empty() {
        u.uid = Arc::from(format!("__b_{}", i));
      }
    }
    let mut amulets: Vec<Unit> = obj
      .get("amulets")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|item| Unit::from_json(item, CardType::Amulet, reg))
          .collect()
      })
      .unwrap_or_default();
    for (i, u) in amulets.iter_mut().enumerate() {
      if u.uid.is_empty() {
        u.uid = Arc::from(format!("__a_{}", i));
      }
    }
    let mut emblems: Vec<Emblem> = obj
      .get("emblems")
      .and_then(|x| x.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|item| Emblem::from_json(item, reg))
          .collect()
      })
      .unwrap_or_default();
    for (i, e) in emblems.iter_mut().enumerate() {
      e.eid = (i as u64) + 1;
    }

    let extra_pp = obj.get("extraPp").and_then(|xv| {
      let xm = xv.as_object()?;
      Some(ExtraPpState {
        available: xm.get("available").and_then(|x| x.as_bool()) == Some(true),
        pending: xm.get("pending").and_then(|x| x.as_bool()) == Some(true),
        used_this_turn: xm.get("usedThisTurn").and_then(|x| x.as_bool()) == Some(true),
        uses: json_i32(xm.get("uses"), 0),
        total: xm.get("total").and_then(|x| x.as_i64()).map(|n| n as i32),
      })
    });

    let enter_log = EnterLog(
      obj
        .get("enterLog")
        .and_then(|x| x.as_object())
        .map(|m| {
          m.iter()
            .map(|(k, val)| {
              let v = json_string_vec(Some(val));
              (
                Arc::from(k.as_str()),
                if v.is_empty() {
                  empty_arc_vec()
                } else {
                  Arc::new(v)
                },
              )
            })
            .collect()
        })
        .unwrap_or_default(),
    );

    let (cemetery_count, cemetery_is_object, cemetery_entries, cemetery_names) =
      match obj.get("cemetery") {
        Some(Value::Number(n)) => (n.as_i64().unwrap_or(0) as i32, false, Vec::new(), Vec::new()),
        Some(Value::Object(cm)) => {
          let count = json_i32(cm.get("count"), 0);
          let entries = cm
            .get("entries")
            .and_then(|x| x.as_array())
            .map(|arr| {
              arr
                .iter()
                .filter_map(|e| {
                  let em = e.as_object()?;
                  Some(CemeteryEntry {
                    card_id: json_id_str(em.get("cardId")).unwrap_or_default(),
                    name: em
                      .get("name")
                      .and_then(|x| x.as_str())
                      .unwrap_or("")
                      .to_string(),
                    cost: json_i32(em.get("cost"), 0),
                    attack: json_i32(em.get("attack"), 0),
                    max_health: json_i32(em.get("maxHealth"), 0),
                    tribe: json_string_vec(em.get("tribe")),
                  })
                })
                .collect()
            })
            .unwrap_or_default();
          let names = json_string_vec(cm.get("names"));
          (count, true, entries, names)
        }
        _ => (0, false, Vec::new(), Vec::new()),
      };

    let hand_costs = obj
      .get("handCosts")
      .and_then(|x| x.as_array())
      .map(|arr| arr.iter().filter_map(|i| json_opt_i32(Some(i))).collect());
    let hand_tribe_amulet_counts = obj
      .get("handTribeAmuletCounts")
      .and_then(|x| x.as_object())
      .map(|m| {
        m.iter()
          .filter_map(|(k, v)| json_opt_i32(Some(v)).map(|n| (k.clone(), n)))
          .collect()
      });

    let mut activated_tribes_this_turn = ActivatedTribes::default();
    for t in json_string_vec(obj.get("activatedTribesThisTurn")) {
      activated_tribes_this_turn.push_str(&t);
    }

    let cold = Arc::new(PlayerCold {
      name: obj
        .get("name")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(Arc::from)
        .unwrap_or_else(empty_arc_str),
      hero_class: obj
        .get("heroClass")
        .and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(Arc::from)
        .unwrap_or_else(empty_arc_str),
      deck_added_count: json_i32(obj.get("deckAddedCount"), 0),
      deck_pool: None,
      played_card_ids: Arc::new(obj.get("playedCardIds").and_then(Value::as_array)
        .into_iter().flatten().filter_map(|v| v.as_str().and_then(|x|x.parse::<u32>().ok())
          .or_else(||v.as_u64().and_then(|n|u32::try_from(n).ok()))).collect()),
      deck_unique: obj.get("deckUnique").and_then(|x| x.as_bool()),
      hand_costs,
      hand_spell_count: json_opt_i32(obj.get("handSpellCount")),
      hand_tribe_amulet_counts,
      cemetery_is_object,
      cemetery_nan: false,
      cemetery_entries,
      cemetery_names,
      max_ep_remaining: json_opt_i32(obj.get("maxEpRemaining")),
      max_sep_remaining: json_opt_i32(obj.get("maxSepRemaining")),
      attacked_leader_last_turn: obj
        .get("attackedLeaderLastTurn")
        .and_then(|x| x.as_bool())
        == Some(true),
      pending_effect_evolves: Vec::new(),
    });

    Self {
      cold,
      enter_log: Arc::new(enter_log),
      activated_tribes_this_turn,
      health: json_i32(obj.get("health"), 0),
      max_health: json_i32(obj.get("maxHealth"), 20),
      damage_up: json_i32(obj.get("damageUp"), 0),
      leader_heal_pulse: json_i32(obj.get("leaderHealPulse"), 0),
      resource: json_i32(obj.get("resource"), 0),
      max_resource: json_i32(obj.get("maxResource"), 0),
      extra_pp,
      earth_rite_fired: json_i32(obj.get("earthRiteFired"), 0),
      deck_count: json_opt_i32(obj.get("deckCount")),
      hand_count,
      hand: hand.map(Arc::new),
      board: Arc::new(board),
      amulets: Arc::new(amulets),
      emblems: Arc::new(emblems),
      fatigue: json_i32(obj.get("fatigue"), 0),
      cemetery_count,
      ep_remaining: json_i32(obj.get("epRemaining").or_else(|| obj.get("evolvePoints")), 0),
      sep_remaining: json_i32(obj.get("sepRemaining").or_else(|| obj.get("superEvolvePoints")), 0),
      evolved_this_turn: obj.get("evolvedThisTurn").and_then(|x| x.as_bool()) == Some(true),
      attacked_this_turn: obj.get("attackedThisTurn").and_then(|x| x.as_bool()) == Some(true),
      attacked_leader_this_turn: obj
        .get("attackedLeaderThisTurn")
        .and_then(|x| x.as_bool())
        == Some(true),
      super_evolve_unlocked: obj.get("superEvolveUnlocked").and_then(|x| x.as_bool()) == Some(true),
      counters: Arc::new(json_counters(obj.get("counters"))),
      pending_tia_eve: 0,
      pending_lufure_fairy: 0,
      pending_borale_summon: 0,
    }
  }
}

impl GameState {
  pub fn from_json(v: &Value, reg: &CardRegistry) -> Self {
    let Some(obj) = v.as_object() else {
      return Self::default();
    };
    let turn = json_i32(obj.get("turn").or_else(|| obj.get("turnNumber")), 0);
    let active_player = match obj.get("activePlayer").and_then(|x| x.as_str()) {
      Some("opponent") => ActivePlayer::Opponent,
      _ => ActivePlayer::Me,
    };
    let my_seat = match obj.get("mySeat").and_then(|x| x.as_str()) {
      Some("second") => Seat::Second,
      _ => Seat::First,
    };
    let me = obj
      .get("me")
      .map(|m| PlayerState::from_json(m, reg))
      .unwrap_or_default();
    let opponent = obj
      .get("opponent")
      .map(|o| Arc::new(PlayerState::from_json(o, reg)))
      .unwrap_or_default();

    let gid = obj
      .get("gameId")
      .and_then(|x| x.as_str())
      .filter(|s| !s.is_empty())
      .map(Arc::from)
      .unwrap_or_else(empty_arc_str);

    Self {
      game_id: gid,
      turn,
      active_player,
      my_seat,
      me,
      opponent,
    }
  }

  pub fn to_parity_json(&self) -> Value {
    json!({
      "turn": self.turn,
      "activePlayer": match self.active_player {
        ActivePlayer::Me => "me",
        ActivePlayer::Opponent => "opponent",
      },
      "mySeat": self.my_seat.as_str(),
      "me": self.me.to_parity_json(),
      "opponent": self.opponent.to_parity_json(),
    })
  }
}

impl HandCard {
  pub fn to_parity_json(&self) -> Value {
    let mut ctrs = Map::new();
    for (k, v) in self.counters.iter() {
      ctrs.insert(k.to_string(), json!(v));
    }
    json!({
      "cardId": self.card_id.as_ref(),
      "name": self.name.as_ref(),
      "cls": self.cls.as_ref(),
      "tribe": self.tribe.as_deref(),
      "type": self.card_type.map(|t| t.as_str()),
      "cost": self.cost,
      "originalCost": self.original_cost,
      "attack": self.attack,
      "health": self.health,
      "keywords": self.keywords.as_ref(),
      "fused": self.fused,
      "fusedThisTurn": self.fused_this_turn,
      "fusedKinds": self.fused_kinds,
      "counters": Value::Object(ctrs),
      "silenced": self.silenced,
    })
  }
}

impl Unit {
  pub fn to_parity_json(&self) -> Value {
    let mut grants = grant_flags::to_names(self.grants);
    for g in self.extra_grants() {
      if !grants.contains(g) {
        grants.push(g.clone());
      }
    }
    let temp_grants = grant_flags::to_names(self.temp_grants);
    let temp_buffs: Vec<Value> = self
      .temp_buffs()
      .iter()
      .map(|(a, h)| json!({ "attack": a, "health": h }))
      .collect();
    let mut ctrs = Map::new();
    if let Some(cm) = self.counters_map() {
      for (k, v) in cm.iter() {
        ctrs.insert(k.to_string(), json!(v));
      }
    }
    json!({
      "cardId": self.card_id.as_ref(),
      "name": self.name.as_ref(),
      "cls": self.cls.as_ref(),
      "tribe": self.tribe.as_ref(),
      "cardType": self.card_type.as_str(),
      "cost": self.cost,
      "originalCost": self.original_cost,
      "attack": self.attack,
      "health": self.health,
      "maxHealth": self.max_health,
      "x": self.x,
      "canAttack": self.can_attack,
      "summonedThisTurn": self.summoned_this_turn,
      "hasAttackedThisTurn": self.has_attacked_this_turn,
      "attacksPerTurn": self.attacks_per_turn,
      "attacksLeft": self.attacks_left,
      "tempAttackTimes": self.temp_attack_times,
      "grants": grants,
      "tempGrants": temp_grants,
      "keywords": self.keywords.as_ref(),
      "evolved": self.evolved,
      "superEvolved": self.super_evolved,
      "silenced": self.silenced,
      "hasActivatedThisTurn": self.has_activated_this_turn,
      "vanished": self.vanished,
      "vanishOnLeave": self.vanish_on_leave,
      "fusedCount": self.fused_count,
      "fusedKindCount": self.fused_kind_count,
      "countdown": self.countdown,
      "stack": self.stack,
      "tempBuffs": temp_buffs,
      "expire": self.expire().map(|e| json!({ "at": e.at, "mode": e.mode })),
      "turnEndHurt": self.turn_end_hurt().map(|t| json!({ "leader": t.leader, "unit": t.unit })),
      "counters": Value::Object(ctrs),
    })
  }
}

impl Emblem {
  pub fn to_parity_json(&self) -> Value {
    json!({
      "name": self.name,
      "countdown": self.countdown,
      "expired": self.expired,
      "stacking": self.stacking,
      "unfired": self.unfired,
    })
  }
}

impl PlayerState {
  #[inline]
  pub fn hand_slice(&self) -> &[Arc<HandCard>] {
    self.hand.as_deref().map_or(&[], Vec::as_slice)
  }

  pub fn next_eid(&self) -> u64 {
    self
      .emblems
      .iter()
      .map(|e| e.eid)
      .max()
      .unwrap_or(0)
      + 1
  }

  pub fn to_parity_json(&self) -> Value {
    let mut ctrs = Map::new();
    for (k, v) in self.counters.iter() {
      ctrs.insert(k.to_string(), json!(v));
    }
    let cemetery_val = if self.cold.cemetery_nan {
      Value::Null
    } else if self.cold.cemetery_is_object {
      json!({ "count": self.cemetery_count })
    } else {
      json!(self.cemetery_count)
    };
    json!({
      "playedCardIds": self.cold.played_card_ids.as_slice(),
      "health": self.health,
      "maxHealth": self.max_health,
      "damageUp": self.damage_up,
      "resource": self.resource,
      "maxResource": self.max_resource,
      "epRemaining": self.ep_remaining,
      "sepRemaining": self.sep_remaining,
      "evolvedThisTurn": self.evolved_this_turn,
      "attackedThisTurn": self.attacked_this_turn,
      "attackedLeaderThisTurn": self.attacked_leader_this_turn,
      "attackedLeaderLastTurn": self.cold.attacked_leader_last_turn,
      "earthRiteFired": self.earth_rite_fired,
      "activatedTribesThisTurn": self.activated_tribes_this_turn.iter().collect::<Vec<_>>(),
      "deckCount": self.deck_count,
      "fatigue": self.fatigue,
      "handCount": self.hand_count,
      "extraPp": self.extra_pp.as_ref().map(|xp| json!({
        "available": xp.available,
        "pending": xp.pending,
        "usedThisTurn": xp.used_this_turn,
        "uses": xp.uses,
      })),
      "cemetery": cemetery_val,
      "counters": Value::Object(ctrs),
      "hand": self.hand.as_ref().map(|h| h.iter().map(|c| c.to_parity_json()).collect::<Vec<_>>()),
      "board": self.board.iter().map(|u| u.to_parity_json()).collect::<Vec<_>>(),
      "amulets": self.amulets.iter().map(|u| u.to_parity_json()).collect::<Vec<_>>(),
      "emblems": self.emblems.iter().map(|e| e.to_parity_json()).collect::<Vec<_>>(),
    })
  }
}

impl StateInput {
  // Only the typed JSON compatibility entry uses this bridge. Search already has GameState.
  pub fn to_game_state(&self, reg:&CardRegistry)->GameState {
    let mut v=serde_json::to_value(self).expect("serializable public game input");
    v["turn"]=json!(self.turn.or(self.turn_number).unwrap_or_default());
    GameState::from_json(&v,reg)
  }
}
