//! 普通双选（2Pick）单卡元数据、基础分表与 `DeckEval` 启发式评估。

use crate::twopick::pool::TwoPickPool;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardMechTags {
    pub earth_supply: u8,
    pub earth_demand: u8,
    pub shadow_supply: u8,
    pub shadow_demand: u8,
    pub combo_enabler: u8,
    pub combo_payoff: u8,
    pub evidence_supply: u8,
    pub evidence_demand: u8,
    pub artifact_supply: u8,
    pub fuse_host: u8,
    pub spellboost_fuel: u8,
    pub spellboost_payoff: u8,
    pub evo_engine: u8,
    pub evo_payoff: u8,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardRoleTags {
    pub draw: bool,
    pub single_removal: bool,
    pub aoe: bool,
    pub guard: bool,
    pub heal: bool,
    pub finisher: bool,
    pub board_spawn: bool,
    pub ramp: bool,
    pub conditional_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardEvalEntry {
    pub id: String,
    pub name: String,
    pub cls: usize,
    pub rarity: u8,
    pub cost: i32,
    /// 考虑结晶/低费模式后的早期可用费用估计。
    pub early_cost: i32,
    pub atk: i32,
    pub hp: i32,
    pub is_follower: bool,
    pub base_score: f64,
    pub mech: CardMechTags,
    pub role: CardRoleTags,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseScoreTable {
    pub version: String,
    pub source: String,
    pub experimental: bool,
    pub cards: Vec<CardEvalEntry>,
}

#[derive(Debug, Clone)]
pub struct DeckEvalWeights {
    pub use_deck_structure: bool,
    pub curve_weight: f64,
    pub synergy_weight: f64,
    pub role_weight: f64,
    pub penalty_weight: f64,
}

impl Default for DeckEvalWeights {
    fn default() -> Self {
        Self {
            use_deck_structure: true,
            curve_weight: 1.0,
            synergy_weight: 1.0,
            role_weight: 1.0,
            penalty_weight: 1.0,
        }
    }
}

impl DeckEvalWeights {
    /// 纯单卡分相加（用于 S0 消融对照）。
    pub fn base_only() -> Self {
        Self {
            use_deck_structure: false,
            curve_weight: 0.0,
            synergy_weight: 0.0,
            role_weight: 0.0,
            penalty_weight: 0.0,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckEvalBreakdown {
    pub total: f64,
    pub base_sum: f64,
    pub curve_score: f64,
    pub synergy_score: f64,
    pub role_score: f64,
    pub penalty: f64,
}

#[derive(Debug, Clone)]
pub struct TwoPickEvaluator {
    pub version: String,
    pub experimental: bool,
    pub entries: Vec<CardEvalEntry>,
    by_id: BTreeMap<String, usize>,
}

impl TwoPickEvaluator {
    pub fn from_table(table: BaseScoreTable) -> Self {
        let mut by_id = BTreeMap::new();
        for (i, e) in table.cards.iter().enumerate() {
            by_id.insert(e.id.clone(), i);
        }
        Self {
            version: table.version,
            experimental: table.experimental,
            entries: table.cards,
            by_id,
        }
    }

    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("读取双选基础分表失败: {e}"))?;
        let table: BaseScoreTable = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("解析双选基础分表失败: {e}"))?;
        Ok(Self::from_table(table))
    }

    pub fn with_overrides(&self, overrides: &BTreeMap<String, f64>) -> Self {
        if overrides.is_empty() {
            return self.clone();
        }
        let mut next = self.clone();
        for (key, &score) in overrides {
            if let Some(&idx) = next.by_id.get(key) {
                next.entries[idx].base_score = score;
            } else if let Some(entry) = next.entries.iter_mut().find(|e| e.name == *key) {
                entry.base_score = score;
            }
        }
        next
    }

    #[inline]
    pub fn entry(&self, id: &str) -> Option<&CardEvalEntry> {
        self.by_id.get(id).map(|&i| &self.entries[i])
    }

    #[inline]
    pub fn card_score(&self, id: &str) -> f64 {
        self.entry(id).map_or(50.0, |e| e.base_score)
    }

    /// 评估当前（部分或完整 30 张）双选牌组的总分与分项明细。
    pub fn eval_deck(
        &self,
        deck_ids: &[String],
        cls: usize,
        weights: &DeckEvalWeights,
    ) -> DeckEvalBreakdown {
        let mut base_sum = 0.0;
        let mut curve = [0_usize; 8]; // 0/1/2/3/4/5/6/7+
        let mut heavy_bricks = 0_usize;
        let mut dup_counts: BTreeMap<&str, usize> = BTreeMap::new();

        let mut earth_sup = 0_u32;
        let mut earth_dem = 0_u32;
        let mut shadow_sup = 0_u32;
        let mut shadow_dem = 0_u32;
        let mut combo_en = 0_u32;
        let mut combo_pay = 0_u32;
        let mut ev_sup = 0_u32;
        let mut ev_dem = 0_u32;
        let mut art_sup = 0_u32;
        let mut fuse_host = 0_u32;
        let mut sb_fuel = 0_u32;
        let mut sb_pay = 0_u32;
        let mut evo_en = 0_u32;
        let mut evo_pay = 0_u32;

        let mut draws = 0_u32;
        let mut single_rem = 0_u32;
        let mut aoe = 0_u32;
        let mut guards = 0_u32;
        let mut heals = 0_u32;
        let mut finishers = 0_u32;
        let mut spawns = 0_u32;
        let mut ramps = 0_u32;
        let mut cond_only = 0_u32;

        for id in deck_ids {
            *dup_counts.entry(id.as_str()).or_insert(0) += 1;
            let Some(e) = self.entry(id) else {
                base_sum += 50.0;
                continue;
            };
            base_sum += e.base_score;
            let bucket = e.early_cost.clamp(0, 7) as usize;
            curve[bucket] += 1;
            if e.cost >= 7 && e.early_cost >= 6 {
                heavy_bricks += 1;
            }
            earth_sup += e.mech.earth_supply as u32;
            earth_dem += e.mech.earth_demand as u32;
            shadow_sup += e.mech.shadow_supply as u32;
            shadow_dem += e.mech.shadow_demand as u32;
            combo_en += e.mech.combo_enabler as u32;
            combo_pay += e.mech.combo_payoff as u32;
            ev_sup += e.mech.evidence_supply as u32;
            ev_dem += e.mech.evidence_demand as u32;
            art_sup += e.mech.artifact_supply as u32;
            fuse_host += e.mech.fuse_host as u32;
            sb_fuel += e.mech.spellboost_fuel as u32;
            sb_pay += e.mech.spellboost_payoff as u32;
            evo_en += e.mech.evo_engine as u32;
            evo_pay += e.mech.evo_payoff as u32;

            draws += u32::from(e.role.draw);
            single_rem += u32::from(e.role.single_removal);
            aoe += u32::from(e.role.aoe);
            guards += u32::from(e.role.guard);
            heals += u32::from(e.role.heal);
            finishers += u32::from(e.role.finisher);
            spawns += u32::from(e.role.board_spawn);
            ramps += u32::from(e.role.ramp);
            cond_only += u32::from(e.role.conditional_only);
        }

        if !weights.use_deck_structure {
            return DeckEvalBreakdown {
                total: base_sum,
                base_sum,
                ..DeckEvalBreakdown::default()
            };
        }

        // 按当前已选张数按比例缩放目标曲线（允许选牌早期平滑过渡）。
        let n = deck_ids.len().max(1) as f64;
        let frac = (n / 30.0).clamp(0.1, 1.0);
        // 30 张双选典型目标分布：[0费, 1费, 2费, 3费, 4费, 5费, 6费, 7+费]
        let mut target = [0.5_f64, 2.0, 7.0, 6.0, 5.0, 4.0, 2.5, 3.0];
        if cls == 4 {
            // 龙族略偏中后期/跳费。
            target = [0.5, 1.5, 6.5, 5.5, 4.5, 4.0, 3.0, 4.5];
        } else if cls == 1 || cls == 2 {
            // 精灵/皇家略偏前中期节奏。
            target = [0.5, 3.0, 7.5, 6.0, 5.0, 3.5, 2.5, 2.0];
        }
        let mut curve_score = 0.0;
        for b in 0..8 {
            let t = target[b] * frac;
            let c = curve[b] as f64;
            let diff = c - t;
            // 2 费和 3 费缺口惩罚更重，保障早期节奏。
            let under_w = match b {
                2 => 9.0,
                3 => 6.0,
                4 => 4.0,
                _ => 2.0,
            };
            let over_w = match b {
                7 => 7.0,
                6 => 4.0,
                _ => 2.5,
            };
            if diff < 0.0 {
                curve_score -= (-diff).powf(1.2) * under_w;
            } else if diff > 0.5 {
                curve_score -= (diff - 0.5).powf(1.15) * over_w;
            }
        }
        // 前期（<=2费）充足奖励。
        let early2 = (curve[1] + curve[2]) as f64;
        curve_score += (early2.min(9.0 * frac)) * 2.5;

        // 供给 × 消耗饱和协同（避免只堆一侧）。
        let pair_syn = |sup: u32, dem: u32, scale: f64| -> f64 {
            let m = sup.min(dem) as f64;
            if m <= 0.0 {
                return 0.0;
            }
            m.sqrt() * scale
        };
        let mut synergy_score = 0.0;
        synergy_score += pair_syn(earth_sup, earth_dem, 16.0);
        synergy_score += pair_syn(shadow_sup, shadow_dem, 14.0);
        synergy_score += pair_syn(combo_en, combo_pay, 14.0);
        synergy_score += pair_syn(ev_sup, ev_dem, 16.0);
        synergy_score += pair_syn(art_sup, fuse_host, 18.0);
        synergy_score += pair_syn(sb_fuel, sb_pay, 15.0);
        synergy_score += pair_syn(evo_en, evo_pay, 12.0);
        if ramps > 0 && heavy_bricks > 0 {
            synergy_score += (ramps.min(heavy_bricks as u32) as f64) * 6.0;
        }

        // 功能桶分（凹函数边际递减）。
        let sat = |x: u32, cap: f64, w: f64| -> f64 { (x as f64).min(cap).sqrt() * w };
        let role_score = sat(draws, 7.0, 14.0)
            + sat(single_rem, 7.0, 12.0)
            + sat(aoe, 4.0, 16.0)
            + sat(guards, 6.0, 10.0)
            + sat(heals, 5.0, 11.0)
            + sat(finishers, 6.0, 15.0)
            + sat(spawns, 8.0, 10.0);

        // 冗余/卡手/孤立条件卡惩罚。
        let mut penalty = 0.0;
        let max_heavy = (4.0 * frac).ceil() as usize;
        if heavy_bricks > max_heavy {
            penalty += ((heavy_bricks - max_heavy) as f64) * 14.0;
        }
        // 过度依赖但供给不足的消耗端惩罚。
        let orphan_pen = |sup: u32, dem: u32, w: f64| -> f64 {
            if dem > sup + 1 {
                ((dem - sup - 1) as f64) * w
            } else {
                0.0
            }
        };
        penalty += orphan_pen(earth_sup, earth_dem, 8.0);
        penalty += orphan_pen(shadow_sup, shadow_dem, 5.0);
        penalty += orphan_pen(ev_sup, ev_dem, 7.0);
        penalty += orphan_pen(art_sup, fuse_host, 9.0);
        penalty += orphan_pen(sb_fuel, sb_pay, 6.0);
        if cond_only > 3 {
            penalty += ((cond_only - 3) as f64) * 4.0;
        }
        for (&id, &cnt) in &dup_counts {
            if cnt >= 4 {
                // 仅对弱卡或高费卡惩罚重复堆叠；低费强卡允许适当多抓。
                let e = self.entry(id);
                if e.is_some_and(|x| x.cost >= 6 || x.base_score < 52.0) {
                    penalty += ((cnt - 3) as f64) * 9.0;
                }
            }
        }

        let curve_s = curve_score * weights.curve_weight;
        let syn_s = synergy_score * weights.synergy_weight;
        let role_s = role_score * weights.role_weight;
        let pen_s = penalty * weights.penalty_weight;
        let total = base_sum + curve_s + syn_s + role_s - pen_s;
        DeckEvalBreakdown {
            total,
            base_sum,
            curve_score: curve_s,
            synergy_score: syn_s,
            role_score: role_s,
            penalty: pen_s,
        }
    }

    /// 从当前 30 张双选牌组里提取本副牌最关键的 3~5 张牌作为动态 `key_cards`。
    pub fn pick_dynamic_key_cards(&self, deck_ids: &[String], limit: usize) -> Vec<String> {
        let mut uniq: BTreeMap<&str, f64> = BTreeMap::new();
        for id in deck_ids {
            if let Some(e) = self.entry(id) {
                if e.rarity >= 3 || e.role.finisher || e.mech.evo_payoff > 0 {
                    uniq.entry(id.as_str()).or_insert(e.base_score);
                }
            }
        }
        let mut list: Vec<(&str, f64)> = uniq.into_iter().collect();
        list.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(b.0)));
        list.into_iter()
            .take(limit)
            .map(|(id, _)| id.to_string())
            .collect()
    }
}

/// 从 `sv-cards.json` 原始卡牌对象解析双选评估元数据与结构基础分（不依赖全明星社区表）。
pub fn score_raw_card_structural(c: &Value) -> CardEvalEntry {
    let id = c["id"].as_str().unwrap_or("").to_string();
    let name = c["name"].as_str().unwrap_or("").to_string();
    let cls = c["clsId"].as_u64().unwrap_or(0) as usize;
    let rarity = c["rarity"].as_u64().unwrap_or(1) as u8;
    let cost = c["cost"].as_i64().unwrap_or(0) as i32;
    let atk = c["atk"].as_i64().unwrap_or(0) as i32;
    let hp = c["life"].as_i64().unwrap_or(0) as i32;
    let card_type = c["type"].as_str().unwrap_or("");
    let is_follower = card_type == "minion" || card_type == "follower";
    let text = format!(
        "{}\n{}",
        c["text"].as_str().unwrap_or(""),
        c["evoText"].as_str().unwrap_or("")
    );
    let has = |s: &str| text.contains(s);
    let kws: Vec<&str> = c["keywords"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str()).collect())
        .unwrap_or_default();
    let has_kw = |kw: &str| kws.contains(&kw) || has(kw);

    // 早期可用费用（结晶/激奏/低费模式启发式）。
    let early_cost = if has("结晶") || has("激奏") {
        cost.min(2)
    } else if has("【模式】") && cost >= 5 {
        cost.min(3)
    } else {
        cost
    };

    let play = &c["effects"]["onPlay"];
    let summons: f64 = play["summon"].as_array().map_or(0.0, |list| {
        list.iter()
            .map(|s| {
                let n = s["count"].as_f64().unwrap_or(1.0);
                let power = s["attack"].as_f64().unwrap_or(0.0) + s["health"].as_f64().unwrap_or(0.0);
                let instant = s["keywords"]
                    .as_array()
                    .is_some_and(|ks| ks.iter().any(|k| k == "疾驰" || k == "突进"));
                let rel = if s.get("gate").is_some() { 0.55 } else { 1.0 };
                n * rel * (power.min(10.0) + if instant { 2.5 } else { 0.0 })
            })
            .sum()
    });
    let mut removal = 0.0_f64;
    let mut has_aoe = false;
    let mut has_single_rem = false;
    for key in ["damage", "destroy", "vanish", "bounce"] {
        for op in play[key].as_array().into_iter().flatten() {
            let target = op["to"].as_str().unwrap_or("");
            if !target.starts_with("enemy") || target == "enemyLeader" {
                continue;
            }
            let n = op["count"].as_f64().unwrap_or(1.0) * op["repeat"].as_f64().unwrap_or(1.0);
            let is_all = target.contains("All");
            if is_all {
                has_aoe = true;
            } else {
                has_single_rem = true;
            }
            let hits = if is_all { 2.5 } else { n };
            let str_v = if key == "damage" {
                op["amount"].as_f64().unwrap_or(1.0).min(6.0)
            } else {
                5.0
            };
            removal += hits * str_v * if op.get("gate").is_some() { 0.5 } else { 1.0 };
        }
    }
    if has("对手的战场上的所有随从") || has("所有敌方随从") {
        has_aoe = true;
    }
    if !has_single_rem && (has("破坏") || has("消失") || has("返回手牌")) && has("对手的战场") {
        has_single_rem = true;
    }

    let stats = (atk + hp) as f64;
    let vanilla_curve = if is_follower {
        (stats - (2.0 * cost as f64)).clamp(-6.0, 5.0)
    } else {
        0.0
    };
    let draw = has("抽取");
    let guard = has_kw("守护");
    let storm = has_kw("疾驰");
    let rush = has_kw("突进");
    let drain = has_kw("吸血") || has_kw("虹吸");
    let bane = has_kw("必杀") || has_kw("毁灭");
    let heal = has("回复") || drain;
    let face_dmg = has("主战者造成") || storm;
    let finisher = storm || (cost >= 6 && has("主战者造成")) || (has("上限变为") && has("主战者"));
    let board_spawn = summons >= 2.0 || has("召唤");
    let ramp = has("能量点上限");
    let conditional_only = (has("若") || has("如果") || has("本次对战中"))
        && summons < 2.0
        && removal < 2.5
        && !storm
        && !rush
        && !draw;

    let mut score = 46.0;
    // 稀有度只做小幅先验（避免压过真实强度）。
    score += match rarity {
        1 => 0.0,
        2 => 3.0,
        3 => 7.0,
        4 => 11.0,
        _ => 0.0,
    };
    // 费用与身材效率。
    score += vanilla_curve * 2.1;
    if is_follower && (2..=4).contains(&early_cost) {
        score += 3.5;
    }
    if cost >= 8 && early_cost >= 7 {
        score -= 4.5;
    }
    // 即时场面与返场能力（2Pick 最核心维度）。
    score += (summons * 2.1).min(18.0);
    score += (removal * 2.2).min(18.0);
    if has_aoe {
        score += 6.5;
    }
    if storm {
        score += 7.5;
    }
    if rush {
        score += 3.0;
    }
    if guard {
        score += 2.5;
    }
    if drain {
        score += 4.5;
    }
    if bane {
        score += 3.5;
    }
    if draw {
        score += 5.0;
    }
    if heal {
        score += 2.0;
    }
    if face_dmg && !storm {
        score += 3.0;
    }
    if has("进化时") && (has("入场曲") || summons > 0.0 || removal > 0.0) {
        score += 6.0;
    }
    if has("超进化时") {
        score += 3.5;
    }
    if has("【模式】") {
        score += 3.0;
    }
    if has("爆能强化") || has("结晶") || has("激奏") {
        score += 3.5;
    }
    if card_type == "amulet" && summons == 0.0 && !draw && removal == 0.0 {
        score -= 4.0;
    }
    if conditional_only {
        score -= 5.0;
    }
    if ramp {
        score += 5.5;
    }
    if has("【屏障】") || has("【灵气】") || has("【潜行】") {
        score += 2.0;
    }
    if has("纹章") && !has("审讯") {
        score += 4.0;
    }
    score = score.clamp(10.0, 99.0);

    let mech = CardMechTags {
        earth_supply: u8::from(has("土之印") && (has("召唤") || has("使自己的") || has("土之印+"))),
        earth_demand: u8::from(has("【土之秘术")),
        shadow_supply: u8::from(is_follower && (summons >= 2.0 || has("葬送") || has("谢幕曲"))),
        shadow_demand: u8::from(has("【唤灵")),
        combo_enabler: u8::from(early_cost <= 1 || has("妖精")),
        combo_payoff: u8::from(has("【连击")),
        evidence_supply: u8::from(has("物证") || has("审讯") || has("理想国")),
        evidence_demand: u8::from(has("消耗") && (has("物证") || has("证据"))),
        artifact_supply: u8::from(has("创造物") && !has("无法使用")),
        fuse_host: u8::from(has("【融合】")),
        spellboost_fuel: u8::from(card_type == "spell"),
        spellboost_payoff: u8::from(has("魔力增幅")),
        evo_engine: u8::from(has("自动进化") || (has("进化。") && !has("进化时"))),
        evo_payoff: u8::from(has("奥义") || has("进化次数") || (has("进化时") && is_follower)),
    };
    let role = CardRoleTags {
        draw,
        single_removal: has_single_rem,
        aoe: has_aoe,
        guard,
        heal,
        finisher,
        board_spawn,
        ramp,
        conditional_only,
    };
    CardEvalEntry {
        id,
        name,
        cls,
        rarity,
        cost,
        early_cost,
        atk,
        hp,
        is_follower,
        base_score: (score * 100.0).round() / 100.0,
        mech,
        role,
    }
}

