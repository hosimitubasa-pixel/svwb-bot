use crate::core::registry::{
  emblem_combo_gate_in_effects, heal_self_leader_in_effects, persistent_tier_of_effects, CardRegistry,
};
use crate::core::ruleset::Ruleset;
use crate::core::state::{grant_flags, Action, ActivePlayer, Emblem, GameState, PlayerState, Seat, Unit};
use crate::core::states::SUPER_EVOLVE_IMMUNE;
use crate::decide::combo_gate::{combo_bonus_of_idx, combo_need_of_idx};
use crate::decide::evolve_target::{evolve_target_quality, foe_heal_score, EvolveTargetOpts};
use serde::{Deserialize, Deserializer};
use serde_json::Value;
use std::collections::HashSet;

#[inline]
fn js_round(x: f64) -> f64 {
  (x + 0.5).floor()
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThreatConfig {
  pub persist_mul: f64,
  pub attack_mul: f64,
  pub last_words_mul: f64,
  pub scary_mul: f64,
  pub super_mul: f64,
  pub immune_mul: f64,
  pub trash_mul: f64,
  pub high_atk_from: f64,
  pub high_atk_w: f64,
  pub min_threat: f64,
}

impl Default for ThreatConfig {
  fn default() -> Self {
    Self {
      persist_mul: 3.0,
      attack_mul: 1.5,
      last_words_mul: 1.2,
      scary_mul: 1.5,
      super_mul: 1.5,
      immune_mul: 0.3,
      trash_mul: 0.35,
      high_atk_from: 5.0,
      high_atk_w: 1.0,
      min_threat: 6.0,
    }
  }
}

#[inline]
pub fn persistent_tier_of_unit(u: &Unit, reg: &CardRegistry) -> u8 {
  if u.silenced {
    return 0;
  }
  let tier = if let Some(custom) = u.custom_effects() {
    persistent_tier_of_effects(custom)
  } else {
    u.card_idx
      .and_then(|idx| reg.cards.get(idx as usize))
      .or_else(|| {
        if u.card_id.is_empty() {
          None
        } else {
          reg.get_by_id(&u.card_id)
        }
      })
      .map_or(0, |sc| sc.persistent_tier)
  };
  if u.no_last_words && tier == 1 {
    0
  } else {
    tier
  }
}

#[inline]
pub fn has_persistent_effect(u: &Unit, reg: &CardRegistry) -> bool {
  persistent_tier_of_unit(u, reg) > 0
}

#[inline]
pub fn emblem_combo_gate_of(e: &Emblem, reg: &CardRegistry) -> Option<i32> {
  if let Some(eff) = e.effects.as_ref() {
    return emblem_combo_gate_in_effects(eff);
  }
  reg.emblem_by_name(&e.name).and_then(|d| d.combo_gate)
}

#[inline]
fn is_scary_keyword(kw: &str) -> bool {
  matches!(
    kw,
    "毁灭" | "必杀" | "剧毒" | "吸血" | "守护" | "疾驰" | "突进"
  )
}

#[inline]
fn is_rush_keyword(kw: &str) -> bool {
  matches!(kw, "突进" | "疾驰")
}

/// 高攻单位的威胁度下限：攻击力达到这条线就算「残血也必须解」。
///
/// 为什么要有：`minThreat` 是一道**硬门槛**（≈ 4/4 = 6.0），一只 4/5 的剑王被打成
/// 4/3 后威胁度 4+1.5 = 5.5 < 6 直接掉成 0 分，与 3/3 士兵（4.5 分）在叶面上完全
/// 无法区分 ⇒ 「已经打残的大怪」不再值得继续处理，解一半反而成了最优。高攻单位的
/// 威胁来自**它还能踢到脸上**，与剩余血量无关，所以给它一个不低于门槛的地板。
pub const THREAT_FLOOR_ATK: f64 = 4.0;

/// 「价值引擎」（每回合持续铺崽/持续回血）的额外威胁乘数。
pub const THREAT_VALUE_ENGINE_MUL: f64 = 1.35;
/// 剑王·罗德诺艾尔四世：入场曲持续铺 2/2 突进毁灭衍生，本身是价值引擎。
pub const SWORD_KING_CARD_ID: u32 = 10624110;
/// 吸血 / 虹吸：每次攻击都把我方主战者的脸伤换成对手的治疗。
pub const THREAT_DRAIN_BONUS: f64 = 0.75;

#[inline]
fn has_keyword_lit(u: &Unit, kw: &str) -> bool {
  u.keywords.iter().any(|k| k == kw)
}
/// 单位卡面是否带「给我方主战者回血」的效果（每回合白赚血 ⇒ 优先解）。
#[inline]
fn heals_self_leader(u: &Unit, reg: &CardRegistry) -> bool {
  if u.silenced {
    return false;
  }
  if let Some(custom) = u.custom_effects() {
    return heal_self_leader_in_effects(custom);
  }
  u.card_idx
    .and_then(|idx| reg.cards.get(idx as usize))
    .or_else(|| {
      if u.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&u.card_id)
      }
    })
    .is_some_and(|sc| sc.heal_self_leader_effect)
}

#[inline]
pub fn unit_threat(u: &Unit, cfg: &ThreatConfig, reg: &CardRegistry) -> f64 {
  unit_threat_with_hp(u, u.health, cfg, reg)
}

/// 与 `unit_threat` 同一口径，但血量可被外部覆盖（回合末伤害投影用）。
pub fn unit_threat_with_hp(u: &Unit, hp: i32, cfg: &ThreatConfig, reg: &CardRegistry) -> f64 {
  score_unit(u, hp, cfg, reg, false)
}

// The versioned board feature includes small units. min_threat is never a filter here.
pub fn opponent_board_value(board: &[Unit], reg: &CardRegistry) -> f64 {
  let cfg = ThreatConfig::default();
  board.iter().filter(|u| !u.destroyed && !u.expired)
    .map(|u| score_unit(u, u.health, &cfg, reg, true)).sum()
}

fn score_unit(u: &Unit, hp: i32, cfg: &ThreatConfig, reg: &CardRegistry, unified: bool) -> f64 {
  if hp <= 0 || u.health <= 0 {
    return 0.0;
  }
  let atk = u.attack as f64;
  let hp = hp as f64;
  let mut t = atk + 0.5 * hp;

  let mut tier = persistent_tier_of_unit(u, reg);
  if unified && !u.silenced && tier < 3 {
    use crate::core::registry::phase_bits::*;
    let recurring = if let Some(e) = u.custom_effects() {
      ["onTurnStart", "onOpponentTurnStart", "onOpponentTurnEnd"].iter()
        .any(|k| e.get(*k).is_some_and(|v| !v.is_null() && *v != Value::Bool(false)))
    } else {
      u.card_idx.and_then(|i| reg.cards.get(i as usize)).or_else(|| reg.get_by_id(&u.card_id))
        .is_some_and(|c| c.phase_mask & (ON_TURN_START | ON_OPPONENT_TURN_END) != 0)
    };
    if recurring { tier = 3; }
  }
  match tier {
    3 => t *= cfg.persist_mul,
    2 => t *= cfg.attack_mul,
    1 => t *= cfg.last_words_mul,
    _ => {}
  }

  if u.super_evolved {
    t *= cfg.super_mul;
  }

  let marks = u.grants | u.temp_grants;
  let both_immune =
    (marks & grant_flags::IMMUNE_DAMAGE) != 0 && (marks & grant_flags::IMMUNE_DESTROY) != 0;
  if both_immune {
    t *= cfg.immune_mul;
  }

  let scary = if unified {
    !u.silenced && (marks & (grant_flags::GUARD | grant_flags::BANE | grant_flags::DRAIN) != 0
      || u.keywords.iter().any(|k| is_scary_keyword(k) && !is_rush_keyword(k)))
  } else { u.keywords.iter().any(|k| is_scary_keyword(k)) };
  if scary {
    t *= cfg.scary_mul;
  }
  if atk <= 1.0 && !scary {
    t *= cfg.trash_mul;
  }
  if atk > cfg.high_atk_from {
    t += cfg.high_atk_w * (atk - cfg.high_atk_from);
  }

  // 吸血/虹吸：每脚都在替对手回血 —— 场攻相同但净收益高出一整段。
  let drain = (marks & grant_flags::DRAIN) != 0
    || has_keyword_lit(u, "吸血")
    || has_keyword_lit(u, "虹吸");
  if drain && (!unified || !u.silenced) {
    t += THREAT_DRAIN_BONUS * atk;
  }
  // 持续产出的价值引擎（剑王每回合铺 2/2 突进毁灭 / 每回合给我方主战者回血）：
  // 留着它不只是这点身材，而是每回合再赚一次。
  if (!unified || !u.silenced) && (u.cid_num() == SWORD_KING_CARD_ID
    || ((!unified || tier == 3) && heals_self_leader(u, reg))) {
    t *= THREAT_VALUE_ENGINE_MUL;
  }

  // 高攻残血单位不低于门槛（见 `THREAT_FLOOR_ATK` 声明）。
  // 免伤 + 免破坏（本回合根本解不掉）不适用：罚它只会逼 A7 白交牌。
  if atk >= THREAT_FLOOR_ATK && !both_immune {
    t = t.max(cfg.min_threat);
  }
  t
}

pub fn board_threat(board: &[Unit], cfg: &ThreatConfig, reg: &CardRegistry) -> (f64, usize) {
  board_threat_projected(board, None, cfg, reg)
}

/// `board_threat` 的可投影版本：`hp_overlay[i]` 覆盖第 i 个敌方单位的血量
/// （`None` = 用当前血量）。回合末伤害投影（见 `project_eot_foe_health`）走这里，
/// 避免为了改血量而克隆整块敌方场面。
pub fn board_threat_projected(
  board: &[Unit],
  hp_overlay: Option<&[i32]>,
  cfg: &ThreatConfig,
  reg: &CardRegistry,
) -> (f64, usize) {
  let mut total = 0.0;
  let mut count = 0_usize;
  for (i, u) in board.iter().enumerate() {
    let hp = hp_overlay.map_or(u.health, |o| o.get(i).copied().unwrap_or(u.health));
    if hp <= 0 {
      continue;
    }
    let t = unit_threat_with_hp(u, hp, cfg, reg);
    if t >= cfg.min_threat {
      total += t;
      count += 1;
    }
  }
  (total, count)
}

// =========================================================================
// 回合末伤害投影：冰界鹿王 `onTurnEnd`（`enemyFollowerAll` + `distribute`，
// `amountSpec = selfAttack`）。
//
// 为什么需要单独投影、而不是直接 `apply_action_locally(END_TURN)`：
//   · `END_TURN` 会真的把回合翻过去（`sim_end_turn` 换人、清临时加成），
//     STATUS §8.4 记过这条：拿翻面后的状态去算 `opponent_swing` 会把
//     下一回合的对手场面重复计入，方向是凭空变强；
//   · 这里只需要「本回合结束那一刻，敌方场面还剩什么」，纯读投影即可。
//
// 口径与 `core/damage.rs` 的 `distribute_damage` 逐点对齐：
//   · 按登场顺序取第一个活着的敌方单位，每次扣 1 点；
//   · 【屏障】白挡一次（消耗 1 点，血量不变），之后照常扣；
//   · 【免伤】（`SUPER_EVOLVE_IMMUNE` + `immuneDamage`）打不进去，但这点伤害
//     仍然被消耗 —— 它永远是「第一个活着的单位」，于是整池伤害全部被吞掉；
//   · 打空全场的余量**不转移给主战者**（`to: enemyFollowerAll`）。
// =========================================================================

/// 冰界鹿王：`onTurnEnd` 按自身攻击力对敌方全体随从分配伤害。
pub const DEER_KING_CARD_ID: u32 = 10714120;

#[inline]
fn unit_has_mark(u: &Unit, mark: u32) -> bool {
  ((u.grants | u.temp_grants) & mark) != 0
}

/// 我方回合末鹿王将要打出的分配伤害总量（存活、未沉默的鹿王攻击力之和）。
pub fn deer_eot_pool(me_board: &[Unit]) -> i32 {
  me_board
    .iter()
    .filter(|u| u.health > 0 && !u.silenced && u.cid_num() == DEER_KING_CARD_ID)
    .map(|u| u.attack.max(0))
    .sum()
}

/// 把 `pool` 点回合末分配伤害投影到敌方随从血量上；与 `foe_board` 等长。
/// `pool <= 0` 或敌方空场时返回 `None`（调用方走零开销路径）。
pub fn project_eot_foe_health(foe_board: &[Unit], pool: i32) -> Option<Vec<i32>> {
  if pool <= 0 || foe_board.is_empty() {
    return None;
  }
  let mut hp: Vec<i32> = foe_board.iter().map(|u| u.health).collect();
  if !hp.iter().any(|h| *h > 0) {
    return None;
  }
  let mut rem = pool;
  for (i, u) in foe_board.iter().enumerate() {
    if rem <= 0 {
      break;
    }
    if hp[i] <= 0 {
      continue;
    }
    if SUPER_EVOLVE_IMMUNE && unit_has_mark(u, grant_flags::IMMUNE_DAMAGE) {
      // 免伤单位永远占着「第一个活着的位置」⇒ 剩余伤害全部浪费。
      break;
    }
    if unit_has_mark(u, grant_flags::BARRIER) {
      rem -= 1;
      if rem <= 0 {
        break;
      }
    }
    let d = rem.min(hp[i].max(0));
    hp[i] -= d;
    rem -= d;
  }
  Some(hp)
}

/// 我方回合末投影后的敌方总场攻（⑬「没斩杀就必须清场」用）。
pub fn projected_foe_atk(foe_board: &[Unit], pool: i32) -> i32 {
  match project_eot_foe_health(foe_board, pool) {
    None => foe_board
      .iter()
      .filter(|u| u.health > 0)
      .map(|u| u.attack)
      .sum(),
    Some(hp) => foe_board
      .iter()
      .zip(hp.iter())
      .filter(|(u, h)| u.health > 0 && **h > 0)
      .map(|(u, _)| u.attack)
      .sum(),
  }
}

/// 回合末投影是否适用于当前局面：只有「我方还在行动」时才把鹿王伤害补上。
/// 已经翻到对手回合说明 `END_TURN` 早就结算过，再投影一次等于重复结算。
#[inline]
pub fn eot_projection_applicable(s: &GameState) -> bool {
  s.active_player == ActivePlayer::Me
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SeatTurnRange {
  pub first: i32,
  pub second: i32,
}

fn default_one_f64() -> f64 {
  1.0
}
fn default_five_i32() -> i32 {
  5
}
fn default_four_i32() -> i32 {
  4
}
fn default_two_f64() -> f64 {
  2.0
}
fn default_three_i32() -> i32 {
  3
}
fn default_1000_f64() -> f64 {
  1000.0
}
fn default_six_i32() -> i32 {
  6
}
fn default_ana_card_id() -> String {
  "10714110".to_string()
}
fn default_true_bool() -> bool {
  true
}
fn default_cheap_no_clear_cards() -> Option<Vec<u32>> {
  Some(vec![90011110, 10614120, 10911110])
}
fn default_king_play_cards() -> Option<Vec<u32>> {
  Some(vec![10714120])
}

fn parse_card_id_value(v: &Value, default_on_null: Option<Vec<u32>>) -> Option<Vec<u32>> {
  match v {
    Value::Null => default_on_null,
    Value::Array(arr) => {
      let ids: Vec<u32> = arr
        .iter()
        .filter_map(|x| match x {
          Value::Number(n) => n.as_u64().map(|u| u as u32),
          Value::String(s) => s.trim().parse::<u32>().ok(),
          _ => None,
        })
        .collect();
      if ids.is_empty() {
        None
      } else {
        Some(ids)
      }
    }
    Value::String(s) => {
      let tr = s.trim();
      if tr.is_empty() || tr == "-" {
        return None;
      }
      let ids: Vec<u32> = tr
        .split(',')
        .filter_map(|part| part.trim().parse::<u32>().ok())
        .collect();
      if ids.is_empty() {
        None
      } else {
        Some(ids)
      }
    }
    _ => default_on_null,
  }
}

fn deserialize_cheap_no_clear_cards<'de, D>(de: D) -> Result<Option<Vec<u32>>, D::Error>
where
  D: Deserializer<'de>,
{
  let v = Value::deserialize(de)?;
  Ok(parse_card_id_value(&v, default_cheap_no_clear_cards()))
}

fn deserialize_king_play_cards<'de, D>(de: D) -> Result<Option<Vec<u32>>, D::Error>
where
  D: Deserializer<'de>,
{
  let v = Value::deserialize(de)?;
  Ok(parse_card_id_value(&v, None))
}

fn deserialize_ana_card_id<'de, D>(de: D) -> Result<String, D::Error>
where
  D: Deserializer<'de>,
{
  let v = Value::deserialize(de)?;
  match v {
    Value::String(s) if !s.is_empty() => Ok(s),
    Value::Number(n) => Ok(n.to_string()),
    _ => Ok(default_ana_card_id()),
  }
}

/// 完整对齐 `src/decide/te-leaf.js` 与 `tools/train/te-defaults.mjs` 的配置结构。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TeLeafConfig {
  pub big_left_w: f64,
  pub half_clear_w: f64,
  pub super_eff_w: f64,
  pub draw_w: f64,
  pub draw_low_w: f64,
  pub low_hand: i32,
  pub draw_cap: f64,
  #[serde(default = "default_one_f64")]
  pub engine_draw_exempt: f64,
  pub combo_w: f64,
  pub combo_gate_w: f64,
  #[serde(default = "default_true_bool")]
  pub use_combo_need: bool,
  #[serde(default = "default_true_bool")]
  pub use_combo_bonus: bool,
  pub rush_keep_w: f64,
  pub face_w: f64,
  #[serde(default = "default_one_f64")]
  pub face_pre_evo_mul: f64,
  #[serde(default = "default_five_i32")]
  pub evo_from_turn_first: i32,
  #[serde(default = "default_four_i32")]
  pub evo_from_turn_second: i32,
  pub near_lethal_bonus: f64,
  pub near_lethal_hp: i32,
  pub evolve_waste_w: f64,
  pub emblem_w: f64,
  #[serde(default = "default_one_f64")]
  pub interrogation_emblem_mul: f64,
  pub ep_overflow_w: f64,
  pub pre_evo_hold_rush_w: f64,
  pub emblem_trig_w: f64,
  pub extra_pp_keep_w: f64,
  pub extra_pp_total: i32,
  pub extra_pp_keep_turn: i32,
  pub extra_pp_early_w: f64,
  pub extra_pp_early_ana_w: f64,
  pub extra_pp_early_until: i32,
  #[serde(default = "default_1000_f64")]
  pub lethal: f64,
  pub cheap_no_clear_hold_bias: f64,
  #[serde(default = "default_two_f64")]
  pub cheap_no_clear_threat_max: f64,
  #[serde(default = "default_one_f64")]
  pub cheap_no_clear_max_cost: f64,
  #[serde(
    default = "default_cheap_no_clear_cards",
    deserialize_with = "deserialize_cheap_no_clear_cards"
  )]
  pub cheap_no_clear_cards: Option<Vec<u32>>,
  pub king_play_w: f64,
  pub sweet_chain_w: f64,
  #[serde(default = "default_six_i32")]
  pub king_play_min_pp: i32,
  #[serde(
    default = "default_king_play_cards",
    deserialize_with = "deserialize_king_play_cards"
  )]
  pub king_play_cards: Option<Vec<u32>>,
  pub king_play_turn_from: Option<SeatTurnRange>,
  pub king_play_turn_to: Option<SeatTurnRange>,
  pub king_play_count_extra_pp: f64,
  pub must_clear_atk_w: f64,
  #[serde(default = "default_two_f64")]
  pub must_clear_hp_mul: f64,
  pub emblem_combo_w: f64,
  #[serde(default = "default_three_i32")]
  pub emblem_combo_need: i32,
  pub ana_play_w: f64,
  #[serde(
    default = "default_ana_card_id",
    deserialize_with = "deserialize_ana_card_id"
  )]
  pub ana_card_id: String,
  #[serde(default = "default_five_i32")]
  pub ana_until_turn: i32,
  pub ana_plan: bool,
  pub ana_draw_w: f64,
  pub royal_tempo: bool,
  pub combo_elf_long_game: bool,
  pub ana_evo_w: f64,
  pub ana_hold_cheap_w: f64,
  pub emblem_over_combo_w: f64,
  // 土法
  pub waste_spell_w: f64,
  pub sigil_reserve_w: f64,
  pub activate_order_w: f64,
  pub sigil_soft_cap_w: f64,
  // 愚者增幅
  pub fool_super_evo_w: f64,
  pub fool_max_hp_drop_w: f64,
  pub tatra_hold_w: f64,
  pub tico_evo_order_w: f64,
  pub world_early_w: f64,
  pub fool_hold_for_super_w: f64,
  pub fool_reserve_super_w: f64,
  pub fool_pre_wash_hold_w: f64,
  pub fool_post_wash_draw_w: f64,
  pub fool_sevo_before_draw_w: f64,
  pub tico_evo_bonus_w: f64,
  pub fool_rest_gate_w: f64,
  pub fool_overdraw_w: f64,
  pub fool_inherit_hold_w: f64,
  pub fool_aro_hold_w: f64,
  pub fool_hold_big_only: f64,
  pub fool_pass_penalty_w: f64,
  pub fool_cheap_draw_plan_w: f64,
  pub fool_big_clear_w: f64,
  // 证据皇 & 兔教 & 通用
  pub reserve_super_multi_w: f64,
  pub control_heal_w: f64,
  pub activate_before_quest_w: f64,
  pub hand_grow_w: f64,
  pub rabbit_pressure_w: f64,
  pub rabbit_fodder_guard_w: f64,
  pub rabbit_core_guard_w: f64,
  pub rabbit_testimony_mode0_w: f64,
  pub rabbit_plan_w: f64,
  pub chimera_order_w: f64,
  pub chimera_sigil_gate_w: f64,
  pub lala_sigil_ramp_w: f64,
  pub lala_t56_push_w: f64,
  pub draw_option_w: f64,
  pub draw_first_w: f64,
  /// 「神域的物证」`90001210`：1 费启动抽 1 并自我消灭。它是**不缩牌库**的补牌
  /// （净增手牌 = 0、`deckCutTotal` 恒 0），③ 的低手牌档奖励与 `drawW` 都看不见它
  /// ⇒ 手牌不足时手里压着它就是白压，按张数直接奖励「本回合用掉」。
  pub evidence_hold_penalty: f64,
  pub sep_save_w: f64,
  pub lala_low_res_draw_w: f64,
  pub lala_detective_emb_w: f64,
  pub free_activate_w: f64,
  pub ep_gain_w: f64,
  pub lala_342_sevo_w: f64,
  pub overdraw_w: f64,
  // 中速梦魇2（结晶上尉 / 徒姬横铺 / 伊斯坦戴德纹章 / 944 亡者斩杀）
  pub midnm_plan: bool,
  pub midnm_crystallize_w: f64,
  pub midnm_wide_w: f64,
  pub midnm_istendad_sevo_w: f64,
  pub midnm_tohime_sevo_w: f64,
  pub midnm_macmillan_shadow_w: f64,
  pub midnm_gremory_evo_w: f64,
  pub midnm_cat_evo_w: f64,
  pub midnm_slot_overflow_w: f64,
  pub midnm_extra_pp_t5_w: f64,
  pub midnm_sep_guard_w: f64,
  pub midnm_elf_board_w: f64,
  pub midnm_royal_board_w: f64,
  // 造物仇1（种类计数 / 先拍引擎后出造物顺序锁 / 核心进化）
  pub artifact_plan: bool,
  pub artifact_type_w: f64,
  pub artifact_order_w: f64,
  pub artifact_core_evo_w: f64,
  // 快攻梦魇1（血量领先联动 / 前期不空费 / 副总长超进化直伤）
  pub aggro_nm_plan: bool,
  pub aggro_nm_tempo_w: f64,
  pub aggro_nm_burn_evo_w: f64,
  pub aggro_nm_hp_lead_w: f64,
  // 打脸龙系（打脸连击链 / 弃牌保护与波菈莱弃跳 / 吉尔沃超进化）
  pub face_dragon_plan: bool,
  pub face_dragon_chain_w: f64,
  pub face_dragon_discard_guard_w: f64,
  pub face_dragon_core_evo_w: f64,
  // 节奏妖（1费场数联动 / 蒂亚伊芙 / 诺榭留格与SEVO / 曲千代连击3 / 倒吊人&陷阱师护栏 / 晚拍世界 / 白板EP惩罚 / 魅禄补妖精）
  pub tempo_elf_plan: bool,
  // 进化目标质量
  pub evolve_target_w: f64,
  #[serde(flatten)]
  pub evolve_target: EvolveTargetOpts,
  #[serde(default = "default_true_bool")]
  pub use_foe_heal_names: bool,
  // 威胁度参数
  #[serde(flatten)]
  pub threat: ThreatConfig,
}

