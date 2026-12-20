use crate::core::legality::{
  apply_action_locally, enumerate_actions, enumerate_actions_into, needs_settle_to_opp_draw,
  settle_to_opp_draw,
};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{Action, ActivePlayer, GameState, HandCard, PlayerState, Seat, Unit};
use crate::decide::combo_gate::combo_need_of_idx;
use crate::decide::heuristic::{EvalOpts, ResolvedKeywords, Weights};
use crate::decide::phi_learned::{
  base_leaf_dual_with_score, base_leaf_value_gs_with_ctx, PhiModel,
};
use crate::decide::search::opponent_swing;
use crate::decide::te_leaf::{eval_te_leaf, eval_te_leaf_with_post, TeLeafConfig, TeRootSnapshot};
use crate::profile::{self, Bucket};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::hash::{BuildHasherDefault, Hasher};
use std::sync::Arc;
use std::time::Instant;

#[derive(Default)]
struct FxHasher(u64);

impl Hasher for FxHasher {
  #[inline]
  fn finish(&self) -> u64 {
    self.0
  }

  #[inline]
  fn write(&mut self, bytes: &[u8]) {
    let (words, tail) = bytes.as_chunks::<8>();
    for &word in words {
      self.write_u64(u64::from_ne_bytes(word));
    }
    for &b in tail {
      self.0 = (self.0.rotate_left(5) ^ (b as u64)).wrapping_mul(0x517cc1b727220a95);
    }
  }

  #[inline]
  fn write_u64(&mut self, i: u64) {
    self.0 = (self.0.rotate_left(5) ^ i).wrapping_mul(0x517cc1b727220a95);
  }

  #[inline]
  fn write_u128(&mut self, i: u128) {
    let lo = i as u64;
    let hi = (i >> 64) as u64;
    self.write_u64(lo);
    self.write_u64(hi);
  }

  #[inline]
  fn write_isize(&mut self, i: isize) {
    self.write_u64(i as u64);
  }
}

