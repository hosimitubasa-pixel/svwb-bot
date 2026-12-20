//! 普通双选（2Pick）打牌配置（彻底隔离构筑依赖）与枚举+超几何概率起手留牌器。

use crate::core::deck::DeckCard;
use crate::core::registry::CardRegistry;
use crate::core::ruleset::Ruleset;
use crate::core::state::{HandCard, Seat};
use crate::decide::heuristic::EvalOpts;
use crate::decide::rollout::RolloutOpts;
use crate::decide::turn_ends::TurnEndsOpts;
use crate::sim::decider::{CompiledDecider, DeciderSpec};
use crate::sim::mock_game::{DeckEntrySpec, DeckSpec, MockGame};
use crate::twopick::draft::DraftMode;
use crate::twopick::eval::TwoPickEvaluator;
use crate::twopick::pool::TwoPickPool;
use crate::twopick::rules::CLASSES;
use crate::twopick::{derive_rng, DraftStream};
use std::collections::BTreeMap;
use std::sync::Arc;

/// 构建彻底隔离构筑依赖的双选 `EvalOpts`（绝不查构筑 18 套爆发/风格表）。
pub fn twopick_eval_opts(key_cards: Option<Vec<String>>) -> EvalOpts {
    EvalOpts {
        disable_constructed_burst: true,
        key_cards,
        ..EvalOpts::default()
    }
}

/// 根据四档运行模式构建双选打牌 `DeciderSpec`（强隔离构筑 `key_rates.json` 与 `film`）。
pub fn twopick_decider_spec(mode: DraftMode, key_cards: Vec<String>) -> DeciderSpec {
    let (node_cap, reply_top_k, reply_threat_ratio, evo_reserve_cap) = match mode {
        DraftMode::Fast => (500, 0, 0.0, 0),
        DraftMode::Train => (1000, 0, 0.0, 0),
        DraftMode::Eval => (2000, 4, 0.55, 40),
        DraftMode::Live => (4000, 4, 0.55, 40),
    };
    DeciderSpec {
        arm: "te".into(),
        eval_opts: twopick_eval_opts((!key_cards.is_empty()).then_some(key_cards.clone())),
        model_key: None,
        lambda: 0.0,
        te_config: Default::default(),
        te_opts: TurnEndsOpts {
            node_cap,
            key_card_top_k: 0, // 严格关闭构筑 key_rates.json
            lethal_order: true,
            reply_top_k,
            reply_threat_ratio,
            evo_reserve_cap,
            ..TurnEndsOpts::default()
        },
        rollout_opts: RolloutOpts {
            key_cards,
            ..RolloutOpts::default()
        },
        use_turn_cache: true,
    }
}

pub fn compile_twopick_decider(
    mode: DraftMode,
    deck_ids: &[String],
    eval: &TwoPickEvaluator,
) -> Result<CompiledDecider, String> {
    let keys = eval.pick_dynamic_key_cards(deck_ids, 4);
    let spec = twopick_decider_spec(mode, keys);
    CompiledDecider::from_spec(&spec, &Default::default())
}

pub fn deck_spec_from_ids(
    id: String,
    cls: usize,
    deck_ids: &[String],
    pool: &TwoPickPool,
) -> DeckSpec {
    let mut counts: BTreeMap<String, i32> = BTreeMap::new();
    for cid in deck_ids {
        *counts.entry(cid.clone()).or_insert(0) += 1;
    }
    let cards = counts
        .into_iter()
        .map(|(cid, count)| {
            let name = pool
                .get_by_id(&cid)
                .map(|c| c.name.clone())
                .unwrap_or_default();
            DeckEntrySpec {
                id: Some(serde_json::Value::String(cid)),
                card_id: None,
                name,
                cost: None,
                count: Some(count),
            }
        })
        .collect();
    DeckSpec {
        id,
        name: format!("双选{}", CLASSES[cls]),
        cls: CLASSES[cls].into(),
        cards,
    }
}

