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
  console.log(`${la} vs ${lb}: ${a.slice(0,n).map(x=>x.toFixed(2)).join("/")} vs ${b.slice(0,n).map(x=>x.toFixed(2)).join("/")}`);
  console.log(`  diff ${mean >= 0 ? "+" : ""}${mean.toFixed(2)} ± ${se.toFixed(2)}  t=${(mean/se).toFixed(2)}  n=${n} seeds (${n*120} 局/臂)`);
}
pair("logs/tmp_bench_cb_s5-8.json", "logs/tmp_bench_cb_oldtab_s5-8.json", "blend V", "旧 V 表");
