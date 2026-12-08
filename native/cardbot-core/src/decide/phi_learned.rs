use crate::core::registry::CardRegistry;
use crate::core::state::{GameState, StateInput};
use crate::decide::heuristic::{position_value_gs_with_ctx, EvalOpts, ResolvedKeywords, Weights};
use crate::decide::phi_vector::{
  phi_vector, phi_vector_gs, phi_vector_gs_with_ctx, IDX_TERMINAL, PHI_VECTOR_DIM,
  PHI_VECTOR_NAMES,
};
use serde::Deserialize;
use std::fs;
use std::path::Path;

pub const PHI_LEARNED_TERMINAL: f64 = 1000.0;

#[derive(Debug, Clone)]
pub struct PhiModelMeta {
  pub kind: String,
  pub dim: usize,
  pub hidden: usize,
  pub grown_from: Option<usize>,
}

#[derive(Debug, Clone)]
pub enum PhiModel {
  Linear {
    a: [f64; PHI_VECTOR_DIM],
    c: f64,
    meta: PhiModelMeta,
  },
  Mlp {
    mu: [f64; PHI_VECTOR_DIM],
    scale: [f64; PHI_VECTOR_DIM],
    w1: Vec<[f64; PHI_VECTOR_DIM]>,
    b1: Vec<f64>,
    w2: Vec<f64>,
    b2: f64,
    meta: PhiModelMeta,
  },
}

#[derive(Deserialize)]
struct RawPhiModel {
  #[serde(default)]
  names: Vec<String>,
  #[serde(default)]
  kind: Option<String>,
  #[serde(default)]
  w: Vec<f64>,
  #[serde(default)]
  b: f64,
  #[serde(default)]
  mu: Vec<f64>,
  #[serde(default)]
  sd: Vec<f64>,
  #[serde(default)]
  w1: Vec<Vec<f64>>,
  #[serde(default)]
  b1: Vec<f64>,
  #[serde(default)]
  w2: Vec<f64>,
  #[serde(default)]
  b2: f64,
}

fn pad_to_dim(src: &[f64], fill: f64) -> [f64; PHI_VECTOR_DIM] {
  let mut out = [fill; PHI_VECTOR_DIM];
  let n = src.len().min(PHI_VECTOR_DIM);
  out[..n].copy_from_slice(&src[..n]);
  out
}

impl PhiModel {
  pub fn meta(&self) -> &PhiModelMeta {
    match self {
      Self::Linear { meta, .. } | Self::Mlp { meta, .. } => meta,
    }
  }

  pub fn load_from_path(path: &Path) -> Result<Self, String> {
    let raw = fs::read_to_string(path)
      .map_err(|e| format!("读取模型失败 {}: {}", path.display(), e))?;
    Self::load_from_str(&raw)
  }

  pub fn load_from_str(json_str: &str) -> Result<Self, String> {
    let raw: RawPhiModel =
      serde_json::from_str(json_str).map_err(|e| format!("解析模型 JSON 失败: {}", e))?;
    if raw.names.len() > PHI_VECTOR_DIM {
      return Err(format!(
        "phi-learned 维度过多：{} > {}",
        raw.names.len(),
        PHI_VECTOR_DIM
      ));
    }
    for (i, name) in raw.names.iter().enumerate() {
      if name != PHI_VECTOR_NAMES[i] {
        return Err(format!(
          "phi-learned 第 {} 维名不符：「{}」≠「{}」（只允许在 PHI_VECTOR_NAMES 末尾追加维度，不允许重排或插入）",
          i, name, PHI_VECTOR_NAMES[i]
        ));
      }
    }

    let grown_from = if raw.names.len() < PHI_VECTOR_DIM {
      Some(raw.names.len())
    } else {
      None
    };

    let w_flat = pad_to_dim(&raw.w, 0.0);
    let mu_flat = pad_to_dim(&raw.mu, 0.0);
    let sd_flat = pad_to_dim(&raw.sd, 1.0);
    let mut scale = [1.0_f64; PHI_VECTOR_DIM];
    for i in 0..PHI_VECTOR_DIM {
      let sd = if sd_flat[i].abs() < 1e-6 {
        1e-6
      } else {
        sd_flat[i]
      };
      scale[i] = 1.0 / sd;
    }

    let kind = raw.kind.unwrap_or_else(|| "linear".to_string());
    if kind == "mlp" {
      let hidden = raw.w1.len();
      if raw.b1.len() < hidden || raw.w2.len() < hidden {
        return Err(format!(
          "phi-learned MLP 权重长度不一致：hidden={}, b1={}, w2={}",
          hidden,
          raw.b1.len(),
          raw.w2.len()
        ));
      }
      let w1 = raw
        .w1
        .iter()
        .map(|row| pad_to_dim(row, 0.0))
        .collect::<Vec<_>>();
      Ok(Self::Mlp {
        mu: mu_flat,
        scale,
        w1,
        b1: raw.b1,
        w2: raw.w2,
        b2: raw.b2,
        meta: PhiModelMeta {
          kind,
          dim: PHI_VECTOR_DIM,
          hidden,
          grown_from,
        },
      })
    } else {
      let mut a = [0.0_f64; PHI_VECTOR_DIM];
      let mut c = raw.b;
      for i in 0..PHI_VECTOR_DIM {
        a[i] = w_flat[i] * scale[i];
        c -= a[i] * mu_flat[i];
      }
      Ok(Self::Linear {
        a,
        c,
        meta: PhiModelMeta {
          kind,
          dim: PHI_VECTOR_DIM,
          hidden: 0,
          grown_from,
        },
      })
    }
  }
}

