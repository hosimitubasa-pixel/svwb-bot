use crate::core::dynamic::{
  project_unit,
  unit_grants_for,
};
use crate::core::effects::effects_of_card;

use crate::core::registry::{
  CardRegistry, StaticCard,
};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, grant_flags, CardType, ExpireMark, HandCard, PlayerState, Unit, UnitRare,
};
use crate::core::states::{
  attack_policy_of, has_grant,
};
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct StepResult {
  pub ok: bool,
  pub note: Option<&'static str>,
}

impl StepResult {
  #[inline]
  pub fn success() -> Self {
    Self {
      ok: true,
      note: None,
    }
  }

  #[inline]
  pub fn err(note: &'static str) -> Self {
    Self {
      ok: false,
      note: Some(note),
    }
  }
}

#[inline]
pub fn can_hit_leader_unit(u: &Unit) -> bool {
  attack_policy_of(u).leader
    && !(u.summoned_this_turn != Some(false)
      && has_grant(u, grant_flags::RUSH)
      && !has_grant(u, grant_flags::CAN_HIT_LEADER))
}

#[inline]
pub fn spend_attack(unit: &mut Unit) {
  let left = (unit.attacks_left - 1).max(0);
  unit.attacks_left = left;
  unit.has_attacked_this_turn = true;
  unit.can_attack = left > 0;
}

/// 从 `HandCard` 构造仅用于监听器 `entrantMatches` 校验的分离实体（uid 置空避免与场上监听者撞车）。
pub fn detached_unit_from_card(card: &HandCard) -> Unit {
  Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: empty_arc_str(),
      card_id: card.card_id.clone(),
      name: card.name.clone(),
      cls: card.cls.clone(),
      tribe: card.tribe.clone().unwrap_or_default(),
      keywords: card.keywords.clone(),
    }),
    card_id_num: card.card_id_num,
    card_idx: card.card_idx,
    card_type: card.card_type.unwrap_or(CardType::Spell),
    cost: card.cost,
    original_cost: card.original_cost.unwrap_or(card.cost),
    attack: card.attack,
    health: card.health,
    max_health: card.health,
    no_last_words: card.no_last_words,
    ..Unit::default()
  }
}

#[inline]
fn static_card_of_hand<'a>(card: &HandCard, reg: &'a CardRegistry) -> Option<&'a StaticCard> {
  if card.custom_effects.is_some() {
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

pub fn build_unit_from_card(
  card: &HandCard,
  ruleset: &Ruleset,
  reg: &CardRegistry,
  uid: impl Into<Arc<str>>,
  can_act_now: bool,
  player: Option<&PlayerState>,
) -> Unit {
  let sc_opt = static_card_of_hand(card, reg);
  let (atk, raw_hp, x) = if let Some(p) = player {
    if !card.silenced && sc_opt.is_some_and(|sc| !sc.has_dynamic_project) {
      (card.attack, card.health, 0)
    } else {
      project_unit(card, p, reg)
    }
  } else {
    (card.attack, card.health, 0)
  };
  let hp = if raw_hp != 0 { raw_hp } else { 1 };
  let per_turn = card.attack_times.max(1);
  let (expire, vanish_on_leave) = if card.silenced {
    (None, false)
  } else if let Some(sc) = sc_opt {
    if !sc.has_expire {
      (None, sc.vanish_on_leave)
    } else {
      let timing = sc.raw_effects.as_ref().and_then(|e| e.get("selfTiming"));
      let expire = timing
        .and_then(|t| t.get("expire"))
        .and_then(|ev| ev.as_object())
        .map(|em| ExpireMark {
          at: em
            .get("at")
            .and_then(|v| v.as_str())
            .unwrap_or("ownTurnEnd")
            .to_string(),
          mode: if em.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
            "destroy".to_string()
          } else {
            "vanish".to_string()
          },
        });
      (expire, sc.vanish_on_leave)
    }
  } else {
    let timing = effects_of_card(card, reg).and_then(|e| e.get("selfTiming"));
    let expire = timing
      .and_then(|t| t.get("expire"))
      .and_then(|ev| ev.as_object())
      .map(|em| ExpireMark {
        at: em
          .get("at")
          .and_then(|v| v.as_str())
          .unwrap_or("ownTurnEnd")
          .to_string(),
        mode: if em.get("mode").and_then(|v| v.as_str()) == Some("destroy") {
          "destroy".to_string()
        } else {
          "vanish".to_string()
        },
      });
    let vanish_on_leave = timing
      .and_then(|t| t.get("vanishOnLeave"))
      .and_then(|v| v.as_bool())
      == Some(true);
    (expire, vanish_on_leave)
  };
  let marks = unit_grants_for(card, ruleset, player, reg);

  Unit {
    identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
      uid: uid.into(),
      card_id: card.card_id.clone(),
      name: card.name.clone(),
      cls: card.cls.clone(),
      tribe: card.tribe.clone().unwrap_or_default(),
      keywords: card.keywords.clone(),
    }),
    card_id_num: card.card_id_num,
    card_idx: card.card_idx,
    card_type: card.card_type.unwrap_or(CardType::Follower),
    cost: card.cost,
    original_cost: card.original_cost.unwrap_or(card.cost),
    attack: atk,
    health: hp,
    max_health: hp,
    health_defined: true,
    x,
    can_attack: can_act_now,
    summoned_this_turn: Some(true),
    has_attacked_this_turn: false,
    attacks_per_turn: per_turn,
    attacks_left: per_turn,
    grants: marks,
    no_last_words: card.no_last_words,
    evolved: false,
    has_activated_this_turn: false,
    rare: expire.map(|ex| {
      Box::new(UnitRare {
        expire: Some(ex),
        ..UnitRare::default()
      })
    }),
    vanish_on_leave,
    ..Unit::default()
  }
}
