//! Probability of damage beyond face attacks from units already on board.
//! No deck order, private hand or future actions are consulted at inference.
use super::search::public_evo_bonus;
use crate::core::{
    state::{ActivePlayer, GameState},
    states::is_active_guard,
};
use serde::Deserialize;
use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock},
};

#[derive(Deserialize)]
struct Deck {
    cls: String,
    prior: f64,
    cards: HashMap<u32, f64>,
    key: String,
}
#[derive(Deserialize)]
struct Table {
    decks: Vec<Deck>,
    table: HashMap<usize, Vec<u16>>,
}
fn table() -> &'static Table {
    static DATA: OnceLock<Table> = OnceLock::new();
    DATA.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../data/opp-burst-table.json"))
            .expect("invalid burst table")
    })
}

fn infer(cls: &str, observed: &[u32]) -> Vec<(usize, f64)> {
    let decks = &table().decks;
    let mut candidates: Vec<_> = decks
        .iter()
        .enumerate()
        .filter(|(_, d)| cls.is_empty() || d.cls == cls || cls.starts_with(&d.cls))
        .map(|(i, d)| (i, d.prior.max(1e-12).ln()))
        .collect();
    let mut seen = HashSet::new();
    for id in observed.iter().filter(|&&id| seen.insert(id)) {
        let df = candidates
            .iter()
            .filter(|(i, _)| decks[*i].cards.contains_key(id))
            .count();
        if df == 0 || df == candidates.len() {
            continue;
        }
        let idf = (candidates.len() as f64 / df as f64).ln();
        for (i, logp) in &mut candidates {
            *logp += idf * decks[*i].cards.get(id).copied().unwrap_or(0.05).ln();
        }
    }
    let max = candidates
        .iter()
        .map(|x| x.1)
        .fold(f64::NEG_INFINITY, f64::max);
    let mut sum = 0.;
    for (_, p) in &mut candidates {
        *p = (*p - max).exp();
        sum += *p;
    }
    for (_, p) in &mut candidates {
        *p /= sum;
    }
    candidates
}

// Most search leaves share exactly the same public history. Arc identity is safe
// here because holding the old Arc forces copy-on-write on the next observed play.
#[derive(Default)]
struct Cache {
    cls: String,
    ids: Option<Arc<Vec<u32>>>,
    posterior: Vec<(usize, f64)>,
    style: (f32,f32),
    cells: HashMap<usize, ([f32; 40], f32)>,
}
thread_local! {static CACHE:RefCell<Cache>=RefCell::new(Cache::default());}

fn style_for(posterior: &[(usize,f64)]) -> (f32,f32) {
    static STYLES: OnceLock<HashMap<String,[f64;2]>> = OnceLock::new();
    let styles = STYLES.get_or_init(|| serde_json::from_str(
        include_str!("../../../../data/opp-style.json")).expect("invalid style table"));
    let (mut a,mut s,mut mass)=(0.,0.,0.);
    for &(i,p) in posterior {
        if let Some(pair) = styles.get(&table().decks[i].key) {
            a+=p*pair[0];
            s+=p*pair[1];
            mass+=p;
        }
    }
    if mass==0. { return (0.5,0.5); }
    ((a/mass) as f32,(s/mass) as f32)
}

pub fn predict(state: &GameState) -> (f32,f32) {
    let (p,e,_,_)=predict_with_style(state);
    (p,e)
}

pub fn predict_with_style(state: &GameState) -> (f32,f32,f32,f32) {
    let opp = &state.opponent;
    if state.me.health <= 0 || opp.health <= 0 {
        return (0., 0., 0.5, 0.5);
    }
    let advance = i32::from(state.active_player != ActivePlayer::Opponent);
    let pp = (opp.max_resource + advance).clamp(0, 10) as usize;
    let guards = state
        .me
        .board
        .iter()
        .filter(|u| u.health > 0 && is_active_guard(u))
        .take(2)
        .count();
    let hand = ((opp.hand_count + advance).max(0) / 3).min(2) as usize;
    let context = ((pp * 2 + usize::from(public_evo_bonus(state) > 0)) * 3 + guards) * 3 + hand;
    CACHE.with(|slot| {
        let mut cache = slot.borrow_mut();
        let c = &mut *cache;
        let ids = &opp.cold.played_card_ids;
        if c.cls != opp.cold.hero_class.as_ref()
            || !c.ids.as_ref().is_some_and(|old| Arc::ptr_eq(old, ids))
        {
            c.cls = opp.cold.hero_class.to_string();
            c.ids = Some(ids.clone());
            c.posterior = infer(&c.cls, ids);
            c.style=style_for(&c.posterior);
            c.cells.clear();
        }
        let (tail, mean) = c.cells.entry(context).or_insert_with(|| {
            let mut tail = [0f32; 40];
            for &(i, w) in &c.posterior {
                if let Some(row) = table().table.get(&(i * 198 + context)) {
                    for (x, p) in tail.iter_mut().zip(row) {
                        *x += w as f32 * (*p as f32 / 10000.);
                    }
                }
            }
            (tail, tail.iter().sum())
        });
        (
            tail.get(state.me.health as usize - 1)
                .copied()
                .unwrap_or(0.)
                .min(1.),
            *mean, c.style.0, c.style.1,
        )
    })
}

#[test]
fn class_idf_and_survival() {
    let posterior = infer("复仇者", &[11074110, 11074110, 11073310]);
    assert_eq!(posterior, infer("复仇者", &[11074110, 11073310]));
    assert!(posterior
        .iter()
        .all(|&(i, _)| table().decks[i].cls == "复仇者"));
    assert!(posterior
        .iter()
        .any(|&(i, p)| table().decks[i].key == "rampage" && p > 0.9));
    for row in table().table.values() {
        assert!(row.len() <= 40 && row[0] <= 10000 && row.windows(2).all(|x| x[0] >= x[1]));
    }
}

#[test]
fn style_updates_on_public_evidence_and_covers_roster() {
    let prior = style_for(&infer("复仇者", &[]));
    let observed = style_for(&infer("复仇者", &[11074110, 11073310]));
    assert_ne!(prior, observed);
    assert_eq!(observed, style_for(&infer("复仇者", &[11074110, 11074110, 11073310])));
    assert_eq!(style_for(&[]), (0.5, 0.5));
    let scores: HashMap<String, [f32; 2]> =
        serde_json::from_str(include_str!("../../../../data/opp-style.json")).unwrap();
    for (i, deck) in table().decks.iter().enumerate() {
        let [attack, sustain] = scores[&deck.key];
        assert!((0.0..=1.0).contains(&attack) && (0.0..=1.0).contains(&sustain));
        assert_eq!(style_for(&[(i, 1.0)]), (attack, sustain));
    }
}
