//! Experimental D1/D3/D5 policies. All use the same DraftModel pick scores.
use super::{
    draft::{bellman_row, decide_draft_step_with_model},
    eval::DraftModel,
    *,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Policy {
    D1,
    D3,
    D5,
}

pub struct Environment<'a> {
    pub pool: &'a TwoPickPool,
    pub rules: &'a TwoPickRules,
    pub params: &'a OfferParams,
    pub eval: &'a TwoPickEvaluator,
    pub model: &'a DraftModel,
    pub base: &'a RerollDpTable,
}

pub struct MarginalDp {
    cls: usize,
    values: Vec<Vec<f64>>,
    thresholds: Vec<Vec<f64>>,
}

pub struct Run {
    pub cards: Vec<String>,
    /// One-based round, realized change in best available model score.
    pub gains: Vec<(usize, f64)>,
}

impl Environment<'_> {
    fn start(&self, seed: u64) -> Result<DraftState, String> {
        let cls = self.base.cls;
        let opening = draw_opening_offers(self.pool, self.rules, seed, 0)?;
        DraftState::start(
            self.pool,
            self.rules,
            self.params,
            cls,
            opening[cls - 1].clone(),
            seed,
            0,
        )
    }
    fn score(&self, cards: &[String]) -> f64 {
        self.model.predict_scaled(cards, self.base.cls, self.eval)
    }
    fn best(&self, cards: &mut Vec<String>, offers: &[[String; 2]; 2]) -> (usize, f64) {
        let len = cards.len();
        let [l, r] = offers.each_ref().map(|pair| {
            cards.extend_from_slice(pair);
            let v = self.score(cards);
            cards.truncate(len);
            v
        });
        (usize::from(r > l), l.max(r))
    }
    fn sample_best(
        &self,
        st: &DraftState,
        seed: u64,
        index: u32,
        cards: &mut Vec<String>,
    ) -> Result<f64, String> {
        let offers = draw_reroll_offer(
            self.pool,
            self.rules,
            self.params,
            st.cls,
            st.round,
            st.reroll_index
                .checked_add(1)
                .ok_or("reroll index overflow")?,
            &st.previous_offer_ids,
            &st.cumulative_excluded_ids,
            seed,
            index,
        )?;
        Ok(self.best(cards, &offers).1)
    }
    fn d1_reroll(&self, st: &DraftState, seed: u64) -> Result<bool, String> {
        Ok(decide_draft_step_with_model(
            st,
            self.pool,
            self.rules,
            self.params,
            self.base,
            self.eval,
            &DraftPolicyConfig::for_mode(DraftMode::Fast),
            Some(self.model),
            seed,
        )?
        .action
            == DraftAction::Reroll)
    }

    /// Draw normal and counterfactual reroll samples on D1 prefixes, before
    /// seeing any evaluation deck. One sample per round per calibration seed.
    pub fn calibrate(&self, seeds: std::ops::Range<u64>) -> Result<MarginalDp, String> {
        if seeds.is_empty() {
            return Err("empty calibration set".into());
        }
        let n = self.rules.round_count;
        let mut normal = vec![Vec::new(); n];
        let mut redraw = vec![Vec::new(); n];
        for seed in seeds {
            let mut st = self.start(seed)?;
            for r in 0..n {
                let mut cards = st.picked.clone();
                let before = self.score(&cards);
                normal[r].push(self.best(&mut cards, &st.current_offers).1 - before);
                redraw[r].push(self.sample_best(&st, seed, 1, &mut cards)? - before);
                while self.d1_reroll(&st, seed)? {
                    apply_reroll(&mut st, self.pool, self.rules, self.params, seed, 0)?;
                }
                let side = self.best(&mut cards, &st.current_offers).0;
                apply_pick(&mut st, side, self.pool, self.rules, self.params, seed, 0)?;
            }
        }
        let mut values = vec![vec![0.; self.base.max_rerolls + 1]; n + 1];
        let mut thresholds = vec![Vec::new(); n];
        for r in (0..n).rev() {
            let mean = normal[r].iter().sum::<f64>() / normal[r].len() as f64;
            (values[r], thresholds[r]) = bellman_row(&values[r + 1], mean, &normal[r], &redraw[r]);
        }
        Ok(MarginalDp {
            cls: self.base.cls,
            values,
            thresholds,
        })
    }

    pub fn draft(&self, policy: Policy, dp: &MarginalDp, seed: u64) -> Result<Run, String> {
        if dp.cls != self.base.cls
            || dp.thresholds.len() != self.rules.round_count
            || dp.values[0].len() != self.base.max_rerolls + 1
        {
            return Err("incompatible marginal DP".into());
        }
        let mut st = self.start(seed)?;
        let mut gains = Vec::new();
        while st.round < self.rules.round_count {
            let r = st.round;
            let mut cards = st.picked.clone();
            let before = self.score(&cards);
            let (mut side, mut best) = self.best(&mut cards, &st.current_offers);
            while st.rerolls_left > 0 {
                let k = st.rerolls_left;
                let reroll = match policy {
                    Policy::D1 => self.d1_reroll(&st, seed)?,
                    Policy::D3 => best - before < dp.thresholds[r][k],
                    Policy::D5 => {
                        // Index zero is reserved exclusively for the actual draft.
                        let mut samples = [0.; 128];
                        for (i, v) in samples.iter_mut().enumerate() {
                            *v = self.sample_best(&st, seed, i as u32 + 1, &mut cards)? - before;
                        }
                        let gain = best - before;
                        let (_, thresholds) =
                            bellman_row(&dp.values[r + 1][..=k], gain, &[gain], &samples);
                        gain < thresholds[k]
                    }
                };
                if !reroll {
                    break;
                }
                apply_reroll(&mut st, self.pool, self.rules, self.params, seed, 0)?;
                let previous = best;
                (side, best) = self.best(&mut cards, &st.current_offers);
                gains.push((r + 1, best - previous));
            }
            apply_pick(&mut st, side, self.pool, self.rules, self.params, seed, 0)?;
        }
        Ok(Run {
            cards: st.picked,
            gains,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opportunity_cost_and_repeat_redraw() {
        let (v, t) = bellman_row(&[0., 2., 3.], 4., &[4.], &[0., 10.]);
        assert_eq!(t, [f64::NEG_INFINITY, 3., 5.5]);
        assert_eq!(v, [4., 6., 8.5]);
    }
}