/// 校验基础分表是否完整覆盖给定双选卡池。
pub fn verify_scores_cover_pool(eval: &TwoPickEvaluator, pool: &TwoPickPool) -> Result<(), String> {
    for c in &pool.cards {
        if eval.entry(&c.id).is_none() {
            return Err(format!("双选基础分表缺少卡牌: {} ({})", c.id, c.name));
        }
    }
    Ok(())
}

/// 分层岭回归 `DraftModel` 固定结构特征维度（不含末尾 307 维卡牌计数）。
pub const DRAFT_STRUCT_DIM: usize = 58;

/// 为 `DraftModel` 提取混合特征：`[结构特征 58 维, 卡牌计数 N 维]`。
pub fn extract_draft_features(
    deck_ids: &[String],
    cls: usize,
    eval: &TwoPickEvaluator,
) -> Vec<f64> {
    let n_cards = eval.entries.len();
    let mut out = vec![0.0_f64; DRAFT_STRUCT_DIM + n_cards];
    if (1..=7).contains(&cls) {
        out[cls - 1] = 1.0;
    }
    let mut base_sum = 0.0_f64;
    let mut early_curve = [0.0_f64; 8];
    let mut raw_curve = [0.0_f64; 8];
    let mut mech = [0.0_f64; 14];
    let mut role = [0.0_f64; 9];
    let mut heavy_bricks = 0.0_f64;
    let mut cost_sum = 0.0_f64;
    let mut rarity_sum = 0.0_f64;
    let mut dup_counts: BTreeMap<usize, usize> = BTreeMap::new();

    for id in deck_ids {
        let Some(&idx) = eval.by_id.get(id) else {
            base_sum += 50.0;
            continue;
        };
        let e = &eval.entries[idx];
        out[DRAFT_STRUCT_DIM + idx] += 1.0;
        *dup_counts.entry(idx).or_insert(0) += 1;
        base_sum += e.base_score;
        early_curve[e.early_cost.clamp(0, 7) as usize] += 1.0;
        raw_curve[e.cost.clamp(0, 7) as usize] += 1.0;
        if e.cost >= 7 && e.early_cost >= 6 {
            heavy_bricks += 1.0;
        }
        cost_sum += e.cost as f64;
        rarity_sum += e.rarity as f64;
        mech[0] += e.mech.earth_supply as f64;
        mech[1] += e.mech.earth_demand as f64;
        mech[2] += e.mech.shadow_supply as f64;
        mech[3] += e.mech.shadow_demand as f64;
        mech[4] += e.mech.combo_enabler as f64;
        mech[5] += e.mech.combo_payoff as f64;
        mech[6] += e.mech.evidence_supply as f64;
        mech[7] += e.mech.evidence_demand as f64;
        mech[8] += e.mech.artifact_supply as f64;
        mech[9] += e.mech.fuse_host as f64;
        mech[10] += e.mech.spellboost_fuel as f64;
        mech[11] += e.mech.spellboost_payoff as f64;
        mech[12] += e.mech.evo_engine as f64;
        mech[13] += e.mech.evo_payoff as f64;
        role[0] += f64::from(e.role.draw);
        role[1] += f64::from(e.role.single_removal);
        role[2] += f64::from(e.role.aoe);
        role[3] += f64::from(e.role.guard);
        role[4] += f64::from(e.role.heal);
        role[5] += f64::from(e.role.finisher);
        role[6] += f64::from(e.role.board_spawn);
        role[7] += f64::from(e.role.ramp);
        role[8] += f64::from(e.role.conditional_only);
    }

    let n = deck_ids.len().max(1) as f64;
    out[7] = base_sum / 100.0;
    for i in 0..8 {
        out[8 + i] = early_curve[i] / 30.0;
        out[16 + i] = raw_curve[i] / 30.0;
    }
    for i in 0..14 {
        out[24 + i] = mech[i] / 10.0;
    }
    for i in 0..7 {
        out[38 + i] = mech[i * 2].min(mech[i * 2 + 1]).sqrt() / 3.0;
    }
    for i in 0..9 {
        out[45 + i] = role[i] / 10.0;
    }
    let dup3 = dup_counts.values().filter(|&&c| c >= 3).count() as f64;
    out[54] = heavy_bricks / 10.0;
    out[55] = dup3 / 10.0;
    out[56] = cost_sum / (n * 10.0);
    out[57] = rarity_sum / (n * 4.0);
    out
}

