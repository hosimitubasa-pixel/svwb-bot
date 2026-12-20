//! 普通双选卡池快照构建、审计与加载。

use crate::twopick::rules::{class_index_from_name, TwoPickRules};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::path::Path;

/// 仓库已知走 Rust 专用结算逻辑的卡牌 ID（不依赖通用 `effects` 声明）。
pub fn rust_special_card_ids() -> BTreeSet<&'static str> {
    [
        "10104120", // 终极之罪·深渊之主
        "10142110", // 煌牙的义勇·基德
        "10252110", // 爆破之翼·圮尤拉
        "10334120", // 绝尽的显现·莱奥
        "10341110", // 侮蔑的肯定者
        "10851110", // 通透的信念·安瑟珠
        "10924120", // 武皇的变貌·贝尔铁佐
        "90021310", // 黄金短剑（registry.rs L1352 专用补丁）
        "90034120", // 式神·贵人
        "90074120", // 洛伊德
        "90074320", // 天斧深渊
    ]
    .into_iter()
    .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolCard {
    pub id: String,
    pub name: String,
    pub cls: usize,
    pub cls_name: String,
    pub rarity: u8,
    pub cost: i32,
    pub card_type: String,
    pub set_id: i32,
    pub set_name: String,
    pub is_token: bool,
    pub opening_allowed: bool,
    pub has_effects_decl: bool,
    pub rust_special: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolCounts {
    pub total: usize,
    pub bronze: usize,
    pub silver: usize,
    pub gold: usize,
    pub legendary: usize,
    pub neutral: usize,
    pub class_cards: usize,
    pub by_class: BTreeMap<String, BTreeMap<String, usize>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PoolSnapshot {
    pub version: String,
    pub verified: bool,
    pub source_sets: Vec<i32>,
    pub counts: PoolCounts,
    pub cards: Vec<PoolCard>,
    pub reachable_token_ids: Vec<String>,
    pub excluded_card_ids: Vec<String>,
    pub missing_effects_card_ids: Vec<String>,
    pub rust_special_card_ids: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct TwoPickPool {
    pub version: String,
    pub verified: bool,
    pub cards: Vec<PoolCard>,
    by_id: BTreeMap<String, usize>,
}

impl TwoPickPool {
    pub fn from_snapshot(snap: PoolSnapshot) -> Result<Self, String> {
        let mut by_id = BTreeMap::new();
        for (i, c) in snap.cards.iter().enumerate() {
            if c.is_token {
                return Err(format!("Token 卡 {} ({}) 不得混入主选牌池", c.id, c.name));
            }
            if c.cls > 7 {
                return Err(format!("卡牌 {} 职业索引非法: {}", c.id, c.cls));
            }
            if !(1..=4).contains(&c.rarity) {
                return Err(format!("卡牌 {} 稀有度非法: {}", c.id, c.rarity));
            }
            if by_id.insert(c.id.clone(), i).is_some() {
                return Err(format!("卡池存在重复卡牌 ID: {}", c.id));
            }
        }
        Ok(Self {
            version: snap.version,
            verified: snap.verified,
            cards: snap.cards,
            by_id,
        })
    }

    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("读取双选卡池快照失败: {e}"))?;
        let snap: PoolSnapshot = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("解析双选卡池快照失败: {e}"))?;
        Self::from_snapshot(snap)
    }

    pub fn get_by_id(&self, id: &str) -> Option<&PoolCard> {
        self.by_id.get(id).map(|&i| &self.cards[i])
    }

    pub fn class_cards(&self, cls: usize) -> Vec<&PoolCard> {
        self.cards.iter().filter(|c| c.cls == cls).collect()
    }

    pub fn neutral_cards(&self) -> Vec<&PoolCard> {
        self.cards.iter().filter(|c| c.cls == 0).collect()
    }
}

fn has_nonempty_effects(card: &Value) -> bool {
    card.get("effects")
        .and_then(|v| v.as_object())
        .is_some_and(|m| !m.is_empty())
}

fn collect_token_ids_from_value(v: &Value, token_set: &HashSet<String>, out: &mut BTreeSet<String>) {
    match v {
        Value::String(s) => {
            if token_set.contains(s) {
                out.insert(s.clone());
            }
        }
        Value::Array(arr) => {
            for x in arr {
                collect_token_ids_from_value(x, token_set, out);
            }
        }
        Value::Object(map) => {
            for x in map.values() {
                collect_token_ids_from_value(x, token_set, out);
            }
        }
        _ => {}
    }
}

