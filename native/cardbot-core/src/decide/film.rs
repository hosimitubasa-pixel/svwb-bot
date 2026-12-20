//! A posterior over deck families based solely on class and public plays.
use serde::Deserialize;
use std::{collections::HashMap, sync::OnceLock};

pub const N: usize = 16;
#[derive(Deserialize)]
struct Deck {
    family: usize,
    cls: String,
    cards: HashMap<u32, u8>,
}
#[derive(Deserialize)]
struct Roster {
    names: Vec<String>,
    decks: Vec<Deck>,
}
fn roster() -> &'static Roster {
    static R: OnceLock<Roster> = OnceLock::new();
    R.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../data/film-roster.json")).unwrap()
    })
}
pub fn names() -> &'static [String] {
    &roster().names
}
pub fn posterior(cls: &str, ids: &[u32]) -> [f32; N] {
    let candidates: Vec<_> = roster()
        .decks
        .iter()
        .filter(|d| !d.cls.is_empty() && cls.starts_with(&d.cls))
        .collect();
    let mut counts = [0usize; N];
    for d in &candidates {
        counts[d.family] += 1;
    }
    let mut probs = [0.; N];
    let mut seen = Vec::new();
    let mut scores = vec![0.0f64; candidates.len()];
    for id in ids {
        if seen.contains(id) {
            continue;
        }
        seen.push(*id);
        let df = candidates
            .iter()
            .filter(|d| d.cards.contains_key(id))
            .count();
        if df == 0 || df == candidates.len() {
            continue;
        }
        let weight = (candidates.len() as f64 / df as f64).ln().clamp(0.35, 1.5);
        for (d, s) in candidates.iter().zip(&mut scores) {
            *s += weight * d.cards.get(id).map_or(0.04, |n| *n as f64 / 3.).ln();
        }
    }
    if seen.is_empty() {
        return probs;
    }
    let max = scores.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    for (d, s) in candidates.iter().zip(scores) {
        probs[d.family] += ((s - max).exp() / counts[d.family] as f64) as f32;
    }
    let sum = probs.iter().sum::<f32>();
    if sum > 0. {
        for x in &mut probs {
            *x /= sum;
        }
    }
    probs
}
pub fn public(st: &crate::core::state::GameState) -> [f32; N] {
    let o = &st.opponent.cold;
    posterior(&o.hero_class, &o.played_card_ids)
}

#[derive(Clone, Debug, Deserialize)]
pub struct Expert {
    family: usize,
    #[serde(default)]
    raw: bool,
    w: Vec<Vec<f64>>,
    b: Vec<f64>,
    out: Vec<f64>,
}
#[derive(Clone, Debug, Deserialize)]
pub struct Film {
    names: Vec<String>,
    params: Vec<Vec<f64>>,
    experts: Vec<Expert>,
}

