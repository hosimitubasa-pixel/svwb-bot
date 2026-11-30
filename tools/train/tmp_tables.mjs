// 一次性：按修改时间列出所有 V 表（含未部署的实验表），用于回答「上一次训练是哪个」。
import fs from 'node:fs';

const rows = [];
function scan(dir, pred) {
  for (const f of fs.readdirSync(dir)) {
    if (!pred(f)) continue;
    const p = `${dir}/${f}`;
    let j;
    try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
    if (!j.names) continue;
    const t = j.train || {};
    const meta = j.meta || {};
    rows.push({
      m: fs.statSync(p).mtime.toISOString().slice(0, 16).replace('T', ' '),
      f,
      dim: j.names.length,
      deck: t.deckIndex ?? '',
      games: t.games ?? meta.games ?? '',
      samples: meta.samples ?? j.samples ?? '',
      acc: meta.holdoutPairAcc ?? j.holdoutPairAcc ?? '',
      t: j.t ?? '',
      w: Math.round(j.w.reduce((a, x) => a + Math.abs(x), 0) * 100) / 100,
    });
  }
}
scan('data', (f) => f.startsWith('phi-learned'));
scan('logs/train', (f) => f.startsWith('phi_v3_') || f.startsWith('phi_combo_'));

rows.sort((a, b) => (a.m < b.m ? -1 : 1));
for (const r of rows) {
  const acc = typeof r.acc === 'number' ? r.acc.toFixed(4) : r.acc;
  console.log([r.m, r.f, `dim=${r.dim}`, `deck=${r.deck}`, `games=${r.games}`, `samples=${r.samples}`, `acc=${acc}`, `t=${r.t}`, `|w|=${r.w}`].join('  '));
}
