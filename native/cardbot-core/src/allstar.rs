//! December 2026 All-Star draft. Only individual ratings enter the decision.
use crate::sim::rng::LcgRng;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

const CLASSES: [&str; 8] = [
    "中立",
    "精灵",
    "皇家",
    "巫师",
    "龙",
    "梦魇",
    "主教",
    "复仇者",
];
#[derive(Clone, Deserialize, Serialize)]
struct Card {
    id: String,
    name: String,
    cls: usize,
    rarity: u8,
    opening: bool,
    score: f64,
    #[serde(default, rename = "classScores", skip_serializing)]
    class_scores: Option<[f64; 7]>,
}
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Request {
    seed: u32,
    class: Option<usize>,
    offers: Vec<[String; 2]>,
    scores: BTreeMap<String, f64>,
}
fn read(raw: &str) -> Result<(Request, Vec<Card>), String> {
    let req: Request =
        serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|e| e.to_string())?;
    if matches!(req.class, Some(0 | 8..)) {
        return Err("class 必须是 1 至 7".into());
    }
    let mut cards: Vec<Card> =
        serde_json::from_str(include_str!("../../../data/cards/allstar-20261214.json"))
            .map_err(|e| e.to_string())?;
    for (key, score) in &req.scores {
        let card = cards
            .iter_mut()
            .find(|c| c.id == *key || c.name == *key)
            .ok_or_else(|| format!("评分卡牌不在卡池中 {key}"))?;
        card.class_scores = None;
        card.score = *score;
    }
    Ok((req, cards))
}
fn decide_in_class(pairs: &[[&Card; 2]], cls: Option<usize>) -> (usize, Value) {
    let pairs: Vec<_> = pairs
        .iter()
        .map(|pair| {
            pair.map(|c| {
                let mut card = c.clone();
                if let (Some(scores), Some(k)) = (c.class_scores, cls) {
                    card.score = scores[k - 1];
                }
                card
            })
        })
        .collect();
    let totals: Vec<_> = pairs.iter().map(|[a, b]| a.score + b.score).collect();
    let mut best = 0;
    for i in 1..totals.len() {
        if totals[i] > totals[best] {
            best = i;
        }
    }
    (
        best,
        json!({"offers":pairs,"totals":totals,"selected":best,"picked":pairs[best]}),
    )
}
pub fn pick(raw: String) -> Result<String, String> {
    let (req, cards) = read(&raw)?;
    if req.offers.len() == 7 && req.class.is_none() {
        let mut seen = [false; 8];
        let mut pairs = vec![];
        for pair in &req.offers {
            let [a, b] = pair
                .each_ref()
                .map(|key| cards.iter().find(|c| c.id == *key || c.name == *key));
            let (Some(a), Some(b)) = (a, b) else {
                return Err("开局卡牌不在本期卡池".into());
            };
            if !a.opening
                || !b.opening
                || a.cls != b.cls
                || seen[a.cls]
                || a.rarity.max(b.rarity) != 4
            {
                return Err("开局须每职业一组可用金虹卡且包含传说".into());
            }
            seen[a.cls] = true;
            pairs.push([a, b]);
        }
        return Ok(decide_in_class(&pairs, None).1.to_string());
    }
    if req.offers.len() != 2 {
        return Err("需要左右两组各两张牌".into());
    }
    let mut cls = req.class;
    let mut find = |key: &String| -> Result<&Card, String> {
        let c = cards
            .iter()
            .find(|c| c.id == *key || c.name == *key)
            .ok_or_else(|| format!("不在本期卡池中 {key}"))?;
        if c.cls != 0 && *cls.get_or_insert(c.cls) != c.cls {
            return Err("不能混用不同职业".into());
        }
        Ok(c)
    };
    let mut pairs = vec![];
    for [a, b] in &req.offers {
        pairs.push([find(a)?, find(b)?]);
    }
    Ok(decide_in_class(&pairs, cls).1.to_string())
}
pub fn draft(raw: String) -> Result<String, String> {
    let (req, cards) = read(&raw)?;
    if !req.offers.is_empty() {
        return Err("指定牌组请使用 allstar_pick".into());
    }
    let mut rng = LcgRng::new(req.seed);
    let mut opening = vec![];
    for cls in 1..=7 {
        if req.class.is_some_and(|v| v != cls) {
            continue;
        }
        let mut p: Vec<_> = cards.iter().filter(|c| c.cls == cls && c.opening).collect();
        rng.shuffle(&mut p);
        let first = p.iter().position(|c| c.rarity == 4).ok_or("缺少传说卡")?;
        let legend = p.remove(first);
        opening.push([legend, p[0]]);
    }
    let (index, log) = decide_in_class(&opening, None);
    let mut picked = opening[index].to_vec();
    let cls = picked[0].cls;
    let mut rounds = vec![log];
    let mut pool: Vec<_> = cards
        .iter()
        .filter(|c| c.cls == 0 || c.cls == cls)
        .collect();
    for _ in 0..14 {
        rng.shuffle(&mut pool);
        let pairs = [[pool[0], pool[1]], [pool[2], pool[3]]];
        let (i, v) = decide_in_class(&pairs, Some(cls));
        picked.extend(pairs[i]);
        rounds.push(v);
    }
    let mut counts = BTreeMap::new();
    for c in picked {
        *counts.entry((&c.id, &c.name)).or_insert(0) += 1;
    }
    let entries: Vec<_> = counts
        .into_iter()
        .map(|((id, name), n)| json!({"id":id,"name":name,"count":n}))
        .collect();
    Ok(json!({"deck":{"id":format!("allstar-{cls}-{}",req.seed),"class":CLASSES[cls],"name":format!("全明星{}",CLASSES[cls]),"cards":entries},"rounds":rounds}).to_string())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn allstar_pool_and_draft() {
        let (_, cards) = read("{}").unwrap();
        assert_eq!(cards.len(), 468);
        assert_eq!(
            cards
                .iter()
                .filter(|c| c.cls != 0 && c.rarity >= 3 && !c.opening)
                .count(),
            46
        );
        let auto: Value = serde_json::from_str(&draft("{}".into()).unwrap()).unwrap();
        let opening = &auto["rounds"][0];
        let offers: Vec<_> = opening["offers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| json!([p[0]["id"], p[1]["id"]]))
            .collect();
        let v: Value =
            serde_json::from_str(&pick(json!({"offers":offers}).to_string()).unwrap()).unwrap();
        assert_eq!(&v, opening);
        assert!(pick(
            json!({"offers":[["11054110","11052110"],["10313310","11053110"]]}).to_string()
        )
        .is_err());
        assert_eq!(
            cards
                .iter()
                .map(|c| &c.id)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            468
        );
        for cls in 1..=7 {
            assert_eq!(
                cards.iter().filter(|c| c.cls == 0 || c.cls == cls).count(),
                78
            );
            let raw = json!({"class":cls,"seed":13}).to_string();
            let result = draft(raw.clone()).unwrap();
            assert_eq!(result, draft(raw).unwrap());
            let v: Value = serde_json::from_str(&result).unwrap();
            assert_eq!(v["rounds"].as_array().unwrap().len(), 15);
            assert_eq!(
                v["deck"]["cards"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|c| c["count"].as_i64().unwrap())
                    .sum::<i64>(),
                30
            );
            assert_eq!(v["rounds"][0]["picked"][0]["rarity"], 4);
        }
    }
    #[test]
    fn ratings_match_community_and_class_overrides() {
        let (_, cards) = read("{}").unwrap();
        let csv = include_str!("../../../docs/全明星双选评分对照-20261214.csv");
        let mut n = 0;
        for row in csv.lines().skip(1) {
            let fields: Vec<_> = row.split(',').collect();
            let c = cards.iter().find(|c| c.id == fields[1]).unwrap();
            let cls = [
                "中立均分",
                "精灵",
                "皇家",
                "巫师",
                "龙族",
                "梦魇",
                "主教",
                "复仇者",
            ]
            .iter()
            .position(|s| *s == fields[0])
            .unwrap();
            let value = if cls > 0 && c.cls == 0 {
                c.class_scores.unwrap()[cls - 1]
            } else {
                c.score
            };
            assert_eq!(value, fields[5].parse::<f64>().unwrap());
            n += 1;
        }
        assert_eq!(n, 137);
        let query =
            |r: Value| serde_json::from_str::<Value>(&pick(r.to_string()).unwrap()).unwrap();
        let nm = query(json!({"offers":[["11003210","10504110"],["10754120","11053110"]]}));
        assert_eq!(nm["totals"], json!([39., 156.]));
        assert_eq!(nm["selected"], 1);
        let mut neutral =
            json!({"class":2,"offers":[["10804110","10504110"],["11003210","10503210"]]});
        assert_eq!(query(neutral.clone())["totals"][0], 88.);
        neutral["scores"] = json!({"10804110":0});
        assert_eq!(query(neutral)["totals"][0], 10.);
        let game: Value =
            serde_json::from_str(&draft(json!({"class":5,"seed":37}).to_string()).unwrap())
                .unwrap();
        for r in game["rounds"].as_array().unwrap().iter().skip(1) {
            let offers: Vec<_> = r["offers"]
                .as_array()
                .unwrap()
                .iter()
                .map(|p| json!([p[0]["id"], p[1]["id"]]))
                .collect();
            assert_eq!(query(json!({"class":5,"offers":offers})), *r);
        }
    }
    #[test]
    fn ratings_only() {
        let (_, cards) = read("{}").unwrap();
        let ids: Vec<_> = cards
            .iter()
            .filter(|c| c.cls == 5)
            .take(4)
            .map(|c| &c.id)
            .collect();
        let mut r = json!({"offers":[[ids[0],ids[1]],[ids[2],ids[3]]],"scores":{}});
        for id in &ids {
            r["scores"][*id] = json!(0);
        }
        let choose = |v: &Value| {
            serde_json::from_str::<Value>(&pick(v.to_string()).unwrap()).unwrap()["selected"]
                .clone()
        };
        assert_eq!(choose(&r), 0);
        r["scores"][ids[3]] = json!(1);
        assert_eq!(choose(&r), 1);
    }
}
