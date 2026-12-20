use super::{apply_twopick_mulligan, twopick_mulligan, TwoPickEvaluator};
use crate::core::{
    registry::CardRegistry,
    ruleset::Ruleset,
    state::{Action, GameState, Seat},
    turn_engine::DeckSpec,
    turn_engine::{Side, TurnEngine},
};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Outcome {
    Win,
    Loss,
    Draw,
    ActionError,
    StepLimit,
    TurnLimit,
    Unfinished,
}
pub type Pair = [Outcome; 2];

fn classify(winner: Option<(&str, &str)>, steps: usize) -> Outcome {
    match winner {
        Some(("me", _)) => Outcome::Win,
        Some(("opponent", _)) => Outcome::Loss,
        Some(("draw", "max_turns_reached")) => Outcome::TurnLimit,
        Some(("draw", _)) => Outcome::Draw,
        None if steps >= 400 => Outcome::StepLimit,
        _ => Outcome::Unfinished,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn play(
    me: &DeckSpec,
    opp: &DeckSpec,
    ids: [&[String]; 2],
    seed: u32,
    seat: Seat,
    eval: &TwoPickEvaluator,
    rs: &Ruleset,
    reg: &CardRegistry,
    mut decide: impl FnMut(Side, &GameState) -> Action,
) -> Outcome {
    let mut g = TurnEngine::deal_opening(me, opp, seed, seat, 45, rs, reg);
    for i in 0..2 {
        let mask = twopick_mulligan(&g.hands[i], g.seat[i], ids[i], eval);
        apply_twopick_mulligan(&mut g, i, &mask, seed as u64 + 7 * i as u64, rs, reg);
    }
    g.begin_turn(
        if seat == Seat::First {
            Side::Me
        } else {
            Side::Opponent
        },
        rs,
        reg,
    );
    // Drive both sides explicitly. Automatic opponent turns can mask rejected moves.
    let mut steps = 0;
    while !g.is_over() && steps < 400 {
        if g.turn_by_side.iter().any(|&t| t > g.max_turns) {
            return Outcome::TurnLimit;
        }
        let side = g.active_player;
        let act = decide(side, &g.project_state(side, rs));
        let result = g.replay_action(side, &act, rs, reg);
        if !result.ok {
            eprintln!(
                "seed={seed} seat={seat:?} side={side:?} step={steps} error={:?} action={act:?}",
                result.note
            );
            return Outcome::ActionError;
        }
        steps += 1;
    }
    classify(
        g.over
            .as_ref()
            .map(|o| (o.winner.as_str(), o.reason.as_str())),
        steps,
    )
}

pub fn score(pair: &Pair) -> Option<f64> {
    let mut sum = 0.;
    for o in pair {
        sum += match o {
            Outcome::Win => 1.,
            Outcome::Loss => 0.,
            Outcome::Draw => 0.5,
            _ => return None,
        };
    }
    Some(sum / 2.)
}

pub fn valid_indices(arms: &[&[Pair]]) -> Result<Vec<usize>, String> {
    let n = arms.first().ok_or("no arms")?.len();
    if arms.iter().any(|a| a.len() != n) {
        return Err("mismatched pair counts".into());
    }
    let valid: Vec<_> = (0..n)
        .filter(|&i| arms.iter().all(|a| score(&a[i]).is_some()))
        .collect();
    println!("valid_pairs={}/{}", valid.len(), n);
    if valid.len() < 2 {
        return Err("fewer than two common valid pairs for CI".into());
    }
    Ok(valid)
}

pub fn report(name: &str, pairs: &[Pair], first_seed: u32) {
    use Outcome::*;
    let count = |v| pairs.iter().flatten().filter(|&&o| o == v).count();
    for (i, p) in pairs.iter().enumerate() {
        if score(p).is_none() {
            eprintln!("{name} seed={} [first,second]={p:?}", first_seed + i as u32);
        }
    }
    println!("{name} raw wins={} losses={} draws={} action_errors={} forced_end_turns=0 step_limit_exceeded={} turn_limit_exceeded={} unfinished_games={}",count(Win),count(Loss),count(Draw),count(ActionError),count(StepLimit),count(TurnLimit),count(Unfinished));
}

#[cfg(test)]
mod tests {
    use super::*;
    use Outcome::*;
    #[test]
    fn invalid_games_never_score_as_draws() {
        assert_eq!(classify(Some(("draw", "both_dead")), 400), Draw);
        assert_eq!(classify(Some(("draw", "max_turns_reached")), 45), TurnLimit);
        assert_eq!(classify(None, 400), StepLimit);
        assert_eq!(classify(Some(("unknown", "")), 1), Unfinished);
        assert_eq!(score(&[Win, Draw]), Some(0.75));
        for o in [StepLimit, TurnLimit, ActionError, Unfinished] {
            assert_eq!(score(&[Win, o]), None);
        }
    }
    #[test]
    fn common_pairs_exclude_failures_on_either_side() {
        let a = [[Win, Loss], [Draw, Win], [ActionError, Win], [Loss, Loss]];
        let b = [[Win, Draw], [Loss, StepLimit], [Win, Win], [Win, Loss]];
        assert_eq!(valid_indices(&[&a, &b]).unwrap(), vec![0, 3]);
        assert!(valid_indices(&[&a[..3], &b[..3]]).is_err());
    }
}
