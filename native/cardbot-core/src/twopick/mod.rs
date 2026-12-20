//! Shadowverse: Worlds Beyond 普通双选（2Pick）规则、卡池与抽样模块。
//!
//! 本模块与构筑及全明星规则解耦；所有未标定概率默认保持为 `None`，
//! 禁止在正式路径静默解释为均匀抽取。

pub mod api;
pub mod benchmark;
pub mod burst;
pub mod draft;
pub mod eval;
pub mod offer;
pub mod play;
pub mod pool;
pub mod rules;
pub mod reroll_policy;
pub mod storm;
#[cfg(test)]
mod tests;

pub use draft::{
    decide_draft_step, draft_full_deck, evaluate_external_pick, pick_opening_class, DraftAction,
    DraftDecision, DraftMode, DraftPolicyConfig, DraftRunResult, RerollDpTable,
};
pub use eval::{DeckEvalBreakdown, DeckEvalWeights, TwoPickEvaluator};
pub use play::{
    apply_twopick_mulligan, compile_twopick_decider, deck_spec_from_ids, twopick_decider_spec,
    twopick_eval_opts, twopick_mulligan,
};

pub use offer::{
    apply_pick, apply_reroll, draw_normal_offer, draw_opening_offers, draw_reroll_offer,
    DraftState, OfferParams, RerollOutcome,
};
pub use pool::{
    audit_and_build_snapshot, collect_reachable_token_ids, rust_special_card_ids, PoolCard,
    PoolSnapshot, TwoPickPool,
};
pub use rules::{
    ExcludeMode, FinalRoundRule, NormalOfferRule, OpeningRule, RarityWeights, RerollRarityMode,
    RerollRule, RoundRarity, TwoPickRules, CLASSES,
};

/// 双选随机事件流标签，确保不同分支即使消耗不同次数随机抽取也不互相错位。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum DraftStream {
    Opening = 1,
    NormalOffer = 2,
    RerollOffer = 3,
    PolicyNoise = 4,
    OpponentDraft = 5,
    Shuffle = 6,
    BattleEffect = 7,
}

/// 事件级随机数派生键（Common Random Numbers 安全）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DraftRngKey {
    pub seed: u64,
    pub round: u8,
    pub reroll_index: u8,
    pub rollout_index: u32,
    pub stream: DraftStream,
}

/// 基于 SplitMix64 混合的确定性 64 位随机数发生器。
#[derive(Debug, Clone, Copy)]
pub struct StreamRng {
    state: u64,
}

impl StreamRng {
    #[inline]
    pub fn from_seed(seed: u64) -> Self {
        Self { state: seed }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        // 使用高 53 位构造 [0, 1) 均匀分布。
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1_u64 << 53) as f64))
    }

    #[inline]
    pub fn gen_range(&mut self, upper: usize) -> usize {
        if upper <= 1 {
            return 0;
        }
        let u = upper as u64;
        // 拒绝采样避免取模偏差。
        let zone = u64::MAX - (u64::MAX % u);
        loop {
            let v = self.next_u64();
            if v < zone {
                return (v % u) as usize;
            }
        }
    }

    pub fn shuffle<T>(&mut self, items: &mut [T]) {
        let mut i = items.len();
        while i > 1 {
            i -= 1;
            let j = self.gen_range(i + 1);
            items.swap(i, j);
        }
    }
}

#[inline]
fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// 根据 `(seed, round, reroll_index, rollout_index, stream)` 派生独立随机流。
#[inline]
pub fn derive_rng(
    seed: u64,
    round: u8,
    reroll_index: u8,
    rollout_index: u32,
    stream: DraftStream,
) -> StreamRng {
    let mut h = splitmix64(seed);
    let packed = ((round as u64) << 48)
        | ((reroll_index as u64) << 40)
        | ((stream as u64) << 32)
        | (rollout_index as u64);
    h = splitmix64(h ^ packed);
    StreamRng::from_seed(h)
}

#[inline]
pub fn derive_rng_from_key(key: DraftRngKey) -> StreamRng {
    derive_rng(
        key.seed,
        key.round,
        key.reroll_index,
        key.rollout_index,
        key.stream,
    )
}
