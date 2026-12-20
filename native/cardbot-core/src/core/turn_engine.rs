//! One turn executor for both committed actions and public-state search.
//! Only full matches own hidden cards, live randomness and trace output.
use crate::core::damage::{
  apply_damage_ops, damage_unit, entrant_matches, expire_marked_deaths, hurt_leader,
  revert_temp_buffs, BouncedUnit, CopiedIntent, DamageFullCtx, DamageOpsResult, DamageOpts,
};
use crate::core::deck::{apply_deck_ops, DeckCard};
use crate::core::draw::{apply_draw_ops, hand_max_of};
use crate::core::dynamic::{
  active_enhance_cost, bump_counters, cls_name_matches, effective_cost, evolve_by_effect,
  fusion_material_ok, gate_satisfied, has_evidence_amulet_slot, init_earth_sigil,
  has_earth_sigil_slot, is_earth_sigil_amulet_card, is_evidence_amulet_card,
  place_amulet_with_stacking, play_as_card, play_cost, play_modes_fixed,
  project_unit, reset_turn_counters, summon_hand_copy_pool, unit_grants_for, GateCtx,
  HandCopyEntry,
};
use crate::core::effects::{
  effects_for, effects_of_card, effects_of_unit, evolution_phases, expand_effects, ExpandOpts,
};
use crate::core::emblem::{emblem_static_flags, tick_emblems};
use crate::core::randompick::{draw_branch_indexes, resolve_random_pick_ops};
use crate::core::registry::{CardRegistry, EMBLEM_SUPPRESS_ENHANCE, EMBLEM_SUPPRESS_ON_PLAY};
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, grant_flags, ActivatedTribes, Action, ActivePlayer, ActorRef, CardType,
  CemeteryEntry, ExtraPpState, GameState, HandCard, PlayerCold, PlayerState, Seat, Unit,
};
use crate::core::states::{
  attack_policy_of, cannot_attack_at_all, has_grant, has_last_words_effects, is_active_guard,
  turn_end_hurt_of,
  SUPER_EVOLVE_ATTACK_DAMAGE, SUPER_EVOLVE_IMMUNE,
};
use crate::core::step_engine::{build_unit_from_card, can_hit_leader_unit, spend_attack, StepResult};
use crate::core::summon::apply_summon_ops;
use crate::core::tohand::{apply_to_hand_ops, ToHandCtx, ToHandFullCtx};
use crate::core::transcend::{pick_transcend, transcend_spec};
use crate::core::unfired::resolve_unfired_ops;
use crate::sim::decider::{end_turn_action, DeciderArm, RustDecider};
use crate::sim::rng::LcgRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
  Me = 0,
  Opponent = 1,
}

impl Side {
  #[inline]
  pub fn idx(self) -> usize {
    self as usize
  }

  #[inline]
  pub fn other(self) -> Self {
    match self {
      Self::Me => Self::Opponent,
      Self::Opponent => Self::Me,
    }
  }

