//! Stream paired-seat All-Star games to the training driver, one JSON object per line.
use cardbot_core::{
    allstar,
    core::{registry::CardRegistry, ruleset::Ruleset},
    sim::{
        batch::{run_eval_matches_batch, EvalMatchesBatchRequest},
        rng::LcgRng,
    },
};
use rayon::prelude::*;
use serde_json::{json, Value};
use std::{env, fs, path::Path};
fn draft(class: usize, seed: u32, scores: &Value) -> Value {
    let req = json!({"class":class,"seed":seed,"scores":scores});
    serde_json::from_str(&allstar::draft(req.to_string()).unwrap()).unwrap()
}
fn read(file: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
}
fn main() {
    let args: Vec<_> = env::args().collect();
    let profiles = read(&args[1]);
    let count: usize = args[2].parse().unwrap();
    let offset: u32 = args[3].parse().unwrap();
    let training = args.len() == 4;
    let candidate = if training {
        Value::Null
    } else {
        read(&args[4])
    };
    let rules = Ruleset::load_from_path(Path::new("data/rulesets/svwb.json")).unwrap();
    let mut reg = CardRegistry::load_from_paths(
        Path::new("data/cards/sv-cards.json"),
        Path::new("data/emblems.json"),
    )
    .unwrap();
    reg.compile_fast_batches(&rules);
    let bot = json!({"arm":"heurTuned"});
    for chunk in (0..count * 21).step_by(42) {
        let lines:Vec<_>=(chunk..(chunk+42).min(count*21)).into_par_iter().map(|n|{
 let class=[2,6,5][n%3];
 let opp=1+n/3%7;
 let seed=offset+n as u32*7;
 let key=class.to_string();
 let mut scores=profiles[&key].clone();
 let explore=training && n/21%2==1;
 if explore {
  let mut rng=LcgRng::new(seed+3);
  for x in scores.as_object_mut().unwrap().values_mut(){
    *x=json!(x.as_f64().unwrap()+(rng.next_f64()*40.-20.).round());
  }
 }
 let opponent=draft(opp,seed+1,&profiles[opp.to_string()]);
 let mut records=vec![];
 for arm in 0..if training{1}else{2}{
 let mine=draft(class,seed,if arm==0{&scores}else{&candidate[&key]});
 let req:EvalMatchesBatchRequest=serde_json::from_value(json!({
 "myDeck":mine["deck"],"oppDecks":[opponent["deck"]],"myDecider":bot,"oppDeciders":[bot],
 "captureDecisions":true,"tasks":[{"gameIdx":0,"oppIndex":0,"seed":seed+2,"seat":"first"},{"gameIdx":1,"oppIndex":0,"seed":seed+2,"seat":"second"}]
 })).unwrap();
 let matches=run_eval_matches_batch(&req,&rules,&reg,&Default::default()).unwrap();
 records.push(json!({"arm":arm,"draft":mine,"games":matches}));
 }
 json!({"seed":seed,"class":class,"opp":opp,"explore":explore,"opponent":opponent,"records":records}).to_string()
 }).collect();
        for line in lines {
            println!("{line}");
        }
    }
}
