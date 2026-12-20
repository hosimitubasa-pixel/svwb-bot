//! 普通双选（2Pick）基于当期卡池与职业的纯疾驰直伤防护模块。
//!
//! 设计约束：
//! 1. **只防疾驰直伤，效果伤害不防**（法术/入场曲/谢幕曲/护符等直伤全部排除）；
//! 2. **没有守护就不防**：若本回合候选终局均无守护，则跳过防疾驰调整；
//! 3. **严格隔离无视守护卡**（`ignore_guard: true`）——守护挡不住它们，因此不激励架守护；
//! 4. **严格纯公开信息**：仅读对手职业、PP、公开 EP/SEP、公开手牌数、公开场面与我方血量/守护；
//! 5. **有界固定尺度风险项**：绝不做 `sd=0.03` 的 z-score 放大，不污染 `PlayValueNet`。

use crate::core::{
    legality::apply_action_locally,
    registry::CardRegistry,
    ruleset::Ruleset,
    state::{Action, ActivePlayer, GameState},
    states::is_active_guard,
};
use crate::decide::{
    search::public_evo_bonus,
    turn_ends::{TopValEntry, TurnEndsResult},
};
use crate::twopick::{
    pool::TwoPickPool,
    rules::{class_index_from_name, CLASSES},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StormThreat {
    pub id: String,
    pub name: String,
    pub from_neutral: bool,
    /// 触发疾驰所需的最低 PP（含爆能费用）。
    pub cost: i32,
    /// 疾驰产生的各攻击段基础攻击力（例如武皇·贝尔铁佐为 `[2, 2, 2]`）。
    pub attacks: Vec<i32>,
    /// 该单卡/召唤物是否还能在当回合吃普通进化 (+2) 或超进化 (+3)。
    pub can_evolve_buff: bool,
    /// 为 true 时进化/超进化加攻作用于全部攻击段（如多段攻击随从）。
    pub buff_all_hits: bool,
    /// 是否无视【守护】（守护无法阻挡，因此不计入防疾驰架盾激励）。
    pub ignore_guard: bool,
    /// 是否依赖普通进化触发疾驰。
    pub requires_evo: bool,
    /// 是否依赖超进化触发疾驰。
    pub requires_sep: bool,
    /// 是否含前置条件（连击/上回合打脸/模式/需手牌衍生/顺序破坏护符等）。
    pub conditional: bool,
    /// 威胁来源类型：`direct` / `token_summon` / `enhance` / `evo` / `sevo` / `conditional` / `token_hand`。
    pub source_kind: String,
    /// 先验期望单副牌拷贝数（来自 `opponent-prior.json`，无先验时回退按稀有度经验值）。
    pub prior_copies: f64,
    pub note: String,
}

impl StormThreat {
    pub fn total_dmg(&self, evo_bonus: i32) -> i32 {
        self.attacks_with_evo(evo_bonus).into_iter().sum()
    }

    pub fn attacks_with_evo(&self, evo_bonus: i32) -> Vec<i32> {
        let mut atks = self.attacks.clone();
        if self.can_evolve_buff && evo_bonus > 0 && !atks.is_empty() {
            if self.buff_all_hits {
                for a in &mut atks {
                    *a += evo_bonus;
                }
            } else {
                // 仅给最高攻击段叠加进化/超进化加攻
                if let Some(m) = atks.iter_mut().max() {
                    *m += evo_bonus;
                }
            }
        }
        atks
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StormClassTable {
    pub class_id: usize,
    pub class_name: String,
    pub threats: Vec<StormThreat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StormTable {
    pub version: String,
    pub rules_version: String,
    pub experimental: bool,
    pub prior_source: String,
    pub policy_note: String,
    pub classes: BTreeMap<String, StormClassTable>,
}

impl StormTable {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path).map_err(|e| format!("读取 {} 失败: {e}", path.display()))?;
        serde_json::from_str(&raw).map_err(|e| format!("解析 {} 失败: {e}", path.display()))
    }

    pub fn threats_for_class(&self, cls_id: usize) -> &[StormThreat] {
        if !(1..=7).contains(&cls_id) {
            return &[];
        }
        self.classes
            .get(CLASSES[cls_id])
            .map(|c| c.threats.as_slice())
            .unwrap_or(&[])
    }
}

pub fn default_storm_table() -> Option<&'static StormTable> {
    static DATA: OnceLock<Option<StormTable>> = OnceLock::new();
    DATA.get_or_init(|| StormTable::load_from_path(Path::new("data/twopick/storm-table.json")).ok())
        .as_ref()
}

/// 卡池级疾驰防护配置。
#[derive(Debug, Clone, Copy)]
pub struct StormGuardCfg {
    /// 疾驰致命概率的固定有界惩罚权重（如 10.0 / 20.0 / 40.0）。`<= 0.0` 表示关闭。
    pub weight: f64,
    /// 是否包含需前置条件（连击_3/上回合打脸/进化/超进化/模式/衍生 Token）的疾驰卡。
    pub include_conditional: bool,
}

impl Default for StormGuardCfg {
    fn default() -> Self {
        Self {
            weight: 0.0,
            include_conditional: true,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct StormGuardStats {
    pub total_calls: usize,
    pub skipped_lethal: usize,
    pub skipped_no_storm: usize,
    pub skipped_no_guard_option: usize,
    pub evaluated_with_guard: usize,
    pub nonzero_risk_turns: usize,
    pub changed_decisions: usize,
}

/// 从 `opponent-prior.json` 读取每职业各单卡期望拷贝数。
fn load_prior_copies(prior_path: Option<&Path>) -> (HashMap<(usize, String), f64>, String) {
    let mut out = HashMap::new();
    let Some(path) = prior_path else {
        return (out, "rarity_fallback".into());
    };
    let Ok(raw) = fs::read_to_string(path) else {
        return (out, "rarity_fallback".into());
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return (out, "rarity_fallback".into());
    };
    let Some(classes) = val.get("classes").and_then(|v| v.as_object()) else {
        return (out, "rarity_fallback".into());
    };
    for (cls_name, obj) in classes {
        let Some(cls_id) = class_index_from_name(cls_name) else {
            continue;
        };
        if let Some(ec) = obj.get("expectedCopies").and_then(|v| v.as_object()) {
            for (cid, cnt) in ec {
                if let Some(f) = cnt.as_f64() {
                    out.insert((cls_id, cid.clone()), f);
                }
            }
        }
    }
    let src = val
        .get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("opponent-prior")
        .to_string();
    (out, src)
}

fn fallback_copies(rarity: i32) -> f64 {
    match rarity {
        1 => 0.90,
        2 => 0.70,
        3 => 0.50,
        4 => 0.35,
        _ => 0.40,
    }
}

/// 依据 `sv-cards.json` (`CardRegistry`) + 当期双选卡池 + 可选 `opponent-prior.json`
/// 构建 7 职业纯疾驰直伤威胁表（严格排除一切法术/入场曲/谢幕曲/护符效果直伤）。
pub fn build_storm_table(
    pool: &TwoPickPool,
    reg: &CardRegistry,
    prior_path: Option<&Path>,
) -> StormTable {
    let (prior_map, prior_source) = load_prior_copies(prior_path);

    // 针对文本解析复杂的主卡（召唤疾驰 Token / 爆能疾驰 / 多段 / buff / 无视守护 / 条件疾驰）提供精确元数据表，
    // 其余印刷【疾驰】主卡由 CardRegistry 自动抽取。
    let special_map = |id: &str| -> Option<(i32, Vec<i32>, bool, bool, bool, bool, bool, bool, &'static str, &'static str)> {
        // (cost, attacks, can_evo_buff, buff_all_hits, ignore_guard, req_evo, req_sep, conditional, source_kind, note)
        match id {
            // === 精灵 (1) ===
            "10712110" => Some((2, vec![2], true, false, false, false, false, true, "conditional", "入场曲连击_3获得疾驰")),
            "10914110" => Some((3, vec![2], true, false, false, false, true, true, "sevo", "超进化获得疾驰")),
            "11013310" => Some((3, vec![2], true, false, false, false, false, true, "token_hand", "满足场上>=2张1费条件后好奇老鼠获疾驰")),
            "10814120" => Some((5, vec![3], true, false, false, false, false, true, "token_hand", "触发增幅后将3费3/3疾驰冰晶剑士·伊芙加入手牌")),
            // === 皇家 (2) ===
            "10824120" => Some((8, vec![4], true, false, false, false, false, false, "direct", "1/5疾驰召唤3骑士触发自身3次+1/+0→4攻")),
            "10924120" => Some((10, vec![2, 2, 2], true, true, false, false, false, false, "direct", "疾驰+1回合攻击3次；进化/超进化每段同加")),
            "11024110" => Some((9, vec![6], true, false, false, false, false, true, "conditional", "需攻>血触发入场曲获疾驰（经证据启动至少6攻）")),
            // === 巫师 (3) ===
            "11031310" => Some((8, vec![2, 2, 2], true, false, false, false, false, false, "enhance", "爆能强化_8召唤3个2/2疾驰泥尘巨像")),
            // === 龙 (4) ===
            "10941110" => Some((1, vec![1], true, false, false, false, false, true, "conditional", "上回合随从打过脸获疾驰")),
            "10942110" => Some((2, vec![1], true, false, false, false, false, false, "direct", "印刷疾驰（上回合打脸时攻击+1）")),
            "11044120" => Some((6, vec![4], true, false, false, false, true, true, "sevo", "超进化获得疾驰")),
            "10944110" => Some((7, vec![6], true, false, true, false, false, true, "conditional", "上回合打过脸获疾驰且无视守护（守护无效）")),
            // === 梦魇 (5) ===
            "10851110" => Some((4, vec![2], true, false, true, false, false, false, "direct", "印刷疾驰且无视守护（守护无效）")),
            "10752310" => Some((7, vec![3], false, false, false, false, false, false, "token_summon", "召唤1/1怨灵并自动进化为3/3疾驰")),
            "10753110" => Some((7, vec![2, 1], true, false, false, false, false, false, "token_summon", "召唤腐臭僵尸(2)与骸骨士兵(1)均获疾驰")),
            "10951310" => Some((4, vec![1], true, false, false, false, false, false, "token_summon", "召唤1个1/1疾驰怨灵")),
            "11051310" => Some((2, vec![1], true, false, false, false, false, true, "token_hand", "1费将1费1/1疾驰怨灵加入手牌")),
            "11053110" => Some((7, vec![1], true, false, false, false, false, false, "token_summon", "入场曲召唤1个1/1疾驰怨灵")),
            "11054110" => Some((6, vec![1], true, false, false, false, false, false, "token_summon", "入场曲召唤1个1/1疾驰怨灵")),
            "10954120" => Some((8, vec![8], true, false, false, false, false, true, "conditional", "模式1获疾驰（低血可减费，按原费保守登记）")),
            // === 主教 (6) ===
            "10861120" => Some((7, vec![5], true, false, false, false, false, false, "token_summon", "召唤治愈的修女并+2/-2获疾驰→5攻")),
            "11062120" => Some((4, vec![2], true, false, false, false, false, false, "token_summon", "入场曲召唤1个2/2疾驰神圣猎鹰")),
            "10964120" => Some((6, vec![2], true, false, false, false, false, true, "conditional", "需护符第3次破坏才召唤神圣猎鹰")),
            // === 复仇者 (7) ===
            "11074120" => Some((3, vec![2], true, false, false, false, true, true, "sevo", "超进化获得疾驰")),
            "10774120" => Some((4, vec![3], true, false, false, false, true, true, "sevo", "超进化且>=3种创造物获疾驰")),
            "10874110" => Some((9, vec![7], false, false, false, false, false, false, "enhance", "爆能强化_9自动进化并获疾驰→7攻")),
            "10973110" => Some((5, vec![3], true, false, false, false, false, true, "conditional", "牌组无重复时获疾驰（双选常见但属条件卡）")),
            "10872120" => Some((6, vec![2], true, false, false, false, false, true, "token_hand", "入场曲将3费2/2疾驰绚烂的创造物加入手牌")),
            "10873110" => Some((7, vec![2], true, false, false, false, false, false, "token_summon", "入场曲召唤1个2/2疾驰绚烂的创造物")),
            // === 中立 (0) ===
            "10802110" => Some((4, vec![1], true, false, false, true, false, true, "evo", "进化时获得疾驰")),
            _ => None,
        }
    };

    let mut classes = BTreeMap::new();
    for cls_id in 1..=7 {
        let cls_name = CLASSES[cls_id].to_string();
        let mut threats = Vec::new();
        for pc in &pool.cards {
            if pc.cls != cls_id && pc.cls != 0 {
                continue;
            }
            let Some(sc) = reg.get_by_id(&pc.id) else {
                continue;
            };
            let copies = prior_map
                .get(&(cls_id, pc.id.clone()))
                .copied()
                .unwrap_or_else(|| fallback_copies(pc.rarity as i32));

            if let Some((cost, attacks, can_evo, buff_all, ign, req_evo, req_sep, cond, kind, note)) =
                special_map(&pc.id)
            {
                threats.push(StormThreat {
                    id: pc.id.clone(),
                    name: pc.name.clone(),
                    from_neutral: pc.cls == 0,
                    cost,
                    attacks,
                    can_evolve_buff: can_evo,
                    buff_all_hits: buff_all,
                    ignore_guard: ign,
                    requires_evo: req_evo,
                    requires_sep: req_sep,
                    conditional: cond,
                    source_kind: kind.into(),
                    prior_copies: (copies * 1000.0).round() / 1000.0,
                    note: note.into(),
                });
            } else if sc.keywords.iter().any(|k| k == "疾驰") && sc.card_type == "minion" && sc.atk > 0 {
                let hits = sc.attack_times.max(1) as usize;
                let ign = sc.text.contains("无视【守护】");
                threats.push(StormThreat {
                    id: pc.id.clone(),
                    name: pc.name.clone(),
                    from_neutral: pc.cls == 0,
                    cost: sc.cost,
                    attacks: vec![sc.atk; hits],
                    can_evolve_buff: true,
                    buff_all_hits: hits > 1,
                    ignore_guard: ign,
                    requires_evo: false,
                    requires_sep: false,
                    conditional: false,
                    source_kind: "direct".into(),
                    prior_copies: (copies * 1000.0).round() / 1000.0,
                    note: if ign {
                        "印刷疾驰且无视守护".into()
                    } else {
                        "印刷疾驰直出".into()
                    },
                });
            }
        }
        threats.sort_by(|a, b| a.cost.cmp(&b.cost).then_with(|| a.id.cmp(&b.id)));
        classes.insert(
            cls_name.clone(),
            StormClassTable {
                class_id: cls_id,
                class_name: cls_name,
                threats,
            },
        );
    }

    StormTable {
        version: "twopick-storm-v1".into(),
        rules_version: pool.version.clone(),
        experimental: true,
        prior_source,
        policy_note: "仅统计当期卡池各职业（含中立）疾驰直伤；严格排除一切效果伤害；决策侧无守护候选时不防；无视守护卡单独标记不激励架盾。".into(),
        classes,
    }
}

/// 模拟对手可见场攻优先击破我方守护后，剩余的 `(对手可见打脸场攻, 我方剩余存活守护数)`。
fn remaining_board_after_guards(state: &GameState) -> (i32, usize) {
    let mut guards_hp: Vec<i32> = state
        .me
        .board
        .iter()
        .filter(|u| u.health > 0 && is_active_guard(u))
        .map(|u| u.health)
        .collect();
    let mut opp_atks: Vec<i32> = state
        .opponent
        .board
        .iter()
        .filter(|u| {
            u.health > 0
                && u.attack > 0
                && !crate::core::states::cannot_attack_at_all(u)
                && crate::core::states::attack_policy_of(u).leader
        })
        .flat_map(|u| {
            let n = u.attacks_per_turn.max(1) as usize;
            std::iter::repeat_n(u.attack, n)
        })
        .collect();

    if guards_hp.is_empty() {
        return (opp_atks.into_iter().sum(), 0);
    }

    guards_hp.sort_unstable();
    opp_atks.sort_unstable();
    let mut used = vec![false; opp_atks.len()];

    let mut rem_guards = 0_usize;
    for g_hp in guards_hp {
        let mut hp = g_hp;
        // 贪心选最小可击杀攻击者；否则选当前最小剩余攻击者削血。
        while hp > 0 {
            if let Some((idx, _)) = opp_atks
                .iter()
                .enumerate()
                .find(|(i, &atk)| !used[*i] && atk >= hp)
            {
                used[idx] = true;
                hp = 0;
            } else if let Some((idx, &atk)) = opp_atks
                .iter()
                .enumerate()
                .rev()
                .find(|(i, _)| !used[*i])
            {
                used[idx] = true;
                hp -= atk;
            } else {
                break;
            }
        }
        if hp > 0 {
            rem_guards += 1;
        }
    }
    let rem_vis_dmg: i32 = opp_atks
        .iter()
        .enumerate()
        .filter(|(i, _)| !used[*i])
        .map(|(_, &a)| a)
        .sum();
    (rem_vis_dmg, rem_guards)
}

/// 纯公开信息估算对手下回合“可见场攻 + 1 张卡池可被守护阻挡疾驰卡”致命概率 `[0.0, 1.0]`。
///
/// 关键不变量：
/// - 若 `threat.ignore_guard == true`，直接排除（守护挡不住无视守护）；
/// - 仅在 `rem_vis_dmg < my_hp` 且 `rem_vis_dmg + storm_dmg_after_guard >= my_hp` 时计入；
/// - 守护越多、`p_storm_lethal` 单调不增（绝不产生拆守护反向激励）。
pub fn eval_storm_lethal_prob(
    leaf: &GameState,
    table: &StormTable,
    include_conditional: bool,
) -> (f64, bool) {
    if leaf.me.health <= 0 || leaf.opponent.health <= 0 {
        return (0.0, false);
    }
    let Some(cls_id) = class_index_from_name(leaf.opponent.cold.hero_class.as_ref())
        .filter(|&c| (1..=7).contains(&c))
    else {
        return (0.0, false);
    };
    let advance = i32::from(leaf.active_player != ActivePlayer::Opponent);
    let opp_pp = (leaf.opponent.max_resource + advance).clamp(0, 10);
    let opp_hand_next = (leaf.opponent.hand_count + advance).clamp(0, 9);
    let evo_bonus = public_evo_bonus(leaf);

    let threats: Vec<&StormThreat> = table
        .threats_for_class(cls_id)
        .iter()
        .filter(|t| {
            !t.ignore_guard
                && t.cost <= opp_pp
                && (include_conditional || !t.conditional)
                && (!t.requires_evo || evo_bonus >= 2)
                && (!t.requires_sep || evo_bonus >= 3)
        })
        .collect();
    if threats.is_empty() {
        return (0.0, false);
    }

    let (rem_vis_dmg, rem_guards) = remaining_board_after_guards(leaf);
    let my_hp = leaf.me.health;
    if rem_vis_dmg >= my_hp {
        // 纯可见场攻已致命，交给原搜索防守逻辑处理，避免与疾驰混淆。
        return (0.0, true);
    }

    let mut no_lethal = 1.0_f64;
    for t in threats {
        let mut atks = t.attacks_with_evo(evo_bonus);
        // 保守假设对手用最小攻击段撞掉我方剩余守护，其余段打脸。
        atks.sort_unstable();
        let face_dmg: i32 = atks.into_iter().skip(rem_guards).sum();
        if face_dmg > 0 && rem_vis_dmg + face_dmg >= my_hp {
            let p_draw_one = (t.prior_copies / 30.0).clamp(0.0, 0.95);
            let p_hold = 1.0 - (1.0 - p_draw_one).powi(opp_hand_next);
            no_lethal *= 1.0 - p_hold;
        }
    }
    ((1.0 - no_lethal).clamp(0.0, 1.0), true)
}

fn replay_moves_public(root: &GameState, moves: &[Action], rs: &Ruleset, reg: &CardRegistry) -> GameState {
    let mut cur = root.clone();
    for m in moves {
        if m.action_type == "END_TURN" || cur.opponent.health <= 0 || cur.me.health <= 0 {
            break;
        }
        cur = apply_action_locally(&cur, m, rs, reg);
    }
    cur
}

/// 在 `enumerate_turn_ends` 的 `top_vals` 基础上执行纯疾驰防护重排：
/// - 门控 1：最佳候选已达 `lethal`（确定性斩杀），跳过；
/// - 门控 2：对手该职业在公开 PP/EP/SEP 下无可被守护挡住的疾驰卡，跳过；
/// - 门控 3（“没有守护就不防”）：若所有候选终局均无守护，跳过。
pub fn rerank_with_storm_guard(
    root: &GameState,
    rs: &Ruleset,
    reg: &CardRegistry,
    res: &mut TurnEndsResult,
    lethal: f64,
    table: &StormTable,
    cfg: StormGuardCfg,
    stats: Option<&mut StormGuardStats>,
) {
    let Some(st) = stats else {
        let mut dummy = StormGuardStats::default();
        return rerank_with_storm_guard(root, rs, reg, res, lethal, table, cfg, Some(&mut dummy));
    };
    st.total_calls += 1;
    if cfg.weight <= 0.0 || res.top_vals.len() < 2 {
        return;
    }
    if res.value >= lethal || res.top_vals.iter().any(|c| c.v >= lethal) {
        st.skipped_lethal += 1;
        return;
    }

    let cands: Vec<(TopValEntry, GameState, bool)> = res
        .top_vals
        .iter()
        .cloned()
        .map(|entry| {
            let leaf = replay_moves_public(root, &entry.moves, rs, reg);
            let has_guard = leaf.me.board.iter().any(|u| u.health > 0 && is_active_guard(u));
            (entry, leaf, has_guard)
        })
        .collect();

    // 门控 3：没有任何候选终局存在守护 -> “没有守护就不防”
    if !cands.iter().any(|(_, _, hg)| *hg) {
        st.skipped_no_guard_option += 1;
        return;
    }

    let mut any_storm = false;
    let mut any_risk = false;
    let mut scored: Vec<(f64, TopValEntry)> = Vec::with_capacity(cands.len());
    for (entry, leaf, _) in cands {
        let (p_lethal, has_storm) =
            eval_storm_lethal_prob(&leaf, table, cfg.include_conditional);
        any_storm |= has_storm;
        any_risk |= p_lethal > 0.0;
        let adj = entry.v - cfg.weight * p_lethal;
        scored.push((adj, entry));
    }

    if !any_storm {
        st.skipped_no_storm += 1;
        return;
    }
    st.evaluated_with_guard += 1;
    if !any_risk {
        // 所有候选均未暴露在疾驰致命线下，原样保留搜索结果（不因平局改动作）。
        return;
    }
    st.nonzero_risk_turns += 1;

    let prev_index = res.index;
    // 若原最佳未出现在 top_vals 中则跳过，避免错位覆盖。
    let Some(orig_pos) = scored.iter().position(|(_, e)| e.index == prev_index) else {
        return;
    };
    let mut best_idx: usize = orig_pos;
    let mut best_adj: f64 = scored[best_idx].0;
    for (i, (adj, _)) in scored.iter().enumerate() {
        if *adj > best_adj + 1e-9 {
            best_adj = *adj;
            best_idx = i;
        }
    }
    let best_entry = &scored[best_idx].1;
    let same_moves = best_entry.moves.len() == res.moves.len()
        && best_entry
            .moves
            .iter()
            .zip(res.moves.iter())
            .all(|(a, b)| a.same_action_key(b));
    if best_entry.index != prev_index || !same_moves {
        st.changed_decisions += 1;
        res.value = best_adj;
        res.index = best_entry.index;
        res.moves = best_entry.moves.clone();
    } else {
        res.value = best_adj;
    }
}
