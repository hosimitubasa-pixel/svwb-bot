use crate::core::deck::DeckCard;
use crate::core::dynamic::{cls_name_matches, gate_satisfied, GateCtx};
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{
  empty_arc_str, empty_arc_vec, parse_card_id_num, CardType, HandCard, PlayerState, Unit,
};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;

pub struct ToHandFullCtx<'a> {
  pub rng: Option<&'a mut dyn FnMut() -> f64>,
  pub piles_own: Option<&'a [DeckCard]>,
  pub piles_foe: Option<&'a [DeckCard]>,
  pub hand_cards_own: Option<&'a [Arc<HandCard>]>,
  pub hand_cards_foe: Option<&'a [Arc<HandCard>]>,
}

pub struct ToHandCtx<'a> {
  pub self_side: Option<&'a PlayerState>,
  pub self_unit: Option<&'a Unit>,
  pub foe: Option<&'a PlayerState>,
  pub card: Option<&'a HandCard>,
  pub spent: &'a HashSet<String>,
  pub chosen_hand_index: Option<usize>,
  pub full: Option<ToHandFullCtx<'a>>,
}

fn engine_type(s: Option<&str>) -> Option<CardType> {
  match s? {
    "minion" | "follower" => Some(CardType::Follower),
    "spell" => Some(CardType::Spell),
    "amulet" => Some(CardType::Amulet),
    _ => None,
  }
}

fn lookup_meta(card_id: &str, name: &str, reg: &CardRegistry) -> Option<(Arc<str>, Arc<Vec<String>>)> {
  if !card_id.is_empty() {
    if let Some(sc) = reg.get_by_id(card_id) {
      return Some((sc.cls_arc.clone(), sc.tribe_arc.clone()));
    }
  }
  if !name.is_empty() {
    if let Some(sc) = reg.cards.iter().find(|c| c.name == name) {
      return Some((sc.cls_arc.clone(), sc.tribe_arc.clone()));
    }
  }
  None
}

fn match_where(card: &HandCard, where_obj: &Value, type_wanted: Option<CardType>) -> bool {
  let Some(w) = where_obj.as_object() else {
    return true;
  };
  let cost = card.cost;
  if let Some(mc) = w.get("maxCost").and_then(|v| v.as_f64()) {
    if !mc.is_finite() || (cost as f64) > mc {
      return false;
    }
  }
  if let Some(mc) = w.get("minCost").and_then(|v| v.as_f64()) {
    if !mc.is_finite() || (cost as f64) < mc {
      return false;
    }
  }
  if let Some(tw) = type_wanted {
    if card.card_type != Some(tw) {
      return false;
    }
  }
  if let Some(tr_val) = w.get("tribe").filter(|v| !v.is_null()) {
    let tr = match tr_val {
      Value::String(s) => s.clone(),
      Value::Number(n) => n.to_string(),
      other => other.to_string(),
    };
    let ok = card
      .tribe
      .as_ref()
      .is_some_and(|ts| ts.iter().any(|t| t == &tr));
    if !ok {
      return false;
    }
  }
  if let Some(c) = w.get("cls").and_then(|v| v.as_str()) {
    if !cls_name_matches(&card.cls, c) {
      return false;
    }
  }
  true
}

fn value_id_string(v: Option<&Value>) -> Option<String> {
  match v? {
    Value::String(s) => Some(s.clone()),
    Value::Number(n) => Some(n.to_string()),
    _ => None,
  }
}

