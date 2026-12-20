//! 普通双选（2Pick）四档选牌引擎：Bellman DP 预约价 + CRN 蒙特卡洛 Rollout 重随决策。

use crate::twopick::eval::{DeckEvalWeights, DraftModel, TwoPickEvaluator};
use crate::twopick::offer::{
    apply_pick, apply_reroll, draw_normal_offer, draw_opening_offers, draw_reroll_offer,
    DraftState, OfferParams,
};
use crate::twopick::pool::TwoPickPool;
use crate::twopick::rules::{RerollRarityMode, RoundRarity, TwoPickRules};
use crate::twopick::{derive_rng, DraftStream};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftMode {
    /// 贪心 + Bellman DP 近似重随（供大规模对手先验生成）。
    #[default]
    Fast,
    /// 轻量 Rollout + 可选策略探索噪声（供自博弈训练）。
    Train,
    /// 完整 CRN 配对蒙特卡洛 Rollout（供离线盲测）。
    Eval,
    /// 时间预算自适应 CRN Rollout（供实战决策）。
    Live,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftPolicyConfig {
    pub mode: DraftMode,
    /// `Train` / `Eval` 固定 rollout 次数；`Live` 作为上限。
    pub rollouts: usize,
    /// `Live` 模式单步时间预算（毫秒）。
    pub time_budget_ms: u64,
    /// `Train` 模式单卡评分探索噪声标准差（0 表示确定性）。
    pub noise_sigma: f64,
    /// 允许重随（关闭用于 S0/S1 无重随消融对照）。
    pub allow_reroll: bool,
    /// 是否使用曲线/协同/功能桶结构项（关闭用于 S0 纯单卡分消融）。
    pub use_deck_structure: bool,
}

impl DraftPolicyConfig {
    pub fn for_mode(mode: DraftMode) -> Self {
        match mode {
            DraftMode::Fast => Self {
                mode,
                rollouts: 0,
                time_budget_ms: 0,
                noise_sigma: 0.0,
                allow_reroll: true,
                use_deck_structure: true,
            },
            DraftMode::Train => Self {
                mode,
                rollouts: 16,
                time_budget_ms: 0,
                noise_sigma: 4.0,
                allow_reroll: true,
                use_deck_structure: true,
            },
            DraftMode::Eval => Self {
                mode,
                rollouts: 128,
                time_budget_ms: 0,
                noise_sigma: 0.0,
                allow_reroll: true,
                use_deck_structure: true,
            },
            DraftMode::Live => Self {
                mode,
                rollouts: 512,
                time_budget_ms: 250,
                noise_sigma: 0.0,
                allow_reroll: true,
                use_deck_structure: true,
            },
        }
    }

    pub fn eval_weights(&self) -> DeckEvalWeights {
        if self.use_deck_structure {
            DeckEvalWeights::default()
        } else {
            DeckEvalWeights::base_only()
        }
    }
}

/// 单个职业的 Bellman DP 预约价表：`dp[r][k]` 表示从第 `r` 轮开始、手握 `k` 次重随的期望总收益。
#[derive(Debug, Clone)]
pub struct RerollDpTable {
    pub cls: usize,
    pub round_count: usize,
    pub max_rerolls: usize,
    /// 每轮原始展示中 `max(left, right)` 单卡基础分期望（无重随）。
    pub normal_expected: Vec<f64>,
    /// 重随展示中 `max(left, right)` 单卡基础分期望。
    pub reroll_expected: f64,
    /// DP 价值表 `[round][rerolls_left]`。
    pub dp: Vec<Vec<f64>>,
    /// 对应每个 `(round, rerolls_left)` 的重随边际门槛（只有当前 `best_pair_score < threshold` 才值得重随）。
    pub threshold: Vec<Vec<f64>>,
}

fn expected_pair_max(
    pool: &TwoPickPool,
    eval: &TwoPickEvaluator,
    cls: usize,
    rarity_filter: Option<RoundRarity>,
    neutral_rate: f64,
    rarity_weights: Option<&crate::twopick::rules::RarityWeights>,
    min_leg: usize,
) -> f64 {
    // 确定性解析近似：对职业池与中立池分别按权重计算单卡期望分与方差，
    // 用 256 次固定种子抽样估算 `E[max(pair_left, pair_right)]`，既精确又只需亚毫秒。
    let fits = |c: &&crate::twopick::pool::PoolCard| {
        rarity_filter.is_none_or(|rr| rr.allows_rarity(c.rarity))
    };
    let cls_cards: Vec<_> = pool.cards.iter().filter(|c| c.cls == cls).filter(fits).collect();
    let neu_cards: Vec<_> = pool.cards.iter().filter(|c| c.cls == 0).filter(fits).collect();
    if cls_cards.is_empty() && neu_cards.is_empty() {
        return 100.0;
    }
    let pick_one = |rng: &mut crate::twopick::StreamRng,
                    used: &mut HashSet<usize>,
                    req_leg: bool|
     -> f64 {
        let pick_from = |list: &[&crate::twopick::pool::PoolCard],
                         used: &HashSet<usize>,
                         r: &mut crate::twopick::StreamRng|
         -> Option<(usize, f64)> {
            let cands: Vec<_> = list
                .iter()
                .enumerate()
                .filter(|(_, c)| !used.contains(&(c.id.parse::<usize>().unwrap_or(0))) && (!req_leg || c.rarity == 4))
                .collect();
            if cands.is_empty() {
                return None;
            }
            if let Some(rw) = rarity_weights {
                let ws: Vec<f64> = cands.iter().map(|(_, c)| rw.weight_of(c.rarity)).collect();
                let sum: f64 = ws.iter().sum();
                if sum <= 0.0 {
                    return None;
                }
                let mut t = r.next_f64() * sum;
                for ((_, c), &w) in cands.iter().zip(&ws) {
                    if w <= 0.0 {
                        continue;
                    }
                    if t < w {
                        return Some((c.id.parse::<usize>().unwrap_or(0), eval.card_score(&c.id)));
                    }
                    t -= w;
                }
                let (_, last) = cands.last()?;
                return Some((last.id.parse::<usize>().unwrap_or(0), eval.card_score(&last.id)));
            }
            let (_, c) = cands[r.gen_range(cands.len())];
            Some((c.id.parse::<usize>().unwrap_or(0), eval.card_score(&c.id)))
        };
        let use_neu = !neu_cards.is_empty() && (cls_cards.is_empty() || rng.next_f64() < neutral_rate);
        let chosen = if use_neu {
            pick_from(&neu_cards, used, rng).or_else(|| pick_from(&cls_cards, used, rng))
        } else {
            pick_from(&cls_cards, used, rng).or_else(|| pick_from(&neu_cards, used, rng))
        };
        if let Some((id_num, s)) = chosen {
            used.insert(id_num);
            s
        } else {
            50.0
        }
    };
    let samples = 256_usize;
    let mut sum = 0.0;
    let mut rng = derive_rng(0xD0_77_00_00 + cls as u64, min_leg as u8, 0, 0, DraftStream::OpponentDraft);
    for _ in 0..samples {
        let mut used = HashSet::with_capacity(4);
        let mut vals = [0.0; 4];
        for slot in 0..4 {
            let need_leg = slot < min_leg;
            vals[slot] = pick_one(&mut rng, &mut used, need_leg);
        }
        let left = vals[0] + vals[1];
        let right = vals[2] + vals[3];
        sum += left.max(right);
    }
    sum / samples as f64
}

impl RerollDpTable {
    pub fn build(
        cls: usize,
        pool: &TwoPickPool,
        rules: &TwoPickRules,
        params: &OfferParams,
        eval: &TwoPickEvaluator,
    ) -> Result<Self, String> {
        params.validate(rules)?;
        let rc = rules.round_count;
        let max_k = rules.effective_reroll_count(cls)?;
        let mut normal_expected = Vec::with_capacity(rc);
        let mut normal_samples = Vec::with_capacity(rc);
        for r in 0..rc {
            let rr = rules.rounds[r];
            let min_leg = if r + 1 == rc {
                rules.final_round.min_legendary_shown
            } else {
                0
            };
            let mean = expected_pair_max(
                pool,
                eval,
                cls,
                Some(rr),
                params.normal_neutral_rate,
                None,
                min_leg,
            );
            normal_expected.push(mean);
            normal_samples.push((rr, min_leg));
        }

        let reroll_filter = match rules.reroll.rarity_mode {
            RerollRarityMode::All => None,
            RerollRarityMode::KeepRound => None, // KeepRound 时在下方按轮分别算。
        };
        let reroll_expected = expected_pair_max(
            pool,
            eval,
            cls,
            reroll_filter,
            params.reroll_neutral_rate,
            params.reroll_rarity_weights.as_ref(),
            0,
        );

        // 采样每轮候选的 128 个 pair-max 值，用于精确后向归纳 DP（包含截断重随分布）。
        let sample_pair_maxes = |r_filter: Option<RoundRarity>,
                                 neutral: f64,
                                 rw: Option<&crate::twopick::rules::RarityWeights>,
                                 min_leg: usize,
                                 tag: u64|
         -> Vec<f64> {
            let fits = |c: &&crate::twopick::pool::PoolCard| {
                r_filter.is_none_or(|rr| rr.allows_rarity(c.rarity))
            };
            let cls_cards: Vec<_> = pool.cards.iter().filter(|c| c.cls == cls).filter(fits).collect();
            let neu_cards: Vec<_> = pool.cards.iter().filter(|c| c.cls == 0).filter(fits).collect();
            let mut rng = derive_rng(tag, cls as u8, min_leg as u8, 0, DraftStream::OpponentDraft);
            let mut out = Vec::with_capacity(192);
            for _ in 0..192 {
                let mut used = HashSet::with_capacity(4);
                let mut vals = [0.0; 4];
                for s in 0..4 {
                    let req_leg = s < min_leg;
                    let choose = |list: &[&crate::twopick::pool::PoolCard],
                                  u: &HashSet<usize>,
                                  rng: &mut crate::twopick::StreamRng|
                     -> Option<(usize, f64)> {
                        let cands: Vec<_> = list
                            .iter()
                            .filter(|c| {
                                !u.contains(&(c.id.parse::<usize>().unwrap_or(0)))
                                    && (!req_leg || c.rarity == 4)
                            })
                            .collect();
                        if cands.is_empty() {
                            return None;
                        }
                        if let Some(wtab) = rw {
                            let ws: Vec<f64> = cands.iter().map(|c| wtab.weight_of(c.rarity)).collect();
                            let sum: f64 = ws.iter().sum();
                            if sum > 0.0 {
                                let mut t = rng.next_f64() * sum;
                                for (c, &w) in cands.iter().zip(&ws) {
                                    if w > 0.0 && t < w {
                                        return Some((c.id.parse::<usize>().unwrap_or(0), eval.card_score(&c.id)));
                                    }
                                    t -= w;
                                }
                            }
                        }
                        let c = cands[rng.gen_range(cands.len())];
                        Some((c.id.parse::<usize>().unwrap_or(0), eval.card_score(&c.id)))
                    };
                    let use_neu = !neu_cards.is_empty() && (cls_cards.is_empty() || rng.next_f64() < neutral);
                    let got = if use_neu {
                        choose(&neu_cards, &used, &mut rng).or_else(|| choose(&cls_cards, &used, &mut rng))
                    } else {
                        choose(&cls_cards, &used, &mut rng).or_else(|| choose(&neu_cards, &used, &mut rng))
                    };
                    if let Some((idn, sc)) = got {
                        used.insert(idn);
                        vals[s] = sc;
                    } else {
                        vals[s] = 50.0;
                    }
                }
                out.push((vals[0] + vals[1]).max(vals[2] + vals[3]));
            }
            out
        };

        let reroll_dist_all = sample_pair_maxes(
            None,
            params.reroll_neutral_rate,
            params.reroll_rarity_weights.as_ref(),
            0,
            0x2E_10_00_00,
        );

        let mut dp = vec![vec![0.0_f64; max_k + 1]; rc + 1];
        let mut threshold = vec![vec![f64::NEG_INFINITY; max_k + 1]; rc];

        for r in (0..rc).rev() {
            let (rr, min_leg) = normal_samples[r];
            let norm_dist = sample_pair_maxes(
                Some(rr),
                params.normal_neutral_rate,
                None,
                min_leg,
                0xA0_00_00_00 + r as u64,
            );
            let reroll_dist = match rules.reroll.rarity_mode {
                RerollRarityMode::All => reroll_dist_all.as_slice(),
                RerollRarityMode::KeepRound => norm_dist.as_slice(),
            };
            let (values, cutoffs) = bellman_row(&dp[r + 1], normal_expected[r], &norm_dist, reroll_dist);
            dp[r] = values;
            threshold[r] = cutoffs;
        }

        Ok(Self {
            cls,
            round_count: rc,
            max_rerolls: max_k,
            normal_expected,
            reroll_expected,
            dp,
            threshold,
        })
    }

    #[inline]
    pub fn reroll_threshold(&self, round: usize, rerolls_left: usize) -> f64 {
        if rerolls_left == 0 || round >= self.round_count {
            return f64::NEG_INFINITY;
        }
        let k = rerolls_left.min(self.max_rerolls);
        self.threshold[round][k]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftAction {
    PickLeft,
    PickRight,
    Reroll,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftDecision {
    pub action: DraftAction,
    pub ev_left: f64,
    pub ev_right: f64,
    pub ev_reroll: Option<f64>,
    pub rollouts_used: usize,
    pub threshold_used: Option<f64>,
}

fn fast_pair_value(
    picked: &[String],
    pair: &[String; 2],
    cls: usize,
    eval: &TwoPickEvaluator,
    weights: &DeckEvalWeights,
    draft_model: Option<&DraftModel>,
    noise_opt: Option<(&mut crate::twopick::StreamRng, f64)>,
) -> f64 {
    let mut tmp = Vec::with_capacity(picked.len() + 2);
    tmp.extend_from_slice(picked);
    tmp.extend_from_slice(pair);
    let mut score = if let Some(dm) = draft_model {
        dm.predict_scaled(&tmp, cls, eval)
    } else {
        eval.eval_deck(&tmp, cls, weights).total
    };
    if let Some((rng, sigma)) = noise_opt {
        if sigma > 0.0 {
            // 简洁三角近似噪声（无需额外依赖）。
            let u = rng.next_f64() + rng.next_f64() - 1.0;
            score += u * sigma * 1.732;
        }
    }
    score
}

fn should_reroll_fast(
    state: &DraftState,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
) -> bool {
    if !policy.allow_reroll || state.rerolls_left == 0 || state.round >= dp.round_count {
        return false;
    }
    let left_base = eval.card_score(&state.current_offers[0][0]) + eval.card_score(&state.current_offers[0][1]);
    let right_base = eval.card_score(&state.current_offers[1][0]) + eval.card_score(&state.current_offers[1][1]);
    let best_base = left_base.max(right_base);
    best_base < dp.reroll_threshold(state.round, state.rerolls_left)
}

fn choose_fast(
    state: &DraftState,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    draft_model: Option<&DraftModel>,
    noise_seed: Option<u64>,
) -> DraftDecision {
    let w = policy.eval_weights();
    let mut n_rng = noise_seed.map(|s| derive_rng(s, (state.round + 1) as u8, state.reroll_index, 0, DraftStream::PolicyNoise));
    let sigma = policy.noise_sigma;
    let ev_left = fast_pair_value(
        &state.picked,
        &state.current_offers[0],
        state.cls,
        eval,
        &w,
        draft_model,
        n_rng.as_mut().map(|r| (r, sigma)),
    );
    let ev_right = fast_pair_value(
        &state.picked,
        &state.current_offers[1],
        state.cls,
        eval,
        &w,
        draft_model,
        n_rng.as_mut().map(|r| (r, sigma)),
    );
    let can_reroll = policy.allow_reroll && state.rerolls_left > 0;
    let thresh = if can_reroll {
        Some(dp.reroll_threshold(state.round, state.rerolls_left))
    } else {
        None
    };
    let ev_reroll = if can_reroll {
        let base_best = (eval.card_score(&state.current_offers[0][0])
            + eval.card_score(&state.current_offers[0][1]))
        .max(eval.card_score(&state.current_offers[1][0]) + eval.card_score(&state.current_offers[1][1]));
        let gap = thresh.unwrap_or(f64::NEG_INFINITY) - base_best;
        Some(ev_left.max(ev_right) + gap)
    } else {
        None
    };
    let action = if can_reroll && should_reroll_fast(state, dp, eval, policy) {
        DraftAction::Reroll
    } else if ev_right > ev_left {
        DraftAction::PickRight
    } else {
        DraftAction::PickLeft
    };
    DraftDecision {
        action,
        ev_left,
        ev_right,
        ev_reroll,
        rollouts_used: 0,
        threshold_used: thresh,
    }
}

/// 在给定已选牌组状态上，用 `Fast` 贪心 + DP 重随延续到 30 张完成，返回终局估值（有 `DraftModel` 时用模型评分）。
#[allow(clippy::too_many_arguments)]
fn rollout_to_end(
    mut state: DraftState,
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    draft_model: Option<&DraftModel>,
    seed: u64,
    rollout_index: u32,
) -> Result<f64, String> {
    let w = policy.eval_weights();
    while state.round < rules.round_count {
        if policy.allow_reroll && should_reroll_fast(&state, dp, eval, policy) {
            apply_reroll(&mut state, pool, rules, params, seed, rollout_index)?;
            continue;
        }
        let l = fast_pair_value(&state.picked, &state.current_offers[0], state.cls, eval, &w, draft_model, None);
        let r = fast_pair_value(&state.picked, &state.current_offers[1], state.cls, eval, &w, draft_model, None);
        let side = if r > l { 1 } else { 0 };
        apply_pick(&mut state, side, pool, rules, params, seed, rollout_index)?;
    }
    Ok(if let Some(dm) = draft_model {
        dm.predict_scaled(&state.picked, state.cls, eval)
    } else {
        eval.eval_deck(&state.picked, state.cls, &w).total
    })
}

/// 执行单步选牌决策（支持 `Fast` / `Train` / `Eval` / `Live`、事件级 CRN 配对与可选 `DraftModel`）。
#[allow(clippy::too_many_arguments)]
pub fn decide_draft_step(
    state: &DraftState,
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    seed: u64,
) -> Result<DraftDecision, String> {
    decide_draft_step_with_model(state, pool, rules, params, dp, eval, policy, None, seed)
}

#[allow(clippy::too_many_arguments)]
pub fn decide_draft_step_with_model(
    state: &DraftState,
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    draft_model: Option<&DraftModel>,
    seed: u64,
) -> Result<DraftDecision, String> {
    if matches!(policy.mode, DraftMode::Fast) || policy.rollouts == 0 {
        let ns = if policy.noise_sigma > 0.0 {
            Some(seed)
        } else {
            None
        };
        return Ok(choose_fast(state, dp, eval, policy, draft_model, ns));
    }

    let can_reroll = policy.allow_reroll && state.rerolls_left > 0;
    let max_n = policy.rollouts;
    let deadline = if policy.mode == DraftMode::Live && policy.time_budget_ms > 0 {
        Some(Instant::now() + Duration::from_millis(policy.time_budget_ms))
    } else {
        None
    };

    let mut sum_l = 0.0;
    let mut sum_r = 0.0;
    let mut sum_rr = 0.0;
    let mut done = 0_usize;

    for i in 0..max_n {
        if i >= 16 && i % 8 == 0 {
            if let Some(dl) = deadline {
                if Instant::now() >= dl {
                    break;
                }
            }
        }
        let ri = i as u32 + 1;

        // 分支 L / R 共享完全相同的未来 NormalOffer 随机流（CRN 配对！）。
        let mut s_l = state.clone();
        apply_pick(&mut s_l, 0, pool, rules, params, seed, ri)?;
        sum_l += rollout_to_end(s_l, pool, rules, params, dp, eval, policy, draft_model, seed, ri)?;

        let mut s_r = state.clone();
        apply_pick(&mut s_r, 1, pool, rules, params, seed, ri)?;
        sum_r += rollout_to_end(s_r, pool, rules, params, dp, eval, policy, draft_model, seed, ri)?;

        if can_reroll {
            let mut s_rr = state.clone();
            apply_reroll(&mut s_rr, pool, rules, params, seed, ri)?;
            sum_rr += rollout_to_end(s_rr, pool, rules, params, dp, eval, policy, draft_model, seed, ri)?;
        }
        done += 1;
    }

    let n = done.max(1) as f64;
    let mut ev_left = sum_l / n;
    let mut ev_right = sum_r / n;
    let mut ev_reroll = can_reroll.then(|| sum_rr / n);
    if policy.noise_sigma > 0.0 {
        let mut nr = derive_rng(seed, (state.round + 1) as u8, state.reroll_index, 0, DraftStream::PolicyNoise);
        let j = |rng: &mut crate::twopick::StreamRng| (rng.next_f64() + rng.next_f64() - 1.0) * policy.noise_sigma * 1.732;
        ev_left += j(&mut nr);
        ev_right += j(&mut nr);
        if let Some(v) = ev_reroll.as_mut() {
            *v += j(&mut nr);
        }
    }

    let mut action = if ev_right > ev_left {
        DraftAction::PickRight
    } else {
        DraftAction::PickLeft
    };
    let best_pick = ev_left.max(ev_right);
    if let Some(rr) = ev_reroll {
        if rr > best_pick {
            action = DraftAction::Reroll;
        }
    }
    Ok(DraftDecision {
        action,
        ev_left,
        ev_right,
        ev_reroll,
        rollouts_used: done,
        threshold_used: can_reroll.then(|| dp.reroll_threshold(state.round, state.rerolls_left)),
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRunResult {
    pub cls: usize,
    pub picked: Vec<String>,
    pub rerolls_used: usize,
    pub reroll_rounds: Vec<usize>,
    pub breakdown: crate::twopick::eval::DeckEvalBreakdown,
}

/// 选择开局职业（1..=7）：综合预览 2 张金虹分 + 职业卡池均质 + 当期重随次数红利 DP。
pub fn pick_opening_class(
    opening_offers: &[[String; 2]],
    dps: &[RerollDpTable],
    eval: &TwoPickEvaluator,
) -> Result<(usize, Vec<f64>), String> {
    if opening_offers.len() != 7 || dps.len() != 7 {
        return Err("开局选职业需要完整 7 职业预览与 DP 表".into());
    }
    let mut totals = Vec::with_capacity(7);
    let mut best = 0_usize;
    for i in 0..7 {
        let pair = &opening_offers[i];
        let s = eval.card_score(&pair[0])
            + eval.card_score(&pair[1])
            + dps[i].dp[0][dps[i].max_rerolls];
        totals.push(s);
        if s > totals[best] {
            best = i;
        }
    }
    Ok((best + 1, totals))
}

/// 完整模拟一副 30 张双选牌组（支持指定或自动选职业，支持可选 `DraftModel`）。
#[allow(clippy::too_many_arguments)]
pub fn draft_full_deck(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dps: &[RerollDpTable],
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    forced_cls: Option<usize>,
    seed: u64,
) -> Result<DraftRunResult, String> {
    draft_full_deck_with_model(pool, rules, params, dps, eval, policy, None, forced_cls, seed)
}

#[allow(clippy::too_many_arguments)]
pub fn draft_full_deck_with_model(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dps: &[RerollDpTable],
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    draft_model: Option<&DraftModel>,
    forced_cls: Option<usize>,
    seed: u64,
) -> Result<DraftRunResult, String> {
    let opening = draw_opening_offers(pool, rules, seed, 0)?;
    let cls = match forced_cls {
        Some(c) if (1..=7).contains(&c) => c,
        Some(c) => return Err(format!("class 必须是 1 至 7，收到 {c}")),
        None => pick_opening_class(&opening, dps, eval)?.0,
    };
    let dp = &dps[cls - 1];
    let mut st = DraftState::start(pool, rules, params, cls, opening[cls - 1].clone(), seed, 0)?;
    let start_rerolls = st.rerolls_left;
    let mut reroll_rounds = Vec::new();
    while st.round < rules.round_count {
        let dec = decide_draft_step_with_model(&st, pool, rules, params, dp, eval, policy, draft_model, seed)?;
        match dec.action {
            DraftAction::Reroll => {
                reroll_rounds.push(st.round + 1);
                apply_reroll(&mut st, pool, rules, params, seed, 0)?;
            }
            DraftAction::PickLeft => {
                apply_pick(&mut st, 0, pool, rules, params, seed, 0)?;
            }
            DraftAction::PickRight => {
                apply_pick(&mut st, 1, pool, rules, params, seed, 0)?;
            }
        }
    }
    let breakdown = eval.eval_deck(&st.picked, cls, &policy.eval_weights());
    Ok(DraftRunResult {
        cls,
        picked: st.picked,
        rerolls_used: start_rerolls - st.rerolls_left,
        reroll_rounds,
        breakdown,
    })
}

/// 独立辅助：单次从给定 `(cls, round, rerolls_left, picked, excluded, offers)` 执行 `twopick_pick` 计算。
#[allow(clippy::too_many_arguments)]
pub fn evaluate_external_pick(
    cls: usize,
    round: usize,
    rerolls_left: usize,
    picked: Vec<String>,
    excluded_in_round: HashSet<String>,
    offers: [[String; 2]; 2],
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    seed: u64,
) -> Result<DraftDecision, String> {
    evaluate_external_pick_with_model(
        cls,
        round,
        rerolls_left,
        picked,
        excluded_in_round,
        offers,
        pool,
        rules,
        params,
        dp,
        eval,
        policy,
        None,
        seed,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_external_pick_with_model(
    cls: usize,
    round: usize,
    rerolls_left: usize,
    picked: Vec<String>,
    excluded_in_round: HashSet<String>,
    offers: [[String; 2]; 2],
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    dp: &RerollDpTable,
    eval: &TwoPickEvaluator,
    policy: &DraftPolicyConfig,
    draft_model: Option<&DraftModel>,
    seed: u64,
) -> Result<DraftDecision, String> {
    if !(1..=7).contains(&cls) {
        return Err(format!("class 必须是 1 至 7，收到 {cls}"));
    }
    if round >= rules.round_count {
        return Err(format!("round 越界: {round}"));
    }
    let mut prev = HashSet::with_capacity(4);
    for id in offers.iter().flatten() {
        prev.insert(id.clone());
    }
    let mut cum = excluded_in_round;
    cum.extend(prev.iter().cloned());
    let state = DraftState {
        cls,
        round,
        rerolls_left,
        reroll_index: 0,
        picked,
        current_offers: offers,
        previous_offer_ids: prev,
        cumulative_excluded_ids: cum,
    };
    let _ = draw_normal_offer;
    let _ = draw_reroll_offer;
    decide_draft_step_with_model(&state, pool, rules, params, dp, eval, policy, draft_model, seed)
}


/// Same-round repeat rerolls use the same empirical distribution. The next
/// row supplies the value of saving k rerolls for subsequent rounds.
pub(super) fn bellman_row(next: &[f64], normal_mean: f64, normal: &[f64], redraw: &[f64]) -> (Vec<f64>, Vec<f64>) {
    let mut values = vec![normal_mean + next[0]];
    let mut cutoffs = vec![f64::NEG_INFINITY];
    let mut repeat = f64::NEG_INFINITY;
    for k in 1..next.len() {
        let stop = if k == 1 {
            redraw.iter().sum::<f64>() / redraw.len() as f64 + next[0]
        } else {
            redraw.iter().map(|v| (v + next[k-1]).max(repeat)).sum::<f64>() / redraw.len() as f64
        };
        cutoffs.push(stop - next[k]);
        values.push(normal.iter().map(|v| (v + next[k]).max(stop)).sum::<f64>() / normal.len() as f64);
        repeat = stop;
    }
    (values, cutoffs)
}
