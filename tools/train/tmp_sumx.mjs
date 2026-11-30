// 交叉测试汇总：把 tmp_std3.mjs 产出的报告文件（`--out`）压成一张表。
// 之所以用 node 而不是 pwsh：`pwsh -Command` 传中文正则在 PowerShell 5.1 下会被转码，
// 匹配「进化后 t5+」这类行会静默失败（实测所有列都变 '-'）。
//
// 用法：node tools/train/tmp_sumx.mjs <对手索引>=<报告文件> ...
import { readFileSync, existsSync } from 'node:fs';

const specs = process.argv.slice(2);
if (!specs.length) {
  console.error('用法: node tools/train/tmp_sumx.mjs 11=tmp_std3_base_v3.log 57=tmp_x130v3_57.log ...');
  process.exit(2);
}

const pick = (txt, re) => {
  const m = txt.match(re);
  return m ? m[1] : '-';
};

const rows = [];
for (const spec of specs) {
  const eq = spec.indexOf('=');
  const opp = spec.slice(0, eq);
  const file = spec.slice(eq + 1);
  if (!existsSync(file)) {
    rows.push({ opp, note: '缺少文件 ' + file });
    continue;
  }
  const txt = readFileSync(file, 'utf8');
  // 第一行形如 `[汇总] deck130 vs deck11 24 局：胜18 负6 平0 ...`
  const res = txt.match(/：胜(\d+) 负(\d+) 平(\d+)/);
  const w = res ? Number(res[1]) : 0;
  const l = res ? Number(res[2]) : 0;
  const d = res ? Number(res[3]) : 0;
  const rate = (100 * w) / Math.max(1, w + l + d);
  // 进化后那一行的白送率与净值
  const post = txt.match(/进化后 t5\+[\s\S]{0,200}?白送率([\d.]+)%/);
  const netLine = txt.match(/进化后 t5\+[^\n]*\n?/);
  const net = netLine ? pick(netLine[0], /\s(-?\d+)\s+\(交易/) : '-';
  rows.push({
    opp: 'd' + opp,
    w, l, d,
    rate: rate.toFixed(1),
    net,
    give: post ? post[1] : '-',
    fire: pick(txt, /=\s*([\d.]+)%\s*\[目标/),
    avoid: pick(txt, /可避免\*\*\s*(\d+)\s*次/),
    imposs: pick(txt, /不可达\*\*\s*(\d+)\s*次/),
    upper: pick(txt, /上限 ≈\s*([\d.]+)%/),
    ovf: pick(txt, /预测溢出\s*(\d+)\s*张/),
    h9: pick(txt, /满手\(9\)回合数\s*(\d+)/),
  });
}

const head = ['对手', '战绩', '胜率', '进化后净值', '白送率', '触发率', '可避免', '不可达', '上限', '溢出', '满手回合'];
const body = rows.map((r) => (r.note
  ? [r.opp, r.note]
  : [r.opp, `${r.w}-${r.l}`, `${r.rate}%`, r.net, `${r.give}%`, `${r.fire}%`,
    r.avoid, r.imposs, `${r.upper}%`, r.ovf, r.h9]));

// 用显示宽度对齐（中文按 2 列算）
const width = (s) => [...String(s)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0);
const cols = Math.max(...body.map((b) => b.length), head.length);
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));
const widths = [];
for (let c = 0; c < cols; c += 1) {
  widths[c] = Math.max(width(head[c] ?? ''), ...body.map((b) => width(b[c] ?? '')));
}
console.log(head.map((h, i) => pad(h, widths[i])).join('  '));
console.log(widths.map((n) => '-'.repeat(n)).join('  '));
for (const b of body) console.log(b.map((v, i) => pad(v, widths[i])).join('  '));