/// 超几何概率：从 `pop` 张牌中不放回抽 `draw` 张，至少抽到 1 张目标牌（总数 `succ`）的概率。
#[inline]
fn prob_at_least_one(pop: usize, succ: usize, draw: usize) -> f64 {
    if succ == 0 || draw == 0 || pop == 0 {
        return 0.0;
    }
    if succ > pop || draw > pop.saturating_sub(succ) {
        return 1.0;
    }
    let fail_n = pop - succ;
    let mut p_miss = 1.0;
    for i in 0..draw {
        p_miss *= (fail_n - i) as f64 / (pop - i) as f64;
    }
    (1.0 - p_miss).clamp(0.0, 1.0)
}

/// 枚举全部 $2^n$ 种留/换子集，基于超几何概率 + 单卡质量给出最优起手留牌掩码（`true`=保留）。
pub fn twopick_mulligan(
    hand: &[Arc<HandCard>],
    seat: Seat,
    deck_ids: &[String],
    eval: &TwoPickEvaluator,
) -> Vec<bool> {
    let n = hand.len().min(6);
    if n == 0 {
        return Vec::new();
    }
    // 统计剩余牌库里 <=2 费、==3 费、==4 费（早期可用费用）的张数。
    let mut rem_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for id in deck_ids {
        *rem_counts.entry(id.as_str()).or_insert(0) += 1;
    }
    for h in hand.iter().take(n) {
        if let Some(c) = rem_counts.get_mut(h.card_id.as_ref()) {
            if *c > 0 {
                *c -= 1;
            }
        }
    }
    let mut pop = 0_usize;
    let mut c_le1 = 0_usize;
    let mut c_2 = 0_usize;
    let mut c_3 = 0_usize;
    let mut c_4 = 0_usize;
    let mut deck_score_sum = 0.0_f64;
    for (id, cnt) in &rem_counts {
        pop += *cnt;
        if let Some(e) = eval.entry(id) {
            deck_score_sum += e.base_score * (*cnt as f64);
            match e.early_cost {
                0 | 1 => c_le1 += *cnt,
                2 => c_2 += *cnt,
                3 => c_3 += *cnt,
                4 => c_4 += *cnt,
                _ => {}
            }
        } else {
            deck_score_sum += 50.0 * (*cnt as f64);
        }
    }
    let mean_deck_score = if pop > 0 { deck_score_sum / pop as f64 } else { 50.0 };
    let is_second = seat == Seat::Second;
    // 先手到 T2 额外自然抽 2 张；后手到 T2 自然抽 2 张 + 额外 PP 可提前下 2 费。
    let nat_draws_t2 = 2_usize;
    let nat_draws_t3 = 3_usize;

    let mut best_mask = (1_usize << n) - 1;
    let mut best_val = f64::NEG_INFINITY;

    for mask in 0..(1_usize << n) {
        let mut kept_1 = 0_usize;
        let mut kept_2 = 0_usize;
        let mut kept_3 = 0_usize;
        let mut kept_4 = 0_usize;
        let mut kept_sum = 0.0_f64;
        let mut kept_n = 0_usize;
        let mut redraw_n = 0_usize;
        let mut heavy_pen = 0.0_f64;

        for (i, h) in hand.iter().take(n).enumerate() {
            let keep = ((mask >> i) & 1) == 1;
            if !keep {
                redraw_n += 1;
                continue;
            }
            kept_n += 1;
            let e_opt = eval.entry(h.card_id.as_ref());
            let ec = e_opt.map_or(h.cost, |e| e.early_cost);
            let sc = e_opt.map_or(50.0, |e| e.base_score);
            // 换掉弱牌期待抽到均分牌，因此保留分相对卡组均分折算。
            kept_sum += sc - mean_deck_score;
            if let Some(e) = e_opt {
                if e.role.conditional_only {
                    kept_sum -= 6.0;
                }
                if e.is_follower && ec == 2 {
                    kept_sum += 5.5;
                } else if e.is_follower && ec == 3 {
                    kept_sum += 3.5;
                } else if is_second && e.is_follower && ec == 4 && e.mech.evo_payoff > 0 {
                    kept_sum += 6.5;
                }
            }
            match ec {
                0 | 1 => {
                    kept_1 += 1;
                    if kept_1 >= 2 {
                        heavy_pen += 5.0; // 不留多张 1 费挤掉中费曲线。
                    }
                }
                2 => {
                    kept_2 += 1;
                    if kept_2 >= 2 {
                        heavy_pen += 7.0; // 重复 2 费收益递减。
                    }
                }
                3 => {
                    kept_3 += 1;
                    if kept_3 >= 2 {
                        heavy_pen += 8.0;
                    }
                }
                4 => {
                    kept_4 += 1;
                    if !is_second && kept_2 == 0 {
                        heavy_pen += 10.0;
                    } else if kept_4 >= 2 {
                        heavy_pen += 11.0;
                    }
                }
                _ => {
                    heavy_pen += 18.0 + ((ec - 5).max(0) as f64) * 5.0;
                }
            }
        }

        // 若没有保留 2 费，必须靠重抽+自然抽拿到 2 费；同样评估 T1/T3/T4 衔接概率。
        let draw_k = redraw_n;
        let p_have_2 = if kept_2 > 0 {
            1.0
        } else {
            prob_at_least_one(pop, c_2, draw_k + nat_draws_t2)
        };
        let p_have_1 = if kept_1 > 0 {
            1.0
        } else {
            prob_at_least_one(pop, c_le1, draw_k + 1)
        };
        let p_have_3 = if kept_3 > 0 {
            1.0
        } else {
            prob_at_least_one(pop, c_3, draw_k + nat_draws_t3)
        };
        let p_have_4 = if kept_4 > 0 {
            1.0
        } else {
            prob_at_least_one(pop, c_4, draw_k + 4)
        };

        // 稍微扣掉 0 保留时手牌质量的小波动，让曲线权重占主导。
        let curve_val = p_have_2 * 36.0
            + p_have_3 * 24.0
            + p_have_1 * 9.0
            + p_have_4 * if is_second { 12.0 } else { 6.0 }
            + (p_have_2 * p_have_3) * 14.0;
        let _ = kept_n;
        let total = curve_val + kept_sum * 0.45 - heavy_pen;
        if total > best_val {
            best_val = total;
            best_mask = mask;
        }
    }

    (0..n).map(|i| ((best_mask >> i) & 1) == 1).collect()
}

