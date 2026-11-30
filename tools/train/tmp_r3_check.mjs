// R3 自检：确认导出的权重表在 JS 侧两种算法下等价。
//
// 危险点只有一个——`loadPhiModel` 把 (x-mu)/sd 折成 a_i = w_i/sd_i、c = b - Σ a_i mu_i。
// 折错就是静默的错误分数（不报错、不崩、胜率悄悄变差），所以必须逐行比对：
//   慢路径 scoreSlow = Σ w_i (x_i-mu_i)/sd_i + b      （就是训练时的定义）
//   快路径 scoreFast = Σ a_i x_i + c                  （JS 实际跑的）
// 两者最大绝对差应 < 1e-3（float32 输入导致的舍入）。
//
// 另外顺带确认清零的两维确实是 0，避免「权重没清零但 sd 被 clamp 到 1e-6」这类
// 会在部署时把分数放大 1e6 倍的组合。

import { readFileSync } from 'node:fs';
import { loadPhiModel, phiLearnedScore } from '../../src/decide/phi-learned.js';

const SRC = 'E:/dswork/cardbot/logs/train/phivec_d63';
const N = Number(process.argv[2] ?? 4000);

const model = loadPhiModel();
const { mu, sd, w, b, names } = model.meta;
console.log(`模型 ${model.kind}  dim=${names.length}  清零维=${(model.meta.zeroed ?? []).join(',') || '无'}`);
if (model.kind !== 'linear') {
  console.log('非线性模型，跳过折叠校验');
  process.exit(0);
}

const yBytes = readFileSync(`${SRC}.y.f32`);
const nRow = yBytes.length / (4 * 4);
const xBytes = readFileSync(`${SRC}.x.f32`);
const xs = new Float32Array(xBytes.buffer, xBytes.byteOffset, nRow * 32);

let maxDiff = 0;
let maxSlow = -Infinity;
let minSlow = Infinity;
const rows = Math.min(N, nRow);
for (let r = 0; r < rows; r += 1) {
  const vec = xs.subarray(r * 32, r * 32 + 32);
  let slow = b;
  for (let i = 0; i < 32; i += 1) {
    const s = Math.abs(sd[i]) < 1e-6 ? 1e-6 : sd[i];
    slow += w[i] * ((vec[i] - mu[i]) / s);
  }
  const fast = phiLearnedScore(vec, model);
  maxDiff = Math.max(maxDiff, Math.abs(slow - fast));
  maxSlow = Math.max(maxSlow, slow);
  minSlow = Math.min(minSlow, slow);
}

// 清零维必须「权重实质为 0」：阈值 1e-6 是按影响估的而不是按机器 epsilon——
// 最坏情况 |a|*|x| = 1e-6 * 30 仍是 3e-5 的分数扰动，远小于局面的分差量级。
// 训练得到的残值在 1e-15 量级（等价于 0），这里只用于挡住真正的口径错误
// （比如 sd 被 clamp 到 1e-6 却没把 w 清零，那会把分数放大 1e6 倍）。
const badCols = [];
for (const nm of model.meta.zeroed ?? []) {
  const i = names.indexOf(nm);
  if (i < 0) continue;
  if (Math.abs(w[i]) > 1e-6 || Math.abs(model.a[i]) > 1e-4) badCols.push(`${nm}(w=${w[i]},a=${model.a[i]})`);
}

console.log(`行数 ${rows}  折叠最大差 ${maxDiff.toExponential(3)}  分数域 [${minSlow.toFixed(3)}, ${maxSlow.toFixed(3)}]`);
console.log(`清零维残留 ${badCols.length ? badCols.join(' ') : '无'}`);
const ok = maxDiff < 1e-3 && badCols.length === 0;
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 2);