pub struct Context<'a> {
    offsets: [f64; 256],
    residual: Option<(&'a Expert, f64)>,
}
impl Film {
    pub fn validate(&self) -> Result<(), String> {
        let mut seen = Vec::new();
        if self.names != names()
            || self.params.len() != N
            || self.params.iter().any(|v| v.len() != 256)
        {
            return Err("FiLM family order or parameter dimensions invalid".into());
        }
        for e in &self.experts {
            let expected_in = if e.raw { 93 } else { 64 };
            if e.family >= N
                || seen.contains(&e.family)
                || e.w.len() != 32
                || e.b.len() != 32
                || e.out.len() != 32
                || e.w.iter().any(|v| v.len() != expected_in)
            {
                return Err("invalid or duplicate FiLM residual".into());
            }
            seen.push(e.family);
        }
        Ok(())
    }
    /// Pre-fold feature standardization `(x - mu) * scale` and projection into raw-input experts.
    pub fn fold_raw<F>(&mut self, project: F, mu: &[f64], scale: &[f64])
    where
        F: Fn(&[f64], f64) -> [f64; super::phi_vector::PHI_VECTOR_DIM],
    {
        for e in &mut self.experts {
            if !e.raw {
                continue;
            }
            for (row, bias) in e.w.iter_mut().zip(e.b.iter_mut()) {
                let padded = project(row, 0.0);
                let mut folded = Vec::with_capacity(super::phi_vector::PHI_VECTOR_DIM);
                let mut b_adj = *bias;
                for i in 0..super::phi_vector::PHI_VECTOR_DIM {
                    let ws = padded[i] * scale[i];
                    b_adj -= ws * mu[i];
                    folded.push(ws);
                }
                *row = folded;
                *bias = b_adj;
            }
        }
    }
    pub fn prepare(&self, p: [f32; N]) -> Context<'_> {
        let mut offsets = [0.; 256];
        for (row, prob) in self.params.iter().zip(p) {
            if prob > 0. {
                for (x, v) in offsets.iter_mut().zip(row) {
                    *x += prob as f64 * v;
                }
            }
        }
        let residual = self
            .experts
            .iter()
            .find(|e| p[e.family] > 0.6)
            .map(|e| (e, ((p[e.family] as f64 - 0.6) / 0.3).clamp(0., 1.)));
        Context { offsets, residual }
    }
}
impl Context<'_> {
    pub fn condition(&self, h: &mut [f64]) {
        for (i, x) in h.iter_mut().enumerate() {
            *x = *x * (1. + self.offsets[i]) + self.offsets[i + 128];
        }
    }
    pub fn correction(&self, h: &[f64], raw_x: &[f32]) -> f64 {
        let Some((e, g)) = self.residual else {
            return 0.;
        };
        let mut value = 0.;
        if e.raw {
            for ((w, b), out) in e.w.iter().zip(&e.b).zip(&e.out) {
                let mut z = *b;
                for (&wi, &xi) in w.iter().zip(raw_x) {
                    if wi != 0.0 && xi != 0.0 {
                        z += wi * xi as f64;
                    }
                }
                value += out * z / (1. + (-z).exp());
            }
        } else {
            for ((w, b), out) in e.w.iter().zip(&e.b).zip(&e.out) {
                let z = w.iter().zip(h).fold(*b, |s, (x, y)| s + x * y);
                value += out * z / (1. + (-z).exp());
            }
        }
        value * g
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_only_and_variant_balanced() {
        let obs = |ids: Vec<u32>, secret: &str| {
            let s = serde_json::json!({"opponent":{"heroClass":"精灵","playedCardIds":ids,
                                               "hand":[{"cardId":secret}]}});
            let input: crate::core::state::StateInput = serde_json::from_value(s).unwrap();
            let opp = input.opponent;
            posterior(opp.hero_class.as_deref().unwrap(), &opp.played_card_ids)
        };
        let a = obs(vec![10714110], "11074110");
        assert_eq!(a, obs(vec![10714110, 10714110], "11054120"));
        // Three of four elf lists contain Ana, so one play triggers a partial gate.
        let expected = 1.0 / (1.0 + 0.04_f32.powf(0.35));
        assert!((a[0] - expected).abs() < 1e-6);
        assert!(a[0] > 0.6 && a[0] < 0.9);
        assert!(obs(vec![10714110,10912110], "11074110")[0] > 0.9);
        assert_eq!(posterior("", &[]), [0.; N]);
        let prior = posterior("精灵", &[0]);
        assert!((prior[0] - prior[1]).abs() < 1e-6);
    }
    #[test]
    fn film_and_specialist_gate() {
        let mut f = Film {
            names: names().to_vec(),
            params: vec![vec![0.; 256]; N],
            experts: vec![Expert {
                family: 0,
                raw: false,
                w: vec![vec![0.; 64]; 32],
                b: vec![1.; 32],
                out: vec![1.; 32],
            }],
        };
        f.params[0][0] = 2.;
        f.params[0][128] = 3.;
        assert!(f.validate().is_ok());
        let check = |p: f32| {
            let mut v = [0.; N];
            v[0] = p;
            let ctx = f.prepare(v);
            let mut h = [1.; 128];
            ctx.condition(&mut h);
            assert!((h[0] - 1. - 5. * p as f64).abs() < 1e-6);
            ctx.correction(&[0.; 64], &[0.; super::super::phi_vector::PHI_VECTOR_DIM])
        };
        assert_eq!(check(0.5), 0.);
        assert!((check(0.75) * 2. - check(1.)).abs() < 1e-6);
        assert!((check(1.) - 32. / (1. + (-1f64).exp())).abs() < 1e-6);
        f.names.swap(0, 1);
        assert!(f.validate().is_err());
    }
    #[test]
    fn raw_specialist_fold_and_gate() {
        let mut row = vec![0.; 93];
        row[0] = 2.0;
        let mut f = Film {
            names: names().to_vec(),
            params: vec![vec![0.; 256]; N],
            experts: vec![Expert {
                family: 2,
                raw: true,
                w: vec![row; 32],
                b: vec![0.; 32],
                out: vec![1.; 32],
            }],
        };
        assert!(f.validate().is_ok());
        let mut mu = [0.; super::super::phi_vector::PHI_VECTOR_DIM];
        let mut scale = [1.; super::super::phi_vector::PHI_VECTOR_DIM];
        mu[0] = 1.0;
        scale[0] = 0.5;
        f.fold_raw(
            |src, fill| {
                let mut out = [fill; super::super::phi_vector::PHI_VECTOR_DIM];
                out[..src.len()].copy_from_slice(src);
                out
            },
            &mu,
            &scale,
        );
        let mut p = [0.; N];
        p[2] = 1.0;
        let ctx = f.prepare(p);
        let mut x = [0.0f32; super::super::phi_vector::PHI_VECTOR_DIM];
        x[0] = 3.0; // (3 - 1) * 0.5 = 1.0 -> z = 2.0
        let expected = 32.0 * 2.0 / (1.0 + (-2.0f64).exp());
        assert!((ctx.correction(&[0.; 64], &x) - expected).abs() < 1e-9);
        p[2] = 0.75;
        let ctx_half = f.prepare(p);
        assert!((ctx_half.correction(&[0.; 64], &x) * 2.0 - expected).abs() < 1e-6);
    }
}
