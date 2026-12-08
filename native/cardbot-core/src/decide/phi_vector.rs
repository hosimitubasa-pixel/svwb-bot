use crate::core::dynamic::effective_cost as effective_cost_dyn;
use crate::core::registry::{parse_value_specs, CardRegistry};
use crate::core::state::{GameState, HandCardInput, PlayerInput, StateInput};
use crate::decide::heuristic::{
  alive_units, board_value_units, boost_hand_value, boost_hand_value_gs, grants_value_mask_fast,
  hand_value, hand_value_gs, sigil_count, sigil_count_gs, EvalOpts, ResolvedKeywords, Weights,
};

pub const PHI_VECTOR_DIM: usize = 36;
pub const PHI_VECTOR_VERSION: u32 = 2;

pub const PHI_VECTOR_NAMES: [&str; PHI_VECTOR_DIM] = [
  // A 段 (7)
  "w.myBoard",
  "w.oppBoard",
  "w.oppHp",
  "w.myHp",
  "w.sigil",
  "w.hand",
  "w.boost",
  // B 段 (14)
  "x.myHp",
  "x.oppHp",
  "x.myBoardAtk",
  "x.myBoardHp",
  "x.oppBoardAtk",
  "x.oppBoardHp",
  "x.myBoardCount",
  "x.oppBoardCount",
  "x.myHandCount",
  "x.oppHandCount",
  "x.myDeckCount",
  "x.oppDeckCount",
  "x.myAmuletCount",
  "x.oppAmuletCount",
  // C 段 (6)
  "x.turn",
  "x.myResource",
  "x.maxResource",
  "x.epRemaining",
  "x.sepRemaining",
  "x.earthRiteFired",
  // D 段 (5)
  "x.mySigil",
  "x.oppSigil",
  "x.keyInHand",
  "x.keyReady",
  "x.terminal",
  // E 段 (4)
  "x.oppMaxHp",
  "x.myEmblemCount",
  "x.handSpellboostSum",
  "x.myBigDrawHeld",
];

pub const IDX_TERMINAL: usize = 31;

/// 对齐 `src/core/dynamic.js` 的 `effectiveCost(card, me, null)`。
pub fn effective_cost(card: &HandCardInput, me: &PlayerInput, reg: &CardRegistry) -> f64 {
  let base = card.cost.unwrap_or(0.0);
  if card.silenced {
    return base;
  }
  let delta = if let Some(eff) = card.effects.as_ref() {
    let specs = parse_value_specs(eff.get("cost"));
    specs.iter().map(|s| s.resolve(me, Some(card))).sum::<f64>()
  } else if let Some(cid) = card.resolved_card_id() {
    if let Some(sc) = reg.get_by_id(cid) {
      sc.cost_mods
        .iter()
        .map(|s| s.resolve(me, Some(card)))
        .sum::<f64>()
    } else {
      0.0
    }
  } else {
    0.0
  };
  (base + delta).max(0.0)
}

