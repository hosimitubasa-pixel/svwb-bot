//! 普通双选（2Pick）规则定义与合法性校验。

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

/// 职业索引约定：0=中立，1..=7 依次为精灵/皇家/巫师/龙/梦魇/主教/复仇者（对齐 `allstar.rs`）。
pub const CLASSES: [&str; 8] = [
    "中立",
    "精灵",
    "皇家",
    "巫师",
    "龙",
    "梦魇",
    "主教",
    "复仇者",
];

pub fn class_index_from_name(name: &str) -> Option<usize> {
    match name {
        "中立" => Some(0),
        "精灵" => Some(1),
        "皇家" => Some(2),
        "巫师" => Some(3),
        "龙" | "龙族" => Some(4),
        "梦魇" => Some(5),
        "主教" => Some(6),
        "复仇者" => Some(7),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoundRarity {
    Bronze,
    Silver,
    Gold,
    Legendary,
    GoldLegendary,
}

impl RoundRarity {
    pub fn allows_rarity(self, rarity: u8) -> bool {
        match self {
            Self::Bronze => rarity == 1,
            Self::Silver => rarity == 2,
            Self::Gold => rarity == 3,
            Self::Legendary => rarity == 4,
            Self::GoldLegendary => rarity == 3 || rarity == 4,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExcludeMode {
    /// 仅排除直前一次展示的 4 张牌（允许更早展示过的牌再次出现）。
    PreviousOffer,
    /// 累积排除本轮历史上所有出现过的牌。
    Cumulative,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RerollRarityMode {
    /// 突破原始轮次稀有度，从全稀有度卡池抽取。
    All,
    /// 保留当前轮次的稀有度限制（用于对照实验）。
    KeepRound,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RarityWeights {
    pub bronze: f64,
    pub silver: f64,
    pub gold: f64,
    pub legendary: f64,
}

impl RarityWeights {
    pub fn uniform() -> Self {
        Self {
            bronze: 1.0,
            silver: 1.0,
            gold: 1.0,
            legendary: 1.0,
        }
    }

    pub fn weight_of(&self, rarity: u8) -> f64 {
        match rarity {
            1 => self.bronze,
            2 => self.silver,
            3 => self.gold,
            4 => self.legendary,
            _ => 0.0,
        }
    }

    pub fn validate(&self, label: &str) -> Result<(), String> {
        let vals = [self.bronze, self.silver, self.gold, self.legendary];
        if vals.iter().any(|v| !v.is_finite() || *v < 0.0) {
            return Err(format!("{label} 权重必须为非负有限数"));
        }
        if vals.iter().sum::<f64>() <= 0.0 {
            return Err(format!("{label} 权重之和必须大于 0"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OpeningRule {
    pub allow_neutral: bool,
    pub min_legendary: usize,
    #[serde(default)]
    pub excluded_card_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinalRoundRule {
    pub min_legendary_shown: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RerollRule {
    pub base_count: usize,
    #[serde(default)]
    pub class_overrides: BTreeMap<String, usize>,
    pub exclude_mode: ExcludeMode,
    pub rarity_mode: RerollRarityMode,
    pub rarity_weights: Option<RarityWeights>,
    pub neutral_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NormalOfferRule {
    pub neutral_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TwoPickRules {
    pub version: String,
    pub verified: bool,
    #[serde(default)]
    pub verification_notes: String,
    #[serde(default)]
    pub source_sets: Vec<i32>,
    pub deck_size: usize,
    pub opening_size: usize,
    pub round_count: usize,
    pub rounds: Vec<RoundRarity>,
    pub opening: OpeningRule,
    pub final_round: FinalRoundRule,
    pub reroll: RerollRule,
    pub normal_offer: NormalOfferRule,
    #[serde(default)]
    pub excluded_card_ids: Vec<String>,
    #[serde(default)]
    pub additional_card_ids: Vec<String>,
}

impl TwoPickRules {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("读取双选规则失败: {e}"))?;
        Self::from_json_str(&raw)
    }

    pub fn from_json_str(raw: &str) -> Result<Self, String> {
        let rules: Self = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("解析双选规则 JSON 失败: {e}"))?;
        rules.validate()?;
        Ok(rules)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.version.trim().is_empty() {
            return Err("version 不能为空".into());
        }
        if self.opening_size == 0 || self.opening_size > 2 {
            return Err(format!("openingSize 非法: {}", self.opening_size));
        }
        if self.round_count == 0 {
            return Err("roundCount 必须大于 0".into());
        }
        if self.rounds.len() != self.round_count {
            return Err(format!(
                "rounds 长度 ({}) 与 roundCount ({}) 不一致",
                self.rounds.len(),
                self.round_count
            ));
        }
        let expected_deck = self.opening_size + self.round_count * 2;
        if self.deck_size != expected_deck {
            return Err(format!(
                "deckSize ({}) 与 openingSize + roundCount * 2 ({}) 不一致",
                self.deck_size, expected_deck
            ));
        }
        if self.opening.min_legendary > self.opening_size {
            return Err("opening.minLegendary 不能大于 openingSize".into());
        }
        if self.final_round.min_legendary_shown > 4 {
            return Err("finalRound.minLegendaryShown 不能大于 4".into());
        }
        if self.final_round.min_legendary_shown > 0
            && !matches!(self.rounds.last(), Some(RoundRarity::GoldLegendary | RoundRarity::Legendary))
        {
            return Err("finalRound 要求保底虹卡时末轮必须允许虹卡".into());
        }
        if let Some(p) = self.normal_offer.neutral_rate {
            if !p.is_finite() || !(0.0..=1.0).contains(&p) {
                return Err(format!("normalOffer.neutralRate 必须在 [0, 1] 内: {p}"));
            }
        }
        if let Some(p) = self.reroll.neutral_rate {
            if !p.is_finite() || !(0.0..=1.0).contains(&p) {
                return Err(format!("reroll.neutralRate 必须在 [0, 1] 内: {p}"));
            }
        }
        if let Some(rw) = &self.reroll.rarity_weights {
            rw.validate("reroll.rarityWeights")?;
        }
        for (k, v) in &self.reroll.class_overrides {
            let valid_name = class_index_from_name(k).is_some_and(|i| (1..=7).contains(&i));
            let valid_idx = k.parse::<usize>().is_ok_and(|i| (1..=7).contains(&i));
            if !valid_name && !valid_idx {
                return Err(format!("reroll.classOverrides 含非法职业键: {k}"));
            }
            if *v > 50 {
                return Err(format!("reroll.classOverrides[{k}] 数值异常: {v}"));
            }
        }
        let ex: HashSet<_> = self.excluded_card_ids.iter().collect();
        for id in &self.additional_card_ids {
            if ex.contains(id) {
                return Err(format!("卡牌 {id} 同时出现在 excludedCardIds 和 additionalCardIds"));
            }
        }
        Ok(())
    }

    /// 返回指定职业（1..=7）的初始重随次数。
    pub fn effective_reroll_count(&self, cls: usize) -> Result<usize, String> {
        if !(1..=7).contains(&cls) {
            return Err(format!("class 必须是 1 至 7，收到 {cls}"));
        }
        let cls_name = CLASSES[cls];
        let cls_key = cls.to_string();
        if let Some(&n) = self.reroll.class_overrides.get(&cls_key) {
            return Ok(n);
        }
        if let Some(&n) = self.reroll.class_overrides.get(cls_name) {
            return Ok(n);
        }
        if cls == 4 {
            if let Some(&n) = self.reroll.class_overrides.get("龙族") {
                return Ok(n);
            }
        }
        Ok(self.reroll.base_count)
    }
}