#[inline]
pub fn phi_learned_score(vec: &[f32; PHI_VECTOR_DIM], model: &PhiModel) -> f64 {
  match model {
    PhiModel::Mlp {
      mu,
      scale,
      w1,
      b1,
      w2,
      b2,
      ..
    } => {
      let mut x = [0.0_f64; PHI_VECTOR_DIM];
      for i in 0..PHI_VECTOR_DIM {
        x[i] = ((vec[i] as f64) - mu[i]) * scale[i];
      }
      let mut out = *b2;
      for (h, row) in w1.iter().enumerate() {
        let mut s0 = b1[h];
        let mut s1 = 0.0_f64;
        let mut s2 = 0.0_f64;
        let mut s3 = 0.0_f64;
        let chunks = PHI_VECTOR_DIM / 4;
        for c in 0..chunks {
          let i = c * 4;
          s0 += row[i] * x[i];
          s1 += row[i + 1] * x[i + 1];
          s2 += row[i + 2] * x[i + 2];
          s3 += row[i + 3] * x[i + 3];
        }
        let mut z = (s0 + s1) + (s2 + s3);
        for i in (chunks * 4)..PHI_VECTOR_DIM {
          z += row[i] * x[i];
        }
        if z > 0.0 {
          out += w2[h] * z;
        }
      }
      out
    }
    PhiModel::Linear { a, c, .. } => {
      let mut s = *c;
      for i in 0..PHI_VECTOR_DIM {
        s += a[i] * (vec[i] as f64);
      }
      s
    }
  }
}

#[inline]
pub fn learned_phi_value(
  state: &StateInput,
  opts: &EvalOpts,
  model: &PhiModel,
  reg: &CardRegistry,
) -> f64 {
  let vec = phi_vector(state, opts, reg);
  let t = vec[IDX_TERMINAL];
  if t > 0.0 {
    return PHI_LEARNED_TERMINAL;
  }
  if t < 0.0 {
    return -PHI_LEARNED_TERMINAL;
  }
  phi_learned_score(&vec, model)
}

#[inline]
pub fn learned_phi_value_gs(
  state: &GameState,
  opts: &EvalOpts,
  model: &PhiModel,
  reg: &CardRegistry,
) -> f64 {
  let vec = phi_vector_gs(state, opts, reg);
  let t = vec[IDX_TERMINAL];
  if t > 0.0 {
    return PHI_LEARNED_TERMINAL;
  }
  if t < 0.0 {
    return -PHI_LEARNED_TERMINAL;
  }
  phi_learned_score(&vec, model)
}

/// 对齐 `src/decide/deploy.js` `buildDeployOpts`: `positionValue + lambda * V`（终局不混合）。
#[inline]
pub fn base_leaf_value_gs(
  state: &GameState,
  opts: &EvalOpts,
  model: Option<&PhiModel>,
  lambda: f64,
  reg: &CardRegistry,
) -> f64 {
  let default_w = Weights::default();
  let w = opts.weights.as_ref().unwrap_or(&default_w);
  let rk = ResolvedKeywords::from_custom(opts.keywords.as_ref());
  base_leaf_value_gs_with_ctx(state, opts, w, &rk, model, lambda, reg)
}

#[inline]
pub fn base_leaf_value_gs_with_ctx(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  model: Option<&PhiModel>,
  lambda: f64,
  reg: &CardRegistry,
) -> f64 {
  if let Some(m) = model {
    if lambda > 0.0 {
      let (vec, pre) = phi_vector_gs_with_ctx(state, opts, w, rk, reg);
      let t = vec[IDX_TERMINAL];
      if t > 0.0 {
        return PHI_LEARNED_TERMINAL;
      }
      if t < 0.0 {
        return -PHI_LEARNED_TERMINAL;
      }
      let v = phi_learned_score(&vec, m);
      return position_value_gs_with_ctx(state, opts, w, rk, Some(&pre), reg) + lambda * v;
    }
  }
  position_value_gs_with_ctx(state, opts, w, rk, None, reg)
}