/// 严格对齐 `src/decide/phi-vector.js` 的 `phiVector(state, opts)`。
pub fn phi_vector(state: &StateInput, opts: &EvalOpts, reg: &CardRegistry) -> [f32; PHI_VECTOR_DIM] {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let custom_kw = opts.keywords.as_ref();
  let me = &state.me;
  let opp = &state.opponent;

  let mut out = [0.0_f32; PHI_VECTOR_DIM];

  let my_board = alive_units(&me.board);
  let opp_board = alive_units(&opp.board);
  let opp_hp = opp.health.unwrap_or(0.0);
  let my_hp = me.health.unwrap_or(0.0);

  // ---- A 段 ----
  let b_me = board_value_units(my_board.iter().copied(), w, custom_kw);
  let b_opp = board_value_units(opp_board.iter().copied(), w, custom_kw);
  out[0] = (b_me * w.unit_weight) as f32;
  out[1] = (b_opp * w.unit_weight * w.opp_unit_discount) as f32;
  out[2] = (opp_hp * w.face_damage) as f32;
  out[3] = (my_hp * w.self_damage) as f32;

  let sigil_w = if w.sigil_weight.is_finite() { w.sigil_weight } else { 0.0 };
  let my_sigil = sigil_count(me);
  let opp_sigil = sigil_count(opp);
  if sigil_w != 0.0 {
    out[4] = ((my_sigil - opp_sigil * w.opp_unit_discount) * sigil_w) as f32;
  }
  let hand_weight = opts.hand_weight.unwrap_or(w.hand_weight);
  let hand_weight = if hand_weight.is_finite() { hand_weight } else { 0.0 };
  if hand_weight != 0.0 {
    out[5] = (hand_value(me.hand.as_ref(), w) * hand_weight) as f32;
  }
  out[6] = boost_hand_value(me.hand.as_ref(), w, opts, reg) as f32;

  // ---- B 段 ----
  let sum_atk = |list: &[&crate::core::state::UnitInput]| -> f64 {
    list.iter().map(|u| u.attack.unwrap_or(0.0)).sum()
  };
  let sum_hp = |list: &[&crate::core::state::UnitInput]| -> f64 {
    list.iter().map(|u| u.health.unwrap_or(0.0)).sum()
  };

  out[7] = my_hp as f32;
  out[8] = opp_hp as f32;
  out[9] = sum_atk(&my_board) as f32;
  out[10] = sum_hp(&my_board) as f32;
  out[11] = sum_atk(&opp_board) as f32;
  out[12] = sum_hp(&opp_board) as f32;
  out[13] = my_board.len() as f32;
  out[14] = opp_board.len() as f32;

  let my_hand_cnt = me
    .hand_count
    .unwrap_or_else(|| me.hand.as_ref().map_or(0.0, |h| h.len() as f64));
  out[15] = my_hand_cnt as f32;
  out[16] = opp.hand_count.unwrap_or(0.0) as f32;
  out[17] = me.deck_count.unwrap_or(0.0) as f32;
  out[18] = opp.deck_count.unwrap_or(0.0) as f32;
  out[19] = me.amulets.len() as f32;
  out[20] = opp.amulets.len() as f32;

  // ---- C 段 ----
  out[21] = state.turn.unwrap_or(0.0) as f32;
  out[22] = me.resource.unwrap_or(0.0) as f32;
  out[23] = me.max_resource.unwrap_or(0.0) as f32;
  out[24] = me.ep_remaining.unwrap_or(0.0) as f32;
  out[25] = me.sep_remaining.unwrap_or(0.0) as f32;
  out[26] = me.earth_rite_fired.unwrap_or(0.0) as f32;

  // ---- D 段 ----
  out[27] = my_sigil as f32;
  out[28] = opp_sigil as f32;

  if let Some(key_cards) = opts.key_cards.as_ref().filter(|k| !k.is_empty()) {
    let max_res = me.max_resource.unwrap_or(0.0);
    let mut in_hand = 0_i32;
    let mut ready = 0_i32;
    if let Some(hand) = me.hand.as_ref() {
      for c in hand.iter().flatten() {
        let cid = c.resolved_card_id().unwrap_or("");
        if cid.is_empty() || !key_cards.iter().any(|k| k.as_str() == cid) {
          continue;
        }
        in_hand += 1;
        let raw = c.cost.or(c.original_cost).unwrap_or(0.0);
        let pay = effective_cost(c, me, reg);
        let actual = if pay.is_finite() { pay } else { raw };
        if actual <= max_res {
          ready += 1;
        }
      }
    }
    out[29] = in_hand as f32;
    out[30] = ready as f32;
  }

  out[IDX_TERMINAL] = if opp_hp <= 0.0 {
    1.0
  } else if my_hp <= 0.0 {
    -1.0
  } else {
    0.0
  };

  // ---- E 段 ----
  out[32] = opp.max_health.unwrap_or(20.0) as f32;

  let mut emb_val = 0.0_f64;
  for e in me.emblems.iter().flatten() {
    if e.expired {
      continue;
    }
    let name = e.name.as_deref().unwrap_or("");
    emb_val += if name.contains("审讯") { 0.25 } else { 1.0 };
  }
  out[33] = emb_val as f32;

  let mut sb_sum = 0.0_f64;
  let mut big_draw_held = 0_i32;
  if let Some(hand) = me.hand.as_ref() {
    for c in hand.iter().flatten() {
      let sb = c.counters.get("spellboost").copied().unwrap_or(0.0);
      if sb.is_finite() && sb > 0.0 {
        sb_sum += sb;
      }
      if let Some(cid) = c.resolved_card_id() {
        if matches!(
          cid,
          "10833310" | "10832110" | "10532120" | "10531310"
        ) {
          big_draw_held += 1;
        }
      }
    }
  }
  out[34] = sb_sum as f32;
  out[35] = big_draw_held as f32;

  out
}