impl Default for TeLeafConfig {
  fn default() -> Self {
    Self {
      big_left_w: 0.0,
      half_clear_w: 0.0,
      super_eff_w: 0.0,
      draw_w: 0.0,
      draw_low_w: 0.0,
      low_hand: 0,
      draw_cap: 0.0,
      engine_draw_exempt: 1.0,
      combo_w: 0.0,
      combo_gate_w: 0.0,
      use_combo_need: true,
      use_combo_bonus: true,
      rush_keep_w: 0.0,
      face_w: 0.0,
      face_pre_evo_mul: 1.0,
      evo_from_turn_first: 5,
      evo_from_turn_second: 4,
      near_lethal_bonus: 0.0,
      near_lethal_hp: 0,
      evolve_waste_w: 0.0,
      emblem_w: 0.0,
      interrogation_emblem_mul: 1.0,
      ep_overflow_w: 0.0,
      pre_evo_hold_rush_w: 0.0,
      emblem_trig_w: 0.0,
      extra_pp_keep_w: 0.0,
      extra_pp_total: 0,
      extra_pp_keep_turn: 0,
      extra_pp_early_w: 0.0,
      extra_pp_early_ana_w: 0.0,
      extra_pp_early_until: 0,
      lethal: 1000.0,
      cheap_no_clear_hold_bias: 0.0,
      cheap_no_clear_threat_max: 2.0,
      cheap_no_clear_max_cost: 1.0,
      cheap_no_clear_cards: default_cheap_no_clear_cards(),
      king_play_w: 0.0,
      sweet_chain_w: 0.0,
      king_play_min_pp: 6,
      king_play_cards: default_king_play_cards(),
      king_play_turn_from: None,
      king_play_turn_to: None,
      king_play_count_extra_pp: 0.0,
      must_clear_atk_w: 0.0,
      must_clear_hp_mul: 2.0,
      emblem_combo_w: 0.0,
      emblem_combo_need: 3,
      ana_play_w: 0.0,
      ana_card_id: default_ana_card_id(),
      ana_until_turn: 5,
      ana_plan: false,
      ana_draw_w: 0.0,
      royal_tempo: false,
      combo_elf_long_game: false,
      ana_evo_w: 0.0,
      ana_hold_cheap_w: 0.0,
      emblem_over_combo_w: 0.0,
      waste_spell_w: 0.0,
      sigil_reserve_w: 0.0,
      activate_order_w: 0.0,
      sigil_soft_cap_w: 0.0,
      fool_super_evo_w: 0.0,
      fool_max_hp_drop_w: 0.0,
      tatra_hold_w: 0.0,
      tico_evo_order_w: 0.0,
      world_early_w: 0.0,
      fool_hold_for_super_w: 0.0,
      fool_reserve_super_w: 0.0,
      fool_pre_wash_hold_w: 0.0,
      fool_post_wash_draw_w: 0.0,
      fool_sevo_before_draw_w: 0.0,
      tico_evo_bonus_w: 0.0,
      fool_rest_gate_w: 0.0,
      fool_overdraw_w: 0.0,
      fool_inherit_hold_w: 0.0,
      fool_aro_hold_w: 0.0,
      fool_hold_big_only: 0.0,
      fool_pass_penalty_w: 0.0,
      fool_cheap_draw_plan_w: 0.0,
      fool_big_clear_w: 0.0,
      reserve_super_multi_w: 0.0,
      control_heal_w: 0.0,
      activate_before_quest_w: 0.0,
      hand_grow_w: 0.0,
      rabbit_pressure_w: 0.0,
      rabbit_fodder_guard_w: 0.0,
      rabbit_core_guard_w: 0.0,
      rabbit_testimony_mode0_w: 0.0,
      rabbit_plan_w: 0.0,
      chimera_order_w: 0.0,
      chimera_sigil_gate_w: 0.0,
      lala_sigil_ramp_w: 0.0,
      lala_t56_push_w: 0.0,
      draw_option_w: 0.0,
      draw_first_w: 0.0,
      evidence_hold_penalty: 0.0,
      sep_save_w: 0.0,
      lala_low_res_draw_w: 0.0,
      lala_detective_emb_w: 0.0,
      free_activate_w: 0.0,
      ep_gain_w: 0.0,
      lala_342_sevo_w: 0.0,
      overdraw_w: 0.0,
      midnm_plan: false,
      midnm_crystallize_w: 0.0,
      midnm_wide_w: 0.0,
      midnm_istendad_sevo_w: 0.0,
      midnm_tohime_sevo_w: 0.0,
      midnm_macmillan_shadow_w: 0.0,
      midnm_gremory_evo_w: 0.0,
      midnm_cat_evo_w: 0.0,
      midnm_slot_overflow_w: 0.0,
      midnm_extra_pp_t5_w: 0.0,
      midnm_sep_guard_w: 0.0,
      midnm_elf_board_w: 0.0,
      midnm_royal_board_w: 0.0,
      artifact_plan: false,
      artifact_type_w: 0.0,
      artifact_order_w: 0.0,
      artifact_core_evo_w: 0.0,
      aggro_nm_plan: false,
      aggro_nm_tempo_w: 0.0,
      aggro_nm_burn_evo_w: 0.0,
      aggro_nm_hp_lead_w: 0.0,
      face_dragon_plan: false,
      face_dragon_chain_w: 0.0,
      face_dragon_discard_guard_w: 0.0,
      face_dragon_core_evo_w: 0.0,
      tempo_elf_plan: false,
      evolve_target_w: 0.0,
      evolve_target: EvolveTargetOpts::default(),
      use_foe_heal_names: true,
      threat: ThreatConfig::default(),
    }
  }
}

impl TeLeafConfig {
  #[inline]
  pub fn is_active(&self) -> bool {
    self.big_left_w != 0.0
      || self.half_clear_w != 0.0
      || self.super_eff_w != 0.0
      || self.draw_w != 0.0
      || self.draw_low_w != 0.0
      || self.combo_w != 0.0
      || self.rush_keep_w != 0.0
      || self.face_w != 0.0
      || self.near_lethal_bonus != 0.0
      || self.evolve_waste_w != 0.0
      || self.emblem_w != 0.0
      || self.emblem_trig_w != 0.0
      || self.extra_pp_keep_w != 0.0
      || self.ep_overflow_w != 0.0
      || self.pre_evo_hold_rush_w != 0.0
      || self.combo_gate_w != 0.0
      || self.extra_pp_early_w != 0.0
      || self.extra_pp_early_ana_w != 0.0
      || self.evolve_target_w != 0.0
      || self.cheap_no_clear_hold_bias != 0.0
      || self.king_play_w != 0.0
      || self.sweet_chain_w != 0.0
      || self.must_clear_atk_w != 0.0
      || self.emblem_combo_w != 0.0
      || self.ana_play_w != 0.0
      || self.combo_elf_long_game
      || self.ana_evo_w != 0.0
      || self.ana_hold_cheap_w != 0.0
      || self.emblem_over_combo_w != 0.0
      || self.waste_spell_w != 0.0
      || self.sigil_reserve_w != 0.0
      || self.activate_order_w != 0.0
      || self.sigil_soft_cap_w != 0.0
      || self.reserve_super_multi_w != 0.0
      || self.control_heal_w != 0.0
      || self.activate_before_quest_w != 0.0
      || self.hand_grow_w != 0.0
      || self.rabbit_pressure_w != 0.0
      || self.rabbit_fodder_guard_w != 0.0
      || self.rabbit_core_guard_w != 0.0
      || self.rabbit_testimony_mode0_w != 0.0
      || self.rabbit_plan_w != 0.0
      || self.chimera_order_w != 0.0
      || self.chimera_sigil_gate_w != 0.0
      || self.lala_sigil_ramp_w != 0.0
      || self.lala_t56_push_w != 0.0
      || self.draw_option_w != 0.0
      || self.draw_first_w != 0.0
      || self.evidence_hold_penalty != 0.0
      || self.sep_save_w != 0.0
      || self.lala_low_res_draw_w != 0.0
      || self.lala_detective_emb_w != 0.0
      || self.free_activate_w != 0.0
      || self.ep_gain_w != 0.0
      || self.lala_342_sevo_w != 0.0
      || self.overdraw_w != 0.0
      || self.fool_super_evo_w != 0.0
      || self.fool_max_hp_drop_w != 0.0
      || self.tatra_hold_w != 0.0
      || self.tico_evo_order_w != 0.0
      || self.world_early_w != 0.0
      || self.fool_hold_for_super_w != 0.0
      || self.fool_reserve_super_w != 0.0
      || self.fool_pre_wash_hold_w != 0.0
      || self.fool_post_wash_draw_w != 0.0
      || self.fool_sevo_before_draw_w != 0.0
      || self.tico_evo_bonus_w != 0.0
      || self.fool_rest_gate_w != 0.0
      || self.fool_overdraw_w != 0.0
      || self.fool_inherit_hold_w != 0.0
      || self.fool_aro_hold_w != 0.0
      || self.fool_pass_penalty_w != 0.0
      || self.fool_cheap_draw_plan_w != 0.0
      || self.fool_big_clear_w != 0.0
      || self.midnm_plan
      || self.artifact_plan
      || self.aggro_nm_plan
      || self.face_dragon_plan
      || self.tempo_elf_plan
  }
}

const AG_BIG_CLEAR: u32 = 1 << 0;
const AG_MUST_CLEAR: u32 = 1 << 1;
const AG_ANA: u32 = 1 << 2;
const AG_SUPER_EFF: u32 = 1 << 3;
const AG_EMBLEM_EVO: u32 = 1 << 4;
const AG_SEP_SAVE: u32 = 1 << 5;
const AG_EXTRA_PP: u32 = 1 << 6;
const AG_COMBO_GATE: u32 = 1 << 7;
const AG_DRAW: u32 = 1 << 8;
const AG_LALA_FREE: u32 = 1 << 9;
const AG_FACE_KING: u32 = 1 << 10;
const AG_EARTH_WITCH: u32 = 1 << 11;
const AG_ROYAL: u32 = 1 << 12;
const AG_RABBIT: u32 = 1 << 13;
const AG_FOOL_MAIN: u32 = 1 << 14;
const AG_FOOL_PHASE: u32 = 1 << 15;

#[inline]
fn cheap_boost_slot(cid: u32) -> Option<usize> {
  match cid {
    10532120 => Some(0),
    10832110 => Some(1),
    10833310 => Some(2),
    _ => None,
  }
}

/// 回合起点快照，严格对齐 `tools/train/te-defaults.mjs` `refresh(st)`。
#[derive(Debug, Clone, Default)]
pub struct TeRootSnapshot {
  pub is_active: bool,
  pub active_groups: u32,
  pub big: usize,
  pub hand: usize,
  pub foe_hp: i32,
  pub deck: i32,
  pub emblems: usize,
  pub emblem_names: HashSet<String>,
  pub extra_pp: i32,
  pub evolved: usize,
  pub king_ready: bool,
  pub ana_in_hand: bool,
  pub combo0: i32,
  ana_copies: usize,
  ana_emblems: i32,
  ana_triggers: i32,
  pub foe_top_threat: i32,
  pub my_hp0: i32,
  pub super_ep0: i32,
  pub has_multi_atk0: bool,
  pub hand_grow_sum0: i32,
  pub high_core_count0: usize,
  pub foe_max_hp0: i32,
  pub fool_washed0: bool,
  pub fool_added_count0: i32,
  pub fool_in_hand0: usize,
  pub pp0: i32,
  pub ep0: i32,
  pub super_evolved_effect_units0: usize,
  pub lala_low_res_no_core0: bool,
  pub tico_normal_evolved0: usize,
  pub fool_normal_evolved0: usize,
  pub rest_max_sb0: i32,
  pub foe_big_units0: usize,
  pub foe_board_count0: usize,
  pub has_playable0: bool,
  pub cheap_rhyme0: i32,
  pub cheap_boost_draw_counts0: [i32; 3],
  pub midnm_has_istendad_emblem0: bool,
  pub midnm_has_gremory_emblem0: bool,
  pub midnm_has_istendad_hand0: bool,
  pub midnm_has_tohime_hand0: bool,
  pub midnm_has_macmillan_hand0: bool,
  pub midnm_colonel_amulet0: usize,
  pub midnm_super_tohime0: usize,
  pub midnm_shadow0: i32,
  pub midnm_trash_evo0: usize,
  pub midnm_trash_sevo0: usize,
  pub midnm_noncore_low_sevo0: usize,
  pub midnm_has_cat_hand0: bool,
  pub midnm_evo_cat0: usize,
  pub midnm_has_tn_hand0: bool,
  pub midnm_evo_tn0: usize,
  pub midnm_evo_gremory0: usize,
  pub midnm_slots0: usize,
  pub artifact_types0: usize,
  pub artifact_evo_core0: usize,
  pub aggro_nm_has_hp_cond0: bool,
  pub aggro_nm_super_vice0: usize,
  pub fd_chain_cards0: usize,
  pub fd_finisher_hand0: usize,
  pub fd_super_gilva0: usize,
  pub fd_borale_board0: usize,
  pub rabbit_extra_core0: usize,
  pub rabbit_has_fodder0: bool,
  pub rabbit_has_testimony_emb0: bool,
  pub rabbit_has_sister_emb0: bool,
  pub rabbit_has_rit_emb0: bool,
  pub rabbit_has_lapis_emb0: bool,
  pub rabbit_foe_small_or_wide0: bool,
  pub rabbit_foe_atk0: i32,
  pub sigils0: i32,
  pub lala_ready_t560: bool,
  pub lala_342_sevo0: usize,
  pub lala_has_342_avail0: bool,
  pub earth_rite_fired0: i32,
  pub tempo_eve_hand0: usize,
  pub tempo_sevo_noshe0: usize,
  pub tempo_evo_dog0: usize,
  pub tempo_evo_hanged0: usize,
  pub tempo_trash_evo0: usize,
  pub tempo_world_board0: usize,
  pub tempo_one_cost_board0: usize,
  pub tempo_has_noshe_hand0: bool,
  pub tempo_has_one_cost_payoff0: bool,
  pub tempo_one_cost_hand0: usize,
  pub tempo_combo0: i32,
  pub tempo_core_hand_counts0: [usize; 7],
}

#[inline]
fn is_tempo_trash_evo_unit(u: &Unit) -> bool {
  matches!(u.cid_num(), 10501110 | 90011110 | 10711120 | 10811130)
    || (u.cid_num() == 11012110
      && !crate::core::states::has_grant(u, grant_flags::CAN_HIT_LEADER)
      && u.summoned_this_turn != Some(false))
}

