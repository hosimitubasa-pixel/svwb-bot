import fs from "node:fs";
const rd = p => JSON.parse(fs.readFileSync(new URL("../../" + p, import.meta.url), "utf8"));
function pair(pA, pB, la, lb) {
  const A = rd(pA), B = rd(pB);
  const a = A.summary[0].perSeed, b = B.summary[0].perSeed;
  const n = Math.min(a.length, b.length);
  const d = []; for (let i = 0; i < n; i++) d.push(a[i] - b[i]);
  const mean = d.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const se = sd / Math.sqrt(n);
  console.log(`${la} vs ${lb}`);
  console.log(`  A ${a.slice(0,n).map(x=>x.toFixed(2)).join("/")}  B ${b.slice(0,n).map(x=>x.toFixed(2)).join("/")}`);
  console.log(`  diff ${mean >= 0 ? "+" : ""}${mean.toFixed(2)} ± ${se.toFixed(2)}  t=${(mean/se).toFixed(2)}  n=${n} seeds`);
  return { a, b, n };
}
const r1 = pair("logs/tmp_bench_cb_s5-8.json", "logs/tmp_bench_oldevo_s5-8.json", "新牌表(连击妖)", "旧牌表(进化妖)");
const r2 = pair("logs/tmp_bench_cb_s9-12.json", "logs/tmp_bench_oldevo_s9-12.json", "新牌表(连击妖)", "旧牌表(进化妖)");
const allA = [...r1.a, ...r2.a], allB = [...r1.b, ...r2.b];
const d = allA.map((x, i) => x - allB[i]);
const m = d.reduce((s, x) => s + x, 0) / d.length;
const sdd = Math.sqrt(d.reduce((s, x) => s + (x - m) ** 2, 0) / (d.length - 1));
const see = sdd / Math.sqrt(d.length);
console.log(`合并 8 seeds: 新 ${(allA.reduce((s,x)=>s+x,0)/8).toFixed(2)} vs 旧 ${(allB.reduce((s,x)=>s+x,0)/8).toFixed(2)}  diff ${m>=0?"+":""}${m.toFixed(2)} ± ${see.toFixed(2)}  t=${(m/see).toFixed(2)} (${d.length*120} 局/臂)`);