fn transform_one(
  hand: &mut [Arc<HandCard>],
  index: usize,
  op: &Value,
  into: &Value,
  ty: CardType,
  reg: &CardRegistry,
) {
  let name_str = into.get("name").and_then(|v| v.as_str()).unwrap_or("");
  let cid_opt = value_id_string(into.get("cardId"));
  let card_id_s = cid_opt.as_deref().unwrap_or(name_str);
  let raw_cost = into.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
  let cost = if op.get("costZero").and_then(|v| v.as_bool()) == Some(true) {
    0
  } else {
    raw_cost
  };
  let card_idx = reg.by_id.get(card_id_s).copied();
  let sc_opt = card_idx.and_then(|i| reg.cards.get(i as usize));
  let name = sc_opt
    .filter(|sc| sc.name == name_str)
    .map(|sc| sc.name_arc.clone())
    .unwrap_or_else(|| if name_str.is_empty() { empty_arc_str() } else { Arc::from(name_str) });
  let card_id = sc_opt
    .map(|sc| sc.id_arc.clone())
    .unwrap_or_else(|| if card_id_s.is_empty() { empty_arc_str() } else { Arc::from(card_id_s) });
  let meta = sc_opt
    .map(|sc| (sc.cls_arc.clone(), sc.tribe_arc.clone()))
    .or_else(|| lookup_meta(card_id_s, name_str, reg));
  let cls = match into.get("cls").and_then(|v| v.as_str()) {
    Some(s) if !s.is_empty() => meta
      .as_ref()
      .filter(|m| m.0.as_ref() == s)
      .map(|m| m.0.clone())
      .unwrap_or_else(|| Arc::from(s)),
    _ => meta.as_ref().map_or_else(empty_arc_str, |m| m.0.clone()),
  };
  let tribe: Arc<Vec<String>> = if let Some(arr) = into.get("tribe").and_then(|v| v.as_array()) {
    Arc::new(
      arr
        .iter()
        .filter_map(|x| x.as_str().map(|s| s.to_string()))
        .collect(),
    )
  } else {
    meta.map_or_else(empty_arc_vec, |m| m.1)
  };
  let keywords: Arc<Vec<String>> = into
    .get("keywords")
    .and_then(|v| v.as_array())
    .map(|arr| {
      Arc::new(
        arr
          .iter()
          .filter_map(|x| x.as_str().map(|s| s.to_string()))
          .collect(),
      )
    })
    .unwrap_or_else(empty_arc_vec);

  let card_id_num = sc_opt
    .map(|sc| sc.id)
    .unwrap_or_else(|| parse_card_id_num(&card_id));
  hand[index] = Arc::new(HandCard {
    card_id,
    card_id_num,
    card_idx,
    name,
    cls,
    tribe: Some(tribe),
    card_type: Some(ty),
    type_id: None,
    cost,
    original_cost: Some(raw_cost),
    temp_cost_base: None,
    attack: into.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32,
    health: into.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32,
    attack_times: 1,
    text: empty_arc_str(),
    keywords,
    silenced: false,
    no_last_words: false,
    fused: 0,
    fused_this_turn: false,
    fused_kinds: Vec::new(),
    counters: Default::default(),
    custom_effects: None,
  });
}

fn pick_some_indices<'r>(
  list: &[usize],
  want: usize,
  rng: Option<&mut (dyn FnMut() -> f64 + 'r)>,
) -> Vec<usize> {
  let mut arr = list.to_vec();
  let Some(rand_fn) = rng else {
    arr.truncate(want);
    return arr;
  };
  let mut i = arr.len();
  while i > 1 {
    i -= 1;
    let r = rand_fn();
    let j = if r.is_finite() {
      ((r * ((i + 1) as f64)).floor() as usize).min(i)
    } else {
      0
    };
    arr.swap(i, j);
  }
  arr.truncate(want);
  arr
}

fn pick_from_deck_value<'r>(
  piles_own: Option<&[DeckCard]>,
  piles_foe: Option<&[DeckCard]>,
  rng: Option<&mut (dyn FnMut() -> f64 + 'r)>,
  side_key: &str,
) -> Option<Value> {
  let src = if side_key == "foe" {
    piles_foe?
  } else {
    piles_own?
  };
  if src.is_empty() {
    return None;
  }
  let raw = rng.map_or(0.0, |f| f());
  let frac = if raw.is_finite() {
    raw.clamp(0.0, 0.999999)
  } else {
    0.0
  };
  let idx = ((frac * (src.len() as f64)).floor() as usize).min(src.len() - 1);
  let pick = &src[idx];
  Some(json!({
    "cardId": pick.card_id.as_ref(),
    "name": pick.name.as_ref(),
    "type": pick.raw_type,
    "cost": pick.cost,
    "attack": pick.attack,
    "health": pick.health,
    "keywords": pick.keywords.as_ref(),
    "cls": pick.cls.as_ref(),
    "tribe": pick.tribe.as_ref(),
  }))
}