#[inline]
fn unit_has_last_words(u: &Unit, reg: &CardRegistry) -> bool {
  if u.silenced || u.no_last_words {
    return false;
  }
  if crate::core::states::has_last_words_effects(crate::core::effects::effects_of_unit(u, reg)) {
    return true;
  }
  persistent_tier_of_unit(u, reg) == 1
}

#[inline]
fn unit_has_super_evolve_effect(u: &Unit, reg: &CardRegistry) -> bool {
  if u.silenced {
    return false;
  }
  if let Some(custom) = u.custom_effects() {
    return custom
      .get("onSuperEvolve")
      .is_some_and(|v| !v.is_null() && *v != Value::Bool(false));
  }
  u.card_idx
    .and_then(|idx| reg.cards.get(idx as usize))
    .or_else(|| {
      if u.card_id.is_empty() {
        None
      } else {
        reg.get_by_id(&u.card_id)
      }
    })
    .is_some_and(|sc| sc.has_on_super_evolve)
}

#[inline]
fn is_royal_grow_id(id: u32) -> bool {
  matches!(id, 11021110 | 11022110 | 11023110 | 11024110)
}

#[inline]
fn is_rabbit_high_id(id: u32) -> bool {
  matches!(id, 11064110 | 11062310 | 10864120 | 11063110)
}

#[inline]
fn is_rabbit_extra_core_id(id: u32) -> bool {
  matches!(id, 10564110 | 10864110 | 10863210 | 10861120)
}

#[inline]
fn is_sigil_gen_play_id(id: u32) -> bool {
  matches!(id, 10731120 | 10732120 | 10531110 | 10733310)
}

#[inline]
fn is_fool_big_draw_id(id: u32) -> bool {
  matches!(id, 10833310 | 10832110 | 10531310 | 10532120)
}

#[inline]
fn is_fool_any_draw_id(id: u32) -> bool {
  matches!(id, 10833310 | 10832110 | 10531310 | 10532120 | 10031310)
}

#[inline]
fn is_fool_spell_id(id: u32) -> bool {
  matches!(
    id,
    10031310
      | 10831310
      | 11032310
      | 10803310
      | 10832310
      | 11033310
      | 10833310
      | 90031310
      | 90034340
      | 90034350
      | 10531310
  )
}

#[inline]
fn is_over_combo_ammo_id(id: u32) -> bool {
  matches!(id, 90011310 | 90011110 | 10811130 | 10614120)
}

#[inline]
fn is_earth_consumer_id(id: u32) -> bool {
  matches!(
    id,
    10734110 | 10732110 | 10432120 | 10733110 | 10533110 | 10234120
  )
}

#[inline]
fn is_earth_boost_payoff_id(id: u32) -> bool {
  matches!(
    id,
    10534120 | 10833310 | 10131320 | 10831310 | 10832110 | 10834110 | 10532120 | 10934120
  )
}

#[inline]
fn is_activate_beneficiary_id(id: u32) -> bool {
  matches!(id, 11034110 | 11033310 | 11033110 | 11031110)
}

#[inline]
fn is_super_action(a: &Action) -> bool {
  a.action_type == "EVOLVE"
    && (a.mode.as_deref() == Some("super") || a.super_evolve == Some(true))
}

#[inline]
fn action_cid_num(a: &Action, reg: &CardRegistry) -> u32 {
  let cid = a.cid_num();
  if cid != 0 {
    return cid;
  }
  a.card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .map_or(0, |sc| sc.id)
}

fn super_move_has_no_effect(
  path: &[Action],
  me: &PlayerState,
  root: &TeRootSnapshot,
  reg: &CardRegistry,
) -> bool {
  let Some(super_move) = path.iter().find(|a| is_super_action(a)) else {
    return false;
  };
  let super_eff_now = me
    .board
    .iter()
    .filter(|u| u.health > 0 && u.super_evolved && unit_has_super_evolve_effect(u, reg))
    .count();
  if super_eff_now > root.super_evolved_effect_units0 {
    return false;
  }
  let fallback_has_super = super_move
    .card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| super_move.card_id.as_deref().and_then(|cid| reg.get_by_id(cid)))
    .is_some_and(|sc| sc.has_on_super_evolve);
  !fallback_has_super
}

#[inline]
fn count_midnm_noncore_sevo(board: &[Unit]) -> usize {
  board
    .iter()
    .filter(|u| {
      u.health > 0
        && u.super_evolved
        && !matches!(
          u.cid_num(),
          10754110 | 10954110 | 10954120 | 10754120 | 90051110 | 90051120 | 90051130
        )
    })
    .count()
}

impl TeRootSnapshot {
  pub fn from_state(st: &GameState, cfg: &TeLeafConfig, reg: &CardRegistry) -> Self {
    Self::from_state_with_sigil(st, cfg, reg, Some("土之印"))
  }

  pub fn from_state_with_sigil(st: &GameState, cfg: &TeLeafConfig, reg: &CardRegistry, keyword: Option<&str>) -> Self {
    let mut r = Self::default();
    let me = &st.me;
    let foe = &st.opponent;
    let hand_list = me.hand_slice();

    if cfg.big_left_w != 0.0 || cfg.half_clear_w != 0.0 || cfg.emblem_over_combo_w != 0.0 {
      r.big = board_threat(&foe.board, &cfg.threat, reg).1;
    }
    if cfg.draw_w != 0.0 || cfg.draw_low_w != 0.0 || cfg.chimera_sigil_gate_w != 0.0 || cfg.overdraw_w != 0.0 {
      r.hand = hand_list.len();
    }
    if cfg.face_w != 0.0 || cfg.near_lethal_bonus != 0.0 || cfg.midnm_plan {
      r.foe_hp = foe.health;
    }
    if cfg.evolve_waste_w != 0.0 || cfg.emblem_w != 0.0 || cfg.evolve_target_w != 0.0 {
      let mut cnt = 0_usize;
      for e in me.emblems.iter() {
        if !e.expired {
          cnt += 1;
          if !e.name.is_empty() {
            r.emblem_names.insert(e.name.clone());
          }
        }
      }
      r.emblems = cnt;
    }

    r.deck = me.deck_count.unwrap_or(0);
    if cfg.combo_elf_long_game {
      r.combo0 = me.counters.get("combo").copied().unwrap_or(0);
      r.ana_copies = hand_list.iter().filter(|c| c.cid_num() == 10714110).count();
      r.ana_emblems = me.counters.get("anaEmblems").copied().unwrap_or(0);
      r.ana_triggers = me.counters.get("anaTriggers").copied().unwrap_or(0);
    }
    if cfg.midnm_plan {
      r.midnm_has_istendad_emblem0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name == "伊斯坦戴德 对 玛尔奇盖特");
      r.midnm_has_gremory_emblem0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name == "末日变换·格莫瑞");
      r.midnm_has_istendad_hand0 = hand_list.iter().any(|c| c.cid_num() == 10954110);
      r.midnm_has_tohime_hand0 = hand_list.iter().any(|c| c.cid_num() == 10754110);
      r.midnm_has_macmillan_hand0 = hand_list.iter().any(|c| c.cid_num() == 10754120);
      r.midnm_colonel_amulet0 = me
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && a.cid_num() == 10952110)
        .count();
      r.midnm_super_tohime0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10754110)
        .count();
      r.midnm_shadow0 = me.counters.get("shadow").copied().unwrap_or(0);
      r.midnm_trash_evo0 = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0
            && (u.evolved || u.super_evolved)
            && matches!(u.cid_num(), 90051110 | 90051120 | 90051130)
        })
        .count();
      r.midnm_trash_sevo0 = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0
            && u.super_evolved
            && matches!(u.cid_num(), 90051110 | 90051120 | 90051130)
        })
        .count();
      r.midnm_noncore_low_sevo0 = count_midnm_noncore_sevo(&me.board);
      r.midnm_has_cat_hand0 = hand_list.iter().any(|c| c.cid_num() == 10752110);
      r.midnm_evo_cat0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 10752110)
        .count();
      r.midnm_has_tn_hand0 = hand_list.iter().any(|c| c.cid_num() == 10552110)
        || me
          .board
          .iter()
          .any(|u| u.health > 0 && !u.evolved && !u.super_evolved && u.cid_num() == 10552110);
      r.midnm_evo_tn0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 10552110)
        .count();
      r.midnm_evo_gremory0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 11054120)
        .count();
      r.midnm_slots0 = me.board.iter().filter(|u| u.health > 0).count()
        + me.amulets.iter().filter(|a| !a.destroyed && !a.expired).count();
    }
    if cfg.artifact_plan {
      r.artifact_types0 = me
        .enter_log
        .0
        .iter()
        .filter(|(_, tr)| tr.iter().any(|t| t == "创造物"))
        .count();
      r.artifact_evo_core0 = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0
            && (u.evolved || u.super_evolved)
            && matches!(u.cid_num(), 10774120 | 10874120 | 10574120 | 10974120)
        })
        .count();
    }
    if cfg.aggro_nm_plan {
      r.aggro_nm_has_hp_cond0 = hand_list
        .iter()
        .any(|c| matches!(c.cid_num(), 10851130 | 10552310));
      r.aggro_nm_super_vice0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10953110)
        .count();
    }
    if cfg.face_dragon_plan {
      r.fd_chain_cards0 = hand_list
        .iter()
        .filter(|c| matches!(c.cid_num(), 10941110 | 10942110 | 10943310 | 10943110 | 10944110))
        .count();
      r.fd_finisher_hand0 = hand_list
        .iter()
        .filter(|c| matches!(c.cid_num(), 11044120 | 10944110 | 10644110))
        .count();
      r.fd_super_gilva0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 11044120)
        .count();
      r.fd_borale_board0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.cid_num() == 10644120)
        .count();
    }
    if cfg.tempo_elf_plan {
      const TEMPO_CORE_IDS: [u32; 7] = [
        11014110, 10814110, 10814120, 10914110, 11012310, 10514120, 11013310,
      ];
      r.tempo_eve_hand0 = hand_list.iter().filter(|c| c.cid_num() == 90014110).count();
      r.tempo_sevo_noshe0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 11014110)
        .count();
      r.tempo_evo_dog0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && u.cid_num() == 11013110)
        .count();
      r.tempo_evo_hanged0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && u.cid_num() == 10514110)
        .count();
      r.tempo_trash_evo0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && (u.evolved || u.super_evolved) && is_tempo_trash_evo_unit(u))
        .count();
      r.tempo_world_board0 = me
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && a.cid_num() == 10503210)
        .count();
      r.tempo_one_cost_board0 = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.original_cost == 1)
        .count()
        + me
          .amulets
          .iter()
          .filter(|a| !a.destroyed && !a.expired && a.original_cost == 1)
          .count();
      r.tempo_combo0 = me.counters.get("combo").copied().unwrap_or(0);
      for c in hand_list {
        let cid = c.cid_num();
        if cid == 11014110 {
          r.tempo_has_noshe_hand0 = true;
        }
        if matches!(cid, 11012110 | 11013310 | 11012310 | 11013110) {
          r.tempo_has_one_cost_payoff0 = true;
        }
        if c.original_cost == Some(1) || c.cost == 1 {
          r.tempo_one_cost_hand0 += 1;
        }
        for (i, &kid) in TEMPO_CORE_IDS.iter().enumerate() {
          if cid == kid {
            r.tempo_core_hand_counts0[i] += 1;
          }
        }
      }
      if me
        .board
        .iter()
        .any(|u| u.health > 0 && !u.evolved && u.cid_num() == 11013110)
      {
        r.tempo_has_one_cost_payoff0 = true;
      }
    }
    r.ep0 = me.ep_remaining;
    r.super_ep0 = me.sep_remaining;
    r.super_evolved_effect_units0 = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.super_evolved && unit_has_super_evolve_effect(u, reg))
      .count();
    r.fool_added_count0 = me.cold.deck_added_count;
    r.fool_washed0 = r.fool_added_count0 >= 10;
    r.pp0 = me.resource;
    r.fool_in_hand0 = hand_list
      .iter()
      .filter(|c| c.cid_num() == 10534110)
      .count();

    if cfg.lala_low_res_draw_w != 0.0 || cfg.lala_detective_emb_w != 0.0 {
      let has_lala_hand = hand_list.iter().any(|c| c.cid_num() == 10734110);
      let has_high_card = hand_list.iter().any(|c| c.cost >= 5);
      let has_lala_emb = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("拉拉安瑟姆"));
      r.lala_low_res_no_core0 =
        st.turn >= 6 && !has_lala_hand && !has_lala_emb && !has_high_card;
    }

    if cfg.fool_rest_gate_w != 0.0 {
      let mut max_rest = -1_i32;
      for c in hand_list {
        if c.cid_num() == 10833310 {
          let sb = c.counters.get("spellboost").copied().unwrap_or(0);
          max_rest = max_rest.max(sb);
        }
      }
      r.rest_max_sb0 = max_rest;
    } else {
      r.rest_max_sb0 = -1;
    }

    if cfg.tico_evo_bonus_w != 0.0 {
      r.tico_normal_evolved0 = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0 && u.cid_num() == 10833110 && u.evolved && !u.super_evolved
        })
        .count();
      r.fool_normal_evolved0 = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0 && u.cid_num() == 10534110 && u.evolved && !u.super_evolved
        })
        .count();
    }

    r.foe_max_hp0 = if foe.max_health != 0 { foe.max_health } else { 20 };
    if cfg.combo_gate_w != 0.0 {
      r.combo0 = me.counters.get("combo").copied().unwrap_or(0);
    }

    if cfg.cheap_no_clear_hold_bias != 0.0
      || cfg.waste_spell_w != 0.0
      || cfg.fool_big_clear_w != 0.0
      || cfg.fool_aro_hold_w != 0.0
      || cfg.fool_pass_penalty_w != 0.0
    {
      let mut top = 0_i32;
      let mut big_cnt = 0_usize;
      let mut bd_cnt = 0_usize;
      for u in foe.board.iter() {
        if u.health <= 0 {
          continue;
        }
        bd_cnt += 1;
        top = top.max(u.attack).max(u.health);
        if u.attack >= 4 || u.health >= 5 {
          big_cnt += 1;
        }
      }
      r.foe_top_threat = top;
      r.foe_big_units0 = big_cnt;
      r.foe_board_count0 = bd_cnt;
    }

    if cfg.fool_pass_penalty_w != 0.0
      || cfg.fool_cheap_draw_plan_w != 0.0
      || cfg.fool_pre_wash_hold_w != 0.0
    {
      let eff_cost_of = |c: &crate::core::state::HandCard| -> i32 {
        let raw = c.cost;
        let cid = c.cid_num();
        if !matches!(cid, 10534120 | 10832110 | 10532120) {
          return raw;
        }
        let sb = c.counters.get("spellboost").copied().unwrap_or(0);
        (raw - sb).max(0)
      };
      if cfg.fool_pass_penalty_w != 0.0 {
        let hand_playable = hand_list.iter().any(|c| eff_cost_of(c) <= r.pp0);
        let can_act = r.pp0 >= 1
          && me.amulets.iter().any(|a| {
            !a.has_activated_this_turn && matches!(a.cid_num(), 11003210 | 90001210)
          });
        r.has_playable0 = hand_playable || can_act;
      }
      if cfg.fool_cheap_draw_plan_w != 0.0 || cfg.fool_pre_wash_hold_w != 0.0 {
        for c in hand_list {
          let cid = c.cid_num();
          if cid == 0 {
            continue;
          }
          let cost_now = eff_cost_of(c);
          let sb_now = c.counters.get("spellboost").copied().unwrap_or(0);
          if cid == 10532120 && cost_now <= 1 {
            r.cheap_rhyme0 += 1;
            r.cheap_boost_draw_counts0[0] += 1;
          } else if cid == 10832110 && cost_now <= 1 {
            r.cheap_boost_draw_counts0[1] += 1;
          } else if cid == 10833310 && sb_now >= 5 {
            r.cheap_boost_draw_counts0[2] += 1;
          }
        }
      }
    }

    if cfg.waste_spell_w != 0.0 || cfg.control_heal_w != 0.0 {
      r.my_hp0 = me.health;
    } else {
      r.my_hp0 = 20;
    }

    if cfg.reserve_super_multi_w != 0.0 {
      r.has_multi_atk0 = hand_list
        .iter()
        .any(|c| c.cid_num() == 10924120 || c.attack_times >= 2);
    }

    if cfg.hand_grow_w != 0.0 {
      let mut gsum = 0_i32;
      for hc in hand_list {
        if is_royal_grow_id(hc.cid_num()) {
          gsum += hc.attack + hc.health;
        }
      }
      r.hand_grow_sum0 = gsum;
    }

    if cfg.rabbit_fodder_guard_w != 0.0 {
      r.high_core_count0 = hand_list
        .iter()
        .filter(|hc| is_rabbit_high_id(hc.cid_num()))
        .count();
    }

    if cfg.rabbit_core_guard_w != 0.0
      || cfg.rabbit_testimony_mode0_w != 0.0
      || cfg.rabbit_plan_w != 0.0
    {
      r.rabbit_extra_core0 = hand_list
        .iter()
        .filter(|hc| is_rabbit_extra_core_id(hc.cid_num()))
        .count();
      r.rabbit_has_fodder0 = hand_list
        .iter()
        .any(|hc| hc.cost <= 1 || hc.cid_num() == 90001210);
      r.rabbit_has_testimony_emb0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name == "徒然的证言");
      r.rabbit_has_sister_emb0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("飞跃的姐妹"));
      r.rabbit_has_rit_emb0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("莉迪耶尔"));
      r.rabbit_has_lapis_emb0 = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("地害三恶"));
      let foe_live: Vec<&Unit> = foe.board.iter().filter(|u| u.health > 0).collect();
      r.rabbit_foe_small_or_wide0 = foe_live.len() >= 2 || foe_live.iter().any(|u| u.health <= 2);
      r.rabbit_foe_atk0 = foe_live.iter().map(|u| u.attack).sum();
    }

    if cfg.chimera_sigil_gate_w != 0.0
      || cfg.lala_sigil_ramp_w != 0.0
      || cfg.lala_t56_push_w != 0.0
      || cfg.lala_342_sevo_w != 0.0
    {
      let sigs0: i32 = crate::core::dynamic::earth_sigil_total(me, keyword);
      r.sigils0 = sigs0;
      if cfg.lala_342_sevo_w != 0.0 {
        r.lala_342_sevo0 = me
          .board
          .iter()
          .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10732110)
          .count();
        r.lala_has_342_avail0 = hand_list.iter().any(|c| c.cid_num() == 10732110)
          || me
            .board
            .iter()
            .any(|u| u.health > 0 && !u.evolved && !u.super_evolved && u.cid_num() == 10732110);
        r.earth_rite_fired0 = me.earth_rite_fired;
      }
      if cfg.lala_t56_push_w != 0.0 {
        let in_win = if st.my_seat == Seat::Second {
          (5..=6).contains(&st.turn)
        } else {
          (6..=7).contains(&st.turn)
        };
        let has_lala_emb = me
          .emblems
          .iter()
          .any(|e| !e.expired && e.name.contains("拉拉安瑟姆"));
        let has_lala_hand = hand_list.iter().any(|c| c.cid_num() == 10734110);
        let ex_avail = me
          .extra_pp
          .as_ref()
          .is_some_and(|xp| xp.available && !xp.used_this_turn);
        let avail_pp = me.resource + if ex_avail { 1 } else { 0 };
        let foe_atk0: i32 = foe
          .board
          .iter()
          .filter(|u| u.health > 0)
          .map(|u| u.attack)
          .sum();
        r.lala_ready_t560 = in_win
          && !has_lala_emb
          && has_lala_hand
          && avail_pp >= 6
          && sigs0 >= 1
          && me.health > 5
          && foe_atk0 < (me.health - 2).max(6);
      }
    }

    if cfg.extra_pp_keep_w != 0.0 || cfg.extra_pp_early_w != 0.0 || cfg.extra_pp_early_ana_w != 0.0
    {
      r.extra_pp = me.extra_pp.as_ref().map_or(0, |xp| xp.uses);
    }

    if cfg.evolve_target_w != 0.0 {
      r.evolved = me.board.iter().filter(|u| u.health > 0 && u.evolved).count();
    }

    if cfg.ana_evo_w != 0.0 || cfg.extra_pp_early_ana_w != 0.0 || cfg.emblem_over_combo_w != 0.0 {
      r.ana_in_hand = hand_list.iter().any(|c| c.card_id.as_ref() == cfg.ana_card_id);
    }

    if cfg.king_play_w != 0.0 {
      if let Some(ids) = cfg.king_play_cards.as_ref().filter(|v| !v.is_empty()) {
        let hand_has = hand_list
          .iter()
          .any(|c| { let id = c.cid_num(); id != 0 && ids.contains(&id) });
        let is_lala_king = ids.contains(&10734110);
        let board_has = if is_lala_king {
          false
        } else {
          me.board
            .iter()
            .any(|u| u.health > 0 && { let id = u.cid_num(); id != 0 && ids.contains(&id) })
        };
        let ex_avail = if me
          .extra_pp
          .as_ref()
          .is_some_and(|xp| xp.available && !xp.used_this_turn)
        {
          1
        } else {
          0
        };
        let pp = me.resource
          + if cfg.king_play_count_extra_pp != 0.0 {
            ex_avail
          } else {
            0
          };
        let turn_lo = cfg
          .king_play_turn_from
          .map_or(0, |tr| if st.my_seat == Seat::Second { tr.second } else { tr.first });
        let turn_hi = cfg
          .king_play_turn_to
          .map_or(99, |tr| if st.my_seat == Seat::Second { tr.second } else { tr.first });
        let mut extra_cond = st.turn >= turn_lo && st.turn <= turn_hi;
        if is_lala_king {
          let sigs: i32 = crate::core::dynamic::earth_sigil_total(me, keyword);
          let has_lala_emblem = me
            .emblems
            .iter()
            .any(|e| !e.expired && e.name.contains("拉拉安瑟姆"));
          let foe_atk0: i32 = foe
            .board
            .iter()
            .filter(|u| u.health > 0)
            .map(|u| u.attack)
            .sum();
          let safe_to_play = foe_atk0 < (me.health - 4).max(6);
          extra_cond = extra_cond && sigs >= 1 && !has_lala_emblem && safe_to_play;
        }
        let pay_ok = if cfg.king_play_turn_from.is_some() {
          hand_list
            .iter()
            .any(|c| { let id = c.cid_num(); id != 0 && ids.contains(&id) && c.cost <= pp })
        } else {
          pp >= cfg.king_play_min_pp
        };
        r.king_ready = hand_has && !board_has && pay_ok && extra_cond;
      }
    }

    let mut ag = 0_u32;
    if cfg.big_left_w != 0.0 || cfg.half_clear_w != 0.0 {
      ag |= AG_BIG_CLEAR;
    }
    if cfg.must_clear_atk_w != 0.0 {
      ag |= AG_MUST_CLEAR;
    }
    if cfg.ana_play_w != 0.0 || (cfg.ana_evo_w != 0.0 && r.ana_in_hand) || cfg.ana_hold_cheap_w != 0.0
    {
      ag |= AG_ANA;
    }
    if cfg.super_eff_w != 0.0 {
      ag |= AG_SUPER_EFF;
    }
    if cfg.evolve_waste_w != 0.0
      || cfg.emblem_w != 0.0
      || cfg.emblem_trig_w != 0.0
      || cfg.ep_overflow_w != 0.0
      || cfg.ep_gain_w != 0.0
      || cfg.evolve_target_w != 0.0
    {
      ag |= AG_EMBLEM_EVO;
    }
    if cfg.sep_save_w != 0.0 && r.ep0 > 0 {
      ag |= AG_SEP_SAVE;
    }
    if cfg.extra_pp_keep_w != 0.0
      || cfg.extra_pp_early_w != 0.0
      || (cfg.extra_pp_early_ana_w != 0.0 && r.ana_in_hand)
    {
      ag |= AG_EXTRA_PP;
    }
    if cfg.combo_w != 0.0
      || cfg.combo_gate_w != 0.0
      || cfg.emblem_over_combo_w != 0.0
      || cfg.emblem_combo_w != 0.0
    {
      ag |= AG_COMBO_GATE;
    }
    if cfg.draw_w != 0.0
      || cfg.draw_low_w != 0.0
      || cfg.draw_option_w != 0.0
      || cfg.draw_first_w != 0.0
      || cfg.evidence_hold_penalty != 0.0
      || cfg.overdraw_w != 0.0
    {
      ag |= AG_DRAW;
    }
    if cfg.free_activate_w != 0.0
      || cfg.lala_t56_push_w != 0.0
      || ((cfg.lala_low_res_draw_w != 0.0 || cfg.lala_detective_emb_w != 0.0)
        && r.lala_low_res_no_core0)
    {
      ag |= AG_LALA_FREE;
    }
    if cfg.rush_keep_w != 0.0
      || cfg.face_w != 0.0
      || (cfg.near_lethal_bonus != 0.0 && cfg.near_lethal_hp > 0)
      || cfg.cheap_no_clear_hold_bias != 0.0
      || (cfg.king_play_w != 0.0 && r.king_ready)
      || cfg.pre_evo_hold_rush_w != 0.0
    {
      ag |= AG_FACE_KING;
    }
    if cfg.waste_spell_w != 0.0
      || cfg.sigil_reserve_w != 0.0
      || cfg.sigil_soft_cap_w != 0.0
      || cfg.activate_order_w != 0.0
      || cfg.sweet_chain_w != 0.0
      || cfg.chimera_order_w != 0.0
      || cfg.chimera_sigil_gate_w != 0.0
      || cfg.lala_sigil_ramp_w != 0.0
      || cfg.lala_342_sevo_w != 0.0
    {
      ag |= AG_EARTH_WITCH;
    }
    if (cfg.reserve_super_multi_w != 0.0 && r.has_multi_atk0 && r.super_ep0 <= 1)
      || cfg.control_heal_w != 0.0
      || cfg.activate_before_quest_w != 0.0
      || cfg.hand_grow_w != 0.0
    {
      ag |= AG_ROYAL;
    }
    if cfg.rabbit_pressure_w != 0.0
      || (cfg.rabbit_fodder_guard_w != 0.0 && r.high_core_count0 > 0)
      || (cfg.rabbit_core_guard_w != 0.0 && r.rabbit_extra_core0 > 0)
      || cfg.rabbit_testimony_mode0_w != 0.0
      || cfg.rabbit_plan_w != 0.0
    {
      ag |= AG_RABBIT;
    }
    if cfg.fool_super_evo_w != 0.0
      || cfg.fool_max_hp_drop_w != 0.0
      || cfg.tatra_hold_w != 0.0
      || cfg.tico_evo_order_w != 0.0
      || cfg.world_early_w != 0.0
      || (cfg.fool_hold_for_super_w != 0.0 && !r.fool_washed0 && r.fool_in_hand0 > 0)
      || (cfg.fool_reserve_super_w != 0.0 && r.fool_added_count0 < 20)
      || cfg.tico_evo_bonus_w != 0.0
      || (cfg.fool_rest_gate_w != 0.0 && r.rest_max_sb0 >= 0)
      || cfg.fool_aro_hold_w != 0.0
      || cfg.fool_big_clear_w != 0.0
      || cfg.fool_inherit_hold_w != 0.0
    {
      ag |= AG_FOOL_MAIN;
    }
    if cfg.fool_pre_wash_hold_w != 0.0
      || cfg.fool_post_wash_draw_w != 0.0
      || cfg.fool_sevo_before_draw_w != 0.0
      || cfg.fool_overdraw_w != 0.0
      || cfg.fool_pass_penalty_w != 0.0
      || cfg.fool_cheap_draw_plan_w != 0.0
    {
      ag |= AG_FOOL_PHASE;
    }
    r.active_groups = ag;
    r.is_active = cfg.is_active();

    r
  }
}

