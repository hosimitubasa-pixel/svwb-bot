// 配对 t 检验：各换牌臂 vs 不换牌基线（同 32 seed）
//   node tools/train/tmp_paircalc.mjs
import { readFileSync } from 'node:fs';

const load = (p) => JSON.parse(readFileSync(p, 'utf8'));
const base = load('logs/train/xc_fuelForest_s32.json');
const A = base.summary[0].perSeed;

const arms = [
  ['B m3（安娜+≤3費）', 'logs/train/xc_m3_s32.json'],
  ['D 安娜+赛德斯+鹿王+橙酔', 'logs/train/xc_mullD_s32.json'],
  ['C 只留安娜', 'logs/train/xc_mullC_s32.json'],
];

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const stats = (a) => {
  const n = a.length; const m = mean(a);
  const v = a.reduce((s, x) => s + (x - m) ** 2, 0) / (n - 1);
  return { n, m, sd: Math.sqrt(v), se: Math.sqrt(v / n) };
};
// 双尾 p（t 分布，df=n-1）用不完全贝塔的近似：这里 n=32，用 t 表插值足够
const tCdf2 = (t, df) => {
  const x = df / (df + t * t);
  // 正则化不完全贝塔 I_x(df/2, 1/2) —— 用连分式数值积分
  const betacf = (a, b, x0) => {
    const MAXIT = 200; const EPS = 3e-12; const FPMIN = 1e-300;
    let qab = a + b; let qap = a + 1; let qam = a - 1;
    let c = 1; let d = 1 - (qab * x0) / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1 / d; let h = d;
    for (let m = 1; m <= MAXIT; m += 1) {
      const m2 = 2 * m;
      let aa = (m * (b - m) * x0) / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; h *= d * c;
      aa = -((a + m) * (qab + m) * x0) / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
      c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
      d = 1 / d; const del = d * c; h *= del;
      if (Math.abs(del - 1) < EPS) break;
    }
    return h;
  };
  const betai = (a, b, x0) => {
    if (x0 <= 0) return 0;
    if (x0 >= 1) return 1;
    const lbeta = (aa, bb) => {
      const g = (z) => {
        const p = [76.18009172947146, -86.50532032941677, 24.01409824083091,
          -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
        let y = z; let tmp = z + 5.5; tmp -= (z + 0.5) * Math.log(tmp);
        let ser = 1.000000000190015;
        for (let j = 0; j < 6; j += 1) { y += 1; ser += p[j] / y; }
        return -tmp + Math.log((2.5066282746310005 * ser) / z);
      };
      return g(aa) + g(bb) - g(aa + bb);
    };
    const bt = Math.exp(-lbeta(a, b) + a * Math.log(x0) + b * Math.log(1 - x0));
    if (x0 < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x0)) / a;
    return 1 - (bt * betacf(b, a, 1 - x0)) / b;
  };
  return betai(df / 2, 0.5, x);
};

console.log('');
console.log('════════════════════════════════════════════════════════════════════════');
console.log('换牌各臂 vs 不换牌基线 · 同 32 seed 配对（deck 130 vs 11, heur, 3840 局/臂）');
console.log('════════════════════════════════════════════════════════════════════════');
const bs = stats(A);
console.log(`  基线 A 不换牌                        ${bs.m.toFixed(2)} ± ${bs.se.toFixed(2)} (SE, n=${bs.n})`);
console.log('');
for (const [label, path] of arms) {
  const arm = load(path).summary[0].perSeed;
  const d = arm.map((x, i) => x - A[i]);
  const s = stats(d);
  const t = s.m / s.se;
  const p = tCdf2(Math.abs(t), s.n - 1);
  const up = d.filter((x) => x > 0).length;
  const dn = d.filter((x) => x < 0).length;
  const as = stats(arm);
  console.log(`  ${label}`);
  console.log(`    绝对 ${as.m.toFixed(2)}   Δ vs 基线 ${s.m >= 0 ? '+' : ''}${s.m.toFixed(2)}pp   t=${t.toFixed(2)} (df=${s.n - 1})   p=${p < 0.0001 ? '<0.0001' : p.toFixed(4)}`);
  console.log(`    升 ${up} seed / 降 ${dn} seed`);
  console.log('');
}
console.log('════════════════════════════════════════════════════════════════════════');
console.log('梯度（keep 覆盖张数 → 胜率）：40/40=77.67  31/40=72.33  10/40=61.68  3/40=55.19');
console.log('  ⇒ 换牌量越大越亏，单调。换牌机制本身正常（见 tmp_probe_mulligan 起手命中率验证）');
console.log('════════════════════════════════════════════════════════════════════════');
console.log('');