/// 将手牌生成 / 手牌变身操作落地（对齐 `src/core/tohand.js` `applyToHandOps`）。
pub fn apply_to_hand_ops(
  hand: &mut Vec<Arc<HandCard>>,
  ops: &[Value],
  ruleset: &Ruleset,
  reg: &CardRegistry,
  ctx: &mut ToHandCtx<'_>,
) -> Vec<HandCard> {
  let mut added = Vec::new();
  let cap = if ruleset.hand_max > 0 {
    ruleset.hand_max
  } else {
    9
  };

  let gate_ctx = GateCtx {
    ruleset: Some(ruleset),
    card: ctx.card,
    reg: Some(reg),
    hand_cards_own: ctx.full.as_ref().and_then(|f| f.hand_cards_own),
    hand_cards_foe: ctx.full.as_ref().and_then(|f| f.hand_cards_foe),
    ..GateCtx::default()
  };

  for op in ops {
    let kind = op.get("op").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "toHand" && kind != "transformHand" {
      continue;
    }
    if let Some(gate) = op.get("gate").filter(|g| !g.is_null()) {
      if !gate_satisfied(
        Some(gate),
        ctx.self_side,
        ctx.self_unit,
        ctx.foe,
        ruleset,
        ctx.spent,
        &gate_ctx,
      ) {
        continue;
      }
    }

    if kind == "transformHand" {
      let Some(into_raw) = op.get("into").filter(|v| v.is_object()) else {
        continue;
      };
      let picked_owned: Option<Value> = if let Some(from_deck_val) =
        into_raw.get("fromDeck").filter(|v| !v.is_null() && *v != &Value::Bool(false))
      {
        let side_key = from_deck_val.as_str().unwrap_or("own");
        let Some(full) = ctx.full.as_mut() else {
          continue;
        };
        let Some(drawn_val) = pick_from_deck_value(
          full.piles_own,
          full.piles_foe,
          full.rng.as_deref_mut(),
          side_key,
        ) else {
          continue;
        };
        Some(drawn_val)
      } else {
        None
      };
      let into = picked_owned.as_ref().unwrap_or(into_raw);
      let Some(ty) = engine_type(into.get("type").and_then(|v| v.as_str())) else {
        continue;
      };
      let where_val = op.get("where").filter(|v| v.is_object());
      let type_wanted = if let Some(wt) = where_val
        .and_then(|w| w.get("type"))
        .and_then(|v| v.as_str())
      {
        let Some(mapped) = engine_type(Some(wt)) else {
          continue;
        };
        Some(mapped)
      } else {
        None
      };

      let cands: Vec<usize> = hand
        .iter()
        .enumerate()
        .filter(|(_, c)| match where_val {
          Some(w) => match_where(c, w, type_wanted),
          None => type_wanted.is_none_or(|tw| c.card_type == Some(tw)),
        })
        .map(|(i, _)| i)
        .collect();
      if cands.is_empty() {
        continue;
      }

      let pick_mode = op.get("pick").and_then(|v| v.as_str()).unwrap_or("");
      let picked: Vec<usize> = if pick_mode == "all" {
        cands
      } else {
        let want = (op.get("count").and_then(|v| v.as_f64()).unwrap_or(1.0) as usize)
          .max(1)
          .min(cands.len());
        if pick_mode == "chosen"
          && ctx.chosen_hand_index.is_some_and(|ci| cands.contains(&ci))
        {
          vec![ctx.chosen_hand_index.unwrap()]
        } else if pick_mode == "random" {
          let rng_tmp = ctx.full.as_mut().and_then(|f| f.rng.as_deref_mut());
          pick_some_indices(&cands, want, rng_tmp)
        } else {
          let mut by_cost = cands;
          by_cost.sort_by(|&x, &y| hand[x].cost.cmp(&hand[y].cost).then_with(|| x.cmp(&y)));
          by_cost.into_iter().take(want).collect()
        }
      };

      for idx in picked {
        transform_one(hand, idx, op, into, ty, reg);
      }
      continue;
    }

    // kind == "toHand"
    let Some(count_f) = op.get("count").and_then(|v| v.as_f64()) else {
      continue;
    };
    if !count_f.is_finite() || count_f <= 0.0 {
      continue;
    }
    let count = count_f as usize;
    let Some(ty) = engine_type(op.get("type").and_then(|v| v.as_str())) else {
      continue;
    };

    let name_str = op.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let cid_opt = value_id_string(op.get("cardId"));
    let card_id_s = cid_opt.as_deref().unwrap_or(name_str);
    let card_idx = reg.by_id.get(card_id_s).copied();
    let sc_opt = card_idx.and_then(|i| reg.cards.get(i as usize));
    let name = sc_opt
      .filter(|sc| sc.name == name_str)
      .map(|sc| sc.name_arc.clone())
      .unwrap_or_else(|| if name_str.is_empty() { empty_arc_str() } else { Arc::from(name_str) });
    let card_id = sc_opt
      .map(|sc| sc.id_arc.clone())
      .unwrap_or_else(|| if card_id_s.is_empty() { empty_arc_str() } else { Arc::from(card_id_s) });
    let meta = sc_opt
      .map(|sc| (sc.cls_arc.clone(), sc.tribe_arc.clone()))
      .or_else(|| lookup_meta(card_id_s, name_str, reg));
    let cls = match op.get("cls").and_then(|v| v.as_str()) {
      Some(s) if !s.is_empty() => meta
        .as_ref()
        .filter(|m| m.0.as_ref() == s)
        .map(|m| m.0.clone())
        .unwrap_or_else(|| Arc::from(s)),
      _ => meta.as_ref().map_or_else(empty_arc_str, |m| m.0.clone()),
    };
    let tribe: Arc<Vec<String>> = if let Some(arr) = op.get("tribe").and_then(|v| v.as_array()) {
      Arc::new(
        arr
          .iter()
          .filter_map(|x| x.as_str().map(|s| s.to_string()))
          .collect(),
      )
    } else {
      meta.map_or_else(empty_arc_vec, |m| m.1)
    };
    let mut kws_vec: Vec<String> = op
      .get("keywords")
      .and_then(|v| v.as_array())
      .map(|arr| {
        arr
          .iter()
          .filter_map(|x| x.as_str().map(|s| s.to_string()))
          .collect()
      })
      .unwrap_or_default();
    if let Some(extra) = op
      .get("handKeyword")
      .and_then(|v| v.as_str())
      .filter(|s| !s.is_empty())
    {
      if !kws_vec.iter().any(|k| k == extra) {
        kws_vec.push(extra.to_string());
      }
    }
    let lose_lw = op.get("loseLastWords").and_then(|v| v.as_bool()) == Some(true);
    if lose_lw {
      kws_vec.retain(|k| k != "谢幕曲");
    }
    let kws: Arc<Vec<String>> = if kws_vec.is_empty() {
      empty_arc_vec()
    } else {
      Arc::new(kws_vec)
    };
    let cost = op.get("cost").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let attack = op.get("attack").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let health = op.get("health").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let card_id_num = sc_opt
      .map(|sc| sc.id)
      .unwrap_or_else(|| parse_card_id_num(&card_id));

    for _ in 0..count {
      if hand.len() >= cap {
        break;
      }
      let card = HandCard {
        card_id: card_id.clone(),
        card_id_num,
        card_idx,
        name: name.clone(),
        cls: cls.clone(),
        tribe: Some(tribe.clone()),
        card_type: Some(ty),
        type_id: None,
        cost,
        original_cost: None,
        temp_cost_base: None,
        attack,
        health,
        attack_times: 1,
        text: empty_arc_str(),
        keywords: kws.clone(),
        silenced: false,
        no_last_words: lose_lw,
        fused: 0,
        fused_this_turn: false,
        fused_kinds: Vec::new(),
        counters: Default::default(),
        custom_effects: None,
      };
      let h_arc = Arc::new(card.clone());
      hand.push(h_arc);
      added.push(card);
    }
  }

  added
}
