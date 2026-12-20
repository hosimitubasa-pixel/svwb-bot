//! Replay archived actions, rejecting drift before testing alternate legal actions.
use cardbot_core::{
    core::{legality::enumerate_actions, registry::CardRegistry, ruleset::Ruleset, state::Action},
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, RustDecider},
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
    // --regress replays the saved missed-lethal positions without overwriting the baseline.
    let baseline: Option<Vec<Value>> = std::env::args()
        .nth(2)
        .filter(|arg| arg == "--regress")
        .map(|_| serde_json::from_slice(&fs::read(format!("{root}/audit.txt")).unwrap()).unwrap());
    let results: Vec<_> = (0..600usize)
        .into_par_iter()
        .filter(|&n| baseline.as_ref().is_none_or(|rows| rows[n][3].is_array()))
        .map(|n| {
            let i = 2 + n / 300;
            let file = format!("{}-{}", i, n % 300);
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
                    return json!([file, "drift", idx]);
                }
                if let Some(rows) = &baseline {
                    assert_eq!(rows[n][0], file);
                    if rows[n][3][0] == idx {
                        let mut bot = RustDecider::new(&cfg[i]);
                        let mut moves = vec![];
                        for _ in 0..30 {
                            let choice = bot.decide(&g.project_state(Side::Me, &rs), &rs, &reg);
                            if choice.action_type == "END_TURN"
                                || !g.apply_to_side(Side::Me, &choice, &rs, &reg).ok
                            {
                                break;
                            }
                            moves.push(choice);
                            if g.is_over() {
                                break;
                            }
                        }
                        return json!([file, g.over.map(|o| o.winner), idx, moves]);
                    }
                }
                let mut a: Action = serde_json::from_value(d["chosen"].clone()).unwrap();
                if let Some(h) = a.hand_index.map(|k| &g.hands[0][k]) {
                    a.card_id = Some(h.card_id.clone());
                    a.card_id_num = h.cid_num();
                    a.card_idx = h.card_idx;
                }
                let soil = cardbot_core::core::dynamic::earth_sigil_total(
                    &g.sides[0],
                    rs.earth_sigil_keyword(),
                );
                stats.push(soil);
                if r["winner"] == "opponent" {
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
                    if idx + 1 == ds.len() && a.action_type == "END_TURN" {
                        for b in acts.iter().filter(|b| b.action_type != "END_TURN") {
                            let mut alt = g.clone();
                            if !alt.apply_to_side(Side::Me, b, &rs, &reg).ok {
                                continue;
                            }
                            let mut enemy = RustDecider::new(&cfg[j]);
                            if !alt.is_over() {
                                alt.do_me_action(&end_turn_action(), Some(&mut enemy), &rs, &reg);
                            }
                            if !alt.is_over() || alt.over.as_ref().unwrap().winner == "me" {
                                let mut me = RustDecider::new(&cfg[i]);
                                for _ in 0..150 {
                                    if alt.is_over() {
                                        break;
                                    }
                                    let action =
                                        me.decide(&alt.project_state(Side::Me, &rs), &rs, &reg);
                                    if !alt.do_me_action(&action, Some(&mut enemy), &rs, &reg).ok {
                                        break;
                                    }
                                }
                                saves.push(json!([b, alt.over.map(|o| o.winner)]));
                            }
                        }
                    }
                }
                if baseline.is_some() {
                    if !g.replay_action(Side::Me, &a, &rs, &reg).ok {
                        return json!([file, "reject", idx]);
                    }
                    while g.active_player == Side::Opponent && !g.is_over() {
                        let d = recorded.next().unwrap();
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
    let name = if baseline.is_some() {
        "regression"
    } else {
        "audit"
    };
    fs::write(
        format!("{root}/{name}.txt"),
        serde_json::to_string(&results).unwrap(),
    )
    .unwrap();
    if baseline.is_some() {
        assert!(
            !results.is_empty() && results.iter().all(|r| r[1] == "me"),
            "See regression.txt for drift or failed lethal"
        );
    }
}