/// 在 `MockGame` 起手尚未进入回合 1 抽牌前，使用独立 `Shuffle` 流应用双选留牌掩码。
pub fn apply_twopick_mulligan(
    game: &mut MockGame,
    side_idx: usize,
    keep_mask: &[bool],
    seed: u64,
    rs: &Ruleset,
    reg: &CardRegistry,
) {
    let mut returned = Vec::new();
    let mut kept = Vec::new();
    for (i, hc) in game.hands[side_idx].drain(..).enumerate() {
        let keep = keep_mask.get(i).copied().unwrap_or(true);
        if keep {
            kept.push(hc);
        } else if let Some(sc) = reg.get_by_id(&hc.card_id) {
            returned.push(DeckCard::from_static(sc));
        }
    }
    let need = returned.len();
    if need == 0 {
        game.hands[side_idx] = kept;
        return;
    }
    let mut rng = derive_rng(seed, 0, side_idx as u8, 0, DraftStream::Shuffle);
    let mut pile = std::mem::take(&mut game.piles[side_idx]);
    // 严格遵守：先从现有牌库重抽，再把换掉的牌洗回牌库（不抽回刚换掉的同一张副本）。
    rng.shuffle(&mut pile);
    for _ in 0..need {
        if let Some(dc) = pile.pop() {
            kept.push(Arc::new(dc.to_hand_card(rs)));
        }
    }
    pile.extend(returned);
    rng.shuffle(&mut pile);
    game.hands[side_idx] = kept;
    game.piles[side_idx] = pile;
}
