use crate::core::state::{grant_flags, CardType};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct ExtraPpConfig {
  pub side: String,
  pub total_uses: i32,
  pub refresh_at_own_turn: i32,
  pub grants_resource: i32,
  pub action_type: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EvoSpec {
  pub from_turn_first: i32,
  pub from_turn_second: i32,
  pub atk: i32,
  pub life: i32,
  pub grant_names: Vec<String>,
  pub grants_mask: u32,
}

#[derive(Debug, Clone)]
pub struct ByEffectEvoSpec {
  pub modes: Vec<String>,
  pub requires_target_not_evolved: bool,
}

#[derive(Debug, Clone)]
pub struct EvolutionConfig {
  pub ep_start: i32,
  pub sep_start: i32,
  pub evolve: Option<EvoSpec>,
  pub super_evolve: Option<EvoSpec>,
  pub by_effect: Option<ByEffectEvoSpec>,
}

#[derive(Debug, Clone)]
pub struct CounterInc {
  pub on: String,
  pub card_type: Option<String>,
  pub to_hand: bool,
}

#[derive(Debug, Clone)]
pub struct SigilTemplate {
  pub card_id: String,
  pub name: String,
  pub cost: i32,
  pub keywords: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct CounterMeta {
  pub scope: String,
  pub inc: Option<CounterInc>,
  pub keyword: Option<String>,
  pub sigil: Option<SigilTemplate>,
}

#[derive(Debug, Clone)]
pub struct CounterIncEntry {
  pub name: String,
  pub card_type: Option<String>,
  pub to_hand: bool,
}

#[derive(Debug, Clone)]
pub struct Ruleset {
  pub id: String,
  pub leader_health: i32,
  pub hand_start: usize,
  pub hand_second_extra: usize,
  pub hand_max: usize,
  pub board_max: usize,
  pub emblem_max: usize,
  pub resource_start: i32,
  pub resource_per_turn: i32,
  pub resource_max: i32,
  pub card_types: HashMap<i32, CardType>,
  pub extra_pp: Option<ExtraPpConfig>,
  pub end_turn_action_type: String,
  pub evolution: Option<EvolutionConfig>,
  pub legality_grants: HashMap<String, Vec<String>>,
  pub legality_mask: HashMap<String, u32>,
  pub counters: HashMap<String, CounterMeta>,
  pub play_card_incs: Vec<CounterIncEntry>,
  pub unit_enter_incs: Vec<CounterIncEntry>,
  pub evolve_incs: Vec<CounterIncEntry>,
  pub other_incs: Vec<(String, CounterIncEntry)>,
  pub turn_scope_counters: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawRuleset {
  #[serde(default)]
  id: String,
  #[serde(default)]
  leader: Option<RawLeader>,
  #[serde(default)]
  hand: Option<RawHand>,
  #[serde(default)]
  board: Option<RawBoard>,
  #[serde(default)]
  emblem: Option<RawEmblem>,
  #[serde(default)]
  resource: Option<RawResource>,
  #[serde(default)]
  extra_pp: Option<RawExtraPp>,
  #[serde(default)]
  action_types: HashMap<String, Value>,
  #[serde(default)]
  evolution: Option<Value>,
  #[serde(default)]
  keywords: Option<RawKeywords>,
  #[serde(default)]
  counters: HashMap<String, Value>,
  #[serde(default)]
  card_types: HashMap<String, String>,
}

#[derive(Deserialize)]
struct RawLeader {
  health: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawHand {
  start: Option<usize>,
  second_player_extra: Option<usize>,
  max: Option<usize>,
}

#[derive(Deserialize)]
struct RawBoard {
  max: Option<usize>,
}

#[derive(Deserialize)]
struct RawEmblem {
  max: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawResource {
  start: Option<i32>,
  per_turn: Option<i32>,
  max: Option<i32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawExtraPp {
  side: Option<String>,
  total_uses: Option<i32>,
  refresh_at_own_turn: Option<i32>,
  grants_resource: Option<i32>,
}

#[derive(Deserialize)]
struct RawKeywords {
  #[serde(default)]
  legality: HashMap<String, Value>,
}

fn parse_evo_spec(
  val: Option<&Value>,
  legality_grants: &HashMap<String, Vec<String>>,
) -> Option<EvoSpec> {
  let obj = val?.as_object()?;
  let ft = obj.get("fromTurn").and_then(|x| x.as_object());
  let from_turn_first = ft
    .and_then(|m| m.get("first"))
    .and_then(|v| v.as_i64())
    .unwrap_or(999) as i32;
  let from_turn_second = ft
    .and_then(|m| m.get("second"))
    .and_then(|v| v.as_i64())
    .unwrap_or(999) as i32;
  let atk = obj.get("atk").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
  let life = obj.get("life").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
  let grant_names: Vec<String> = obj
    .get("grants")
    .and_then(|v| v.as_array())
    .map(|arr| {
      arr
        .iter()
        .filter_map(|x| x.as_str().map(|s| s.to_string()))
        .collect()
    })
    .unwrap_or_default();
  let mut grants_mask = 0_u32;
  for kw in &grant_names {
    if let Some(gs) = legality_grants.get(kw) {
      for g in gs {
        grants_mask |= grant_flags::from_name(g);
      }
    } else {
      grants_mask |= grant_flags::from_name(kw);
    }
  }
  Some(EvoSpec {
    from_turn_first,
    from_turn_second,
    atk,
    life,
    grant_names,
    grants_mask,
  })
}

impl Ruleset {
  pub fn load_from_path(path: &Path) -> Result<Self, String> {
    let raw_str = fs::read_to_string(path)
      .map_err(|e| format!("读取 ruleset 失败 {}: {}", path.display(), e))?;
    Self::load_from_str(&raw_str)
  }

  pub fn load_from_str(json_str: &str) -> Result<Self, String> {
    let raw: RawRuleset =
      serde_json::from_str(json_str).map_err(|e| format!("解析 ruleset JSON 失败: {}", e))?;

    let mut legality_grants: HashMap<String, Vec<String>> = HashMap::new();
    let mut legality_mask: HashMap<String, u32> = HashMap::new();
    if let Some(kws) = &raw.keywords {
      for (name, spec) in &kws.legality {
        if name.starts_with('_') {
          continue;
        }
        let Some(obj) = spec.as_object() else {
          continue;
        };
        let Some(g) = obj.get("grants").and_then(|v| v.as_str()) else {
          continue;
        };
        let mut list = vec![g.to_string()];
        let mut mask = grant_flags::from_name(g);
        if obj.get("canHitLeader").and_then(|v| v.as_bool()) == Some(true) {
          list.push("canHitLeader".to_string());
          mask |= grant_flags::CAN_HIT_LEADER;
        }
        legality_grants.insert(name.clone(), list);
        legality_mask.insert(name.clone(), mask);
      }
    }

    let mut extra_pp_action_type = None;
    let mut end_turn_action_type = "END_TURN".to_string();
    for (k, v) in &raw.action_types {
      if k.starts_with('_') {
        continue;
      }
      if let Some(obj) = v.as_object() {
        if obj.get("requiresExtraPp").and_then(|x| x.as_bool()) == Some(true) {
          extra_pp_action_type = Some(k.clone());
        }
        if obj.get("alwaysLegal").and_then(|x| x.as_bool()) == Some(true) {
          end_turn_action_type = k.clone();
        }
      }
    }

    let extra_pp = raw.extra_pp.map(|xp| ExtraPpConfig {
      side: xp.side.unwrap_or_else(|| "second".to_string()),
      total_uses: xp.total_uses.unwrap_or(1).max(1),
      refresh_at_own_turn: xp.refresh_at_own_turn.unwrap_or(6),
      grants_resource: xp.grants_resource.unwrap_or(1).max(1),
      action_type: extra_pp_action_type,
    });

    let evolution = raw.evolution.as_ref().and_then(|evo_val| {
      let obj = evo_val.as_object()?;
      let ep_start = obj.get("epStart").and_then(|v| v.as_i64()).unwrap_or(2) as i32;
      let sep_start = obj.get("sepStart").and_then(|v| v.as_i64()).unwrap_or(2) as i32;
      let evolve = parse_evo_spec(obj.get("evolve"), &legality_grants);
      let super_evolve = parse_evo_spec(obj.get("superEvolve"), &legality_grants);
      let by_effect = obj.get("byEffect").and_then(|be| {
        let m = be.as_object()?;
        let modes = m
          .get("modes")
          .and_then(|v| v.as_array())
          .map(|arr| {
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect()
          })
          .unwrap_or_default();
        let req_not_evo = m
          .get("requiresTargetNotEvolved")
          .and_then(|v| v.as_bool())
          .unwrap_or(true);
        Some(ByEffectEvoSpec {
          modes,
          requires_target_not_evolved: req_not_evo,
        })
      });
      Some(EvolutionConfig {
        ep_start,
        sep_start,
        evolve,
        super_evolve,
        by_effect,
      })
    });

    let mut counters = HashMap::new();
    for (name, val) in &raw.counters {
      if name.starts_with('_') {
        continue;
      }
      let Some(obj) = val.as_object() else {
        continue;
      };
      let scope = obj
        .get("scope")
        .and_then(|v| v.as_str())
        .unwrap_or("game")
        .to_string();
      let inc = obj.get("inc").and_then(|iv| {
        let im = iv.as_object()?;
        let on = im.get("on")?.as_str()?.to_string();
        let card_type = im
          .get("cardType")
          .and_then(|v| v.as_str())
          .map(|s| s.to_string());
        let to_hand = im.get("to").and_then(|v| v.as_str()) == Some("hand");
        Some(CounterInc {
          on,
          card_type,
          to_hand,
        })
      });
      let keyword = obj
        .get("keyword")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
      let sigil = obj.get("sigil").and_then(|sv| {
        let sm = sv.as_object()?;
        let card_id = sm.get("cardId")?.as_str()?.to_string();
        let s_name = sm
          .get("name")
          .and_then(|v| v.as_str())
          .unwrap_or(&card_id)
          .to_string();
        let cost = sm.get("cost").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let keywords = sm
          .get("keywords")
          .and_then(|v| v.as_array())
          .map(|arr| {
            arr
              .iter()
              .filter_map(|x| x.as_str().map(|s| s.to_string()))
              .collect()
          })
          .unwrap_or_default();
        Some(SigilTemplate {
          card_id,
          name: s_name,
          cost,
          keywords,
        })
      });
      counters.insert(
        name.clone(),
        CounterMeta {
          scope,
          inc,
          keyword,
          sigil,
        },
      );
    }

    let mut play_card_incs = Vec::new();
    let mut unit_enter_incs = Vec::new();
    let mut evolve_incs = Vec::new();
    let mut other_incs = Vec::new();
    let mut turn_scope_counters = Vec::new();
    for (name, meta) in &counters {
      if meta.scope == "turn" {
        turn_scope_counters.push(name.clone());
      }
      if let Some(inc) = &meta.inc {
        let entry = CounterIncEntry {
          name: name.clone(),
          card_type: inc.card_type.clone(),
          to_hand: inc.to_hand,
        };
        match inc.on.as_str() {
          "PLAY_CARD" => play_card_incs.push(entry),
          "UNIT_ENTER" => unit_enter_incs.push(entry),
          "EVOLVE" => evolve_incs.push(entry),
          _ => other_incs.push((inc.on.clone(), entry)),
        }
      }
    }

    let mut card_types = HashMap::new();
    for (k, v) in &raw.card_types {
      if let Ok(id) = k.parse::<i32>() {
        if let Some(ct) = CardType::from_str_opt(v) {
          card_types.insert(id, ct);
        }
      }
    }

    let hand_ref = raw.hand.as_ref();
    let res_ref = raw.resource.as_ref();

    Ok(Self {
      id: raw.id,
      leader_health: raw.leader.and_then(|l| l.health).unwrap_or(20),
      hand_start: hand_ref.and_then(|h| h.start).unwrap_or(4),
      hand_second_extra: hand_ref.and_then(|h| h.second_player_extra).unwrap_or(0),
      hand_max: hand_ref.and_then(|h| h.max).unwrap_or(9),
      board_max: raw.board.and_then(|b| b.max).unwrap_or(5),
      emblem_max: raw.emblem.and_then(|e| e.max).unwrap_or(5),
      resource_start: res_ref.and_then(|r| r.start).unwrap_or(0),
      resource_per_turn: res_ref.and_then(|r| r.per_turn).unwrap_or(1),
      resource_max: res_ref.and_then(|r| r.max).unwrap_or(10),
      card_types,
      extra_pp,
      end_turn_action_type,
      evolution,
      legality_grants,
      legality_mask,
      counters,
      play_card_incs,
      unit_enter_incs,
      evolve_incs,
      other_incs,
      turn_scope_counters,
    })
  }

  #[inline]
  pub fn type_by_id(&self, id: i32) -> Option<CardType> {
    self.card_types.get(&id).copied()
  }

  #[inline]
  pub fn grants_mask_of(&self, kw: &str) -> u32 {
    self.legality_mask.get(kw).copied().unwrap_or(0)
  }

  #[inline]
  pub fn grants_of(&self, kw: &str) -> &[String] {
    self
      .legality_grants
      .get(kw)
      .map(|v| v.as_slice())
      .unwrap_or(&[])
  }

  #[inline]
  pub fn earth_sigil_keyword(&self) -> Option<&str> {
    self.counters.get("earthRite")?.keyword.as_deref()
  }

  #[inline]
  pub fn extra_pp_grant(&self) -> i32 {
    self
      .extra_pp
      .as_ref()
      .map_or(1, |xp| xp.grants_resource.max(1))
  }

  #[inline]
  pub fn extra_pp_total(&self) -> i32 {
    self.extra_pp.as_ref().map_or(1, |xp| xp.total_uses.max(1))
  }

  #[inline]
  pub fn extra_pp_action_type(&self) -> Option<&str> {
    self
      .extra_pp
      .as_ref()
      .and_then(|xp| xp.action_type.as_deref())
  }

  #[inline]
  pub fn evolve_from_turn(&self, seat: &str) -> Option<i32> {
    let evo = self.evolution.as_ref()?.evolve.as_ref()?;
    if seat == "second" {
      Some(evo.from_turn_second)
    } else {
      Some(evo.from_turn_first)
    }
  }
}
