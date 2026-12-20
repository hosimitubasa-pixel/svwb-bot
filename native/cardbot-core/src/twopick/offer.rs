//! 普通双选抽样与状态推进（原始抽取与重随抽取严格分离）。

use crate::twopick::pool::{PoolCard, TwoPickPool};
use crate::twopick::rules::{
    ExcludeMode, RarityWeights, RerollRarityMode, RoundRarity, TwoPickRules,
};
use crate::twopick::{derive_rng, DraftStream, StreamRng};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// 运行时显式概率参数（禁止在未标定时静默使用默认值）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferParams {
    pub normal_neutral_rate: f64,
    pub reroll_neutral_rate: f64,
    pub reroll_rarity_weights: Option<RarityWeights>,
    /// 标明是否来自实验假设而非真实录盘标定。
    pub experimental: bool,
}

impl OfferParams {
    /// 从规则文件解析；任一必需未标定概率缺失时返回明确错误。
    pub fn from_rules(rules: &TwoPickRules) -> Result<Self, String> {
        let normal_neutral_rate = rules
            .normal_offer
            .neutral_rate
            .ok_or("normalOffer.neutralRate 尚未标定；请先传入显式实验 OfferParams")?;
        let reroll_neutral_rate = rules
            .reroll
            .neutral_rate
            .ok_or("reroll.neutralRate 尚未标定；请先传入显式实验 OfferParams")?;
        if matches!(rules.reroll.rarity_mode, RerollRarityMode::All)
            && rules.reroll.rarity_weights.is_none()
        {
            return Err("reroll.rarityWeights 尚未标定；请先传入显式实验 OfferParams".into());
        }
        Ok(Self {
            normal_neutral_rate,
            reroll_neutral_rate,
            reroll_rarity_weights: rules.reroll.rarity_weights.clone(),
            experimental: !rules.verified,
        })
    }