/// Rust 零依赖加载的分层岭回归 `DraftModel`。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftModel {
    pub version: String,
    pub source: String,
    pub experimental: bool,
    pub struct_dim: usize,
    pub card_order: Vec<String>,
    pub bias: f64,
    pub weights: Vec<f64>,
    #[serde(default = "default_draft_scale")]
    pub scale_to_deck_eval: f64,
}

fn default_draft_scale() -> f64 {
    120.0
}

impl DraftModel {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("读取 DraftModel 失败: {e}"))?;
        let m: Self = serde_json::from_str(raw.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("解析 DraftModel JSON 失败: {e}"))?;
        m.validate()?;
        Ok(m)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.struct_dim != DRAFT_STRUCT_DIM {
            return Err(format!("DraftModel structDim 不符: {} != {DRAFT_STRUCT_DIM}", self.struct_dim));
        }
        if self.weights.len() != self.struct_dim + self.card_order.len() {
            return Err("DraftModel 权重维度与特征维度不匹配".into());
        }
        Ok(())
    }

    pub fn predict_win_score(&self, deck_ids: &[String], cls: usize, eval: &TwoPickEvaluator) -> f64 {
        let feats = extract_draft_features(deck_ids, cls, eval);
        let mut s = self.bias;
        for (w, x) in self.weights.iter().zip(feats.iter()) {
            s += w * x;
        }
        s
    }

    /// 供 `DeckEval` / 选牌 Rollout 直接使用的放大分数。
    pub fn predict_scaled(&self, deck_ids: &[String], cls: usize, eval: &TwoPickEvaluator) -> f64 {
        self.predict_win_score(deck_ids, cls, eval) * self.scale_to_deck_eval
    }
}