type FxHashSet<K> = HashSet<K, BuildHasherDefault<FxHasher>>;
type FxHashMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum TieBreak {
  #[default]
  First,
  Deeper,
  Clear,
  ClearDeeper,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TurnEndsOpts {
  pub node_cap: usize,
  pub per_first_cap: usize,
  pub max_moves: usize,
  pub threat_weight: f64,
  pub lethal: f64,
  pub prune: i32,
  pub dedupe: i32,
  pub draw_cap: usize,
  pub prune_board: i32,
  pub clear_guard: f64,
  pub clear_turn: i32,
  pub opp_board_atk_penalty: f64,
  pub waste_pp_penalty: f64,
  pub penalty_gap_min: f64,
  pub penalty_on_must_clear: i32,
  pub min_stop_depth: usize,
  pub stop_only_leaf: i32,
  pub tie_break: TieBreak,
  pub top_k: usize,
  pub track_clear: i32,
  pub per_first: i32,
  pub per_first_min_foe: i32,
  pub hash_combo: bool,
  pub use_combo_need: bool,
  pub track_sevo_order: bool,
  pub reply_top_k: usize,
  pub reply_weight: f64,
  pub reply_node_cap: usize,
  pub reply_threat_ratio: f64,
  pub key_card_top_k: usize,
  pub followup_node_cap: usize,
  pub collect_diag: bool,
  pub lethal_order: bool,
  pub evo_reserve_cap: usize,
}

impl Default for TurnEndsOpts {
  fn default() -> Self {
    Self {
      node_cap: 4000,
      per_first_cap: 0,
      max_moves: 20,
      threat_weight: 0.5,
      lethal: 1000.0,
      prune: 1,
      dedupe: 1,
      draw_cap: 2,
      prune_board: 0,
      clear_guard: 0.5,
      clear_turn: 4,
      opp_board_atk_penalty: 0.0,
      waste_pp_penalty: 0.0,
      penalty_gap_min: 0.0,
      penalty_on_must_clear: 0,
      min_stop_depth: 0,
      stop_only_leaf: 0,
      tie_break: TieBreak::First,
      top_k: 0,
      track_clear: 0,
      per_first: 0,
      per_first_min_foe: 0,
      hash_combo: false,
      use_combo_need: false,
      track_sevo_order: false,
      reply_top_k: 0,
      reply_weight: 0.45,
      reply_node_cap: 120,
      reply_threat_ratio: 0.0,
      key_card_top_k: 0,
      followup_node_cap: 0,
      collect_diag: false,
      lethal_order: false,
      evo_reserve_cap: 0,
    }
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopValEntry {
  pub v: f64,
  pub depth: usize,
  pub moves: Vec<Action>,
  pub index: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerFirstEntry {
  pub first_index: isize,
  pub v: f64,
  pub depth: usize,
  pub moves: Vec<Action>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PerFirstMinEntry {
  pub first_index: isize,
  pub fa: i32,
  pub depth: usize,
  pub moves: Vec<Action>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchDiag {
  pub evo_legal_count: usize,
  pub evo_generated_count: usize,
  pub evo_expanded_count: usize,
  pub evo_pruned_count: usize,
  pub evo_terminal_count: usize,
  pub best_evo_score: Option<f64>,
  pub best_no_evo_score: Option<f64>,
  pub remaining_ep: i32,
  pub remaining_sep: i32,
  pub node_cap_hit: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnEndsResult {
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub key_forecast: Vec<super::forecast::Forecast>,
  pub index: Option<usize>,
  pub value: f64,
  pub moves: Vec<Action>,
  pub nodes: usize,
  pub depth: usize,
  pub ends: usize,
  pub stops: usize,
  pub min_stop_depth: usize,
  pub stop_only_leaf: bool,
  pub tie_break: TieBreak,
  pub stop_foe_atk: i32,
  pub stop_depth: isize,
  pub pruned: usize,
  pub deduped: usize,
  pub exact: bool,
  pub top: usize,
  pub ms: f64,
  pub clear_atk: Option<i32>,
  pub clear_moves: Option<Vec<Action>>,
  pub clear_index: Option<usize>,
  pub clear_best: Option<f64>,
  pub penalty_gate_on: bool,
  pub threat_gap: i32,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub top_vals: Vec<TopValEntry>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub per_first: Vec<PerFirstEntry>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  pub per_first_min: Vec<PerFirstMinEntry>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub diag: Option<SearchDiag>,
}

// =========================================================================
// 双 64-bit FNV-1a 组合 128-bit 指纹（零堆分配）
// =========================================================================

struct Hash128 {
  h1: u64,
  h2: u64,
}

impl Hash128 {
  #[inline]
  fn new() -> Self {
    Self {
      h1: 0xcbf29ce484222325,
      h2: 0x9e3779b97f4a7c15 ^ 0xcbf29ce484222325,
    }
  }

  #[inline(always)]
  fn write_u64(&mut self, v: u64) {
    self.h1 = (self.h1 ^ v).wrapping_mul(0x9e3779b97f4a7c15);
    self.h2 = (self.h2.rotate_left(13) ^ v.wrapping_add(0x517cc1b727220a95))
      .wrapping_mul(0xc2b2ae3d27d4eb4f);
  }

  #[inline(always)]
  fn write_u8(&mut self, b: u8) {
    self.write_u64(b as u64);
  }

  #[inline(always)]
  fn write_u16(&mut self, v: u16) {
    self.write_u64(v as u64);
  }

  #[inline(always)]
  fn write_i32(&mut self, v: i32) {
    self.write_u64(v as u32 as u64);
  }

  #[inline(always)]
  fn write_u32(&mut self, v: u32) {
    self.write_u64(v as u64);
  }

  #[inline(always)]
  fn write_usize(&mut self, v: usize) {
    self.write_u64(v as u64);
  }

  #[inline]
  fn write_str(&mut self, s: &str) {
    let bytes = s.as_bytes();
    self.write_u32(bytes.len() as u32);
    let mut chunks = bytes.chunks_exact(8);
    for ch in &mut chunks {
      let mut buf = [0_u8; 8];
      buf.copy_from_slice(ch);
      self.write_u64(u64::from_le_bytes(buf));
    }
    let rem = chunks.remainder();
    if !rem.is_empty() {
      let mut buf = [0_u8; 8];
      buf[..rem.len()].copy_from_slice(rem);
      self.write_u64(u64::from_le_bytes(buf));
    }
  }

  #[inline(always)]
  fn write_sep(&mut self, tag: u8) {
    self.write_u64(tag as u64);
  }

  #[inline(always)]
  fn finish(self) -> u128 {
    let mut x1 = self.h1 ^ (self.h1 >> 30);
    x1 = x1.wrapping_mul(0xbf58476d1ce4e5b9);
    x1 ^= x1 >> 27;
    x1 = x1.wrapping_mul(0x94d049bb133111eb);
    x1 ^= x1 >> 31;
    let mut x2 = self.h2 ^ (self.h2 >> 30);
    x2 = x2.wrapping_mul(0xbf58476d1ce4e5b9);
    x2 ^= x2 >> 27;
    x2 = x2.wrapping_mul(0x94d049bb133111eb);
    x2 ^= x2 >> 31;
    ((x1 as u128) << 64) | (x2 as u128)
  }
}

#[inline]
fn sum_atk_board(board: &[Unit]) -> i32 {
  board
    .iter()
    .filter(|u| u.health > 0)
    .map(|u| u.attack)
    .sum()
}

#[inline]
fn alive_count_board(board: &[Unit]) -> usize {
  board.iter().filter(|u| u.health > 0).count()
}

#[inline]
fn sigil_of_player(p: &PlayerState) -> i32 {
  crate::core::dynamic::earth_sigil_total(p, Some("土之印"))
}

#[inline]
fn pp_of(st: &GameState) -> i32 {
  st.me.resource.max(0)
}

#[derive(Clone, Copy)]
struct ThreatSummary {
  threat_atk: i32,
  my_board_atk: i32,
  must_clear: bool,
}

#[inline]
fn assess_threat(st: &GameState, clear_turn: i32) -> ThreatSummary {
  let threat_atk = sum_atk_board(&st.opponent.board);
  let my_hp = st.me.health;
  let my_board_atk = sum_atk_board(&st.me.board);
  ThreatSummary {
    threat_atk,
    my_board_atk,
    must_clear: threat_atk * 2 >= my_hp && st.turn >= clear_turn,
  }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ChildKind {
  Clear,
  Heal,
  Board,
  Draw,
  Face,
  Other,
}

#[inline]
fn classify_child(prev: &GameState, next: &GameState) -> ChildKind {
  let d_opp_atk = sum_atk_board(&prev.opponent.board) - sum_atk_board(&next.opponent.board);
  let d_opp_cnt = (alive_count_board(&prev.opponent.board) as isize)
    - (alive_count_board(&next.opponent.board) as isize);
  let d_my_hp = next.me.health - prev.me.health;
  let d_opp_hp = next.opponent.health - prev.opponent.health;
  let d_my_board_atk = sum_atk_board(&next.me.board) - sum_atk_board(&prev.me.board);
  let d_hand = (next.me.hand.as_ref().map_or(0, |h| h.len() as isize))
    - (prev.me.hand.as_ref().map_or(0, |h| h.len() as isize));
  let d_sigil = sigil_of_player(&next.me) - sigil_of_player(&prev.me);

  if d_opp_atk > 0 || d_opp_cnt > 0 {
    ChildKind::Clear
  } else if d_my_hp > 0 {
    ChildKind::Heal
  } else if d_my_board_atk > 0 {
    ChildKind::Board
  } else if d_hand > 0 || d_sigil > 0 {
    ChildKind::Draw
  } else if d_opp_hp < 0 {
    ChildKind::Face
  } else {
    ChildKind::Other
  }
}

#[inline]
fn turn_ends_action_hash(a: &Action) -> u128 {
  let mut h = Hash128::new();
  h.write_str(&a.action_type);
  h.write_sep(0x91);
  if let Some(v) = a.hand_index.or(a.amulet_index).or(a.attacker_index) {
    h.write_usize(v);
  }
  h.write_sep(0x92);
  h.write_str(a.target_kind.as_deref().unwrap_or(""));
  h.write_sep(0x93);
  if let Some(v) = a.target_index.or(a.target_hand_index) {
    h.write_usize(v);
  }
  h.write_sep(0x94);
  h.write_str(a.target_zone.as_deref().unwrap_or(""));
  h.write_sep(0x95);
  h.write_str(a.mode.as_deref().unwrap_or(""));
  h.write_sep(0x96);
  h.write_str(a.play_mode.as_deref().unwrap_or(""));
  h.write_sep(0x97);
  if let Some(v) = a.mode_index {
    h.write_usize(v);
  }
  h.write_sep(0x98);
  if let Some(v) = a.mode_indexes.as_ref() {
    for &idx in v {
      h.write_usize(idx);
      h.write_u8(0x2c);
    }
  }
  h.write_sep(0x99);
  if let Some(v) = a.material_index {
    h.write_usize(v);
  }
  h.write_sep(0x9a);
  h.write_str(a.card_id.as_deref().unwrap_or(""));
  h.finish()
}

/// 严格对齐 `turn-ends.js` 的 `actionKey(a)`（供 `topIndex` 与非同构动作签名用）。
pub fn turn_ends_action_key(a: &Action) -> String {
  let slot = a
    .hand_index
    .or(a.amulet_index)
    .or(a.attacker_index)
    .map(|n| n.to_string())
    .unwrap_or_default();
  let ti = a
    .target_index
    .or(a.target_hand_index)
    .map(|n| n.to_string())
    .unwrap_or_default();
  let mi = a.mode_index.map(|n| n.to_string()).unwrap_or_default();
  let mis = a
    .mode_indexes
    .as_ref()
    .map(|v| v.iter().map(|n| n.to_string()).collect::<Vec<_>>().join(","))
    .unwrap_or_default();
  let fi = a.material_index.map(|n| n.to_string()).unwrap_or_default();
  format!(
    "{}:{}:{}:{}:{}:{}:{}:{}:{}:{}:{}",
    a.action_type,
    slot,
    a.target_kind.as_deref().unwrap_or(""),
    ti,
    a.target_zone.as_deref().unwrap_or(""),
    a.mode.as_deref().unwrap_or(""),
    a.play_mode.as_deref().unwrap_or(""),
    mi,
    mis,
    fi,
    a.card_id.as_deref().unwrap_or("")
  )
}

#[inline]
fn write_unit_card_key(card_idx: Option<u16>, card_id: &str, h: &mut Hash128) {
  if let Some(idx) = card_idx {
    if idx != u16::MAX {
      h.write_u16(idx);
      return;
    }
  }
  h.write_u16(u16::MAX);
  h.write_str(card_id);
}

#[inline]
fn hash_unit_sig(u: &Unit, h: &mut Hash128) {
  h.write_sep(0x11);
  write_unit_card_key(u.card_idx, &u.card_id, h);
  // 数值字段按 64 位打包写入：混合次数从 9 次降到 4 次（仅影响 seen 去重键）。
  h.write_u64(((u.attack as u32 as u64) << 32) | (u.health as u32 as u64));
  h.write_u64(((u.max_health as u32 as u64) << 32) | (u.attacks_left as u32 as u64));
  let flags = (u.evolved as u64)
    | ((u.super_evolved as u64) << 1)
    | ((u.can_attack as u64) << 2)
    | ((u.has_attacked_this_turn as u64) << 3)
    | ((u.silenced as u64) << 4);
  h.write_u64((flags << 32) | (u.grants as u64));
  h.write_u32(u.temp_grants);
  let eg = u.extra_grants();
  if !eg.is_empty() {
    if eg.len() == 1 {
      h.write_u32(1);
      h.write_str(&eg[0]);
    } else {
      let mut set = CommutativeSetHash::new();
      for s in eg {
        let mut sh = Hash128::new();
        sh.write_str(s);
        set.add(sh.finish());
      }
      set.finish_into(h);
    }
  }
}

#[inline]
fn hash_target_sig(a: &Action, st: &GameState, h: &mut Hash128) {
  let Some(ti) = a.target_index else {
    h.write_sep(0x21);
    h.write_str(a.target_kind.as_deref().unwrap_or(""));
    if let Some(thi) = a.target_hand_index {
      h.write_usize(thi);
    } else {
      h.write_u8(0xff);
    }
    h.write_str(a.target_zone.as_deref().unwrap_or(""));
    return;
  };
  let zone = a.target_zone.as_deref().unwrap_or("");
  match zone {
    "foeLeader" => h.write_sep(0x22),
    "own" => {
      h.write_sep(0x23);
      if let Some(u) = st.me.board.get(ti) {
        hash_unit_sig(u, h);
      } else {
        h.write_u8(0xfe);
      }
    }
    "ownAmulet" => {
      h.write_sep(0x24);
      if let Some(u) = st.me.amulets.get(ti) {
        h.write_str(&u.card_id);
      } else {
        h.write_usize(ti);
      }
    }
    "foeAmulet" => {
      h.write_sep(0x25);
      if let Some(u) = st.opponent.amulets.get(ti) {
        h.write_str(&u.card_id);
      } else {
        h.write_usize(ti);
      }
    }
    _ if a.target_kind.as_deref() == Some("LEADER") => h.write_sep(0x26),
    _ => {
      h.write_sep(0x27);
      if let Some(u) = st.opponent.board.get(ti) {
        hash_unit_sig(u, h);
      } else {
        h.write_u8(0xfe);
      }
    }
  }
}

/// 同层等价动作去重 128-bit 哈希，严格对齐 `turn-ends.js` `equivActionKey(a, st)`。
fn equiv_action_hash(a: &Action, st: &GameState) -> u128 {
  let mut h = Hash128::new();
  if a.action_type == "PLAY_CARD" {
    if let Some(hi) = a.hand_index {
      if let Some(c) = st.me.hand.as_deref().and_then(|hd| hd.get(hi)) {
        h.write_sep(0x01);
        write_unit_card_key(c.card_idx, &c.card_id, &mut h);
        h.write_i32(c.cost);
        h.write_i32(c.attack);
        h.write_i32(c.health);
        h.write_i32(c.fused);
        let clen = c.counters.len();
        if clen == 1 {
          if let Some((k, v)) = c.counters.iter().next() {
            h.write_u32(1);
            h.write_str(k);
            h.write_i32(v);
          }
        } else if clen > 1 {
          let mut set = CommutativeSetHash::new();
          for (k, v) in c.counters.iter() {
            let mut ch = Hash128::new();
            ch.write_str(k);
            ch.write_i32(v);
            set.add(ch.finish());
          }
          set.finish_into(&mut h);
        }
        hash_target_sig(a, st, &mut h);
        h.write_str(a.play_mode.as_deref().unwrap_or(""));
        if let Some(mi) = a.mode_index {
          h.write_usize(mi);
        } else {
          h.write_u8(0xff);
        }
        if let Some(mis) = a.mode_indexes.as_ref() {
          for &m in mis {
            h.write_usize(m);
          }
        }
        return h.finish();
      }
    }
  } else if a.action_type == "ATTACK" {
    if let Some(ai) = a.attacker_index {
      if let Some(att) = st.me.board.get(ai) {
        h.write_sep(0x02);
        hash_unit_sig(att, &mut h);
        hash_target_sig(a, st, &mut h);
        return h.finish();
      }
    }
  } else if a.action_type == "EVOLVE" {
    if let Some(ai) = a.attacker_index {
      if let Some(u) = st.me.board.get(ai) {
        h.write_sep(0x03);
        hash_unit_sig(u, &mut h);
        h.write_str(a.mode.as_deref().unwrap_or(""));
        hash_target_sig(a, st, &mut h);
        if let Some(mi) = a.mode_index {
          h.write_usize(mi);
        } else {
          h.write_u8(0xff);
        }
        if let Some(mis) = a.mode_indexes.as_ref() {
          for &m in mis {
            h.write_usize(m);
          }
        }
        return h.finish();
      }
    }
  }
  h.write_sep(0x04);
  h.write_str(&a.action_type);
  h.write_u8(0xff);
  match a.hand_index.or(a.amulet_index).or(a.attacker_index) {
    Some(v) => h.write_usize(v),
    None => h.write_u8(0xfe),
  }
  h.write_u8(0xff);
  h.write_str(a.target_kind.as_deref().unwrap_or(""));
  h.write_u8(0xff);
  match a.target_index.or(a.target_hand_index) {
    Some(v) => h.write_usize(v),
    None => h.write_u8(0xfe),
  }
  h.write_u8(0xff);
  h.write_str(a.target_zone.as_deref().unwrap_or(""));
  h.write_u8(0xff);
  h.write_str(a.mode.as_deref().unwrap_or(""));
  h.write_u8(0xff);
  h.write_str(a.play_mode.as_deref().unwrap_or(""));
  h.write_u8(0xff);
  match a.mode_index {
    Some(v) => h.write_usize(v),
    None => h.write_u8(0xfe),
  }
  h.write_u8(0xff);
  if let Some(mis) = a.mode_indexes.as_ref() {
    h.write_usize(mis.len());
    for &m in mis {
      h.write_usize(m);
    }
  } else {
    h.write_u8(0xfe);
  }
  h.write_u8(0xff);
  match a.material_index {
    Some(v) => h.write_usize(v),
    None => h.write_u8(0xfe),
  }
  h.write_u8(0xff);
  write_unit_card_key(a.card_idx, a.card_id.as_deref().unwrap_or(""), &mut h);
  h.finish()
}

struct CommutativeSetHash {
  sum1: u64,
  sum2: u64,
  count: u32,
}

impl CommutativeSetHash {
  #[inline(always)]
  fn new() -> Self {
    Self {
      sum1: 0,
      sum2: 0,
      count: 0,
    }
  }

  #[inline(always)]
  fn add(&mut self, elem_hash: u128) {
    let lo = elem_hash as u64;
    let hi = (elem_hash >> 64) as u64;
    self.sum1 = self.sum1.wrapping_add(hi);
    self.sum2 = self.sum2.wrapping_add(lo);
    self.count += 1;
  }

  #[inline(always)]
  fn finish_into(self, h: &mut Hash128) {
    h.write_u32(self.count);
    if self.count > 0 {
      h.write_u64(self.sum1);
      h.write_u64(self.sum2);
    }
  }
}

/// 零排序、零堆分配、交换律 canonical 状态指纹（字段集合与无序多重集语义严格对齐 `turn-ends.js` `hashState`）。
pub fn hash_state_128(st: &GameState, include_combo: bool) -> u128 {
  let mut h = Hash128::new();
  let me = &st.me;
  let op = &st.opponent;

  h.write_u64(((me.resource as u32 as u64) << 32) | (me.max_resource as u32 as u64));
  h.write_u64(((me.health as u32 as u64) << 32) | (op.health as u32 as u64));
  h.write_u64(((op.max_health as u32 as u64) << 32) | (me.ep_remaining as u32 as u64));
  h.write_u64(
    ((me.sep_remaining as u32 as u64) << 32)
      | ((me.evolved_this_turn as u64) << 24)
      | ((me.extra_pp.as_ref().map_or(0, |x| x.uses) as u16 as u64) << 8)
      | me.extra_pp.as_ref().map_or(0, |x| {
          (x.available as u64) | ((x.pending as u64) << 1) | ((x.used_this_turn as u64) << 2)
        }),
  );
  h.write_i32(me.deck_count.unwrap_or(-1));

  // Hand（交换律累加）
  h.write_sep(0x31);
  let mut hand_set = CommutativeSetHash::new();
  if let Some(hand) = me.hand.as_deref() {
    for c in hand {
      let mut eh = Hash128::new();
      write_unit_card_key(c.card_idx, c.card_id.as_ref(), &mut eh);
      eh.write_u64(((c.cost as u32 as u64) << 32) | (c.attack as u32 as u64));
      let sb = c.counters.get("spellboost").copied().unwrap_or(0);
      eh.write_u64(((c.health as u32 as u64) << 32) | (sb as u32 as u64));
      hand_set.add(eh.finish());
    }
  }
  hand_set.finish_into(&mut h);

  // Alive boards（交换律累加）
  #[inline(always)]
  fn hash_board_comm(board: &[Unit], tag: u8, h: &mut Hash128) {
    h.write_sep(tag);
    let mut set = CommutativeSetHash::new();
    for u in board {
      if u.health > 0 {
        let mut eh = Hash128::new();
        write_unit_card_key(u.card_idx, u.card_id.as_ref(), &mut eh);
        eh.write_u64(((u.attack as u32 as u64) << 32) | (u.health as u32 as u64));
        let flags = (u.can_attack as u8)
          | (((u.has_attacked_this_turn || u.attacked_this_turn) as u8) << 1)
          | ((u.evolved as u8) << 2)
          | ((u.super_evolved as u8) << 3);
        eh.write_u8(flags);
        set.add(eh.finish());
      }
    }
    set.finish_into(h);
  }
  hash_board_comm(&me.board, 0x32, &mut h);
  hash_board_comm(&op.board, 0x33, &mut h);

  // Own amulets（交换律累加）
  h.write_sep(0x34);
  let mut own_amu_set = CommutativeSetHash::new();
  for a in me.amulets.iter() {
    let mut eh = Hash128::new();
    write_unit_card_key(a.card_idx, a.card_id.as_ref(), &mut eh);
    let st_k = a.stack.unwrap_or(0).max(0);
    let hp = if a.health_defined { a.health } else { -1 };
    let cd = a.countdown.unwrap_or(-1);
    eh.write_u64(((st_k as u32 as u64) << 32) | (hp as u32 as u64));
    eh.write_u64(((cd as u32 as u64) << 8) | (a.has_activated_this_turn as u64));
    own_amu_set.add(eh.finish());
  }
  own_amu_set.finish_into(&mut h);

  // Foe amulets（交换律累加）
  h.write_sep(0x35);
  let mut foe_amu_set = CommutativeSetHash::new();
  for a in op.amulets.iter() {
    let mut eh = Hash128::new();
    write_unit_card_key(a.card_idx, a.card_id.as_ref(), &mut eh);
    let st_k = a.stack.unwrap_or(0).max(0);
    let hp = if a.health_defined { a.health } else { -1 };
    let cd = a.countdown.unwrap_or(-1);
    eh.write_u64(((st_k as u32 as u64) << 32) | (hp as u32 as u64));
    eh.write_i32(cd);
    foe_amu_set.add(eh.finish());
  }
  foe_amu_set.finish_into(&mut h);

  // Active emblems（交换律累加）
  h.write_sep(0x36);
  let mut emb_set = CommutativeSetHash::new();
  for e in me.emblems.iter() {
    if !e.expired {
      let mut eh = Hash128::new();
      eh.write_str(e.name.as_str());
      eh.write_i32(e.countdown.unwrap_or(-1));
      eh.write_usize(e.unfired.len());
      for &idx in &e.unfired {
        eh.write_usize(idx);
      }
      let mut sf_set = CommutativeSetHash::new();
      for s in &e.sim_fired {
        let mut sh = Hash128::new();
        sh.write_str(s.as_str());
        sf_set.add(sh.finish());
      }
      sf_set.finish_into(&mut eh);
      emb_set.add(eh.finish());
    }
  }
  emb_set.finish_into(&mut h);

  // Activated tribes（交换律累加）
  h.write_sep(0x37);
  let mut tr_set = CommutativeSetHash::new();
  for t in me.activated_tribes_this_turn.iter() {
    let mut eh = Hash128::new();
    eh.write_str(t);
    tr_set.add(eh.finish());
  }
  tr_set.finish_into(&mut h);

  if include_combo {
    h.write_sep(0x38);
    h.write_i32(me.counters.get("combo").copied().unwrap_or(0));
  }

  h.finish()
}

#[inline]
fn next_sevo_state(cur: u8, m: &Action, track: bool) -> u8 {
  if !track {
    return 0;
  }
  if m.action_type == "EVOLVE"
    && (m.mode.as_deref() == Some("super") || m.super_evolve == Some(true))
  {
    cur | 4
  } else if m.action_type == "ACTIVATE"
    || (m.action_type == "PLAY_CARD"
      && matches!(
        m.cid_num(),
        10833310 | 10832110 | 10531310 | 10532120 | 10031310
      ))
  {
    cur | if (cur & 4) != 0 { 1 } else { 2 }
  } else {
    cur
  }
}

#[inline]
fn sevo_tag_from_state(st: u8) -> u8 {
  if (st & 4) != 0 {
    0x80 | (st & 3)
  } else {
    0
  }
}

#[inline]
fn next_ao_state(cur: u8, m: &Action) -> u8 {
  if m.action_type == "ACTIVATE" {
    cur | 4
  } else if m.action_type == "PLAY_CARD" {
    let id = m.cid_num();
    if id != 0 {
      if (cur & 4) == 0 && matches!(id, 11023310 | 11032310) {
        cur | 2
      } else if (cur & 4) != 0 && matches!(id, 11034110 | 11033310 | 11033110 | 11031110) {
        cur | 1
      } else {
        cur
      }
    } else {
      cur
    }
  } else {
    cur
  }
}

#[inline]
fn ao_tag_from_state(st: u8) -> u8 {
  st & 3
}

#[inline]
fn is_chimera_sigil_play(a: &Action) -> bool {
  matches!(
    a.cid_num(),
    10031210 | 10731120 | 10732120 | 10531110 | 10733310
  ) || (a.cid_num() == 10732310 && a.mode_index == Some(0))
    || (a.cid_num() == 11031120 && a.mode_index == Some(1))
}

#[inline]
fn chimera_walk_priority(a: &Action, pp_after: i32, unused_expp: bool) -> u8 {
  if (a.action_type == "ACTIVATE" || a.action_type == "ACTIVATE_AMULET")
    && matches!(a.cid_num(), 10031210 | 90031210)
  {
    0
  } else if a.action_type == "PLAY_CARD"
    && is_chimera_sigil_play(a)
    && (pp_after >= 8 || (pp_after >= 7 && unused_expp))
  {
    1
  } else if a.action_type == "PLAY_CARD" && a.cid_num() == 11034120 {
    2
  } else {
    3
  }
}

#[inline]
fn compose_seen_key(
  first_index: Option<usize>,
  g_val: i32,
  sevo_tag: u8,
  act_order_tag: u8,
  state_h: u128,
) -> u128 {
  let mut h = Hash128::new();
  let fi = first_index.map_or(-1_i32, |i| i as i32) as u32 as u64;
  let meta = (fi << 32)
    | ((g_val as u16 as u64) << 16)
    | ((sevo_tag as u64) << 8)
    | (act_order_tag as u64);
  h.write_u64(meta);
  h.write_u64((state_h >> 64) as u64);
  h.write_u64(state_h as u64);
  h.finish()
}

/// 交换 `GameState` 的 `me` 与 `opponent`（适配 `opponent: Arc<PlayerState>`）。
fn swap_me_opponent_gs(gs: &mut GameState) {
  let prev_opp = (*gs.opponent).clone();
  let prev_me = std::mem::replace(&mut gs.me, prev_opp);
  gs.opponent = Arc::new(prev_me);
}

#[inline]
fn moves_eq(a: &[Action], b: &[Action]) -> bool {
  a.len() == b.len()
    && a
      .iter()
      .zip(b.iter())
      .all(|(x, y)| x.action_type == y.action_type && turn_ends_action_hash(x) == turn_ends_action_hash(y))
}

/// 构造对手视角的**纯公开局面**（禁止携带双方任何隐藏手牌与额外 PP 隐秘状态）。
fn build_public_opp_turn_state(
  after_end: &GameState,
) -> (GameState, Option<Arc<Vec<Arc<HandCard>>>>, i32) {
  let my_hand_saved = after_end.me.hand.clone();
  let my_hand_cnt_saved = after_end.me.hand_count;
  let mut opp_st = after_end.clone();
  swap_me_opponent_gs(&mut opp_st);
  opp_st.me.hand = None;
  Arc::make_mut(&mut opp_st.opponent).hand = None;
  opp_st.my_seat = after_end.my_seat.other();
  opp_st.turn = if after_end.my_seat == Seat::First {
    after_end.turn
  } else {
    after_end.turn + 1
  };
  opp_st.active_player = ActivePlayer::Me;
  (opp_st, my_hand_saved, my_hand_cnt_saved)
}

/// 推演给定候选路线后，对手只凭公开场面与 EP/SEP 的 1-ply 最优反击，返回修正后的综合评分。
#[allow(clippy::too_many_arguments)]
fn eval_public_reply_score(
  state0: &GameState,
  hypothesis: Option<&super::forecast::Forecast>,
  moves: &[Action],
  base_val: f64,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  eval_opts: &EvalOpts,
  eval_w: &Weights,
  eval_rk: &ResolvedKeywords<'_>,
  model: Option<&PhiModel>,
  lambda: f64,
  te_cfg: &TeLeafConfig,
  root_snap: &TeRootSnapshot,
  opts: &TurnEndsOpts,
) -> f64 {
  if !base_val.is_finite() || base_val.abs() >= opts.lethal {
    return base_val;
  }
  let mut end_st = state0.clone();
  for a in moves {
    end_st = apply_action_locally(&end_st, a, ruleset, reg);
  }
  let after_end = settle_to_opp_draw(&end_st, ruleset, reg);
  if after_end.opponent.health <= 0 {
    return (opts.lethal + 500.0).max(base_val);
  }
  if after_end.me.health <= 0 {
    return -opts.lethal - 500.0;
  }

  let (mut opp_st, my_hand_saved, my_hand_cnt_saved) =
    build_public_opp_turn_state(&after_end);
  if let Some(card) = hypothesis.and_then(|h| reg.get_by_id(&h.card_id)) {
    let assumed = crate::core::deck::DeckCard::from_static(card).to_hand_card(ruleset);
    opp_st.me.hand = Some(Arc::new(vec![Arc::new(assumed)]));
    opp_st.me.hand_count = 1;
  }
  let opp_acts = enumerate_actions(&opp_st, ruleset, reg);
  if opp_acts.len() <= 1 && opts.followup_node_cap == 0 {
    return base_val;
  }

  let opp_eval_opts = EvalOpts {
    weights: eval_opts.weights.clone(),
    keywords: eval_opts.keywords.clone(),
    ..EvalOpts::default()
  };
  let opp_te_opts = TurnEndsOpts {
    node_cap: opts.reply_node_cap.max(48),
    per_first_cap: 0,
    max_moves: 8,
    threat_weight: 0.0,
    lethal: opts.lethal,
    prune: 1,
    dedupe: 1,
    draw_cap: 0,
    top_k: 0,
    reply_top_k: 0,
    ..TurnEndsOpts::default()
  };
  let opp_res = enumerate_turn_ends(
    &opp_st,
    ruleset,
    reg,
    &opp_eval_opts,
    None,
    0.0,
    &TeLeafConfig::default(),
    &opp_te_opts,
    None,
  );
  let mut opp_end = opp_st;
  for oa in &opp_res.moves {
    opp_end = apply_action_locally(&opp_end, oa, ruleset, reg);
  }
  if opts.followup_node_cap > 0 && opp_end.me.health > 0 && opp_end.opponent.health > 0 {
    let ended = settle_to_opp_draw(&opp_end, ruleset, reg);
    let (mut next, _, _) = build_public_opp_turn_state(&ended);
    next.me.hand = my_hand_saved.clone();
    next.me.hand_count = my_hand_cnt_saved;
    // Only retained cards are known. Do not inspect either actual next draw.
    if next.me.health > 0 && next.opponent.health > 0 {
      let follow = TurnEndsOpts {
        node_cap: opts.followup_node_cap.clamp(16, 2000),
        max_moves: 8,
        draw_cap: 0,
        ..TurnEndsOpts::default()
      };
      let plan = enumerate_turn_ends(&next, ruleset, reg, eval_opts, model, lambda, te_cfg, &follow, None);
      for a in &plan.moves {
        next = apply_action_locally(&next, a, ruleset, reg);
      }
    }
    let future = if next.me.health <= 0 { -opts.lethal - 500.0 }
      else if next.opponent.health <= 0 { opts.lethal + 500.0 }
      else { base_leaf_value_gs_with_ctx(&next, eval_opts, eval_w, eval_rk, model, lambda, reg) };
    return base_val + opts.reply_weight.clamp(0.0, 1.0) * (future - base_val);
  }
  swap_me_opponent_gs(&mut opp_end);
  opp_end.my_seat = after_end.my_seat;
  opp_end.turn = after_end.turn;
  opp_end.active_player = ActivePlayer::Me;
  opp_end.me.hand = my_hand_saved;
  opp_end.me.hand_count = my_hand_cnt_saved;

  let reply_v = if opp_end.me.health <= 0 {
    -opts.lethal - 500.0
  } else if opp_end.opponent.health <= 0 {
    opts.lethal + 500.0
  } else {
    let base_r =
      base_leaf_value_gs_with_ctx(&opp_end, eval_opts, eval_w, eval_rk, model, lambda, reg);
    eval_te_leaf(&opp_end, moves, base_r, te_cfg, root_snap, ruleset, reg)
  };
  let w = opts.reply_weight.clamp(0.0, 1.0);
  (1.0 - w) * base_val + w * reply_v
}

pub fn enumerate_turn_ends(
  state0: &GameState,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  eval_opts: &EvalOpts,
  model: Option<&PhiModel>,
  lambda: f64,
  te_cfg: &TeLeafConfig,
  opts: &TurnEndsOpts,
  custom_leaf: Option<&dyn Fn(&GameState, &[Action]) -> f64>,
) -> TurnEndsResult {
  // Bind once per search. The unified static penalty already includes large followers.
  let scoped = model.filter(|_| lambda > 0.).map(|m| m.eval_opts(eval_opts));
  let eval_opts = scoped.as_deref().unwrap_or(eval_opts);
  let mut adjusted;
  let restore = lambda > 0. && model.is_some_and(|m| m.meta().restore_big_left);
  let te_cfg = if eval_opts.unified_board && !restore && te_cfg.big_left_w != 0. {
    adjusted = te_cfg.clone();
    adjusted.big_left_w = 0.;
    &adjusted
  } else { te_cfg };
  // A caller may supply an omniscient replay. Never search its hidden opponent hand.
  let mut sanitized;
  let state0 = if state0.opponent.hand.is_some() {
    sanitized = state0.clone();
    sanitized.opponent_mut().hand = None;
    &sanitized
  } else { state0 };
  let _p_func = profile::scope(Bucket::Func);
  profile::bump_calls(1);
  let t0 = Instant::now();
  let root_snap = {
    let _p_snap = profile::scope(Bucket::RootSnap);
    TeRootSnapshot::from_state_with_sigil(state0, te_cfg, reg, ruleset.earth_sigil_keyword())
  };
  let default_eval_w = Weights::default();
  let eval_w = eval_opts.weights.as_ref().unwrap_or(&default_eval_w);
  let eval_rk = ResolvedKeywords::from_custom(eval_opts.keywords.as_ref());
  let threat_root = assess_threat(state0, opts.clear_turn);
  let opp_atk_w = opts.opp_board_atk_penalty;
  let waste_pp_w = opts.waste_pp_penalty;
  let gap_min = opts.penalty_gap_min;
  let gate_by_must_clear = opts.penalty_on_must_clear != 0;
  let mut penalty_on = true;
  if (opp_atk_w != 0.0 || waste_pp_w != 0.0) && (gap_min > 0.0 || gate_by_must_clear) {
    let gap0 = (threat_root.threat_atk - threat_root.my_board_atk) as f64;
    penalty_on = if gate_by_must_clear {
      threat_root.must_clear && gap0 >= gap_min
    } else {
      gap0 >= gap_min
    };
  }

  // The model is fixed for this search. Different paths often share the same
  // feature vector even when their full states and path bonuses differ.
  // All candidate leaves share the public history at the decision root.
  let film_context=model.and_then(|m|m.context(state0));
  const MAX_MODEL_SCORES: usize = 8192;
  let scores = std::cell::RefCell::new(FxHashMap::default());
  let score = |features: &[f32; super::phi_vector::PHI_VECTOR_DIM], m: &PhiModel| {
    let infer = || super::phi_learned::conditioned_score(features,m,film_context.as_ref());
    if matches!(m, PhiModel::DeepMlp { .. } | PhiModel::Mlp { .. }) {
      let mut cache = scores.borrow_mut();
      let key = features.map(f32::to_bits);
      if cache.len() < MAX_MODEL_SCORES {
        return *cache.entry(key).or_insert_with(infer);
      }
      if let Some(&v) = cache.get(&key) {
        return v;
      }
    }
    infer()
  };

  let eval_leaf = |s: &GameState, path: &[Action]| -> f64 {
    let _p_eval = profile::scope(Bucket::NodeEval);
    profile::bump_leaves(1);
    let mut post_holder: Option<GameState> = None;
    let raw_v = if let Some(f) = custom_leaf {
      f(s, path)
    } else {
      if s.opponent.health > 0 && s.me.health > 0 && needs_settle_to_opp_draw(s, reg) {
        post_holder = Some(settle_to_opp_draw(s, ruleset, reg));
      }
      let view = post_holder.as_ref().unwrap_or(s);
      if view.opponent.health <= 0 {
        opts.lethal
      } else if view.me.health <= 0 {
        -opts.lethal
      } else {
        let base_v = base_leaf_dual_with_score(
          s,
          view,
          eval_opts,
          eval_w,
          &eval_rk,
          model,
          lambda,
          reg,
          score,
        );
        let _p_te = profile::scope(Bucket::LeafTe);
        eval_te_leaf_with_post(
          s,
          post_holder.as_ref(),
          path,
          base_v,
          te_cfg,
          &root_snap,
          ruleset,
          reg,
        )
      }
    };
    let view = post_holder.as_ref().unwrap_or(s);
    let after_threat = if opts.threat_weight > 0.0 {
      if raw_v.abs() >= opts.lethal {
        raw_v
      } else {
        let sw = opponent_swing(view);
        if sw.lethal {
          raw_v - opts.lethal
        } else {
          raw_v - sw.gain * opts.threat_weight
        }
      }
    } else {
      raw_v
    };
    if (opp_atk_w != 0.0 || waste_pp_w != 0.0) && penalty_on {
      if after_threat.abs() >= opts.lethal {
        return after_threat;
      }
      let mut d = 0.0;
      if opp_atk_w != 0.0 {
        d += (sum_atk_board(&view.opponent.board) as f64) * opp_atk_w;
      }
      if waste_pp_w != 0.0 {
        d += (pp_of(s) as f64) * waste_pp_w;
      }
      after_threat - d
    } else {
      after_threat
    }
  };

  let nodes = 0_usize;
  let mut pruned = 0_usize;
  let deduped = 0_usize;
  let ends = 0_usize;
  let deepest = 0_usize;
  let aborted = false;

  let per_first_cap = opts.per_first_cap;
  let budget = if opts.node_cap > 0 {
    opts.node_cap
  } else {
    usize::MAX
  };
  let mut any_trunc = false;
  let best_val = f64::NEG_INFINITY;
  let best_index: Option<usize> = None;
  let best_moves: Option<Vec<Action>> = None;
  let best_depth: isize = -1;
  let best_foe_atk: i32 = i32::MAX;

  let min_stop_depth = opts.min_stop_depth;
  let stop_only_leaf = opts.stop_only_leaf != 0;
  let tie_break = opts.tie_break;
  const TIE_EPS: f64 = 1e-9;

  #[inline]
  fn is_better(
    tie_break: TieBreak,
    val: f64,
    depth: usize,
    foe_atk: i32,
    b_val: f64,
    b_depth: isize,
    b_foe: i32,
  ) -> bool {
    if tie_break == TieBreak::First {
      return val > b_val;
    }
    if val > b_val + TIE_EPS {
      return true;
    }
    if val > b_val - TIE_EPS {
      return match tie_break {
        TieBreak::Deeper => (depth as isize) > b_depth,
        TieBreak::Clear => foe_atk < b_foe,
        TieBreak::ClearDeeper => {
          foe_atk < b_foe || (foe_atk == b_foe && (depth as isize) > b_depth)
        }
        TieBreak::First => false,
      };
    }
    false
  }

  let stops = 0_usize;
  let any_stop = false;
  let shallow_val = f64::NEG_INFINITY;
  let shallow_index: Option<usize> = None;
  let shallow_moves: Option<Vec<Action>> = None;

  let key_forecast = super::forecast::forecast(&state0.opponent, ruleset, reg, opts.key_card_top_k);
  let reply_gate_ok = if opts.reply_top_k > 0 && custom_leaf.is_none() {
    if opts.reply_threat_ratio <= 0.0 {
      true
    } else {
      let opp_non_evo = state0
        .opponent
        .board
        .iter()
        .any(|u| u.health > 0 && !u.evolved);
      let evo_bonus = if !opp_non_evo {
        0
      } else {
        super::search::public_evo_bonus(state0)
      };
      let pub_threat = threat_root.threat_atk + evo_bonus;
      threat_root.must_clear
        || (pub_threat as f64) >= (state0.me.health.max(1) as f64) * opts.reply_threat_ratio
    }
  } else {
    false
  };
  let top_k = if reply_gate_ok {
    opts.top_k.max(opts.reply_top_k)
  } else {
    opts.top_k
  };
  let top_vals: Vec<TopValEntry> = if top_k > 0 {
    Vec::with_capacity(top_k + 1)
  } else {
    Vec::new()
  };

  let seen: Option<FxHashSet<u128>> = if opts.dedupe != 0 {
    // 单局节点数通常只有几百，预分配 8K 槽（~278KB）会直接打穿 L1d；按 1024 封顶后
    // 溢出时 HashMap 自行倍增，总代价更低。
    let init_cap = if opts.node_cap > 0 {
      opts.node_cap.clamp(256, 1024)
    } else {
      256
    };
    Some(FxHashSet::with_capacity_and_hasher(init_cap, BuildHasherDefault::default()))
  } else {
    None
  };
  let include_combo_hash = opts.hash_combo || opts.use_combo_need;

  let track_clear = opts.track_clear != 0;
  let clear_atk: i32 = i32::MAX;
  let clear_moves: Option<Vec<Action>> = None;
  let clear_index: Option<usize> = None;
  let clear_best: Option<f64> = None;

  let per_first_enabled = opts.per_first != 0;
  let per_first_best: HashMap<isize, PerFirstEntry> = HashMap::new();
  let per_first_min_enabled = per_first_enabled && opts.per_first_min_foe != 0;
  let per_first_min_best: HashMap<isize, PerFirstMinEntry> = HashMap::new();

  #[inline]
  fn gate_inc_fast(use_combo_need: bool, reg: &CardRegistry, a: &Action, n_play: i32) -> i32 {
    if !use_combo_need || a.action_type != "PLAY_CARD" {
      return 0;
    }
    let Some(need) = combo_need_of_idx(a.card_idx, a.card_id.as_deref(), reg, true) else {
      return 0;
    };
    if need > 0 && n_play >= need {
      1
    } else {
      0
    }
  }

  #[inline]
  fn note_clear_fast(
    stop_val: f64,
    st: &GameState,
    moves: &[Action],
    idx: Option<usize>,
    c_atk: &mut i32,
    c_moves: &mut Option<Vec<Action>>,
    c_idx: &mut Option<usize>,
    c_best: &mut Option<f64>,
  ) {
    let a = sum_atk_board(&st.opponent.board);
    if a < *c_atk {
      *c_atk = a;
      *c_moves = Some(moves.to_vec());
      *c_idx = idx;
      *c_best = Some(stop_val);
    } else if a == *c_atk && c_best.is_none_or(|cur| stop_val > cur) {
      *c_best = Some(stop_val);
    }
  }

  #[inline]
  fn push_top_fast(
    top_k: usize,
    v: f64,
    depth: usize,
    moves: &[Action],
    index: Option<usize>,
    list: &mut Vec<TopValEntry>,
  ) {
    if top_k == 0 || !v.is_finite() {
      return;
    }
    if list.len() >= top_k && v <= list[list.len() - 1].v {
      return;
    }
    list.push(TopValEntry {
      v,
      depth,
      moves: moves.to_vec(),
      index,
    });
    let mut i = list.len() - 1;
    while i > 0 && list[i - 1].v < v {
      list.swap(i - 1, i);
      i -= 1;
    }
    if list.len() > top_k {
      list.pop();
    }
  }

  struct SearchCtx<'a, F: Fn(&GameState, &[Action]) -> f64> {
    ruleset: &'a Ruleset,
    reg: &'a CardRegistry,
    opts: &'a TurnEndsOpts,
    include_combo_hash: bool,
    min_stop_depth: usize,
    stop_only_leaf: bool,
    tie_break: TieBreak,
    top_k: usize,
    track_clear: bool,
    per_first_enabled: bool,
    per_first_min_enabled: bool,
    eval_leaf: &'a F,
    nodes: usize,
    pruned: usize,
    deduped: usize,
    ends: usize,
    stops: usize,
    deepest: usize,
    aborted: bool,
    budget: usize,
    any_stop: bool,
    root_pending: bool,
    best_lethal: bool,
    best_val: f64,
    best_index: Option<usize>,
    best_moves: Option<Vec<Action>>,
    best_depth: isize,
    best_foe_atk: i32,
    shallow_val: f64,
    shallow_index: Option<usize>,
    shallow_moves: Option<Vec<Action>>,
    top_vals: Vec<TopValEntry>,
    seen: Option<FxHashSet<u128>>,
    clear_atk: i32,
    clear_moves: Option<Vec<Action>>,
    clear_index: Option<usize>,
    clear_best: Option<f64>,
    per_first_best: HashMap<isize, PerFirstEntry>,
    per_first_min_best: HashMap<isize, PerFirstMinEntry>,
    act_bufs: Vec<Vec<Action>>,
    diag: Option<SearchDiag>,
  }

  fn walk<F: Fn(&GameState, &[Action]) -> f64>(
    ctx: &mut SearchCtx<'_, F>,
    st: &GameState,
    depth: usize,
    moves: &mut Vec<Action>,
    draws: usize,
    first_index: Option<usize>,
    gate_fire: i32,
    sevo_st: u8,
    ao_st: u8,
  ) {
    ctx.nodes += 1;
    profile::bump_nodes(1);
    if depth > ctx.deepest {
      ctx.deepest = depth;
    }
    if ctx.nodes > ctx.budget {
      ctx.aborted = true;
      return;
    }

    // Reserving PP alone cannot improve a turn end. Explore the continuation,
    // but only score the reservation once a payment actually consumes it.
    let unused_reservation = !ctx.root_pending && st.opponent.health > 0
      && st.me.extra_pp.as_ref().is_some_and(|xp| xp.pending);
    let stop_val = if unused_reservation { f64::NEG_INFINITY } else { (ctx.eval_leaf)(st, moves) };
    let mut p_book = profile::scope(Bucket::NodeBook);
    ctx.ends += 1;
    if let Some(d) = ctx.diag.as_mut() {
      if !unused_reservation && stop_val.is_finite() {
        let used_evo = moves.iter().any(|m| m.action_type == "EVOLVE");
        if used_evo {
          d.evo_terminal_count += 1;
          d.best_evo_score = Some(d.best_evo_score.map_or(stop_val, |cur| cur.max(stop_val)));
        } else {
          d.best_no_evo_score = Some(d.best_no_evo_score.map_or(stop_val, |cur| cur.max(stop_val)));
        }
      }
    }
    if !unused_reservation && ctx.track_clear {
      note_clear_fast(
        stop_val,
        st,
        moves,
        first_index,
        &mut ctx.clear_atk,
        &mut ctx.clear_moves,
        &mut ctx.clear_index,
        &mut ctx.clear_best,
      );
    }
    if !unused_reservation && ctx.top_k > 0 {
      push_top_fast(ctx.top_k, stop_val, depth, moves, first_index, &mut ctx.top_vals);
    }
    if ctx.per_first_enabled && stop_val.is_finite() {
      let k = first_index.map_or(-1_isize, |i| i as isize);
      let replace = ctx
        .per_first_best
        .get(&k)
        .is_none_or(|cur| stop_val > cur.v);
      if replace {
        ctx.per_first_best.insert(
          k,
          PerFirstEntry {
            first_index: k,
            v: stop_val,
            depth,
            moves: moves.clone(),
          },
        );
      }
    }
    if !unused_reservation && ctx.per_first_min_enabled {
      let k = first_index.map_or(-1_isize, |i| i as isize);
      let fa = sum_atk_board(&st.opponent.board);
      let replace = ctx
        .per_first_min_best
        .get(&k)
        .is_none_or(|cur| fa < cur.fa || (fa == cur.fa && depth > cur.depth));
      if replace {
        ctx.per_first_min_best.insert(
          k,
          PerFirstMinEntry {
            first_index: k,
            fa,
            depth,
            moves: moves.clone(),
          },
        );
      }
    }

    drop(p_book.take());

    let over_max = depth >= ctx.opts.max_moves;
    let decided = st.opponent.health <= 0 || st.me.health <= 0;
    let raw = if !over_max && !decided {
      let mut buf = if depth < ctx.act_bufs.len() {
        std::mem::take(&mut ctx.act_bufs[depth])
      } else {
        Vec::with_capacity(28)
      };
      {
        let _p_enum = profile::scope(Bucket::NodeEnum);
        enumerate_actions_into(st, ctx.ruleset, ctx.reg, true, &mut buf);
      }
      Some(buf)
    } else {
      None
    };

    let can_stop = if ctx.stop_only_leaf {
      over_max || decided || raw.as_ref().is_none_or(|v| v.is_empty())
    } else {
      depth >= ctx.min_stop_depth
    };

    let mut p_stop = profile::scope(Bucket::NodeBook);
    if can_stop && !unused_reservation {
      ctx.any_stop = true;
      ctx.stops += 1;
      let foe_atk = if ctx.tie_break == TieBreak::First {
        0
      } else {
        sum_atk_board(&st.opponent.board)
      };
      // Winning on board takes precedence over speculative scores. Avoid
      // optional activations/draws which would force a fresh search.
      let lethal = st.opponent.health <= 0 && st.me.health > 0;
      let better = if lethal || ctx.best_lethal {
        lethal && (!ctx.best_lethal || (depth as isize) < ctx.best_depth)
      } else {
        is_better(
          ctx.tie_break,
          stop_val,
          depth,
          foe_atk,
          ctx.best_val,
          ctx.best_depth,
          ctx.best_foe_atk,
        )
      };
      if better {
        ctx.best_lethal = lethal;
        ctx.best_val = stop_val;
        ctx.best_index = first_index;
        ctx.best_moves = Some(moves.clone());
        ctx.best_depth = depth as isize;
        ctx.best_foe_atk = if ctx.tie_break == TieBreak::First {
          sum_atk_board(&st.opponent.board)
        } else {
          foe_atk
        };
      }
    } else if stop_val > ctx.shallow_val {
      ctx.shallow_val = stop_val;
      ctx.shallow_index = first_index;
      ctx.shallow_moves = Some(moves.clone());
    }
    drop(p_stop.take());

    let Some(mut raw) = raw else {
      return;
    };
    if raw.is_empty() {
      if depth < ctx.act_bufs.len() {
        ctx.act_bufs[depth] = raw;
      }
      return;
    }

    if ctx.opts.prune == 0 {
      if raw.len() > 2
        && raw
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 11034120)
      {
        let pp0 = pp_of(st);
        let hand_slice = st.me.hand_slice();
        let unused_expp = st
          .me
          .extra_pp
          .as_ref()
          .is_some_and(|xp| xp.available && !xp.used_this_turn);
        raw.sort_by_key(|a| {
          let cost = if a.action_type == "PLAY_CARD" {
            a.hand_index
              .and_then(|hi| hand_slice.get(hi))
              .map_or(0, |c| c.cost.max(0))
          } else {
            0
          };
          chimera_walk_priority(a, pp0 - cost, unused_expp)
        });
      }
      let need_dedupe = raw.len() > 1;
      let mut eq_stack = [0_u128; 24];
      let mut eq_stack_len = 0_usize;
      let mut eq_heap: Option<FxHashSet<u128>> = if need_dedupe && raw.len() > 24 {
        Some(FxHashSet::with_capacity_and_hasher(raw.len(), BuildHasherDefault::default()))
      } else {
        None
      };

      for a in raw.drain(..) {
        if let Some(d) = ctx.diag.as_mut() {
          if a.action_type == "EVOLVE" {
            d.evo_generated_count += 1;
          }
        }
        if need_dedupe {
          let k = profile::scoped(Bucket::NodeHash, || equiv_action_hash(&a, st));
          let is_new = if let Some(set) = eq_heap.as_mut() {
            set.insert(k)
          } else if eq_stack[..eq_stack_len].contains(&k) {
            false
          } else {
            eq_stack[eq_stack_len] = k;
            eq_stack_len += 1;
            true
          };
          if !is_new {
            ctx.pruned += 1;
            if let Some(d) = ctx.diag.as_mut() {
              if a.action_type == "EVOLVE" {
                d.evo_pruned_count += 1;
              }
            }
            continue;
          }
        }

        let ns = profile::scoped(Bucket::NodeApply, || {
          apply_action_locally(st, &a, ctx.ruleset, ctx.reg)
        });
        let n_play_now = if a.action_type == "PLAY_CARD" {
          st.me.counters.get("combo").copied().unwrap_or(0) + 1
        } else {
          0
        };
        let g_next = gate_fire + gate_inc_fast(ctx.opts.use_combo_need, ctx.reg, &a, n_play_now);
        let next_sevo = next_sevo_state(sevo_st, &a, ctx.opts.track_sevo_order);
        let next_ao = next_ao_state(ao_st, &a);
        let is_evo = a.action_type == "EVOLVE";
        moves.push(a);

        if let Some(seen_set) = ctx.seen.as_mut() {
          let mut p_hash = profile::scope(Bucket::NodeHash);
          let h = compose_seen_key(
            first_index,
            g_next,
            sevo_tag_from_state(next_sevo),
            ao_tag_from_state(next_ao),
            hash_state_128(&ns, ctx.include_combo_hash),
          );
          let is_new = seen_set.insert(h);
          drop(p_hash.take());
          if !is_new {
            ctx.deduped += 1;
            if is_evo {
              if let Some(d) = ctx.diag.as_mut() {
                d.evo_pruned_count += 1;
              }
            }
            moves.pop();
            continue;
          }
        }

        if is_evo {
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_expanded_count += 1;
          }
        }
        walk(
          ctx,
          &ns,
          depth + 1,
          moves,
          0,
          first_index,
          g_next,
          next_sevo,
          next_ao,
        );
        moves.pop();
        if ctx.aborted {
          break;
        }
      }
      if depth < ctx.act_bufs.len() {
        raw.clear();
        ctx.act_bufs[depth] = raw;
      }
      return;
    }

    let need_dedupe = raw.len() > 1;
    let mut eq_stack = [0_u128; 24];
    let mut eq_stack_len = 0_usize;
    let mut eq_heap: Option<FxHashSet<u128>> = if need_dedupe && raw.len() > 24 {
      Some(FxHashSet::with_capacity_and_hasher(raw.len(), BuildHasherDefault::default()))
    } else {
      None
    };

    let clearing = {
      let t = assess_threat(st, ctx.opts.clear_turn);
      t.must_clear && t.threat_atk > 0
    };
    let pp0 = pp_of(st);
    let mut min_clear_cost = i32::MAX;
    let mut kids: Vec<(Action, GameState, ChildKind, i32)> = Vec::with_capacity(raw.len());
    for a in raw.drain(..) {
      if let Some(d) = ctx.diag.as_mut() {
        if a.action_type == "EVOLVE" {
          d.evo_generated_count += 1;
        }
      }
      if need_dedupe {
        let k = profile::scoped(Bucket::NodeHash, || equiv_action_hash(&a, st));
        let is_new = if let Some(set) = eq_heap.as_mut() {
          set.insert(k)
        } else if eq_stack[..eq_stack_len].contains(&k) {
          false
        } else {
          eq_stack[eq_stack_len] = k;
          eq_stack_len += 1;
          true
        };
        if !is_new {
          ctx.pruned += 1;
          if let Some(d) = ctx.diag.as_mut() {
            if a.action_type == "EVOLVE" {
              d.evo_pruned_count += 1;
            }
          }
          continue;
        }
      }
      let (ns, kind, cost) = profile::scoped(Bucket::NodeApply, || {
        let ns = apply_action_locally(st, &a, ctx.ruleset, ctx.reg);
        let kind = classify_child(st, &ns);
        let cost = (pp0 - pp_of(&ns)).max(0);
        (ns, kind, cost)
      });
      if kind == ChildKind::Clear && cost < min_clear_cost {
        min_clear_cost = cost;
      }
      kids.push((a, ns, kind, cost));
    }
    if depth < ctx.act_bufs.len() {
      ctx.act_bufs[depth] = raw;
    }

    if ctx.opts.lethal_order && kids.len() > 1 {
      let opp_guarded = st
        .opponent
        .board
        .iter()
        .any(|u| u.health > 0 && crate::core::states::is_active_guard(u));
      kids.sort_by_key(|(a, ns, _, _)| {
        if ns.opponent.health <= 0 && ns.me.health > 0 {
          0_u8
        } else if a.action_type == "ACTIVATE" {
          1_u8
        } else if a.action_type == "ATTACK" && a.target_kind.as_deref() == Some("LEADER") {
          2_u8
        } else if a.action_type == "ATTACK" && opp_guarded {
          3_u8
        } else if a.action_type == "EVOLVE" {
          4_u8
        } else if a.action_type == "PLAY_CARD" && ns.opponent.health < st.opponent.health {
          5_u8
        } else if a.action_type == "PLAY_CARD" {
          6_u8
        } else {
          7_u8
        }
      });
    } else if kids.len() > 2
      && kids
        .iter()
        .any(|(a, _, _, _)| a.action_type == "PLAY_CARD" && a.cid_num() == 11034120)
    {
      let unused_expp = st
        .me
        .extra_pp
        .as_ref()
        .is_some_and(|xp| xp.available && !xp.used_this_turn);
      kids.sort_by_key(|(a, ns, _, _)| chimera_walk_priority(a, pp_of(ns), unused_expp));
    }

    for (a, ns, kind, cost) in kids {
      let is_evo = a.action_type == "EVOLVE";
      if clearing && depth == 0 && ctx.opts.prune_board != 0 && kind == ChildKind::Board {
        ctx.pruned += 1;
        if is_evo {
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
        }
        continue;
      }
      if clearing && kind == ChildKind::Draw && min_clear_cost != i32::MAX {
        let room = pp0 - min_clear_cost - cost;
        if room < 0 {
          ctx.pruned += 1;
          if is_evo {
            if let Some(d) = ctx.diag.as_mut() {
              d.evo_pruned_count += 1;
            }
          }
          continue;
        }
      }
      if kind == ChildKind::Draw && draws >= ctx.opts.draw_cap {
        ctx.pruned += 1;
        if is_evo {
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
        }
        continue;
      }

      let n_play_now = if a.action_type == "PLAY_CARD" {
        st.me.counters.get("combo").copied().unwrap_or(0) + 1
      } else {
        0
      };
      let g_next = gate_fire + gate_inc_fast(ctx.opts.use_combo_need, ctx.reg, &a, n_play_now);
      let next_sevo = next_sevo_state(sevo_st, &a, ctx.opts.track_sevo_order);
      let next_ao = next_ao_state(ao_st, &a);
      moves.push(a);
      let next_draws = if kind == ChildKind::Draw { draws + 1 } else { 0 };

      if let Some(seen_set) = ctx.seen.as_mut() {
        let mut p_hash = profile::scope(Bucket::NodeHash);
        let h = compose_seen_key(
          first_index,
          g_next,
          sevo_tag_from_state(next_sevo),
          ao_tag_from_state(next_ao),
          hash_state_128(&ns, ctx.include_combo_hash),
        );
        let is_new = seen_set.insert(h);
        drop(p_hash.take());
        if !is_new {
          ctx.deduped += 1;
          if is_evo {
            if let Some(d) = ctx.diag.as_mut() {
              d.evo_pruned_count += 1;
            }
          }
          moves.pop();
          continue;
        }
      }

      if is_evo {
        if let Some(d) = ctx.diag.as_mut() {
          d.evo_expanded_count += 1;
        }
      }
      walk(
        ctx,
        &ns,
        depth + 1,
        moves,
        next_draws,
        first_index,
        g_next,
        next_sevo,
        next_ao,
      );
      moves.pop();
      if ctx.aborted {
        return;
      }
    }
  }

  let mut p_root_enum = profile::scope(Bucket::RootEnum);
  let top_raw = enumerate_actions(state0, ruleset, reg);
  let mut top_index: FxHashMap<u128, usize> =
    FxHashMap::with_capacity_and_hasher(top_raw.len(), BuildHasherDefault::default());
  let mut end_idx: Option<usize> = None;
  for (i, a) in top_raw.iter().enumerate() {
    if a.action_type == "END_TURN" {
      if end_idx.is_none() {
        end_idx = Some(i);
      }
    } else {
      top_index.insert(turn_ends_action_hash(a), i);
    }
  }
  drop(p_root_enum.take());

  let top_clearing = if opts.prune != 0 {
    let t = assess_threat(state0, opts.clear_turn);
    t.must_clear && t.threat_atk > 0
  } else {
    false
  };
  let top_pp = pp_of(state0);
  let mut top_eq_seen: FxHashSet<u128> =
    FxHashSet::with_capacity_and_hasher(top_raw.len(), BuildHasherDefault::default());
  let mut top_kids: Vec<(Action, GameState, ChildKind, i32)> = Vec::with_capacity(top_raw.len());
  let mut top_min_clear = i32::MAX;
  for a in &top_raw {
    if a.action_type == "END_TURN" {
      continue;
    }
    let eqk = profile::scoped(Bucket::NodeHash, || equiv_action_hash(a, state0));
    if !top_eq_seen.insert(eqk) {
      pruned += 1;
      continue;
    }
    let (ns, kind, cost) = profile::scoped(Bucket::RootApply, || {
      let ns = apply_action_locally(state0, a, ruleset, reg);
      let kind = if opts.prune != 0 {
        classify_child(state0, &ns)
      } else {
        ChildKind::Other
      };
      let cost = if opts.prune != 0 {
        (top_pp - pp_of(&ns)).max(0)
      } else {
        0
      };
      (ns, kind, cost)
    });
    if kind == ChildKind::Clear && cost < top_min_clear {
      top_min_clear = cost;
    }
    top_kids.push((a.clone(), ns, kind, cost));
  }

  // 启动优先稳定排序；启用 lethal_order 时前置直接斩杀、打脸、解守护与进化动作。
  if opts.lethal_order {
    let opp_guarded = state0
      .opponent
      .board
      .iter()
      .any(|u| u.health > 0 && crate::core::states::is_active_guard(u));
    let fast_face = crate::core::legality::leader_face_damage(state0) >= state0.opponent.health
      && state0.opponent.health > 0;
    top_kids.sort_by_key(|(a, ns, _, _)| {
      if ns.opponent.health <= 0 && ns.me.health > 0 {
        0_u8
      } else if fast_face && a.action_type == "ATTACK" && a.target_kind.as_deref() == Some("LEADER") {
        1_u8
      } else if a.action_type == "ACTIVATE" {
        2_u8
      } else if a.action_type == "ATTACK" && a.target_kind.as_deref() == Some("LEADER") {
        3_u8
      } else if a.action_type == "ATTACK" && opp_guarded {
        4_u8
      } else if a.action_type == "EVOLVE" {
        5_u8
      } else if a.action_type == "PLAY_CARD" && ns.opponent.health < state0.opponent.health {
        6_u8
      } else {
        7_u8
      }
    });
  } else {
    top_kids.sort_by_key(|(a, _, _, _)| if a.action_type == "ACTIVATE" { 0_u8 } else { 1_u8 });
  }

  let root_evo_legal = if opts.collect_diag {
    top_raw.iter().filter(|a| a.action_type == "EVOLVE").count()
  } else {
    0
  };
  let init_diag = if opts.collect_diag {
    Some(SearchDiag {
      evo_legal_count: root_evo_legal,
      evo_generated_count: root_evo_legal,
      remaining_ep: state0.me.ep_remaining,
      remaining_sep: state0.me.sep_remaining,
      ..SearchDiag::default()
    })
  } else {
    None
  };
  let mut ctx = SearchCtx {
    root_pending: state0.me.extra_pp.as_ref().is_some_and(|xp| xp.pending),
    best_lethal: false,
    ruleset,
    reg,
    opts,
    include_combo_hash,
    min_stop_depth,
    stop_only_leaf,
    tie_break,
    top_k,
    track_clear,
    per_first_enabled,
    per_first_min_enabled,
    eval_leaf: &eval_leaf,
    nodes,
    pruned,
    deduped,
    ends,
    stops,
    deepest,
    aborted,
    budget,
    any_stop,
    best_val,
    best_index,
    best_moves,
    best_depth,
    best_foe_atk,
    shallow_val,
    shallow_index,
    shallow_moves,
    top_vals,
    seen,
    clear_atk,
    clear_moves,
    clear_index,
    clear_best,
    per_first_best,
    per_first_min_best,
    act_bufs: (0..(opts.max_moves + 2)).map(|_| Vec::new()).collect(),
    diag: init_diag,
  };

  let mut top_count = 0_usize;
  let n_kids = top_kids.len();
  let mut reserved_evo_kids: Vec<(Action, GameState, ChildKind, i32)> = Vec::new();
  for (ki, (a, ns, kind, cost)) in top_kids.into_iter().enumerate() {
    let is_evo = a.action_type == "EVOLVE";
    if opts.evo_reserve_cap > 0 && ctx.aborted && is_evo {
      reserved_evo_kids.push((a, ns, kind, cost));
      continue;
    }
    if ctx.aborted {
      continue;
    }
    if top_clearing && opts.prune != 0 && kind == ChildKind::Draw && top_min_clear != i32::MAX {
      let room = top_pp - top_min_clear - cost;
      if room < 0 {
        ctx.pruned += 1;
        if is_evo {
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
        }
        continue;
      }
    }
    if opts.prune != 0 && kind == ChildKind::Draw && opts.draw_cap == 0 {
      ctx.pruned += 1;
      if is_evo {
        if let Some(d) = ctx.diag.as_mut() {
          d.evo_pruned_count += 1;
        }
      }
      continue;
    }
    let idx = top_index.get(&turn_ends_action_hash(&a)).copied();
    let g_top = gate_inc_fast(
      opts.use_combo_need,
      reg,
      &a,
      state0.me.counters.get("combo").copied().unwrap_or(0) + 1,
    );
    if let Some(seen_set) = ctx.seen.as_mut() {
      let mut p_hash = profile::scope(Bucket::NodeHash);
      let h = compose_seen_key(
        idx,
        g_top,
        0,
        0,
        hash_state_128(&ns, include_combo_hash),
      );
      let is_new = seen_set.insert(h);
      drop(p_hash.take());
      if !is_new {
        ctx.deduped += 1;
        if is_evo {
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
        }
        continue;
      }
    }
    if is_evo {
      if let Some(d) = ctx.diag.as_mut() {
        d.evo_expanded_count += 1;
      }
    }
    top_count += 1;
    let init_sevo = next_sevo_state(0, &a, opts.track_sevo_order);
    let init_ao = next_ao_state(0, &a);
    let mut moves_buf = vec![a];
    let init_draws = if kind == ChildKind::Draw { 1 } else { 0 };
    if per_first_cap > 0 {
      let remaining_kids = n_kids - ki;
      let node_cap = if opts.node_cap > 0 { opts.node_cap } else { usize::MAX };
      let leftover = node_cap.saturating_sub(ctx.nodes);
      let mine = per_first_cap.max(leftover / remaining_kids);
      ctx.budget = ctx.nodes.saturating_add(mine);
      ctx.aborted = false;
      walk(
        &mut ctx,
        &ns,
        1,
        &mut moves_buf,
        init_draws,
        idx,
        g_top,
        init_sevo,
        init_ao,
      );
      if ctx.aborted {
        any_trunc = true;
      }
      continue;
    }
    walk(
      &mut ctx,
      &ns,
      1,
      &mut moves_buf,
      init_draws,
      idx,
      g_top,
      init_sevo,
      init_ao,
    );
    if ctx.aborted {
      if opts.evo_reserve_cap == 0 {
        break;
      }
    }
  }

  // 若主预算提前耗尽且存在未展开的合法进化根分支，使用有上限的小额外预算覆盖它们。
  if opts.evo_reserve_cap > 0 && !reserved_evo_kids.is_empty() && !ctx.best_lethal {
    let saved_budget = ctx.budget;
    let saved_aborted = ctx.aborted;
    for (a, ns, kind, cost) in reserved_evo_kids {
      if top_clearing && opts.prune != 0 && kind == ChildKind::Draw && top_min_clear != i32::MAX {
        if top_pp - top_min_clear - cost < 0 {
          ctx.pruned += 1;
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
          continue;
        }
      }
      if opts.prune != 0 && kind == ChildKind::Draw && opts.draw_cap == 0 {
        ctx.pruned += 1;
        if let Some(d) = ctx.diag.as_mut() {
          d.evo_pruned_count += 1;
        }
        continue;
      }
      let idx = top_index.get(&turn_ends_action_hash(&a)).copied();
      let g_top = gate_inc_fast(
        opts.use_combo_need,
        reg,
        &a,
        state0.me.counters.get("combo").copied().unwrap_or(0) + 1,
      );
      if let Some(seen_set) = ctx.seen.as_mut() {
        let mut p_hash = profile::scope(Bucket::NodeHash);
        let h = compose_seen_key(idx, g_top, 0, 0, hash_state_128(&ns, include_combo_hash));
        let is_new = seen_set.insert(h);
        drop(p_hash.take());
        if !is_new {
          ctx.deduped += 1;
          if let Some(d) = ctx.diag.as_mut() {
            d.evo_pruned_count += 1;
          }
          continue;
        }
      }
      if let Some(d) = ctx.diag.as_mut() {
        d.evo_expanded_count += 1;
      }
      top_count += 1;
      let init_sevo = next_sevo_state(0, &a, opts.track_sevo_order);
      let init_ao = next_ao_state(0, &a);
      let mut moves_buf = vec![a];
      let init_draws = if kind == ChildKind::Draw { 1 } else { 0 };
      ctx.budget = ctx.nodes.saturating_add(opts.evo_reserve_cap);
      ctx.aborted = false;
      walk(
        &mut ctx,
        &ns,
        1,
        &mut moves_buf,
        init_draws,
        idx,
        g_top,
        init_sevo,
        init_ao,
      );
      any_trunc = true;
      if ctx.best_lethal {
        break;
      }
    }
    ctx.budget = saved_budget;
    ctx.aborted = saved_aborted;
  }

  // 顶层 END_TURN 候选
  let mut p_tail = profile::scope(Bucket::Tail);
  let end_val = eval_leaf(state0, &[]);
  ctx.ends += 1;
  if track_clear {
    note_clear_fast(
      end_val,
      state0,
      &[],
      end_idx,
      &mut ctx.clear_atk,
      &mut ctx.clear_moves,
      &mut ctx.clear_index,
      &mut ctx.clear_best,
    );
  }
  if top_k > 0 {
    push_top_fast(top_k, end_val, 0, &[], end_idx, &mut ctx.top_vals);
  }
  if per_first_enabled && end_val.is_finite() {
    let k = end_idx.map_or(-1_isize, |i| i as isize);
    let replace = ctx
      .per_first_best
      .get(&k)
      .is_none_or(|cur| end_val > cur.v);
    if replace {
      ctx.per_first_best.insert(
        k,
        PerFirstEntry {
          first_index: k,
          v: end_val,
          depth: 0,
          moves: Vec::new(),
        },
      );
    }
  }
  if per_first_min_enabled {
    let k = end_idx.map_or(-1_isize, |i| i as isize);
    let fa = sum_atk_board(&state0.opponent.board);
    let replace = ctx
      .per_first_min_best
      .get(&k)
      .is_none_or(|cur| fa < cur.fa);
    if replace {
      ctx.per_first_min_best.insert(
        k,
        PerFirstMinEntry {
          first_index: k,
          fa,
          depth: 0,
          moves: Vec::new(),
        },
      );
    }
  }
  if 0 >= min_stop_depth {
    ctx.any_stop = true;
    ctx.stops += 1;
    let end_foe_atk = if tie_break == TieBreak::First {
      0
    } else {
      sum_atk_board(&state0.opponent.board)
    };
    if !ctx.best_lethal && is_better(
      tie_break,
      end_val,
      0,
      end_foe_atk,
      ctx.best_val,
      ctx.best_depth,
      ctx.best_foe_atk,
    ) {
      ctx.best_val = end_val;
      ctx.best_index = end_idx;
      ctx.best_moves = Some(Vec::new());
      ctx.best_depth = 0;
      ctx.best_foe_atk = if tie_break == TieBreak::First {
        sum_atk_board(&state0.opponent.board)
      } else {
        end_foe_atk
      };
    }
  } else if end_val > ctx.shallow_val {
    ctx.shallow_val = end_val;
    ctx.shallow_index = end_idx;
    ctx.shallow_moves = Some(Vec::new());
  }

  if !ctx.any_stop && ctx.shallow_moves.is_some() {
    ctx.best_val = ctx.shallow_val;
    ctx.best_index = ctx.shallow_index;
    ctx.best_moves = ctx.shallow_moves.take();
  }

  if reply_gate_ok && !ctx.best_lethal {
    let mut cands: Vec<TopValEntry> = Vec::with_capacity(opts.reply_top_k + 1);
    if let Some(bm) = ctx.best_moves.as_ref() {
      cands.push(TopValEntry {
        v: ctx.best_val,
        depth: bm.len(),
        moves: bm.clone(),
        index: ctx.best_index,
      });
    }
    for e in &ctx.top_vals {
      if cands.len() >= opts.reply_top_k {
        break;
      }
      let dup = cands
        .iter()
        .any(|c| moves_eq(&c.moves, &e.moves) && c.index == e.index);
      if !dup {
        cands.push(e.clone());
      }
    }
    let mut best_adj = f64::NEG_INFINITY;
    let mut best_cand: Option<TopValEntry> = None;
    for c in cands {
      let evaluate = |hypothesis| eval_public_reply_score(
        state0,
        hypothesis,
        &c.moves,
        c.v,
        ruleset,
        reg,
        eval_opts,
        eval_w,
        &eval_rk,
        model,
        lambda,
        te_cfg,
        &root_snap,
        opts,
      );
      let public = evaluate(None);
      let mut adj = public;
      if !key_forecast.is_empty() && c.v.is_finite() && c.v.abs() < opts.lethal {
        // Mutually exclusive single-card hypotheses. Reserve weight for the
        // public-only line even when multiple key cards often appear together.
        let total: f64 = key_forecast.iter().map(|f|f.play_rate).sum();
        let scale = 0.8 / total.max(0.8);
        for f in &key_forecast {
          adj += scale * f.play_rate * (evaluate(Some(f)) - public);
        }
      }
      if best_cand.is_none() || adj > best_adj {
        best_adj = adj;
        best_cand = Some(TopValEntry {
          v: adj,
          depth: c.depth,
          moves: c.moves,
          index: c.index,
        });
      }
    }
    if let Some(bc) = best_cand {
      ctx.best_val = bc.v;
      ctx.best_index = bc.index;
      ctx.best_moves = Some(bc.moves);
    }
  }

  let mut per_first_vec: Vec<PerFirstEntry> = if per_first_enabled {
    ctx.per_first_best.into_values().collect()
  } else {
    Vec::new()
  };
  per_first_vec.sort_by_key(|e| e.first_index);

  let mut per_first_min_vec: Vec<PerFirstMinEntry> = if per_first_min_enabled {
    ctx.per_first_min_best.into_values().collect()
  } else {
    Vec::new()
  };
  per_first_min_vec.sort_by_key(|e| e.first_index);

  let exact = if per_first_cap > 0 {
    !any_trunc
  } else {
    !ctx.aborted
  };
  drop(p_tail.take());
  let out_diag = ctx.diag.map(|mut d| {
    d.node_cap_hit = !exact;
    d
  });
  let out_top_vals = if opts.top_k > 0 {
    let mut tv = ctx.top_vals;
    tv.truncate(opts.top_k);
    tv
  } else {
    Vec::new()
  };

  TurnEndsResult {
    key_forecast,
    index: ctx.best_index,
    value: ctx.best_val,
    moves: ctx.best_moves.unwrap_or_default(),
    nodes: ctx.nodes,
    depth: ctx.deepest,
    ends: ctx.ends,
    stops: ctx.stops,
    min_stop_depth,
    stop_only_leaf,
    tie_break,
    stop_foe_atk: ctx.best_foe_atk,
    stop_depth: ctx.best_depth,
    pruned: ctx.pruned,
    deduped: ctx.deduped,
    exact,
    top: top_count,
    ms: t0.elapsed().as_secs_f64() * 1000.0,
    clear_atk: if track_clear && ctx.clear_moves.is_some() {
      Some(ctx.clear_atk)
    } else {
      None
    },
    clear_moves: if track_clear { ctx.clear_moves } else { None },
    clear_index: if track_clear { ctx.clear_index } else { None },
    clear_best: if track_clear { ctx.clear_best } else { None },
    penalty_gate_on: penalty_on,
    threat_gap: threat_root.threat_atk - threat_root.my_board_atk,
    top_vals: out_top_vals,
    per_first: per_first_vec,
    per_first_min: per_first_min_vec,
    diag: out_diag,
  }
}

/// 回合内 Plan 缓存，对齐 `tools/train/eval-worker.mjs` `makeCachedTeDecider`。
#[derive(Debug, Clone, Default)]
pub struct TurnPlanCache {
  plan_turn: i32,
  plan_queue: Vec<Action>,
  plan_deck_count: i32,
  plan_hand_counts: HashMap<String, usize>,
}

impl TurnPlanCache {
  pub fn reset(&mut self) {
    self.plan_turn = -1;
    self.plan_queue.clear();
    self.plan_deck_count = -1;
    self.plan_hand_counts.clear();
  }

  fn hand_counts_of(st: &GameState) -> HashMap<String, usize> {
    let mut m = HashMap::new();
    if let Some(hand) = st.me.hand.as_deref() {
      for c in hand {
        *m.entry(c.card_id.to_string()).or_insert(0) += 1;
      }
    }
    m
  }

  fn has_new_card_in_hand(cur: &HashMap<String, usize>, prev: &HashMap<String, usize>) -> bool {
    cur
      .iter()
      .any(|(id, &cnt)| cnt > prev.get(id).copied().unwrap_or(0))
  }

  pub fn try_pop_planned(&mut self, st: &GameState, acts: &[Action]) -> Option<Action> {
    let cur_deck = st.me.deck_count.unwrap_or(-1);
    let cur_hc = Self::hand_counts_of(st);
    if self.plan_turn == st.turn
      && !self.plan_queue.is_empty()
      && cur_deck == self.plan_deck_count
      && !Self::has_new_card_in_hand(&cur_hc, &self.plan_hand_counts)
    {
      let next_planned = self.plan_queue.remove(0);
      let want_key = next_planned.action_key();
      if let Some(found) = acts.iter().find(|a| a.action_key() == want_key) {
        self.plan_deck_count = cur_deck;
        self.plan_hand_counts = cur_hc;
        return Some(found.clone());
      }
    }
    None
  }

  pub fn record_plan(&mut self, st: &GameState, first_act: &Action, moves: &[Action]) {
    self.plan_turn = st.turn;
    self.plan_deck_count = st.me.deck_count.unwrap_or(-1);
    self.plan_hand_counts = Self::hand_counts_of(st);
    self.plan_queue = if moves.len() > 1 {
      moves[1..].to_vec()
    } else {
      Vec::new()
    };
    if first_act.action_type != "END_TURN" && self.plan_queue.is_empty() {
      self.plan_queue.push(Action {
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
      });
    }
  }
}
