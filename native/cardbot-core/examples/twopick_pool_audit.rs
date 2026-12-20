//! 从 sv-cards.json 生成并审计普通双选候选卡池快照 `data/cards/twopick-current.json`。
//! 在仓库根目录执行：
//! `cargo run --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_pool_audit`

use cardbot_core::twopick::{audit_and_build_snapshot, TwoPickPool, TwoPickRules};
use serde_json::Value;
use std::fs;
use std::path::Path;

fn main() -> Result<(), String> {
    let rules_path = Path::new("data/rulesets/twopick-current.json");
    let cards_path = Path::new("data/cards/sv-cards.json");
    let out_path = Path::new("data/cards/twopick-current.json");

    let rules = TwoPickRules::load_from_path(rules_path)?;
    let raw_cards = fs::read_to_string(cards_path).map_err(|e| e.to_string())?;
    let all_cards: Vec<Value> = serde_json::from_str(&raw_cards).map_err(|e| e.to_string())?;

    let snapshot = audit_and_build_snapshot(&all_cards, &rules)?;
    // 用加载器反验一次，保证无 Token 混入与重复 ID。
    let _pool = TwoPickPool::from_snapshot(snapshot.clone())?;

    let text = serde_json::to_string_pretty(&snapshot).map_err(|e| e.to_string())?;
    fs::write(out_path, text).map_err(|e| e.to_string())?;

    let c = &snapshot.counts;
    println!("版本: {} (verified={})", snapshot.version, snapshot.verified);
    println!("候选卡包: {:?}", snapshot.source_sets);
    println!(
        "总计: {} | 铜: {} | 银: {} | 金: {} | 虹: {} | 职业: {} | 中立: {}",
        c.total, c.bronze, c.silver, c.gold, c.legendary, c.class_cards, c.neutral
    );
    println!("可达衍生/Token 卡数: {}", snapshot.reachable_token_ids.len());
    println!("已排除主卡数: {}", snapshot.excluded_card_ids.len());
    println!(
        "缺少通用 effects 声明的主卡 ({}): {:?}",
        snapshot.missing_effects_card_ids.len(),
        snapshot.missing_effects_card_ids
    );
    println!(
        "关联 Rust 专用逻辑卡 ({}): {:?}",
        snapshot.rust_special_card_ids.len(),
        snapshot.rust_special_card_ids
    );
    println!("分职业统计:");
    for (cls, map) in &c.by_class {
        println!(
            "  {cls}: total={} B={} S={} G={} L={}",
            map.get("total").copied().unwrap_or(0),
            map.get("bronze").copied().unwrap_or(0),
            map.get("silver").copied().unwrap_or(0),
            map.get("gold").copied().unwrap_or(0),
            map.get("legendary").copied().unwrap_or(0),
        );
    }
    Ok(())
}
