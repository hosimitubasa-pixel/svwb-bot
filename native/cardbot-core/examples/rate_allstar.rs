//! Regenerate the fixed All-Star ratings. Run from repository root.
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs};
const FILE: &str = "data/cards/allstar-20261214.json";
fn features(c: &Value) -> Vec<f64> {
    let text = format!(
        "{}\n{}",
        c["text"].as_str().unwrap_or(""),
        c["evoText"].as_str().unwrap_or("")
    );
    let cost = c["cost"].as_f64().unwrap();
    let stats = c["atk"].as_f64().unwrap() + c["life"].as_f64().unwrap();
    let body = c["type"] == "minion";
    let play = &c["effects"]["onPlay"];
    let summons = play["summon"].as_array().map_or(0., |list| {
        list.iter()
            .map(|s| {
                let n = s["count"].as_f64().unwrap_or(1.);
                let power = s["attack"].as_f64().unwrap_or(0.) + s["health"].as_f64().unwrap_or(0.);
                let instant = s["keywords"]
                    .as_array()
                    .is_some_and(|ks| ks.iter().any(|k| k == "疾驰" || k == "突进"));
                let reliability = if s.get("gate").is_some() { 0.5 } else { 1. };
                n * reliability * (power.min(10.) + if instant { 3. } else { 0. })
            })
            .sum::<f64>()
    });
    let mut removal: f64 = 0.;
    for key in ["damage", "destroy", "vanish", "bounce"] {
        for op in play[key].as_array().into_iter().flatten() {
            let target = op["to"].as_str().unwrap_or("");
            if !target.starts_with("enemy") || target == "enemyLeader" {
                continue;
            }
            let n = op["count"].as_f64().unwrap_or(1.) * op["repeat"].as_f64().unwrap_or(1.);
            let hits = if target.contains("All") { 2. } else { n };
            let strength = if key == "damage" {
                op["amount"].as_f64().unwrap_or(1.).min(6.)
            } else {
                5.
            };
            removal += hits * strength * if op.get("gate").is_some() { 0.45 } else { 1. };
        }
    }
    let mut v = vec![
        (summons / 4.).min(4.),
        (removal / 4.).min(4.),
        ((summons + stats + removal - 2. * cost) / 3.).clamp(-3., 4.),
        if body && cost >= 4. && (summons > 0. || removal > 0.) {
            2.
        } else {
            0.
        },
        if body && (4.0..=8.0).contains(&cost) {
            1.5
        } else {
            0.
        },
        if cost >= 9. && !text.contains("结晶") {
            2.
        } else {
            0.
        },
        if c["type"] == "amulet" { 1.5 } else { 0. },
        if text.contains("入场曲") && text.contains("进化时") {
            1.5
        } else {
            0.
        },
        if text.contains("使自己的战场上的所有") && summons == 0. {
            1.5
        } else {
            0.
        },
        1.,
        (cost - 4.) / 3.,
        if body {
            (stats - 2. * cost).clamp(-6., 4.) / 4.
        } else {
            0.
        },
        body as u8 as f64,
        (c["rarity"].as_f64().unwrap() - 2.) / 2.,
    ];
    // Distinguish board impact available on play from late or conditional payoffs.
    let has = |s: &str| text.contains(s);
    let flag = |b: bool| if b { 2. } else { 0. };
    let conditional = has("若") || has("X") || has("本次对战中") || has("消耗");
    let immediate = removal >= 3. || summons >= 3. || has("疾驰") || has("突进");
    v.extend([
        flag(body && cost >= 4. && immediate),
        flag(!immediate && conditional),
        flag(has("回合结束时") && !has("入场曲")),
        flag(cost >= 5. && !immediate && !has("模式")),
        flag(body && has("召唤") && has("进化时")),
        flag(has("对手的战场上的所有随从") && !has("X")),
        flag(body && has("入场曲") && has("选择对手")),
        flag(has("模式") && cost >= 4.),
        flag(has("魔力增幅") || has("【融合】") || has("【土之秘术")),
        flag(!body && !immediate && !has("抽取")),
        flag(body && has("守护") && immediate),
        flag(has("超进化时") && !has("入场曲")),
    ]);
    for group in [
        "疾驰",
        "突进",
        "守护",
        "吸血|虹吸",
        "屏障|灵气",
        "回复",
        "抽取",
        "召唤",
        "破坏|消失",
        "伤害",
        "所有随从|战场上的所有",
        "【模式】",
        "进化时",
        "爆能强化",
        "入场曲",
        "谢幕曲",
        "进化。",
        "次「",
        "费用变为|能量点",
        "加入手牌",
        "自己的战场上|自己的手牌中|自己的牌组中",
        "若|如果|本次对战中",
        "X|Y",
        "连击|土之秘术|唤灵|魔力增幅|证据|创造物|融合|奥义",
        "其他|同名",
        "护符",
        "主战者造成",
        "对手的战场上",
        "失去|舍弃|返回牌组",
        "纹章",
        "回合结束时",
        "倒计数",
    ] {
        v.push(group.split('|').any(|s| text.contains(s)) as u8 as f64);
    }
    v
}
// Ridge regression with an unpenalized intercept. Each distinct ID has unit weight.
fn fit(rows: &[(usize, f64)], x: &[Vec<f64>], skip: Option<usize>) -> Vec<f64> {
    let n = x[0].len();
    let mut a = vec![vec![0.; n + 1]; n];
    for j in 1..n {
        a[j][j] = 12.;
    }
    for &(i, y) in rows {
        if Some(i) == skip {
            continue;
        }
        for j in 0..n {
            for k in 0..n {
                a[j][k] += x[i][j] * x[i][k];
            }
            a[j][n] += x[i][j] * y;
        }
    }
    for j in 0..n {
        let pivot = a[j][j];
        for k in j..=n {
            a[j][k] /= pivot;
        }
        for m in 0..n {
            if m != j {
                let f = a[m][j];
                for k in j..=n {
                    a[m][k] -= f * a[j][k];
                }
            }
        }
    }
    a.iter().map(|r| r[n]).collect()
}
fn predict(x: &[f64], w: &[f64]) -> i64 {
    x.iter().zip(w).map(|(a, b)| a * b).sum::<f64>().round() as i64
}
// Remove all four IDs together using the block deletion identity for ridge regression.
// A neutral ID is removed from every class at once.
fn joint_test(
    rows: &[(usize, f64)],
    x: &[Vec<f64>],
    labels: &BTreeMap<usize, BTreeMap<usize, i64>>,
    w: &[f64],
) {
    let dot = |i: usize, v: &[f64]| x[i].iter().zip(v).map(|(a, b)| a * b).sum::<f64>();
    let mut h = vec![vec![0.; x.len()]; x.len()];
    let mut y = vec![0.; x.len()];
    for &(i, val) in rows {
        y[i] = val;
        let basis: Vec<_> = rows
            .iter()
            .map(|&(j, _)| (j, if i == j { 1. } else { 0. }))
            .collect();
        let col = fit(&basis, x, None);
        for &(j, _) in rows {
            h[j][i] = dot(j, &col);
        }
    }
    let mut total = [0; 3];
    for k in 1..=7 {
        let ids: Vec<_> = labels
            .iter()
            .filter(|(_, m)| m.contains_key(&k))
            .map(|(&i, _)| i)
            .collect();
        let mut tally = [0; 3];
        for a in 0..ids.len() {
            for b in a + 1..ids.len() {
                for c in b + 1..ids.len() {
                    for d in c + 1..ids.len() {
                        let keys = [ids[a], ids[b], ids[c], ids[d]];
                        let mut mat = [[0.; 5]; 4];
                        for (i, &r) in keys.iter().enumerate() {
                            mat[i][i] = 1.;
                            for (j, &s) in keys.iter().enumerate() {
                                mat[i][j] -= h[r][s];
                            }
                            mat[i][4] = y[r] - dot(r, w);
                        }
                        for i in 0..4 {
                            let pivot = mat[i][i];
                            for j in i..5 {
                                mat[i][j] /= pivot;
                            }
                            for m in 0..4 {
                                if m != i {
                                    let f = mat[m][i];
                                    for j in i..5 {
                                        mat[m][j] -= f * mat[i][j];
                                    }
                                }
                            }
                        }
                        let items: Vec<_> = keys
                            .iter()
                            .enumerate()
                            .map(|(j, &r)| (labels[&r][&k], (y[r] - mat[j][4]).round() as i64))
                            .collect();
                        let result = compare(&items);
                        for j in 0..3 {
                            tally[j] += result[j];
                            total[j] += result[j];
                        }
                    }
                }
            }
        }
        println!("joint class {k}: {tally:?}");
    }
    println!("joint holdout: {total:?}");
}
fn compare(items: &[(i64, i64)]) -> [usize; 3] {
    let mut tally = [0; 3];
    for i in 0..items.len() {
        for j in i + 1..items.len() {
            for k in j + 1..items.len() {
                for l in k + 1..items.len() {
                    for [b, c, d] in [[j, k, l], [k, j, l], [l, j, k]] {
                        let diff = |f: fn((i64, i64)) -> i64| {
                            f(items[i]) + f(items[b]) - f(items[c]) - f(items[d])
                        };
                        let real = diff(|v| v.0);
                        if real != 0 {
                            let z = real * diff(|v| v.1);
                            tally[if z > 0 {
                                0
                            } else if z < 0 {
                                1
                            } else {
                                2
                            }] += 1;
                        }
                    }
                }
            }
        }
    }
    tally
}
fn specialize(c: &Value, v: &mut Vec<f64>) {
    let cls = c["clsId"].as_u64().unwrap();
    let t = format!("{} {}", c["text"], c["evoText"]);
    let has = |s: &str| t.contains(s);
    let cost = c["cost"].as_u64().unwrap();
    let body = c["type"] == "minion";
    let immediate = has("突进")
        || has("疾驰")
        || has("召唤")
        || has("伤害")
        || has("破坏该")
        || has("使其消失");
    let sustain = has("回复") || has("抽取") || has("加入手牌");
    let requires =
        has("证据") || has("协作") || has("护符") || has("被破坏") || has("X") || has("若");
    let mut bits = vec![
        cls == 2 && has("爆能强化") && body,
        cls == 2 && body && (has("疾驰") || has("突进") || has("召唤")),
        cls == 2 && !body && requires,
        cls == 6 && has("使其消失"),
        cls == 6 && !body && !immediate,
        cls == 6 && body && (has("所有随从") || has("守护")),
        cls == 5 && has("证据") && !body,
        cls == 5 && body && cost >= 5 && (has("召唤") || has("加入手牌")),
        cls == 5 && (has("自残") || has("对自己的主战者") || has("舍弃")),
        cls == 5 && has("所有随从") && !has("X"),
        cls == 5 && requires && !immediate && !sustain,
    ];
    if std::env::args().nth(2).as_deref()!=Some("nightmare") {
        bits.truncate(7);
        bits.extend([
            cls==5 && immediate && (has("腐臭的僵尸") || has("怨灵") || has("所有随从")),
            cls==5 && sustain && cost>=4,
            cost>=4 && body && immediate && !requires,
            requires && !immediate && !sustain,
        ]);
    }
    v.extend(bits.into_iter().map(|b| if b { 2. } else { 0. }));
}
fn main() {
    let all: Vec<Value> =
        serde_json::from_str(&fs::read_to_string("data/cards/sv-cards.json").unwrap()).unwrap();
    let focus = std::env::args().nth(1);
    let mut pool: Vec<Value> = serde_json::from_str(&fs::read_to_string(FILE).unwrap()).unwrap();
    let x: Vec<_> = pool
        .iter()
        .map(|p| {
            let c = all.iter().find(|c| c["id"] == p["id"]).unwrap();
            let mut v = features(c);
            if focus.is_some() {
                specialize(c, &mut v);
            }
            v
        })
        .collect();
    let mut labels: BTreeMap<usize, BTreeMap<usize, i64>> = BTreeMap::new();
    let csv = fs::read_to_string("docs/全明星双选评分对照-20261214.csv").unwrap();
    for line in csv.lines().skip(1) {
        let f: Vec<_> = line.split(',').collect();
        let k = [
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
        .position(|s| *s == f[0])
        .unwrap();
        let i = pool.iter().position(|c| c["id"] == f[1]).unwrap();
        assert!(pool[i]["cls"] == 0 || pool[i]["cls"] == k);
        assert!(labels
            .entry(i)
            .or_default()
            .insert(k, f[5].parse().unwrap())
            .is_none());
    }
    assert_eq!(labels.len(), 121);
    let rows: Vec<_> = labels
        .iter()
        .map(|(&i, v)| (i, *v.values().next().unwrap() as f64))
        .collect();
    let w = fit(&rows, &x, None);
    let mut groups = vec![vec![]; 8];
    for (&i, v) in &labels {
        let p = predict(&x[i], &fit(&rows, &x, Some(i)));
        for (&k, &actual) in v {
            groups[k].push((actual, p));
        }
    }
    let mut total = [0; 3];
    for g in &groups[1..] {
        let a = compare(g);
        println!("{a:?}");
        for i in 0..3 {
            total[i] += a[i];
        }
    }
    println!("held out by card ID (correct, reversed, tied): {total:?}");
    joint_test(&rows, &x, &labels, &w);
    if let Some(path) = focus {
        let mut out = json!({});
        for k in 1..=7 {
            let mut profile = json!({});
            for (i, p) in pool.iter().enumerate() {
                if p["cls"] != 0 && p["cls"] != k {
                    continue;
                }
                let score = if p["cls"] == 0 {
                    p["classScores"][k - 1].clone()
                } else if matches!(k, 2 | 5 | 6) && !labels.contains_key(&i) {
                    json!(predict(&x[i], &w).clamp(31, 69))
                } else {
                    p["score"].clone()
                };
                profile[p["id"].as_str().unwrap()] = score;
            }
            out[k.to_string()] = profile;
        }
        fs::write(path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
        return;
    }
    let mut lines = vec![];
    for (i, c) in pool.iter_mut().enumerate() {
        let label = labels.get(&i);
        let class = c["cls"].as_u64().unwrap() as usize;
        let id = c["id"].as_str().unwrap();
        let base = predict(&x[i], &w);
        // Complete bottom lists and complete top lists bound the undisclosed middle.
        let estimate = match id {
            "10844120" | "10434120" => base.max(70),
            _ if class == 0 => base.clamp(43, 57),
            _ => base.clamp(31, if matches!(class, 3 | 4) { 90 } else { 69 }),
        };
        let score = label.map_or(estimate, |m| *m.values().next().unwrap());
        if class == 0 {
            let mut scores = [score; 7];
            for k in 1..=7 {
                scores[k - 1] =
                    label
                        .and_then(|m| m.get(&k))
                        .copied()
                        .unwrap_or_else(|| match id {
                            "10504110" => score.min(30),
                            "10804110" => score,
                            _ => score.clamp(31, 69),
                        });
            }
            c["classScores"] = json!(scores);
        }
        c["score"] = json!(score);
        lines.push(c.to_string());
    }
    let output = format!("[\n{}\n]\n", lines.join(",\n"));
    if fs::read_to_string(FILE).unwrap() != output {
        fs::write(FILE, output).unwrap();
    }
}
