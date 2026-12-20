//! 普通双选（2Pick）专属对手爆发估计器（严格与构筑 18 套 `opp-burst-table.json` 隔离）。
//! 仅读取公开信息：对手职业、PP、公开进化点、我方守护数、对手手牌张数、我方当前血量。

use crate::core::{
    state::{ActivePlayer, GameState},
    states::is_active_guard,
};
use crate::decide::search::public_evo_bonus;
use crate::twopick::rules::class_index_from_name;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Deserialize)]
struct TwoPickBurstTable {
    table: HashMap<String, Vec<u16>>,
}

fn burst_table() -> Option<&'static TwoPickBurstTable> {
    static DATA: OnceLock<Option<TwoPickBurstTable>> = OnceLock::new();
    DATA.get_or_init(|| {
        let raw = std::fs::read_to_string("data/twopick/burst-table.json").ok()?;
        serde_json::from_str(&raw).ok()
    })
    .as_ref()
}

/// 返回 `(P(hidden_burst >= my_hp), E[hidden_burst])`。
/// 若双选爆发表尚未生成或血量非正，返回 `(0.0, 0.0)`。
pub fn predict(state: &GameState) -> (f32, f32) {
    let opp = &state.opponent;
    if state.me.health <= 0 || opp.health <= 0 {
        return (0.0, 0.0);
    }
    let Some(tbl) = burst_table() else {
        return (0.0, 0.0);
    };
    let Some(cls) = class_index_from_name(opp.cold.hero_class.as_ref()).filter(|&c| (1..=7).contains(&c)) else {
        return (0.0, 0.0);
    };
    let advance = i32::from(state.active_player != ActivePlayer::Opponent);
    let pp = (opp.max_resource + advance).clamp(0, 10) as usize;
    let evo = usize::from(public_evo_bonus(state) > 0);
    let guards = state
        .me
        .board
        .iter()
        .filter(|u| u.health > 0 && is_active_guard(u))
        .take(2)
        .count();
    let hand = ((opp.hand_count + advance).max(0) / 3).min(2) as usize;
    let ctx = ((pp * 2 + evo) * 3 + guards) * 3 + hand;
    let key = format!("{cls}:{ctx}");
    let Some(row) = tbl.table.get(&key) else {
        return (0.0, 0.0);
    };
    let mean: f32 = row.iter().map(|&p| p as f32 / 10000.0).sum();
    let hp_idx = (state.me.health as usize).saturating_sub(1);
    let prob = row.get(hp_idx).map_or(0.0, |&p| p as f32 / 10000.0).min(1.0);
    (prob, mean)
}
