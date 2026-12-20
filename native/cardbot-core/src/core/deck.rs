use crate::core::dynamic::{gate_satisfied, GateCtx};
use crate::core::registry::{CardRegistry, StaticCard};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_vec, parse_card_id_num, CardType, HandCard, PlayerState, Unit,
};
use serde_json::Value;
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct DeckCard {
  pub card_id: Arc<str>,
  pub card_id_num: u32,
  pub card_idx: Option<u16>,
  pub name: Arc<str>,
  pub raw_type: String,
  pub type_id: Option<i32>,
  pub cost: i32,
  pub original_cost: Option<i32>,
  pub attack: i32,
  pub health: i32,
  pub attack_times: i32,
  pub cls: Arc<str>,
  pub tribe: Arc<Vec<String>>,
  pub keywords: Arc<Vec<String>>,
  pub text: Arc<str>,
}

impl DeckCard {
  pub fn from_static(sc: &StaticCard) -> Self {
    Self {
      card_id: sc.id_arc.clone(),
      card_id_num: sc.id,
      card_idx: Some(sc.idx),
      name: sc.name_arc.clone(),
      raw_type: sc.card_type.clone(),
      type_id: sc.type_id,
      cost: sc.cost,
      original_cost: None,
      attack: sc.atk,
      health: sc.life,
      attack_times: sc.attack_times.max(1),
      cls: sc.cls_arc.clone(),
      tribe: sc.tribe_arc.clone(),
      keywords: sc.keywords_arc.clone(),
      text: sc.text_arc.clone(),
    }
  }

  #[inline]
  pub fn is_follower(&self, ruleset: &Ruleset) -> bool {
    if let Some(tid) = self.type_id {
      return ruleset.type_by_id(tid) == Some(CardType::Follower);
    }
    self.raw_type == "minion" || self.raw_type == "follower"
  }

  #[inline]
  pub fn is_minion_raw(&self) -> bool {
    self.raw_type == "minion"
  }

  pub fn to_hand_card(&self, ruleset: &Ruleset) -> HandCard {
    let card_type = self
      .type_id
      .and_then(|id| ruleset.type_by_id(id))
      .or_else(|| CardType::from_str_opt(&self.raw_type))
      .unwrap_or(CardType::Spell);
    let orig = self.original_cost.unwrap_or(self.cost);
    HandCard {
      card_id: self.card_id.clone(),
      card_id_num: if self.card_id_num != 0 {
        self.card_id_num
      } else {
        parse_card_id_num(&self.card_id)
      },
      card_idx: self.card_idx,
      name: self.name.clone(),
      cls: self.cls.clone(),
      tribe: Some(self.tribe.clone()),
      card_type: Some(card_type),
      type_id: self.type_id,
      cost: self.cost,
      original_cost: Some(orig),
      temp_cost_base: None,
      attack: self.attack,
      health: self.health,
      attack_times: self.attack_times.max(1),
      text: self.text.clone(),
      keywords: self.keywords.clone(),
      silenced: false,
      no_last_words: false,
      fused: 0,
      fused_this_turn: false,
      fused_kinds: Vec::new(),
      counters: Default::default(),
      custom_effects: None,
    }
  }

  /// 对齐 `mock-game.js` `withHandUpgrades(entry, hc)`：返回牌组时保留手牌改造。
  pub fn with_hand_upgrades(&self, hc: &HandCard) -> Self {
    let mut out = self.clone();
    if hc.attack != self.attack {
      out.attack = hc.attack;
    }
    if hc.health != self.health {
      out.health = hc.health;
    }
    let eff_cost = hc.temp_cost_base.unwrap_or(hc.cost);
    if eff_cost != self.cost {
      out.cost = eff_cost;
    }
    let extra: Vec<String> = hc
      .keywords
      .iter()
      .filter(|k| !self.keywords.iter().any(|b| b == *k))
      .cloned()
      .collect();
    if !extra.is_empty() {
      let mut merged = (*self.keywords).clone();
      merged.extend(extra);
      out.keywords = Arc::new(merged);
    } else if out.keywords.is_empty() {
      out.keywords = empty_arc_vec();
    }
    out
  }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DeckOpsResult {
  pub buffed: i32,
  pub vanished: i32,
  pub deduped: i32,
  pub halved: i32,
}

fn vanish_by_cost(pile: &mut Vec<DeckCard>, op: &Value) -> i32 {
  let want: HashSet<i32> = op
    .get("costs")
    .and_then(|v| v.as_array())
    .map(|arr| {
      arr
        .iter()
        .filter_map(|x| x.as_f64().filter(|f| f.is_finite()).map(|f| f as i32))
        .collect()
    })
    .unwrap_or_default();
  let min_cost = op
    .get("minCost")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite())
    .map(|f| f as i32);
  let max_cost = op
    .get("maxCost")
    .and_then(|v| v.as_f64())
    .filter(|f| f.is_finite())
    .map(|f| f as i32);
  let has_range = min_cost.is_some() || max_cost.is_some();

