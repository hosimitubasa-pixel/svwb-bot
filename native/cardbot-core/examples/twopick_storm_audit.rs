//! 从当期双选卡池与 `sv-cards.json` 生成按职业划分的纯疾驰直伤表：
//! - `data/twopick/storm-table.json`
//! - `docs/普通双选-卡池疾驰表.md`
//!
//! 用法：`cargo run --release --offline --manifest-path native/cardbot-core/Cargo.toml --example twopick_storm_audit`

use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset},
    twopick::{pool::TwoPickPool, rules::CLASSES, storm::build_storm_table},
};
use std::fs;
use std::path::Path;

fn main() -> Result<(), String> {
    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )?;
    reg.compile_fast_batches(&rs);

    let pool = TwoPickPool::load_from_path(Path::new("data/cards/twopick-current.json"))?;
    let prior_path = Path::new("data/twopick/opponent-prior.json");
    let tbl = build_storm_table(&pool, &reg, prior_path.exists().then_some(prior_path));

    let out_json = Path::new("data/twopick/storm-table.json");
    if let Some(p) = out_json.parent() {
        fs::create_dir_all(p).map_err(|e| e.to_string())?;
    }
    fs::write(
        out_json,
        serde_json::to_string_pretty(&tbl).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    let mut md = String::new();
    md.push_str("# 普通双选当期卡池各职业疾驰直伤表\n\n");
    md.push_str(&format!(
        "> 规则版本：`{}` | 表版本：`{}` | 先验来源：`{}`\n",
        tbl.rules_version, tbl.version, tbl.prior_source
    ));
    md.push_str("> 原则：**只防疾驰直伤，效果伤害不防；没有守护就不防。** 无视【守护】的疾驰单独标记且不用于激励架盾。\n\n");

    md.push_str("## 一、各职业 PP 1–10 可被守护阻挡的最大单卡疾驰伤害\n\n");
    md.push_str("格式：`无进化 / 可进化(+2) / 可超进化(+3)`（含条件疾驰，不含无视守护）。\n\n");
    md.push_str("| 职业 | 条目数(含中立) | 无视守护 | PP3 | PP4 | PP5 | PP6 | PP7 | PP8 | PP9 | PP10 |\n");
    md.push_str("|---|---:|---:|---|---|---|---|---|---|---|---|\n");
    for cls in 1..=7 {
        let name = CLASSES[cls];
        let ts = tbl.threats_for_class(cls);
        let ign_cnt = ts.iter().filter(|t| t.ignore_guard).count();
        let mut cols = Vec::new();
        for pp in 3..=10 {
            let max_dmg = |evo: i32| -> i32 {
                ts.iter()
                    .filter(|t| {
                        !t.ignore_guard
                            && t.cost <= pp
                            && (!t.requires_evo || evo >= 2)
                            && (!t.requires_sep || evo >= 3)
                    })
                    .map(|t| t.total_dmg(evo))
                    .max()
                    .unwrap_or(0)
            };
            cols.push(format!("{}/{}/{}", max_dmg(0), max_dmg(2), max_dmg(3)));
        }
        md.push_str(&format!(
            "| {name} | {} | {} | {} |\n",
            ts.len(),
            ign_cnt,
            cols.join(" | ")
        ));
    }

    md.push_str("\n## 二、逐职业疾驰卡明细\n");
    for cls in 1..=7 {
        let name = CLASSES[cls];
        let ts = tbl.threats_for_class(cls);
        md.push_str(&format!("\n### {name}（{} 张）\n\n", ts.len()));
        md.push_str("| ID | 名称 | 来源 | 最低 PP | 攻击段 | 可吃进化 | 无视守护 | 条件 | 先验张数 | 说明 |\n");
        md.push_str("|---|---|---|---:|---|---|---|---|---:|---|\n");
        for t in ts {
            let atks = t
                .attacks
                .iter()
                .map(|x| x.to_string())
                .collect::<Vec<_>>()
                .join("+");
            md.push_str(&format!(
                "| `{}` | {} | {} | {} | `{}` | {} | {} | {} | {:.3} | {} |\n",
                t.id,
                t.name,
                if t.from_neutral {
                    format!("中立/{}", t.source_kind)
                } else {
                    t.source_kind.clone()
                },
                t.cost,
                atks,
                if t.can_evolve_buff {
                    if t.buff_all_hits { "全段" } else { "单段" }
                } else {
                    "否"
                },
                if t.ignore_guard { "**是(排除架盾激励)**" } else { "否" },
                if t.conditional { "是" } else { "否" },
                t.prior_copies,
                t.note
            ));
        }
    }

    md.push_str("\n## 三、明确排除项\n\n");
    md.push_str("- 所有法术直伤、入场曲打脸、进化/超进化效果伤、谢幕曲烧血、护符伤害全部排除（效果伤害不防）。\n");
    md.push_str("- 无视【守护】的疾驰卡（`10851110 通透的信念·安瑟珠`、`10944110 穿孔的罪人·安缇马丽亚`）仅作记录，不计入防疾驰架盾激励。\n");
    md.push_str("- 决策侧若所有候选终局均无存活守护，则完全跳过防疾驰调整（没有守护就不防）。\n");

    let out_md = Path::new("docs/普通双选-卡池疾驰表.md");
    fs::write(out_md, md).map_err(|e| e.to_string())?;
    println!(
        "StormTable 已导出: {} & {}",
        out_json.display(),
        out_md.display()
    );
    for cls in 1..=7 {
        let ts = tbl.threats_for_class(cls);
        let blk = ts.iter().filter(|t| !t.ignore_guard).count();
        let dir = ts.iter().filter(|t| !t.ignore_guard && !t.conditional).count();
        println!("  {} -> 总计 {} 张 (可阻挡 {}, 其中无条件 {})", CLASSES[cls], ts.len(), blk, dir);
    }
    Ok(())
}
