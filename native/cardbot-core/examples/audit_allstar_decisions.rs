//! Replay archived actions, rejecting drift before testing alternate legal actions.
use cardbot_core::{
    core::{legality::enumerate_actions, registry::CardRegistry, ruleset::Ruleset, state::Action},
    decide::search::score_candidates,
    sim::{
        batch::parse_seat,
        decider::{end_turn_action, CompiledDecider, DeciderSpec, RustDecider},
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
fn matches_state(g: &MockGame, b: &Value) -> bool {
    for (k, j) in ["actor", "foe"].iter().enumerate() {
        let p = &g.sides[k];
        let v = &b[j];
        if v["hp"] != p.health
            || v["pp"] != p.resource
            || v["ep"] != p.ep_remaining
            || v["sep"] != p.sep_remaining
            || v["deckCount"] != g.piles[k].len()
            || v["handCount"] != g.hands[k].len()
        {
            return false;
        }
        for (zone, units) in [("board", &p.board), ("amulets", &p.amulets)] {
            if v[zone].as_array().unwrap().len() != units.len() {
                return false;
            }
            for (i, u) in units.iter().enumerate() {
                if v[zone][i]
                    != json!([
                        u.name.as_ref(),
                        u.uid.as_ref(),
                        u.attack,
                        u.health,
                        u.max_health,
                        u.grants,
                        u.can_attack,
                        u.attacks_left,
                        u.evolved,
                        u.super_evolved,
                        u.countdown
                    ])
                {
                    return false;
                }
            }
        }
        if v["emblems"]
            != json!(p
                .emblems
                .iter()
                .map(|e| e.name.as_str())
                .collect::<Vec<_>>())
        {
            return false;
        }
    }
    b["hand"]
        == json!(g.hands[0]
            .iter()
            .map(|h| json!([h.name.as_ref(), h.cost, h.attack, h.health]))
            .collect::<Vec<_>>())
}
fn finish(
    mut g: MockGame,
    cfg: &CompiledDecider,
    rs: &Ruleset,
    reg: &CardRegistry,
    plan: bool,
) -> String {
    let mut opp = RustDecider::new(cfg);
    for _ in 0..300 {
        if let Some(o) = &g.over {
            return o.winner.clone();
        }
        let st = g.project_state(Side::Me, rs);
        let (a, s) = score_candidates(&st, rs, reg, false, &cfg.eval_opts, plan);
        if a.is_empty()
            || !g
                .do_me_action(
                    &a[cardbot_core::decide::search::argmax_index(&s)],
                    Some(&mut opp),
                    rs,
                    reg,
                )
                .ok
        {
            return "invalid".into();
        }
    }
    "timeout".into()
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
    let cfg = CompiledDecider::from_spec(
        &DeciderSpec {
            arm: "heurTuned".into(),
            ..Default::default()
        },
        &Default::default(),
    )
    .unwrap();
    let data = fs::read_to_string(format!("{root}/audit-input.jsonl")).unwrap();
    let out:Vec<_>=data.par_lines().map(|line|{
  let r:Value=serde_json::from_str(line).unwrap();
  let mut bot=RustDecider::new(&cfg);
  let mut g=MockGame::new_with_both_mulligans(&serde_json::from_value(r["mine"].clone()).unwrap(),&serde_json::from_value(r["enemy"].clone()).unwrap(),r["seed"].as_u64().unwrap() as u32+2,parse_seat(r["seat"].as_str().unwrap()),45,None,None,Some(&mut bot),&rs,&reg);
  let mut report=json!({"seed":r["seed"],"seat":r["seat"],"class":r["cls"],"targets":r["targets"],"checks":{}});
  for (n,raw) in r["actions"].as_array().unwrap().iter().enumerate(){
   if g.is_over(){break}
   let mut a:Action=serde_json::from_value(raw.clone()).unwrap();
   if let Some(i)=a.hand_index{if let Some(h)=g.hands[0].get(i){a.card_id=Some(h.card_id.clone());a.card_id_num=h.cid_num();a.card_idx=h.card_idx;}}
   let key=n.to_string();
   if matches!(r["states"].get(&key),Some(b) if matches_state(&g,b)){
    let st=g.project_state(Side::Me,&rs);
    let (acts,scores)=score_candidates(&st,&rs,&reg,false,&cfg.eval_opts,false);
    let mut alt=Value::Null;
    let mut outcome=String::new();
    let mut actual_loss=false;
    let mut threat=Value::Null;
    if r["targets"]["risk"]==n {
     let mut end=g.clone();
     end.do_me_action(&end_turn_action(),Some(&mut RustDecider::new(&cfg)),&rs,&reg);
     actual_loss=end.over.is_some_and(|o|o.winner=="opponent");
     if actual_loss{
      // Compare a policy selected from the visible state alone, without screening its outcome.
      let (options,values)=score_candidates(&st,&rs,&reg,true,&cfg.eval_opts,true);
      let choice=&options[cardbot_core::decide::search::argmax_index(&values)];
      if choice.action_type!="END_TURN"{
       let mut branch=g.clone();
       if branch.apply_to_side(Side::Me,choice,&rs,&reg).ok{
        if !branch.is_over(){branch.do_me_action(&end_turn_action(),Some(&mut RustDecider::new(&cfg)),&rs,&reg);}
        threat=json!({"action":choice,"survived":!branch.is_over() || branch.over.as_ref().is_some_and(|o|o.winner=="me"),"result":finish(branch,&cfg,&rs,&reg,false)});
       }
      }
      for act in acts.iter().filter(|a|a.action_type!="END_TURN"){
       let mut branch=g.clone();
       if !branch.apply_to_side(Side::Me,act,&rs,&reg).ok {continue}
       if !branch.is_over(){branch.do_me_action(&end_turn_action(),Some(&mut RustDecider::new(&cfg)),&rs,&reg);}
       if !branch.is_over()||branch.over.as_ref().is_some_and(|o|o.winner=="me"){
        alt=json!(act);
        outcome=finish(branch,&cfg,&rs,&reg,false);
        break
       }
      }
     }
    }
    let lethal=if r["targets"]["faceSum"]==n||r["targets"]["one"]==n{face(&g,&rs,&reg,&mut 200)}else{None};
    let mut original=String::new();
    let mut planned=String::new();
    if lethal.is_some() {
        original=finish(g.clone(),&cfg,&rs,&reg,false);
        planned=finish(g.clone(),&cfg,&rs,&reg,true);
    }
    let best=cardbot_core::decide::search::argmax_index(&scores);
    let direct:Vec<_>=acts.iter().zip(&scores).filter(|(a,_)|a.target_kind.as_deref()==Some("LEADER")).map(|(a,s)|json!([a,s])).collect();
    report["checks"][key]=json!({"turn":g.turn_by_side[0],"chosen":raw,"best":acts[best],"score":scores[best],"face":direct,"lethal":lethal,"endLoss":actual_loss,"survive":alt,"outcome":outcome,"original":original,"planned":planned,"threat":threat});
   }
   if !g.do_me_action(&a,Some(&mut bot),&rs,&reg).ok{break}
  }
  report.to_string()
 }).collect();
    fs::write(format!("{root}/audit-replay.jsonl"), out.join("\n")).unwrap();
}