  let mut vanished = 0_i32;
  let mut i = pile.len();
  while i > 0 {
    i -= 1;
    let cost = pile[i].original_cost.unwrap_or(pile[i].cost);
    let matched = if has_range {
      min_cost.is_none_or(|mn| cost >= mn) && max_cost.is_none_or(|mx| cost <= mx)
    } else {
      want.contains(&cost)
    };
    if matched {
      pile.remove(i);
      vanished += 1;
    }
  }
  vanished
}

fn dedupe_pile(pile: &mut Vec<DeckCard>) -> i32 {
  let mut seen: HashSet<String> = HashSet::new();
  let mut removed = 0_i32;
  let mut i = 0_usize;
  while i < pile.len() {
    let id = pile[i].card_id.as_ref();
    if id.is_empty() {
      i += 1;
      continue;
    }
    if seen.contains(id) {
      pile.remove(i);
      removed += 1;
    } else {
      seen.insert(id.to_string());
      i += 1;
    }
  }
  removed
}

fn half_cost_pile(pile: &mut [DeckCard]) -> i32 {
  let mut halved = 0_i32;
  for card in pile.iter_mut() {
    let cur = card.cost;
    let original = card.original_cost.unwrap_or(cur);
    let next = (cur.div_euclid(2)).max(0);
    card.cost = next;
    card.original_cost = Some(original);
    if next != cur {
      halved += 1;
    }
  }
  halved
}

/// 结算牌库级 op（对齐 `src/core/deck.js` `applyDeckOps`）。
pub fn apply_deck_ops(
  pile: &mut Vec<DeckCard>,
  ops: &[Value],
  ruleset: &Ruleset,
  reg: &CardRegistry,
  self_side: Option<&PlayerState>,
  self_unit: Option<&Unit>,
  foe: Option<&PlayerState>,
  spent: &HashSet<String>,
  hand_cards_own: Option<&[Arc<HandCard>]>,
  hand_cards_foe: Option<&[Arc<HandCard>]>,
  only: Option<&str>,
) -> DeckOpsResult {
  if pile.is_empty() && only != Some("vanishDeck") {
    return DeckOpsResult::default();
  }
  let gctx = GateCtx {
    ruleset: Some(ruleset),
    reg: Some(reg),
    hand_cards_own,
    hand_cards_foe,
    ..GateCtx::default()
  };

  let mut res = DeckOpsResult::default();
  for op in ops {
    let kind = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let keep = if let Some(o) = only {
      kind == o
    } else {
      matches!(
        kind,
        "deckBuff" | "vanishDeck" | "dedupeDeck" | "deckCostHalf"
      )
    };
    if !keep {
      continue;
    }

    let gate = op.get("gate").filter(|g| !g.is_null());
    match kind {
      "deckCostHalf" => {
        if op.get("to").and_then(|v| v.as_str()) != Some("selfDeck") {
          continue;
        }
        if let Some(g) = gate {
          if !gate_satisfied(Some(g), self_side, self_unit, foe, ruleset, spent, &gctx) {
            continue;
          }
        }
        res.halved += half_cost_pile(pile);
      }
      "dedupeDeck" => {
        if op.get("to").and_then(|v| v.as_str()) != Some("selfDeck") {
          continue;
        }
        if let Some(g) = gate {
          if !gate_satisfied(Some(g), self_side, self_unit, foe, ruleset, spent, &gctx) {
            continue;
          }
        }
        res.deduped += dedupe_pile(pile);
      }
      "vanishDeck" => {
        if op.get("to").and_then(|v| v.as_str()) != Some("selfDeck") {
          continue;
        }
        if let Some(g) = gate {
          if !gate_satisfied(Some(g), self_side, self_unit, foe, ruleset, spent, &gctx) {
            continue;
          }
        }
        res.vanished += vanish_by_cost(pile, op);
      }
      "deckBuff" => {
        if op.get("to").and_then(|v| v.as_str()) != Some("selfDeckFollowerAll") {
          continue;
        }
        if let Some(g) = gate {
          if !gate_satisfied(Some(g), self_side, self_unit, foe, ruleset, spent, &gctx) {
            continue;
          }
        }
        let da = op.get("deltaAttack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        let dh = op.get("deltaHealth").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if da == 0 && dh == 0 {
          continue;
        }
        for c in pile.iter_mut() {
          if c.is_follower(ruleset) {
            c.attack += da;
            c.health += dh;
            res.buffed += 1;
          }
        }
      }
      _ => {}
    }
  }
  res
}
