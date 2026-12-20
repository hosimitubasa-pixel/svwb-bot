// 把 R3 学到的 V(PhiVec) 固化成纯 JS 打分器：32 维输入、零依赖、零 IO（模型只读一次）。
//
// == 为什么不用推理服务 ==
// A4 rollout 每步要替「候选数」个局面各做一次估值，12 步累计上万次。走 Python/ONNX
// 的跨进程调用会把这层吞吐吃掉两个数量级。ΦVec 只有 32 维，权重表直接内联进 JS
// 就是常数时间。MLP 分支（128 隐层）也只有 4096 次乘法，同样够快。
//
// == 为什么 terminal 要在这里硬夹 ==
// 训练集里 `x.terminal` 恒为 0（终局那一步不进样本），所以它的学到的权重必然是 0，
// 指望模型自己给出「这局已经赢了」是不可能的。positionValue 原来在内部返回 ±1000，
// 换成这个打分器后必须由本函数承担同一职责，否则 rollout 会把「已斩杀」的局当成
// 普通局面去比场面。
//
// == train/serve 一致性 ==
// 导出时已把 `x.facePotential` / `x.lethalLine` 清零（它们需要 opts.actions，rollout
// 内部算不起）。这里**不传 actions**，让两维保持 0，与训练口径一致。

import { readFileSync } from 'node:fs';
import { phiVector, PHI_VECTOR_DIM, PHI_VECTOR_IDX, PHI_VECTOR_NAMES } from './phi-vector.js';

/** 与 positionValue 一致的终局上限，供 rollout 的 opts.lethal 比较。 */
export const PHI_LEARNED_TERMINAL = 1000;

// 现役 V 表：pw_d63new 上按 pairwise-logloss 训练的线性表（deck 63，现役 14 种卡）。
// 换表依据（deck 63，vs heur，4 seed 配对）：
//   pw_d63v2 表（旧 16 种卡组的卡表 + 旧 phiKeyCards）→ 59.79（新构筑、修 tribe 之前）
//   pw_d63new 表（与现役构筑/phiKeyCards/引擎逐位对齐）→ λ=1 时 74.17（360 局）
//   λ 面板（4 seed × 120）：0.1 → 67.34，0.3 → 67.29，1 → 75.46，3 → 75.00 ⇒ 仍取 λ=1。
// holdout pair-acc 0.5383（同组 Φ 0.4955，+4.27pp）；full 0.5297。
// 旧表保留在 phi-learned-d63v2-pw.json，未删除。
const DEFAULT_URL = new URL('../../data/phi-learned-d63new-pw.json', import.meta.url);

let cached = null;

/**
 * 读模型并预编译成「逐维系数 + 常数项」，避免每次打分都做 (x-mu)/sd。
 * 线性：score = Σ (w_i / sd_i) x_i + (b - Σ (w_i/sd_i) mu_i)
 *
 * == 维度升级规则（Φ v2 32 维 → v3 34 维）==
 * 只允许**在末尾追加**维度。旧 checkpoint 的 `names` 因此是新 `PHI_VECTOR_NAMES` 的
 * 前缀，这里校验前缀后把 `w`/`mu`/`sd` 补到当前维度（w=0、mu=0、sd=1）。
 * 补 0 的权重让 `Σ a_i x_i` 逐位不变 ⇒ 旧表在新 Φ 下**分数完全一致**，
 * 已部署的 128/129/11 三张表不需要重训，也不需要转换脚本。
 *
 * 反过来（旧代码读新表、或者名字对不上）一律抛错，不静默错位——
 * 「维度能加载但语义错一格」是最难发现的一类失效。
 */
