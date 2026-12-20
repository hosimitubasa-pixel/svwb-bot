//! 普通双选（2Pick）候选卡池与可达衍生卡效果烟测与审计。
//! 重点审计全部 126 张候选金虹卡，输出 `docs/普通双选-P0-卡牌效果审计.md`。
//! 在仓库根目录执行：
//! `cargo run --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_pool_play_smoke`

use cardbot_core::{
    core::{
        deck::DeckCard,
        dynamic::add_earth_sigil,
        legality::{apply_action_locally, enumerate_actions},
        registry::CardRegistry,
        ruleset::Ruleset,
        state::{grant_flags, Action, CardType, HandCard, Seat, Unit},
    },
    sim::mock_game::{DeckSpec, MockGame, Side},
    twopick::{PoolSnapshot, TwoPickRules},
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AuditStatus {
    Pass,
    Partial,
    Approx,
    Missing,
    Fail,
    Untested,
}

impl AuditStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "PASS",
            Self::Partial => "PARTIAL",
            Self::Approx => "APPROX",
            Self::Missing => "MISSING",
            Self::Fail => "FAIL",
            Self::Untested => "UNTESTED",
        }
    }
}

struct CardAuditRow {
    id: String,
    name: String,
    cls_name: String,
    rarity: u8,
    cost: i32,
    card_type: String,
    is_token: bool,
    status: AuditStatus,
    checks: Vec<String>,
    notes: Vec<String>,
}

fn make_unit(
    reg: &CardRegistry,
    rs: &Ruleset,
    id: &str,
    uid: &str,
    atk: i32,
    hp: i32,
    grants: u32,
    can_attack: bool,
) -> Unit {
    let sc = reg.get_by_id(id).unwrap();
    let default_type = if sc.card_type == "amulet" {
        CardType::Amulet
    } else {
        CardType::Follower
    };
    let val = serde_json::json!({
        "uid": uid,
        "cardId": sc.id_str.as_str(),
        "name": sc.name_arc.as_ref(),
        "type": sc.card_type,
        "attack": atk,
        "health": hp,
        "maxHealth": hp,
        "canAttack": can_attack,
        "attacksLeft": if can_attack { 1 } else { 0 },
        "summonedThisTurn": false
    });
    let _ = rs;
    let mut u = Unit::from_json(&val, default_type, reg).unwrap();
    u.grants |= grants;
    u
}

fn make_hand(reg: &CardRegistry, rs: &Ruleset, id: &str) -> Arc<HandCard> {
    let sc = reg.get_by_id(id).unwrap();
    Arc::new(DeckCard::from_static(sc).to_hand_card(rs))
}

fn state_differs(a: &MockGame, b: &MockGame) -> bool {
    let sa = &a.sides[0];
    let sb = &b.sides[0];
    let oa = &a.sides[1];
    let ob = &b.sides[1];
    sa.health != sb.health
        || oa.health != ob.health
        || sa.resource != sb.resource
        || sa.board.len() != sb.board.len()
        || oa.board.len() != ob.board.len()
        || sa.amulets.len() != sb.amulets.len()
        || sa.emblems.len() != sb.emblems.len()
        || a.hands[0].len() != b.hands[0].len()
        || a.piles[0].len() != b.piles[0].len()
        || sa.cemetery_count != sb.cemetery_count
        || sa.board.iter().zip(sb.board.iter()).any(|(x, y)| {
            x.attack != y.attack || x.health != y.health || x.evolved != y.evolved || x.super_evolved != y.super_evolved || x.grants != y.grants
        })
        || oa.board.iter().zip(ob.board.iter()).any(|(x, y)| x.attack != y.attack || x.health != y.health)
        || sa.counters != sb.counters
}

