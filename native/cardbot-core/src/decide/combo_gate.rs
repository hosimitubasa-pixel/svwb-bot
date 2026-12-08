use crate::core::registry::CardRegistry;

#[inline]
pub fn combo_need_of(card_id: &str, reg: &CardRegistry, exclude_discount: bool) -> Option<i32> {
  let sc = reg.get_by_id(card_id)?;
  if exclude_discount {
    sc.combo_need
  } else {
    sc.combo_need_raw
  }
}

#[inline]
pub fn combo_need_of_idx(
  card_idx: Option<u16>,
  card_id: Option<&str>,
  reg: &CardRegistry,
  exclude_discount: bool,
) -> Option<i32> {
  let sc = card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| card_id.and_then(|cid| reg.get_by_id(cid)))?;
  if exclude_discount {
    sc.combo_need
  } else {
    sc.combo_need_raw
  }
}

#[inline]
pub fn combo_bonus_of(card_id: &str, reg: &CardRegistry) -> i32 {
  reg.get_by_id(card_id).map_or(0, |sc| sc.combo_bonus)
}

#[inline]
pub fn combo_bonus_of_idx(card_idx: Option<u16>, card_id: Option<&str>, reg: &CardRegistry) -> i32 {
  card_idx
    .and_then(|i| reg.cards.get(i as usize))
    .or_else(|| card_id.and_then(|cid| reg.get_by_id(cid)))
    .map_or(0, |sc| sc.combo_bonus)
}
