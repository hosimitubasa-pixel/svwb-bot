use crate::core::dynamic::effective_cost as effective_cost_dyn;
use crate::core::registry::{parse_value_specs, value_has_nonempty_key, CardRegistry, StaticCard};
use crate::core::state::{
  Emblem, EmblemInput, GameState, HandCardInput, PlayerInput, Seat, StateInput, UnitInput,
};
use crate::core::states::is_active_guard;
use crate::decide::heuristic::{
  alive_units, board_value_units, boost_hand_value_gs, grants_value_mask_fast,
  hand_value, hand_value_gs, sigil_count, sigil_count_gs, EvalOpts, ResolvedKeywords, Weights,
};

// The canonical feature bank is append-only. The deployed model still takes 93 inputs.
pub const MODEL_INPUTS: usize = 93;
pub const PROFILE_SLOT: usize = 86;
pub const PHI_VECTOR_DIM: usize = 97;
pub const PHI_VECTOR_VERSION: u32 = 7;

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
  // F 段 (8)
  "x.isSecond",
  "x.extraPpAvail",
  "x.extraPpLeft",
  "x.oppEpRemaining",
  "x.oppSepRemaining",
  "x.oppEmblemCount",
  "x.myGuardCount",
  "x.oppGuardCount",
  // G 段 (7): 对手 7 职业 One-Hot（顺序固定，零人工维护）
  "x.oppClsElf",
  "x.oppClsRoyal",
  "x.oppClsWitch",
  "x.oppClsDragon",
  "x.oppClsNightmare",
  "x.oppClsBishop",
  "x.oppClsNemesis",
  // H 段 (9): 全 7 职业原生核心资源与公开状态
  "x.myShadow",
  "x.myCollab",
  "x.myEvolvedTotal",
  "x.myCombo",
  "x.myArtifactTypes",
  "x.myAttackedFace",
  "x.myEvidenceStack",
  "x.myLastWordsCount",
  "x.myStormHandCount",
  // I 段 (6): 全触发点兼容（入场曲/进化/超进/谢幕曲/爆能）手牌与纹章语义桶
  "x.myCheapHandCount",
  "x.myCoreEmblemInHand",
  "x.myEvoEngineInHand",
  "x.mySevoCoreInHand",
  "x.myHighImpactInHand",
  "x.myPermEmblemCount",
  // v5: 66..92, append-only
  "x.myTimedOffense",
  "x.myTimedResources",
  "x.myEventOffense",
  "x.myEventResources",
  "x.myLastWordsOffense",
  "x.myLastWordsResources",
  "x.oppTimedOffense",
  "x.oppEventOffense",
  "x.oppEmblemResources",
  "x.myMaxUnitAtk",
  "x.myMaxUnitHp",
  "x.oppMaxUnitAtk",
  "x.oppMaxUnitHp",
  "x.mySuperEvoOnBoard",
  "x.oppSuperEvoOnBoard",
  "x.myMinAmuletCd",
  "x.oppMinAmuletCd",
  "x.oppAmuletCd1Count",
  "x.myHandStatBuffSum",
  "x.myStormHandAtk",
  "x.myDeckBuffCount",
  "x.myPlayableNextTurnCount",
  "x.oppShadow",
  "x.oppEvolvedTotal",
  "x.oppEvidenceStack",
  "x.oppHiddenLethalProb",
  "x.oppExpectedBurst",
  "x.myFusionKindCount",
  "x.myExperimentEnterCount",
  "x.oppAggression",
  "x.oppSustain",
];

pub fn profile_index(name: &str) -> Option<usize> {
  (MODEL_INPUTS..95).find(|&i| PHI_VECTOR_NAMES[i] == name)
}

pub const IDX_TERMINAL: usize = 31;

#[inline]
fn fill_opp_class_onehot(out: &mut [f32; PHI_VECTOR_DIM], hero_cls: &str) {
  const CLASSES: [&str; 7] = ["精灵", "皇家", "巫师", "龙", "梦魇", "主教", "复仇者"];
  if hero_cls.is_empty() {
    return;
  }
  for (i, cls) in CLASSES.iter().enumerate() {
    if hero_cls.contains(cls) {
      out[44 + i] = 1.0;
    }
  }
}

#[inline]
fn is_perm_emblem_name(name: &str) -> bool {
  !name.is_empty() && !name.contains("审讯")
}