/// 对齐 `src/decide/te-leaf.js` 的 `buildTeLeaf(baseFn, cfg)` 返回函数逻辑。
#[inline]
pub fn eval_te_leaf(
  s: &GameState,
  path: &[Action],
  base_v: f64,
  cfg: &TeLeafConfig,
  root: &TeRootSnapshot,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> f64 {
  eval_te_leaf_with_post(s, None, path, base_v, cfg, root, ruleset, reg)
}

#[inline]
pub fn eval_te_leaf_with_post(
  s: &GameState,
  post_opt: Option<&GameState>,
  path: &[Action],
  base_v: f64,
  cfg: &TeLeafConfig,
  root: &TeRootSnapshot,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> f64 {
  if !root.is_active {
    return base_v;
  }
  if base_v.abs() >= cfg.lethal {
    return base_v;
  }

  let me = &s.me;
  let foe = &s.opponent;
  let board_s = post_opt.unwrap_or(s);
  let board_me = &board_s.me;
  let board_foe = &board_s.opponent;
  let ag = root.active_groups;
  let mut foe_atk_cache: Option<i32> = None;
  let mut board_foe_atk_cache: Option<i32> = None;
  #[inline]
  fn cached_foe_atk(cache: &mut Option<i32>, foe: &crate::core::state::PlayerState) -> i32 {
    if let Some(v) = *cache {
      return v;
    }
    let v: i32 = foe.board.iter().filter(|u| u.health > 0).map(|u| u.attack).sum();
    *cache = Some(v);
    v
  }
  let mut d = 0.0_f64;

  let evo_from_turn = |seat: Seat| -> i32 {
    let seat_str = seat.as_str();
    ruleset
      .evolve_from_turn(seat_str)
      .unwrap_or_else(|| {
        if seat == Seat::Second {
          cfg.evo_from_turn_second
        } else {
          cfg.evo_from_turn_first
        }
      })
  };

  // 回合末伤害投影：仅在未传入 post_opp_draw 时投影鹿王扫场，避免在 post 已真实结算后双重扣除。
  let eot_pool = if post_opt.is_none() && eot_projection_applicable(s) {
    deer_eot_pool(&me.board)
  } else {
    0
  };

  // ① 解场
  if (ag & AG_BIG_CLEAR) != 0 {
    let hp_overlay = project_eot_foe_health(&board_foe.board, eot_pool);
    let (t_total, t_count) =
      board_threat_projected(&board_foe.board, hp_overlay.as_deref(), &cfg.threat, reg);
    if cfg.big_left_w != 0.0 && t_count > 0 {
      d += cfg.big_left_w * t_total;
    }
    if cfg.half_clear_w != 0.0 && t_count > 0 && root.big > 0 && t_count < root.big {
      d += cfg.half_clear_w;
    }
  }

  // ⑬ 没斩杀就必须清场
  if (ag & AG_MUST_CLEAR) != 0 {
    let my_hp_now = board_me.health;
    // 致命性看的是**回合末**压过来的场攻：鹿王扫完还剩几只才算数。
    let foe_atk = if eot_pool > 0 {
      projected_foe_atk(&board_foe.board, eot_pool)
    } else {
      cached_foe_atk(&mut board_foe_atk_cache, board_foe)
    };
    if my_hp_now > 0 && foe_atk > 0 && (foe_atk as f64) * cfg.must_clear_hp_mul >= (my_hp_now as f64) {
      d += cfg.must_clear_atk_w * (foe_atk as f64);
    }
  }

  // ⑭ 有纹章后打 3 连击
  if (ag & AG_COMBO_GATE) != 0 && cfg.emblem_combo_w != 0.0 {
    let emblems_now = me.emblems.iter().filter(|e| !e.expired).count();
    if emblems_now > 0 {
      let combo_now = me.counters.get("combo").copied().unwrap_or(0);
      let hand_left = me.hand.as_ref().map_or(0, |h| h.len() as i32);
      let gap = (cfg.emblem_combo_need - combo_now).min(hand_left);
      if gap > 0 {
        d += cfg.emblem_combo_w * (gap as f64);
      }
    }
  }

  // ⑮ 尽早进化安娜提玛
  if (ag & AG_ANA) != 0 {
    if cfg.ana_play_w != 0.0 && s.turn > 0 && s.turn <= cfg.ana_until_turn {
      let ana_still_in_hand = me
        .hand_slice()
        .iter()
        .any(|c| c.card_id.as_ref() == cfg.ana_card_id);
      if ana_still_in_hand {
        d += cfg.ana_play_w;
      }
    }

    // ⑮-b 进化回合当回合把安娜提玛进化掉
    if cfg.ana_evo_w != 0.0 {
      let evo_turn = if s.my_seat == Seat::Second { 4 } else { 5 };
      if root.ana_in_hand && s.turn == evo_turn {
        let got_evolved_ana = me.board.iter().any(|u| {
          u.health > 0 && u.card_id.as_ref() == cfg.ana_card_id && (u.evolved || u.super_evolved)
        });
        if got_evolved_ana {
          d -= cfg.ana_evo_w;
        } else {
          d += cfg.ana_evo_w;
        }
      }
    }
  }

  // ④ 超进化保值
  if (ag & AG_SUPER_EFF) != 0 {
    let kept = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.super_evolved && has_persistent_effect(u, reg))
      .count();
    if kept > 0 {
      d -= cfg.super_eff_w * (kept as f64);
    }
  }

  // ⑦ 进化收益 / 浪费进化点 / 纹章 / epOverflow / epGain / ⑨ 进化目标质量
  if (ag & AG_EMBLEM_EVO) != 0 {
    if cfg.evolve_waste_w != 0.0
      || cfg.emblem_w != 0.0
      || cfg.emblem_trig_w != 0.0
      || cfg.ep_overflow_w != 0.0
      || cfg.ep_gain_w != 0.0
    {
      let emblems = me.emblems.iter().filter(|e| !e.expired).count();
      if cfg.emblem_w != 0.0 && emblems > 0 {
        let mut emblem_score = 0.0_f64;
        for e in me.emblems.iter().filter(|e| !e.expired) {
          if cfg.fool_super_evo_w != 0.0 && e.name.contains("琪可") {
            continue;
          }
          if cfg.midnm_plan && cfg.midnm_gremory_evo_w <= 0.0 && e.name == "末日变换·格莫瑞" {
            continue;
          }
          if cfg.interrogation_emblem_mul != 1.0 && e.name.contains("审讯") {
            emblem_score += cfg.emblem_w * cfg.interrogation_emblem_mul;
          } else {
            emblem_score += cfg.emblem_w;
          }
        }
        if emblem_score > 0.0 {
          d -= emblem_score;
        }
      }

      if cfg.ep_overflow_w != 0.0 {
        let evo_turn = evo_from_turn(s.my_seat);
        if s.turn >= evo_turn && me.ep_remaining >= 2 {
          let mut interr_empty = true;
          let mut interr_has_unfired2 = false;
          for e in me.emblems.iter().filter(|e| !e.expired) {
            if e.name.contains("审讯") {
              interr_empty = false;
              if e.unfired.len() >= 2 {
                interr_has_unfired2 = true;
              }
            }
          }
          let did_activate = path
            .iter()
            .any(|a| a.action_type == "ACTIVATE" || a.action_type == "ACTIVATE_AMULET");
          let had_interr_lost = !me.evolved_this_turn
            && interr_empty
            && did_activate
            && root.emblems > emblems;
          let used_sep_not_ep = me.evolved_this_turn && me.sep_remaining < root.super_ep0;
          if had_interr_lost {
            d += cfg.ep_overflow_w;
          } else if (!me.evolved_this_turn || used_sep_not_ep) && interr_has_unfired2 {
            let has_unevolved_unit = me.board.iter().any(|u| u.health > 0 && !u.evolved);
            if has_unevolved_unit || used_sep_not_ep {
              d += js_round(cfg.ep_overflow_w * 0.5);
            }
          }
        }
      }

      if cfg.ep_gain_w != 0.0 {
        let used_normal_evo = path.iter().any(|a| {
          a.action_type == "EVOLVE"
            && a.mode.as_deref() != Some("super")
            && a.super_evolve != Some(true)
        });
        let expected_ep = (root.ep0 - if used_normal_evo { 1 } else { 0 }).max(0);
        if me.ep_remaining > expected_ep {
          d -= cfg.ep_gain_w * ((me.ep_remaining - expected_ep) as f64);
        }
      }

      if cfg.emblem_trig_w != 0.0 && emblems > 0 {
        let combo_now = me.counters.get("combo").copied().unwrap_or(0);
        let mut fired_emblems = 0_usize;
        for e in me.emblems.iter().filter(|e| !e.expired) {
          if let Some(need) = emblem_combo_gate_of(e, reg) {
            if need > 0 && combo_now >= need {
              fired_emblems += 1;
            }
          }
        }
        if fired_emblems > 0 {
          d -= cfg.emblem_trig_w * (fired_emblems as f64);
        }
      }

      if cfg.evolve_waste_w != 0.0 && me.evolved_this_turn {
        let kept_evo = me
          .board
          .iter()
          .filter(|u| {
            u.health > 0
              && u.evolved
              && (has_persistent_effect(u, reg)
                || (cfg.tico_evo_bonus_w > 0.0 && u.cid_num() == 10833110))
          })
          .count();
        let gained = (emblems as isize) - (root.emblems as isize);
        if kept_evo == 0 && gained <= 0 {
          d += cfg.evolve_waste_w;
        }
      }
    }

    // ⑨ 进化目标质量
    if cfg.evolve_target_w != 0.0 && me.evolved_this_turn {
      let evo_cnt = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved)
        .count();
      if evo_cnt > root.evolved {
        let foe_heal = if cfg.use_foe_heal_names {
          foe_heal_score(foe, reg)
        } else {
          0.0
        };
        let mut best = 0.0_f64;
        for u in me.board.iter().filter(|u| u.health > 0 && u.evolved) {
          let q = evolve_target_quality(
            u,
            &cfg.evolve_target,
            foe_heal,
            Some(&root.emblem_names),
            reg,
          );
          if q > best {
            best = q;
          }
        }
        if best > 0.0 {
          d -= cfg.evolve_target_w * best;
        }
      }
    }
  }

  // ㉙ 超进化点保值
  if (ag & AG_SEP_SAVE) != 0 && !path.is_empty() && me.sep_remaining < root.super_ep0 {
    if super_move_has_no_effect(path, me, root, reg) {
      d += cfg.sep_save_w;
    }
  }

  // ⑧ 后手额外 PP 保值 & ⑧-b/c 额外 PP 早用罚
  if (ag & AG_EXTRA_PP) != 0 {
    if cfg.extra_pp_keep_w != 0.0 {
      let uses = me.extra_pp.as_ref().map_or(0, |xp| xp.uses);
      let total = if cfg.extra_pp_total > 0 {
        cfg.extra_pp_total
      } else {
        2
      };
      if uses >= total && (cfg.extra_pp_keep_turn <= 0 || s.turn <= cfg.extra_pp_keep_turn) {
        d += cfg.extra_pp_keep_w;
      }
    }

    if cfg.extra_pp_early_w != 0.0 || cfg.extra_pp_early_ana_w != 0.0 {
      let uses = me.extra_pp.as_ref().map_or(0, |xp| xp.uses);
      let until = if cfg.extra_pp_early_until > 0 {
        cfg.extra_pp_early_until
      } else if cfg.extra_pp_keep_turn > 0 {
        4.min(cfg.extra_pp_keep_turn)
      } else {
        4
      };
      if uses > root.extra_pp && s.turn < until {
        if cfg.extra_pp_early_w != 0.0 {
          d += cfg.extra_pp_early_w;
        }
        if cfg.extra_pp_early_ana_w != 0.0 && root.ana_in_hand {
          d += cfg.extra_pp_early_ana_w;
        }
      }
    }
  }

  // ⑧-pre 连击引擎计数（按需惰性计算，非连击/未抽牌节点零开销）
  let mut gate_fire_cache: Option<i32> = None;
  let get_gate_fire = |cache: &mut Option<i32>| -> i32 {
    if let Some(v) = *cache {
      return v;
    }
    let mut gf = 0_i32;
    if cfg.use_combo_need && !path.is_empty() {
      let mut n = root.combo0;
      for a in path {
        if a.action_type != "PLAY_CARD" {
          continue;
        }
        n += 1;
        if a.card_idx.is_some() || a.card_id.is_some() {
          if let Some(need) = combo_need_of_idx(a.card_idx, a.card_id.as_deref(), reg, true) {
            if need > 0 && n >= need {
              gf += 1;
            }
          }
          if cfg.use_combo_bonus {
            n += combo_bonus_of_idx(a.card_idx, a.card_id.as_deref(), reg);
          }
        }
      }
    }
    *cache = Some(gf);
    gf
  };

  let has_deck_for_draw = me.deck_count.is_some();
  let deck_cut_total = if let Some(d_now) = me.deck_count {
    (root.deck - d_now).max(0)
  } else {
    0
  };

  let tempo = cfg.royal_tempo && cfg.combo_elf_long_game && foe.cold.hero_class.as_ref() == "皇家";
  if cfg.combo_elf_long_game && cfg.ana_plan && foe.health > 0 && me.health > 0 {
    let evo = evo_from_turn(s.my_seat);
    let hand = me.hand_slice();
    let combo = me.counters.get("combo").copied().unwrap_or(0);
    let active = me.emblems.iter().any(|e| e.name == crate::core::emblem::ANA_NAME);
    // Reserve resources only while the visible opposing board is not lethal.
    let safe = cached_foe_atk(&mut foe_atk_cache, foe) < me.health;
    if root.ana_emblems == 0 {
      let first = me.counters.get("anaEmblems").copied().unwrap_or(0) > 0;
      if first {
        d -= if tempo && s.turn <= evo { 24.0 } else { 45.0 };
      } else if safe {
        let holding = hand.iter().any(|c| c.cid_num() == 10714110);
        if s.turn < evo && root.ana_copies == 1 && !holding
          && path.iter().any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10714110) {
          d += 55.0;
        }
        if holding && s.turn < evo {
          if s.my_seat == Seat::Second && path.iter().any(|a| a.action_type == "USE_EXTRA_PP") {
            d += 34.0;
          }
          if s.turn + 1 == evo && !hand.iter().any(|c| c.cost <= 1) {
            d += 22.0;
          }
        }
        if me.ep_remaining + me.sep_remaining == 0 && path.iter().any(|a| a.action_type == "EVOLVE") {
          d += if holding { 23.0 } else { 7.0 };
        }
        if root.ana_copies == 0 && !holding && me.ep_remaining + me.sep_remaining > 0
          && !me.board.iter().any(|u| u.cid_num() == 10714110 && !u.evolved)
          && me.deck_count.unwrap_or(0) > 0 && cfg.ana_draw_w > 0.0 {
          let room = (9 - hand.len() as i32).max(0);
          let draw = deck_cut_total.min(room).min(3);
          d -= cfg.ana_draw_w * f64::from(draw);
          if s.turn < evo && path.iter().any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10503210) {
            d -= cfg.ana_draw_w;
          }
          if deck_cut_total >= room && room > 0 { d += cfg.ana_draw_w * 0.5; }
        }
      }
    }
    if active && safe && combo < 3 {
      d += 17.0;
      if foe.health > 5 && path.iter().any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10814110) {
        d += 6.0;
      }
    }
  }
  if tempo && foe.health > 0 {
    let evo = evo_from_turn(s.my_seat);
    let hand = me.hand_slice();
    let bodies = me.board.iter().filter(|u| u.health > 0).count();
    let enemy = foe.board.iter().filter(|u| u.health > 0).count();
    let combo = me.counters.get("combo").copied().unwrap_or(0);
    if s.turn <= evo && root.ana_emblems == 0 {
      let fuel = hand.iter().filter(|c| c.cost <= 1).count().min(2);
      if hand.iter().any(|c| c.cid_num() == 10714110) {
        d -= 5.0 * fuel as f64;
      }
      if me.counters.get("anaEmblems").copied().unwrap_or(0) > 0 {
        d -= if combo >= 3 { 36.0 } else { 15.0 };
      }
    }
    if s.turn <= 8 {
      d -= 3.0 * bodies.min(3) as f64;
      d += 4.0 * enemy as f64;
      if bodies == 0 && enemy > 0 && deck_cut_total > 0 { d += 9.0; }
      if combo < 3 && path.iter().any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10714120) {
        d += 12.0;
      }
    }
    if (7..=8).contains(&me.max_resource) {
      let damage = (root.foe_hp - foe.health).max(0);
      d -= 2.0 * damage as f64;
      if root.foe_hp > 14 && foe.health <= 14 { d -= 10.0; }
      if damage > 0 && enemy == 0 && path.iter().any(|a| a.action_type == "PLAY_CARD"
        && (a.cid_num() == 10814110 || (a.cid_num() == 10914110 && combo >= 3))) {
        d -= 8.0;
      }
    }
    if foe.max_resource >= 8 {
      if bodies >= 3 { d -= 5.0; }
      if foe.hand_count >= 5 {
        d += 7.0 * bodies.saturating_sub(3) as f64;
        if hand.iter().any(|c| matches!(c.cid_num(), 10712110 | 10814110)
          && c.attack > if c.cid_num() == 10712110 { 2 } else { 4 }) {
          d -= 9.0;
        }
      }
    }
  }
  if cfg.combo_elf_long_game && foe.health > 0 {
    if root.ana_emblems == 1 && me.counters.get("anaEmblems").copied() == Some(2) {
      d -= 32.0;
    }
    // Shallow draws consume deck slots without adding unknown cards to hand.
    let room = 9 - me.hand.as_ref().map_or(0, |h| h.len() as i32);
    let safe_draw = deck_cut_total.min(room.max(0));
    if me.deck_count.unwrap_or(0) > 0 {
      d -= 2.5 * f64::from(root.ana_triggers * safe_draw);
    }
    let mut combo = root.combo0;
    for a in path {
      if a.action_type == "PLAY_CARD" {
        combo += 1;
        if a.cid_num() == 10913110 && combo < 3 {
          d += 42.0;
        }
        combo += combo_bonus_of_idx(a.card_idx, a.card_id.as_deref(), reg);
      }
    }
  }

  // 中速梦魇2实战策略：前期结晶上尉 / 横铺留场 / 格莫瑞开纹章 / 长短线超进化分流 / 禁进化1/1衍生物 / 后期944墓场保护
  if cfg.midnm_plan && board_foe.health > 0 && board_me.health > 0 {
    let safe = cached_foe_atk(&mut board_foe_atk_cache, board_foe) < board_me.health;
    let is_short_matchup = matches!(foe.cold.hero_class.as_ref(), "主教" | "龙" | "精灵");
    let hand_list = me.hand_slice();

    // ① 前期结晶渊底上校（10952110）：杜绝 T1 烧后手额外 PP 下结晶
    if (2..=5).contains(&s.turn) && cfg.midnm_crystallize_w != 0.0 {
      let colonel_amulets_now = me
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && a.cid_num() == 10952110)
        .count();
      if colonel_amulets_now > root.midnm_colonel_amulet0 {
        d -= cfg.midnm_crystallize_w;
      }
    }

    // ② 对精灵抢血激励（防止前期白换、趁连击妖过牌窗口压低血线）
    if foe.cold.hero_class.as_ref() == "精灵" && s.turn <= 8 {
      let dmg = (root.foe_hp - board_foe.health).max(0);
      if dmg > 0 {
        d -= 1.8 * (dmg as f64);
      }
    }

    // 横铺留场（T3~T8，读结算后己方场体数，能直接看见结晶上校回合末孵化的 4/6 守护）
    let ally_bodies = board_me.board.iter().filter(|u| u.health > 0).count();
    if (3..=8).contains(&s.turn) && cfg.midnm_wide_w != 0.0 && ally_bodies > 0 {
      let wide_mul = if is_short_matchup || root.midnm_has_tohime_hand0 {
        1.25
      } else {
        0.85
      };
      d -= cfg.midnm_wide_w * wide_mul * (ally_bodies.min(4) as f64);
      if ally_bodies >= 2 {
        d -= cfg.midnm_wide_w * 0.5;
      }
    }

    // 末日变换·格莫瑞（11054120）进化开纹章（负权时禁止把宝贵进化点交给格莫瑞）
    let has_gremory_emblem_now = me
      .emblems
      .iter()
      .any(|e| !e.expired && e.name == "末日变换·格莫瑞");
    let gained_gremory = !root.midnm_has_gremory_emblem0 && has_gremory_emblem_now;
    let evo_gremory_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 11054120)
      .count();
    if cfg.midnm_gremory_evo_w > 0.0 {
      if gained_gremory {
        d -= cfg.midnm_gremory_evo_w * if is_short_matchup { 0.8 } else { 1.15 };
      }
    } else if cfg.midnm_gremory_evo_w < 0.0
      && safe
      && (gained_gremory || evo_gremory_now > root.midnm_evo_gremory0)
    {
      d += -cfg.midnm_gremory_evo_w;
    }

    // 进化留给猫咪走绳师（10752110）或制造麻烦的唤灵师（10552110）横铺
    let evo_t = evo_from_turn(s.my_seat);
    if (evo_t..=evo_t + 2).contains(&s.turn) && cfg.midnm_cat_evo_w != 0.0 {
      let evo_cat_now = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 10752110)
        .count();
      let evo_tn_now = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.evolved && !u.super_evolved && u.cid_num() == 10552110)
        .count();
      if evo_cat_now > root.midnm_evo_cat0 {
        d -= cfg.midnm_cat_evo_w;
      } else if evo_tn_now > root.midnm_evo_tn0 {
        d -= cfg.midnm_cat_evo_w * 0.9;
      } else if safe
        && root.ep0 > 0
        && me.ep_remaining < root.ep0
        && ((root.midnm_has_cat_hand0
          && (root.pp0 >= 5 || (s.my_seat == Seat::Second && root.pp0 >= 4)))
          || (root.midnm_has_tn_hand0 && root.pp0 >= 3))
      {
        d += cfg.midnm_cat_evo_w * 0.7;
      }
    }

    // 长短线超进化分流 + 严守 SEP 只给徒姬 / 伊斯坦戴德两大超进化核
    let has_istendad_emblem_now = me
      .emblems
      .iter()
      .any(|e| !e.expired && e.name == "伊斯坦戴德 对 玛尔奇盖特");
    let super_tohime_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10754110)
      .count();
    let used_sep = me.sep_remaining < root.super_ep0;
    let gained_istendad = !root.midnm_has_istendad_emblem0 && has_istendad_emblem_now;
    let new_super_tohime = super_tohime_now > root.midnm_super_tohime0;
    let other_allies = ally_bodies.saturating_sub(1);

    if is_short_matchup {
      if new_super_tohime {
        d -= cfg.midnm_tohime_sevo_w * (1.0 + 0.2 * (other_allies.min(3) as f64));
      }
      if !new_super_tohime && !root.midnm_has_istendad_emblem0 && gained_istendad {
        d -= cfg.midnm_istendad_sevo_w * 0.85;
      }
    } else {
      if !root.midnm_has_istendad_emblem0 && gained_istendad {
        d -= cfg.midnm_istendad_sevo_w;
        let has_ally_lw = me
          .board
          .iter()
          .any(|u| u.health > 0 && unit_has_last_words(u, reg))
          || me
            .amulets
            .iter()
            .any(|a| !a.destroyed && !a.expired && unit_has_last_words(a, reg));
        if has_ally_lw {
          d -= 8.0;
        }
      }
      if new_super_tohime
        && (root.midnm_has_istendad_emblem0 || !root.midnm_has_istendad_hand0 || other_allies >= 2)
      {
        d -= cfg.midnm_tohime_sevo_w * (1.0 + 0.2 * (other_allies.min(3) as f64));
      }
    }
    if used_sep && safe && !new_super_tohime && !gained_istendad && foe.health > 6 {
      if root.midnm_has_tohime_hand0 || root.midnm_has_istendad_hand0 {
        d += 24.0;
        if me.sep_remaining == 0 {
          d += 14.0;
        }
      } else if s.turn <= 7 {
        d += 12.0;
      }
      if cfg.midnm_sep_guard_w != 0.0
        && (root.midnm_has_tohime_hand0 || root.midnm_has_istendad_hand0 || s.turn <= 8)
      {
        d += cfg.midnm_sep_guard_w * if me.sep_remaining == 0 { 1.4 } else { 1.0 };
      }
    }

    // 禁止把 EP/SEP 浪费在 1/1 骸骨士兵（90051110）/ 1/1 蝙蝠（90051120）/ 1/1 怨灵（90051130）
    let trash_evo_now = me
      .board
      .iter()
      .filter(|u| {
        u.health > 0
          && (u.evolved || u.super_evolved)
          && matches!(u.cid_num(), 90051110 | 90051120 | 90051130)
      })
      .count();
    if safe && trash_evo_now > root.midnm_trash_evo0 {
      d += 18.0;
    }
    let trash_sevo_now = me
      .board
      .iter()
      .filter(|u| {
        u.health > 0
          && u.super_evolved
          && matches!(u.cid_num(), 90051110 | 90051120 | 90051130)
      })
      .count();
    if trash_sevo_now > root.midnm_trash_sevo0 {
      d += 32.0;
    }
    if safe
      && foe.health > 6
      && count_midnm_noncore_sevo(&me.board) > root.midnm_noncore_low_sevo0
    {
      d += if root.midnm_has_tohime_hand0 || root.midnm_has_istendad_hand0 {
        30.0
      } else {
        20.0
      };
    }

    // 对精灵 T3~T7 防铺场 + 控场抢血同步强化
    if cfg.midnm_elf_board_w != 0.0
      && foe.cold.hero_class.as_ref() == "精灵"
      && (3..=7).contains(&s.turn)
    {
      let opp_bodies = board_foe.board.iter().filter(|u| u.health > 0).count();
      if opp_bodies > 0 {
        d += cfg.midnm_elf_board_w * (opp_bodies as f64)
          + cfg.midnm_elf_board_w * 0.5 * (opp_bodies.saturating_sub(1) as f64);
      }
      if opp_bodies <= 1 {
        let dmg = (root.foe_hp - board_foe.health).max(0);
        if dmg > 0 {
          d -= 1.0 * (dmg as f64);
        }
      }
    }

    // 对皇家 T3~T7 控场频率防落后
    if cfg.midnm_royal_board_w != 0.0
      && foe.cold.hero_class.as_ref() == "皇家"
      && (3..=7).contains(&s.turn)
    {
      let opp_bodies = foe.board.iter().filter(|u| u.health > 0).count();
      if opp_bodies >= 2 {
        d += cfg.midnm_royal_board_w * ((opp_bodies - 1) as f64);
      }
      if ally_bodies >= opp_bodies && ally_bodies > 0 {
        d -= cfg.midnm_royal_board_w;
      }
    }

    // 后期焦灼 944（10754120）墓场保护
    if s.turn >= 7
      && safe
      && root.midnm_has_macmillan_hand0
      && cfg.midnm_macmillan_shadow_w != 0.0
      && hand_list.iter().any(|c| c.cid_num() == 10754120)
    {
      let end_shadow = me.counters.get("shadow").copied().unwrap_or(0);
      if end_shadow >= 10 {
        d -= cfg.midnm_macmillan_shadow_w * 0.5;
      } else if root.midnm_shadow0 >= 10 {
        d += cfg.midnm_macmillan_shadow_w;
      }
    }

    // 铺场终结者满格溢出惩罚（先攻击送掉随从腾格后再下徒姬 / 伊斯坦戴德 / 944）
    if cfg.midnm_slot_overflow_w != 0.0 && !path.is_empty() {
      let slots_end = ally_bodies
        + me.amulets.iter().filter(|a| !a.destroyed && !a.expired).count();
      if slots_end >= 5 {
        let mut saw_atk_before_tohime = false;
        let mut played_tohime = false;
        let mut saw_atk_before_wide4 = false;
        let mut played_wide4 = false;
        for a in path {
          if a.action_type == "ATTACK" {
            if !played_tohime {
              saw_atk_before_tohime = true;
            }
            if !played_wide4 {
              saw_atk_before_wide4 = true;
            }
          } else if a.action_type == "PLAY_CARD" {
            let cid = a.cid_num();
            if cid == 10754110 && !played_tohime {
              played_tohime = true;
            } else if matches!(cid, 10954110 | 10754120) && !played_wide4 {
              played_wide4 = true;
            }
          }
        }
        if played_tohime && !saw_atk_before_tohime && root.midnm_slots0 >= 3 {
          d += cfg.midnm_slot_overflow_w * ((root.midnm_slots0 - 2).min(2) as f64);
        }
        if played_wide4 && !saw_atk_before_wide4 && root.midnm_slots0 >= 2 {
          d += cfg.midnm_slot_overflow_w * ((root.midnm_slots0 - 1).min(3) as f64);
        }
      }
    }

    // 后手 T5 第1个额外PP未用保护（T6刷新会白白浪费）
    if cfg.midnm_extra_pp_t5_w != 0.0
      && s.my_seat == Seat::Second
      && s.turn == 5
      && safe
      && me
        .extra_pp
        .as_ref()
        .is_some_and(|xp| xp.uses == 0 && !xp.used_this_turn && !xp.pending)
    {
      d += cfg.midnm_extra_pp_t5_w;
    }

    // T2~T4 留费过多惩罚（排除空场憋 10753310 的场景）
    if (2..=4).contains(&s.turn)
      && me.resource >= 2
      && hand_list.iter().any(|c| c.cost <= me.resource && c.cid_num() != 10753310)
    {
      d += 6.0;
    }
  }

  // 造物仇1专属特征：刷造物种类数 / 先拍引擎再出造物顺序锁 / 核心进化超进化
  if cfg.artifact_plan && foe.health > 0 && me.health > 0 {
    let types_now = me
      .enter_log
      .0
      .iter()
      .filter(|(_, tr)| tr.iter().any(|t| t == "创造物"))
      .count();
    if cfg.artifact_type_w != 0.0 && types_now > root.artifact_types0 {
      let gained = (types_now - root.artifact_types0) as f64;
      d -= cfg.artifact_type_w * gained;
      if root.artifact_types0 < 3 && types_now >= 3 {
        d -= cfg.artifact_type_w * 1.2;
      }
    }
    if cfg.artifact_order_w != 0.0 && path.len() >= 2 {
      let mut seen_artifact_play = false;
      for a in path {
        if a.action_type != "PLAY_CARD" {
          continue;
        }
        let cid = a.cid_num();
        if matches!(cid, 10774120 | 10974120 | 10771110) {
          if seen_artifact_play {
            d += cfg.artifact_order_w;
          }
        } else {
          let is_artifact = a
            .card_idx
            .and_then(|i| reg.cards.get(i as usize))
            .or_else(|| a.card_id.as_deref().and_then(|s| reg.get_by_id(s)))
            .is_some_and(|sc| sc.tribe.iter().any(|t| t == "创造物"));
          if is_artifact {
            seen_artifact_play = true;
          }
        }
      }
    }
    if cfg.artifact_core_evo_w != 0.0 {
      let evo_core_now = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0
            && (u.evolved || u.super_evolved)
            && matches!(u.cid_num(), 10774120 | 10874120 | 10574120 | 10974120)
        })
        .count();
      if evo_core_now > root.artifact_evo_core0 {
        d -= cfg.artifact_core_evo_w;
        let super_key = path.iter().any(|a| {
          if !is_super_action(a) {
            return false;
          }
          let cid = a
            .card_idx
            .and_then(|i| reg.cards.get(i as usize))
            .map_or_else(|| a.cid_num(), |sc| sc.id);
          cid == 10974120 || (cid == 10774120 && types_now >= 3)
        });
        if super_key {
          d -= cfg.artifact_core_evo_w * 0.5;
        }
      }
    }
  }

  // 快攻梦魇1专属特征：血量领先联动 / 前期不空费压场 / 副总长超进化直伤
  if cfg.aggro_nm_plan && foe.health > 0 && me.health > 0 {
    if cfg.aggro_nm_hp_lead_w != 0.0
      && s.turn <= 6
      && root.aggro_nm_has_hp_cond0
      && me.health > foe.health
    {
      d -= cfg.aggro_nm_hp_lead_w;
    }
    if cfg.aggro_nm_tempo_w != 0.0
      && s.turn <= 5
      && me.resource >= 2
      && me.hand_slice().iter().any(|c| c.cost <= me.resource)
    {
      d += cfg.aggro_nm_tempo_w;
    }
    if cfg.aggro_nm_burn_evo_w != 0.0 {
      let super_vice_now = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10953110)
        .count();
      if super_vice_now > root.aggro_nm_super_vice0 {
        d -= cfg.aggro_nm_burn_evo_w;
      }
      if me.attacked_leader_this_turn
        && path
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && matches!(a.cid_num(), 10851110 | 10954120 | 10953110))
      {
        d -= 4.0;
      }
    }
  }

  // 打脸龙系专属特征：打脸连击链 / 弃牌保护核心终结卡与波菈莱弃跳 / 吉尔沃超进化与防空费
  if cfg.face_dragon_plan && foe.health > 0 && me.health > 0 {
    if cfg.face_dragon_chain_w != 0.0 && s.turn >= 2 && me.attacked_leader_this_turn {
      d -= cfg.face_dragon_chain_w * (1.0 + 0.3 * (root.fd_chain_cards0.min(3) as f64));
    }
    if cfg.face_dragon_discard_guard_w != 0.0 && root.fd_finisher_hand0 > 0 {
      let played_finishers = path
        .iter()
        .filter(|a| {
          a.action_type == "PLAY_CARD" && matches!(a.cid_num(), 11044120 | 10944110 | 10644110)
        })
        .count();
      let hand_finishers_now = me
        .hand_slice()
        .iter()
        .filter(|c| matches!(c.cid_num(), 11044120 | 10944110 | 10644110))
        .count();
      let lost = root
        .fd_finisher_hand0
        .saturating_sub(played_finishers + hand_finishers_now);
      if lost > 0 {
        d += cfg.face_dragon_discard_guard_w * (lost as f64);
      }
    }
    let played_borale = path
      .iter()
      .filter(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10644120)
      .count();
    let borale_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.cid_num() == 10644120)
      .count();
    if borale_now > root.fd_borale_board0 + played_borale {
      d -= 8.0;
    }
    if cfg.face_dragon_core_evo_w != 0.0 {
      let super_gilva_now = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 11044120)
        .count();
      if super_gilva_now > root.fd_super_gilva0 {
        d -= cfg.face_dragon_core_evo_w;
      }
    }
    if (1..=4).contains(&s.turn)
      && me.resource >= 2
      && me.hand_slice().iter().any(|c| c.cost <= me.resource)
    {
      d += 6.0;
    }
  }

  // 节奏妖专属特征：1费场数联动 / 蒂亚伊芙 / 诺榭留格与SEVO / 曲千代连击3 / 倒吊人&陷阱师护栏 / 晚拍世界 / 白板EP惩罚 / 魅禄补妖精
  if cfg.tempo_elf_plan && foe.health > 0 && me.health > 0 {
    const TEMPO_CORE_IDS: [u32; 7] = [
      11014110, 10814110, 10814120, 10914110, 11012310, 10514120, 11013310,
    ];
    let hand_list = me.hand_slice();
    let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
    let safe = foe_atk_now < me.health;
    let act_cid = |a: &Action| -> u32 {
      a.card_idx
        .and_then(|i| reg.cards.get(i as usize))
        .map_or_else(|| a.cid_num(), |sc| sc.id)
    };

    let ally_bodies = me.board.iter().filter(|u| u.health > 0).count();
    let ally_amulets = me
      .amulets
      .iter()
      .filter(|a| !a.destroyed && !a.expired)
      .count();
    let slots_now = ally_bodies + ally_amulets;
    let one_cost_board_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.original_cost == 1)
      .count()
      + me
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && a.original_cost == 1)
        .count();

    let mut played_core = [0_usize; 7];
    let mut played_eve = 0_usize;
    let mut played_world = 0_usize;
    let mut played_tia = false;
    let mut played_noshe = false;
    let mut played_hanged = false;
    let mut played_mouse_or_interr = false;
    let mut played_trapper_or_moelle = false;
    let mut played_miruku_m0 = false;
    let mut played_payoff_before_1c = false;
    let mut seen_payoff_needing_1c = false;
    let mut sim_1c_on_board = root.tempo_one_cost_board0;
    let mut combo_sim = root.tempo_combo0;
    let mut qu_raw_lt3 = 0_usize;
    let mut qu_aoe_ge3 = 0_usize;
    let foe_bodies_now = foe.board.iter().filter(|u| u.health > 0).count();
    let foe_wide_scene = foe_bodies_now >= 2 || root.foe_board_count0 >= 2;

    for a in path {
      if a.action_type != "PLAY_CARD" {
        continue;
      }
      let cid = act_cid(a);
      combo_sim += 1;
      for (i, &kid) in TEMPO_CORE_IDS.iter().enumerate() {
        if cid == kid {
          played_core[i] += 1;
        }
      }
      match cid {
        90014110 => played_eve += 1,
        10503210 => {
          played_world += 1;
          if seen_payoff_needing_1c {
            played_payoff_before_1c = true;
          }
          sim_1c_on_board += 1;
        }
        10814120 => played_tia = true,
        11014110 => played_noshe = true,
        10514110 => played_hanged = true,
        10711120 | 10811130 => {
          played_trapper_or_moelle = true;
          if seen_payoff_needing_1c {
            played_payoff_before_1c = true;
          }
          sim_1c_on_board += 1;
        }
        10514120 if a.mode_index == Some(0) => played_miruku_m0 = true,
        10914110 => {
          if combo_sim >= 3 {
            qu_aoe_ge3 += 1;
          } else if foe_wide_scene {
            qu_raw_lt3 += 1;
          }
        }
        11012110 => {
          played_mouse_or_interr = true;
          if sim_1c_on_board < 2 {
            seen_payoff_needing_1c = true;
          }
          sim_1c_on_board += 1;
        }
        11013310 => {
          played_mouse_or_interr = true;
          if sim_1c_on_board < 2 {
            seen_payoff_needing_1c = true;
          }
        }
        11012310 | 11013110 => {
          if seen_payoff_needing_1c {
            played_payoff_before_1c = true;
          }
          sim_1c_on_board += 1;
        }
        _ => {
          let is_1c = a
            .card_idx
            .and_then(|i| reg.cards.get(i as usize))
            .or_else(|| a.card_id.as_deref().and_then(|id| reg.get_by_id(id)))
            .is_some_and(|sc| sc.cost == 1 && !matches!(sc.card_type.as_str(), "spell"));
          if is_1c {
            if seen_payoff_needing_1c {
              played_payoff_before_1c = true;
            }
            sim_1c_on_board += 1;
          }
        }
      }
      combo_sim += combo_bonus_of_idx(a.card_idx, a.card_id.as_deref(), reg);
    }

    // ① 1 费场数联动：严格按打出顺序禁止先打老鼠/审讯再补 1 费（移除无条件回合末 1c>=2 奖励防止老鼠发呆）
    if played_payoff_before_1c {
      d += 10.0;
    }

    // ② 蒂亚产伊芙 & 爆能 4 价值
    let eve_now = hand_list.iter().filter(|c| c.cid_num() == 90014110).count();
    let eve_gained = (eve_now + played_eve).saturating_sub(root.tempo_eve_hand0);
    if eve_gained > 0 {
      d -= 10.0 * (eve_gained as f64);
    } else if played_tia
      && root.pp0 >= 4
      && safe
      && me
        .board
        .iter()
        .any(|u| u.health > 0 && u.cid_num() == 10814120 && u.attack == 2 && !u.evolved)
    {
      d += 10.0;
    }

    // ③ 诺榭留格 & SEVO 优先（仅超进化已解锁回合生效）& 搭档犬进化时机
    let sevo_turn = if s.my_seat == Seat::Second { 6 } else { 7 };
    let sevo_noshe_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 11014110)
      .count();
    let new_sevo_noshe = sevo_noshe_now > root.tempo_sevo_noshe0;
    let used_sep = me.sep_remaining < root.super_ep0;
    if played_noshe {
      if new_sevo_noshe {
        d -= 14.0;
      } else if safe
        && s.turn >= sevo_turn
        && root.super_ep0 > 0
        && (me.sep_remaining > 0 || used_sep)
      {
        d += 14.0;
      }
    }
    if s.turn >= sevo_turn - 1
      && hand_list.iter().any(|c| c.cid_num() == 11014110)
      && slots_now >= 4
    {
      d += if slots_now >= 5 { 10.0 } else { 6.0 };
    }
    let evo_dog_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.evolved && u.cid_num() == 11013110)
      .count();
    if evo_dog_now > root.tempo_evo_dog0 {
      if one_cost_board_now >= 2 {
        d -= 8.0;
      } else if safe {
        d += 8.0;
      }
    }

    // ④ 曲千代连击 3 门控
    if qu_aoe_ge3 > 0 {
      d -= 8.0 * (qu_aoe_ge3 as f64);
    }
    if qu_raw_lt3 > 0 && (safe || foe_bodies_now >= 2) {
      d += 14.0 * (qu_raw_lt3 as f64);
    }

    // ⑤ 倒吊人进化弃核心 & 陷阱师/莫埃尔洗回核心护栏
    let mut lost_core = 0_usize;
    for (i, &kid) in TEMPO_CORE_IDS.iter().enumerate() {
      let now_cnt = hand_list.iter().filter(|c| c.cid_num() == kid).count();
      let lost_i = root.tempo_core_hand_counts0[i]
        .saturating_sub(played_core[i] + now_cnt);
      lost_core += lost_i;
    }
    let evo_hanged_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && u.evolved && u.cid_num() == 10514110)
      .count();
    if evo_hanged_now > root.tempo_evo_hanged0 {
      if lost_core > 0 {
        d += 18.0 * (lost_core as f64);
      }
      if root.hand >= 4 {
        d += 16.0;
      }
    } else if played_trapper_or_moelle && lost_core > 0 {
      d += 14.0 * (lost_core as f64);
    }

    // ⑥ 大游戏世界 T5+ 温和抑制（豁免协助曲千代 c3 / 老鼠&审讯 / 搭档犬 / 余费空过场景）
    if played_world > 0 && s.turn >= 5 {
      let world_now = me
        .amulets
        .iter()
        .filter(|a| !a.destroyed && !a.expired && a.cid_num() == 10503210)
        .count();
      let world_synergy = qu_aoe_ge3 > 0
        || played_mouse_or_interr
        || played_hanged
        || evo_dog_now > root.tempo_evo_dog0
        || me.resource >= 2;
      if !world_synergy && world_now > root.tempo_world_board0 {
        d += if slots_now >= 4 { 8.0 } else { 4.0 };
      }
    }

    // ⑦ 1 费白板乱交 EP / SEP 罚分（疾驰老鼠不罚，保护进化点给核心与疾驰终结）
    let trash_evo_now = me
      .board
      .iter()
      .filter(|u| u.health > 0 && (u.evolved || u.super_evolved) && is_tempo_trash_evo_unit(u))
      .count();
    if safe && trash_evo_now > root.tempo_trash_evo0 {
      let used_sep_on_trash = used_sep
        && me
          .board
          .iter()
          .any(|u| u.health > 0 && u.super_evolved && is_tempo_trash_evo_unit(u));
      d += if used_sep_on_trash { 14.0 } else { 8.0 };
    }

    // ⑧ 魅禄低手牌补 2 妖精
    if played_miruku_m0 && root.hand <= 5 {
      d -= 6.0;
    }
  }

  // ③ 过牌 / ㉗ 余费抽牌 / ㉘ 先抽牌
  if (ag & AG_DRAW) != 0 {
    if cfg.draw_w != 0.0 || cfg.draw_low_w != 0.0 {
      let hand_now = me.hand.as_ref().map_or(0, |h| h.len() as i32);
      let root_hand = root.hand as i32;
      // ④ 被压场时「补牌」的边际价值必须压下来：手牌 7 时再 +4 张不如用 6/6 换掉
      // 对面的 4/5 剑王（Game 1 T9 就是这么输的）。敌方场攻 ≥ 4 时把低手牌阈值
      // 从 `lowHand`（连击妖档位 7）压到 5，多出来的两张按「过牌罚分」计价。
      const DRAW_PRESSURE_FOE_ATK: i32 = 4;
      const DRAW_LOW_HAND_CAP: i32 = 5;
      let low_hand_eff = if cfg.low_hand > 0
        && cached_foe_atk(&mut foe_atk_cache, foe) >= DRAW_PRESSURE_FOE_ATK
      {
        cfg.low_hand.min(DRAW_LOW_HAND_CAP)
      } else {
        cfg.low_hand
      };
      let hand_gain = (hand_now - root_hand).max(0);
      let drawn = if deck_cut_total > 0 {
        deck_cut_total
      } else {
        hand_gain
      };
      if drawn > 0 {
        let low_cap = if cfg.draw_low_w != 0.0 && low_hand_eff > 0 {
          if hand_now < low_hand_eff {
            drawn
          } else if root_hand < low_hand_eff {
            drawn.min((low_hand_eff - root_hand).max(1))
          } else {
            0
          }
        } else {
          0
        };
        if low_cap > 0 {
          d -= cfg.draw_low_w * (low_cap as f64);
        }
        let high_raw = if has_deck_for_draw {
          (deck_cut_total - low_cap).max(0)
        } else {
          (drawn - low_cap).max(0)
        };
        if high_raw > 0 && cfg.draw_w != 0.0 {
          let exempt_on = cfg.engine_draw_exempt != 0.0;
          let cap_per_fire = if cfg.draw_cap != 0.0 { cfg.draw_cap } else { 2.0 };
          let engine_drawn = if exempt_on {
            (high_raw as f64).min((get_gate_fire(&mut gate_fire_cache) as f64) * cap_per_fire)
          } else {
            0.0
          };
          d += cfg.draw_w * ((high_raw as f64) - engine_drawn).max(0.0);
        }
      }
    }

    // ㉝ 「神域的物证」`90001210`：1 费启动抽 1 + 自我消灭。它的补牌**不缩牌库**
    // （`deckCutTotal` 恒 0、净增手牌 = 0），③ 的低手牌档奖励完全看不见它 ⇒
    // 手牌不足时手里压着它等于白压一张。按张数给「本回合用掉」的奖励。
    if cfg.evidence_hold_penalty != 0.0 {
      let hand_now = me.hand.as_ref().map_or(0, |h| h.len() as i32);
      let low_hand_eff = if cfg.low_hand > 0
        && cached_foe_atk(&mut foe_atk_cache, foe) >= 4
      {
        cfg.low_hand.min(5)
      } else {
        cfg.low_hand
      };
      if cfg.low_hand > 0 && hand_now < low_hand_eff {
        let n = me
          .hand_slice()
          .iter()
          .filter(|c| c.cid_num() == 90001210)
          .count();
        if n > 0 {
          d -= cfg.evidence_hold_penalty * (n as f64);
        }
      }
    }

    // ㉗ 余费抽牌信息期权
    if cfg.draw_option_w != 0.0 && deck_cut_total > 0 {
      let rem_pp = me.resource.max(0);
      let hand_now = me.hand.as_ref().map_or(0, |h| h.len());
      if rem_pp > 0 && hand_now < 9 {
        d -= cfg.draw_option_w * (deck_cut_total.min(2) as f64) * (rem_pp.min(3) as f64);
      }
    }

    // ㉝-b 通用防爆牌罚分（含次回合自然抽）
    if cfg.overdraw_w != 0.0 && foe.health > 0 {
      let hand_now = me.hand.as_ref().map_or(0, |h| h.len() as i32);
      let est_hand = hand_now + deck_cut_total;
      let overdraw_now = (est_hand - 9).max(0);
      let overdraw_next = (est_hand.min(9) + 1 - 9).max(0);
      if overdraw_now > 0 {
        d += cfg.overdraw_w * (overdraw_now as f64);
      }
      if overdraw_next > 0 {
        d += cfg.overdraw_w * 0.45 * (overdraw_next as f64);
      }
    }

    // ㉘ 先抽牌期权偏置
    if cfg.draw_first_w != 0.0 && deck_cut_total > 0 && path.len() >= 2 {
      let mut first_draw_idx: Option<usize> = None;
      for (pi, pa) in path.iter().enumerate() {
        if pa.action_type != "PLAY_CARD" && pa.action_type != "ACTIVATE" {
          continue;
        }
        let draws_on_step = pa
          .card_idx
          .and_then(|i| reg.cards.get(i as usize))
          .or_else(|| pa.card_id.as_deref().and_then(|cid| reg.get_by_id(cid)))
          .is_some_and(|sc| {
            if pa.action_type == "PLAY_CARD" {
              sc.on_play_has_draw
            } else {
              sc.on_activate_has_draw
            }
          });
        if draws_on_step {
          first_draw_idx = Some(pi);
          break;
        }
      }
      if first_draw_idx == Some(0) {
        d -= cfg.draw_first_w;
      } else if first_draw_idx == Some(1) && path[0].action_type == "USE_EXTRA_PP" {
        d -= cfg.draw_first_w * 0.85;
      }
    }
  }

  // ㉛ 迷歌侦探纹章 + ㉚ 拉拉土法缺核断资源态
  if (ag & AG_LALA_FREE) != 0 {
    if cfg.free_activate_w != 0.0 && !path.is_empty() {
      let has_detective_end = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("迷歌侦探"));
      if has_detective_end {
        let had_detective_start = root.emblem_names.contains("迷歌侦探·诺茵华薇儿");
        let got_free_activate = if had_detective_start {
          path
            .iter()
            .any(|a| a.action_type == "ACTIVATE" || a.action_type == "ACTIVATE_AMULET")
        } else {
          let mut seen_evo = false;
          let mut ok = false;
          for a in path {
            if a.action_type == "EVOLVE" {
              seen_evo = true;
            } else if seen_evo
              && (a.action_type == "ACTIVATE" || a.action_type == "ACTIVATE_AMULET")
            {
              ok = true;
              break;
            }
          }
          ok
        };
        let hand_len_end = me.hand.as_ref().map_or(0, |h| h.len());
        if got_free_activate && !(deck_cut_total > 0 && hand_len_end >= 9) {
          d -= cfg.free_activate_w;
          if deck_cut_total > 0 && hand_len_end < 8 {
            d -= js_round(cfg.free_activate_w * 0.35);
          }
        }
      }
    }

    if (cfg.lala_low_res_draw_w != 0.0 || cfg.lala_detective_emb_w != 0.0)
      && root.lala_low_res_no_core0
    {
      if cfg.lala_low_res_draw_w != 0.0 && deck_cut_total > 0 {
        d -= cfg.lala_low_res_draw_w * (deck_cut_total.min(3) as f64);
      }
      if cfg.lala_detective_emb_w != 0.0 {
        let had_detective = root.emblem_names.contains("迷歌侦探·诺茵华薇儿");
        let has_detective_now = me
          .emblems
          .iter()
          .any(|e| !e.expired && e.name.contains("迷歌侦探"));
        if !had_detective && has_detective_now {
          d -= cfg.lala_detective_emb_w;
        }
      }
    }

    if cfg.lala_t56_push_w != 0.0 && root.lala_ready_t560 {
      let played_lala = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10734110);
      let has_lala_emb_now = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("拉拉安瑟姆"));
      if played_lala && has_lala_emb_now {
        d -= cfg.lala_t56_push_w;
      } else if !played_lala {
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        if foe_atk_now < me.health {
          d += cfg.lala_t56_push_w * 0.7;
        }
      }
    }
  }

  // ⑤ 连击 & ⑧ 连击门槛兑现
  if (ag & AG_COMBO_GATE) != 0 {
    if cfg.combo_w != 0.0 {
      let combo = me.counters.get("combo").copied().unwrap_or(0);
      if combo > 0 {
        d -= cfg.combo_w * (combo as f64);
      }
    }

    if cfg.combo_gate_w != 0.0 {
      let gf = get_gate_fire(&mut gate_fire_cache);
      if gf > 0 {
        d -= cfg.combo_gate_w * (gf as f64);
      }
    }
  }

  // ⑥②⑪⑫ + pre_evo_hold_rush
  if (ag & AG_FACE_KING) != 0 {
    if cfg.rush_keep_w != 0.0 {
      let kept_units: Vec<&Unit> = me
        .board
        .iter()
        .filter(|u| {
          u.health > 0 && u.attack <= 1 && u.keywords.iter().any(|k| is_rush_keyword(k))
        })
        .collect();
      // ⑥ 的盲区：留着 1 攻突进是为了下回合还能换东西，但如果**现在**就能白换掉
      // 对面一只 ≥2 攻的单位（必杀/毁灭突进 1 换 N，或 4/1 这种残血大怪），
      // 「留着」反而是错的方向 —— Game 4 T4 的妖精就是这么被保下来的。
      let has_trade = kept_units.iter().any(|k| {
        let bane = ((k.grants | k.temp_grants) & (grant_flags::BANE | grant_flags::DESTROY)) != 0
          || k
            .keywords
            .iter()
            .any(|kw| matches!(kw.as_str(), "必杀" | "毁灭" | "剧毒"));
        foe.board.iter().any(|f| {
          f.health > 0 && f.attack >= 2 && (bane || k.attack >= f.health)
        })
      });
      if !kept_units.is_empty() && !has_trade {
        d -= cfg.rush_keep_w * (kept_units.len() as f64);
      }
    }

    if cfg.face_w != 0.0 {
      let mut face_eff = cfg.face_w;
      if cfg.face_pre_evo_mul != 1.0 {
        let ft = evo_from_turn(s.my_seat);
        if ft > 0 && s.turn > 0 && s.turn < ft {
          face_eff = cfg.face_w * cfg.face_pre_evo_mul;
        }
      }
      if face_eff != 0.0 {
        let drop = root.foe_hp - board_foe.health;
        if drop > 0 {
          d -= face_eff * (drop as f64);
          if cfg.combo_elf_long_game && !tempo && s.turn >= 4 && board_foe.health > 0 {
            let storm: i32 = path.iter().map(|a| a.fresh_storm_damage).sum();
            d += 0.75 * face_eff * f64::from(storm.min(drop));
          }
        }
      }
    }
    if cfg.near_lethal_bonus != 0.0 && cfg.near_lethal_hp > 0 {
      if board_foe.health > 0 && board_foe.health <= cfg.near_lethal_hp && root.foe_hp > board_foe.health {
        d -= cfg.near_lethal_bonus;
      }
    }

    if cfg.cheap_no_clear_hold_bias != 0.0 {
      if let Some(ids) = cfg.cheap_no_clear_cards.as_ref().filter(|v| !v.is_empty()) {
        let cheap_plays = path
          .iter()
          .filter(|a| {
            a.action_type == "PLAY_CARD"
              && { let id = a.cid_num(); id != 0 && ids.contains(&id) }
          })
          .count();
        if cheap_plays > 0
          && (root.foe_top_threat as f64) <= cfg.cheap_no_clear_threat_max
          && deck_cut_total == 0
        {
          d -= cfg.cheap_no_clear_hold_bias * (cheap_plays as f64);
        }
      }
    }

    if cfg.king_play_w != 0.0 && root.king_ready {
      if let Some(ids) = cfg.king_play_cards.as_ref().filter(|v| !v.is_empty()) {
        let played = path.iter().any(|a| {
          a.action_type == "PLAY_CARD"
            && { let id = a.cid_num(); id != 0 && ids.contains(&id) }
        });
        if !played {
          d += cfg.king_play_w;
        }
      }
    }

    if cfg.pre_evo_hold_rush_w != 0.0 {
      let evo_turn = evo_from_turn(s.my_seat);
      if s.turn > 0 && s.turn < evo_turn {
        let has_guard = me.board.iter().any(|u| {
          u.health > 0
            && (((u.grants | u.temp_grants) & grant_flags::GUARD) != 0
              || u.keywords.iter().any(|k| k == "守护"))
        });
        let my_atk: i32 = me.board.iter().filter(|u| u.health > 0).map(|u| u.attack).sum();
        let foe_atk = cached_foe_atk(&mut foe_atk_cache, foe);
        let foe_max_atk: i32 = foe
          .board
          .iter()
          .filter(|u| u.health > 0)
          .map(|u| u.attack)
          .fold(0, i32::max);
        if (has_guard || my_atk >= foe_atk) && foe_max_atk <= 3 {
          let rush_held = me
            .hand_slice()
            .iter()
            .filter(|c| c.cid_num() == 10732110)
            .count();
          if rush_held > 0 {
            d -= cfg.pre_evo_hold_rush_w * (rush_held.min(2) as f64);
          }
        }
      }
    }
  }

  // ⑯ 进化前 1 回合手握安娜提玛保留 <=1 费弹药
  if (ag & AG_ANA) != 0 && cfg.ana_hold_cheap_w != 0.0 {
    let evo_turn = evo_from_turn(s.my_seat);
    if s.turn > 0 && evo_turn > 1 && s.turn == evo_turn - 1 {
      let hand_list = me.hand_slice();
      if hand_list.iter().any(|c| c.card_id.as_ref() == cfg.ana_card_id) {
        let has_cheap = hand_list
          .iter()
          .any(|c| c.card_id.as_ref() != cfg.ana_card_id && c.cost <= 1);
        if has_cheap {
          d -= cfg.ana_hold_cheap_w;
        }
      }
    }
  }

  // ⑰ 纹章防过冲省弹药
  if (ag & AG_COMBO_GATE) != 0 && cfg.emblem_over_combo_w != 0.0 && !path.is_empty() {
    let end_combo = me.counters.get("combo").copied().unwrap_or(0);
    if end_combo > 3 {
      let has_active_emblem = me
        .emblems
        .iter()
        .any(|e| !e.expired && emblem_combo_gate_of(e, reg).unwrap_or(0) > 0);
      let has_ana_now = me
        .hand_slice()
        .iter()
        .any(|c| c.card_id.as_ref() == cfg.ana_card_id)
        || root.ana_in_hand;
      let not_near_lethal = !(cfg.near_lethal_hp > 0 && foe.health > 0 && foe.health <= cfg.near_lethal_hp);
      let no_big_threat = root.big == 0;
      let played_elegant = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10513310);
      if (has_active_emblem || has_ana_now)
        && not_near_lethal
        && no_big_threat
        && !played_elegant
        && get_gate_fire(&mut gate_fire_cache) <= 1
      {
        let ammo_played = path
          .iter()
          .filter(|a| {
            a.action_type == "PLAY_CARD"
              && is_over_combo_ammo_id(a.cid_num())
          })
          .count() as i32;
        let excess = ammo_played.min(end_combo - 3);
        if excess > 0 {
          d += cfg.emblem_over_combo_w * (excess as f64);
        }
      }
    }
  }

  // ⑱⑲⑳ + sweet_chain (土法分组)
  if (ag & AG_EARTH_WITCH) != 0 {
    if cfg.sweet_chain_w != 0.0 {
      let mut n_sweet = 0_usize;
      let mut n_masterpiece = 0_usize;
      let mut lala_in_path = false;
      let mut sevo_masterpiece = false;
      for a in path {
        if a.action_type == "PLAY_CARD" {
          match a.cid_num() {
            10733110 => n_sweet += 1,
            10734120 => n_masterpiece += 1,
            10734110 => lala_in_path = true,
            _ => {}
          }
        } else if is_super_action(a) && n_masterpiece > 0 {
          sevo_masterpiece = true;
        }
      }
      let n_chain = n_sweet + n_masterpiece;
      if n_chain > 0 {
        let after_lala_window = s.turn >= if s.my_seat == Seat::Second { 8 } else { 9 };
        let has_emb = me
          .emblems
          .iter()
          .any(|e| !e.expired && e.name.contains("拉拉安瑟姆"));
        let has_lala_on_board = me
          .board
          .iter()
          .any(|u| u.health > 0 && u.cid_num() == 10734110);
        if has_emb || lala_in_path || has_lala_on_board || after_lala_window || n_masterpiece > 0 {
          let mut bonus = cfg.sweet_chain_w * (n_chain.min(3) as f64)
            + if n_chain >= 2 {
              js_round(cfg.sweet_chain_w * 0.6)
            } else {
              0.0
            };
          if n_masterpiece > 0 {
            bonus += js_round(cfg.sweet_chain_w * 0.5) * (n_masterpiece as f64);
          }
          if sevo_masterpiece
            && me
              .board
              .iter()
              .any(|u| u.health > 0 && u.cid_num() == 10734120 && u.super_evolved)
          {
            bonus += js_round(cfg.sweet_chain_w * 0.9);
          }
          d -= bonus;
        }
      }
    }

    if cfg.waste_spell_w != 0.0 && !path.is_empty() {
      let max_hp0 = if me.max_health != 0 { me.max_health } else { 20 };
      let has_boost_payoff = me
        .hand_slice()
        .iter()
        .any(|c| is_earth_boost_payoff_id(c.cid_num()));
      let has_tico_emblem = me
        .emblems
        .iter()
        .any(|e| !e.expired && e.name.contains("琪可"));
      for a in path {
        if a.action_type != "PLAY_CARD" {
          continue;
        }
        match a.cid_num() {
          90031310 => {
            if root.foe_top_threat == 0 && !has_tico_emblem {
              d += if has_boost_payoff {
                js_round(cfg.waste_spell_w * 0.35)
              } else {
                cfg.waste_spell_w
              };
            }
          }
          10131320 | 10831310 => {
            if root.foe_top_threat == 0 {
              d += cfg.waste_spell_w;
            }
          }
          10832310 => {
            if root.my_hp0 >= max_hp0 && !has_boost_payoff {
              d += cfg.waste_spell_w;
            }
          }
          _ => {}
        }
      }
    }

    if cfg.sigil_reserve_w != 0.0 || cfg.sigil_soft_cap_w != 0.0 {
      let sigils: i32 = crate::core::dynamic::earth_sigil_total(me, ruleset.earth_sigil_keyword());
      if cfg.sigil_reserve_w != 0.0 && s.turn >= 4 {
        let hand_list = me.hand_slice();
        let has_lala = hand_list.iter().any(|c| c.cid_num() == 10734110);
        let has_consumer = has_lala
          || hand_list
            .iter()
            .any(|c| is_earth_consumer_id(c.cid_num()));
        if has_lala && sigils < 2 {
          d += cfg.sigil_reserve_w;
        } else if has_consumer && sigils == 0 {
          d += cfg.sigil_reserve_w;
        }
      }
      if cfg.sigil_soft_cap_w != 0.0 && sigils > 12 {
        d += cfg.sigil_soft_cap_w * ((sigils - 12) as f64);
      }
    }

    if cfg.activate_order_w != 0.0 && path.len() >= 2 {
      let mut seen_act = false;
      for a in path {
        if a.action_type == "ACTIVATE" {
          seen_act = true;
        } else if seen_act
          && a.action_type == "PLAY_CARD"
          && is_activate_beneficiary_id(a.cid_num())
        {
          d += cfg.activate_order_w;
        }
      }
    }

    if cfg.chimera_order_w != 0.0 && path.len() >= 2 {
      let mut seen_chimera = false;
      for a in path {
        if a.action_type == "PLAY_CARD" && a.cid_num() == 11034120 {
          seen_chimera = true;
        } else if seen_chimera {
          let is_sigil_act = (a.action_type == "ACTIVATE" || a.action_type == "ACTIVATE_AMULET")
            && matches!(a.cid_num(), 10031210 | 90031210);
          let is_sigil_play = a.action_type == "PLAY_CARD"
            && (is_sigil_gen_play_id(a.cid_num())
              || a.cid_num() == 10031210
              || (a.cid_num() == 10732310 && a.mode_index == Some(0))
              || (a.cid_num() == 11031120 && a.mode_index == Some(1)));
          if is_sigil_act || is_sigil_play {
            d += cfg.chimera_order_w;
          }
        }
      }
    }

    if cfg.chimera_sigil_gate_w != 0.0 && !path.is_empty() && foe.health > 0 {
      let played_chimera = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 11034120);
      if played_chimera && root.sigils0 < 8 && root.my_hp0 >= 10 && root.hand >= 3 {
        d += cfg.chimera_sigil_gate_w * ((8 - root.sigils0).min(5) as f64) * 0.25;
      }
    }

    if cfg.lala_sigil_ramp_w != 0.0 {
      let has_chimera_hand = me.hand_slice().iter().any(|c| c.cid_num() == 11034120);
      if has_chimera_hand || s.turn >= 5 {
        let sigils1: i32 = crate::core::dynamic::earth_sigil_total(me, ruleset.earth_sigil_keyword());
        let gain = sigils1.min(14) - root.sigils0.min(14);
        if gain > 0 {
          d -= cfg.lala_sigil_ramp_w * (gain as f64) * 0.25;
        }
      }
    }

    if cfg.lala_342_sevo_w != 0.0
      && !path.is_empty()
      && me.sep_remaining < root.super_ep0
      && foe.health > 0
    {
      let sevo_342_now = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.super_evolved && u.cid_num() == 10732110)
        .count();
      let did_sevo_342 = sevo_342_now > root.lala_342_sevo0
        || path
          .iter()
          .any(|a| is_super_action(a) && action_cid_num(a, reg) == 10732110);
      if did_sevo_342 {
        if me.earth_rite_fired > root.earth_rite_fired0 || root.sigils0 >= 2 {
          d -= cfg.lala_342_sevo_w;
        }
      } else if root.lala_has_342_avail0
        && me.health >= 8
        && super_move_has_no_effect(path, me, root, reg)
      {
        d += cfg.lala_342_sevo_w * 0.7;
      }
    }
  }

  // ㉑㉒㉓ + hand_grow (皇家分组)
  if (ag & AG_ROYAL) != 0 {
    if cfg.reserve_super_multi_w != 0.0
      && !path.is_empty()
      && root.has_multi_atk0
      && root.super_ep0 <= 1
    {
      let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
      if foe_atk_now < me.health {
        for a in path {
          if a.action_type == "EVOLVE" && a.super_evolve == Some(true) {
            let has_beltezor = me
              .board
              .iter()
              .any(|u| u.health > 0 && u.cid_num() == 10924120 && u.super_evolved);
            if !has_beltezor && me.sep_remaining == 0 {
              d += cfg.reserve_super_multi_w;
            }
          }
        }
      }
    }

    if cfg.control_heal_w != 0.0 && me.health > root.my_hp0 {
      let diff = (me.health - root.my_hp0) as f64;
      // ㉒-b 满血/高血线时「再回一点」几乎没有价值：Game 0 对手 T3 就是拿一次
      // 回血盖过了清场。血量已经 ≥16 且对面还有场面时，回血收益乘 0.25。
      let heal_mul = if root.my_hp0 >= 16 && cached_foe_atk(&mut foe_atk_cache, foe) >= 2 {
        0.25
      } else {
        1.0
      };
      d -= cfg.control_heal_w * heal_mul * diff;
      if root.my_hp0 <= 12 {
        d -= cfg.control_heal_w * 0.5 * diff;
      }
    }

    if cfg.activate_before_quest_w != 0.0 && path.len() >= 2 {
      let mut seen_quest_before_act = false;
      let mut seen_act = false;
      for a in path {
        if a.action_type == "ACTIVATE" {
          seen_act = true;
        } else if a.action_type == "PLAY_CARD"
          && matches!(a.cid_num(), 11023310 | 11032310)
          && !seen_act
        {
          seen_quest_before_act = true;
        }
      }
      if seen_quest_before_act && seen_act {
        d += cfg.activate_before_quest_w;
      }
    }

    if cfg.hand_grow_w != 0.0 {
      let mut grow1 = 0_i32;
      for hc in me.hand_slice() {
        if is_royal_grow_id(hc.cid_num()) {
          grow1 += hc.attack + hc.health;
        }
      }
      if grow1 > root.hand_grow_sum0 {
        d -= cfg.hand_grow_w * ((grow1 - root.hand_grow_sum0) as f64);
      }
    }
  }

  // ㉔㉖ 兔教分组
  if (ag & AG_RABBIT) != 0 {
    if cfg.rabbit_pressure_w != 0.0 {
      let rabbits = me
        .board
        .iter()
        .filter(|u| u.health > 0 && u.cid_num() == 90061140)
        .count();
      if rabbits > 0 {
        d -= cfg.rabbit_pressure_w * (rabbits as f64);
      }
    }

    if cfg.rabbit_fodder_guard_w != 0.0 && !path.is_empty() && root.high_core_count0 > 0 {
      let played_high = path
        .iter()
        .filter(|a| a.action_type == "PLAY_CARD" && is_rabbit_high_id(a.cid_num()))
        .count();
      let high1 = me
        .hand_slice()
        .iter()
        .filter(|hc| is_rabbit_high_id(hc.cid_num()))
        .count();
      let vanished_high = (root.high_core_count0 as isize) - (played_high as isize) - (high1 as isize);
      if vanished_high > 0 {
        d += cfg.rabbit_fodder_guard_w * (vanished_high as f64);
      }
    }

    if cfg.rabbit_core_guard_w != 0.0 && !path.is_empty() && root.rabbit_extra_core0 > 0 {
      let played_extra = path
        .iter()
        .filter(|a| a.action_type == "PLAY_CARD" && is_rabbit_extra_core_id(a.cid_num()))
        .count();
      let extra1 = me
        .hand_slice()
        .iter()
        .filter(|hc| is_rabbit_extra_core_id(hc.cid_num()))
        .count();
      let vanished_extra =
        (root.rabbit_extra_core0 as isize) - (played_extra as isize) - (extra1 as isize);
      if vanished_extra > 0 {
        d += cfg.rabbit_core_guard_w * (vanished_extra as f64);
      }
    }

    if cfg.rabbit_testimony_mode0_w != 0.0 && !path.is_empty() {
      for a in path {
        if a.action_type == "PLAY_CARD" && a.cid_num() == 11063310 {
          match a.mode_index {
            Some(1) => {
              if (!root.rabbit_has_fodder0 || root.hand <= 5) && foe.health > 4 {
                d += cfg.rabbit_testimony_mode0_w;
              }
            }
            Some(0) => {
              if !root.rabbit_has_testimony_emb0 || !foe.board.is_empty() {
                d -= cfg.rabbit_testimony_mode0_w * 0.6;
              }
            }
            _ => {}
          }
        }
      }
    }

    if cfg.rabbit_plan_w != 0.0 && !path.is_empty() {
      // (a) 11064110 地害三恶·拉碧妲赫特：T6+ 进化拿纹章、超进化延寿倒计数 >= 2
      if !root.rabbit_has_lapis_emb0 {
        if let Some(lapis_emb) = me
          .emblems
          .iter()
          .find(|e| !e.expired && e.name.contains("地害三恶"))
        {
          d -= cfg.rabbit_plan_w * 0.7;
          if lapis_emb.countdown.unwrap_or(0) >= 2 {
            d -= cfg.rabbit_plan_w * 0.4;
          }
        }
      } else {
        // 已有地害三恶纹章且当回合靠超进化延长倒计数
        let sevo_lapis = path.iter().any(|a| is_super_action(a))
          && me
            .board
            .iter()
            .any(|u| u.health > 0 && u.super_evolved && u.cid_num() == 11064110);
        if sevo_lapis {
          d -= cfg.rabbit_plan_w * 0.7;
        }
      }

      // (b) 10864110 飞跃的姐妹：超进化拿纹章
      if !root.rabbit_has_sister_emb0
        && me
          .emblems
          .iter()
          .any(|e| !e.expired && e.name.contains("飞跃的姐妹"))
      {
        d -= cfg.rabbit_plan_w * 0.9;
      }

      // (c) 10564110 思念的《力量》·索菲娜：敌方 2+ 随从或 <=2 血小怪时选 mode 0 自进化清杂
      if root.rabbit_foe_small_or_wide0
        && path
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10564110 && a.mode_index == Some(0))
        && me
          .board
          .iter()
          .any(|u| u.health > 0 && u.cid_num() == 10564110 && u.evolved)
      {
        d -= cfg.rabbit_plan_w * 0.65;
      }

      // (d) 10864120 希望的光彩·莉迪耶尔：残血保命优先 mode 2 回血，且主动进化拿复活纹章
      if root.my_hp0 <= 10
        && root.rabbit_foe_atk0 >= root.my_hp0 - 4
        && foe.health > 3
        && path
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10864120 && a.mode_index == Some(2))
      {
        d -= cfg.rabbit_plan_w * 0.7;
      }
      if !root.rabbit_has_rit_emb0
        && me
          .emblems
          .iter()
          .any(|e| !e.expired && e.name.contains("莉迪耶尔"))
      {
        d -= cfg.rabbit_plan_w * 0.4;
      }
    }
  }

  // ㉘~㊻ 愚者增幅主体分组
  if (ag & AG_FOOL_MAIN) != 0 {
    if cfg.fool_super_evo_w != 0.0 && !path.is_empty() && path.iter().any(is_super_action) {
      let has_super_fool = me
        .board
        .iter()
        .any(|u| u.health > 0 && u.cid_num() == 10534110 && u.super_evolved);
      if has_super_fool && root.fool_added_count0 < 20 {
        d -= if root.fool_added_count0 < 10 {
          cfg.fool_super_evo_w
        } else {
          js_round(cfg.fool_super_evo_w * 0.9)
        };
      }
    }

    if cfg.fool_max_hp_drop_w != 0.0 {
      let foe_max1 = if foe.max_health != 0 { foe.max_health } else { 20 };
      if root.foe_max_hp0 > foe_max1 {
        d -= cfg.fool_max_hp_drop_w * ((root.foe_max_hp0 - foe_max1) as f64);
      }
    }

    if cfg.tatra_hold_w != 0.0 && !path.is_empty() {
      let played_tatra = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10834110);
      let foe_max1 = if foe.max_health != 0 { foe.max_health } else { 20 };
      if played_tatra && foe.health > 0 && foe_max1 > 10 {
        let has_hand_payoff = me
          .hand_slice()
          .iter()
          .any(|c| matches!(c.cid_num(), 90034340 | 90034350));
        let played_payoff = path.iter().any(|a| {
          a.action_type == "PLAY_CARD" && matches!(a.cid_num(), 90034340 | 90034350)
        });
        if !has_hand_payoff && !played_payoff {
          d += cfg.tatra_hold_w;
        }
      }
    }

    if cfg.tico_evo_order_w != 0.0 && path.len() >= 2 {
      let tico_on_board = me
        .board
        .iter()
        .any(|u| u.health > 0 && u.cid_num() == 10833110 && u.evolved);
      if tico_on_board {
        let mut seen_bolt_before_evo = false;
        let mut seen_tico_evo = false;
        for a in path {
          if a.action_type == "EVOLVE" {
            seen_tico_evo = true;
          } else if a.action_type == "PLAY_CARD"
            && a.cid_num() == 90031310
            && !seen_tico_evo
          {
            seen_bolt_before_evo = true;
          }
        }
        if seen_bolt_before_evo && seen_tico_evo {
          d += cfg.tico_evo_order_w;
        }
      }
    }

    if cfg.world_early_w != 0.0 && s.turn >= 1 && s.turn <= 3 {
      let has_world_hand = me
        .hand_slice()
        .iter()
        .any(|c| c.cid_num() == 10503210);
      let has_world_board = me.amulets.iter().any(|a| a.cid_num() == 10503210);
      if has_world_hand && !has_world_board {
        d += cfg.world_early_w;
      }
    }

    if cfg.fool_hold_for_super_w != 0.0 {
      let super_turn = if s.my_seat == Seat::Second { 6 } else { 7 };
      if !root.fool_washed0 && root.fool_in_hand0 > 0 && s.turn >= 1 && s.turn < super_turn {
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        let fool_hand_now = me
          .hand_slice()
          .iter()
          .filter(|c| c.cid_num() == 10534110)
          .count();
        if foe_atk_now < me.health && fool_hand_now == 0 {
          d += cfg.fool_hold_for_super_w;
        }
      }
    }

    if cfg.fool_reserve_super_w != 0.0
      && !path.is_empty()
      && root.fool_added_count0 < 20
      && path.iter().any(is_super_action)
    {
      let has_super_fool = me
        .board
        .iter()
        .any(|u| u.health > 0 && u.cid_num() == 10534110 && u.super_evolved);
      let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
      if !has_super_fool && foe_atk_now < me.health {
        d += if root.fool_in_hand0 > 0 {
          cfg.fool_reserve_super_w * 1.5
        } else {
          cfg.fool_reserve_super_w
        };
      }
    }

    if cfg.tico_evo_bonus_w != 0.0 && !path.is_empty() {
      let used_normal_evo = path.iter().any(|a| {
        a.action_type == "EVOLVE"
          && a.mode.as_deref() != Some("super")
          && a.super_evolve != Some(true)
      });
      if used_normal_evo {
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        let tico_evo_now = me
          .board
          .iter()
          .filter(|u| {
            u.health > 0 && u.cid_num() == 10833110 && u.evolved && !u.super_evolved
          })
          .count();
        let fool_evo_now = me
          .board
          .iter()
          .filter(|u| {
            u.health > 0 && u.cid_num() == 10534110 && u.evolved && !u.super_evolved
          })
          .count();
        if tico_evo_now > root.tico_normal_evolved0 {
          d -= cfg.tico_evo_bonus_w;
        }
        if fool_evo_now > root.fool_normal_evolved0 && foe_atk_now < me.health {
          d += cfg.tico_evo_bonus_w;
        }
      }
    }

    if cfg.fool_rest_gate_w != 0.0 && !path.is_empty() && root.rest_max_sb0 >= 0 && root.hand >= 3
    {
      let played_rest = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10833310);
      if played_rest {
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        if foe_atk_now < me.health {
          let mut sb_gained = 0_i32;
          let mut raw_rest_count = 0_i32;
          for a in path {
            if a.action_type != "PLAY_CARD" {
              continue;
            }
            let cid = a.cid_num();
            if cid == 0 {
              continue;
            }
            if cid == 10833310 {
              if root.rest_max_sb0 + sb_gained < 5 {
                raw_rest_count += 1;
              }
              sb_gained += 1;
            } else if cid == 10832310 {
              sb_gained += 2;
            } else if is_fool_spell_id(cid) {
              sb_gained += 1;
            }
          }
          if raw_rest_count > 0 {
            d += cfg.fool_rest_gate_w * (raw_rest_count as f64);
          }
        }
      }
    }

    if cfg.fool_inherit_hold_w != 0.0 && !path.is_empty() {
      let inherit_plays = path
        .iter()
        .filter(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10803310)
        .count();
      if inherit_plays > 0 {
        let foe_max1 = if foe.max_health != 0 { foe.max_health } else { 20 };
        let dropped_max = root.foe_max_hp0 > foe_max1;
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        if !dropped_max && root.foe_top_threat <= 2 && foe_atk_now * 2 < me.health {
          d += cfg.fool_inherit_hold_w * (inherit_plays as f64);
        }
      }
    }

    if cfg.fool_aro_hold_w != 0.0 && !path.is_empty() && root.foe_top_threat <= 3 {
      let aro_plays = path
        .iter()
        .filter(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10534120)
        .count();
      if aro_plays > 0 {
        let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
        let hand_list = me.hand_slice();
        let hand_now = hand_list.len();
        let aro_left = hand_list.iter().filter(|c| c.cid_num() == 10534120).count();
        if foe_atk_now * 2 < me.health && hand_now <= 7 && aro_left == 0 {
          d += cfg.fool_aro_hold_w * (aro_plays as f64);
        }
      }
    }

    if cfg.fool_big_clear_w != 0.0 && !path.is_empty() {
      let big_clear_plays = path
        .iter()
        .filter(|a| {
          a.action_type == "PLAY_CARD"
            && matches!(a.cid_num(), 10534120 | 10831310 | 10131320 | 90034340)
        })
        .count();
      if big_clear_plays > 0 {
        let foe_big1 = foe
          .board
          .iter()
          .filter(|u| u.health > 0 && (u.attack >= 4 || u.health >= 5))
          .count();
        if root.foe_big_units0 > foe_big1 {
          let cleared_big = root.foe_big_units0 - foe_big1;
          d -= cfg.fool_big_clear_w * (cleared_big.min(big_clear_plays) as f64);
        }
      }
    }
  }

  // ㉟/㊱/㊲/㊵/㊹/㊺ 愚者增幅两阶段控牌节拍
  if (ag & AG_FOOL_PHASE) != 0 {
    let did_super_fool_now = path.iter().any(is_super_action)
      && me
        .board
        .iter()
        .any(|u| u.health > 0 && u.cid_num() == 10534110 && u.super_evolved);
    let washed_effective = root.fool_washed0 || did_super_fool_now;
    let turn_now = s.turn;
    let super_turn = if s.my_seat == Seat::Second { 6 } else { 7 };
    let had_fool_hand = root.fool_in_hand0 > 0;
    let urgent_find_fool = !washed_effective && !had_fool_hand && turn_now >= super_turn;
    let hand_list = me.hand_slice();

    // ㊹ 空过惩罚
    if cfg.fool_pass_penalty_w != 0.0 && turn_now >= 2 {
      let rem_pp_now = me.resource;
      let has_tatra_now = hand_list.iter().any(|c| c.cid_num() == 10834110);
      if root.pp0 >= 2 && root.has_playable0 {
        if path.is_empty() {
          d += cfg.fool_pass_penalty_w;
          if root.foe_board_count0 > 0 || foe.board.iter().any(|u| u.health > 0) {
            d += js_round(cfg.fool_pass_penalty_w * 0.35);
          }
        } else if turn_now >= 3
          && root.pp0 >= 3
          && rem_pp_now >= 3
          && !(washed_effective && rem_pp_now >= 6 && has_tatra_now)
        {
          d += js_round(cfg.fool_pass_penalty_w * 0.12) * ((rem_pp_now - 2).min(4) as f64);
        }
      }
    }

    // ㉟ 洗牌前憋过牌
    if cfg.fool_pre_wash_hold_w != 0.0 && !washed_effective && !urgent_find_fool && !path.is_empty()
    {
      let root_hand0 = root.hand;
      let foe_atk_now = cached_foe_atk(&mut foe_atk_cache, foe);
      let low_pressure = foe_atk_now * 2 < me.health;
      let hold_big =
        low_pressure && root_hand0 <= 7 && (had_fool_hand || (turn_now < super_turn && root_hand0 >= 3));
      if hold_big {
        let has_foe_unit = foe.board.iter().any(|u| u.health > 0) || root.foe_board_count0 > 0;
        let mut rhyme_discount_used = 0_i32;
        let mut full_hold_count = 0_usize;
        let mut half_hold_count = 0_usize;
        for a in path {
          if a.action_type == "PLAY_CARD" {
            let cid = a.cid_num();
            if is_fool_big_draw_id(cid) {
              if cid == 10532120
                && rhyme_discount_used < root.cheap_rhyme0
                && (has_foe_unit || root_hand0 >= 7)
              {
                half_hold_count += 1;
                rhyme_discount_used += 1;
              } else {
                full_hold_count += 1;
              }
            }
          }
        }
        if full_hold_count > 0 {
          d += cfg.fool_pre_wash_hold_w * (full_hold_count as f64);
        }
        if half_hold_count > 0 {
          d += js_round(cfg.fool_pre_wash_hold_w * 0.4) * (half_hold_count as f64);
        }
      }
      if low_pressure {
        let phil_early = path
          .iter()
          .filter(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10932120)
          .count();
        if phil_early > 0 {
          d += js_round(cfg.fool_pre_wash_hold_w * 1.4) * (phil_early as f64);
        }
      }
      if cfg.fool_hold_big_only == 0.0
        && low_pressure
        && had_fool_hand
        && turn_now >= super_turn - 2
        && turn_now < super_turn
        && root_hand0 <= 7
      {
        let mut spent_small_draw = 0_usize;
        for a in path {
          if a.action_type == "ACTIVATE"
            || (a.action_type == "PLAY_CARD" && a.cid_num() == 10031310)
          {
            spent_small_draw += 1;
          }
        }
        if spent_small_draw > 0 {
          d += js_round(cfg.fool_pre_wash_hold_w * 0.55) * (spent_small_draw as f64);
        }
      }
    }

    let hand_now = hand_list.len() as i32;
    let est_hand = hand_now + deck_cut_total;
    let overdraw_now = (est_hand - 9).max(0);
    let safe_draw = (deck_cut_total - overdraw_now).max(0);
    let world_pop_next = me
      .amulets
      .iter()
      .filter(|a| a.cid_num() == 10503210 && a.countdown == Some(1))
      .count() as i32;
    let next_turn_est = est_hand.min(9) + 1 + world_pop_next * 2;
    let overdraw_next = (next_turn_est - 9).max(0);

    // ㊺ 满增幅 0/1 费过牌规划使用奖励
    if cfg.fool_cheap_draw_plan_w != 0.0
      && washed_effective
      && !urgent_find_fool
      && overdraw_now == 0
      && overdraw_next == 0
      && !path.is_empty()
    {
      let mut used = [0_i32; 3];
      let mut cheap_used = 0_usize;
      for a in path {
        if a.action_type != "PLAY_CARD" {
          continue;
        }
        let Some(slot) = cheap_boost_slot(a.cid_num()) else {
          continue;
        };
        let ready_cnt = root.cheap_boost_draw_counts0[slot];
        if used[slot] < ready_cnt {
          used[slot] += 1;
          cheap_used += 1;
        }
      }
      if cheap_used > 0 {
        d -= cfg.fool_cheap_draw_plan_w * (cheap_used as f64);
      }
    }

    // ㊱ 洗牌后猛过牌 + 哲学家洗换 + 斩杀留 6PP + 大游戏世界防浪费 + 满场防卡死
    if cfg.fool_post_wash_draw_w != 0.0 && (washed_effective || urgent_find_fool) {
      let played_phil = path
        .iter()
        .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10932120);
      if urgent_find_fool {
        if deck_cut_total > 0 {
          d -= js_round(cfg.fool_post_wash_draw_w * 0.9) * (deck_cut_total as f64);
        }
        if played_phil && hand_now >= 3 {
          d -= js_round(cfg.fool_post_wash_draw_w * 0.6 * (hand_now.min(6) as f64));
        }
      } else if safe_draw > 0 {
        d -= cfg.fool_post_wash_draw_w * (safe_draw as f64);
      }

      if !urgent_find_fool && played_phil {
        let foe_max1 = if foe.max_health != 0 { foe.max_health } else { 20 };
        let fools_kept = hand_list
          .iter()
          .filter(|c| c.cid_num() == 10534110)
          .count();
        let cheap_big_draw_kept = hand_list
          .iter()
          .filter(|c| {
            let sb = c.counters.get("spellboost").copied().unwrap_or(0);
            match c.cid_num() {
              10833310 => sb >= 5,
              10832110 => sb >= 3,
              10532120 => sb >= 4,
              _ => false,
            }
          })
          .count();
        let tatra_near_kill =
          foe_max1 <= 10 && hand_list.iter().any(|c| c.cid_num() == 10834110);
        if fools_kept > 0 || cheap_big_draw_kept > 0 || tatra_near_kill {
          d += js_round(cfg.fool_post_wash_draw_w * 1.15);
        } else if root.fool_added_count0 >= 20 && hand_now >= 3 {
          d -= js_round(cfg.fool_post_wash_draw_w * 0.52 * (hand_now.min(6) as f64));
        } else if root.fool_added_count0 >= 10 && hand_now >= 4 && me.sep_remaining == 0 {
          d -= js_round(cfg.fool_post_wash_draw_w * 0.35 * (hand_now.min(6) as f64));
        }
      }
    }

    if cfg.fool_post_wash_draw_w != 0.0 && washed_effective {
      let foe_max1 = if foe.max_health != 0 { foe.max_health } else { 20 };
      let rem_pp = me.resource;
      let has_tatra_now = hand_list.iter().any(|c| c.cid_num() == 10834110);
      let in_tatra_window = foe_max1 <= if me.ep_remaining > 0 { 14 } else { 12 };
      if in_tatra_window && has_tatra_now && root.pp0 >= 6 && deck_cut_total > 0 && rem_pp >= 6 {
        d -= js_round(cfg.fool_post_wash_draw_w * 1.15);
      }
      if turn_now >= 8
        && path
          .iter()
          .any(|a| a.action_type == "PLAY_CARD" && a.cid_num() == 10503210)
      {
        let popped_world = deck_cut_total >= 2;
        if !popped_world {
          d += js_round(cfg.fool_post_wash_draw_w * 0.65);
        }
      }
      let my_board_cnt = me.board.iter().filter(|u| u.health > 0).count();
      if my_board_cnt >= 5 && rem_pp >= 1 {
        let blocked_fools = hand_list
          .iter()
          .filter(|c| c.cid_num() == 10534110)
          .count();
        let blocked_tatra = if rem_pp >= 6
          && hand_list.iter().any(|c| c.cid_num() == 10834110)
        {
          1
        } else {
          0
        };
        if blocked_fools > 0 || blocked_tatra > 0 {
          d += js_round(cfg.fool_post_wash_draw_w * 1.1) * ((blocked_fools + blocked_tatra) as f64);
        }
      }
    }

    // ㊵ 爆牌重罚
    if cfg.fool_overdraw_w != 0.0 && !urgent_find_fool {
      if overdraw_now > 0 {
        let mul = if washed_effective { 1.0 } else { 0.90 };
        d += js_round(cfg.fool_overdraw_w * mul) * (overdraw_now as f64);
      }
      if overdraw_next > 0 {
        d += js_round(cfg.fool_overdraw_w * 0.55) * (overdraw_next as f64);
      }
    }

    // ㊲ 同回合顺序锁：先 SEVO(琳库露) 再抽牌
    if cfg.fool_sevo_before_draw_w != 0.0 && did_super_fool_now && path.len() >= 2 {
      let mut seen_sevo = false;
      let mut early_draws = 0_usize;
      for a in path {
        if is_super_action(a) {
          seen_sevo = true;
        } else if !seen_sevo {
          if a.action_type == "ACTIVATE" {
            early_draws += 1;
          } else if a.action_type == "PLAY_CARD"
            && is_fool_any_draw_id(a.cid_num())
          {
            early_draws += 1;
          }
        }
      }
      if early_draws > 0 {
        d += cfg.fool_sevo_before_draw_w * (early_draws as f64);
      }
    }
  }

  if d == 0.0 {
    base_v
  } else {
    base_v - d
  }
}

#[inline]
pub fn foe_board_atk(s: &GameState) -> i32 {
  s.opponent
    .board
    .iter()
    .filter(|u| u.health > 0)
    .map(|u| u.attack)
    .sum()
}