/// A 段带符号求和，对齐 `phiVectorScore(vec)`。
pub fn phi_vector_score(vec: &[f32; PHI_VECTOR_DIM]) -> f64 {
  (vec[0] as f64) - (vec[1] as f64) - (vec[2] as f64) - (vec[3] as f64)
    + (vec[4] as f64)
    + (vec[5] as f64)
    + (vec[6] as f64)
}

/// 零中转直接读取 `GameState` 的 36 维特征向量，与 `phi_vector` 逐维一致。
pub fn phi_vector_gs_with_ctx(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  reg: &CardRegistry,
) -> ([f32; PHI_VECTOR_DIM], crate::decide::heuristic::PrecomputedEvalValues) {
  let me = &state.me;
  let opp = &state.opponent;

  let mut out = [0.0_f32; PHI_VECTOR_DIM];

  let opp_hp = opp.health as f64;
  let my_hp = me.health as f64;

  // ---- A + B 段合并：双方场面各只扫一遍 ----
  let mut b_me = 0.0_f64;
  let mut my_atk = 0_i32;
  let mut my_hp_sum = 0_i32;
  let mut my_cnt = 0_i32;
  for u in me.board.iter() {
    if u.health > 0 {
      b_me = (b_me + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
        + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
      my_atk += u.attack;
      my_hp_sum += u.health;
      my_cnt += 1;
    }
  }
  let mut b_opp = 0.0_f64;
  let mut opp_atk = 0_i32;
  let mut opp_hp_sum = 0_i32;
  let mut opp_cnt = 0_i32;
  for u in opp.board.iter() {
    if u.health > 0 {
      b_opp = (b_opp + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
        + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
      opp_atk += u.attack;
      opp_hp_sum += u.health;
      opp_cnt += 1;
    }
  }

  out[0] = (b_me * w.unit_weight) as f32;
  out[1] = (b_opp * w.unit_weight * w.opp_unit_discount) as f32;
  out[2] = (opp_hp * w.face_damage) as f32;
  out[3] = (my_hp * w.self_damage) as f32;

  let sigil_w = if w.sigil_weight.is_finite() { w.sigil_weight } else { 0.0 };
  let my_sigil = sigil_count_gs(me);
  let opp_sigil = sigil_count_gs(opp);
  if sigil_w != 0.0 {
    out[4] = ((my_sigil - opp_sigil * w.opp_unit_discount) * sigil_w) as f32;
  }
  let hand_weight = opts.hand_weight.unwrap_or(w.hand_weight);
  let hand_weight = if hand_weight.is_finite() { hand_weight } else { 0.0 };
  let hand_raw = if hand_weight != 0.0 {
    let hr = hand_value_gs(me.hand.as_deref().map(|v| v.as_slice()), w);
    out[5] = (hr * hand_weight) as f32;
    hr
  } else {
    0.0
  };
  let boost_val = boost_hand_value_gs(me.hand.as_deref().map(|v| v.as_slice()), w, opts, reg);
  out[6] = boost_val as f32;

  out[7] = my_hp as f32;
  out[8] = opp_hp as f32;
  out[9] = my_atk as f32;
  out[10] = my_hp_sum as f32;
  out[11] = opp_atk as f32;
  out[12] = opp_hp_sum as f32;
  out[13] = my_cnt as f32;
  out[14] = opp_cnt as f32;

  let my_hand_cnt = me.hand.as_ref().map_or(me.hand_count, |h| h.len() as i32);
  out[15] = my_hand_cnt as f32;
  out[16] = opp.hand_count as f32;
  out[17] = me.deck_count.unwrap_or(0) as f32;
  out[18] = opp.deck_count.unwrap_or(0) as f32;
  out[19] = me.amulets.len() as f32;
  out[20] = opp.amulets.len() as f32;

  // ---- C 段 ----
  out[21] = state.turn as f32;
  out[22] = me.resource as f32;
  out[23] = me.max_resource as f32;
  out[24] = me.ep_remaining as f32;
  out[25] = me.sep_remaining as f32;
  out[26] = me.earth_rite_fired as f32;

  // ---- D 段 ----
  out[27] = my_sigil as f32;
  out[28] = opp_sigil as f32;

  out[IDX_TERMINAL] = if opp_hp <= 0.0 {
    1.0
  } else if my_hp <= 0.0 {
    -1.0
  } else {
    0.0
  };

  // ---- E 段 + 关键牌单次手牌扫描 ----
  out[32] = opp.max_health as f32;

  let mut emb_val = 0.0_f64;
  for e in me.emblems.iter() {
    if e.expired {
      continue;
    }
    emb_val += if e.name.len() >= 6 && e.name.contains("审讯") {
      0.25
    } else {
      1.0
    };
  }
  out[33] = emb_val as f32;

  let mut in_hand = 0_i32;
  let mut ready = 0_i32;
  let mut sb_sum = 0_i32;
  let mut big_draw_held = 0_i32;
  if let Some(hand) = me.hand.as_deref() {
    let key_cards_opt = opts.key_cards.as_ref().filter(|k| !k.is_empty());
    let mut key_nums = [0_u32; 16];
    let mut key_nums_len = 0_usize;
    let mut all_keys_numeric = false;
    if let Some(kc) = key_cards_opt {
      if kc.len() <= 16 {
        all_keys_numeric = true;
        for k in kc {
          if let Ok(n) = k.parse::<u32>() {
            if n != 0 {
              key_nums[key_nums_len] = n;
              key_nums_len += 1;
            } else {
              all_keys_numeric = false;
              break;
            }
          } else {
            all_keys_numeric = false;
            break;
          }
        }
      }
    }
    let max_res = me.max_resource;
    for c in hand {
      let sb = c.counters.get("spellboost").copied().unwrap_or(0);
      if sb > 0 {
        sb_sum += sb;
      }
      let cid_n = c.cid_num();
      if matches!(cid_n, 10833310 | 10832110 | 10532120 | 10531310) {
        big_draw_held += 1;
      }
      if let Some(kc) = key_cards_opt {
        let matched = if all_keys_numeric && cid_n != 0 {
          key_nums[..key_nums_len].contains(&cid_n)
        } else {
          !c.card_id.is_empty() && kc.iter().any(|k| k.as_str() == c.card_id.as_ref())
        };
        if matched {
          in_hand += 1;
          let pay = effective_cost_dyn(c, me, reg);
          if pay <= max_res {
            ready += 1;
          }
        }
      }
    }
  }
  out[29] = in_hand as f32;
  out[30] = ready as f32;
  out[34] = sb_sum as f32;
  out[35] = big_draw_held as f32;

  let pre = crate::decide::heuristic::PrecomputedEvalValues {
    my_board_val: b_me,
    opp_board_val: b_opp,
    my_sigil,
    opp_sigil,
    hand_raw,
    boost_val,
  };
  (out, pre)
}

#[inline]
pub fn phi_vector_gs(state: &GameState, opts: &EvalOpts, reg: &CardRegistry) -> [f32; PHI_VECTOR_DIM] {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());
  phi_vector_gs_with_ctx(state, opts, w, &rk, reg).0
}