  #[inline]
  pub fn as_str(self) -> &'static str {
    match self {
      Self::Me => "me",
      Self::Opponent => "opponent",
    }
  }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeckEntrySpec {
  pub id: Option<Value>,
  pub card_id: Option<Value>,
  pub name: String,
  pub cost: Option<i32>,
  pub count: Option<i32>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeckSpec {
  pub id: String,
  pub name: String,
  #[serde(rename = "class")]
  pub cls: String,
  pub cards: Vec<DeckEntrySpec>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MulliganRule {
  pub keep_card_ids: Vec<String>,
  pub keep_names: Vec<String>,
  pub max_cost: Option<i32>,
}

impl MulliganRule {
  #[inline]
  pub fn keep(&self, hc: &HandCard) -> bool {
    if !hc.card_id.is_empty() && self.keep_card_ids.iter().any(|x| x == hc.card_id.as_ref()) {
      return true;
    }
    if let Some(mc) = self.max_cost {
      if hc.cost <= mc {
        return true;
      }
    }
    !hc.name.is_empty() && self.keep_names.iter().any(|x| x == hc.name.as_ref())
  }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MulliganSpec {
  pub royal_tempo: bool,
  pub keep_card_ids: Vec<String>,
  pub keep_names: Vec<String>,
  pub max_cost: Option<i32>,
  pub rng_xor: Option<u32>,
  pub first: Option<MulliganRule>,
  pub second: Option<MulliganRule>,
}

impl MulliganSpec {
  pub fn keep_for_seat(&self, hc: &HandCard, seat: Seat) -> bool {
    let sub = match seat {
      Seat::First => self.first.as_ref(),
      Seat::Second => self.second.as_ref(),
    };
    if let Some(rule) = sub {
      return rule.keep(hc);
    }
    if !hc.card_id.is_empty() && self.keep_card_ids.iter().any(|x| x == hc.card_id.as_ref()) {
      return true;
    }
    if let Some(mc) = self.max_cost {
      if hc.cost <= mc {
        return true;
      }
    }
    !hc.name.is_empty() && self.keep_names.iter().any(|x| x == hc.name.as_ref())
  }

  pub fn keep(&self, hc: &HandCard) -> bool {
    self.keep_for_seat(hc, Seat::First)
  }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameOver {
  pub winner: String,
  pub reason: String,
}

#[derive(Debug, Clone)]
struct DestroyedAmulet {
  name: String,
  cost: i32,
  last_words: bool,
}

fn json_val_id_opt(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) if !s.is_empty() => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

pub fn build_pile(deck: &DeckSpec, reg: &CardRegistry) -> Vec<DeckCard> {
  let mut out = Vec::with_capacity(40);
  for entry in &deck.cards {
    let cnt = entry.count.unwrap_or(1).max(0) as usize;
    if cnt == 0 {
      continue;
    }
    let hits = reg.by_name(&entry.name);
    let hit = entry
      .cost
      .and_then(|c| hits.iter().copied().find(|sc| sc.cost == c))
      .or_else(|| hits.first().copied())
      .or_else(|| {
        json_val_id_opt(entry.card_id.as_ref().or(entry.id.as_ref()))
          .and_then(|id| reg.get_by_id(&id))
      });
    let Some(sc) = hit else {
      continue;
    };
    let dc = DeckCard::from_static(sc);
    for _ in 0..cnt {
      out.push(dc.clone());
    }
  }
  out
}

fn deck_ids_are_unique(pile: &[DeckCard]) -> bool {
  let mut seen: HashSet<&str> = HashSet::with_capacity(pile.len());
  for c in pile {
    let id = c.card_id.as_ref();
    if id.is_empty() || !seen.insert(id) {
      return false;
    }
  }
  true
}

#[derive(Clone, Debug)]
enum WatcherRef {
  Board(Arc<str>),
  Amulet(Arc<str>),
  Emblem(String),
}

fn split_sides_pair(sides: &mut [PlayerState; 2], side: Side) -> (&mut PlayerState, &mut PlayerState) {
  let (a, b) = sides.split_at_mut(1);
  match side {
    Side::Me => (&mut a[0], &mut b[0]),
    Side::Opponent => (&mut b[0], &mut a[0]),
  }
}

fn split_piles_pair(piles: &[Vec<DeckCard>; 2], side: Side) -> (&[DeckCard], &[DeckCard]) {
  match side {
    Side::Me => (&piles[0], &piles[1]),
    Side::Opponent => (&piles[1], &piles[0]),
  }
}

fn split_hands_pair(hands: &[Vec<Arc<HandCard>>; 2], side: Side) -> (&[Arc<HandCard>], &[Arc<HandCard>]) {
  match side {
    Side::Me => (&hands[0], &hands[1]),
    Side::Opponent => (&hands[1], &hands[0]),
  }
}

#[derive(Clone)]
pub struct TurnEngine {
  projected: bool,
  unknown_hand: [i32; 2],
  pub game_id: Arc<str>,
  pub sides: [PlayerState; 2],
  pub hands: [Vec<Arc<HandCard>>; 2],
  pub piles: [Vec<DeckCard>; 2],
  pub destroyed: [Vec<CemeteryEntry>; 2],
  destroyed_amulets: [Vec<DestroyedAmulet>; 2],
  pub spent_this_turn: [i32; 2],
  leader_heal_seen: [i32; 2],
  pub turn_by_side: [i32; 2],
  pub seat: [Seat; 2],
  pub active_player: Side,
  uid_seq: u32,
  emblem_eid_seq: u32,
  lw_depth: u32,
  draw_trigger_depth: u32,
  pub rng: LcgRng,
  pub over: Option<GameOver>,
  pub max_turns: i32,
  pub opponent_rejects: i32,
  pub me_rejects: i32,
  pub decider_errors: i32,
  pub reject_reasons: Vec<String>,
  /// 调试用：记录对手每次决策前的局面快照与所选动作（仅 simulate_game_debug 开启）。
  pub opp_trace: Option<Vec<serde_json::Value>>,
  pick_book: HashMap<String, Vec<usize>>,
  once_fired: HashSet<String>,
}

thread_local! {
  // One Rayon worker runs a match synchronously, including the opponent's opening turn.
  pub(crate) static DECISIONS: std::cell::RefCell<Option<Vec<Value>>> = const { std::cell::RefCell::new(None) };
  /// 在构造 TurnEngine 前置位，使 new() 内可能提前执行的对手首回合也被记录。
  pub static CAPTURE_OPP_TRACE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

const DESTROYED_CAP: usize = 40;
const LW_MAX_DEPTH: u32 = 2;

impl TurnEngine {
  pub fn new(
    me_deck: &DeckSpec,
    opp_deck: &DeckSpec,
    seed: u32,
    my_seat: Seat,
    max_turns: i32,
    mulligan: Option<&MulliganSpec>,
    opp_decider: Option<&mut RustDecider<'_>>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> Self {
    Self::new_with_both_mulligans(
      me_deck,
      opp_deck,
      seed,
      my_seat,
      max_turns,
      mulligan,
      None,
      opp_decider,
      ruleset,
      reg,
    )
  }

  #[allow(clippy::too_many_arguments)]
  pub(crate) fn deal_opening(
    me_deck: &DeckSpec, opp_deck: &DeckSpec, seed: u32, my_seat: Seat,
    max_turns: i32, ruleset: &Ruleset, reg: &CardRegistry,
  ) -> Self {
    let mut rng = LcgRng::new(seed);
    let seat = [my_seat, my_seat.other()];
    let xp_side = ruleset
      .extra_pp
      .as_ref()
      .map_or("second", |xp| xp.side.as_str());
    let ep_start = ruleset.evolution.as_ref().map_or(2, |e| e.ep_start);
    let sep_start = ruleset.evolution.as_ref().map_or(2, |e| e.sep_start);

    let mut piles = [build_pile(me_deck, reg), build_pile(opp_deck, reg)];
    rng.shuffle(&mut piles[0]);
    rng.shuffle(&mut piles[1]);

    let make_side = |s_idx: usize, deck: &DeckSpec| -> PlayerState {
      let mut ps = PlayerState::default();
      let cold = ps.cold_mut();
      cold.name = Arc::from(if s_idx == 0 { "我" } else { "对手" });
      cold.hero_class = Arc::from(if deck.cls.is_empty() {
        "中立"
      } else {
        deck.cls.as_str()
      });
      ps.health = ruleset.leader_health;
      ps.max_health = ruleset.leader_health;
      ps.resource = ruleset.resource_start;
      ps.max_resource = ruleset.resource_start;
      ps.ep_remaining = ep_start;
      ps.sep_remaining = sep_start;
      ps.extra_pp = Some(ExtraPpState {
        uses: 0,
        total: Some(if seat[s_idx].as_str() == xp_side {
          ruleset.extra_pp_total()
        } else {
          0
        }),
        pending: false,
        available: seat[s_idx].as_str() == xp_side,
        used_this_turn: false,
      });
      ps
    };

    let mut game = Self {
      projected: false, unknown_hand: [0; 2],
      game_id: Arc::from(format!("mock-game-{}", seed)),
      sides: [make_side(0, me_deck), make_side(1, opp_deck)],
      hands: [Vec::new(), Vec::new()],
      piles,
      destroyed: [Vec::new(), Vec::new()],
      destroyed_amulets: [Vec::new(), Vec::new()],
      spent_this_turn: [0, 0],
      leader_heal_seen: [0, 0],
      turn_by_side: [0, 0],
      seat,
      active_player: Side::Me,
      uid_seq: 0,
      emblem_eid_seq: 1,
      lw_depth: 0,
      draw_trigger_depth: 0,
      rng,
      over: None,
      max_turns,
      opponent_rejects: 0,
      me_rejects: 0,
      decider_errors: 0,
      reject_reasons: Vec::new(),
      opp_trace: if CAPTURE_OPP_TRACE.with(|c| c.get()) { Some(Vec::new()) } else { None },
      pick_book: HashMap::new(),
      once_fired: HashSet::new(),
    };

    // 起手发牌
    let start_hand = ruleset.hand_start;
    let second_extra = ruleset.hand_second_extra;
    for s_idx in [0_usize, 1] {
      let n = start_hand + if game.seat[s_idx] == Seat::Second { second_extra } else { 0 };
      for _ in 0..n {
        if game.piles[s_idx].is_empty() {
          break;
        }
        let dc = game.piles[s_idx].remove(0);
        game.hands[s_idx].push(Arc::new(dc.to_hand_card(ruleset)));
      }
    }

    game
  }

  pub fn new_with_both_mulligans(
    me_deck: &DeckSpec,
    opp_deck: &DeckSpec,
    seed: u32,
    my_seat: Seat,
    max_turns: i32,
    mulligan: Option<&MulliganSpec>,
    opp_mulligan: Option<&MulliganSpec>,
    opp_decider: Option<&mut RustDecider<'_>>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> Self {
    let mut game = Self::deal_opening(me_deck, opp_deck, seed, my_seat, max_turns, ruleset, reg);
    // 开局换牌（用各自派生 mull_rng，不消耗主 rng）
    let apply_side_mull =
      |game: &mut Self, s_idx: usize, mull: &MulliganSpec, salt: u32| {
        let mull_xor = mull.rng_xor.unwrap_or(0x9e3779b9) ^ salt;
        let mut mull_rng = LcgRng::new(seed ^ mull_xor);
        let side_seat = game.seat[s_idx];
        let want = game.hands[s_idx].len();
        let mut keep = Vec::with_capacity(want);
        let mut toss: Vec<DeckCard> = Vec::new();
        let tempo = mull.royal_tempo && game.sides[1 - s_idx].cold.hero_class.as_ref() == "皇家";
        let mut kept = [false; 3];
        for hc in game.hands[s_idx].drain(..) {
          let retain = if tempo {
            let slot = match hc.cid_num() {
              10503210 => Some(0),
              10714110 => Some(1),
              11001110 | 10912110 => Some(2),
              _ => None,
            };
            slot.is_some_and(|i| !std::mem::replace(&mut kept[i], true))
          } else {
            mull.keep_for_seat(&hc, side_seat)
          };
          if retain {
            keep.push(hc);
          } else if let Some(sc) = reg.card_entry(Some(&hc.card_id), Some(&hc.name)) {
            toss.push(DeckCard::from_static(sc));
          }
        }
        while keep.len() < want {
          if game.piles[s_idx].is_empty() {
            break;
          }
          let dc = game.piles[s_idx].remove(0);
          keep.push(Arc::new(dc.to_hand_card(ruleset)));
        }
        game.piles[s_idx].extend(toss);
        mull_rng.shuffle(&mut game.piles[s_idx]);
        game.hands[s_idx] = keep;
      };
    if let Some(mull) = mulligan {
      apply_side_mull(&mut game, 0, mull, 0);
    }
    if let Some(omull) = opp_mulligan {
      apply_side_mull(&mut game, 1, omull, 0x517cc1b7);
    }

    if game.seat[0] == Seat::First {
      game.begin_turn(Side::Me, ruleset, reg);
    } else {
      game.begin_turn(Side::Opponent, ruleset, reg);
      game.run_opponent_turn(opp_decider, ruleset, reg);
      if game.over.is_none() {
        game.begin_turn(Side::Me, ruleset, reg);
      }
    }

    game
  }

  /// The search entry point sees only the public projection. Never copy the
  /// opponent's hand, the shuffled piles, the live RNG or the decision recorder.
  pub(crate) fn projected_step(
    st: &GameState, action: &Action, rs: &Ruleset, reg: &CardRegistry, advance: bool,
  ) -> GameState {
    let mut sides = [st.me.clone(), (*st.opponent).clone()];
    let unknown_hand = (st.me.hand_count - st.me.hand_slice().len() as i32).max(0);
    let own = sides[0].hand.take().map(Arc::unwrap_or_clone).unwrap_or_default();
    sides[1].hand = None;
    let destroyed = Default::default();
    let mut uid_seq = 0;
    let mut emblem_eid_seq = 1;
    for p in &sides {
      for u in p.board.iter().chain(p.amulets.iter()) {
        if let Some(seq) = u.uid.rsplit('-').next().and_then(|v| v.parse::<u32>().ok()) {
          uid_seq = uid_seq.max(seq.saturating_add(1));
        }
      }
      for e in p.emblems.iter() {
        if let Ok(id) = u32::try_from(e.eid) {
          if let Some(next) = id.checked_add(1) { emblem_eid_seq = emblem_eid_seq.max(next); }
        }
      }
    }
    let leader_heal_seen = [sides[0].leader_heal_pulse, sides[1].leader_heal_pulse];
    let mut g = Self {
      unknown_hand: [unknown_hand, st.opponent.hand_count],
      projected: true, game_id: st.game_id.clone(), sides, hands: [own, Vec::new()],
      piles: Default::default(), destroyed, destroyed_amulets: Default::default(),
      spent_this_turn: [0;2], leader_heal_seen,
      turn_by_side: [st.turn, (st.turn - i32::from(st.my_seat == Seat::First)).max(0)],
      seat: [st.my_seat, st.my_seat.other()], active_player: Side::Me,
      uid_seq, emblem_eid_seq, lw_depth: 0, draw_trigger_depth: 0,
      rng: LcgRng::new(1), over: None, max_turns: 45,
      opponent_rejects: 0, me_rejects: 0, decider_errors: 0,
      reject_reasons: Vec::new(), opp_trace: None, pick_book: HashMap::new(),
      once_fired: HashSet::new(),
    };
    let result = g.apply_to_side(Side::Me, action, rs, reg);
    if !result.ok { return st.clone(); }
    let ended = action.action_type == "END_TURN";
    if ended && advance && !g.is_over() && g.sides.iter().all(|p| p.health>0) {
      g.begin_turn(Side::Opponent, rs, reg);
    }

    for (i, p) in g.sides.iter_mut().enumerate() {
      if let Some(count) = p.deck_count.as_mut() {
        *count += g.piles[i].len() as i32;
      }
      if !g.piles[i].is_empty() && p.cold.deck_pool.is_some() {
        let pool = Arc::make_mut(p.cold_mut().deck_pool.as_mut().unwrap());
        pool.extend(g.piles[i].iter().map(|c| c.card_id_num));
        pool.sort_unstable();
      }
      if !g.destroyed[i].is_empty() {
        p.cemetery_count += g.destroyed[i].len() as i32;
        let cold = p.cold_mut();
        for entry in g.destroyed[i].drain(..) {
          if !cold.cemetery_names.contains(&entry.name) { cold.cemetery_names.push(entry.name.clone()); }
          cold.cemetery_entries.push(entry);
        }
      }
    }
    let [mut me,mut opp] = g.sides;
    me.hand_count = g.hands[0].len() as i32 + g.unknown_hand[0];
    if st.me.hand.is_some() || !g.hands[0].is_empty() {
      me.hand = Some(Arc::new(std::mem::take(&mut g.hands[0])));
    }
    opp.hand = st.opponent.hand.clone();
    GameState { game_id: st.game_id.clone(), turn: st.turn, my_seat: st.my_seat, me,
      opponent: Arc::new(opp), active_player: if ended {ActivePlayer::Opponent} else {st.active_player} }
  }

  #[inline]
  fn next_uid(&mut self, side: Side) -> Arc<str> {
    let id = self.uid_seq;
    self.uid_seq += 1;
    Arc::from(format!("{}-{}", side.as_str(), id))
  }

  #[inline]
  pub fn is_over(&self) -> bool {
    self.over.is_some()
  }

  /// 用指定随机种子重新洗乱双方当前剩余牌库并切换后续随机源（用于反事实多牌序 Rollout）。
  pub fn shuffle_remaining_piles(&mut self, rollout_seed: u32) {
    let mut rr = LcgRng::new(rollout_seed);
    for side_idx in 0..2 {
      if self.piles[side_idx].len() > 1 {
        rr.shuffle(&mut self.piles[side_idx]);
      }
    }
    self.rng = rr;
  }

  fn check_over(&mut self) {
    if self.over.is_some() {
      return;
    }
    let me_dead = self.sides[0].health <= 0;
    let op_dead = self.sides[1].health <= 0;
    if me_dead && op_dead {
      self.over = Some(GameOver {
        winner: "draw".to_string(),
        reason: "both_leader_dead".to_string(),
      });
    } else if me_dead {
      self.over = Some(GameOver {
        winner: "opponent".to_string(),
        reason: "leader_dead".to_string(),
      });
    } else if op_dead {
      self.over = Some(GameOver {
        winner: "me".to_string(),
        reason: "leader_dead".to_string(),
      });
    }
  }

  fn sync_hand_projection(&mut self, side: Side) {
    let si = side.idx();

    let hand = &self.hands[si];
    let s = &mut self.sides[si];
    s.hand_count = hand.len() as i32 + self.unknown_hand[si];
    if self.projected && side == Side::Opponent { return; }
    let costs: Vec<i32> = hand
      .iter()
      .map(|c| c.original_cost.unwrap_or(c.cost))
      .collect();
    let spell_cnt = hand
      .iter()
      .filter(|c| c.card_type == Some(CardType::Spell))
      .count() as i32;
    let mut tribe_amulets: HashMap<String, i32> = HashMap::new();
    for c in hand {
      if c.card_type != Some(CardType::Amulet) {
        continue;
      }
      if let Some(tr) = c.tribe.as_ref() {
        for t in tr.iter() {
          if !t.is_empty() {
            *tribe_amulets.entry(t.clone()).or_insert(0) += 1;
          }
        }
      }
    }
    let cold = s.cold_mut();
    cold.hand_costs = Some(costs);
    cold.hand_spell_count = Some(spell_cnt);
    cold.hand_tribe_amulet_counts = Some(tribe_amulets);
  }

  fn sync_deck_projection(&mut self, side: Side) {
    let si = side.idx();
    if self.projected { return; }
    let unique = deck_ids_are_unique(&self.piles[si]);
    self.sides[si].cold_mut().deck_unique = Some(unique);
  }

  fn with_own_hand<R>(&mut self, side: Side, f: impl FnOnce(&mut Self) -> R) -> R {
    let si = side.idx();
    let snap = Arc::new(self.hands[si].clone());
    self.sides[si].hand = Some(snap);
    let r = f(self);
    if let Some(mut updated) = self.sides[si].hand.take() {
      let vec = Arc::make_mut(&mut updated);
      self.hands[si] = std::mem::take(vec);
    }
    self.sync_hand_projection(side);
    r
  }

  fn play_ops(&mut self, card: &HandCard, opts: &ExpandOpts<'_>, reg: &CardRegistry) -> Vec<Value> {
    let raw_eff = effects_of_card(card, reg);
    let expanded = expand_effects(raw_eff, opts, reg);
    let mut rng_fn = || self.rng.next_f64();
    let mut rng_opt: Option<&mut dyn FnMut() -> f64> = Some(&mut rng_fn);
    resolve_random_pick_ops(expanded, &mut rng_opt, Some(&mut self.pick_book))
  }

  fn pay_resource(&mut self, side: Side, pay: i32, ruleset: &Ruleset) {
    let si = side.idx();
    let s = &mut self.sides[si];
    let cost = crate::core::dynamic::pay_turn_resource(s, pay, ruleset);
    self.spent_this_turn[si] = self.spent_this_turn[si].max(0) + cost;
  }

  fn apply_fatigue(&mut self, side: Side, times: i32) {
    let s = &mut self.sides[side.idx()];
    for _ in 0..times.max(0) {
      s.fatigue += 1;
      s.health -= s.fatigue;
    }
  }

  // Projections borrow the existing public history and collect only new deaths.
  fn grave(&self, i: usize) -> impl Iterator<Item = &CemeteryEntry> {
    self.sides[i].cold.cemetery_entries.iter().filter(|_| self.projected)
      .chain(self.destroyed[i].iter())
  }

  fn record_destroyed(&mut self, side: Side, u: &Unit) {
    let list = &mut self.destroyed[side.idx()];
    let previous = if self.projected { self.sides[side.idx()].cold.cemetery_entries.len() } else { 0 };
    if list.len() + previous >= DESTROYED_CAP {
      return;
    }
    list.push(CemeteryEntry {
      card_id: u.card_id.to_string(),
      name: u.name.to_string(),
      cost: u.original_cost,
      attack: u.attack,
      max_health: u.max_health,
      tribe: (*u.tribe).clone(),
    });
  }

  fn record_destroyed_amulet(&mut self, side: Side, a: &Unit, reg: &CardRegistry) {
    let list = &mut self.destroyed_amulets[side.idx()];
    if list.len() >= DESTROYED_CAP {
      return;
    }
    list.push(DestroyedAmulet {
      name: a.name.to_string(),
      cost: a.original_cost,
      last_words: !a.no_last_words && has_last_words_effects(effects_of_unit(a, reg)),
    });
  }

  fn settle_deaths(
    &mut self,
    side: Side,
    mut deaths: DamageOpsResult,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let foe_side = side.other();
    for u in deaths.foe_deaths.iter_mut().chain(deaths.self_deaths.iter_mut()) {
      if u.vanish_on_leave && !u.vanished {
        u.vanished = true;
      }
    }

    let foe_broken: Vec<Unit> = deaths.foe_deaths.iter().filter(|u| !u.vanished).cloned().collect();
    let self_broken: Vec<Unit> = deaths.self_deaths.iter().filter(|u| !u.vanished).cloned().collect();

    self.settle_damaged_watchers(side, &deaths.damaged, ruleset, reg);
    self.settle_leader_heal_watchers(side, ruleset, reg);
    self.settle_leader_heal_watchers(foe_side, ruleset, reg);

    for u in &foe_broken {
      if u.card_type == CardType::Emblem {
        continue;
      }
      bump_counters(
        &mut self.sides[foe_side.idx()],
        "UNIT_DEATH",
        Some(u.card_type),
        Some(u.name.as_ref()),
        Some(u.tribe.as_slice()),
        Some(u.original_cost),
        ruleset,
        reg,
      );
      if u.card_type == CardType::Amulet {
        self.record_destroyed_amulet(foe_side, u, reg);
      } else {
        self.record_destroyed(foe_side, u);
      }
    }
    for u in &self_broken {
      if u.card_type == CardType::Emblem {
        continue;
      }
      bump_counters(
        &mut self.sides[side.idx()],
        "UNIT_DEATH",
        Some(u.card_type),
        Some(u.name.as_ref()),
        Some(u.tribe.as_slice()),
        Some(u.original_cost),
        ruleset,
        reg,
      );
      if u.card_type == CardType::Amulet {
        self.record_destroyed_amulet(side, u, reg);
      } else {
        self.record_destroyed(side, u);
      }
    }

    crate::core::card_events::shikigami_loss(&mut self.sides[side.idx()],&self_broken,reg);
    crate::core::card_events::shikigami_loss(&mut self.sides[foe_side.idx()],&foe_broken,reg);
    self.resolve_last_words(foe_side, &foe_broken, ruleset, reg);
    self.resolve_last_words(side, &self_broken, ruleset, reg);

    self.settle_vanish_watchers(foe_side, &deaths.foe_deaths, ruleset, reg);
    self.settle_vanish_watchers(side, &deaths.self_deaths, ruleset, reg);

    for u in &self_broken {
      if u.card_type == CardType::Amulet || u.card_type == CardType::Emblem {
        continue;
      }
      self.apply_hand_passives(side, "onAllyLeave", Some(u), ruleset, reg);
    }
  }

  fn resolve_last_words(
    &mut self,
    side: Side,
    dead_units: &[Unit],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    if dead_units.is_empty() || self.lw_depth >= LW_MAX_DEPTH {
      return;
    }
    let foe_side = side.other();
    self.lw_depth += 1;
    for u in dead_units {
      let mut ops = if u.no_last_words {
        Vec::new()
      } else {
        expand_effects(
          effects_of_unit(u, reg),
          &ExpandOpts {
            phase: Some("onDeath"),
            ..ExpandOpts::default()
          },
          reg,
        )
      };
      if let Some(mut dss) = u.death_summon_self().cloned() {
        if let Some(m) = dss.as_object_mut() {
          m.insert("op".to_string(), json!("summon"));
          m.entry("count".to_string()).or_insert_with(|| json!(1));
        }
        ops.push(dss);
      }
      if ops.is_empty() {
        continue;
      }
      let mut lw_spent: HashSet<String> = HashSet::new();
      let has_post_undead = ops
        .iter()
        .any(|o| o.get("afterUndeadReturn").and_then(|v| v.as_bool()) == Some(true));

      let deaths = {
        let mut rng_fn = || self.rng.next_f64();
        let (piles_own, piles_foe) = match side {
          Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
          Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
        };
        let (hc_own, hc_foe) = match side {
          Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
          Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
        };
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        let mut dmg_opts = DamageOpts {
          card: None,
          entrant: None,
          attack_target: None,
          attack_leader: false,
          skip_after_undead_return: has_post_undead,
          spent: &mut lw_spent,
          hand_cards_own: Some(hc_own),
          hand_cards_foe: Some(hc_foe),
          chosen_target: None,
          chosen_zone: None,
          chosen_hand_index: None,
          full: Some(DamageFullCtx {
            rng: Some(&mut rng_fn),
            piles_own: Some(piles_own),
            piles_foe: Some(piles_foe),
            bounced: None,
            copied: None,
            deck_vanished: 0,
          }),
        };
        apply_damage_ops(s, f, &ops, None, ruleset, reg, &mut dmg_opts)
      };

      self.settle_damaged_watchers(side, &deaths.damaged, ruleset, reg);
      self.settle_leader_heal_watchers(side, ruleset, reg);
      self.settle_leader_heal_watchers(foe_side, ruleset, reg);

      let u_det = ActorRef::Detached(u.clone());
      let added = {
        let mut seq_fn = || {
          let id = self.uid_seq;
          self.uid_seq += 1;
          format!("{}-{}", side.as_str(), id)
        };
        let mut rng_fn = || self.rng.next_f64();
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        apply_summon_ops(
          s,
          f,
          &ops,
          ruleset,
          reg,
          &mut seq_fn,
          Some(&u_det),
          &mut lw_spent,
          &mut Some(&mut rng_fn),
        )
      };
      for entrant in &added {
        if entrant.card_type == CardType::Follower {
          self.fire_unit_enter(side, entrant, None, ruleset, reg);
        }
      }

      self.apply_to_hand_ops_full(side, &ops, Some(u), None, &lw_spent, None, ruleset, reg);

      if !u.no_last_words {
        let fake_hc = Self::detached_hand_from_unit(u);
        self.resolve_deck_add_ops(side, &fake_hc, None, None, "onDeath", ruleset, reg);
        self.resolve_from_destroyed_ops(side, &fake_hc, None, None, "onDeath", ruleset, reg);
        self.resolve_undead_return_ops_simple(side, &fake_hc, Some("onDeath"), ruleset, reg);
      }

      if has_post_undead {
        let post_ops: Vec<Value> = ops
          .iter()
          .filter(|o| o.get("afterUndeadReturn").and_then(|v| v.as_bool()) == Some(true))
          .cloned()
          .collect();
        if !post_ops.is_empty() {
          let mut rng_fn = || self.rng.next_f64();
          let (piles_own, piles_foe) = match side {
            Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
            Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
          };
          let (hc_own, hc_foe) = match side {
            Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
            Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
          };
          let (s, f) = match side {
            Side::Me => {
              let (a, b) = self.sides.split_at_mut(1);
              (&mut a[0], &mut b[0])
            }
            Side::Opponent => {
              let (a, b) = self.sides.split_at_mut(1);
              (&mut b[0], &mut a[0])
            }
          };
          let mut dmg_opts = DamageOpts {
            card: None,
            entrant: None,
            attack_target: None,
            attack_leader: false,
            skip_after_undead_return: false,
            spent: &mut lw_spent,
            hand_cards_own: Some(hc_own),
            hand_cards_foe: Some(hc_foe),
            chosen_target: None,
            chosen_zone: None,
            chosen_hand_index: None,
            full: Some(DamageFullCtx {
              rng: Some(&mut rng_fn),
              piles_own: Some(piles_own),
              piles_foe: Some(piles_foe),
              bounced: None,
              copied: None,
              deck_vanished: 0,
            }),
          };
          apply_damage_ops(s, f, &post_ops, None, ruleset, reg, &mut dmg_opts);
        }
      }

      self.apply_draw_and_settle(side, side, &ops, Some(u), "self", &lw_spent, ruleset, reg);
      self.apply_deck_ops_side(side, &ops, Some(u), &lw_spent, None, ruleset, reg);

      // Nested effects must use the same vanish, destruction and last-words ordering.
      self.settle_deaths(side, deaths, ruleset, reg);

      self.check_over();
      if self.over.is_some() {
        break;
      }
    }
    self.lw_depth -= 1;
  }

  fn settle_vanish_watchers(
    &mut self,
    owner_side: Side,
    deaths: &[Unit],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let vanished: Vec<Unit> = deaths.iter().filter(|u| u.vanished).cloned().collect();
    if vanished.is_empty() {
      return;
    }
    self.resolve_self_vanish(owner_side, &vanished, ruleset, reg);
    if self.active_player != owner_side {
      return;
    }
    for _ in &vanished {
      self.sweep_watchers(owner_side, "onVanish", &["ally"], None, None, None, ruleset, reg);
    }
  }

  fn resolve_self_vanish(
    &mut self,
    side: Side,
    vanished: &[Unit],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let foe_side = side.other();
    for u in vanished {
      let ops = expand_effects(
        effects_of_unit(u, reg),
        &ExpandOpts {
          phase: Some("onVanish"),
          who: Some("self"),
          ..ExpandOpts::default()
        },
        reg,
      );
      if ops.is_empty() {
        continue;
      }
      let mut vo_spent: HashSet<String> = HashSet::new();
      let deaths = {
        let mut rng_fn = || self.rng.next_f64();
        let (piles_own, piles_foe) = match side {
          Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
          Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
        };
        let (hc_own, hc_foe) = match side {
          Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
          Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
        };
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        let mut dmg_opts = DamageOpts {
          card: None,
          entrant: None,
          attack_target: None,
          attack_leader: false,
          skip_after_undead_return: false,
          spent: &mut vo_spent,
          hand_cards_own: Some(hc_own),
          hand_cards_foe: Some(hc_foe),
          chosen_target: None,
          chosen_zone: None,
          chosen_hand_index: None,
          full: Some(DamageFullCtx {
            rng: Some(&mut rng_fn),
            piles_own: Some(piles_own),
            piles_foe: Some(piles_foe),
            bounced: None,
            copied: None,
            deck_vanished: 0,
          }),
        };
        apply_damage_ops(s, f, &ops, None, ruleset, reg, &mut dmg_opts)
      };
      self.settle_damaged_watchers(side, &deaths.damaged, ruleset, reg);

      let u_det = ActorRef::Detached(u.clone());
      let vo_added = {
        let mut seq_fn = || {
          let id = self.uid_seq;
          self.uid_seq += 1;
          format!("{}-{}", side.as_str(), id)
        };
        let mut rng_fn = || self.rng.next_f64();
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        apply_summon_ops(
          s,
          f,
          &ops,
          ruleset,
          reg,
          &mut seq_fn,
          Some(&u_det),
          &mut vo_spent,
          &mut Some(&mut rng_fn),
        )
      };
      for a in &vo_added {
        if a.card_type != CardType::Amulet {
          self.fire_unit_enter(side, a, None, ruleset, reg);
        }
      }

      self.apply_to_hand_ops_full(side, &ops, Some(u), None, &vo_spent, None, ruleset, reg);
      self.apply_draw_and_settle(side, side, &ops, Some(u), "self", &vo_spent, ruleset, reg);
      self.settle_leader_heal_watchers(side, ruleset, reg);
      self.settle_leader_heal_watchers(foe_side, ruleset, reg);
    }
  }

  fn settle_damaged_watchers(
    &mut self,
    owner_side: Side,
    damaged: &[ActorRef],
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    if damaged.is_empty() {
      return;
    }
    for a_ref in damaged {
      let uid = match a_ref {
        ActorRef::SelfBoard(u) | ActorRef::FoeBoard(u) => u,
        _ => continue,
      };
      if let Some(u) = self.sides[owner_side.idx()].board.iter().find(|x| x.uid == *uid).cloned() {
        if u.health <= 0 {
          continue;
        }
        if u.cid_num()==10344110 && !u.silenced && self.active_player==owner_side {
          crate::core::damage::hurt_leader(&mut self.sides[owner_side.other().idx()],1);
        }
        if u.cid_num()==10341110 && !u.silenced && self.active_player==owner_side {
          self.apply_draw_and_settle(owner_side,owner_side,&[json!({"op":"draw","type":"minion","cls":"龙","count":1})],Some(&u),"self",&HashSet::new(),ruleset,reg);
        }
        self.sweep_watchers(
          owner_side,
          "onDamaged",
          &["allyOther", "ally"],
          Some(&u),
          None,
          None,
          ruleset,
          reg,
        );
      } else if let Some(u) = self.sides[owner_side.other().idx()]
        .board
        .iter()
        .find(|x| x.uid == *uid)
        .cloned()
      {
        if u.health <= 0 {
          continue;
        }
        if u.cid_num()==10344110 && !u.silenced && self.active_player==owner_side.other() {
          crate::core::damage::hurt_leader(&mut self.sides[owner_side.idx()],1);
        }
        if u.cid_num()==10341110 && !u.silenced && self.active_player==owner_side.other() {
          self.apply_draw_and_settle(owner_side.other(),owner_side.other(),&[json!({"op":"draw","type":"minion","cls":"龙","count":1})],Some(&u),"self",&HashSet::new(),ruleset,reg);
        }
        self.sweep_watchers(
          owner_side.other(),
          "onDamaged",
          &["allyOther", "ally"],
          Some(&u),
          None,
          None,
          ruleset,
          reg,
        );
      }
    }
  }

  fn settle_leader_heal_watchers(&mut self, side: Side, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    let pulse = self.sides[si].leader_heal_pulse;
    let seen = self.leader_heal_seen[si];
    if pulse <= seen {
      return;
    }
    self.leader_heal_seen[si] = pulse;
    if self.active_player != side {
      return;
    }
    for _ in seen..pulse {
      self.sweep_watchers(side, "onLeaderHeal", &["ally"], None, None, None, ruleset, reg);
    }
  }

  #[allow(clippy::too_many_arguments)]
  fn sweep_watchers(
    &mut self,
    owner_side: Side,
    phase_key: &str,
    buckets: &[&str],
    entrant: Option<&Unit>,
    only_emblems: Option<&HashSet<String>>,
    attack_leader: Option<bool>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let si = owner_side.idx();
    let mut snapshot: Vec<WatcherRef> = Vec::with_capacity(
      self.sides[si].board.len() + self.sides[si].amulets.len() + self.sides[si].emblems.len(),
    );
    for u in self.sides[si].board.iter() {
      snapshot.push(WatcherRef::Board(u.uid.clone()));
    }
    for a in self.sides[si].amulets.iter() {
      snapshot.push(WatcherRef::Amulet(a.uid.clone()));
    }
    for e in self.sides[si].emblems.iter() {
      snapshot.push(WatcherRef::Emblem(e.name.clone()));
    }
    if snapshot.is_empty() {
      return;
    }

    let ent_uid = entrant.map(|e| e.uid.as_ref()).filter(|s| !s.is_empty());
    let turn_sum = self.turn_by_side[0] + self.turn_by_side[1];

    for w in snapshot {
      if let Some(eu) = ent_uid {
        match &w {
          WatcherRef::Board(uid) | WatcherRef::Amulet(uid) if uid.as_ref() == eu => continue,
          _ => {}
        }
      }
      if let (Some(only_set), WatcherRef::Emblem(nm)) = (only_emblems, &w) {
        if !only_set.contains(nm) {
          continue;
        }
      }

      let (once, w_id_key) = {
        let s = &self.sides[si];
        match &w {
          WatcherRef::Board(uid) => match s.board.iter().find(|u| u.uid == *uid) {
            Some(u) => {
              let o = effects_of_unit(u, reg)
                .and_then(|e| e.get("oncePerTurn"))
                .and_then(|v| v.as_bool())
                == Some(true);
              (o, format!("B:{}", uid))
            }
            None => continue,
          },
          WatcherRef::Amulet(uid) => match s.amulets.iter().find(|a| a.uid == *uid) {
            Some(a) => {
              let o = effects_of_unit(a, reg)
                .and_then(|e| e.get("oncePerTurn"))
                .and_then(|v| v.as_bool())
                == Some(true);
              (o, format!("A:{}", uid))
            }
            None => continue,
          },
          WatcherRef::Emblem(nm) => match s.emblems.iter().find(|e| e.name == *nm) {
            Some(e) => {
              let o = reg
                .emblem_by_name(&e.name)
                .is_some_and(|d| d.once_per_turn)
                || e.effects
                  .as_ref()
                  .and_then(|fx| fx.get("oncePerTurn"))
                  .and_then(|v| v.as_bool())
                  == Some(true);
              (o, format!("E:{}", nm))
            }
            None => continue,
          },
        }
      };

      let once_key = format!("{}|{}@{}#{}", w_id_key, phase_key, turn_sum, owner_side.as_str());
      if once && (self.once_fired.contains(&once_key) || (self.projected && match &w {
        WatcherRef::Board(uid) => self.sides[si].board.iter().any(|u|u.uid==*uid && u.sim_fired_contains(phase_key)),
        WatcherRef::Amulet(uid) => self.sides[si].amulets.iter().any(|u|u.uid==*uid && u.sim_fired_contains(phase_key)),
        WatcherRef::Emblem(name) => self.sides[si].emblems.iter().any(|e|e.name==*name && e.sim_fired.contains(phase_key)),
      })) {
        continue;
      }

      for &who in buckets {
        let ops_raw = {
          let s = &self.sides[si];
          let eff = match &w {
            WatcherRef::Board(uid) => s
              .board
              .iter()
              .find(|u| u.uid == *uid)
              .and_then(|u| effects_of_unit(u, reg)),
            WatcherRef::Amulet(uid) => s
              .amulets
              .iter()
              .find(|a| a.uid == *uid)
              .and_then(|a| effects_of_unit(a, reg)),
            WatcherRef::Emblem(nm) => s.emblems.iter().find(|e| e.name == *nm).and_then(|e| {
              e.effects
                .as_ref()
                .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.as_ref()))
            }),
          };
          let Some(eff_val) = eff else {
            break;
          };
          expand_effects(
            Some(eff_val),
            &ExpandOpts {
              phase: Some(phase_key),
              who: Some(who),
              ..ExpandOpts::default()
            },
            reg,
          )
        };
        if ops_raw.is_empty() {
          continue;
        }
        let usable: Vec<Value> = ops_raw
          .into_iter()
          .filter(|o| {
            let Some(when) = o.get("when").filter(|v| !v.is_null()) else {
              return true;
            };
            if !entrant_matches(when, entrant, ruleset) {
              return false;
            }
            if when.get("ownTurn").and_then(|v| v.as_bool()) == Some(true)
              && self.active_player != owner_side
            {
              return false;
            }
            if let Some(al) = when.get("attackLeader").and_then(|v| v.as_bool()) {
              return al == (attack_leader == Some(true));
            }
            true
          })
          .collect();
        if usable.is_empty() {
          continue;
        }

        self.settle_watcher_ops(owner_side, &w, usable, entrant, ruleset, reg);
        if once {
          self.once_fired.insert(once_key.clone());
          // project_side shares these actors with the local turn search. A fresh
          // search must not grant a second use of an already spent trigger.
          let side = &mut self.sides[si];
          match &w {
            WatcherRef::Emblem(name) => {
              if let Some(e) = side.emblems_mut().iter_mut().find(|e| e.name == *name) {
                e.sim_fired.insert(phase_key.to_owned());
              }
            }
            WatcherRef::Board(uid) | WatcherRef::Amulet(uid) => {
              let units = if matches!(&w, WatcherRef::Board(_)) {
                side.board_mut()
              } else {
                side.amulets_mut()
              };
              if let Some(u) = units.iter_mut().find(|u| u.uid == *uid) {
                u.rare_mut().sim_fired.insert(phase_key.to_owned());
              }
            }
          }
        }

        if let WatcherRef::Amulet(uid) = &w {
          let dead_amulet = self.sides[si]
            .amulets
            .iter()
            .any(|a| a.uid == *uid && a.health <= 0);
          if dead_amulet {
            self.sides[si].amulets_mut().retain(|a| a.uid != *uid);
          }
        }
      }
    }
  }

  fn resolve_watcher_unfired(&mut self, side: Side, w: &WatcherRef, ops: Vec<Value>) -> Vec<Value> {
    if !ops
      .iter()
      .any(|op| op.get("op").and_then(|v| v.as_str()) == Some("randomUnfired"))
    {
      return ops;
    }
    let si = side.idx();
    let mut rng_fn = || self.rng.next_f64();
    match w {
      WatcherRef::Board(uid) => {
        if let Some(pos) = self.sides[si].board.iter().position(|u| u.uid == *uid) {
          let b = self.sides[si].board_mut();
          return resolve_unfired_ops(ops, Some(&mut b[pos].rare_mut().unfired), Some(&mut rng_fn));
        }
      }
      WatcherRef::Amulet(uid) => {
        if let Some(pos) = self.sides[si].amulets.iter().position(|a| a.uid == *uid) {
          let am = self.sides[si].amulets_mut();
          return resolve_unfired_ops(
            ops,
            Some(&mut am[pos].rare_mut().unfired),
            Some(&mut rng_fn),
          );
        }
      }
      WatcherRef::Emblem(nm) => {
        if let Some(pos) = self.sides[si].emblems.iter().position(|e| e.name == *nm) {
          let em = self.sides[si].emblems_mut();
          return resolve_unfired_ops(ops, Some(&mut em[pos].unfired), Some(&mut rng_fn));
        }
      }
    }
    resolve_unfired_ops(ops, None, Some(&mut rng_fn))
  }

  fn watcher_actor_ref(&self, side: Side, w: &WatcherRef) -> Option<ActorRef> {
    let s = &self.sides[side.idx()];
    match w {
      WatcherRef::Board(uid) if s.board.iter().any(|u| u.uid == *uid) => {
        Some(ActorRef::SelfBoard(uid.clone()))
      }
      WatcherRef::Amulet(uid) if s.amulets.iter().any(|a| a.uid == *uid) => {
        Some(ActorRef::SelfAmulet(uid.clone()))
      }
      WatcherRef::Emblem(nm) => s
        .emblems
        .iter()
        .find(|e| e.name == *nm)
        .map(|e| ActorRef::SelfEmblem(e.eid)),
      _ => None,
    }
  }

  fn settle_watcher_ops(
    &mut self,
    owner_side: Side,
    w: &WatcherRef,
    ops: Vec<Value>,
    entrant: Option<&Unit>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.resolve_watcher_unfired(owner_side, w, ops);
    let ent_actor = entrant.map(|e| {
      let s = &self.sides[owner_side.idx()];
      let foe = &self.sides[owner_side.other().idx()];
      if s.board.iter().any(|u| u.uid == e.uid) {
        ActorRef::SelfBoard(e.uid.clone())
      } else if foe.board.iter().any(|u| u.uid == e.uid) {
        ActorRef::FoeBoard(e.uid.clone())
      } else {
        ActorRef::Detached(e.clone())
      }
    });
    let mut summoned: Vec<Unit> = Vec::new();
    let mut seg: Vec<Value> = Vec::new();

    let flush_seg = |this: &mut Self, seg_buf: &mut Vec<Value>| {
      if seg_buf.is_empty() {
        return;
      }
      let w_actor = this.watcher_actor_ref(owner_side, w);
      let mut dummy_spent = HashSet::new();
      let deaths = {
        let mut rng_fn = || this.rng.next_f64();
        let (piles_own, piles_foe) = match owner_side {
          Side::Me => (this.piles[0].as_slice(), this.piles[1].as_slice()),
          Side::Opponent => (this.piles[1].as_slice(), this.piles[0].as_slice()),
        };
        let (hc_own, hc_foe) = match owner_side {
          Side::Me => (this.hands[0].as_slice(), this.hands[1].as_slice()),
          Side::Opponent => (this.hands[1].as_slice(), this.hands[0].as_slice()),
        };
        let (s, f) = match owner_side {
          Side::Me => {
            let (a, b) = this.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = this.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        let mut dmg_opts = DamageOpts {
          card: None,
          entrant: ent_actor.as_ref(),
          attack_target: None,
          attack_leader: false,
          skip_after_undead_return: false,
          spent: &mut dummy_spent,
          hand_cards_own: Some(hc_own),
          hand_cards_foe: Some(hc_foe),
          chosen_target: None,
          chosen_zone: None,
          chosen_hand_index: None,
          full: Some(DamageFullCtx {
            rng: Some(&mut rng_fn),
            piles_own: Some(piles_own),
            piles_foe: Some(piles_foe),
            bounced: None,
            copied: None,
            deck_vanished: 0,
          }),
        };
        apply_damage_ops(s, f, seg_buf, w_actor.as_ref(), ruleset, reg, &mut dmg_opts)
      };
      seg_buf.clear();
      this.settle_deaths(owner_side, deaths, ruleset, reg);
    };

    for op in ops {
      let kind = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
      if kind == "toHand" || kind == "transformHand" {
        flush_seg(self, &mut seg);
        let empty_spent = HashSet::new();
        let w_unit = match w {
          WatcherRef::Board(uid) => self.sides[owner_side.idx()]
            .board
            .iter()
            .find(|u| u.uid == *uid)
            .cloned(),
          WatcherRef::Amulet(uid) => self.sides[owner_side.idx()]
            .amulets
            .iter()
            .find(|a| a.uid == *uid)
            .cloned(),
          _ => None,
        };
        self.apply_to_hand_ops_full(
          owner_side,
          &[op],
          w_unit.as_ref(),
          None,
          &empty_spent,
          None,
          ruleset,
          reg,
        );
        continue;
      }
      if kind != "summon" {
        seg.push(op);
        continue;
      }
      flush_seg(self, &mut seg);
      let mut seq_fn = || {
        let id = self.uid_seq;
        self.uid_seq += 1;
        format!("{}-{}", owner_side.as_str(), id)
      };
      let mut empty_spent = HashSet::new();
      let (s, f) = match owner_side {
        Side::Me => {
          let (a, b) = self.sides.split_at_mut(1);
          (&mut a[0], &mut b[0])
        }
        Side::Opponent => {
          let (a, b) = self.sides.split_at_mut(1);
          (&mut b[0], &mut a[0])
        }
      };
      let added = apply_summon_ops(
        s,
        f,
        &[op],
        ruleset,
        reg,
        &mut seq_fn,
        None,
        &mut empty_spent,
        &mut None,
      );
      summoned.extend(added);
    }
    flush_seg(self, &mut seg);
    if summoned.is_empty() {
      return;
    }
    for u in &summoned {
      if u.card_type == CardType::Amulet {
        continue;
      }
      self.fire_unit_enter(owner_side, u, None, ruleset, reg);
    }
    self.check_over();
  }

  fn apply_hand_passives(
    &mut self,
    side: Side,
    phase: &str,
    entrant: Option<&Unit>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let si = side.idx();
    if self.hands[si].is_empty() {
      return;
    }
    let foe_idx = side.other().idx();
    let (hc_own, hc_foe) = match side {
      Side::Me => (self.hands[0].clone(), self.hands[1].clone()),
      Side::Opponent => (self.hands[1].clone(), self.hands[0].clone()),
    };
    let empty_spent = HashSet::new();
    let gctx = GateCtx {
      ruleset: Some(ruleset),
      reg: Some(reg),
      hand_cards_own: Some(&hc_own),
      hand_cards_foe: Some(&hc_foe),
      ..GateCtx::default()
    };

    for hc in self.hands[si].iter_mut() {
      if hc.silenced {
        continue;
      }
      let Some(ha) = effects_of_card(hc, reg)
        .and_then(|e| e.get("handActive"))
        .and_then(|h| h.get(phase))
        .and_then(|v| v.as_object())
        .cloned()
      else {
        continue;
      };
      if let Some(when) = ha.get("when").filter(|v| !v.is_null()) {
        if !entrant_matches(when, entrant, ruleset) {
          continue;
        }
      }
      if let Some(gate) = ha.get("gate").filter(|v| !v.is_null()) {
        if !gate_satisfied(
          Some(gate),
          Some(&self.sides[si]),
          entrant,
          Some(&self.sides[foe_idx]),
          ruleset,
          &empty_spent,
          &gctx,
        ) {
          continue;
        }
      }
      let hc_mut = Arc::make_mut(hc);
      if ha.get("swapStats").and_then(|v| v.as_bool()) == Some(true) {
        std::mem::swap(&mut hc_mut.attack, &mut hc_mut.health);
      }
      let ba = ha.get("attackBuff").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
      let bh = ha.get("healthBuff").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
      if ba != 0 {
        hc_mut.attack += ba;
      }
      if bh != 0 {
        hc_mut.health += bh;
      }
      if let Some(c) = ha.get("cost").and_then(|v| v.as_object()) {
        let now = hc_mut.cost;
        let permanent = c.get("untilEndOfTurn").and_then(|v| v.as_bool()) != Some(true);
        let next = if let Some(st) = c.get("set").and_then(|v| v.as_f64()).filter(|f| f.is_finite())
        {
          Some((st as i32).max(0))
        } else if let Some(d) = c
          .get("delta")
          .and_then(|v| v.as_f64())
          .filter(|f| f.is_finite() && *f != 0.0)
        {
          Some((now + (d as i32)).max(0))
        } else {
          None
        };
        if let Some(nxt) = next {
          if nxt != now {
            if permanent {
              if let Some(base) = hc_mut.temp_cost_base {
                hc_mut.temp_cost_base = Some((base + (nxt - now)).max(0));
              }
            } else if hc_mut.temp_cost_base.is_none() {
              hc_mut.temp_cost_base = Some(now);
            }
            hc_mut.cost = nxt;
          }
        }
      }
      if let Some(kw) = ha.get("grant").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        if !hc_mut.keywords.iter().any(|k| k == kw) {
          let mut kws = (*hc_mut.keywords).clone();
          kws.push(kw.to_string());
          hc_mut.keywords = Arc::new(kws);
        }
      }
    }
  }

  fn fire_unit_enter(
    &mut self,
    side: Side,
    entrant: &Unit,
    only_emblems: Option<&HashSet<String>>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    crate::core::card_events::self_enter_stat_effects(
      &mut self.sides[side.idx()],
      &entrant.uid,
      ruleset,
      reg,
    );
    if entrant.cid_num() == 90071130 && !entrant.silenced && entrant.card_type == CardType::Follower {
      self.draw_card(side, ruleset, reg);
      self.sync_hand_projection(side);
    }
    self.sweep_watchers(
      side,
      "onUnitEnter",
      &["allyOther", "ally"],
      Some(entrant),
      only_emblems,
      None,
      ruleset,
      reg,
    );
    self.sweep_watchers(
      side.other(),
      "onUnitEnter",
      &["enemy"],
      Some(entrant),
      only_emblems,
      None,
      ruleset,
      reg,
    );
    self.apply_hand_passives(side, "onAllyEnter", Some(entrant), ruleset, reg);
  }

  fn fire_play_minion(&mut self, side: Side, entrant: &Unit, ruleset: &Ruleset, reg: &CardRegistry) {
    self.sweep_watchers(
      side,
      "onPlayMinion",
      &["allyOther", "ally"],
      Some(entrant),
      None,
      None,
      ruleset,
      reg,
    );
    self.sweep_watchers(
      side.other(),
      "onPlayMinion",
      &["enemy"],
      Some(entrant),
      None,
      None,
      ruleset,
      reg,
    );
  }

  fn fire_attack_watchers(
    &mut self,
    side: Side,
    attacker: &Unit,
    attack_leader: bool,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    self.sweep_watchers(
      side,
      "onAttack",
      &["allyOther", "ally"],
      Some(attacker),
      None,
      Some(attack_leader),
      ruleset,
      reg,
    );
    self.sweep_watchers(
      side.other(),
      "onAttack",
      &["enemy"],
      Some(attacker),
      None,
      Some(attack_leader),
      ruleset,
      reg,
    );
  }

  #[allow(clippy::too_many_arguments)]
  fn apply_to_hand_ops_full(
    &mut self,
    side: Side,
    ops: &[Value],
    self_unit: Option<&Unit>,
    card: Option<&HandCard>,
    spent: &HashSet<String>,
    chosen_hand_index: Option<usize>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let mut rng_fn = || self.rng.next_f64();
    let si = side.idx();
    let fi = side.other().idx();
    let mut hand_work = std::mem::take(&mut self.hands[si]);
    let hc_own_snap = hand_work.clone();
    let (piles_own, piles_foe) = match side {
      Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
      Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
    };
    let mut ctx = ToHandCtx {
      self_side: Some(&self.sides[si]),
      self_unit,
      foe: Some(&self.sides[fi]),
      card,
      spent,
      chosen_hand_index,
      full: Some(ToHandFullCtx {
        rng: Some(&mut rng_fn),
        piles_own: Some(piles_own),
        piles_foe: Some(piles_foe),
        hand_cards_own: Some(&hc_own_snap),
        hand_cards_foe: Some(&self.hands[fi]),
      }),
    };
    apply_to_hand_ops(&mut hand_work, ops, ruleset, reg, &mut ctx);
    self.hands[si] = hand_work;
  }

  #[allow(clippy::too_many_arguments)]
  fn apply_draw_and_settle(
    &mut self,
    pile_side: Side,
    ctx_side: Side,
    ops: &[Value],
    self_unit: Option<&Unit>,
    target: &str,
    spent: &HashSet<String>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let psi = pile_side.idx();
    let csi = ctx_side.idx();
    let foe_side = ctx_side.other();
    if self.projected {
      let r = crate::core::draw::simulate_draw_counts(
        self.sides[psi].deck_count, self.sides[psi].hand_count, ops, ruleset,
        Some(&self.sides[csi]), self_unit, Some(&self.sides[foe_side.idx()]), target, spent, reg);
      if let Some(d) = self.sides[psi].deck_count.as_mut() {
        *d = (*d - r.drawn - r.discarded).max(0);
      }
      if r.drawn > 0 {
        self.unknown_hand[psi] += r.drawn;
        self.sides[psi].hand_count += r.drawn;
        if psi == 0 { crate::core::card_events::draw_on_own_turn(&mut self.sides[psi]); }
      }
      self.apply_fatigue(pile_side,r.fatigue);
      return;
    }
    let mut pile_work = std::mem::take(&mut self.piles[psi]);
    let mut hand_work = std::mem::take(&mut self.hands[psi]);
    let hc_own = self.hands[csi].clone();
    let hc_foe = self.hands[foe_side.idx()].clone();
    let res = apply_draw_ops(
      &mut pile_work,
      &mut hand_work,
      ops,
      ruleset,
      reg,
      Some(&self.sides[csi]),
      self_unit,
      Some(&self.sides[foe_side.idx()]),
      target,
      spent,
      Some(&hc_own),
      Some(&hc_foe),
    );
    self.piles[psi] = pile_work;
    self.hands[psi] = hand_work;
    if res.fatigue > 0 {
      self.apply_fatigue(pile_side, res.fatigue);
    }
    for hc in res.drawn_cards {
      self.settle_draw_triggers(pile_side, &hc, ruleset, reg);
    }
  }

  fn apply_deck_ops_side(
    &mut self,
    side: Side,
    ops: &[Value],
    self_unit: Option<&Unit>,
    spent: &HashSet<String>,
    only: Option<&str>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> crate::core::deck::DeckOpsResult {
    let si = side.idx();
    let fi = side.other().idx();
    let mut pile_work = std::mem::take(&mut self.piles[si]);
    let (hc_own, hc_foe) = match side {
      Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
      Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
    };
    let r = apply_deck_ops(
      &mut pile_work,
      ops,
      ruleset,
      reg,
      Some(&self.sides[si]),
      self_unit,
      Some(&self.sides[fi]),
      spent,
      Some(hc_own),
      Some(hc_foe),
      only,
    );
    self.piles[si] = pile_work;
    r
  }

  fn settle_bounced(&mut self, side: Side, bounced: &[BouncedUnit], ruleset: &Ruleset, reg: &CardRegistry) {
    let cap = hand_max_of(ruleset);
    for b in bounced {
      let owner = if b.owner_is_self { side } else { side.other() };
      let hand = &mut self.hands[owner.idx()];
      if hand.len() >= cap {
        continue;
      }
      let Some(sc) = reg.card_entry(Some(&b.card_id), Some(&b.name)) else {
        continue;
      };
      hand.push(Arc::new(DeckCard::from_static(sc).to_hand_card(ruleset)));
    }
  }

  fn settle_copied(&mut self, side: Side, copied: &[CopiedIntent], ruleset: &Ruleset, reg: &CardRegistry) {
    let cap = hand_max_of(ruleset);
    for c in copied {
      let src_side = if c.from == "foeHand" {
        side.other()
      } else {
        side
      };
      let want = c.count.max(0) as usize;
      if want == 0 || self.hands[src_side.idx()].is_empty() {
        continue;
      }
      let mut pool = self.hands[src_side.idx()].clone();
      self.rng.shuffle(&mut pool);
      for src in pool.into_iter().take(want) {
        if self.hands[side.idx()].len() >= cap {
          break;
        }
        let Some(sc) = reg.card_entry(Some(&src.card_id), Some(&src.name)) else {
          continue;
        };
        self.hands[side.idx()].push(Arc::new(DeckCard::from_static(sc).to_hand_card(ruleset)));
      }
    }
  }

  fn detached_hand_from_unit(u: &Unit) -> HandCard {
    HandCard {
      card_id: u.card_id.clone(),
      card_id_num: u.card_id_num,
      card_idx: u.card_idx,
      name: u.name.clone(),
      cls: u.cls.clone(),
      tribe: Some(u.tribe.clone()),
      card_type: Some(u.card_type),
      cost: u.cost,
      original_cost: Some(u.original_cost),
      attack: u.attack,
      health: u.health,
      keywords: u.keywords.clone(),
      no_last_words: u.no_last_words,
      custom_effects: u.custom_effects_arc().cloned(),
      ..HandCard::default()
    }
  }

  fn resolve_summon_deck_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    opts: &ExpandOpts<'_>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.play_ops(card, opts, reg);
    let picks: Vec<Value> = ops
      .into_iter()
      .filter(|op| op.get("op").and_then(|v| v.as_str()) == Some("summonDeck"))
      .collect();
    if picks.is_empty() {
      return;
    }
    let si = side.idx();
    let cap = ruleset.board_max;
    let h_max = hand_max_of(ruleset);
    let mut added: Vec<Unit> = Vec::new();
    // Materialize only for a deck search. Unknown draws reduce the sample
    // size without exposing their identities or the actual shuffled order.
    let sample = self.projected && side == Side::Me && self.sides[si].cold.deck_pool.is_some()
      && picks.iter().any(|op| op.get("fromTop").and_then(Value::as_bool) != Some(true));
    let pending = self.piles[si].len() as i32;
    let mut sampled_len = 0;
    if sample {
      let mut ids = self.sides[si].cold.deck_pool.as_deref().unwrap().clone();
      LcgRng::new(1).shuffle(&mut ids);
      ids.truncate(self.sides[si].deck_count.unwrap_or(0).max(0) as usize);
      self.piles[si].extend(ids.into_iter().filter_map(|id| {
        reg.get_by_id(&id.to_string()).map(DeckCard::from_static)
      }));
      sampled_len = self.piles[si].len();
    }
    for op in picks {
      if op.get("fromTop").and_then(|v| v.as_bool()) == Some(true) {
        let want_top = op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as usize;
        let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let evo_mode = op.get("evolve").and_then(|v| v.as_str());
        for _ in 0..want_top {
          if self.projected {
            self.draw_card(side, ruleset, reg);
            continue;
          }
          if self.piles[si].is_empty() {
            self.sides[si].fatigue += 1;
            self.sides[si].health -= self.sides[si].fatigue;
            self.check_over();
            continue;
          }
          let dc = self.piles[si].remove(0);
          let hc = Arc::new(dc.to_hand_card(ruleset));
          if self.hands[si].len() >= h_max {
            continue;
          }
          let match_cls = req_cls.is_none_or(|c| cls_name_matches(&dc.cls, c));
          if dc.is_follower(ruleset) && match_cls && self.sides[si].board.len() < cap {
            let uid = self.next_uid(side);
            let mut u = build_unit_from_card(&hc, ruleset, reg, uid, false, None);
            u.can_attack =
              u.attack > 0 && has_grant(&u, grant_flags::RUSH | grant_flags::CAN_HIT_LEADER);
            if let Some(em) = evo_mode {
              evolve_by_effect(
                &mut u,
                if em == "super" { "super" } else { "normal" },
                ruleset,
              );
            }
            self.sides[si].board_mut().push(u.clone());
            added.push(u);
          } else {
            self.hands[si].push(hc.clone());
            self.settle_draw_triggers(side, &hc, ruleset, reg);
          }
        }
        continue;
      }
      let space = cap.saturating_sub(self.sides[si].board.len());
      if space == 0 {
        break;
      }
      let want = (op.get("count").and_then(|v| v.as_f64()).unwrap_or(0.0).max(0.0) as usize).min(space);
      if want == 0 {
        continue;
      }
      let max_cost = op.get("maxCost").and_then(|v| v.as_f64()).unwrap_or(f64::INFINITY);
      let req_cls = op.get("cls").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
      let distinct = op.get("distinct").and_then(|v| v.as_bool()) == Some(true);
      let mut idxs: Vec<usize> = Vec::new();
      let mut used_names: HashSet<String> = HashSet::new();
      for (i, entry) in self.piles[si].iter().enumerate() {
        if idxs.len() >= want {
          break;
        }
        if !entry.is_follower(ruleset) || (entry.cost as f64) > max_cost {
          continue;
        }
        if let Some(c) = req_cls {
          if !cls_name_matches(&entry.cls, c) {
            continue;
          }
        }
        if distinct && used_names.contains(entry.name.as_ref()) {
          continue;
        }
        if distinct {
          used_names.insert(entry.name.to_string());
        }
        idxs.push(i);
      }
      if idxs.is_empty() {
        continue;
      }
      let mut taken = Vec::with_capacity(idxs.len());
      for idx in idxs.into_iter().rev() {
        taken.push(self.piles[si].remove(idx));
      }
      taken.reverse();
      let evo_mode = op.get("evolve").and_then(|v| v.as_str());
      for dc in taken {
        let hc = dc.to_hand_card(ruleset);
        let uid = self.next_uid(side);
        let mut u = build_unit_from_card(&hc, ruleset, reg, uid, false, None);
        u.can_attack =
          u.attack > 0 && has_grant(&u, grant_flags::RUSH | grant_flags::CAN_HIT_LEADER);
        if let Some(em) = evo_mode {
          evolve_by_effect(
            &mut u,
            if em == "super" { "super" } else { "normal" },
            ruleset,
          );
        }
        self.sides[si].board_mut().push(u.clone());
        added.push(u);
      }
    }
    if sample {
      let mut remaining: Vec<_> = self.piles[si].drain(..).map(|c| c.card_id_num).collect();
      remaining.sort_unstable();
      let removed = sampled_len as i32 - remaining.len() as i32;
      let p = &mut self.sides[si];
      p.deck_count = Some((p.deck_count.unwrap_or(0) + pending - removed).max(0));
      p.cold_mut().deck_pool = Some(Arc::new(remaining));
    }
    self.sync_hand_projection(side);
    self.sync_deck_projection(side);
    if added.is_empty() {
      return;
    }
    for u in &added {
      self.fire_unit_enter(side, u, None, ruleset, reg);
    }
    self.check_over();
  }

  fn resolve_undead_return_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    opts: &ExpandOpts<'_>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.play_ops(card, opts, reg);
    let picks: Vec<Value> = ops
      .into_iter()
      .filter(|op| op.get("op").and_then(|v| v.as_str()) == Some("undeadReturn"))
      .collect();
    if picks.is_empty() {
      return;
    }
    let si = side.idx();
    let cap = ruleset.board_max;
    let mut added: Vec<Unit> = Vec::new();
    for o in picks {
      let Some(cost_limit) = o.get("cost").and_then(|v| v.as_f64()).filter(|f| f.is_finite()) else {
        continue;
      };
      let mut order: Vec<String> = Vec::new();
      let mut by_name: HashMap<&str, i32> = HashMap::new();
      for r in self.grave(si) {
        if (r.cost as f64) <= cost_limit && !r.name.is_empty() {
          if !by_name.contains_key(r.name.as_str()) {
            order.push(r.name.clone());
          }
          by_name.entry(r.name.as_str()).or_insert(r.cost);
        }
      }
      let mut names: Vec<(String, i32)> = order
        .into_iter()
        .map(|nm| {
          let cost = by_name[nm.as_str()];
          (nm, cost)
        })
        .collect();
      // 保留首次入墓顺序 + 稳定按费用降序排序（与 JS Map 插入顺序完全一致）
      names.sort_by(|a, b| b.1.cmp(&a.1));
      if names.is_empty() {
        continue;
      }
      let want = o.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0).max(0.0) as usize;
      let mut got = 0_usize;
      for _ in 0..want {
        if self.sides[si].board.len() + self.sides[si].amulets.len() >= cap || got >= names.len() {
          break;
        }
        let nm = &names[got].0;
        let Some(sc) = reg.card_entry(None, Some(nm)) else {
          continue;
        };
        let dc = DeckCard::from_static(sc);
        if !dc.is_follower(ruleset) {
          continue;
        }
        let hc = dc.to_hand_card(ruleset);
        let uid = self.next_uid(side);
        let mut u = build_unit_from_card(&hc, ruleset, reg, uid, false, None);
        if let Some(entry) = self.grave(si).find(|e| &e.name == nm && !e.tribe.is_empty()) {
          u.tribe = Arc::new(entry.tribe.clone());
        }
        u.can_attack =
          u.attack > 0 && has_grant(&u, grant_flags::RUSH | grant_flags::CAN_HIT_LEADER);
        self.sides[si].board_mut().push(u.clone());
        added.push(u);
        got += 1;
      }
    }
    self.sync_hand_projection(side);
    self.sync_deck_projection(side);
    if added.is_empty() {
      return;
    }
    for u in &added {
      self.fire_unit_enter(side, u, None, ruleset, reg);
    }
    self.check_over();
  }

  fn resolve_summon_amulet_by_roster_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    opts: &ExpandOpts<'_>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.play_ops(card, opts, reg);
    let picks: Vec<Value> = ops
      .into_iter()
      .filter(|op| op.get("op").and_then(|v| v.as_str()) == Some("summonAmuletByRoster"))
      .collect();
    if picks.is_empty() {
      return;
    }
    let si = side.idx();
    if self.destroyed_amulets[si].is_empty() {
      return;
    }
    let cap = ruleset.board_max;
    for o in picks {
      let cost_max = o.get("costMax").and_then(|v| v.as_f64());
      let kw = o.get("keyword").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
      let mut pool: Vec<&DestroyedAmulet> = self.destroyed_amulets[si]
        .iter()
        .filter(|r| {
          if let Some(cm) = cost_max {
            if (r.cost as f64) > cm {
              return false;
            }
          }
          match kw {
            None => true,
            Some("谢幕曲") => r.last_words,
            Some(k) => reg
              .card_entry(None, Some(&r.name))
              .is_some_and(|sc| sc.keywords.iter().any(|x| x == k)),
          }
        })
        .collect();
      if o.get("pickMode").and_then(|v| v.as_str()) == Some("maxCost") && !pool.is_empty() {
        let top = pool.iter().map(|r| r.cost).max().unwrap_or(0);
        pool.retain(|r| r.cost == top);
      }
      if pool.is_empty() {
        continue;
      }
      let mut seen = HashSet::new();
      let mut kinds: Vec<String> = Vec::new();
      for r in pool {
        if seen.insert(r.name.clone()) {
          kinds.push(r.name.clone());
        }
      }
      let index_pool: Vec<usize> = (0..kinds.len()).collect();
      let pick_count = o.get("pickCount").and_then(|v| v.as_f64()).map(|f| f as i32).or(Some(1));
      let mut rng_fn = || self.rng.next_f64();
      let mut rng_opt: Option<&mut dyn FnMut() -> f64> = Some(&mut rng_fn);
      let picked = draw_branch_indexes(&index_pool, pick_count, &mut rng_opt);
      let cnt = (o.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0) as usize).max(1);

      for idx in picked {
        let nm = &kinds[idx];
        let Some(sc) = reg.card_entry(None, Some(nm)) else {
          continue;
        };
        if sc.card_type != "amulet" {
          continue;
        }
        let dc = DeckCard::from_static(sc);
        for _ in 0..cnt {
          let hc = dc.to_hand_card(ruleset);
          let uid = self.next_uid(side);
          let mut aug = build_unit_from_card(&hc, ruleset, reg, uid, false, None);
          aug.card_type = CardType::Amulet;
          aug.can_attack = false;
          aug.countdown = sc.static_countdown;
          init_earth_sigil(&mut aug, ruleset);
          // 【证据】/【土之印】护符合并进已有栏位、不占新格：满场也要放行（其它护符照旧拦）。
          let earth_kw = ruleset.earth_sigil_keyword();
          let merges_amulet = (has_evidence_amulet_slot(&self.sides[si])
            && crate::core::dynamic::is_evidence_amulet(&aug))
            || (has_earth_sigil_slot(&self.sides[si], earth_kw)
              && crate::core::dynamic::unit_has_earth_sigil(&aug, earth_kw));
          if !merges_amulet && self.sides[si].board.len() + self.sides[si].amulets.len() >= cap {
            break;
          }
          let (_, _, replaced) = place_amulet_with_stacking(&mut self.sides[si], aug, ruleset);
          if let Some(old) = replaced {
            self.settle_deaths(
              side,
              DamageOpsResult {
                foe_deaths: Vec::new(),
                self_deaths: vec![old],
                damaged: Vec::new(),
              },
              ruleset,
              reg,
            );
          }
        }
      }
    }
    self.check_over();
  }

  fn resolve_summon_hand_copy_ops(
    &mut self,
    side: Side,
    unit_or_card: &HandCard,
    phase: &str,
    chosen_hand_index: Option<usize>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = expand_effects(
      effects_of_card(unit_or_card, reg),
      &ExpandOpts {
        phase: Some(phase),
        ..ExpandOpts::default()
      },
      reg,
    );
    let picks: Vec<Value> = ops
      .into_iter()
      .filter(|op| op.get("op").and_then(|v| v.as_str()) == Some("summonHandCopy"))
      .collect();
    if picks.is_empty() {
      return;
    }
    let si = side.idx();
    let cap = ruleset.board_max;
    let mut added: Vec<Unit> = Vec::new();
    for op in picks {
      let want = (op.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0) as usize).max(1);
      let cands: Vec<HandCopyEntry> = self.hands[si]
        .iter()
        .enumerate()
        .map(|(i, hc)| {
          let sc = reg.get_by_id(&hc.card_id);
          let is_fol = sc
            .and_then(|s| s.type_id.and_then(|tid| ruleset.type_by_id(tid)))
            .or(hc.card_type)
            == Some(CardType::Follower);
          HandCopyEntry {
            hand_index: i,
            cost: hc.cost,
            tribe: hc.tribe.as_deref().map(|v| v.to_vec()).unwrap_or_default(),
            cls: hc.cls.to_string(),
            follower: is_fol,
          }
        })
        .collect();
      let mut pool = summon_hand_copy_pool(&cands, op.get("where"));
      if let Some(ch) = chosen_hand_index {
        if let Some(pos) = pool.iter().position(|e| e.hand_index == ch) {
          if pos > 0 {
            let v = pool.remove(pos);
            pool.insert(0, v);
          }
        }
      }
      for entry in pool.into_iter().take(want) {
        if self.sides[si].board.len() + self.sides[si].amulets.len() >= cap {
          break;
        }
        let hand_card = self.hands[si][entry.hand_index].clone();
        let uid = self.next_uid(side);
        let mut u = build_unit_from_card(&hand_card, ruleset, reg, uid, false, None);
        if unit_or_card.cid_num()==10172320 {
          u.rare_mut().expire=Some(crate::core::state::ExpireMark{at:"opponentTurnEnd".into(),mode:"destroy".into()});
        }
        u.can_attack =
          u.attack > 0 && has_grant(&u, grant_flags::RUSH | grant_flags::CAN_HIT_LEADER);
        self.sides[si].board_mut().push(u.clone());
        bump_counters(
          &mut self.sides[si],
          "UNIT_ENTER",
          Some(u.card_type),
          Some(u.name.as_ref()),
          Some(u.tribe.as_slice()),
          Some(u.original_cost),
          ruleset,
          reg,
        );
        added.push(u);
      }
    }
    self.sync_hand_projection(side);
    self.sync_deck_projection(side);
    if added.is_empty() {
      return;
    }
    for u in &added {
      self.fire_unit_enter(side, u, None, ruleset, reg);
    }
    self.check_over();
  }

  #[allow(clippy::too_many_arguments)]
  fn resolve_deck_add_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    mode_index: Option<usize>,
    mode_indexes: Option<&[usize]>,
    phase: &str,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.play_ops(
      card,
      &ExpandOpts {
        phase: Some(phase),
        mode_index,
        mode_indexes,
        ..ExpandOpts::default()
      },
      reg,
    );
    let si = side.idx();
    let mut added_count = 0_i32;
    for o in ops {
      if o.get("op").and_then(|v| v.as_str()) != Some("deckAdd") {
        continue;
      }
      let cid = json_val_id_opt(o.get("cardId"));
      let nm = o.get("name").and_then(|v| v.as_str());
      let Some(sc) = reg.card_entry(cid.as_deref(), nm) else {
        continue;
      };
      let count = o.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0).max(0.0) as i32;
      let dc = DeckCard::from_static(sc);
      for _ in 0..count {
        let len = self.piles[si].len();
        let pos = (self.rng.next_f64() * ((len + 1) as f64)).floor() as usize;
        self.piles[si].insert(pos.min(len), dc.clone());
      }
      added_count += count;
    }
    if added_count > 0 {
      self.sides[si].cold_mut().deck_added_count += added_count;
    }
    let _ = ruleset;
  }

  #[allow(clippy::too_many_arguments)]
  fn resolve_from_destroyed_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    mode_index: Option<usize>,
    mode_indexes: Option<&[usize]>,
    phase: &str,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let ops = self.play_ops(
      card,
      &ExpandOpts {
        phase: Some(phase),
        mode_index,
        mode_indexes,
        ..ExpandOpts::default()
      },
      reg,
    );
    let picks: Vec<Value> = ops
      .into_iter()
      .filter(|o| o.get("op").and_then(|v| v.as_str()) == Some("fromDestroyed"))
      .collect();
    if picks.is_empty() {
      return;
    }
    let si = side.idx();
    let empty_spent = HashSet::new();
    for o in picks {
      let req_tribe = o.get("tribe").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
      let mut seen = HashSet::new();
      let mut names = Vec::new();
      for r in self.grave(si) {
        if let Some(tr) = req_tribe {
          if !r.tribe.iter().any(|t| t == tr) {
            continue;
          }
        }
        if seen.insert(r.name.clone()) {
          names.push(r.name.clone());
        }
      }
      if names.is_empty() {
        continue;
      }
      let count = o.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0).max(0.0) as usize;
      for _ in 0..count {
        let pick_idx = (self.rng.next_f64() * (names.len() as f64)).floor() as usize;
        let nm = &names[pick_idx.min(names.len() - 1)];
        let Some(sc) = reg.card_entry(None, Some(nm)) else {
          continue;
        };
        let to_hand_op = json!({
          "op": "toHand",
          "cardId": sc.id_str,
          "name": sc.name,
          "type": sc.card_type,
          "cost": sc.cost,
          "attack": sc.atk,
          "health": sc.life,
          "tribe": sc.tribe,
          "cls": sc.cls,
          "keywords": sc.keywords,
          "count": 1
        });
        self.apply_to_hand_ops_full(
          side,
          &[to_hand_op],
          None,
          None,
          &empty_spent,
          None,
          ruleset,
          reg,
        );
      }
    }
  }

  #[allow(clippy::too_many_arguments)]
  fn resolve_return_hand_ops(
    &mut self,
    side: Side,
    card: &HandCard,
    opts: &ExpandOpts<'_>,
    chosen_hand_index: Option<usize>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
    spent: &HashSet<String>,
  ) {
    let ops = self.play_ops(card, opts, reg);
    let list: Vec<Value> = ops
      .into_iter()
      .filter(|o| o.get("op").and_then(|v| v.as_str()) == Some("returnHand"))
      .collect();
    if list.is_empty() {
      return;
    }
    let si = side.idx();
    let fi = side.other().idx();
    let mut touched = false;
    for raw in list {
      if raw
        .get("gate")
        .and_then(|g| g.get("consume"))
        .and_then(|v| v.as_bool())
        == Some(true)
      {
        continue;
      }
      let n = raw.get("repeat").and_then(|v| v.as_f64()).unwrap_or(1.0);
      let times = if n.is_finite() && n > 1.0 && n <= 10.0 {
        n as usize
      } else {
        1
      };
      for _ in 0..times {
        if let Some(gate) = raw.get("gate").filter(|g| !g.is_null()) {
          let (hc_own, hc_foe) = split_hands_pair(&self.hands, side);
          let gctx = GateCtx {
            ruleset: Some(ruleset),
            reg: Some(reg),
            hand_cards_own: Some(hc_own),
            hand_cards_foe: Some(hc_foe),
            ..GateCtx::default()
          };
          if !gate_satisfied(
            Some(gate),
            Some(&self.sides[si]),
            None,
            Some(&self.sides[fi]),
            ruleset,
            spent,
            &gctx,
          ) {
            break;
          }
        }
        let raw_want = raw.get("count").and_then(|v| v.as_f64()).unwrap_or(f64::INFINITY);
        let want = if raw_want.is_finite() && raw_want > 0.0 {
          raw_want.trunc() as usize
        } else {
          usize::MAX
        };
        let pool: Vec<Arc<HandCard>> = self.hands[si].drain(..).collect();
        let can_choose = want == 1 && chosen_hand_index.is_some_and(|ci| ci < pool.len());
        let picked_idxs: Vec<usize> = if can_choose {
          vec![chosen_hand_index.unwrap()]
        } else if want >= pool.len() {
          (0..pool.len()).collect()
        } else {
          let mut idxs: Vec<usize> = (0..pool.len()).collect();
          self.rng.shuffle(&mut idxs);
          idxs.truncate(want);
          idxs
        };
        let picked_set: HashSet<usize> = picked_idxs.iter().copied().collect();
        let mut back: Vec<DeckCard> = Vec::new();
        for &pi in &picked_idxs {
          let hc = &pool[pi];
          if let Some(sc) = reg.card_entry(Some(&hc.card_id), Some(&hc.name)) {
            back.push(DeckCard::from_static(sc).with_hand_upgrades(hc));
          }
        }
        for (i, hc) in pool.into_iter().enumerate() {
          if !picked_set.contains(&i) {
            self.hands[si].push(hc);
          }
        }
        let returned = back.len();
        if returned == 0 {
          break;
        }
        self.piles[si].extend(back);
        self.rng.shuffle(&mut self.piles[si]);
        touched = true;
        if raw.get("drawSame").and_then(|v| v.as_bool()) == Some(true) {
          let draw_op = json!({ "op": "draw", "count": returned });
          self.apply_draw_and_settle(side, side, &[draw_op], None, "self", spent, ruleset, reg);
          self.check_over();
        }
      }
    }
    if touched {
      self.sync_hand_projection(side);
      self.sync_deck_projection(side);
    }
  }

  fn draw_card(&mut self, side: Side, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    if self.projected {
      if self.sides[si].deck_count.is_some_and(|n| n<=0) {
        self.apply_fatigue(side,1);
      } else {
        if let Some(n) = self.sides[si].deck_count.as_mut() { *n-=1; }
        if self.sides[si].hand_count < hand_max_of(ruleset) as i32 {
          self.unknown_hand[si] += 1;
          self.sides[si].hand_count += 1;
        }
      }
      return;
    }
    if self.piles[si].is_empty() {
      self.sides[si].fatigue += 1;
      self.sides[si].health -= self.sides[si].fatigue;
      self.check_over();
      return;
    }
    let dc = self.piles[si].remove(0);
    let hc = Arc::new(dc.to_hand_card(ruleset));
    if self.hands[si].len() >= hand_max_of(ruleset) {
      return;
    }
    self.hands[si].push(hc.clone());
    self.settle_draw_triggers(side, &hc, ruleset, reg);
  }

  fn settle_draw_triggers(&mut self, side: Side, card: &HandCard, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    if self.active_player == side {
      crate::core::card_events::draw_on_own_turn(&mut self.sides[si]);
    }
    if self.sides[si].emblems.is_empty()
      || self.active_player != side
      || self.draw_trigger_depth >= 3
    {
      return;
    }
    let cost = card.original_cost.unwrap_or(card.cost);
    if cost <= 0 {
      return;
    }
    let mut ops: Vec<Value> = Vec::new();
    for e in self.sides[si].emblems.iter() {
      let eff = e
        .effects
        .as_ref()
        .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.as_ref()));
      if eff.and_then(|fx| fx.get("onDraw")).is_none() {
        continue;
      }
      ops.extend(expand_effects(
        eff,
        &ExpandOpts {
          phase: Some("onDraw"),
          draw_cost: Some(cost),
          ..ExpandOpts::default()
        },
        reg,
      ));
    }
    let own: Vec<Value> = ops
      .iter()
      .filter(|o| {
        o.get("op").and_then(|v| v.as_str()) == Some("summon")
          && o.get("to").and_then(|v| v.as_str()) != Some("foe")
      })
      .cloned()
      .collect();
    let for_foe: Vec<Value> = ops
      .iter()
      .filter(|o| {
        o.get("op").and_then(|v| v.as_str()) == Some("summon")
          && o.get("to").and_then(|v| v.as_str()) == Some("foe")
      })
      .cloned()
      .collect();
    if own.is_empty() && for_foe.is_empty() {
      return;
    }
    self.draw_trigger_depth += 1;
    let foe_side = side.other();
    if !own.is_empty() {
      let own_added = {
        let uid_seq = &mut self.uid_seq;
        let mut seq_fn = || {
          let id = *uid_seq;
          *uid_seq += 1;
          format!("{}-{}", side.as_str(), id)
        };
        let mut rng_fn = || self.rng.next_f64();
        let mut sp = HashSet::new();
        let (s, f) = split_sides_pair(&mut self.sides, side);
        apply_summon_ops(s, f, &own, ruleset, reg, &mut seq_fn, None, &mut sp, &mut Some(&mut rng_fn))
      };
      for a in &own_added {
        if a.card_type != CardType::Amulet {
          self.fire_unit_enter(side, a, None, ruleset, reg);
        }
      }
    }
    if !for_foe.is_empty() {
      let foe_added = {
        let uid_seq = &mut self.uid_seq;
        let mut seq_fn = || {
          let id = *uid_seq;
          *uid_seq += 1;
          format!("{}-{}", foe_side.as_str(), id)
        };
        let mut rng_fn = || self.rng.next_f64();
        let mut sp = HashSet::new();
        let (s, f) = split_sides_pair(&mut self.sides, foe_side);
        // 注意 apply_summon_ops 签名的 (side, foe)：落在 foe_side 上
        apply_summon_ops(
          s,
          f,
          &for_foe,
          ruleset,
          reg,
          &mut seq_fn,
          None,
          &mut sp,
          &mut Some(&mut rng_fn),
        )
      };
      for a in &foe_added {
        if a.card_type != CardType::Amulet {
          self.fire_unit_enter(foe_side, a, None, ruleset, reg);
        }
      }
    }
    self.draw_trigger_depth -= 1;
  }

  fn resolve_transcend(&mut self, side: Side, timing: &str, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    if self.sides[si].board.len() + self.sides[si].amulets.len() >= ruleset.board_max {
      return;
    }
    let Some(pick_idx) = pick_transcend(&self.piles[si], &self.sides[si], timing, ruleset, reg) else {
      return;
    };
    let dc = self.piles[si].remove(pick_idx);
    let hc = dc.to_hand_card(ruleset);
    let uid = self.next_uid(side);
    let u = build_unit_from_card(&hc, ruleset, reg, uid, false, None);
    let u_uid = u.uid.clone();
    self.sides[si].board_mut().push(u.clone());

    let eff = effects_of_card(&hc, reg);
    let ops = expand_effects(
      eff,
      &ExpandOpts {
        phase: Some("onTranscend"),
        ..ExpandOpts::default()
      },
      reg,
    );
    if !ops.is_empty() {
      let mut tr_spent = HashSet::new();
      let u_actor = ActorRef::SelfBoard(u_uid.clone());
      let deaths = {
        let mut rng_fn = || self.rng.next_f64();
        let (piles_own, piles_foe) = match side {
          Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
          Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
        };
        let (hc_own, hc_foe) = match side {
          Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
          Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
        };
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = self.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        let mut dmg_opts = DamageOpts {
          card: None,
          entrant: None,
          attack_target: None,
          attack_leader: false,
          skip_after_undead_return: false,
          spent: &mut tr_spent,
          hand_cards_own: Some(hc_own),
          hand_cards_foe: Some(hc_foe),
          chosen_target: None,
          chosen_zone: None,
          chosen_hand_index: None,
          full: Some(DamageFullCtx {
            rng: Some(&mut rng_fn),
            piles_own: Some(piles_own),
            piles_foe: Some(piles_foe),
            bounced: None,
            copied: None,
            deck_vanished: 0,
          }),
        };
        apply_damage_ops(s, f, &ops, Some(&u_actor), ruleset, reg, &mut dmg_opts)
      };
      self.settle_deaths(side, deaths, ruleset, reg);

      let tr_added = self.with_own_hand(side, |this| {
        let uid_seq = &mut this.uid_seq;
        let mut seq_fn = || {
          let id = *uid_seq;
          *uid_seq += 1;
          format!("{}-{}", side.as_str(), id)
        };
        let mut rng_fn = || this.rng.next_f64();
        let (s, f) = split_sides_pair(&mut this.sides, side);
        apply_summon_ops(
          s,
          f,
          &ops,
          ruleset,
          reg,
          &mut seq_fn,
          Some(&u_actor),
          &mut tr_spent,
          &mut Some(&mut rng_fn),
        )
      });
      for a in &tr_added {
        if a.card_type != CardType::Amulet {
          self.fire_unit_enter(side, a, None, ruleset, reg);
        }
      }

      self.apply_to_hand_ops_full(side, &ops, Some(&u), None, &tr_spent, None, ruleset, reg);
      self.apply_draw_and_settle(side, side, &ops, Some(&u), "self", &tr_spent, ruleset, reg);
      self.apply_deck_ops_side(side, &ops, Some(&u), &tr_spent, None, ruleset, reg);
      self.check_over();
    }

    if transcend_spec(&dc.card_id, dc.card_idx, reg).is_some_and(|sp| sp.return_to_hand) {
      self.sides[si].board_mut().retain(|x| x.uid != u_uid);
      self.hands[si].push(Arc::new(dc.to_hand_card(ruleset)));
    }
  }

  fn settle_timing_phase(&mut self, side: Side, phase: &str, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    let mut snapshot: Vec<WatcherRef> = Vec::with_capacity(
      self.sides[si].board.len() + self.sides[si].amulets.len() + self.sides[si].emblems.len(),
    );
    for u in self.sides[si].board.iter() {
      snapshot.push(WatcherRef::Board(u.uid.clone()));
    }
    for a in self.sides[si].amulets.iter() {
      snapshot.push(WatcherRef::Amulet(a.uid.clone()));
    }
    for e in self.sides[si].emblems.iter() {
      snapshot.push(WatcherRef::Emblem(e.name.clone()));
    }
    if snapshot.is_empty() {
      return;
    }
    self.sync_hand_projection(side);
    self.sync_deck_projection(side);

    for w in snapshot {
      let ops_opt = {
        let s = &self.sides[si];
        let eff = match &w {
          WatcherRef::Board(uid) => s
            .board
            .iter()
            .find(|u| u.uid == *uid)
            .and_then(|u| effects_of_unit(u, reg)),
          WatcherRef::Amulet(uid) => s
            .amulets
            .iter()
            .find(|a| a.uid == *uid)
            .and_then(|a| effects_of_unit(a, reg)),
          WatcherRef::Emblem(nm) => s.emblems.iter().find(|e| e.name == *nm).and_then(|e| {
            e.effects
              .as_ref()
              .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.as_ref()))
          }),
        };
        eff
          .filter(|fx| fx.get(phase).is_some_and(|v| !v.is_null()))
          .map(|fx| {
            expand_effects(
              Some(fx),
              &ExpandOpts {
                phase: Some(phase),
                ..ExpandOpts::default()
              },
              reg,
            )
          })
      };
      let Some(ops_raw) = ops_opt else {
        continue;
      };
      let ops = self.resolve_watcher_unfired(side, &w, ops_raw);
      if ops.is_empty() {
        continue;
      }

      let mut phase_spent = HashSet::new();
      let w_actor = self.watcher_actor_ref(side, &w);
      let w_unit_snap = match &w {
        WatcherRef::Board(uid) => self.sides[si].board.iter().find(|u| u.uid == *uid).cloned(),
        WatcherRef::Amulet(uid) => self.sides[si].amulets.iter().find(|a| a.uid == *uid).cloned(),
        WatcherRef::Emblem(_) => None,
      };
      let deaths = self.with_own_hand(side, |this| {
        let mut rng_fn = || this.rng.next_f64();
        let (piles_own, piles_foe) = match side {
          Side::Me => (this.piles[0].as_slice(), this.piles[1].as_slice()),
          Side::Opponent => (this.piles[1].as_slice(), this.piles[0].as_slice()),
        };
        let (hc_own, hc_foe) = match side {
          Side::Me => (this.hands[0].as_slice(), this.hands[1].as_slice()),
          Side::Opponent => (this.hands[1].as_slice(), this.hands[0].as_slice()),
        };
        let (s, f) = match side {
          Side::Me => {
            let (a, b) = this.sides.split_at_mut(1);
            (&mut a[0], &mut b[0])
          }
          Side::Opponent => {
            let (a, b) = this.sides.split_at_mut(1);
            (&mut b[0], &mut a[0])
          }
        };
        let mut dmg_opts = DamageOpts {
          card: None,
          entrant: None,
          attack_target: None,
          attack_leader: false,
          skip_after_undead_return: false,
          spent: &mut phase_spent,
          hand_cards_own: Some(hc_own),
          hand_cards_foe: Some(hc_foe),
          chosen_target: None,
          chosen_zone: None,
          chosen_hand_index: None,
          full: Some(DamageFullCtx {
            rng: Some(&mut rng_fn),
            piles_own: Some(piles_own),
            piles_foe: Some(piles_foe),
            bounced: None,
            copied: None,
            deck_vanished: 0,
          }),
        };
        apply_damage_ops(s, f, &ops, w_actor.as_ref(), ruleset, reg, &mut dmg_opts)
      });
      self.settle_deaths(side, deaths, ruleset, reg);

      let phase_added = self.with_own_hand(side, |this| {
        let uid_seq = &mut this.uid_seq;
        let mut seq_fn = || {
          let id = *uid_seq;
          *uid_seq += 1;
          format!("{}-{}", side.as_str(), id)
        };
        let mut rng_fn = || this.rng.next_f64();
        let (s, f) = split_sides_pair(&mut this.sides, side);
        apply_summon_ops(
          s,
          f,
          &ops,
          ruleset,
          reg,
          &mut seq_fn,
          w_actor.as_ref(),
          &mut phase_spent,
          &mut Some(&mut rng_fn),
        )
      });
      for a in &phase_added {
        if a.card_type != CardType::Amulet {
          self.fire_unit_enter(side, a, None, ruleset, reg);
        }
      }

      self.apply_to_hand_ops_full(
        side,
        &ops,
        w_unit_snap.as_ref(),
        None,
        &phase_spent,
        None,
        ruleset,
        reg,
      );

      if let Some(ref wu) = w_unit_snap {
        let fake_hc = Self::detached_hand_from_unit(wu);
        self.resolve_undead_return_ops_simple(side, &fake_hc, Some(phase), ruleset, reg);
      } else if let WatcherRef::Emblem(nm) = &w {
        let emb_hc = HandCard {
          name: Arc::from(nm.as_str()),
          custom_effects: self.sides[si]
            .emblems
            .iter()
            .find(|e| e.name == *nm)
            .and_then(|e| {
              e.effects
                .clone()
                .or_else(|| reg.emblem_by_name(&e.name).and_then(|d| d.raw_effects.clone()))
            })
            .map(Arc::new),
          ..HandCard::default()
        };
        self.resolve_undead_return_ops_simple(side, &emb_hc, Some(phase), ruleset, reg);
      }

      self.apply_draw_and_settle(
        side,
        side,
        &ops,
        w_unit_snap.as_ref(),
        "self",
        &phase_spent,
        ruleset,
        reg,
      );
      let result = self.apply_deck_ops_side(
        side, &ops, w_unit_snap.as_ref(), &phase_spent, None, ruleset, reg,
      );
      // The trigger counts once, independently of how many followers remain.
      if matches!(&w, WatcherRef::Emblem(nm) if nm == crate::core::emblem::ANA_NAME)
        && (result.buffed > 0 || self.sides[side.idx()].counters.get("combo").copied().unwrap_or(0) >= 3)
      {
        crate::core::dynamic::add_counter(&mut self.sides[side.idx()], "anaTriggers", 1);
      }
      self.check_over();
    }
  }

  pub(crate) fn tick_countdowns(&mut self, side: Side, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    if !self.sides[si].amulets.is_empty()
      && self.sides[si].amulets.iter().any(|a| a.countdown.is_some())
    {
      let mut dying: Vec<Unit> = Vec::new();
      let ams = self.sides[si].amulets_mut();
      let mut i = 0;
      while i < ams.len() {
        if let Some(cd) = ams[i].countdown {
          ams[i].countdown = Some(cd - 1);
          if cd - 1 <= 0 {
            dying.push(ams.remove(i));
            continue;
          }
        }
        i += 1;
      }
      if !dying.is_empty() {
        self.settle_deaths(
          side,
          DamageOpsResult {
            foe_deaths: Vec::new(),
            self_deaths: dying,
            damaged: Vec::new(),
          },
          ruleset,
          reg,
        );
      }
    }

    let expired = tick_emblems(&mut self.sides[si]);
    if !expired.is_empty() {
      let mut dead_embs = Vec::with_capacity(expired.len());
      for e in expired {
        let eid_u = e.eid;
        let def = reg.emblem_by_name(&e.name);
        dead_embs.push(Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            uid: Arc::from(format!("emblem-{}", eid_u)),
            name: Arc::from(e.name.as_str()),
            ..Default::default()
          }),
          card_type: CardType::Emblem,
          rare: e.effects.or_else(|| def.and_then(|d| d.raw_effects.clone())).map(|fx| {
            Box::new(crate::core::state::UnitRare {
              custom_effects: Some(Arc::new(fx)),
              ..Default::default()
            })
          }),
          ..Unit::default()
        });
      }
      self.settle_deaths(
        side,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: dead_embs,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
      );
    }
  }

  fn resolve_turn_end(&mut self, side: Side, ruleset: &Ruleset, reg: &CardRegistry) {
    let si = side.idx();
    let foe_side = side.other();
    // (a0) turnEndHurt
    let has_hurt = self.sides[si]
      .board
      .iter()
      .any(|u| u.health > 0 && turn_end_hurt_of(u).is_some());
    if has_hurt {
      let mut dead_uids: HashSet<Arc<str>> = HashSet::new();
      let board_len = self.sides[si].board.len();
      let mut i = 0;
      while i < board_len {
        let debt = {
          let u = &self.sides[si].board[i];
          if u.health <= 0 {
            None
          } else {
            turn_end_hurt_of(u)
          }
        };
        if let Some(d) = debt {
          if d.leader > 0 {
            hurt_leader(&mut self.sides[si], d.leader);
            if self.sides[si].health < 0 {
              self.sides[si].health = 0;
            }
          }
          if d.unit > 0 {
            let b = self.sides[si].board_mut();
            damage_unit(&mut b[i], d.unit);
          }
          let b = self.sides[si].board_mut();
          if let Some(r) = b[i].rare.as_deref_mut() {
            r.turn_end_hurt = None;
          }
          if b[i].health <= 0 {
            dead_uids.insert(b[i].uid.clone());
          }
        }
        i += 1;
      }
      if !dead_uids.is_empty() {
        let mut dead = Vec::new();
        let b = self.sides[si].board_mut();
        let mut k = 0;
        while k < b.len() {
          if dead_uids.contains(&b[k].uid) {
            dead.push(b.remove(k));
          } else {
            k += 1;
          }
        }
        self.settle_deaths(
          side,
          DamageOpsResult {
            foe_deaths: Vec::new(),
            self_deaths: dead,
            damaged: Vec::new(),
          },
          ruleset,
          reg,
        );
      }
    }

    // (a) onTurnEnd
    self.settle_timing_phase(side, "onTurnEnd", ruleset, reg);
    // (a1) onOpponentTurnEnd (for foe)
    self.settle_timing_phase(foe_side, "onOpponentTurnEnd", ruleset, reg);
    // (a1b) foe opponentTurnEnd expire
    let foe_expiring = expire_marked_deaths(&mut self.sides[foe_side.idx()], "opponentTurnEnd");
    if !foe_expiring.is_empty() {
      let dead_uids: HashSet<Arc<str>> = foe_expiring.iter().map(|u| u.uid.clone()).collect();
      self.sides[foe_side.idx()]
        .board_mut()
        .retain(|u| !dead_uids.contains(&u.uid));
      self.settle_deaths(
        foe_side,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: foe_expiring,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
      );
    }
    // (a2) ownTurnEnd transcend
    self.resolve_transcend(side, "ownTurnEnd", ruleset, reg);
    // (c) attackedLeaderLastTurn
    let atl = self.sides[si].attacked_leader_this_turn;
    self.sides[si].cold_mut().attacked_leader_last_turn = atl;
    self.sides[si].attacked_leader_this_turn = false;
    // (d) revertTempBuffs + onTurnEnd handPassives
    self.with_own_hand(side, |this| {
      revert_temp_buffs(&mut this.sides[si]);
    });
    self.apply_hand_passives(side, "onTurnEnd", None, ruleset, reg);
    // (e) ownTurnEnd expire
    let expiring = expire_marked_deaths(&mut self.sides[si], "ownTurnEnd");
    if !expiring.is_empty() {
      let dead_uids: HashSet<Arc<str>> = expiring.iter().map(|u| u.uid.clone()).collect();
      self.sides[si]
        .board_mut()
        .retain(|u| !dead_uids.contains(&u.uid));
      self.settle_deaths(
        side,
        DamageOpsResult {
          foe_deaths: Vec::new(),
          self_deaths: expiring,
          damaged: Vec::new(),
        },
        ruleset,
        reg,
      );
    }
  }

  pub(crate) fn begin_turn(&mut self, side: Side, ruleset: &Ruleset, reg: &CardRegistry) {
    self.active_player = side;
    let si = side.idx();
    self.turn_by_side[si] += 1;
    // The once-per-turn key uses both players' turn counters.
    if self.projected || !self.once_fired.is_empty() {
      self.once_fired.clear();
      for player in &mut self.sides {
        for e in player.emblems_mut() {
          e.sim_fired.clear();
        }
        for zone in [&mut player.board, &mut player.amulets] {
          for u in Arc::make_mut(zone) {
            if u.rare.as_ref().is_some_and(|r| !r.sim_fired.is_empty()) {
              u.rare_mut().sim_fired.clear();
            }
          }
        }
      }
    }
    let turn_no = self.turn_by_side[si];
    let seat_str = self.seat[si].as_str();

    let se_unlocked = ruleset
      .evolution
      .as_ref()
      .and_then(|e| e.super_evolve.as_ref())
      .is_some_and(|se| {
        let need = if seat_str == "second" {
          se.from_turn_second
        } else {
          se.from_turn_first
        };
        turn_no >= need
      });

    {
      let s = &mut self.sides[si];
      s.super_evolve_unlocked = se_unlocked;
      if let Some(xp) = ruleset.extra_pp.as_ref() {
        let xp_grant = xp.grants_resource.max(1);
        let xp_total = xp.total_uses.max(1);
        let refresh_at = xp.refresh_at_own_turn;
        let xp_side = xp.side.as_str();
        if let Some(xt) = s.extra_pp.as_mut() {
          if xt.pending {
            xt.pending = false;
            s.resource = (s.resource.max(0) - xp_grant).max(0);
            if xt.uses < xp_total {
              xt.available = true;
            }
          }
          xt.used_this_turn = false;
          if turn_no == refresh_at && seat_str == xp_side && xt.uses < xp_total {
            xt.available = true;
          }
        }
      }
      s.max_resource = (s.max_resource + ruleset.resource_per_turn).min(ruleset.resource_max);
      s.resource = s.max_resource;
      self.spent_this_turn[si] = 0;
      s.evolved_this_turn = false;
      s.attacked_this_turn = false;
      s.activated_tribes_this_turn = ActivatedTribes::default();
      reset_turn_counters(s, ruleset);

      if !s.board.is_empty() {
        for u in s.board_mut().iter_mut() {
          u.summoned_this_turn = Some(false);
          u.has_attacked_this_turn = false;
          u.attacks_left = u.attacks_per_turn.max(1);
          u.can_attack = u.attack > 0;
          u.has_activated_this_turn = false;
          u.stat_gain_used_this_turn = false;
        }
      }
      if !s.amulets.is_empty() {
        for a in s.amulets_mut().iter_mut() {
          a.has_activated_this_turn = false;
          a.can_attack = false;
        }
      }
    }

    for hc in self.hands[si].iter_mut() {
      if hc.fused_this_turn {
        Arc::make_mut(hc).fused_this_turn = false;
      }
    }

    // SVWB 规则：先攻与后攻起手同为 4 张，且双方第 1 回合开始均抽 1 张
    self.draw_card(side, ruleset, reg);
    self.resolve_transcend(side, "ownTurnStart", ruleset, reg);
    self.settle_timing_phase(side, "onTurnStart", ruleset, reg);
    self.tick_countdowns(side, ruleset, reg);
  }

  fn resolve_undead_return_ops_simple(
    &mut self,
    side: Side,
    card: &HandCard,
    phase: Option<&str>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    self.resolve_undead_return_ops(
      side,
      card,
      &ExpandOpts {
        phase,
        ..ExpandOpts::default()
      },
      ruleset,
      reg,
    );
  }

  fn resolve_deck_add_ops_simple(
    &mut self,
    side: Side,
    card: &HandCard,
    phase: &str,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    self.resolve_deck_add_ops(side, card, None, None, phase, ruleset, reg);
  }

  fn resolve_from_destroyed_ops_simple(
    &mut self,
    side: Side,
    card: &HandCard,
    phase: &str,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    self.resolve_from_destroyed_ops(side, card, None, None, phase, ruleset, reg);
  }

  fn assign_new_emblem_eids(&mut self, side: Side, before: &HashSet<String>) {
    let si = side.idx();
    let any_zero = self.sides[si]
      .emblems
      .iter()
      .any(|e| e.eid == 0 || !before.contains(&e.name));
    if !any_zero {
      return;
    }
    for e in self.sides[si].emblems_mut().iter_mut() {
      if e.eid == 0 {
        e.eid = self.emblem_eid_seq as u64;
        self.emblem_eid_seq += 1;
      }
    }
  }

  fn decision_view(&self, side: Side) -> Value {
    let player = |i: usize| {
      let p = &self.sides[i];
      let units = |board: &[Unit]| board.iter().map(|u| json!([
        u.card_id.as_ref(),u.uid.as_ref(),u.attack,u.health,u.max_health,u.grants,
        u.can_attack,u.attacks_left,u.evolved,u.super_evolved,u.countdown
      ])).collect::<Vec<_>>();
      json!({"hp":p.health,"pp":p.resource,"maxPp":p.max_resource,"ep":p.ep_remaining,
        "sep":p.sep_remaining,"handCount":self.hands[i].len(),"deckCount":self.piles[i].len(),
        "board":units(&p.board),"amulets":units(&p.amulets),
        "emblems":p.emblems.iter().map(|e|e.name.as_str()).collect::<Vec<_>>(),
        "combo":p.counters.get("combo").copied().unwrap_or(0)})
    };
    json!({"actor":player(side.idx()),"foe":player(side.other().idx()),
      "hand":self.hands[side.idx()].iter().map(|h|json!([h.card_id.as_ref(),h.cost,h.attack,h.health])).collect::<Vec<_>>()})
  }

  pub fn apply_to_side(
    &mut self,
    side: Side,
    action: &Action,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> StepResult {
    let si = side.idx();
    let fi = side.other().idx();
    let decision = (!self.projected && DECISIONS.with(|slot| slot.borrow().is_some())).then(|| {
      let st = self.project_state(side, ruleset);
      let legal = crate::core::legality::enumerate_actions(&st, ruleset, reg);
      json!({"side":side.as_str(),"turn":self.turn_by_side[si],"before":self.decision_view(side),
        "legal":legal,"chosen":action})
    });
    let before_self = self.sides[si].earth_rite_fired;
    let before_foe = self.sides[fi].earth_rite_fired;
    let r = self.execute_turn_action_core(side, action, ruleset, reg);
    for _pass in 0..3 {
      let has_stat = self.sides[si].pending_tia_eve > 0
        || self.sides[si].pending_lufure_fairy > 0
        || self.sides[si].pending_borale_summon > 0;
      let has_evo = !self.sides[si].cold.pending_effect_evolves.is_empty();
      if !has_stat && !has_evo {
        break;
      }
      if has_stat {
        let mut enter_units = Vec::new();
        self.with_own_hand(side, |this| {
          let uid_seq = &mut this.uid_seq;
          let mut seq_fn = || {
            let id = *uid_seq;
            *uid_seq += 1;
            format!("{}-{}", side.as_str(), id)
          };
          let (s, f) = split_sides_pair(&mut this.sides, side);
          crate::core::card_events::drain_pending_triggers(
            s,
            f,
            ruleset,
            reg,
            &mut seq_fn,
            &mut |_, _, u| enter_units.push(u.clone()),
          );
        });
        for u in &enter_units {
          self.fire_unit_enter(side, u, None, ruleset, reg);
        }
        self.sync_hand_projection(side);
      }
      if has_evo {
        let pending = std::mem::take(&mut self.sides[si].cold_mut().pending_effect_evolves);
        for (u_uid, is_super) in pending {
          let Some(u_snap) = self.sides[si]
            .board
            .iter()
            .find(|u| u.uid == u_uid && u.health > 0)
            .cloned()
          else {
            continue;
          };
          let mode_str = if is_super { "super" } else { "normal" };
          self.settle_unit_evolve_effects(
            side,
            &u_snap,
            Some(mode_str),
            is_super,
            None,
            None,
            None,
            None,
            ruleset,
            reg,
            false,
          );
        }
      }
    }
    let after_self = self.sides[si].earth_rite_fired;
    let after_foe = self.sides[fi].earth_rite_fired;
    if after_self > before_self {
      for _ in 0..(after_self - before_self) {
        self.apply_hand_passives(side, "onEarthRite", None, ruleset, reg);
      }
    }
    if after_foe > before_foe {
      for _ in 0..(after_foe - before_foe) {
        self.apply_hand_passives(side.other(), "onEarthRite", None, ruleset, reg);
      }
    }
    if let Some(mut d) = decision {
      d["after"] = self.decision_view(side);
      d["ok"] = json!(r.ok);
      d["note"] = json!(r.note);
      DECISIONS.with(|slot| slot.borrow_mut().as_mut().unwrap().push(d));
    }
    r
  }

  fn execute_turn_action_core(
    &mut self,
    side: Side,
    action: &Action,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> StepResult {
    let si = side.idx();
    let fi = side.other().idx();

    if ruleset.extra_pp_action_type() == Some(action.action_type.as_ref()) {
      let Some(xp_cfg) = ruleset.extra_pp.as_ref() else {
        return StepResult::err("no_extra_pp_in_ruleset");
      };
      if self.seat[si].as_str() != xp_cfg.side {
        return StepResult::err("extra_pp_not_this_seat");
      }
      let xp_grant = ruleset.extra_pp_grant();
      let xp_total = ruleset.extra_pp_total();
      let Some(x) = self.sides[si].extra_pp.as_mut() else {
        return StepResult::err("no_extra_pp_state");
      };
      if x.pending {
        return StepResult::err("extra_pp_already_pending");
      }
      if x.used_this_turn {
        return StepResult::err("extra_pp_already_used_this_turn");
      }
      if !x.available {
        return StepResult::err("extra_pp_not_available");
      }
      if x.uses >= xp_total {
        return StepResult::err("extra_pp_exhausted");
      }
      x.pending = true;
      x.available = false;
      x.used_this_turn = true;
      self.sides[si].resource = self.sides[si].resource.max(0) + xp_grant;
      return StepResult::success();
    }

    match action.action_type.as_ref() {
      "PLAY_CARD" => {
        let Some(hand_index) = action.hand_index else {
          return StepResult::err("hand_index_out_of_range");
        };
        let Some(card) = self.hands[si].get(hand_index).cloned() else {
          return StepResult::err("hand_index_out_of_range");
        };
        if matches!(card.cid_num(),90071210|90071220) {return StepResult::err("unplayable_core");}
      let play_mode = action.play_mode.as_deref().unwrap_or("normal");
        let as_card_cow = play_as_card(&card, Some(play_mode), reg);
        if play_mode != "normal" && matches!(as_card_cow, Cow::Borrowed(_)) {
          return StepResult::err("invalid_play_mode");
        }
        let as_card = as_card_cow.into_owned();
        let as_type = as_card.card_type.unwrap_or(CardType::Spell);

        let flags = if self.sides[si].emblems.is_empty() || as_type != CardType::Follower {
          0
        } else {
          emblem_static_flags(&self.sides[si], reg)
        };
        let no_enhance = (flags & EMBLEM_SUPPRESS_ENHANCE) != 0;
        let no_on_play = (flags & EMBLEM_SUPPRESS_ON_PLAY) != 0;
        let enhanced = if play_mode == "normal" && !no_enhance {
          let ec = active_enhance_cost(&card, &self.sides[si], reg);
          if ec > 0 { Some(ec) } else { None }
        } else {
          None
        };
        let pm = play_modes_fixed(&card, &self.sides[si], reg);
        let pm_cost = pm.0[..pm.1]
          .iter()
          .flatten()
          .find(|m| m.mode == play_mode)
          .map(|m| m.cost);
        let pay = if no_enhance && play_mode == "normal" {
          effective_cost(&card, &self.sides[si], reg)
        } else {
          pm_cost.unwrap_or_else(|| play_cost(&card, &self.sides[si], reg))
        };

        if pay > self.sides[si].resource {
          return StepResult::err("not_enough_resource");
        }
        // 【证据】/【土之印】护符合并进已有栏位、不占新格：满场（5 格）时也必须放行。
        let earth_kw = ruleset.earth_sigil_keyword();
        let merges_amulet = as_type == CardType::Amulet
          && ((is_evidence_amulet_card(
            as_card.tribe.as_deref().map(|v| v.as_slice()),
            as_card.keywords.as_slice(),
            as_card.card_type,
          ) && has_evidence_amulet_slot(&self.sides[si]))
            || (is_earth_sigil_amulet_card(as_card.keywords.as_slice(), as_card.card_type, earth_kw)
              && has_earth_sigil_slot(&self.sides[si], earth_kw)));
        if (as_type == CardType::Follower || as_type == CardType::Amulet)
          && self.sides[si].board.len() + self.sides[si].amulets.len() >= ruleset.board_max
          && !merges_amulet
        {
          return StepResult::err("board_full");
        }

        self.pay_resource(side, pay, ruleset);
        let played_id = card.cid_num();
        if played_id != 0 {
          Arc::make_mut(&mut self.sides[si].cold_mut().played_card_ids).push(played_id);
        }
        crate::core::dynamic::prepare_ougi(&mut self.sides[si], &as_card, self.turn_by_side[si]);
        self.hands[si].remove(hand_index);
        self.sync_hand_projection(side);

        self.with_own_hand(side, |this| {
          bump_counters(
            &mut this.sides[si],
            "PLAY_CARD",
            as_card.card_type,
            Some(as_card.name.as_ref()),
            as_card.tribe.as_deref().map(|v| v.as_slice()),
            as_card.original_cost.or(Some(as_card.cost)),
            ruleset,
            reg,
          );
        });

        let mut self_unit_snap: Option<Unit> = None;
        if as_type == CardType::Follower {
          let marks = unit_grants_for(&card, ruleset, Some(&self.sides[si]), reg);
          let body = project_unit(&as_card, &self.sides[si], reg);
          let uid = self.next_uid(side);
          let mut u = build_unit_from_card(
            &card,
            ruleset,
            reg,
            uid,
            (marks & grant_flags::RUSH) != 0 && body.0 > 0,
            Some(&self.sides[si]),
          );
          u.grants = marks;
          if card.fused > 0 {
            u.fused_count = card.fused;
          }
          if !card.fused_kinds.is_empty() {
            u.fused_kind_count = card.fused_kinds.len() as i32;
          }
          self.sides[si].board_mut().push(u.clone());
          bump_counters(
            &mut self.sides[si],
            "UNIT_ENTER",
            Some(u.card_type),
            Some(u.name.as_ref()),
            Some(u.tribe.as_slice()),
            Some(u.original_cost),
            ruleset,
            reg,
          );
          self_unit_snap = Some(u);
        } else if as_type == CardType::Amulet {
          let uid = self.next_uid(side);
          let mut aug =
            build_unit_from_card(&card, ruleset, reg, uid, false, Some(&self.sides[si]));
          aug.card_type = CardType::Amulet;
          aug.can_attack = false;
          aug.has_attacked_this_turn = true;
          aug.attack = 0;
          aug.health = 1;
          aug.max_health = 1;
          if play_mode != "normal" {
            aug.cost = as_card.cost;
            if let Some(ce) = as_card.custom_effects.clone() {
              aug.rare_mut().custom_effects = Some(ce);
            }
          }
          let cdv = effects_of_card(&as_card, reg)
            .and_then(|e| e.get("countdown"))
            .and_then(|v| v.as_f64())
            .filter(|c| c.is_finite() && *c > 0.0)
            .map(|c| c as i32);
          if cdv.is_some() {
            aug.countdown = cdv;
          }
          init_earth_sigil(&mut aug, ruleset);
          let (slot_idx, _, replaced) =
            place_amulet_with_stacking(&mut self.sides[si], aug, ruleset);
          // 异名证据接管栏位时旧卡离场：走正常收尸通道，让 11003210「本卡牌在战场上
          // 消失时，回复自己的主战者2点生命值」按裁定发动。
          if let Some(old) = replaced {
            self.settle_deaths(
              side,
              DamageOpsResult {
                foe_deaths: Vec::new(),
                self_deaths: vec![old],
                damaged: Vec::new(),
              },
              ruleset,
              reg,
            );
          }
          self_unit_snap = Some(self.sides[si].amulets[slot_idx].clone());
        }

        self.sync_hand_projection(side);
        self.sync_deck_projection(side);
        let emblems_before: HashSet<String> =
          self.sides[si].emblems.iter().map(|e| e.name.clone()).collect();
        let mut batch_spent: HashSet<String> = HashSet::new();
        self.pick_book.clear();

        let shifted_hand_index = action
          .target_hand_index
          .map(|thi| if thi > hand_index { thi - 1 } else { thi });

        if as_card.cid_num()==10134310 && !card.silenced && !no_on_play {
          for c in self.hands[si].drain(..) {
            if let Some(sc)=reg.get_by_id(&c.card_id) {
              self.piles[si].push(DeckCard::from_static(sc));
            }
          }
          self.rng.shuffle(&mut self.piles[si]);
          self.sync_hand_projection(side);
          self.sync_deck_projection(side);
        }
        let hand_start = self.hands[si].len();
        if !no_on_play {
          let ret_opts = ExpandOpts {
            phase: Some("onPlay"),
            mode_index: action.mode_index,
            mode_indexes: action.mode_indexes.as_deref(),
            enhance_paid: enhanced,
            ..ExpandOpts::default()
          };
          self.resolve_return_hand_ops(
            side,
            &as_card,
            &ret_opts,
            shifted_hand_index,
            ruleset,
            reg,
            &batch_spent,
          );

          let play_expand = ExpandOpts {
            phase: Some("onPlay"),
            chosen_target: action.target_index,
            chosen_zone: action.target_zone.as_deref(),
            mode_index: action.mode_index,
            mode_indexes: action.mode_indexes.as_deref(),
            enhance_paid: enhanced,
            ..ExpandOpts::default()
          };
          let ops = self.play_ops(&as_card, &play_expand, reg);
          if !ops.is_empty() {
            let mut bounced: Vec<BouncedUnit> = Vec::new();
            let mut copied: Vec<CopiedIntent> = Vec::new();
            let su_actor = self_unit_snap.as_ref().map(|u| {
              if u.card_type == CardType::Amulet {
                ActorRef::SelfAmulet(u.uid.clone())
              } else {
                ActorRef::SelfBoard(u.uid.clone())
              }
            });
            let deaths = self.with_own_hand(side, |this| {
              let mut rng_fn = || this.rng.next_f64();
              let (piles_own, piles_foe) = match side {
                Side::Me => (this.piles[0].as_slice(), this.piles[1].as_slice()),
                Side::Opponent => (this.piles[1].as_slice(), this.piles[0].as_slice()),
              };
              let (hc_own, hc_foe) = match side {
                Side::Me => (this.hands[0].as_slice(), this.hands[1].as_slice()),
                Side::Opponent => (this.hands[1].as_slice(), this.hands[0].as_slice()),
              };
              let (s, f) = match side {
                Side::Me => {
                  let (a, b) = this.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
                Side::Opponent => {
                  let (a, b) = this.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: Some(&card),
                entrant: None,
                attack_target: None,
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut batch_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: action.target_index,
                chosen_zone: action.target_zone.as_deref(),
                chosen_hand_index: shifted_hand_index,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: Some(&mut bounced),
                  copied: Some(&mut copied),
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(s, f, &ops, su_actor.as_ref(), ruleset, reg, &mut dmg_opts)
            });
            self.assign_new_emblem_eids(side, &emblems_before);
            self.settle_deaths(side, deaths, ruleset, reg);
            self.settle_bounced(side, &bounced, ruleset, reg);
            self.settle_copied(side, &copied, ruleset, reg);
            self.check_over();

            let added = self.with_own_hand(side, |this| {
              let uid_seq = &mut this.uid_seq;
              let mut seq_fn = || {
                let id = *uid_seq;
                *uid_seq += 1;
                format!("{}-{}", side.as_str(), id)
              };
              let mut rng_fn = || this.rng.next_f64();
              let (s, f) = split_sides_pair(&mut this.sides, side);
              apply_summon_ops(
                s,
                f,
                &ops,
                ruleset,
                reg,
                &mut seq_fn,
                su_actor.as_ref(),
                &mut batch_spent,
                &mut Some(&mut rng_fn),
              )
            });
            for a in &added {
              if a.card_type != CardType::Amulet {
                self.fire_unit_enter(side, a, None, ruleset, reg);
              }
            }
            self.check_over();
            let post_sum_opts = ExpandOpts {
              phase: Some("onPlay"),
              mode_index: action.mode_index,
              mode_indexes: action.mode_indexes.as_deref(),
              enhance_paid: enhanced,
              ..ExpandOpts::default()
            };
            self.resolve_summon_deck_ops(side, &as_card, &post_sum_opts, ruleset, reg);
            self.resolve_undead_return_ops(side, &as_card, &post_sum_opts, ruleset, reg);
            self.resolve_summon_amulet_by_roster_ops(side, &as_card, &post_sum_opts, ruleset, reg);
            let hc_for_copy = self_unit_snap
              .as_ref()
              .map(Self::detached_hand_from_unit)
              .unwrap_or_else(|| as_card.clone());
            self.resolve_summon_hand_copy_ops(
              side,
              &hc_for_copy,
              "onPlay",
              shifted_hand_index,
              ruleset,
              reg,
            );

            let su_now = self_unit_snap.as_ref().and_then(|snap| {
              self.sides[si]
                .board
                .iter()
                .find(|u| u.uid == snap.uid)
                .or_else(|| self.sides[si].amulets.iter().find(|a| a.uid == snap.uid))
                .cloned()
            });
            self.apply_to_hand_ops_full(
              side,
              &ops,
              su_now.as_ref(),
              Some(&card),
              &batch_spent,
              shifted_hand_index,
              ruleset,
              reg,
            );
            self.sync_hand_projection(side);

            self.resolve_deck_add_ops(
              side,
              &as_card,
              action.mode_index,
              action.mode_indexes.as_deref(),
              "onPlay",
              ruleset,
              reg,
            );
            self.resolve_from_destroyed_ops(
              side,
              &as_card,
              action.mode_index,
              action.mode_indexes.as_deref(),
              "onPlay",
              ruleset,
              reg,
            );
            self.apply_draw_and_settle(side, side, &ops, None, "self", &batch_spent, ruleset, reg);
            if ops
              .iter()
              .any(|o| o.get("op").and_then(|v| v.as_str()) == Some("draw") && o.get("to").and_then(|v| v.as_str()) == Some("foe"))
            {
              self.apply_draw_and_settle(
                side.other(),
                side,
                &ops,
                None,
                "foe",
                &batch_spent,
                ruleset,
                reg,
              );
            }
            self.check_over();
            self.apply_deck_ops_side(side, &ops, None, &batch_spent, None, ruleset, reg);
          }
        }

        if !no_on_play && !card.silenced {
          crate::core::card_events::modes_played(&mut self.sides[si],card.cid_num(),action);
          if as_card.cid_num()==10134310 {
            self.with_own_hand(side, |this| {
              crate::core::dynamic::bump_hand_counters(&mut this.sides[si],"spellboost",5,reg);
            });
            self.sides[si].resource=self.sides[si].max_resource;
          }
          if card.cid_num()==10474110 {
            for h in &mut self.hands[fi] {
              if h.card_type==Some(CardType::Follower) { Arc::make_mut(h).attack+=1; }
            }
            self.sync_hand_projection(side.other());
          }
          if card.cid_num()==90044310 && action.mode_index==Some(1) {
            for hc in &mut self.hands[fi] {
              let c=Arc::make_mut(hc);
              c.temp_cost_base.get_or_insert(c.cost);
              c.cost+=1;
            }
            self.sync_hand_projection(side.other());
          }
          if card.cid_num()==10104120 {
            self.piles[si].clear();
            for (id,n) in [("90004110",3),("90004120",3),("90004130",3),("90004310",1)] {
              if let Some(sc)=reg.get_by_id(id) {self.piles[si].extend(vec![DeckCard::from_static(sc);n]);}
            }
            self.rng.shuffle(&mut self.piles[si]);
          }
          if card.cid_num()==10334120 {
            for c in &mut self.piles[si] {
              if c.is_follower(ruleset) {c.cost=(c.cost-3).max(0);}
            }
            let mut indices:Vec<_>=self.hands[si].iter().enumerate().filter(|(_,c)|c.card_type==Some(CardType::Spell)).map(|(i,_)|i).collect();
            self.rng.shuffle(&mut indices);
            if let (Some(&i),Some(sc))=(indices.first(),reg.get_by_id("90034310")) {
              let mut spell=DeckCard::from_static(sc).to_hand_card(ruleset);
              spell.temp_cost_base=Some(spell.cost);
              spell.cost=0;
              self.hands[si][i]=Arc::new(spell);
            }
          }
          if matches!(card.cid_num(), 90074320 | 11013310) {
            crate::core::card_events::hand_after_play(card.cid_num(), action, &self.sides[si], &mut self.hands[si], hand_start, ruleset, reg);
            self.sync_hand_projection(side);
          }
          if card.cid_num() == 90064320 && action.target_zone.as_deref() == Some("ownAmulet") {
            crate::core::damage::hurt_leader(&mut self.sides[fi], 2);
            self.check_over();
          }
        }
        if as_type == CardType::Follower {
          if let Some(su) = self_unit_snap.as_ref().and_then(|snap| {
            self.sides[si]
              .board
              .iter()
              .find(|u| u.uid == snap.uid && u.health > 0)
              .cloned()
          }) {
            self.fire_unit_enter(side, &su, Some(&emblems_before), ruleset, reg);
            self.fire_play_minion(side, &su, ruleset, reg);
          }
        }
        let card_ent = Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            card_id: card.card_id.clone(),
            name: card.name.clone(),
            cls: card.cls.clone(),
            tribe: card.tribe.clone().unwrap_or_else(|| Arc::new(Vec::new())),
            keywords: card.keywords.clone(),
            ..Default::default()
          }),
          card_id_num: card.card_id_num,
          card_idx: card.card_idx,
          card_type: card.card_type.unwrap_or(CardType::Spell),
          cost: card.cost,
          original_cost: card.original_cost.unwrap_or(card.cost),
          attack: card.attack,
          health: card.health,
          max_health: card.health,
          ..Unit::default()
        };
        if as_type == CardType::Spell {
          self.sweep_watchers(side, "onSpellCast", &["ally"], Some(&card_ent), None, None, ruleset, reg);
        }
        if enhanced.is_some() {
          crate::core::card_events::enhance(&mut self.sides[si],card.cid_num(),self_unit_snap.as_ref().map(|u|u.uid.as_ref()));
          self.sweep_watchers(side, "onEnhanceUse", &["ally"], Some(&card_ent), None, None, ruleset, reg);
        }
        let su_for_passive = self_unit_snap.as_ref().and_then(|snap| {
          self.sides[si]
            .board
            .iter()
            .find(|u| u.uid == snap.uid)
            .or_else(|| self.sides[si].amulets.iter().find(|a| a.uid == snap.uid))
            .cloned()
        });
        self.apply_hand_passives(side, "onPlayCard", su_for_passive.as_ref(), ruleset, reg);

        // applyOwnCardPlayedCountdown
        self.apply_own_card_played_countdown(
          side,
          &card,
          self_unit_snap.as_ref().map(|u| u.uid.as_ref()),
          ruleset,
          reg,
        );

        StepResult::success()
      }

      "FUSION" => {
        let Some(hand_index) = action.hand_index else {
          return StepResult::err("hand_index_out_of_range");
        };
        let Some(card_snap) = self.hands[si].get(hand_index).cloned() else {
          return StepResult::err("hand_index_out_of_range");
        };
        let Some(fus) = effects_of_card(&card_snap, reg)
          .and_then(|e| e.get("fusion"))
          .cloned()
        else {
          return StepResult::err("card_has_no_fusion");
        };
        if card_snap.fused_this_turn {
          return StepResult::err("already_fused_this_turn");
        }
        let Some(mat_idx) = action.material_index else {
          return StepResult::err("material_missing");
        };
        if mat_idx == hand_index || mat_idx >= self.hands[si].len() {
          return StepResult::err("material_missing");
        }
        let mat = self.hands[si][mat_idx].clone();
        if !fusion_material_ok(&mat, fus.get("material").and_then(|v| v.as_str())) {
          return StepResult::err("material_type_mismatch");
        }
        let pay = fus.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if pay > self.sides[si].resource {
          return StepResult::err("not_enough_resource");
        }

        self.pay_resource(side, pay, ruleset);
        self.hands[si].remove(mat_idx);
        let new_card_idx = if mat_idx < hand_index {
          hand_index - 1
        } else {
          hand_index
        };
        if let Some(c_arc) = self.hands[si].get_mut(new_card_idx) {
          let c = Arc::make_mut(c_arc);
          c.fused += 1;
          c.fused_this_turn = true;
          if !mat.card_id.is_empty() && !c.fused_kinds.iter().any(|k| k == mat.card_id.as_ref()) {
            c.fused_kinds.push(mat.card_id.to_string());
          }
          crate::core::dynamic::transform_artifact(c,&mat,ruleset,reg);
        }
        self.sync_hand_projection(side);

        if let Some(on_fuse) = fus.get("onFuse").filter(|v| v.is_object()) {
          let wrap = json!({ "onPlay": on_fuse });
          let fuse_ops = expand_effects(Some(&wrap), &ExpandOpts::default(), reg);
          if !fuse_ops.is_empty() {
            let mut fuse_spent = HashSet::new();
            let deaths = {
              let mut rng_fn = || self.rng.next_f64();
              let (piles_own, piles_foe) = match side {
                Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
                Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
              };
              let (hc_own, hc_foe) = match side {
                Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
                Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
              };
              let (s, f) = match side {
                Side::Me => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
                Side::Opponent => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: None,
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut fuse_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: None,
                chosen_zone: None,
                chosen_hand_index: None,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: None,
                  copied: None,
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(s, f, &fuse_ops, None, ruleset, reg, &mut dmg_opts)
            };
            self.settle_deaths(side, deaths, ruleset, reg);

            let fuse_added = {
              let uid_seq = &mut self.uid_seq;
              let mut seq_fn = || {
                let id = *uid_seq;
                *uid_seq += 1;
                format!("{}-{}", side.as_str(), id)
              };
              let mut rng_fn = || self.rng.next_f64();
              let (s, f) = split_sides_pair(&mut self.sides, side);
              apply_summon_ops(
                s,
                f,
                &fuse_ops,
                ruleset,
                reg,
                &mut seq_fn,
                None,
                &mut fuse_spent,
                &mut Some(&mut rng_fn),
              )
            };
            for a in &fuse_added {
              if a.card_type != CardType::Amulet {
                self.fire_unit_enter(side, a, None, ruleset, reg);
              }
            }
            self.check_over();
          }
        }

        let mat_unit = Self::detached_hand_from_unit(&Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            card_id: mat.card_id.clone(),
            name: mat.name.clone(),
            cls: mat.cls.clone(),
            tribe: mat.tribe.clone().unwrap_or_else(|| Arc::new(Vec::new())),
            keywords: mat.keywords.clone(),
            ..Default::default()
          }),
          card_type: mat.card_type.unwrap_or(CardType::Follower),
          cost: mat.cost,
          original_cost: mat.original_cost.unwrap_or(mat.cost),
          attack: mat.attack,
          health: mat.health,
          ..Unit::default()
        });
        let fake_u = Unit {
          identity: std::sync::Arc::new(crate::core::state::UnitIdentity {
            uid: empty_arc_str(),
            card_id: mat_unit.card_id,
            name: mat_unit.name,
            cls: mat_unit.cls,
            tribe: mat_unit.tribe.unwrap_or_else(|| Arc::new(Vec::new())),
            keywords: mat_unit.keywords,
          }),
          card_type: mat_unit.card_type.unwrap_or(CardType::Follower),
          cost: mat_unit.cost,
          original_cost: mat_unit.original_cost.unwrap_or(mat_unit.cost),
          attack: mat_unit.attack,
          health: mat_unit.health,
          ..Unit::default()
        };
        self.sweep_watchers(side, "onFuse", &["ally"], Some(&fake_u), None, None, ruleset, reg);
        StepResult::success()
      }

      "ACTIVATE" => {
        let Some(u_idx) = action.amulet_index.or(action.attacker_index) else {
          return StepResult::err("unit_missing");
        };
        let Some(u_snap) = self.sides[si].amulets.get(u_idx).cloned() else {
          return StepResult::err("unit_missing");
        };
        let Some(act) = effects_of_unit(&u_snap, reg)
          .and_then(|e| e.get("activate"))
          .cloned()
        else {
          return StepResult::err("card_has_no_activate");
        };
        if u_snap.has_activated_this_turn {
          return StepResult::err("already_activated_this_turn");
        }
        let pay = act.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
        if pay > self.sides[si].resource {
          return StepResult::err("not_enough_resource");
        }

        self.pay_resource(side, pay, ruleset);
        self.sides[si].amulets_mut()[u_idx].has_activated_this_turn = true;
        if u_snap.tribe.is_empty() {
          self.sides[si].activated_tribes_this_turn.push_str("*");
        } else {
          for t in u_snap.tribe.iter() {
            self.sides[si].activated_tribes_this_turn.push_str(t);
          }
        }

        if u_snap.cid_num()==10352210 {
          crate::core::card_events::modes_played(&mut self.sides[si],10352210,action);
        }
        let ops = expand_effects(
          effects_of_unit(&u_snap, reg),
          &ExpandOpts {
            phase: Some("onActivate"),
            mode_index: action.mode_index,
            mode_indexes: action.mode_indexes.as_deref(),
            chosen_target: action.target_index,
            chosen_zone: action.target_zone.as_deref(),
            ..ExpandOpts::default()
          },
          reg,
        );
        if !ops.is_empty() {
          let mut act_spent = HashSet::new();
          let u_actor = ActorRef::SelfAmulet(u_snap.uid.clone());
          let deaths = {
            let mut rng_fn = || self.rng.next_f64();
            let (piles_own, piles_foe) = match side {
              Side::Me => (self.piles[0].as_slice(), self.piles[1].as_slice()),
              Side::Opponent => (self.piles[1].as_slice(), self.piles[0].as_slice()),
            };
            let (hc_own, hc_foe) = match side {
              Side::Me => (self.hands[0].as_slice(), self.hands[1].as_slice()),
              Side::Opponent => (self.hands[1].as_slice(), self.hands[0].as_slice()),
            };
            let (s, f) = match side {
              Side::Me => {
                let (a, b) = self.sides.split_at_mut(1);
                (&mut a[0], &mut b[0])
              }
              Side::Opponent => {
                let (a, b) = self.sides.split_at_mut(1);
                (&mut b[0], &mut a[0])
              }
            };
            let mut dmg_opts = DamageOpts {
              card: None,
              entrant: None,
              attack_target: None,
              attack_leader: false,
              skip_after_undead_return: false,
              spent: &mut act_spent,
              hand_cards_own: Some(hc_own),
              hand_cards_foe: Some(hc_foe),
              chosen_target: action.target_index,
              chosen_zone: action.target_zone.as_deref(),
              chosen_hand_index: None,
              full: Some(DamageFullCtx {
                rng: Some(&mut rng_fn),
                piles_own: Some(piles_own),
                piles_foe: Some(piles_foe),
                bounced: None,
                copied: None,
                deck_vanished: 0,
              }),
            };
            apply_damage_ops(s, f, &ops, Some(&u_actor), ruleset, reg, &mut dmg_opts)
          };
          self.settle_deaths(side, deaths, ruleset, reg);

          let act_added = {
            let uid_seq = &mut self.uid_seq;
            let mut seq_fn = || {
              let id = *uid_seq;
              *uid_seq += 1;
              format!("{}-{}", side.as_str(), id)
            };
            let mut rng_fn = || self.rng.next_f64();
            let (s, f) = split_sides_pair(&mut self.sides, side);
            apply_summon_ops(
              s,
              f,
              &ops,
              ruleset,
              reg,
              &mut seq_fn,
              Some(&u_actor),
              &mut act_spent,
              &mut Some(&mut rng_fn),
            )
          };
          for a in &act_added {
            if a.card_type != CardType::Amulet {
              self.fire_unit_enter(side, a, None, ruleset, reg);
            }
          }

          let u_cur = self.sides[si]
            .amulets
            .iter()
            .find(|a| a.uid == u_snap.uid)
            .cloned();
          self.apply_to_hand_ops_full(
            side,
            &ops,
            u_cur.as_ref(),
            None,
            &act_spent,
            action.hand_index,
            ruleset,
            reg,
          );
          self.sync_hand_projection(side);
          self.apply_draw_and_settle(
            side,
            side,
            &ops,
            u_cur.as_ref(),
            "self",
            &act_spent,
            ruleset,
            reg,
          );
          self.apply_deck_ops_side(side, &ops, u_cur.as_ref(), &act_spent, None, ruleset, reg);
          self.check_over();
        }

        let u_for_watch = self.sides[si]
          .amulets
          .iter()
          .find(|a| a.uid == u_snap.uid)
          .cloned()
          .unwrap_or_else(|| u_snap.clone());
        self.sweep_watchers(
          side,
          "onAllyActivate",
          &["ally"],
          Some(&u_for_watch),
          None,
          None,
          ruleset,
          reg,
        );
        self.apply_hand_passives(side, "onAllyActivate", Some(&u_for_watch), ruleset, reg);

        if act.get("selfDestroy").and_then(|v| v.as_bool()) == Some(true) {
          let removed = {
            let ams = self.sides[si].amulets_mut();
            ams
              .iter()
              .position(|a| a.uid == u_snap.uid)
              .map(|pos| ams.remove(pos))
          };
          if let Some(dead_u) = removed {
            self.settle_deaths(
              side,
              DamageOpsResult {
                foe_deaths: Vec::new(),
                self_deaths: vec![dead_u],
                damaged: Vec::new(),
              },
              ruleset,
              reg,
            );
          }
        }
        StepResult::success()
      }

      "ATTACK" => {
        let Some(att_idx) = action.attacker_index else {
          return StepResult::err("attacker_missing");
        };
        let Some(a_snap) = self.sides[si].board.get(att_idx).cloned() else {
          return StepResult::err("attacker_missing");
        };
        if !a_snap.can_attack || a_snap.attack <= 0 {
          return StepResult::err("cannot_attack");
        }
        if cannot_attack_at_all(&a_snap) {
          return StepResult::err("cannot_attack_by_effect");
        }

        let a_uid = a_snap.uid.clone();
        if action.target_kind.as_deref() == Some("LEADER") {
          if !has_grant(&a_snap, grant_flags::IGNORE_GUARD)
            && self.sides[fi].board.iter().any(is_active_guard)
          {
            return StepResult::err("guard_blocks_leader");
          }
          if !can_hit_leader_unit(&a_snap) {
            return StepResult::err("rush_cannot_hit_leader");
          }
          let atk_ops = expand_effects(
            effects_for(&a_snap.card_id, reg),
            &ExpandOpts {
              phase: Some("onAttack"),
              ..ExpandOpts::default()
            },
            reg,
          );
          if !atk_ops.is_empty() {
            let a_actor = ActorRef::SelfBoard(a_uid.clone());
            let mut atk_spent = HashSet::new();
            let deaths = {
              let mut rng_fn = || self.rng.next_f64();
              let (piles_own, piles_foe) = split_piles_pair(&self.piles, side);
              let (hc_own, hc_foe) = split_hands_pair(&self.hands, side);
              let (s, f) = match side {
                Side::Me => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
                Side::Opponent => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: None,
                attack_leader: true,
                skip_after_undead_return: false,
                spent: &mut atk_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: None,
                chosen_zone: None,
                chosen_hand_index: None,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: None,
                  copied: None,
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(s, f, &atk_ops, Some(&a_actor), ruleset, reg, &mut dmg_opts)
            };
            self.settle_deaths(side, deaths, ruleset, reg);
          }

          if let Some(a_cur) = self.sides[si].board.iter().find(|u| u.uid == a_uid).cloned() {
            self.fire_attack_watchers(side, &a_cur, true, ruleset, reg);
          } else {
            self.fire_attack_watchers(side, &a_snap, true, ruleset, reg);
          }

          let (cur_atk, has_drain) = self.sides[si]
            .board
            .iter()
            .find(|u| u.uid == a_uid)
            .map_or((a_snap.attack, has_grant(&a_snap, grant_flags::DRAIN)), |u| {
              (u.attack, has_grant(u, grant_flags::DRAIN))
            });
          let dealt = hurt_leader(&mut self.sides[fi], cur_atk);
          if has_drain {
            let cap = self.sides[si].max_health.max(self.sides[si].health);
            self.sides[si].health = (self.sides[si].health + dealt).min(cap);
          }
          self.sides[si].attacked_leader_this_turn = true;
          self.sides[si].attacked_this_turn = true;
        } else {
          if !attack_policy_of(&a_snap).followers {
            return StepResult::err("cannot_attack_follower_by_effect");
          }
          let Some(tgt_idx) = action.target_index else {
            return StepResult::err("target_missing");
          };
          let Some(d_snap) = self.sides[fi].board.get(tgt_idx).cloned() else {
            return StepResult::err("target_missing");
          };
          if !has_grant(&a_snap, grant_flags::IGNORE_GUARD)
            && self.sides[fi].board.iter().any(is_active_guard)
            && !is_active_guard(&d_snap)
          {
            return StepResult::err("must_attack_guard");
          }
          if has_grant(&d_snap, grant_flags::WARD) || has_grant(&d_snap, grant_flags::STEALTH) {
            return StepResult::err("target_untargetable");
          }

          let d_uid = d_snap.uid.clone();
          let a_actor = ActorRef::SelfBoard(a_uid.clone());
          let d_actor = ActorRef::FoeBoard(d_uid.clone());

          let atk_ops = expand_effects(
            effects_for(&a_snap.card_id, reg),
            &ExpandOpts {
              phase: Some("onAttack"),
              ..ExpandOpts::default()
            },
            reg,
          );
          if !atk_ops.is_empty() {
            let mut atk_spent = HashSet::new();
            let deaths = {
              let mut rng_fn = || self.rng.next_f64();
              let (piles_own, piles_foe) = split_piles_pair(&self.piles, side);
              let (hc_own, hc_foe) = split_hands_pair(&self.hands, side);
              let (s, f) = match side {
                Side::Me => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
                Side::Opponent => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: Some(&d_actor),
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut atk_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: None,
                chosen_zone: None,
                chosen_hand_index: None,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: None,
                  copied: None,
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(s, f, &atk_ops, Some(&a_actor), ruleset, reg, &mut dmg_opts)
            };
            self.settle_deaths(side, deaths, ruleset, reg);
          }

          if let Some(a_cur) = self.sides[si].board.iter().find(|u| u.uid == a_uid).cloned() {
            self.fire_attack_watchers(side, &a_cur, false, ruleset, reg);
          } else {
            self.fire_attack_watchers(side, &a_snap, false, ruleset, reg);
          }

          let clash_self = expand_effects(
            effects_for(&a_snap.card_id, reg),
            &ExpandOpts {
              phase: Some("onClash"),
              ..ExpandOpts::default()
            },
            reg,
          );
          let clash_foe = expand_effects(
            effects_for(&d_snap.card_id, reg),
            &ExpandOpts {
              phase: Some("onClash"),
              ..ExpandOpts::default()
            },
            reg,
          );
          if !clash_self.is_empty() {
            let mut cs_spent = HashSet::new();
            let deaths = {
              let mut rng_fn = || self.rng.next_f64();
              let (piles_own, piles_foe) = split_piles_pair(&self.piles, side);
              let (hc_own, hc_foe) = split_hands_pair(&self.hands, side);
              let (s, f) = match side {
                Side::Me => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
                Side::Opponent => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: Some(&d_actor),
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut cs_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: None,
                chosen_zone: None,
                chosen_hand_index: None,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: None,
                  copied: None,
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(s, f, &clash_self, Some(&a_actor), ruleset, reg, &mut dmg_opts)
            };
            self.settle_deaths(side, deaths, ruleset, reg);
          }
          if !clash_foe.is_empty()
            && self.sides[fi].board.iter().any(|u| u.uid == d_uid && u.health > 0)
            && self.sides[si].board.iter().any(|u| u.uid == a_uid && u.health > 0)
          {
            let mut cf_spent = HashSet::new();
            let d_as_self = ActorRef::SelfBoard(d_uid.clone());
            let a_as_foe = ActorRef::FoeBoard(a_uid.clone());
            let deaths = {
              let mut rng_fn = || self.rng.next_f64();
              let foe_side = side.other();
              let (piles_own, piles_foe) = split_piles_pair(&self.piles, foe_side);
              let (hc_own, hc_foe) = split_hands_pair(&self.hands, foe_side);
              let (f_as_self, s_as_foe) = match side {
                Side::Me => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut b[0], &mut a[0])
                }
                Side::Opponent => {
                  let (a, b) = self.sides.split_at_mut(1);
                  (&mut a[0], &mut b[0])
                }
              };
              let mut dmg_opts = DamageOpts {
                card: None,
                entrant: None,
                attack_target: Some(&a_as_foe),
                attack_leader: false,
                skip_after_undead_return: false,
                spent: &mut cf_spent,
                hand_cards_own: Some(hc_own),
                hand_cards_foe: Some(hc_foe),
                chosen_target: None,
                chosen_zone: None,
                chosen_hand_index: None,
                full: Some(DamageFullCtx {
                  rng: Some(&mut rng_fn),
                  piles_own: Some(piles_own),
                  piles_foe: Some(piles_foe),
                  bounced: None,
                  copied: None,
                  deck_vanished: 0,
                }),
              };
              apply_damage_ops(
                f_as_self,
                s_as_foe,
                &clash_foe,
                Some(&d_as_self),
                ruleset,
                reg,
                &mut dmg_opts,
              )
            };
            self.settle_deaths(side.other(), deaths, ruleset, reg);
          }

          self.sides[si].attacked_this_turn = true;
          let a_pos = self.sides[si].board.iter().position(|u| u.uid == a_uid && u.health > 0);
          let d_pos = self.sides[fi].board.iter().position(|u| u.uid == d_uid && u.health > 0);
          if let (Some(ai), Some(di)) = (a_pos, d_pos) {
            let mut clash_damaged: Vec<ActorRef> = Vec::new();
            let (a_atk, a_bar, a_drain, a_bane, a_sevo) = {
              let a = &self.sides[si].board[ai];
              (
                a.attack,
                has_grant(a, grant_flags::BARRIER),
                has_grant(a, grant_flags::DRAIN),
                has_grant(a, grant_flags::DESTROY | grant_flags::BANE),
                a.super_evolved,
              )
            };
            let (d_atk, d_bar, d_bane, d_immune_dest) = {
              let d = &self.sides[fi].board[di];
              (
                d.attack,
                has_grant(d, grant_flags::BARRIER),
                has_grant(d, grant_flags::DESTROY | grant_flags::BANE),
                has_grant(d, grant_flags::IMMUNE_DESTROY),
              )
            };
            let mut defender_died = damage_unit(&mut self.sides[fi].board_mut()[di], a_atk);
            damage_unit(&mut self.sides[si].board_mut()[ai], d_atk);
            if !d_bar && a_atk > 0 {
              clash_damaged.push(ActorRef::FoeBoard(d_uid.clone()));
            }
            if !a_bar && d_atk > 0 {
              clash_damaged.push(ActorRef::SelfBoard(a_uid.clone()));
            }
            if a_drain && !d_bar {
              let cap = self.sides[si].max_health.max(self.sides[si].health);
              self.sides[si].health = (self.sides[si].health + a_atk).min(cap);
            }
            if !defender_died && a_bane && !d_immune_dest {
              self.sides[fi].board_mut()[di].health = 0;
              defender_died = true;
            }
            let a_immune_dest = has_grant(&self.sides[si].board[ai], grant_flags::IMMUNE_DESTROY);
            if self.sides[si].board[ai].health > 0
              && d_atk > 0
              && !a_bar
              && d_bane
              && !a_immune_dest
            {
              self.sides[si].board_mut()[ai].health = 0;
            }
            if SUPER_EVOLVE_ATTACK_DAMAGE && defender_died && a_sevo {
              hurt_leader(&mut self.sides[fi], 1);
            }

            let mut dead_foe = Vec::new();
            let fb = self.sides[fi].board_mut();
            let mut k = 0;
            while k < fb.len() {
              if fb[k].health <= 0 {
                dead_foe.push(fb.remove(k));
              } else {
                k += 1;
              }
            }
            let mut dead_self = Vec::new();
            let sb = self.sides[si].board_mut();
            let mut k = 0;
            while k < sb.len() {
              if sb[k].health <= 0 {
                dead_self.push(sb.remove(k));
              } else {
                k += 1;
              }
            }
            self.settle_deaths(
              side,
              DamageOpsResult {
                foe_deaths: dead_foe,
                self_deaths: dead_self,
                damaged: clash_damaged,
              },
              ruleset,
              reg,
            );
          }
        }

        if let Some(pos) = self.sides[si].board.iter().position(|u| u.uid == a_uid) {
          let sb = self.sides[si].board_mut();
          let u = &mut sb[pos];
          spend_attack(u);
          if (u.grants & grant_flags::STEALTH) != 0 {
            u.grants &= !grant_flags::STEALTH;
          }
          if (u.temp_grants & grant_flags::STEALTH) != 0 {
            u.temp_grants &= !grant_flags::STEALTH;
          }
        }
        self.check_over();
        StepResult::success()
      }

      "EVOLVE" => {
        let Some(u_idx) = action.attacker_index else {
          return StepResult::err("unit_missing");
        };
        let Some(u_snap) = self.sides[si].board.get(u_idx).cloned() else {
          return StepResult::err("unit_missing");
        };
        if u_snap.evolved {
          return StepResult::err("already_evolved");
        }
        if self.sides[si].evolved_this_turn {
          return StepResult::err("already_evolved_this_turn");
        }
        let Some(evo) = ruleset.evolution.as_ref() else {
          return StepResult::err("ruleset_has_no_evolution");
        };
        let super_mode = action.mode.as_deref() == Some("super");
        let Some(spec) = (if super_mode {
          evo.super_evolve.as_ref()
        } else {
          evo.evolve.as_ref()
        }) else {
          return StepResult::err("mode_not_in_ruleset");
        };
        let need_turn = if self.seat[si] == Seat::Second {
          spec.from_turn_second
        } else {
          spec.from_turn_first
        };
        if self.turn_by_side[si] < need_turn {
          return StepResult::err("evolution_not_open");
        }
        let pool_rem = if super_mode {
          self.sides[si].sep_remaining
        } else {
          self.sides[si].ep_remaining
        };
        if pool_rem <= 0 {
          return StepResult::err("no_evolution_point");
        }

        if super_mode {
          self.sides[si].sep_remaining -= 1;
        } else {
          self.sides[si].ep_remaining -= 1;
        }
        {
          let u = &mut self.sides[si].board_mut()[u_idx];
          u.attack += spec.atk;
          u.max_health += spec.life;
          u.health += spec.life;
          u.evolved = true;
          if super_mode {
            u.super_evolved = true;
            if SUPER_EVOLVE_IMMUNE {
              u.temp_grants |= grant_flags::IMMUNE_DAMAGE | grant_flags::IMMUNE_DESTROY;
            }
          }
          u.grants |= spec.grants_mask;
          if (spec.grants_mask & grant_flags::RUSH) != 0 {
            u.can_attack = !u.has_attacked_this_turn;
          }
        }
        if super_mode && !u_snap.silenced && u_snap.cid_num()==10354110 && self.hands[si].len()<hand_max_of(ruleset) {
          if let Some(sc)=action.target_index.and_then(|i|self.sides[fi].board.get(i)).and_then(|u|reg.get_by_id(&u.card_id)) {
            self.hands[si].push(Arc::new(DeckCard::from_static(sc).to_hand_card(ruleset)));
            self.sync_hand_projection(side);
          }
        }
        self.sides[si].evolved_this_turn = true;
        crate::core::damage::evolve_stat_events(&mut self.sides[si],u_idx,super_mode);

        if !u_snap.silenced && u_snap.cid_num() == 10514110 {
          let mut ids: Vec<_> = (0..self.piles[fi].len()).collect();
          self.rng.shuffle(&mut ids);
          self.hands[si].clear();
          for i in ids.into_iter().take(5.min(hand_max_of(ruleset))) {
            self.hands[si].push(Arc::new(self.piles[fi][i].to_hand_card(ruleset)));
          }
          self.sync_hand_projection(side);
        }
        self.settle_unit_evolve_effects(
          side,
          &u_snap,
          action.mode.as_deref(),
          super_mode,
          action.target_index,
          action.target_zone.as_deref(),
          action.mode_index,
          action.mode_indexes.as_deref(),
          ruleset,
          reg,
          true,
        );
        StepResult::success()
      }

      "END_TURN" => {
        self.resolve_turn_end(side, ruleset, reg);
        StepResult::success()
      }

      _ => StepResult::err("unsupported_action_type"),
    }
  }

  #[allow(clippy::too_many_arguments)]
  fn settle_unit_evolve_effects(
    &mut self,
    side: Side,
    u_snap: &Unit,
    mode_str: Option<&str>,
    super_mode: bool,
    chosen_target: Option<usize>,
    chosen_zone: Option<&str>,
    mode_index: Option<usize>,
    mode_indexes: Option<&[usize]>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
    bump_evolve_counter: bool,
  ) {
    let si = side.idx();
    let u_uid = u_snap.uid.clone();
    if !u_snap.silenced {
      if u_snap.cid_num() == 10624120 {
        crate::core::card_events::sword_evolve(&mut self.sides[si]);
      }
      let evo_phases = evolution_phases(effects_of_unit(u_snap, reg), mode_str);
      let fake_hc = Self::detached_hand_from_unit(u_snap);

      for phase in evo_phases {
        let evo_ops = expand_effects(
          effects_of_unit(u_snap, reg),
          &ExpandOpts {
            phase: Some(phase),
            chosen_target,
            chosen_zone,
            mode_index,
            mode_indexes,
            ..ExpandOpts::default()
          },
          reg,
        );
        if evo_ops.is_empty() {
          continue;
        }
        let mut evo_spent = HashSet::new();
        let vanished_cnt = self
          .apply_deck_ops_side(
            side,
            &evo_ops,
            Some(u_snap),
            &evo_spent,
            Some("vanishDeck"),
            ruleset,
            reg,
          )
          .vanished;
        let mut bounced: Vec<BouncedUnit> = Vec::new();
        let mut copied: Vec<CopiedIntent> = Vec::new();
        let u_actor = ActorRef::SelfBoard(u_uid.clone());
        let evo_deaths = self.with_own_hand(side, |this| {
          let mut rng_fn = || this.rng.next_f64();
          let (piles_own, piles_foe) = split_piles_pair(&this.piles, side);
          let (hc_own, hc_foe) = split_hands_pair(&this.hands, side);
          let (s, f) = split_sides_pair(&mut this.sides, side);
          let mut dmg_opts = DamageOpts {
            card: None,
            entrant: None,
            attack_target: None,
            attack_leader: false,
            skip_after_undead_return: false,
            spent: &mut evo_spent,
            hand_cards_own: Some(hc_own),
            hand_cards_foe: Some(hc_foe),
            chosen_target,
            chosen_zone,
            chosen_hand_index: None,
            full: Some(DamageFullCtx {
              rng: Some(&mut rng_fn),
              piles_own: Some(piles_own),
              piles_foe: Some(piles_foe),
              bounced: Some(&mut bounced),
              copied: Some(&mut copied),
              deck_vanished: vanished_cnt,
            }),
          };
          apply_damage_ops(s, f, &evo_ops, Some(&u_actor), ruleset, reg, &mut dmg_opts)
        });
        self.settle_deaths(side, evo_deaths, ruleset, reg);
        self.settle_bounced(side, &bounced, ruleset, reg);
        self.settle_copied(side, &copied, ruleset, reg);

        let evo_added = self.with_own_hand(side, |this| {
          let uid_seq = &mut this.uid_seq;
          let mut seq_fn = || {
            let id = *uid_seq;
            *uid_seq += 1;
            format!("{}-{}", side.as_str(), id)
          };
          let mut rng_fn = || this.rng.next_f64();
          let (s, f) = split_sides_pair(&mut this.sides, side);
          apply_summon_ops(
            s,
            f,
            &evo_ops,
            ruleset,
            reg,
            &mut seq_fn,
            Some(&u_actor),
            &mut evo_spent,
            &mut Some(&mut rng_fn),
          )
        });
        for a in &evo_added {
          if a.card_type != CardType::Amulet {
            self.fire_unit_enter(side, a, None, ruleset, reg);
          }
        }
        let evo_sd_opts = ExpandOpts {
          phase: Some(phase),
          chosen_target,
          chosen_zone,
          mode_index,
          mode_indexes,
          ..ExpandOpts::default()
        };
        self.resolve_summon_deck_ops(side, &fake_hc, &evo_sd_opts, ruleset, reg);
        self.resolve_summon_hand_copy_ops(side, &fake_hc, phase, None, ruleset, reg);

        let su_now = self.sides[si].board.iter().find(|x| x.uid == u_uid).cloned();
        self.apply_to_hand_ops_full(
          side,
          &evo_ops,
          su_now.as_ref(),
          None,
          &evo_spent,
          None,
          ruleset,
          reg,
        );
        self.sync_hand_projection(side);
        self.resolve_deck_add_ops_simple(side, &fake_hc, phase, ruleset, reg);
        self.resolve_from_destroyed_ops_simple(side, &fake_hc, phase, ruleset, reg);
        self.resolve_undead_return_ops_simple(side, &fake_hc, Some(phase), ruleset, reg);
        self.apply_draw_and_settle(
          side,
          side,
          &evo_ops,
          su_now.as_ref(),
          "self",
          &evo_spent,
          ruleset,
          reg,
        );
        self.apply_deck_ops_side(side, &evo_ops, su_now.as_ref(), &evo_spent, None, ruleset, reg);
        self.check_over();
      }
    }
    crate::core::dynamic::boost_ougi(&mut self.hands[si], 1);
    if bump_evolve_counter {
      bump_counters(&mut self.sides[si], "EVOLVE", None, None, None, None, ruleset, reg);
    }

    let u_cur = self.sides[si]
      .board
      .iter()
      .find(|x| x.uid == u_uid)
      .cloned()
      .unwrap_or_else(|| u_snap.clone());
    self.apply_hand_passives(side, "onAllyEvolve", Some(&u_cur), ruleset, reg);
    if super_mode {
      self.apply_hand_passives(side, "onAllySuperEvolve", Some(&u_cur), ruleset, reg);
      self.apply_hand_passives(side.other(), "onEnemySuperEvolve", Some(&u_cur), ruleset, reg);
    }
  }

  fn apply_own_card_played_countdown(
    &mut self,
    side: Side,
    played: &HandCard,
    entrant_uid: Option<&str>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) {
    let si = side.idx();
    let fi = side.other().idx();
    if self.sides[si].amulets.is_empty() {
      return;
    }
    let has_cd_dec = |a: &Unit| -> bool {
      if a.silenced || a.countdown.is_none() {
        return false;
      }
      if a.custom_effects().is_none() {
        if let Some(sc) = a
          .card_idx
          .and_then(|i| reg.cards.get(i as usize))
          .or_else(|| reg.get_by_id(&a.card_id))
        {
          return sc.has_own_card_played_countdown;
        }
      }
      effects_for(&a.card_id, reg)
        .or_else(|| effects_of_unit(a, reg))
        .and_then(|e| e.get("onOwnCardPlayed"))
        .and_then(|p| p.get("countdownDec"))
        .and_then(|v| v.as_array())
        .is_some_and(|arr| !arr.is_empty())
    };
    if !self.sides[si].amulets.iter().any(&has_cd_dec) {
      return;
    }
    let x = played.original_cost.unwrap_or(played.cost);
    let match_at = |list: &[Unit]| -> bool {
      list
        .iter()
        .any(|u| entrant_uid.is_none_or(|eu| u.uid.as_ref() != eu) && u.original_cost == x)
    };
    let any_match = match_at(&self.sides[si].board)
      || match_at(&self.sides[si].amulets)
      || match_at(&self.sides[fi].board)
      || match_at(&self.sides[fi].amulets);
    if !any_match {
      return;
    }

    let mut dying_idxs: Vec<usize> = Vec::new();
    for (i, a) in self.sides[si].amulets_mut().iter_mut().enumerate() {
      if !has_cd_dec(a) {
        continue;
      }
      let Some(cd) = a.countdown else { continue };
      a.countdown = Some(cd - 1);
      if cd - 1 <= 0 {
        dying_idxs.push(i);
      }
    }
    if dying_idxs.is_empty() {
      return;
    }
    dying_idxs.sort_unstable_by(|a, b| b.cmp(a));
    let mut dying = Vec::with_capacity(dying_idxs.len());
    {
      let ams = self.sides[si].amulets_mut();
      for i in dying_idxs {
        dying.push(ams.remove(i));
      }
    }
    dying.reverse();
    self.settle_deaths(
      side,
      DamageOpsResult {
        foe_deaths: Vec::new(),
        self_deaths: dying,
        damaged: Vec::new(),
      },
      ruleset,
      reg,
    );
  }

  /// 对齐 `src/adapter/mock-game.js` L2335-2389 `chooseOpponentAction`。
  pub fn choose_builtin_opponent_action(&self, ruleset: &Ruleset) -> Action {
    let s = &self.sides[1];
    let foe = &self.sides[0];
    let hand = &self.hands[1];

    let mut best: Option<usize> = None;
    for (i, c) in hand.iter().enumerate() {
      if c.cost > s.resource {
        continue;
      }
      let ty = c.card_type.unwrap_or(CardType::Spell);
      if (ty == CardType::Follower || ty == CardType::Amulet)
        && s.board.len() + s.amulets.len() >= ruleset.board_max
      {
        // 【证据】/【土之印】护符合并进已有栏位、不占新格：满场也能打（与 legality 同口径）。
        let earth_kw = ruleset.earth_sigil_keyword();
        let merges_amulet = ty == CardType::Amulet
          && ((is_evidence_amulet_card(
            c.tribe.as_deref().map(|v| v.as_slice()),
            c.keywords.as_slice(),
            c.card_type,
          ) && has_evidence_amulet_slot(s))
            || (is_earth_sigil_amulet_card(c.keywords.as_slice(), c.card_type, earth_kw)
              && has_earth_sigil_slot(s, earth_kw)));
        if !merges_amulet {
          continue;
        }
      }
      if best.is_none_or(|b| c.cost > hand[b].cost) {
        best = Some(i);
      }
    }
    if let Some(bi) = best {
      return Action {
        action_type: Cow::Borrowed("PLAY_CARD"),
        hand_index: Some(bi),
        card_id: Some(hand[bi].card_id.clone()),
        card_id_num: hand[bi].card_id_num,
        ..Action::default()
      };
    }

    for (ai, a) in s.board.iter().enumerate() {
      if !a.can_attack || a.attack <= 0 || cannot_attack_at_all(a) {
        continue;
      }
      let guards: Vec<usize> = foe
        .board
        .iter()
        .enumerate()
        .filter(|(_, u)| is_active_guard(u))
        .map(|(i, _)| i)
        .collect();
      if !guards.is_empty() {
        let ti = guards
          .iter()
          .copied()
          .find(|&i| foe.board[i].health <= a.attack)
          .unwrap_or_else(|| {
            *guards
              .iter()
              .min_by_key(|&&i| foe.board[i].health)
              .unwrap()
          });
        return Action {
          action_type: Cow::Borrowed("ATTACK"),
          attacker_index: Some(ai),
          target_kind: Some(Cow::Borrowed("UNIT")),
          target_index: Some(ti),
          ..Action::default()
        };
      }

      let tradeable: Vec<usize> = foe
        .board
        .iter()
        .enumerate()
        .filter(|(_, u)| {
          !has_grant(u, grant_flags::WARD | grant_flags::STEALTH)
            && u.health <= a.attack
            && u.attack < a.health
        })
        .map(|(i, _)| i)
        .collect();
      if !tradeable.is_empty() {
        let ti = *tradeable
          .iter()
          .min_by(|&&x, &&y| foe.board[y].attack.cmp(&foe.board[x].attack))
          .unwrap();
        return Action {
          action_type: Cow::Borrowed("ATTACK"),
          attacker_index: Some(ai),
          target_kind: Some(Cow::Borrowed("UNIT")),
          target_index: Some(ti),
          ..Action::default()
        };
      }

      if can_hit_leader_unit(a) {
        return Action {
          action_type: Cow::Borrowed("ATTACK"),
          attacker_index: Some(ai),
          target_kind: Some(Cow::Borrowed("LEADER")),
          ..Action::default()
        };
      }

      let pool: Vec<usize> = foe
        .board
        .iter()
        .enumerate()
        .filter(|(_, u)| !has_grant(u, grant_flags::WARD | grant_flags::STEALTH))
        .map(|(i, _)| i)
        .collect();
      if !pool.is_empty() {
        let ti = *pool
          .iter()
          .min_by_key(|&&i| (foe.board[i].health, foe.board[i].attack))
          .unwrap();
        return Action {
          action_type: Cow::Borrowed("ATTACK"),
          attacker_index: Some(ai),
          target_kind: Some(Cow::Borrowed("UNIT")),
          target_index: Some(ti),
          ..Action::default()
        };
      }
    }

    end_turn_action()
  }

  fn run_opponent_turn(
    &mut self,
    mut opp_decider: Option<&mut RustDecider<'_>>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> i32 {
    let mut acted = 0_i32;
    let mut ended = false;
    for _ in 0..60 {
      if self.over.is_some() {
        break;
      }
      let act = if let Some(dec) = opp_decider.as_deref_mut() {
        if dec.cfg.arm == DeciderArm::Builtin {
          self.choose_builtin_opponent_action(ruleset)
        } else {
          let st = self.project_state(Side::Opponent, ruleset);
          dec.decide(&st, ruleset, reg)
        }
      } else {
        self.choose_builtin_opponent_action(ruleset)
      };
      if self.opp_trace.is_some() {
        let st = self.project_state(Side::Opponent, ruleset);
        let hand: Vec<String> = st.me.hand_slice().iter().map(|h| format!("{}@{}", h.name, h.cost)).collect();
        let my_board: Vec<String> = st.me.board.iter().map(|u| format!("{}:{}/{}", u.name, u.attack, u.health)).collect();
        let foe_board: Vec<String> = st.opponent.board.iter().map(|u| format!("{}:{}/{}", u.name, u.attack, u.health)).collect();
        let my_amu: Vec<String> = st.me.amulets.iter().map(|a| format!("{}:{}", a.name, a.countdown.map_or("-".to_string(), |c| c.to_string()))).collect();
        let foe_amu: Vec<String> = st.opponent.amulets.iter().map(|a| format!("{}:{}", a.name, a.countdown.map_or("-".to_string(), |c| c.to_string()))).collect();
        let my_emb: Vec<String> = st.me.emblems.iter().map(|e| e.name.clone()).collect();
        let foe_emb: Vec<String> = st.opponent.emblems.iter().map(|e| e.name.clone()).collect();
        let v = serde_json::json!({
          "turn": st.turn,
          "oppSideTurn": self.turn_by_side[1],
          "hp": st.me.health,
          "foeHp": st.opponent.health,
          "res": st.me.resource,
          "maxRes": st.me.max_resource,
          "hand": hand,
          "foeHandCount": st.opponent.hand_count,
          "deckCount": self.piles[1].len(),
          "foeDeckCount": self.piles[0].len(),
          "board": my_board,
          "foeBoard": foe_board,
          "amulets": my_amu,
          "foeAmulets": foe_amu,
          "emblems": my_emb,
          "foeEmblems": foe_emb,
          "ep": st.me.ep_remaining,
          "sep": st.me.sep_remaining,
          "action": serde_json::to_value(&act).unwrap_or(serde_json::Value::Null),
        });
        if let Some(t) = self.opp_trace.as_mut() {
          t.push(v);
        }
      }
      let r = self.apply_to_side(Side::Opponent, &act, ruleset, reg);
      if !r.ok {
        self.opponent_rejects += 1;
        if self.reject_reasons.len() < 16 {
          self.reject_reasons.push(format!(
            "OPP T{} note={:?} act={}",
            self.turn_by_side[1],
            r.note,
            serde_json::to_string(&act).unwrap_or_default()
          ));
        }
        break;
      }
      acted += 1;
      if act.action_type == "END_TURN" {
        ended = true;
        break;
      }
    }
    if !ended && self.over.is_none() {
      self.apply_to_side(Side::Opponent, &end_turn_action(), ruleset, reg);
    }
    acted
  }

  pub fn project_side(&self, side: Side, viewer: Side, ruleset: &Ruleset) -> PlayerState {
    let si = side.idx();
    let is_me = side == viewer;
    let s = &self.sides[si];

    let opp_res = if is_me {
      s.resource
    } else {
      let grant = if s.extra_pp.as_ref().is_some_and(|x| x.pending) {
        ruleset.extra_pp_grant()
      } else {
        0
      };
      (s.max_resource - self.spent_this_turn[si] + grant).max(0)
    };

    let list = &self.destroyed[si];
    let mut seen_names = HashSet::new();
    let mut cem_names = Vec::new();
    for r in list {
      if seen_names.insert(r.name.as_str()) {
        cem_names.push(r.name.clone());
      }
    }
    let cem_entries = if is_me { list.clone() } else { Vec::new() };
    let cem_total = (list.len() as i32) + s.cemetery_count.max(0);

    let cold = Arc::new(PlayerCold {
      name: s.cold.name.clone(),
      hero_class: s.cold.hero_class.clone(),
      deck_added_count: s.cold.deck_added_count,
      played_card_ids: s.cold.played_card_ids.clone(),
      deck_pool: is_me.then(|| {
        let mut ids: Vec<_> = self.piles[si].iter().map(|c| c.card_id_num).collect();
        ids.sort_unstable();
        Arc::new(ids)
      }),
      deck_unique: if is_me {
        Some(deck_ids_are_unique(&self.piles[si]))
      } else {
        None
      },
      hand_costs: None,
      hand_spell_count: None,
      hand_tribe_amulet_counts: None,
      cemetery_is_object: true,
      cemetery_nan: false,
      cemetery_entries: cem_entries,
      cemetery_names: cem_names,
      max_ep_remaining: s.cold.max_ep_remaining,
      max_sep_remaining: s.cold.max_sep_remaining,
      attacked_leader_last_turn: s.cold.attacked_leader_last_turn,
      pending_effect_evolves: Vec::new(),
    });

    PlayerState {
      cold,
      enter_log: Arc::clone(&s.enter_log),
      activated_tribes_this_turn: s.activated_tribes_this_turn.clone(),
      health: s.health,
      max_health: s.max_health,
      damage_up: s.damage_up.max(0),
      leader_heal_pulse: s.leader_heal_pulse,
      resource: opp_res,
      max_resource: s.max_resource,
      extra_pp: if is_me { s.extra_pp.clone() } else { None },
      earth_rite_fired: if is_me { s.earth_rite_fired.max(0) } else { 0 },
      deck_count: Some(self.piles[si].len() as i32),
      hand_count: self.hands[si].len() as i32,
      hand: if is_me {
        Some(Arc::new(self.hands[si].clone()))
      } else {
        None
      },
      board: Arc::clone(&s.board),
      amulets: Arc::clone(&s.amulets),
      emblems: Arc::clone(&s.emblems),
      fatigue: s.fatigue,
      cemetery_count: cem_total,
      ep_remaining: s.ep_remaining,
      sep_remaining: s.sep_remaining,
      evolved_this_turn: s.evolved_this_turn,
      attacked_this_turn: s.attacked_this_turn,
      attacked_leader_this_turn: s.attacked_leader_this_turn,
      super_evolve_unlocked: s.super_evolve_unlocked,
      counters: Arc::clone(&s.counters),
      pending_tia_eve: 0,
      pending_lufure_fairy: 0,
      pending_borale_summon: 0,
    }
  }

  /// 对齐 `src/adapter/mock-game.js` `project()`（零 JSON）。
  pub fn project_state(&self, viewer: Side, ruleset: &Ruleset) -> GameState {
    GameState {
      game_id: self.game_id.clone(),
      turn: self.turn_by_side[self.active_player.idx()],
      active_player: if self.active_player == viewer {
        ActivePlayer::Me
      } else {
        ActivePlayer::Opponent
      },
      my_seat: self.seat[viewer.idx()],
      me: self.project_side(viewer, viewer, ruleset),
      opponent: Arc::new(self.project_side(viewer.other(), viewer, ruleset)),
    }
  }

  /// Advance one recorded action without asking a decider to replace the
  /// opponent's historical actions. The constructor already plays their opener.
  pub fn replay_action(&mut self, side: Side, action: &Action, rs: &Ruleset, reg: &CardRegistry) -> StepResult {
    if self.is_over() || side != self.active_player {
      return StepResult::err("invalid_replay_turn");
    }
    let result = self.apply_to_side(side, action, rs, reg);
    if result.ok && action.action_type == "END_TURN" && !self.is_over() {
      self.begin_turn(if side == Side::Me { Side::Opponent } else { Side::Me }, rs, reg);
    }
    result
  }

  pub fn do_me_action(
    &mut self,
    action: &Action,
    opp_decider: Option<&mut RustDecider<'_>>,
    ruleset: &Ruleset,
    reg: &CardRegistry,
  ) -> StepResult {
    if self.over.is_some() {
      return StepResult::err("game_over");
    }
    if self.active_player != Side::Me {
      return StepResult::err("not_my_turn");
    }
    let r = self.apply_to_side(Side::Me, action, ruleset, reg);
    if !r.ok {
      if self.reject_reasons.len() < 16 {
        self.reject_reasons.push(format!(
          "ME T{} note={:?} act={}",
          self.turn_by_side[0],
          r.note,
          serde_json::to_string(action).unwrap_or_default()
        ));
      }
      return r;
    }
    if action.action_type == "END_TURN" && self.over.is_none() {
      self.begin_turn(Side::Opponent, ruleset, reg);
      self.run_opponent_turn(opp_decider, ruleset, reg);
      if self.over.is_none() {
        self.begin_turn(Side::Me, ruleset, reg);
        if self.turn_by_side[0] > self.max_turns {
          self.over = Some(GameOver {
            winner: "draw".to_string(),
            reason: "max_turns_reached".to_string(),
          });
        }
      }
    }
    StepResult::success()
  }
}