#[inline]
fn perm_emblem_count_inputs(emblems: &[Option<EmblemInput>]) -> i32 {
  let mut cnt = 0_i32;
  for e in emblems.iter().flatten() {
    if e.expired {
      continue;
    }
    let name = e.name.as_deref().unwrap_or("");
    if is_perm_emblem_name(name) {
      cnt += 1;
    }
  }
  cnt
}

#[inline]
fn perm_emblem_count_gs(emblems: &[Emblem]) -> i32 {
  let mut cnt = 0_i32;
  for e in emblems {
    if e.expired {
      continue;
    }
    if is_perm_emblem_name(&e.name) {
      cnt += 1;
    }
  }
  cnt
}

#[inline]
fn lookup_static<'a>(
  card_idx: Option<u16>,
  card_id: Option<&str>,
  reg: &'a CardRegistry,
) -> Option<&'a StaticCard> {
  card_idx
    .and_then(|idx| reg.cards.get(idx as usize))
    .or_else(|| card_id.filter(|s| !s.is_empty()).and_then(|s| reg.get_by_id(s)))
}

#[inline]
fn emblem_score_inputs(emblems: &[Option<EmblemInput>]) -> f64 {
  let mut emb_val = 0.0_f64;
  for e in emblems.iter().flatten() {
    if e.expired {
      continue;
    }
    let name = e.name.as_deref().unwrap_or("");
    emb_val += if name.contains("审讯") { 0.25 } else { 1.0 };
  }
  emb_val
}

#[inline]
fn guard_count_inputs(board: &[&UnitInput]) -> i32 {
  let mut cnt = 0_i32;
  for u in board {
    let has_guard = u.grants.iter().any(|g| g == "guard");
    if has_guard && !u.grants.iter().any(|g| g == "stealth" || g == "ward") {
      cnt += 1;
    }
  }
  cnt
}