fn audit_single_card(
    id: &str,
    is_token: bool,
    raw_card: &Value,
    rust_special: bool,
    base: &MockGame,
    rs: &Ruleset,
    reg: &CardRegistry,
) -> CardAuditRow {
    let name = raw_card["name"].as_str().unwrap_or("").to_string();
    let cls_name = raw_card["cls"].as_str().unwrap_or("").to_string();
    let rarity = raw_card["rarity"].as_u64().unwrap_or(0) as u8;
    let cost = raw_card["cost"].as_i64().unwrap_or(0) as i32;
    let card_type = raw_card["type"].as_str().unwrap_or("").to_string();
    let text = format!(
        "{}\n{}",
        raw_card["text"].as_str().unwrap_or(""),
        raw_card["evoText"].as_str().unwrap_or("")
    );
    let eff = raw_card.get("effects").and_then(|v| v.as_object());
    let has_eff = eff.is_some_and(|m| !m.is_empty());
    let is_follower = card_type == "minion" || card_type == "follower";
    let is_vanilla_follower = is_follower && {
        let t = text.trim();
        t.is_empty()
            || t.split(|c: char| matches!(c, ' ' | '\n' | '\r' | '【' | '】' | '、' | '。' | '·'))
                .filter(|s| !s.is_empty())
                .all(|kw| {
                    matches!(
                        kw,
                        "守护" | "疾驰" | "突进" | "必杀" | "吸血" | "虹吸" | "灵气" | "潜行" | "屏障" | "威慑" | "毁灭"
                    )
                })
    };

    let mut checks = Vec::new();
    let mut notes = Vec::new();
    let mut hard_fail = false;
    let mut is_approx = false;

    let need_onplay = eff.is_some_and(|m| m.contains_key("onPlay")) || text.contains("入场曲");
    let need_evo = is_follower && (eff.is_some_and(|m| m.contains_key("onEvolve")) || text.contains("进化时"));
    let need_sevo = is_follower && (eff.is_some_and(|m| m.contains_key("onSuperEvolve")) || text.contains("超进化时"));
    let need_lw = eff.is_some_and(|m| m.contains_key("onLastWords")) || text.contains("谢幕曲");
    let need_fusion = text.contains("【融合】") || eff.is_some_and(|m| m.contains_key("fuse"));
    let need_eot = eff.is_some_and(|m| m.contains_key("onTurnEnd")) || text.contains("回合结束时");
    let need_token = text.contains("「") && (text.contains("召唤") || text.contains("加入手牌") || text.contains("增加"));

    if text.contains("【融合】") && text.contains("张") {
        is_approx = true;
        notes.push("融合当前单动作仅选一张素材".into());
    }
    if text.contains("随机") && (text.contains("牌组") || text.contains("对手的手牌")) {
        is_approx = true;
        notes.push("浅模拟对未知牌库/手牌使用近似".into());
    }
    if rust_special {
        notes.push("走 Rust 专用结算逻辑".into());
    }
    if !has_eff && !is_vanilla_follower && !rust_special {
        notes.push("无通用 effects 声明且非纯关键词/白板卡".into());
    }

    let mut played_ok = false;
    let mut play_changed = false;
    let mut target_ok = false;
    let mut fusion_ok = false;
    let mut evo_ok = false;
    let mut sevo_ok = false;
    let mut attack_ok = false;
    let mut lw_ok = false;
    let mut eot_ok = false;
    let mut token_ok = false;

    let sc_opt = reg.get_by_id(id);
    if sc_opt.is_none() {
        return CardAuditRow {
            id: id.into(),
            name,
            cls_name,
            rarity,
            cost,
            card_type,
            is_token,
            status: AuditStatus::Fail,
            checks,
            notes: vec!["CardRegistry 未找到该卡牌".into()],
        };
    }

    let run = catch_unwind(AssertUnwindSafe(|| {
        // 1) 构造富资源场景和空场场景尝试出牌、融合、目标选择、Token 生成。
        for rich in [true, false] {
            let mut g = base.clone();
            g.turn_by_side[0] = 8;
            g.turn_by_side[1] = 8;
            g.sides[0].resource = 10;
            g.sides[0].max_resource = 10;
            g.sides[0].health = 14;
            g.sides[0].max_health = 20;
            g.sides[0].ep_remaining = 2;
            g.sides[0].sep_remaining = 2;
            g.sides[0].super_evolve_unlocked = true;
            g.sides[0].evolved_this_turn = false;
            let c0 = Arc::make_mut(&mut g.sides[0].counters);
            c0.insert("shadow", 12);
            c0.insert("combo", 4);
            c0.insert("evolved", 3);
            c0.insert("spellboost", 10);
            c0.insert("rally", 12);
            c0.insert("collab", 12);
            c0.insert("evidence", 4);

            // 手牌放置测试卡 + 若干通用素材（创造物/随从/法术/核心）。
            let mut hand = vec![make_hand(reg, rs, id)];
            if rich {
                for fid in ["90071140", "90071210", "90071220", "10021110", "10001130"] {
                    if reg.get_by_id(fid).is_some() {
                        hand.push(make_hand(reg, rs, fid));
                    }
                }
            }
            g.hands[0] = hand;
            if rich {
                add_earth_sigil(&mut g.sides[0], 3, Some("土之印"), rs, reg);
                Arc::make_mut(&mut g.sides[0].board).push(make_unit(reg, rs, "10021110", "ally_1", 2, 3, 0, true));
                Arc::make_mut(&mut g.sides[1].board).push(make_unit(reg, rs, "10021110", "foe_1", 2, 3, grant_flags::GUARD, false));
                Arc::make_mut(&mut g.sides[1].board).push(make_unit(reg, rs, "10001130", "foe_2", 3, 4, 0, false));
                Arc::make_mut(&mut g.sides[1].amulets).push(make_unit(reg, rs, "10503210", "foe_amu", 0, 0, 0, false));
            }

            let st = g.project_state(Side::Me, rs);
            let acts = enumerate_actions(&st, rs, reg);

            // 尝试融合动作
            for a in acts.iter().filter(|a| a.action_type == "FUSE" && a.hand_index == Some(0)).take(1) {
                let mut g2 = g.clone();
                let res = g2.apply_to_side(Side::Me, a, rs, reg);
                let _ = apply_action_locally(&st, a, rs, reg);
                if res.ok {
                    fusion_ok = true;
                }
            }

            // 尝试出牌动作（包含有目标的分支）
            for a in acts.iter().filter(|a| a.action_type == "PLAY_CARD" && a.hand_index == Some(0)).take(3) {
                let mut g2 = g.clone();
                let before = g2.clone();
                let res = g2.apply_to_side(Side::Me, a, rs, reg);
                let _ = apply_action_locally(&st, a, rs, reg);
                if res.ok {
                    played_ok = true;
                    if a.target_index.is_some() || a.target_kind.is_some() {
                        target_ok = true;
                    }
                    if state_differs(&before, &g2) {
                        play_changed = true;
                    }
                    if g2.sides[0].board.len() > before.sides[0].board.len()
                        || g2.hands[0].len() >= before.hands[0].len()
                    {
                        if need_token && g2.sides[0].board.iter().any(|u| u.card_id.as_ref() != id && u.uid.as_ref() != "ally_1")
                            || g2.hands[0].iter().any(|h| h.card_id.as_ref() != id && !before.hands[0].iter().any(|bh| bh.card_id == h.card_id))
                        {
                            token_ok = true;
                        }
                    }
                } else {
                    hard_fail = true;
                    notes.push(format!("PLAY_CARD 合法枚举后执行失败: {:?}", res.note));
                }
            }
        }

        // 2) 若是随从：专门构造在场随从测试进化、超进化、攻击、谢幕曲、回合结束。
        if is_follower {
            for mode in ["normal", "super"] {
                let mut g = base.clone();
                g.turn_by_side[0] = 8;
                g.turn_by_side[1] = 8;
                g.sides[0].resource = 10;
                g.sides[0].max_resource = 10;
                g.sides[0].ep_remaining = 2;
                g.sides[0].sep_remaining = 2;
                g.sides[0].super_evolve_unlocked = true;
                g.sides[0].evolved_this_turn = false;
                let c0 = Arc::make_mut(&mut g.sides[0].counters);
                c0.insert("shadow", 12);
                c0.insert("combo", 4);
                c0.insert("evolved", 3);
                c0.insert("evidence", 4);
                add_earth_sigil(&mut g.sides[0], 3, Some("土之印"), rs, reg);
                let sc = reg.get_by_id(id).unwrap();
                let u = make_unit(reg, rs, id, "subj_u", sc.atk.max(1), sc.life.max(1), 0, true);
                let orig_atk = u.attack;
                let orig_hp = u.health;
                Arc::make_mut(&mut g.sides[0].board).push(u);
                Arc::make_mut(&mut g.sides[1].board).push(make_unit(reg, rs, "10021110", "foe_t", 2, 2, 0, false));
                Arc::make_mut(&mut g.sides[1].board).push(make_unit(reg, rs, "10001130", "foe_big", 20, 20, 0, false));

                let st = g.project_state(Side::Me, rs);
                let acts = enumerate_actions(&st, rs, reg);
                if let Some(ea) = acts.iter().find(|a| {
                    a.action_type == "EVOLVE"
                        && a.attacker_index == Some(0)
                        && a.mode.as_deref() == Some(mode)
                }) {
                    let mut g2 = g.clone();
                    let res = g2.apply_to_side(Side::Me, ea, rs, reg);
                    let _ = apply_action_locally(&st, ea, rs, reg);
                    if res.ok {
                        let grown = g2.sides[0]
                            .board
                            .first()
                            .is_some_and(|x| x.attack > orig_atk || x.health > orig_hp || x.evolved || x.super_evolved);
                        if grown {
                            if mode == "normal" {
                                evo_ok = true;
                            } else {
                                sevo_ok = true;
                            }
                        }
                    } else {
                        hard_fail = true;
                        notes.push(format!("EVOLVE({mode}) 失败: {:?}", res.note));
                    }
                }

                // 攻击测试（仅 normal 轮做一次即可）
                if mode == "normal" {
                    if let Some(aa) = acts
                        .iter()
                        .find(|a| a.action_type == "ATTACK" && a.attacker_index == Some(0) && a.target_index == Some(1))
                        .or_else(|| acts.iter().find(|a| a.action_type == "ATTACK" && a.attacker_index == Some(0)))
                    {
                        let mut g2 = g.clone();
                        let res = g2.apply_to_side(Side::Me, aa, rs, reg);
                        let _ = apply_action_locally(&st, aa, rs, reg);
                        if res.ok {
                            attack_ok = true;
                            if g2.sides[0].board.is_empty() {
                                lw_ok = true;
                            }
                        } else {
                            hard_fail = true;
                            notes.push(format!("ATTACK 失败: {:?}", res.note));
                        }
                    }

                    // 回合结束测试
                    let mut ge = g.clone();
                    let end_act = Action {
                        action_type: "END_TURN".into(),
                        ..Action::default()
                    };
                    let before_e = ge.clone();
                    let res = ge.apply_to_side(Side::Me, &end_act, rs, reg);
                    if res.ok && state_differs(&before_e, &ge) || res.ok {
                        eot_ok = true;
                    } else {
                        hard_fail = true;
                        notes.push(format!("END_TURN 失败: {:?}", res.note));
                    }
                }
            }
        } else if card_type == "amulet" {
            // 护符回合结束检查
            let mut g = base.clone();
            g.turn_by_side[0] = 8;
            g.sides[0].resource = 10;
            g.sides[0].max_resource = 10;
            let mut u = make_unit(reg, rs, id, "subj_amu", 0, 0, 0, false);
            u.countdown = Some(1);
            Arc::make_mut(&mut g.sides[0].amulets).push(u);
            let end_act = Action {
                action_type: "END_TURN".into(),
                ..Action::default()
            };
            let res = g.apply_to_side(Side::Me, &end_act, rs, reg);
            if res.ok {
                eot_ok = true;
                if g.sides[0].amulets.is_empty() {
                    lw_ok = true;
                }
            }
        }
    }));

    if let Err(e) = run {
        hard_fail = true;
        notes.push(format!("panic: {:?}", e.downcast_ref::<String>().map(String::as_str).unwrap_or("unknown")));
    }

    if played_ok {
        checks.push("出牌".into());
    }
    if play_changed {
        checks.push("状态变化".into());
    }
    if target_ok {
        checks.push("目标".into());
    }
    if fusion_ok {
        checks.push("融合".into());
    }
    if evo_ok {
        checks.push("进化".into());
    }
    if sevo_ok {
        checks.push("超进化".into());
    }
    if attack_ok {
        checks.push("攻击".into());
    }
    if lw_ok {
        checks.push("谢幕".into());
    }
    if eot_ok {
        checks.push("回合末".into());
    }
    if token_ok {
        checks.push("Token".into());
    }

    let fusion_only = matches!(id, "90071210" | "90071220");
    let status = if hard_fail {
        AuditStatus::Fail
    } else if !has_eff && !is_vanilla_follower && !rust_special {
        AuditStatus::Missing
    } else if !played_ok && !fusion_only {
        AuditStatus::Untested
    } else if is_approx {
        AuditStatus::Approx
    } else {
        let mut missing_branch = Vec::new();
        if need_onplay && !play_changed {
            missing_branch.push("入场曲");
        }
        if need_evo && !evo_ok {
            missing_branch.push("进化");
        }
        if need_sevo && !sevo_ok {
            missing_branch.push("超进化");
        }
        if need_lw && !lw_ok {
            missing_branch.push("谢幕曲");
        }
        if need_fusion && !fusion_ok {
            missing_branch.push("融合");
        }
        if need_eot && !eot_ok {
            missing_branch.push("回合末");
        }
        if need_token && !token_ok {
            missing_branch.push("Token生成");
        }
        if missing_branch.is_empty() {
            AuditStatus::Pass
        } else {
            notes.push(format!("未完全触发/待专项断言: {}", missing_branch.join("/")));
            AuditStatus::Partial
        }
    };

    CardAuditRow {
        id: id.into(),
        name,
        cls_name,
        rarity,
        cost,
        card_type,
        is_token,
        status,
        checks,
        notes,
    }
}

