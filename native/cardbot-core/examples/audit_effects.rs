//! Structural triage, not a proof of card correctness. Run from the repository root.
use cardbot_core::core::{
  ops::{compile_phase_value, CompileStats, PhaseId},
  registry::CardRegistry,
  ruleset::Ruleset,
};
use serde_json::{json, Value};
use std::{
  collections::{BTreeMap, BTreeSet},
  fs,
  path::Path,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
  let path = Path::new("data/cards/sv-cards.json");
  let reg = CardRegistry::load_from_paths(path, Path::new("data/emblems.json"))?;
  let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json"))?;
  let raw: Vec<Value> = serde_json::from_str(&fs::read_to_string(path)?)?;
  let mut counts = BTreeMap::<String, usize>::new();
  let mut keywords = BTreeMap::<String, Vec<String>>::new();
  let mut rows = vec![];
  for card in raw {
    let id = card["id"].as_str().ok_or("missing card id")?;
    let sc = reg.get_by_id(id).ok_or("unregistered card")?;
    let text = format!(
      "{}\n{}",
      card["text"].as_str().unwrap_or(""),
      card["evoText"].as_str().unwrap_or("")
    );
    let mut flags = BTreeSet::new();
    let fx = sc.raw_effects.as_ref().unwrap_or(&Value::Null);
    let encoded = fx.to_string();
    let mut rest = text.clone();
    let mut tags = BTreeSet::new();
    for field in ["keywords", "evoKeywords"] {
      for kw in card[field]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
      {
        tags.insert(kw);
        if !rs.grants_of(kw).is_empty() {
          rest = rest.replace(&format!("【{kw}】"), "");
        }
      }
    }
    for kw in &tags {
      keywords
        .entry(kw.to_string())
        .or_default()
        .push(id.to_owned());
    }
    if fx.as_object().is_none_or(|m| m.is_empty()) && !rest.trim().is_empty() {
      flags.insert("noEffectDeclaration".to_owned());
    }
    for (tag, phase) in [
      ("入场曲", "onPlay"),
      ("进化时", "onEvolve"),
      ("超进化时", "onSuperEvolve"),
      ("交战时", "onClash"),
      ("攻击时", "onAttack"),
      ("谢幕曲", "lastWords"),
    ] {
      if text.contains(&format!("【{tag}】")) && !encoded.contains(&format!("\"{phase}\"")) {
        flags.insert(format!("checkPhase/{phase}"));
      }
    }
    for kw in [
      "突进", "疾驰", "虹吸", "守护", "毁灭", "灵气", "屏障", "潜行", "威慑",
    ] {
      if text.contains(&format!("获得【{kw}】")) && !encoded.contains(kw) {
        flags.insert(format!("checkGrant/{kw}"));
      }
    }
    if let Some(enh) = fx["enhance"].as_object() {
      if enh.len() == 1 && enh.contains_key("cost") {
        flags.insert("costOnlyEnhance".into());
      }
    }
    for q in fx["quest"].as_array().into_iter().flatten() {
      if q["implemented"] == false {
        flags.insert(format!(
          "questMetadata/{}",
          q["kind"].as_str().unwrap_or("?")
        ));
      }
    }
    let mut stats = CompileStats::default();
    let mut ops = Vec::new();
    for (key, v) in fx.as_object().into_iter().flatten() {
      if PhaseId::from_top_key(key).is_some()
        || matches!(key.as_str(), "enhance" | "accelerate" | "crystallize")
      {
        compile_phase_value(v, &mut ops, &mut stats);
      } else if key == "enhances" {
        for item in v.as_array().into_iter().flatten() {
          compile_phase_value(item, &mut ops, &mut stats);
        }
      }
    }
    for k in &stats.unknown_op_keys {
      flags.insert(format!("compiler/{k}"));
    }
    for key in &flags {
      *counts.entry(key.clone()).or_default() += 1;
    }
    rows.push(
      json!({"id":id,"name":sc.name,"keywords":tags,"text":text.trim(),
      "patched":reg.patched_ids.contains(id),"flags":flags,"effects":fx}),
    );
  }
  let kw: Vec<_> = keywords
    .iter()
    .map(|(k, v)| json!({"keyword":k,"cards":v.len(),"grants":rs.grants_of(k),"ids":v}))
    .collect();
  println!(
    "{}",
    serde_json::to_string_pretty(&json!({"total":rows.len(),"patched":reg.patched_ids.len(),
    "counts":counts,"keywords":kw,"cards":rows}))?
  );
  Ok(())
}