#[inline]
fn emblem_score_gs(emblems: &[Emblem]) -> f64 {
  let mut emb_val = 0.0_f64;
  for e in emblems.iter() {
    if e.expired {
      continue;
    }
    emb_val += if e.name.len() >= 6 && e.name.contains("审讯") {
      0.25
    } else {
      1.0
    };
  }
  emb_val
}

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
  let gs=state.to_game_state(reg);
  out[6] = boost_hand_value_gs(&gs.me, w, opts, reg) as f32;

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
  out[33] = emblem_score_inputs(&me.emblems) as f32;

  let mut sb_sum = 0.0_f64;
  let mut big_draw_held = 0_i32;
  let mut storm_hand = 0_i32;
  let mut cheap_hand = 0_i32;
  let mut core_emblem_hand = 0_i32;
  let mut evo_engine_hand = 0_i32;
  let mut sevo_core_hand = 0_i32;
  let mut high_impact_hand = 0_i32;
  let mut evidence_hand = 0_i32;
  if let Some(hand) = me.hand.as_ref() {
    for c in hand.iter().flatten() {
      let sb = c.counters.get("spellboost").copied().unwrap_or(0.0);
      if sb.is_finite() && sb > 0.0 {
        sb_sum += sb;
      }
      let cid_opt = c.resolved_card_id();
      if let Some(cid) = cid_opt {
        if matches!(
          cid,
          "10833310" | "10832110" | "10532120" | "10531310"
        ) {
          big_draw_held += 1;
        }
      }
      let sc = lookup_static(None, cid_opt, reg);
      let raw_cost = c.cost.or(c.original_cost).unwrap_or_else(|| sc.map_or(0.0, |s| s.cost as f64));
      let pay = effective_cost(c, me, reg);
      let actual_cost = if pay.is_finite() { pay } else { raw_cost };
      if actual_cost <= 1.0 {
        cheap_hand += 1;
      }
      if !c.silenced {
        if c.keywords.iter().any(|k| k == "疾驰") || sc.is_some_and(|s| s.has_storm) {
          storm_hand += 1;
        }
        if c.tribe.iter().any(|t| t == "证据")
          || c.keywords.iter().any(|k| k == "证据")
          || sc.is_some_and(|s| s.is_evidence)
        {
          evidence_hand += 1;
        }
        let has_core_emb = sc.map_or_else(
          || {
            raw_cost >= 4.0
              && c.effects.as_ref().is_some_and(|e| value_has_nonempty_key(e, "emblemGain"))
          },
          |s| s.has_core_emblem_gain,
        );
        if has_core_emb {
          core_emblem_hand += 1;
        } else if let Some(s) = sc {
          if s.has_on_evolve {
            evo_engine_hand += 1;
          }
          if s.has_on_super_evolve {
            sevo_core_hand += 1;
          }
          if s.is_high_impact_non_evo {
            high_impact_hand += 1;
          }
        }
      }
    }
  }
  out[34] = sb_sum as f32;
  out[35] = big_draw_held as f32;

  // ---- F 段 ----
  let is_second = state.my_seat.as_deref() == Some("second");
  out[36] = if is_second { 1.0 } else { 0.0 };
  if let Some(xp) = me.extra_pp.as_ref() {
    out[37] = if xp.available { 1.0 } else { 0.0 };
    let total = xp.total.unwrap_or(if is_second { 2.0 } else { 0.0 });
    let uses = xp.uses.unwrap_or(0.0);
    out[38] = if is_second {
      (total - uses).max(0.0) as f32
    } else {
      0.0
    };
  }
  out[39] = opp.ep_remaining.unwrap_or(0.0) as f32;
  out[40] = opp.sep_remaining.unwrap_or(0.0) as f32;
  out[41] = emblem_score_inputs(&opp.emblems) as f32;
  out[42] = guard_count_inputs(&my_board) as f32;
  out[43] = guard_count_inputs(&opp_board) as f32;

  // ---- G 段 (44..50): 对手 7 职业 One-Hot ----
  fill_opp_class_onehot(&mut out, opp.hero_class.as_deref().unwrap_or(""));

  // ---- H 段 (51..59): 全职业原生核心资源与公开状态 ----
  out[51] = me.counters.get("shadow").copied().unwrap_or(0.0) as f32;
  out[52] = me.counters.get("collab").copied().unwrap_or(0.0) as f32;
  out[53] = me.counters.get("evolved").copied().unwrap_or(0.0) as f32;
  out[54] = me.counters.get("combo").copied().unwrap_or(0.0) as f32;
  out[55] = me
    .enter_log
    .values()
    .filter(|tr| tr.iter().any(|t| t == "创造物"))
    .count() as f32;
  out[56] = if me.attacked_leader_this_turn { 1.0 } else { 0.0 };

  let mut evidence_amulet = 0.0_f64;
  let mut last_words_cnt = 0_i32;
  for u in &my_board {
    if !u.silenced && !u.no_last_words {
      let sc = lookup_static(None, u.resolved_card_id(), reg);
      if u.keywords.iter().any(|k| k == "谢幕曲") || sc.is_some_and(|s| s.has_last_words) {
        last_words_cnt += 1;
      }
    }
  }
  for a in me.amulets.iter().flatten() {
    if a.expired || a.destroyed {
      continue;
    }
    let sc = lookup_static(None, a.resolved_card_id(), reg);
    if a.tribe.iter().any(|t| t == "证据") || sc.is_some_and(|s| s.is_evidence) {
      evidence_amulet += a.stack.unwrap_or(1.0).max(1.0);
    }
    if !a.silenced
      && !a.no_last_words
      && (a.keywords.iter().any(|k| k == "谢幕曲") || sc.is_some_and(|s| s.has_last_words))
    {
      last_words_cnt += 1;
    }
  }
  out[57] = (evidence_amulet + evidence_hand as f64) as f32;
  out[58] = last_words_cnt as f32;
  out[59] = storm_hand as f32;

  // ---- I 段 (60..65): 全触发点兼容手牌与纹章语义桶 ----
  out[60] = cheap_hand as f32;
  out[61] = core_emblem_hand as f32;
  out[62] = evo_engine_hand as f32;
  out[63] = sevo_core_hand as f32;
  out[64] = high_impact_hand as f32;
  out[65] = perm_emblem_count_inputs(&me.emblems) as f32;
  if opts.unified_board {
    out[1] = (super::te_leaf::opponent_board_value(&gs.opponent.board, reg)
      * w.unit_weight * w.opp_unit_discount) as f32;
  }
  fill_v5(&mut out, &gs, reg, opts.disable_constructed_burst, opts.use_twopick_burst);

  out
}

/// A 段带符号求和，对齐 `phiVectorScore(vec)`。
pub fn phi_vector_score(vec: &[f32; PHI_VECTOR_DIM]) -> f64 {
  (vec[0] as f64) - (vec[1] as f64) - (vec[2] as f64) - (vec[3] as f64)
    + (vec[4] as f64)
    + (vec[5] as f64)
    + (vec[6] as f64)
}