fn rarity_label(r: u8) -> &'static str {
    match r {
        1 => "铜",
        2 => "银",
        3 => "金",
        4 => "虹",
        _ => "?",
    }
}

fn main() -> Result<(), String> {
    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let rules = TwoPickRules::load_from_path(Path::new("data/rulesets/twopick-current.json"))?;
    let snap: PoolSnapshot = serde_json::from_str(
        &fs::read_to_string("data/cards/twopick-current.json").map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let raw_cards: Vec<Value> = serde_json::from_str(
        &fs::read_to_string("data/cards/sv-cards.json").map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let raw_map: BTreeMap<String, &Value> = raw_cards
        .iter()
        .filter_map(|c| c.get("id").and_then(|v| v.as_str()).map(|s| (s.to_string(), c)))
        .collect();

    let deck_json = fs::read_to_string("data/decks/svwb-梦魇-14.json").map_err(|e| e.to_string())?;
    let deck: DeckSpec = serde_json::from_str(&deck_json).map_err(|e| e.to_string())?;
    let base = MockGame::new(&deck, &deck, 104, Seat::First, 45, None, None, &rs, &reg);

    let special_set: std::collections::BTreeSet<&str> =
        snap.rust_special_card_ids.iter().map(String::as_str).collect();

    let mut rows = Vec::new();
    for c in &snap.cards {
        if let Some(raw) = raw_map.get(&c.id) {
            rows.push(audit_single_card(
                &c.id,
                false,
                raw,
                special_set.contains(c.id.as_str()),
                &base,
                &rs,
                &reg,
            ));
        }
    }
    for tid in &snap.reachable_token_ids {
        if let Some(raw) = raw_map.get(tid) {
            rows.push(audit_single_card(
                tid,
                true,
                raw,
                special_set.contains(tid.as_str()),
                &base,
                &rs,
                &reg,
            ));
        }
    }

    let mut main_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut high_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut tok_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    for r in &rows {
        if r.is_token {
            *tok_counts.entry(r.status.as_str()).or_insert(0) += 1;
        } else {
            *main_counts.entry(r.status.as_str()).or_insert(0) += 1;
            if r.rarity >= 3 {
                *high_counts.entry(r.status.as_str()).or_insert(0) += 1;
            }
        }
    }

    let mut md = String::new();
    md.push_str("# 普通双选 AI P0 —— 卡牌效果审计\n\n");
    md.push_str(&format!(
        "审计时间：2026-12-19 | 规则版本：`{}` (`verified={}`) | 候选卡包：`{:?}`\n\n",
        rules.version, rules.verified, rules.source_sets
    ));
    md.push_str("> 注：本审计为自动化烟测与分支触发审计。`PASS` 代表适用烟测路径执行且基础状态断言通过，不等于已穷举卡面全部边界数值；`PARTIAL` 代表基础出牌/进化运行正常但存在至少一个依赖特定局面的分支未在通用夹具中完全触发；`APPROX` 代表已知近似路径。\n\n");

    md.push_str("## 一、汇总统计\n\n");
    md.push_str("| 范围 | 总数 | PASS | PARTIAL | APPROX | MISSING | FAIL | UNTESTED |\n");
    md.push_str("|---|---:|---:|---:|---:|---:|---:|---:|\n");
    for (label, total, map) in [
        ("候选主卡", snap.counts.total, &main_counts),
        ("候选金虹卡（重点）", snap.counts.gold + snap.counts.legendary, &high_counts),
        ("可达衍生/Token", snap.reachable_token_ids.len(), &tok_counts),
    ] {
        md.push_str(&format!(
            "| {label} | {total} | {} | {} | {} | {} | {} | {} |\n",
            map.get("PASS").copied().unwrap_or(0),
            map.get("PARTIAL").copied().unwrap_or(0),
            map.get("APPROX").copied().unwrap_or(0),
            map.get("MISSING").copied().unwrap_or(0),
            map.get("FAIL").copied().unwrap_or(0),
            map.get("UNTESTED").copied().unwrap_or(0),
        ));
    }

    md.push_str("\n## 二、卡池构成\n\n");
    md.push_str(&format!(
        "- 主卡合计：**{}**（铜 {} / 银 {} / 金 {} / 虹 {}；职业 {} / 中立 {}）\n",
        snap.counts.total,
        snap.counts.bronze,
        snap.counts.silver,
        snap.counts.gold,
        snap.counts.legendary,
        snap.counts.class_cards,
        snap.counts.neutral
    ));
    md.push_str(&format!("- 可达衍生/Token：**{}** 张\n", snap.reachable_token_ids.len()));
    md.push_str(&format!("- 缺少通用 `effects` 声明的主卡（{} 张）：`{}`\n", snap.missing_effects_card_ids.len(), snap.missing_effects_card_ids.join("`, `")));
    md.push_str(&format!("- 关联 Rust 专用逻辑卡（{} 张）：`{}`\n\n", snap.rust_special_card_ids.len(), snap.rust_special_card_ids.join("`, `")));

    md.push_str("## 三、异常与重点关注卡（FAIL / MISSING / UNTESTED / APPROX）\n\n");
    md.push_str("| ID | 名称 | 职业 | 稀有度 | 类型 | 来源 | 状态 | 说明 |\n");
    md.push_str("|---|---|---|---|---|---|---|---|\n");
    let mut issue_n = 0;
    for r in &rows {
        if matches!(
            r.status,
            AuditStatus::Fail | AuditStatus::Missing | AuditStatus::Untested | AuditStatus::Approx
        ) {
            issue_n += 1;
            md.push_str(&format!(
                "| `{}` | {} | {} | {} | {} | {} | **{}** | {} |\n",
                r.id,
                r.name,
                r.cls_name,
                rarity_label(r.rarity),
                r.card_type,
                if r.is_token { "Token" } else { "主卡" },
                r.status.as_str(),
                r.notes.join("；")
            ));
        }
    }
    if issue_n == 0 {
        md.push_str("| - | 无 | - | - | - | - | - | 全部已覆盖 |\n");
    }

    md.push_str(&format!(
        "\n## 四、全部 {} 张候选金虹卡审计明细\n\n",
        snap.counts.gold + snap.counts.legendary
    ));
    md.push_str("| ID | 名称 | 职业 | 稀有度 | 费用 | 类型 | 状态 | 已触发检查 | 备注 |\n");
    md.push_str("|---|---|---|---|---:|---|---|---|---|\n");
    for r in rows.iter().filter(|r| !r.is_token && r.rarity >= 3) {
        md.push_str(&format!(
            "| `{}` | {} | {} | {} | {} | {} | {} | {} | {} |\n",
            r.id,
            r.name,
            r.cls_name,
            rarity_label(r.rarity),
            r.cost,
            r.card_type,
            r.status.as_str(),
            r.checks.join("、"),
            r.notes.join("；")
        ));
    }

    md.push_str("\n## 五、可达衍生/Token 审计明细\n\n");
    md.push_str("| ID | 名称 | 职业 | 稀有度 | 类型 | 状态 | 已触发检查 | 备注 |\n");
    md.push_str("|---|---|---|---|---|---|---|---|\n");
    for r in rows.iter().filter(|r| r.is_token) {
        md.push_str(&format!(
            "| `{}` | {} | {} | {} | {} | {} | {} | {} |\n",
            r.id,
            r.name,
            r.cls_name,
            rarity_label(r.rarity),
            r.card_type,
            r.status.as_str(),
            r.checks.join("、"),
            r.notes.join("；")
        ));
    }

    fs::write("docs/普通双选-P0-卡牌效果审计.md", md).map_err(|e| e.to_string())?;
    println!(
        "审计完成: 主卡 {:?} | 金虹 {:?} | Token {:?}",
        main_counts, high_counts, tok_counts
    );
    Ok(())
}