    pub fn validate(&self, rules: &TwoPickRules) -> Result<(), String> {
        if !self.normal_neutral_rate.is_finite()
            || !(0.0..=1.0).contains(&self.normal_neutral_rate)
        {
            return Err(format!(
                "normalNeutralRate 必须在 [0, 1] 内: {}",
                self.normal_neutral_rate
            ));
        }
        if !self.reroll_neutral_rate.is_finite()
            || !(0.0..=1.0).contains(&self.reroll_neutral_rate)
        {
            return Err(format!(
                "rerollNeutralRate 必须在 [0, 1] 内: {}",
                self.reroll_neutral_rate
            ));
        }
        if matches!(rules.reroll.rarity_mode, RerollRarityMode::All) {
            let rw = self
                .reroll_rarity_weights
                .as_ref()
                .ok_or("reroll.rarityMode=all 需要显式提供 rerollRarityWeights")?;
            rw.validate("rerollRarityWeights")?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct DraftState {
    pub cls: usize,
    pub round: usize,
    pub rerolls_left: usize,
    pub reroll_index: u8,
    pub picked: Vec<String>,
    pub current_offers: [[String; 2]; 2],
    pub previous_offer_ids: HashSet<String>,
    pub cumulative_excluded_ids: HashSet<String>,
}

#[derive(Debug, Clone)]
pub struct RerollOutcome {
    pub offers: [[String; 2]; 2],
    pub rerolls_left: usize,
    pub reroll_index: u8,
}

fn pick_weighted_index(rng: &mut StreamRng, weights: &[f64]) -> Option<usize> {
    let total: f64 = weights.iter().sum();
    if total <= 0.0 || !total.is_finite() {
        return None;
    }
    let mut r = rng.next_f64() * total;
    for (i, &w) in weights.iter().enumerate() {
        if w <= 0.0 {
            continue;
        }
        if r < w {
            return Some(i);
        }
        r -= w;
    }
    weights.iter().rposition(|&w| w > 0.0)
}

fn draw_distinct_card<'a>(
    rng: &mut StreamRng,
    class_pool: &[&'a PoolCard],
    neutral_pool: &[&'a PoolCard],
    neutral_rate: f64,
    used: &HashSet<String>,
    rarity_weights: Option<&RarityWeights>,
    require_legendary: bool,
) -> Result<&'a PoolCard, String> {
    let filter = |pool: &[&'a PoolCard]| -> Vec<&'a PoolCard> {
        pool.iter()
            .copied()
            .filter(|c| !used.contains(&c.id) && (!require_legendary || c.rarity == 4))
            .collect()
    };
    let cls_cands = filter(class_pool);
    let neu_cands = filter(neutral_pool);
    let use_neutral = match (cls_cands.is_empty(), neu_cands.is_empty()) {
        (true, true) => return Err("候选池不足以抽出不重复卡牌".into()),
        (true, false) => true,
        (false, true) => false,
        (false, false) => rng.next_f64() < neutral_rate,
    };
    let cands = if use_neutral { &neu_cands } else { &cls_cands };
    if let Some(rw) = rarity_weights {
        let ws: Vec<f64> = cands.iter().map(|c| rw.weight_of(c.rarity)).collect();
        if let Some(i) = pick_weighted_index(rng, &ws) {
            return Ok(cands[i]);
        }
        // 所选阵营在当前权重下为空时回退另一阵营。
        let fallback = if use_neutral { &cls_cands } else { &neu_cands };
        let fws: Vec<f64> = fallback.iter().map(|c| rw.weight_of(c.rarity)).collect();
        if let Some(i) = pick_weighted_index(rng, &fws) {
            return Ok(fallback[i]);
        }
        return Err("当前稀有度权重下无可用卡牌".into());
    }
    Ok(cands[rng.gen_range(cands.len())])
}

/// 抽取开局 7 职业双卡预览（每职业仅使用职业池，且满足 `opening.min_legendary`）。
pub fn draw_opening_offers(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    seed: u64,
    rollout_index: u32,
) -> Result<Vec<[String; 2]>, String> {
    let mut rng = derive_rng(seed, 0, 0, rollout_index, DraftStream::Opening);
    let mut out = Vec::with_capacity(7);
    for cls in 1..=7 {
        let cls_cands: Vec<&PoolCard> = pool
            .cards
            .iter()
            .filter(|c| c.cls == cls && c.opening_allowed)
            .collect();
        let neu_cands: Vec<&PoolCard> = if rules.opening.allow_neutral {
            pool.cards
                .iter()
                .filter(|c| c.cls == 0 && c.opening_allowed)
                .collect()
        } else {
            Vec::new()
        };
        let mut chosen = Vec::with_capacity(rules.opening_size);
        let mut used = HashSet::new();
        for slot in 0..rules.opening_size {
            let need_leg = slot < rules.opening.min_legendary;
            let card = draw_distinct_card(
                &mut rng,
                &cls_cands,
                &neu_cands,
                if neu_cands.is_empty() { 0.0 } else { 0.1 },
                &used,
                None,
                need_leg,
            )?;
            used.insert(card.id.clone());
            chosen.push(card.id.clone());
        }
        if rules.opening_size != 2 {
            return Err("当前开局接口仅支持 openingSize = 2".into());
        }
        out.push([chosen[0].clone(), chosen[1].clone()]);
    }
    Ok(out)
}

fn draw_four_offer(
    rng: &mut StreamRng,
    pool: &TwoPickPool,
    cls: usize,
    round_rarity: Option<RoundRarity>,
    neutral_rate: f64,
    excluded: &HashSet<String>,
    rarity_weights: Option<&RarityWeights>,
    min_legendary_shown: usize,
) -> Result<[[String; 2]; 2], String> {
    let fits = |c: &&PoolCard| -> bool {
        !excluded.contains(&c.id) && round_rarity.is_none_or(|rr| rr.allows_rarity(c.rarity))
    };
    let cls_pool: Vec<&PoolCard> = pool
        .cards
        .iter()
        .filter(|c| c.cls == cls)
        .filter(fits)
        .collect();
    let neu_pool: Vec<&PoolCard> = pool
        .cards
        .iter()
        .filter(|c| c.cls == 0)
        .filter(fits)
        .collect();

    let mut used = excluded.clone();
    let mut picked: Vec<&PoolCard> = Vec::with_capacity(4);
    for slot in 0..4 {
        let leg_so_far = picked.iter().filter(|c| c.rarity == 4).count();
        let slots_left = 4 - slot;
        let require_leg = leg_so_far + slots_left <= min_legendary_shown;
        let card = draw_distinct_card(
            rng,
            &cls_pool,
            &neu_pool,
            neutral_rate,
            &used,
            rarity_weights,
            require_leg,
        )?;
        used.insert(card.id.clone());
        picked.push(card);
    }
    // 保证保底虹卡位置也被打乱，避免固定出现在第 4 槽。
    rng.shuffle(&mut picked);
    Ok([
        [picked[0].id.clone(), picked[1].id.clone()],
        [picked[2].id.clone(), picked[3].id.clone()],
    ])
}

/// 独立实现：普通轮次原始展示抽取（严格遵守轮次稀有度与末轮虹卡保底）。
pub fn draw_normal_offer(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    cls: usize,
    round: usize,
    seed: u64,
    rollout_index: u32,
) -> Result<[[String; 2]; 2], String> {
    if !(1..=7).contains(&cls) {
        return Err(format!("class 必须是 1 至 7，收到 {cls}"));
    }
    params.validate(rules)?;
    let round_rarity = *rules
        .rounds
        .get(round)
        .ok_or_else(|| format!("round 越界: {round}"))?;
    let min_leg = if round + 1 == rules.round_count {
        rules.final_round.min_legendary_shown
    } else {
        0
    };
    let mut rng = derive_rng(
        seed,
        (round + 1) as u8,
        0,
        rollout_index,
        DraftStream::NormalOffer,
    );
    let empty = HashSet::new();
    draw_four_offer(
        &mut rng,
        pool,
        cls,
        Some(round_rarity),
        params.normal_neutral_rate,
        &empty,
        None,
        min_leg,
    )
}

/// 独立实现：重随展示抽取（按规则决定是否突破稀有度、以及 `previous_offer` / `cumulative` 排除模式）。
pub fn draw_reroll_offer(
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    cls: usize,
    round: usize,
    reroll_index: u8,
    previous_offer: &HashSet<String>,
    cumulative_excluded: &HashSet<String>,
    seed: u64,
    rollout_index: u32,
) -> Result<[[String; 2]; 2], String> {
    if !(1..=7).contains(&cls) {
        return Err(format!("class 必须是 1 至 7，收到 {cls}"));
    }
    if reroll_index == 0 {
        return Err("reroll_index 必须从 1 开始".into());
    }
    params.validate(rules)?;
    let round_rarity = *rules
        .rounds
        .get(round)
        .ok_or_else(|| format!("round 越界: {round}"))?;
    let rarity_filter = match rules.reroll.rarity_mode {
        RerollRarityMode::All => None,
        RerollRarityMode::KeepRound => Some(round_rarity),
    };
    let rarity_weights = match rules.reroll.rarity_mode {
        RerollRarityMode::All => params.reroll_rarity_weights.as_ref(),
        RerollRarityMode::KeepRound => None,
    };
    let excluded = match rules.reroll.exclude_mode {
        ExcludeMode::PreviousOffer => previous_offer,
        ExcludeMode::Cumulative => cumulative_excluded,
    };
    let mut rng = derive_rng(
        seed,
        (round + 1) as u8,
        reroll_index,
        rollout_index,
        DraftStream::RerollOffer,
    );
    draw_four_offer(
        &mut rng,
        pool,
        cls,
        rarity_filter,
        params.reroll_neutral_rate,
        excluded,
        rarity_weights,
        0,
    )
}

fn flatten_offer(offers: &[[String; 2]; 2]) -> HashSet<String> {
    let mut set = HashSet::with_capacity(4);
    for pair in offers {
        for id in pair {
            set.insert(id.clone());
        }
    }
    set
}

impl DraftState {
    pub fn start(
        pool: &TwoPickPool,
        rules: &TwoPickRules,
        params: &OfferParams,
        cls: usize,
        opening_pair: [String; 2],
        seed: u64,
        rollout_index: u32,
    ) -> Result<Self, String> {
        let rerolls_left = rules.effective_reroll_count(cls)?;
        let offers = draw_normal_offer(pool, rules, params, cls, 0, seed, rollout_index)?;
        let shown = flatten_offer(&offers);
        Ok(Self {
            cls,
            round: 0,
            rerolls_left,
            reroll_index: 0,
            picked: opening_pair.to_vec(),
            current_offers: offers,
            previous_offer_ids: shown.clone(),
            cumulative_excluded_ids: shown,
        })
    }
}

/// 执行重随：消耗 1 次重随次数，**不推进轮次**，按配置更新排除集合。
pub fn apply_reroll(
    state: &mut DraftState,
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    seed: u64,
    rollout_index: u32,
) -> Result<RerollOutcome, String> {
    if state.round >= rules.round_count {
        return Err("选牌已结束，无法重随".into());
    }
    if state.rerolls_left == 0 {
        return Err("剩余重随次数为 0".into());
    }
    let next_reroll_idx = state.reroll_index.checked_add(1).ok_or("reroll_index 溢出")?;
    let next_offers = draw_reroll_offer(
        pool,
        rules,
        params,
        state.cls,
        state.round,
        next_reroll_idx,
        &state.previous_offer_ids,
        &state.cumulative_excluded_ids,
        seed,
        rollout_index,
    )?;
    let shown = flatten_offer(&next_offers);
    state.rerolls_left -= 1;
    state.reroll_index = next_reroll_idx;
    state.current_offers = next_offers.clone();
    state.previous_offer_ids = shown.clone();
    state.cumulative_excluded_ids.extend(shown);
    Ok(RerollOutcome {
        offers: next_offers,
        rerolls_left: state.rerolls_left,
        reroll_index: state.reroll_index,
    })
}

/// 选择左（0）或右（1），并推进到下一轮（独立从 `NormalOffer` 流抽样）。
pub fn apply_pick(
    state: &mut DraftState,
    side: usize,
    pool: &TwoPickPool,
    rules: &TwoPickRules,
    params: &OfferParams,
    seed: u64,
    rollout_index: u32,
) -> Result<bool, String> {
    if side > 1 {
        return Err("side 必须为 0（左）或 1（右）".into());
    }
    if state.round >= rules.round_count {
        return Err("选牌已结束".into());
    }
    state.picked.extend(state.current_offers[side].clone());
    state.round += 1;
    state.reroll_index = 0;
    if state.round >= rules.round_count {
        state.previous_offer_ids.clear();
        state.cumulative_excluded_ids.clear();
        return Ok(true);
    }
    let next_offers = draw_normal_offer(
        pool,
        rules,
        params,
        state.cls,
        state.round,
        seed,
        rollout_index,
    )?;
    let shown = flatten_offer(&next_offers);
    state.current_offers = next_offers;
    state.previous_offer_ids = shown.clone();
    state.cumulative_excluded_ids = shown;
    Ok(false)
}