/// 零中转直接读取 `GameState` 的 v5 特征向量，与 `phi_vector` 逐维一致。
pub fn phi_vector_gs_with_ctx(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  reg: &CardRegistry,
) -> ([f32; PHI_VECTOR_DIM], crate::decide::heuristic::PrecomputedEvalValues) {
  vector_for_model(state,opts,w,rk,reg,true)
}

pub(super) fn vector_for_model(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  reg: &CardRegistry,
  include_v5: bool,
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
  let mut my_guard = 0_i32;
  let mut last_words_cnt = 0_i32;
  for u in me.board.iter() {
    if u.health > 0 {
      b_me = (b_me + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
        + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
      my_atk += u.attack;
      my_hp_sum += u.health;
      my_cnt += 1;
      if is_active_guard(u) {
        my_guard += 1;
      }
      if !u.silenced && !u.no_last_words {
        let sc = lookup_static(u.card_idx, Some(u.card_id.as_ref()), reg);
        if u.keywords.iter().any(|k| k == "谢幕曲") || sc.is_some_and(|s| s.has_last_words) {
          last_words_cnt += 1;
        }
      }
    }
  }
  let mut b_opp = 0.0_f64;
  let mut opp_atk = 0_i32;
  let mut opp_hp_sum = 0_i32;
  let mut opp_cnt = 0_i32;
  let mut opp_guard = 0_i32;
  for u in opp.board.iter() {
    if u.health > 0 {
      b_opp = (b_opp + ((u.attack as f64) * w.atk_weight + (u.health as f64) * w.hp_weight))
        + grants_value_mask_fast(u.grants, u.extra_grants(), rk);
      opp_atk += u.attack;
      opp_hp_sum += u.health;
      opp_cnt += 1;
      if is_active_guard(u) {
        opp_guard += 1;
      }
    }
  }

  if opts.unified_board {
    b_opp = super::te_leaf::opponent_board_value(&opp.board, reg);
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
  let boost_val = boost_hand_value_gs(me, w, opts, reg);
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
  out[33] = emblem_score_gs(&me.emblems) as f32;

  let mut in_hand = 0_i32;
  let mut ready = 0_i32;
  let mut sb_sum = 0_i32;
  let mut big_draw_held = 0_i32;
  let mut storm_hand = 0_i32;
  let mut cheap_hand = 0_i32;
  let mut core_emblem_hand = 0_i32;
  let mut evo_engine_hand = 0_i32;
  let mut sevo_core_hand = 0_i32;
  let mut high_impact_hand = 0_i32;
  let mut evidence_hand = 0_i32;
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
      let pay = effective_cost_dyn(c, me, reg);
      if pay <= 1 {
        cheap_hand += 1;
      }
      let sc = lookup_static(c.card_idx, Some(c.card_id.as_ref()), reg);
      if !c.silenced {
        if c.keywords.iter().any(|k| k == "疾驰") || sc.is_some_and(|s| s.has_storm) {
          storm_hand += 1;
        }
        if c
          .tribe
          .as_deref()
          .is_some_and(|tr| tr.iter().any(|t| t == "证据"))
          || c.keywords.iter().any(|k| k == "证据")
          || sc.is_some_and(|s| s.is_evidence)
        {
          evidence_hand += 1;
        }
        let raw_cost = c.original_cost.unwrap_or(c.cost);
        let has_core_emb = sc.map_or_else(
          || {
            raw_cost >= 4
              && c
                .custom_effects
                .as_deref()
                .is_some_and(|e| value_has_nonempty_key(e, "emblemGain"))
          },
          |s| s.has_core_emblem_gain,
        );
        if has_core_emb {
          core_emblem_hand += 1;
        } else if let Some(s) = sc {
          if s.has_on_evolve {
            evo_engine_hand += 1;
          }
          if s.has_on_super_evolve {
            sevo_core_hand += 1;
          }
          if s.is_high_impact_non_evo {
            high_impact_hand += 1;
          }
        }
      }
      if let Some(kc) = key_cards_opt {
        let matched = if all_keys_numeric && cid_n != 0 {
          key_nums[..key_nums_len].contains(&cid_n)
        } else {
          !c.card_id.is_empty() && kc.iter().any(|k| k.as_str() == c.card_id.as_ref())
        };
        if matched {
          in_hand += 1;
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

  // ---- F 段 ----
  let is_second = state.my_seat == Seat::Second;
  out[36] = if is_second { 1.0 } else { 0.0 };
  if let Some(xp) = me.extra_pp.as_ref() {
    out[37] = if xp.available { 1.0 } else { 0.0 };
    let total = xp.total.unwrap_or(if is_second { 2 } else { 0 });
    out[38] = if is_second {
      (total - xp.uses).max(0) as f32
    } else {
      0.0
    };
  }
  out[39] = opp.ep_remaining as f32;
  out[40] = opp.sep_remaining as f32;
  out[41] = emblem_score_gs(&opp.emblems) as f32;
  out[42] = my_guard as f32;
  out[43] = opp_guard as f32;

  // ---- G 段 (44..50): 对手 7 职业 One-Hot ----
  fill_opp_class_onehot(&mut out, opp.cold.hero_class.as_ref());

  // ---- H 段 (51..59): 全职业原生核心资源与公开状态 ----
  out[51] = me.counters.get("shadow").copied().unwrap_or(0) as f32;
  out[52] = me.counters.get("collab").copied().unwrap_or(0) as f32;
  out[53] = me.counters.get("evolved").copied().unwrap_or(0) as f32;
  out[54] = me.counters.get("combo").copied().unwrap_or(0) as f32;
  out[55] = me
    .enter_log
    .values()
    .filter(|tr| tr.iter().any(|t| t == "创造物"))
    .count() as f32;
  out[56] = if me.attacked_leader_this_turn { 1.0 } else { 0.0 };

  let mut evidence_amulet = 0_i32;
  for a in me.amulets.iter() {
    if a.expired || a.destroyed {
      continue;
    }
    let sc = lookup_static(a.card_idx, Some(a.card_id.as_ref()), reg);
    if a.tribe.iter().any(|t| t == "证据") || sc.is_some_and(|s| s.is_evidence) {
      evidence_amulet += a.stack.unwrap_or(1).max(1);
    }
    if !a.silenced
      && !a.no_last_words
      && (a.keywords.iter().any(|k| k == "谢幕曲") || sc.is_some_and(|s| s.has_last_words))
    {
      last_words_cnt += 1;
    }
  }
  out[57] = (evidence_amulet + evidence_hand) as f32;
  out[58] = last_words_cnt as f32;
  out[59] = storm_hand as f32;

  // ---- I 段 (60..65): 全触发点兼容手牌与纹章语义桶 ----
  out[60] = cheap_hand as f32;
  out[61] = core_emblem_hand as f32;
  out[62] = evo_engine_hand as f32;
  out[63] = sevo_core_hand as f32;
  out[64] = high_impact_hand as f32;
  out[65] = perm_emblem_count_gs(&me.emblems) as f32;
  if include_v5 { fill_v5(&mut out, state, reg, opts.disable_constructed_burst, opts.use_twopick_burst); }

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

fn fill_v5(
  out: &mut [f32; PHI_VECTOR_DIM],
  state: &GameState,
  reg: &CardRegistry,
  disable_burst: bool,
  use_twopick_burst: bool,
) {
  for (i,p) in [&state.me,state.opponent.as_ref()].into_iter().enumerate(){
    for e in p.emblems.iter().filter(|e|!e.expired) {
      let Some(def)=reg.emblem_by_name(&e.name) else {continue};
      let mask=def.feature_mask;
      if i==0 {
        for bit in 0..6 {out[66+bit]+=((mask>>bit)&1) as f32;}
      } else {
        out[72]+=f32::from(mask&1!=0);
        out[73]+=f32::from(mask&4!=0);
        out[74]+=f32::from(mask&0b101010!=0);
      }
    }
    for u in p.board.iter().filter(|u|u.health>0 && !u.destroyed && !u.expired){
      out[75+i*2]=out[75+i*2].max(u.attack as f32);
      out[76+i*2]=out[76+i*2].max(u.health as f32);
      out[79+i]+=f32::from(u.super_evolved);
    }
    let mut cd=None;
    for a in p.amulets.iter().filter(|a|!a.expired&&!a.destroyed){
      if let Some(n)=a.countdown.filter(|&n|n>0){
        cd=Some(n.min(cd.unwrap_or(n)));
        if i==1 && n==1 {out[83]+=1.;}
      }
      if i==1 && (a.tribe.iter().any(|t|t=="证据") ||
        lookup_static(a.card_idx,Some(&a.card_id),reg).is_some_and(|s|s.is_evidence)){
        out[90]+=a.stack.unwrap_or(1).max(1) as f32;
      }
    }
    out[81+i]=cd.unwrap_or(0) as f32;
  }
  let me=&state.me;
  // Count individual near-term options, not simultaneous face damage.
  out[59]=0.;
  let slots=5usize.saturating_sub(me.board.iter().filter(|u|u.health>0&&!u.expired&&!u.destroyed).count()
      +me.amulets.iter().filter(|a|!a.expired&&!a.destroyed).count());
  let own=state.active_player==crate::core::state::ActivePlayer::Me;
  let combo=me.counters.get("combo").copied().unwrap_or(0);
  // Progress belongs to a single fusion target. Copies cannot pool materials.
  out[94] = me.counters.get("enter:沉溺的实验体").copied().unwrap_or(0).max(0) as f32;
  for c in me.hand_slice(){
    if c.cid_num() == 11074110 && !c.silenced {
      let kinds = c.fused_kinds.iter().enumerate()
        .filter(|(i, id)| !id.is_empty() && !c.fused_kinds[..*i].contains(id)).count();
      // Some public clients expose only the fused count. Only the first kind is certain.
      out[93] = out[93].max(kinds.max(usize::from(c.fused > 0)) as f32);
    }
    let sc=lookup_static(c.card_idx,Some(&c.card_id),reg);
    if let Some(s)=sc {
      out[84]+=((c.attack-s.atk).max(0)+(c.health-s.life).max(0)) as f32;
    }
    let cost=effective_cost_dyn(c,me,reg);
    let next=(me.max_resource+1).min(10);
    out[87]+=f32::from(cost<=next);
    let now=own && cost<=me.resource;
    if c.silenced || slots==0 || (!now && cost>next) {continue}
    // Keyword tags also index conditional grants and spells giving another unit storm.
    if sc.is_some_and(|s|s.card_type!="minion") {continue}
    let mut storm=sc.is_some_and(|s|s.printed_storm) ||
      (!sc.is_some_and(|s|s.has_storm) && c.keywords.iter().any(|k|k=="疾驰"));
    let mut bonus=0;
    if !storm {
      storm=match c.cid_num(){
        10954120=>me.health>2, // offensive mode pays two life
        11024110=>slots>=2 && c.attack>c.health,
        _=>false,
      };
    }
    if !storm {
      if let Some(raw)=sc.and_then(|s|s.raw_effects.as_ref()){
        let turn=state.turn+1+i32::from(state.my_seat==Seat::Second);
        for (event,inc) in [("onPlay",0),("onEvolve",2),("onSuperEvolve",3)]{
          let Some(grants)=raw.get(event).and_then(|v|v.get("grant")).and_then(|v|v.as_array()) else {continue};
          if inc==3 && (me.sep_remaining<1 || (!me.super_evolve_unlocked && turn<7)){continue}
          if inc==2 && (me.ep_remaining<1 || turn<5){continue}
          let ctx=crate::core::dynamic::GateCtx{card:Some(c),reg:Some(reg),..Default::default()};
          if grants.iter().any(|g|{
            if g["keyword"]!="疾驰" || g["to"]!="selfUnit" {return false}
            let gate=&g["gate"];
            if gate["key"]=="combo" {return now && combo+1>=gate["min"].as_i64().unwrap_or(3) as i32}
            if gate["src"]=="maxPp" {return next>=gate["min"].as_i64().unwrap_or(7) as i32}
            crate::core::dynamic::gate_passes(g.get("gate"),Some(me),None,Some(&state.opponent),&ctx)
          }) {storm=true;bonus=inc;break}
        }
      }
    }
    if storm {
      out[59]+=1.;
      out[85]+=(c.attack+bonus).max(0) as f32;
    }
  }
  // Search scores pre-end leaves. Settled positions already contain these triggers.
  let pending=if own && combo>=3 && me.health>0 && state.opponent.health>0 {
    me.emblems.iter().filter(|e|!e.expired && e.name==crate::core::emblem::ANA_NAME).count()
  }else{0};
  out[86]=me.counters.get("anaTriggers").copied().unwrap_or(0) as f32 +pending as f32;
  out[88]=state.opponent.counters.get("shadow").copied().unwrap_or(0) as f32;
  out[89]=state.opponent.counters.get("evolved").copied().unwrap_or(0) as f32;
  if disable_burst {
    if use_twopick_burst {
      let (p, m) = crate::twopick::burst::predict(state);
      out[91] = p;
      out[92] = m;
    } else {
      out[91] = 0.0;
      out[92] = 0.0;
    }
    out[95] = 0.5;
    out[96] = 0.5;
  } else {
    (out[91], out[92], out[95], out[96]) = super::burst_model::predict_with_style(state);
  }
}
