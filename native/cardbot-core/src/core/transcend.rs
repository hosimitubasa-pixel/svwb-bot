use crate::core::deck::DeckCard;
use crate::core::dynamic::{gate_passes, GateCtx};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::PlayerState;
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct TranscendSpec<'a> {
  pub timing: &'a str,
  pub cond: Option<&'a Value>,
  pub return_to_hand: bool,
}

#[inline]
pub fn transcend_spec<'a>(card_id: &str, card_idx: Option<u16>, reg: &'a CardRegistry) -> Option<TranscendSpec<'a>> {
  let sc = card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| reg.get_by_id(card_id))?;
  let t = sc.raw_effects.as_ref()?.get("transcend")?.as_object()?;
  let timing = t.get("timing").and_then(|v| v.as_str())?;
  let cond = t.get("cond").filter(|v| !v.is_null());
  let return_to_hand = t.get("returnToHand").and_then(|v| v.as_bool()) == Some(true);
  Some(TranscendSpec {
    timing,
    cond,
    return_to_hand,
  })
}

#[inline]
pub fn transcend_ready(
  card: &DeckCard,
  player: &PlayerState,
  timing: &str,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> bool {
  let Some(spec) = transcend_spec(&card.card_id, card.card_idx, reg) else {
    return false;
  };
  if spec.timing != timing {
    return false;
  }
  if let Some(cond) = spec.cond {
    let gctx = GateCtx {
      ruleset: Some(ruleset),
      reg: Some(reg),
      ..GateCtx::default()
    };
    if !gate_passes(Some(cond), Some(player), None, None, &gctx) {
      return false;
    }
  }
  true
}

#[inline]
pub fn pick_transcend(
  pile: &[DeckCard],
  player: &PlayerState,
  timing: &str,
  ruleset: &Ruleset,
  reg: &CardRegistry,
) -> Option<usize> {
  for (i, c) in pile.iter().enumerate() {
    if transcend_ready(c, player, timing, ruleset, reg) {
      return Some(i);
    }
  }
  None
}
