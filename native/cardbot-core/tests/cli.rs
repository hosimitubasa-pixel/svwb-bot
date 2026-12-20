use std::io::Write;
use std::process::{Command, Stdio};

fn invoke(command: &str, request: &[u8]) -> std::process::Output {
  let mut child = Command::new(env!("CARGO_BIN_EXE_cardbot-core"))
    .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
    .arg(command)
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
  child.stdin.take().unwrap().write_all(request).unwrap();
  child.wait_with_output().unwrap()
}

#[test]
fn standalone_actions() {
  let output = invoke("enumerate_actions_batch", br#"{"states":[{}]}"#);
  assert!(
    output.status.success(),
    "{}",
    String::from_utf8_lossy(&output.stderr)
  );
  let response: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
  assert_eq!(response["results"][0]["actions"][0]["type"], "END_TURN");
}

#[test]
fn malformed_request_fails() {
  let output = invoke("enumerate_actions_batch", b"{");
  assert!(!output.status.success());
  assert!(output.stdout.is_empty());
  assert!(String::from_utf8_lossy(&output.stderr).contains("enumerateActionsBatch"));
}

fn call(command: &str, request: serde_json::Value) -> serde_json::Value {
  let output = invoke(command, request.to_string().as_bytes());
  assert!(
    output.status.success(),
    "{}",
    String::from_utf8_lossy(&output.stderr)
  );
  serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn decision_arms_and_validation() {
  use serde_json::json;
  for arm in ["heur", "heurTuned", "r12mix", "te"] {
    let action = call("decide_action", json!({"state":{}, "decider":{"arm":arm}}));
    assert_eq!(action["type"], "END_TURN");
    assert_eq!(
      call("check_action", json!({"state":{},"action":action}))["ok"],
      true
    );
  }
  assert_eq!(
    call("check_action", json!({"state":{},"action":null}))["reason"],
    "malformed"
  );
  assert_eq!(
    call(
      "check_action",
      json!({"state":{},"action":{"type":"ATTACK","attackerIndex":2}})
    )["reason"],
    "illegal_stale_state"
  );
  assert!(!invoke(
    "decide_action",
    br#"{"state":{},"decider":{"arm":"unknown"}}"#
  )
  .status
  .success());
}

#[test]
fn candidates_keep_end_turn_and_simulate_play() {
  use serde_json::json;
  let state = json!({"me":{"health":20,"resource":5,"maxResource":5,
    "hand":[{"cardId":"10141120","type":"follower","cost":2,"attack":3,"health":3}]},
    "opponent":{"health":20}});
  let ranked = call("rank_candidates", json!({"state":state,"limit":1}));
  assert_eq!(ranked[0]["action"]["type"], "END_TURN");
  let all = call("rank_candidates", json!({"state":state}));
  let play = all
    .as_array()
    .unwrap()
    .iter()
    .find(|c| c["action"]["type"] == "PLAY_CARD")
    .unwrap();
  assert_eq!(play["next"]["me"]["resource"], 3);
  assert_eq!(play["next"]["me"]["hand"], json!([]));
}

#[test]
fn comparison_pairs_by_game_and_weights_by_opponent() {
  use serde_json::json;
  let result = call(
    "compare_evaluations",
    json!({
      "weights":[1,3],"delta":0.25,
      "candidate":[{"gameIdx":1,"winner":"me"},{"gameIdx":2,"winner":"opponent"},
        {"gameIdx":3,"oppIndex":1,"winner":"me"},{"gameIdx":4,"winner":"me"}],
      "baseline":[{"gameIdx":3,"winner":null},{"gameIdx":2,"winner":"me"},{"gameIdx":1,"winner":"opponent"}]
    }),
  );
  assert_eq!(
    result,
    json!({"pairs":3,"pairedDiff":0.375,"pairedSe":0.25,"tStat":1.5,"compDiff":0.25})
  );
}
