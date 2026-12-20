//! Time four fresh, uncached decisions on identical real turn starts.
//! Run inside the exported season with config.json and benchmark request paths.
use cardbot_core::{
    core::{registry::CardRegistry, ruleset::Ruleset},
    decide::phi_learned::PhiModel,
    sim::{
        batch::{parse_seat, EvalMatchesBatchRequest},
        decider::{CompiledDecider, RustDecider},
        mock_game::{MockGame, Side},
    },
};
use std::{collections::HashMap, fs, path::Path, sync::Arc, time::Instant};
fn main() {
    let paths: Vec<_> = std::env::args().skip(1).collect();
    let cfg: serde_json::Value = serde_json::from_slice(&fs::read(&paths[0]).unwrap()).unwrap();
    let req: EvalMatchesBatchRequest =
        serde_json::from_slice(&fs::read(&paths[1]).unwrap()).unwrap();
    let reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )
    .unwrap();
    let rules = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json")).unwrap();
    let mut models = HashMap::new();
    for (key, path) in cfg["models"].as_object().unwrap() {
        let s = fs::read_to_string(path.as_str().unwrap()).unwrap();
        models.insert(key.clone(), Arc::new(PhiModel::load_from_str(&s).unwrap()));
    }
    let live = CompiledDecider::from_spec(&req.my_decider, &models).unwrap();
    let mut arms = vec![live.clone()];
    for key in ["plain", "film", "film.experts"] {
        let mut spec = req.my_decider.clone();
        spec.model_key = Some(key.into());
        arms.push(CompiledDecider::from_spec(&spec, &models).unwrap());
    }
    for arm in &mut arms {
        arm.te_opts.node_cap = 6000;
    }
    let mut rows = vec![];
    for t in &req.tasks {
        let i = t.opp_index;
        let opp = CompiledDecider::from_spec(&req.opp_deciders[i], &models).unwrap();
        let mut od = RustDecider::new(&opp);
        let mut me = RustDecider::new(&live);
        let mut game = MockGame::new_with_both_mulligans(
            &req.my_deck,
            &req.opp_decks[i],
            t.seed,
            parse_seat(&t.seat),
            45,
            req.mulligan.as_ref(),
            req.opp_mulligans.as_ref().unwrap()[i].as_ref(),
            Some(&mut od),
            &rules,
            &reg,
        );
        for turn in 1..=9 {
            if game.is_over() {
                break;
            }
            for step in 0..30 {
                let st = game.project_state(Side::Me, &rules);
                if step == 0 && turn >= 3 {
                    let mut times = [0u64; 4];
                    for j in 0..4 {
                        let k = (rows.len() + j) % 4;
                        let mut dec = RustDecider::new(&arms[k]);
                        let now = Instant::now();
                        let a = dec.decide(&st, &rules, &reg);
                        times[k] = now.elapsed().as_nanos() as u64;
                        std::hint::black_box(a);
                    }
                    rows.push((i, turn, times));
                }
                let a = me.decide(&st, &rules, &reg);
                assert!(game.do_me_action(&a, Some(&mut od), &rules, &reg).ok);
                if game.is_over() || a.action_type == "END_TURN" {
                    break;
                }
            }
        }
    }
    println!("{}", serde_json::to_string(&rows).unwrap());
}
