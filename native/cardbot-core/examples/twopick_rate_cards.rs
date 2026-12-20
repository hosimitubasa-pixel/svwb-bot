//! 生成普通双选（2Pick）307 张主卡结构基础分表 `data/cards/twopick-base-scores.json`。
//! 在仓库根目录执行：
//! `cargo run --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_rate_cards`

use cardbot_core::twopick::{
    eval::{score_raw_card_structural, verify_scores_cover_pool, BaseScoreTable, TwoPickEvaluator},
    TwoPickPool,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

fn main() -> Result<(), String> {
    let pool = TwoPickPool::load_from_path(Path::new("data/cards/twopick-current.json"))?;
    let raw_cards: Vec<Value> = serde_json::from_str(
        &fs::read_to_string("data/cards/sv-cards.json").map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let raw_map: BTreeMap<&str, &Value> = raw_cards
        .iter()
        .filter_map(|c| c.get("id").and_then(|v| v.as_str()).map(|s| (s, c)))
        .collect();

    let mut entries = Vec::with_capacity(pool.cards.len());
    for pc in &pool.cards {
        let raw = raw_map
            .get(pc.id.as_str())
            .ok_or_else(|| format!("sv-cards.json 缺失 {}", pc.id))?;
        entries.push(score_raw_card_structural(raw));
    }

    let table = BaseScoreTable {
        version: pool.version.clone(),
        source: "structural_heuristic_v1_no_allstar_labels".into(),
        experimental: true,
        cards: entries,
    };
    let eval = TwoPickEvaluator::from_table(table.clone());
    verify_scores_cover_pool(&eval, &pool)?;

    let out = Path::new("data/cards/twopick-base-scores.json");
    fs::write(out, serde_json::to_string_pretty(&table).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;

    let mut by_r: BTreeMap<u8, (usize, f64)> = BTreeMap::new();
    for e in &table.cards {
        let p = by_r.entry(e.rarity).or_insert((0, 0.0));
        p.0 += 1;
        p.1 += e.base_score;
    }
    println!("生成成功: {} 张卡 -> {}", table.cards.len(), out.display());
    for (r, (n, sum)) in by_r {
        println!("  稀有度 {r}: n={n}, mean={:.2}", sum / n as f64);
    }
    let mut top = table.cards.clone();
    top.sort_by(|a, b| b.base_score.total_cmp(&a.base_score));
    println!("Top 10:");
    for e in top.iter().take(10) {
        println!("  {} {} (cls={}, R={}, C={}): {:.2}", e.id, e.name, e.cls, e.rarity, e.cost, e.base_score);
    }
    Ok(())
}