/// 从候选主卡的 `effects` 与文本引用中提取可达衍生/Token 卡 ID（含递归引用）。
pub fn collect_reachable_token_ids(all_cards: &[Value], pool_ids: &HashSet<String>) -> Vec<String> {
    let mut card_by_id = BTreeMap::new();
    let mut token_set = HashSet::new();
    let mut name_to_token_id = BTreeMap::new();
    for c in all_cards {
        let Some(id) = c.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        card_by_id.insert(id.to_string(), c);
        if c.get("isToken").and_then(|v| v.as_bool()) == Some(true) {
            token_set.insert(id.to_string());
            if let Some(name) = c.get("name").and_then(|v| v.as_str()) {
                if !name.is_empty() {
                    name_to_token_id.insert(name.to_string(), id.to_string());
                }
            }
        }
    }

    let mut visited = BTreeSet::new();
    let mut queue: Vec<String> = pool_ids.iter().cloned().collect();
    while let Some(id) = queue.pop() {
        let Some(card) = card_by_id.get(&id) else {
            continue;
        };
        let mut found = BTreeSet::new();
        if let Some(eff) = card.get("effects") {
            collect_token_ids_from_value(eff, &token_set, &mut found);
        }
        // 也检查卡面文本里用「名称」引用的衍生 Token（例如专用逻辑卡）。
        let text = format!(
            "{}\n{}",
            card.get("text").and_then(|v| v.as_str()).unwrap_or(""),
            card.get("evoText").and_then(|v| v.as_str()).unwrap_or("")
        );
        for (name, tid) in &name_to_token_id {
            if text.contains(&format!("「{name}」")) || text.contains(name) {
                found.insert(tid.clone());
            }
        }
        for tid in found {
            if visited.insert(tid.clone()) {
                queue.push(tid);
            }
        }
    }
    visited.into_iter().collect()
}

/// 根据 `sv-cards.json` 与 `TwoPickRules` 生成完整双选卡池快照与审计计数。
pub fn audit_and_build_snapshot(
    all_cards: &[Value],
    rules: &TwoPickRules,
) -> Result<PoolSnapshot, String> {
    let source_sets: HashSet<i32> = rules.source_sets.iter().copied().collect();
    let excluded: HashSet<&str> = rules.excluded_card_ids.iter().map(String::as_str).collect();
    let additional: HashSet<&str> = rules.additional_card_ids.iter().map(String::as_str).collect();
    let opening_excluded: HashSet<&str> = rules
        .opening
        .excluded_card_ids
        .iter()
        .map(String::as_str)
        .collect();
    let special = rust_special_card_ids();

    let mut cards = Vec::new();
    let mut missing_effects = Vec::new();
    let mut present_special = Vec::new();
    let mut pool_ids = HashSet::new();
    let mut actual_excluded = Vec::new();

    for c in all_cards {
        let Some(id) = c.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let is_token = c.get("isToken").and_then(|v| v.as_bool()).unwrap_or(false);
        let set_id = c.get("setId").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let in_source = source_sets.contains(&set_id) || additional.contains(id);
        if !in_source {
            continue;
        }
        if is_token {
            continue;
        }
        if excluded.contains(id) {
            actual_excluded.push(id.to_string());
            continue;
        }
        let cls_name = c.get("cls").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let Some(cls) = class_index_from_name(&cls_name) else {
            return Err(format!("卡牌 {id} 职业无法映射: {cls_name}"));
        };
        let rarity = c.get("rarity").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
        if !(1..=4).contains(&rarity) {
            return Err(format!("卡牌 {id} 稀有度非法: {rarity}"));
        }
        let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let cost = c.get("cost").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
        let card_type = c.get("type").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let set_name = c.get("set").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let has_eff = has_nonempty_effects(c);
        let is_special = special.contains(id);
        let opening_allowed = (rules.opening.allow_neutral || cls != 0)
            && (rarity == 3 || rarity == 4)
            && !opening_excluded.contains(id);

        if !has_eff {
            missing_effects.push(id.to_string());
        }
        if is_special {
            present_special.push(id.to_string());
        }
        pool_ids.insert(id.to_string());
        cards.push(PoolCard {
            id: id.to_string(),
            name,
            cls,
            cls_name,
            rarity,
            cost,
            card_type,
            set_id,
            set_name,
            is_token: false,
            opening_allowed,
            has_effects_decl: has_eff,
            rust_special: is_special,
        });
    }

    cards.sort_by(|a, b| a.id.cmp(&b.id));
    actual_excluded.sort();
    missing_effects.sort();
    present_special.sort();

    let reachable_token_ids = collect_reachable_token_ids(all_cards, &pool_ids);
    for tid in &reachable_token_ids {
        if special.contains(tid.as_str()) && !present_special.contains(tid) {
            present_special.push(tid.clone());
        }
    }
    present_special.sort();

    let mut bronze = 0;
    let mut silver = 0;
    let mut gold = 0;
    let mut legendary = 0;
    let mut neutral = 0;
    let mut class_cards = 0;
    let mut by_class: BTreeMap<String, BTreeMap<String, usize>> = BTreeMap::new();
    for c in &cards {
        match c.rarity {
            1 => bronze += 1,
            2 => silver += 1,
            3 => gold += 1,
            4 => legendary += 1,
            _ => {}
        }
        if c.cls == 0 {
            neutral += 1;
        } else {
            class_cards += 1;
        }
        let rname = match c.rarity {
            1 => "bronze",
            2 => "silver",
            3 => "gold",
            4 => "legendary",
            _ => "other",
        };
        let entry = by_class.entry(c.cls_name.clone()).or_default();
        *entry.entry(rname.to_string()).or_insert(0) += 1;
        *entry.entry("total".to_string()).or_insert(0) += 1;
    }

    Ok(PoolSnapshot {
        version: rules.version.clone(),
        verified: rules.verified,
        source_sets: rules.source_sets.clone(),
        counts: PoolCounts {
            total: cards.len(),
            bronze,
            silver,
            gold,
            legendary,
            neutral,
            class_cards,
            by_class,
        },
        cards,
        reachable_token_ids,
        excluded_card_ids: actual_excluded,
        missing_effects_card_ids: missing_effects,
        rust_special_card_ids: present_special,
    })
}
