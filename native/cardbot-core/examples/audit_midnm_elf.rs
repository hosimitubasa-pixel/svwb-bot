//! Replay archived actions, rejecting drift before testing alternate legal actions.
use cardbot_core::{
    core::{legality::enumerate_actions, registry::CardRegistry, ruleset::Ruleset, state::Action},
    sim::{
        batch::parse_seat,
        decider::{CompiledDecider, RustDecider},
        mock_game::{MockGame, Side},
    },
};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::{fs, path::Path};
fn face(g: &MockGame, rs: &Ruleset, reg: &CardRegistry, limit: &mut usize) -> Option<Vec<String>> {
    if let Some(o) = &g.over {
        return (o.winner == "me").then(Vec::new);
    }
    if *limit == 0 {
        return None;
    }
    *limit -= 1;
    let st = g.project_state(Side::Me, rs);
    for a in enumerate_actions(&st, rs, reg)
        .into_iter()
        .filter(|a| a.action_type == "ATTACK" && a.target_kind.as_deref() == Some("LEADER"))
    {
        let u = &g.sides[0].board[a.attacker_index.unwrap()];
        let mut next = g.clone();
        if next.apply_to_side(Side::Me, &a, rs, reg).ok {
            if let Some(mut seq) = face(&next, rs, reg, limit) {
                seq.insert(0, format!("{}({})", u.name, u.attack));
                return Some(seq);
            }
        }
    }
    None
}
fn main() {
    let root = std::env::args().nth(1).unwrap();
    let rs = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json")).unwrap();
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )
    .unwrap();
    reg.compile_fast_batches(&rs);
    use cardbot_core::decide::phi_learned::PhiModel;
    use std::{collections::HashMap, sync::Arc};
    let config: Value =
        serde_json::from_slice(&fs::read(format!("{root}/config.txt")).unwrap()).unwrap();
    let mut models = HashMap::new();
    let cfg: Vec<_> = config
        .as_array()
        .unwrap()
        .iter()
        .map(|x| {
            if let Some(k) = x[2]["modelKey"].as_str() {
                models.entry(k.to_string()).or_insert_with(|| {
                    Arc::new(
                        PhiModel::load_from_path(Path::new(k.split('|').next().unwrap())).unwrap(),
                    )
                });
            }
            CompiledDecider::from_spec(&serde_json::from_value(x[2].clone()).unwrap(), &models)
                .unwrap()
        })
        .collect();
    let check = std::env::args().nth(2).as_deref() == Some("--check");
    let prior: Vec<Value> = if check {
        serde_json::from_slice(&fs::read(format!("{root}/audit.txt")).unwrap()).unwrap()
    } else {
        vec![]
    };
    let results: Vec<_> = (0..400usize)
        .into_par_iter()
        .filter(|&n| !check || prior[n][4][0].is_array())
        .map(|n| {
            let i = config
                .as_array()
                .unwrap()
                .iter()
                .position(|x| x[0]["name"] == "中速梦魇2")
                .unwrap();
            let file = n.to_string();
            let r: Value =
                serde_json::from_slice(&fs::read(format!("{root}/{file}.json")).unwrap()).unwrap();
            let j = r["oppIndex"].as_u64().unwrap() as usize;
            let mut opp = RustDecider::new(&cfg[j]);
            let mut g = MockGame::new_with_both_mulligans(
                &serde_json::from_value(config[i][0].clone()).unwrap(),
                &serde_json::from_value(config[j][0].clone()).unwrap(),
                r["seed"].as_u64().unwrap() as u32,
                parse_seat(r["seat"].as_str().unwrap()),
                45,
                Some(&serde_json::from_value(config[i][1].clone()).unwrap()),
                Some(&serde_json::from_value(config[j][1].clone()).unwrap()),
                Some(&mut opp),
                &rs,
                &reg,
            );
            // Keep the archived opponent policy fixed when the search changes.
            let mut recorded = r["decisions"]
                .as_array()
                .unwrap()
                .iter()
                .skip_while(|d| d["side"] != "me")
                .filter(|d| d["side"] == "opponent");
            let mut stats = vec![];
            let mut lethal = Value::Null;
            let mut saves = vec![];
            let ds: Vec<_> = r["decisions"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|d| d["side"] == "me")
                .collect();
            for (idx, d) in ds.iter().enumerate() {
                if g.is_over()
                    || d["before"]["actor"]["hp"] != g.sides[0].health
                    || d["before"]["foe"]["hp"] != g.sides[1].health
                    || d["before"]["actor"]["pp"] != g.sides[0].resource
                    || d["before"]["hand"]
                        != json!(g.hands[0]
                            .iter()
                            .map(|h| json!([h.card_id.as_ref(), h.cost, h.attack, h.health]))
                            .collect::<Vec<_>>())
                {
                    return json!([
                        file,
                        "drift",
                        idx,
                        g.sides[0].health,
                        g.sides[1].health,
                        g.sides[0].resource,
                        g.hands[0].iter().map(|c| c.cid_num()).collect::<Vec<_>>()
                    ]);
                }
                let mut a: Action = serde_json::from_value(d["chosen"].clone()).unwrap();
                if let Some(h) = a.hand_index.map(|k| &g.hands[0][k]) {
                    a.card_id = Some(h.card_id.clone());
                    a.card_id_num = h.cid_num();
                    a.card_idx = h.card_idx;
                }
                stats.push(json!([
                    g.sides[0].counters.get("shadow"),
                    g.sides[1].counters.get("anaEmblems")
                ]));
                if check && prior[n][4][0][0] == idx {
                    let st = g.project_state(Side::Me, &rs);
                    let c = &cfg[i];
                    let te = cardbot_core::decide::turn_ends::enumerate_turn_ends(
                        &st,
                        &rs,
                        &reg,
                        &c.eval_opts,
                        c.model.as_deref(),
                        c.lambda,
                        &c.te_config,
                        &c.te_opts,
                        None,
                    );
                    let mut pred = st.clone();
                    let mut steps = vec![];
                    for raw in std::iter::once(&prior[n][4][0][1])
                        .chain(prior[n][4][0][3].as_array().unwrap())
                    {
                        if raw["type"] == "END_TURN" {
                            break;
                        }
                        let acts = enumerate_actions(&g.project_state(Side::Me, &rs), &rs, &reg);
                        let Some(b) = acts.iter().find(|x| json!(x) == *raw) else {
                            return json!([file, "action drift", idx]);
                        };
                        let simulated = enumerate_actions(&pred, &rs, &reg);
                        let m = simulated.iter().find(|x| json!(x) == *raw);
                        if let Some(a) = m {
                            pred = cardbot_core::core::legality::apply_action_locally(
                                &pred, a, &rs, &reg,
                            );
                        }
                        assert!(g.apply_to_side(Side::Me, b, &rs, &reg).ok);
                        steps.push(json!([
                            raw,
                            m.is_some(),
                            pred.opponent.health,
                            g.sides[1].health,
                            pred.me.counters.get("shadow"),
                            g.sides[0].counters.get("shadow")
                        ]));
                    }
                    return json!([n, te.exact, te.nodes, te.value, te.moves, steps]);
                }
                if !check && r["winner"] == "opponent" {
                    let acts = enumerate_actions(&g.project_state(Side::Me, &rs), &rs, &reg);
                    if lethal.is_null() {
                        for b in acts.iter().filter(|b| b.action_type != "END_TURN") {
                            let mut alt = g.clone();
                            if alt.apply_to_side(Side::Me, b, &rs, &reg).ok {
                                if let Some(f) = face(&alt, &rs, &reg, &mut 32) {
                                    let st = g.project_state(Side::Me, &rs);
                                    let c = &cfg[i];
                                    let te = cardbot_core::decide::turn_ends::enumerate_turn_ends(
                                        &st,
                                        &rs,
                                        &reg,
                                        &c.eval_opts,
                                        c.model.as_deref(),
                                        c.lambda,
                                        &c.te_config,
                                        &c.te_opts,
                                        None,
                                    );
                                    let pred = cardbot_core::core::legality::apply_action_locally(
                                        &st, b, &rs, &reg,
                                    );
                                    lethal = json!([
                                        idx,
                                        b,
                                        f,
                                        te.exact,
                                        te.nodes,
                                        te.value,
                                        te.moves,
                                        pred.opponent.health,
                                        alt.sides[1].health,
                                        c.te_opts.per_first_cap
                                    ]);
                                    break;
                                }
                            }
                        }
                    }
                    if d["turn"] == ds.last().unwrap()["turn"]
                        && !saves.iter().any(|v: &Value| v[2] == "me")
                    {
                        for b in acts
                            .iter()
                            .filter(|b| {
                                b.action_type != "END_TURN"
                                    && json!(b) != d["chosen"]
                                    && (b.action_type != "PLAY_CARD"
                                        || b.board_index.unwrap_or(0) == 0
                                        || b.hand_index != a.hand_index)
                            })
                            .take(14)
                        {
                            let mut alt = g.clone();
                            if !alt.apply_to_side(Side::Me, b, &rs, &reg).ok {
                                continue;
                            }
                            let mut enemy = RustDecider::new(&cfg[j]);
                            let mut me = RustDecider::new(&cfg[i]);
                            let mut line = vec![];
                            for _ in 0..120 {
                                if alt.is_over() {
                                    break;
                                }
                                let act = me.decide(&alt.project_state(Side::Me, &rs), &rs, &reg);
                                if alt.turn_by_side[0] == g.turn_by_side[0] {
                                    line.push(act.clone());
                                }
                                if !alt.do_me_action(&act, Some(&mut enemy), &rs, &reg).ok {
                                    break;
                                }
                            }
                            if alt.over.is_some_and(|o| o.winner == "me") {
                                saves.push(json!([idx, b, "me", line]));
                                break;
                            }
                        }
                    }
                }
                if check {
                    if !g.replay_action(Side::Me, &a, &rs, &reg).ok {
                        return json!([file, "reject", idx]);
                    }
                    while g.active_player == Side::Opponent && !g.is_over() {
                        let Some(d) = recorded.next() else {
                            return json!([file, "missing", idx]);
                        };
                        let mut action: Action =
                            serde_json::from_value(d["chosen"].clone()).unwrap();
                        if let Some(h) = action.hand_index.and_then(|k| g.hands[1].get(k)) {
                            action.card_id = Some(h.card_id.clone());
                            action.card_id_num = h.cid_num();
                            action.card_idx = h.card_idx;
                        }
                        if !g.replay_action(Side::Opponent, &action, &rs, &reg).ok {
                            return json!([file, "opp reject", idx]);
                        }
                    }
                } else if !g.do_me_action(&a, Some(&mut opp), &rs, &reg).ok {
                    return json!([file, "reject", idx]);
                }
            }
            json!([file, g.over.map(|o| o.winner), stats, lethal, saves])
        })
        .collect();
    fs::write(
        format!(
            "{root}/{}.txt",
            if check { "check-shared" } else { "audit" }
        ),
        serde_json::to_string(&results).unwrap(),
    )
    .unwrap();
}