export function loadPhiModel(url = DEFAULT_URL) {
  const raw = JSON.parse(readFileSync(url, 'utf8'));
  const names = Array.isArray(raw.names) ? raw.names : [];
  if (names.length > PHI_VECTOR_DIM) {
    throw new Error(`phi-learned 维度过多：${names.length} > ${PHI_VECTOR_DIM}`);
  }
  for (let i = 0; i < names.length; i += 1) {
    if (names[i] !== PHI_VECTOR_NAMES[i]) {
      throw new Error(
        `phi-learned 第 ${i} 维名不符：「${names[i]}」≠「${PHI_VECTOR_NAMES[i]}」` +
        '（只允许在 PHI_VECTOR_NAMES 末尾追加维度，不允许重排或插入）',
      );
    }
  }
  const grown = PHI_VECTOR_DIM - names.length;
  const pad = (arr, fill) => {
    const src = Array.isArray(arr) ? arr : [];
    if (src.length >= PHI_VECTOR_DIM) return src.slice(0, PHI_VECTOR_DIM);
    return [...src, ...new Array(grown).fill(fill)];
  };
  const wFlat = pad(raw.w, 0);
  const muFlat = pad(raw.mu, 0);
  const sdFlat = pad(raw.sd, 1);
  if (grown > 0) {
    raw.mu = muFlat;
    raw.sd = sdFlat;
    raw.w = wFlat;
    raw.grownFrom = names.length;
  }
  const scale = muFlat.map((m, i) => {
    const sd = Math.abs(sdFlat[i]) < 1e-6 ? 1e-6 : sdFlat[i];
    return 1 / sd;
  });
  const model = { meta: raw, kind: raw.kind ?? 'linear', scale };
  const padRow = (row) => {
    const src = Array.isArray(row) ? row : [];
    return src.length >= PHI_VECTOR_DIM
      ? src.slice(0, PHI_VECTOR_DIM)
      : [...src, ...new Array(grown).fill(0)];
  };
  if (model.kind === 'mlp_deep') {
    model.act = raw.act === 'silu' ? 'silu' : 'relu';
    model.residual = Boolean(raw.residual);
    model.layers = (raw.layers ?? []).map((layer, li) => ({
      w: (layer.w ?? []).map((row) => (li === 0 ? padRow(row) : row)),
      b: Array.isArray(layer.b) ? layer.b : [],
    }));
    model.wOut = Array.isArray(raw.wOut) ? raw.wOut : [];
    model.bOut = Number(raw.bOut ?? 0);
    model.hidden = model.layers[0]?.w?.length ?? 0;
  } else if (model.kind === 'mlp') {
    model.w1 = (raw.w1 ?? []).map(padRow);
    model.b1 = raw.b1;
    model.w2 = raw.w2;
    model.b2 = raw.b2;
    model.hidden = model.w1.length;
  } else {
    // 折成原始尺度：a_i = w_i / sd_i ，c = b - Σ a_i mu_i
    const a = wFlat.map((w, i) => w * scale[i]);
    let c = raw.b;
    for (let i = 0; i < a.length; i += 1) c -= a[i] * muFlat[i];
    model.a = a;
    model.c = c;
  }
  return model;
}

function modelOrLoad(model) {
  if (model) return model;
  if (!cached) cached = loadPhiModel();
  return cached;
}

/**
 * 直接对 32 维向量打分（不含 terminal 硬夹，便于离线分析）。
 * @param {Float32Array|number[]} vec
 */
export function phiLearnedScore(vec, model = null) {
  const m = modelOrLoad(model);
  if (m.kind === 'mlp_deep') {
    let cur = new Float64Array(vec.length);
    for (let i = 0; i < vec.length; i += 1) {
      cur[i] = (vec[i] - m.meta.mu[i]) * m.scale[i];
    }
    const isSilu = m.act === 'silu';
    for (let li = 0; li < m.layers.length; li += 1) {
      const layer = m.layers[li];
      const outLen = layer.w.length;
      const next = new Float64Array(outLen);
      for (let h = 0; h < outLen; h += 1) {
        const row = layer.w[h];
        let z = layer.b[h];
        for (let i = 0; i < cur.length; i += 1) {
          z += row[i] * cur[i];
        }
        next[h] = isSilu ? (z / (1 + Math.exp(-z))) : (z > 0 ? z : 0);
      }
      if (li > 0 && m.residual && outLen === cur.length) {
        for (let h = 0; h < outLen; h += 1) next[h] += cur[h];
      }
      cur = next;
    }
    let out = m.bOut;
    for (let h = 0; h < cur.length; h += 1) {
      out += m.wOut[h] * cur[h];
    }
    return out;
  }
  if (m.kind === 'mlp') {
    let out = m.b2;
    for (let h = 0; h < m.hidden; h += 1) {
      const row = m.w1[h];
      let z = m.b1[h];
      for (let i = 0; i < vec.length; i += 1) {
        z += row[i] * (vec[i] - m.meta.mu[i]) * m.scale[i];
      }
      out += m.w2[h] * (z > 0 ? z : 0);
    }
    return out;
  }
  let s = m.c;
  const a = m.a;
  for (let i = 0; i < vec.length; i += 1) s += a[i] * vec[i];
  return s;
}

/**
 * rollout 用的估值入口：`opts.valueFn` 的推荐实现。
 * 终局返回 ±1000（与 positionValue 同尺度），其余返回学到的 logit。
 */
export function learnedPhiValue(state, opts = {}, model = null) {
  const vec = phiVector(state, opts);
  const t = vec[PHI_VECTOR_IDX['x.terminal']];
  if (t > 0) return PHI_LEARNED_TERMINAL;
  if (t < 0) return -PHI_LEARNED_TERMINAL;
  return phiLearnedScore(vec, model);
}

export function describePhiModel(model = null) {
  const m = modelOrLoad(model);
  const t = m.meta.train ?? {};
  return `${m.kind} dim=${PHI_VECTOR_DIM} deck=${t.deckIndex ?? '?'} ` +
    `samples=${t.samples ?? '?'} zeroed=${(m.meta.zeroed ?? []).join(',') || 'none'}`;
}
