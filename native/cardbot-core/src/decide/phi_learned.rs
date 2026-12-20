use crate::core::registry::CardRegistry;
use crate::core::state::{GameState, StateInput};
use crate::decide::heuristic::{position_value_gs_with_ctx, EvalOpts, ResolvedKeywords, Weights};
use crate::decide::phi_vector::{
  phi_vector, phi_vector_gs, vector_for_model, IDX_TERMINAL, PHI_VECTOR_DIM,
  PHI_VECTOR_NAMES,
};
use crate::profile::{self, Bucket};
use serde::Deserialize;
use std::fs;
use std::path::Path;

pub const PHI_LEARNED_TERMINAL: f64 = 1000.0;

#[derive(Debug, Clone)]
pub struct PhiModelMeta {
  pub unified_board: bool,
  pub board_scale: Option<f64>,
  pub restore_big_left: bool,
  pub kind: String,
  pub dim: usize,
  pub hidden: usize,
  pub grown_from: Option<usize>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeepAct {
  Relu,
  Silu,
}

impl DeepAct {
  #[inline]
  fn apply(self, z: f64) -> f64 {
    match self {
      Self::Relu => {
        if z > 0.0 {
          z
        } else {
          0.0
        }
      }
      Self::Silu => z / (1.0 + (-z).exp()),
    }
  }
}

#[derive(Debug, Clone)]
pub struct DeepHiddenLayer {
  pub in_dim: usize,
  pub out_dim: usize,
  pub w_cols: Vec<f64>,
  pub b: Vec<f64>,
  pub use_residual: bool,
}

impl DeepHiddenLayer {
  // Accumulate independent outputs together, preserving input order for each dot product.
  #[inline]
  fn forward(&self, input: &[f64], output: &mut [f64], act: DeepAct) {
    output.copy_from_slice(&self.b);
    for (&x, column) in input.iter().zip(self.w_cols.chunks_exact(self.out_dim)) {
      for (y, &w) in output.iter_mut().zip(column) {
        *y += w * x;
      }
    }
    for y in output.iter_mut() {
      *y = act.apply(*y);
    }
    if self.use_residual {
      for (y, x) in output.iter_mut().zip(input) {
        *y += x;
      }
    }
  }
}

#[derive(Debug, Clone)]
pub enum PhiModel {
  Linear {
    a: [f64; PHI_VECTOR_DIM],
    c: f64,
    meta: PhiModelMeta,
  },
  Mlp {
    b1_adj: Vec<f64>,
    w1_cols: Vec<f64>,
    w2: Vec<f64>,
    b2: f64,
    meta: PhiModelMeta,
  },
  DeepMlp {
    film: Option<Box<super::film::Film>>,
    b0_adj: Vec<f64>,
    w0_cols: Vec<f64>,
    h0: usize,
    rest_layers: Vec<DeepHiddenLayer>,
    act: DeepAct,
    w_out: Vec<f64>,
    b_out: f64,
    meta: PhiModelMeta,
  },
}

#[derive(Deserialize, Default)]
struct RawDeepLayer {
  #[serde(default)]
  w: Vec<Vec<f64>>,
  #[serde(default)]
  b: Vec<f64>,
}

#[derive(Deserialize)]
struct RawPhiModel {
  film: Option<Box<super::film::Film>>,
  #[serde(default, rename="unifiedBoard")]
  unified_board: bool,
  #[serde(default, rename="boardScale")]
  board_scale: Option<f64>,
  #[serde(default, rename="restoreBigLeft")]
  restore_big_left: bool,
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
  #[serde(default)]
  act: Option<String>,
  #[serde(default)]
  residual: bool,
  #[serde(default)]
  layers: Vec<RawDeepLayer>,
  #[serde(default, rename = "wOut")]
  w_out: Vec<f64>,
  #[serde(default, rename = "bOut")]
  b_out: f64,
}

fn pad_to_dim(src: &[f64], fill: f64) -> [f64; PHI_VECTOR_DIM] {
  let mut out = [fill; PHI_VECTOR_DIM];
  let n = src.len().min(PHI_VECTOR_DIM);
  out[..n].copy_from_slice(&src[..n]);
  out
}

impl PhiModel {
  pub fn film(&self)->Option<&super::film::Film>{
    if let Self::DeepMlp{film,..}=self {film.as_deref()}else{None}
  }
  pub fn context(&self,state:&GameState)->Option<super::film::Context<'_>>{
    self.film().map(|f|f.prepare(super::film::public(state)))
  }
  pub fn eval_opts<'a>(&self, opts: &'a EvalOpts) -> std::borrow::Cow<'a, EvalOpts> {
    if opts.unified_board == self.meta().unified_board && opts.board_scale == self.meta().board_scale {
      std::borrow::Cow::Borrowed(opts)
    } else {
      let mut adjusted = opts.clone();
      adjusted.unified_board = self.meta().unified_board;
      adjusted.board_scale = self.meta().board_scale;
      std::borrow::Cow::Owned(adjusted)
    }
  }

  pub fn meta(&self) -> &PhiModelMeta {
    match self {
      Self::Linear { meta, .. } | Self::Mlp { meta, .. } | Self::DeepMlp { meta, .. } => meta,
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
    if raw.board_scale.is_some_and(|x| !x.is_finite() || x <= 0.)
      || (!raw.unified_board && (raw.board_scale.is_some() || raw.restore_big_left)) {
      return Err("board tuning requires unifiedBoard and positive boardScale".into());
    }
    use super::phi_vector::{profile_index, MODEL_INPUTS, PROFILE_SLOT};
    let style=raw.names.len()==95 && raw.names[93..]==PHI_VECTOR_NAMES[95..];
    let projection = if raw.names.len() == MODEL_INPUTS || style {
      profile_index(&raw.names[PROFILE_SLOT])
    } else { None };
    if raw.unified_board && !style && raw.names.len() != MODEL_INPUTS && raw.names.len() != PHI_VECTOR_DIM {
      return Err("unifiedBoard requires all 93 features".into());
    }
    if raw.names.len() > PHI_VECTOR_DIM {
      return Err(format!(
        "phi-learned 维度过多：{} > {}",
        raw.names.len(),
        PHI_VECTOR_DIM
      ));
    }
    for (i, name) in raw.names.iter().enumerate() {
      if style && i>=93 { continue; }
      if i == PROFILE_SLOT && projection.is_some() { continue; }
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

    // Scatter both normalization and first-layer weights once when loading.
    let project = |src: &[f64], fill: f64| {
      let mut values = pad_to_dim(src, fill);
      if style {
        values[95]=values[93];
        values[96]=values[94];
        values[93]=fill;
        values[94]=fill;
      }
      if let Some(index) = projection {
        values[index] = values[PROFILE_SLOT];
        values[PROFILE_SLOT] = fill;
      }
      values
    };
    let w_flat = project(&raw.w, 0.0);
    let mu_flat = project(&raw.mu, 0.0);
    let sd_flat = project(&raw.sd, 1.0);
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
    let mut loaded_film = raw.film;
    if let Some(film) = loaded_film.as_deref_mut() {
      if kind!="mlp_deep" || raw.names.len()!=93 || raw.act.as_deref()!=Some("silu")
        || raw.layers.iter().map(|l|l.w.len()).ne([128,128,64]) {
        return Err("FiLM requires a 93/128/128/64 SiLU model".into());
      }
      film.validate()?;
      film.fold_raw(project, &mu_flat, &scale);
    }
    if kind == "mlp_deep" {
      if raw.layers.is_empty() {
        return Err("phi-learned mlp_deep 缺少 layers".to_string());
      }
      let act = match raw.act.as_deref() {
        Some("silu") => DeepAct::Silu,
        _ => DeepAct::Relu,
      };
      let first = &raw.layers[0];
      let h0 = first.w.len();
      if h0 == 0 || first.b.len() < h0 {
        return Err(format!(
          "phi-learned mlp_deep 第 0 层维度非法：h0={}, b0={}",
          h0,
          first.b.len()
        ));
      }
      let mut b0_adj = Vec::with_capacity(h0);
      let mut w0_cols = vec![0.0_f64; PHI_VECTOR_DIM * h0];
      for (h, row) in first.w.iter().enumerate() {
        let padded = project(row, 0.0);
        let mut bias = first.b[h];
        for i in 0..PHI_VECTOR_DIM {
          let ws = padded[i] * scale[i];
          bias -= ws * mu_flat[i];
          w0_cols[i * h0 + h] = ws;
        }
        b0_adj.push(bias);
      }

      let mut prev_dim = h0;
      let mut rest_layers = Vec::with_capacity(raw.layers.len().saturating_sub(1));
      for (li, layer) in raw.layers.iter().enumerate().skip(1) {
        let out_dim = layer.w.len();
        if out_dim == 0 || layer.b.len() < out_dim {
          return Err(format!(
            "phi-learned mlp_deep 第 {} 层维度非法：out_dim={}, b={}",
            li,
            out_dim,
            layer.b.len()
          ));
        }
        let mut w_cols = vec![0.0; out_dim * prev_dim];
        for (h, row) in layer.w.iter().enumerate() {
          if row.len() != prev_dim {
            return Err(format!(
              "phi-learned mlp_deep 第 {} 层第 {} 行输入维度不匹配：{} != {}",
              li,
              h,
              row.len(),
              prev_dim
            ));
          }
          for (k, &w) in row.iter().enumerate() {
            w_cols[k * out_dim + h] = w;
          }
        }
        rest_layers.push(DeepHiddenLayer {
          in_dim: prev_dim,
          out_dim,
          w_cols,
          b: layer.b[..out_dim].to_vec(),
          use_residual: raw.residual && prev_dim == out_dim,
        });
        prev_dim = out_dim;
      }

      if raw.w_out.len() != prev_dim {
        return Err(format!(
          "phi-learned mlp_deep 输出层权重长度不匹配：wOut={} != {}",
          raw.w_out.len(),
          prev_dim
        ));
      }

      Ok(Self::DeepMlp {
        film: loaded_film,
        b0_adj,
        w0_cols,
        h0,
        rest_layers,
        act,
        w_out: raw.w_out,
        b_out: raw.b_out,
        meta: PhiModelMeta {
          unified_board: raw.unified_board,
          board_scale: raw.board_scale,
          restore_big_left: raw.restore_big_left,
          kind,
          dim: raw.names.len(),
          hidden: h0,
          grown_from,
        },
      })
    } else if kind == "mlp" {
      let hidden = raw.w1.len();
      if raw.b1.len() < hidden || raw.w2.len() < hidden {
        return Err(format!(
          "phi-learned MLP 权重长度不一致：hidden={}, b1={}, w2={}",
          hidden,
          raw.b1.len(),
          raw.w2.len()
        ));
      }
      let mut b1_adj = Vec::with_capacity(hidden);
      let mut w1_cols = vec![0.0_f64; PHI_VECTOR_DIM * hidden];
      for (h, row) in raw.w1.iter().enumerate() {
        let padded = project(row, 0.0);
        let mut bias = raw.b1[h];
        for i in 0..PHI_VECTOR_DIM {
          let ws = padded[i] * scale[i];
          bias -= ws * mu_flat[i];
          w1_cols[i * hidden + h] = ws;
        }
        b1_adj.push(bias);
      }
      Ok(Self::Mlp {
        b1_adj,
        w1_cols,
        w2: raw.w2,
        b2: raw.b2,
        meta: PhiModelMeta {
          unified_board: raw.unified_board,
          board_scale: raw.board_scale,
          restore_big_left: raw.restore_big_left,
          kind,
          dim: raw.names.len(),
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
          unified_board: raw.unified_board,
          board_scale: raw.board_scale,
          restore_big_left: raw.restore_big_left,
          kind,
          dim: raw.names.len(),
          hidden: 0,
          grown_from,
        },
      })
    }
  }
}

#[inline]
pub fn phi_learned_score(vec: &[f32; PHI_VECTOR_DIM], model: &PhiModel) -> f64 {
  conditioned_score(vec,model,None)
}
pub fn conditioned_score(vec:&[f32;PHI_VECTOR_DIM],model:&PhiModel,ctx:Option<&super::film::Context<'_>>)->f64 {
  match model {
    PhiModel::DeepMlp {
      b0_adj,
      w0_cols,
      h0,
      rest_layers,
      act,
      w_out,
      b_out,
      ..
    } => {
      let h0 = *h0;
      if h0 == 0 {
        return *b_out;
      }
      let max_w = rest_layers.iter().fold(h0, |mx, l| mx.max(l.out_dim));
      if max_w <= 256 {
        let mut buf_a = [0.0_f64; 256];
        let mut buf_b = [0.0_f64; 256];
        buf_a[..h0].copy_from_slice(b0_adj);
        for i in 0..PHI_VECTOR_DIM {
          let xi = vec[i] as f64;
          if xi != 0.0 {
            let col = &w0_cols[i * h0..(i + 1) * h0];
            let dst = &mut buf_a[..h0];
            for h in 0..h0 {
              dst[h] += col[h] * xi;
            }
          }
        }
        for h in 0..h0 {
          buf_a[h] = act.apply(buf_a[h]);
        }
        if let Some(c)=ctx {c.condition(&mut buf_a[..h0]);}
        let mut cur_len = h0;
        let mut cur_in_a = true;
        for layer in rest_layers {
          let (cur, next) = if cur_in_a {
            (&buf_a[..cur_len], &mut buf_b[..layer.out_dim])
          } else {
            (&buf_b[..cur_len], &mut buf_a[..layer.out_dim])
          };
          layer.forward(cur, next, *act);
          cur_len = layer.out_dim;
          cur_in_a = !cur_in_a;
        }
        let final_cur = if cur_in_a { &buf_a[..cur_len] } else { &buf_b[..cur_len] };
        let mut out = *b_out;
        for h in 0..cur_len {
          out += w_out[h] * final_cur[h];
        }
        out+ctx.map_or(0.,|c|c.correction(final_cur, vec))
      } else {
        let mut cur = b0_adj.clone();
        for i in 0..PHI_VECTOR_DIM {
          let xi = vec[i] as f64;
          if xi != 0.0 {
            let col = &w0_cols[i * h0..(i + 1) * h0];
            for h in 0..h0 {
              cur[h] += col[h] * xi;
            }
          }
        }
        for h in 0..h0 {
          cur[h] = act.apply(cur[h]);
        }
        for layer in rest_layers {
          let mut next = vec![0.0; layer.out_dim];
          layer.forward(&cur, &mut next, *act);
          cur = next;
        }
        let mut out = *b_out;
        for (h, &val) in cur.iter().enumerate() {
          out += w_out[h] * val;
        }
        out
      }
    }
    PhiModel::Mlp {
      b1_adj,
      w1_cols,
      w2,
      b2,
      ..
    } => {
      let hidden = b1_adj.len();
      if hidden == 0 {
        return *b2;
      }
      if hidden <= 256 {
        let mut acc = [0.0_f64; 256];
        acc[..hidden].copy_from_slice(b1_adj);
        for i in 0..PHI_VECTOR_DIM {
          let xi = vec[i] as f64;
          if xi != 0.0 {
            let col = &w1_cols[i * hidden..(i + 1) * hidden];
            let dst = &mut acc[..hidden];
            for h in 0..hidden {
              dst[h] += col[h] * xi;
            }
          }
        }
        let mut out = *b2;
        for h in 0..hidden {
          let z = acc[h];
          if z > 0.0 {
            out += w2[h] * z;
          }
        }
        out
      } else {
        let mut acc = b1_adj.clone();
        for i in 0..PHI_VECTOR_DIM {
          let xi = vec[i] as f64;
          if xi != 0.0 {
            let col = &w1_cols[i * hidden..(i + 1) * hidden];
            for h in 0..hidden {
              acc[h] += col[h] * xi;
            }
          }
        }
        let mut out = *b2;
        for h in 0..hidden {
          let z = acc[h];
          if z > 0.0 {
            out += w2[h] * z;
          }
        }
        out
      }
    }
    PhiModel::Linear { a, c, .. } => {
      let mut s0 = *c;
      let mut s1 = 0.0_f64;
      let mut s2 = 0.0_f64;
      let mut s3 = 0.0_f64;
      let chunks = PHI_VECTOR_DIM / 4;
      for ch in 0..chunks {
        let i = ch * 4;
        s0 += a[i] * (vec[i] as f64);
        s1 += a[i + 1] * (vec[i + 1] as f64);
        s2 += a[i + 2] * (vec[i + 2] as f64);
        s3 += a[i + 3] * (vec[i + 3] as f64);
      }
      let mut s = (s0 + s1) + (s2 + s3);
      for i in (chunks * 4)..PHI_VECTOR_DIM {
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
  let vec = phi_vector(state, &model.eval_opts(opts), reg);
  let t = vec[IDX_TERMINAL];
  if t > 0.0 {
    return PHI_LEARNED_TERMINAL;
  }
  if t < 0.0 {
    return -PHI_LEARNED_TERMINAL;
  }
  let o=&state.opponent;
  let ctx=model.film().map(|f|f.prepare(super::film::posterior(o.hero_class.as_deref().unwrap_or(""),&o.played_card_ids)));
  conditioned_score(&vec,model,ctx.as_ref())
}

#[inline]
pub fn learned_phi_value_gs(
  state: &GameState,
  opts: &EvalOpts,
  model: &PhiModel,
  reg: &CardRegistry,
) -> f64 {
  let vec = phi_vector_gs(state, &model.eval_opts(opts), reg);
  let t = vec[IDX_TERMINAL];
  if t > 0.0 {
    return PHI_LEARNED_TERMINAL;
  }
  if t < 0.0 {
    return -PHI_LEARNED_TERMINAL;
  }
  conditioned_score(&vec,model,model.context(state).as_ref())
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
  base_leaf_with_score(state, opts, w, rk, model, lambda, reg, |v,m|conditioned_score(v,m,m.context(state).as_ref()))
}

#[inline]
pub(super) fn base_leaf_dual_with_score(
  pre: &GameState,
  post: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  model: Option<&PhiModel>,
  lambda: f64,
  reg: &CardRegistry,
  score: impl FnOnce(&[f32; PHI_VECTOR_DIM], &PhiModel) -> f64,
) -> f64 {
  let _p_base = profile::scope(Bucket::LeafBase);
  if let Some(m) = model {
    if lambda > 0.0 {
      if post.opponent.health <= 0 {
        return PHI_LEARNED_TERMINAL;
      }
      if post.me.health <= 0 {
        return -PHI_LEARNED_TERMINAL;
      }
      let adjusted = m.eval_opts(opts);
      let opts = adjusted.as_ref();
      let (vec, pre_vals) = {
        let _p_phi = profile::scope(Bucket::LeafPhi);
        vector_for_model(pre, opts, w, rk, reg, m.meta().grown_from.is_none_or(|n| n>66))
      };
      let v = {
        let _p_mlp = profile::scope(Bucket::LeafMlp);
        score(&vec, m)
      };
      let pos = {
        let _p_pos = profile::scope(Bucket::LeafPos);
        let reuse = if std::ptr::eq(pre, post) {
          Some(&pre_vals)
        } else {
          None
        };
        position_value_gs_with_ctx(post, opts, w, rk, reuse, reg)
      };
      return pos + lambda * v;
    }
  }
  let _p_pos = profile::scope(Bucket::LeafPos);
  position_value_gs_with_ctx(post, opts, w, rk, None, reg)
}

#[inline]
pub(super) fn base_leaf_with_score(
  state: &GameState,
  opts: &EvalOpts,
  w: &Weights,
  rk: &ResolvedKeywords<'_>,
  model: Option<&PhiModel>,
  lambda: f64,
  reg: &CardRegistry,
  score: impl FnOnce(&[f32; PHI_VECTOR_DIM], &PhiModel) -> f64,
) -> f64 {
  base_leaf_dual_with_score(state, state, opts, w, rk, model, lambda, reg, score)
}

#[cfg(test)]
mod deep_tests {
  use super::*;

  #[test]
  fn column_layout_preserves_residual_and_non_square_layers() {
    let model = PhiModel::load_from_str(r#"{
      "kind":"mlp_deep","act":"relu","residual":true,
      "layers":[
        {"w":[[1],[2]],"b":[1,0]},
        {"w":[[2,3],[-1,0]],"b":[1,0]},
        {"w":[[1,-2]],"b":[4]}
      ],
      "wOut":[2],"bOut":-1
    }"#).unwrap();
    let mut features = [0.0; PHI_VECTOR_DIM];
    features[0] = 2.0;
    // [3,4] -> [22,4] -> [18] -> 35
    assert_eq!(phi_learned_score(&features, &model), 35.0);
  }
}
