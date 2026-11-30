// 独立验证：直接从回放 HTML 的帧数据里读 `counters.combo`，确认单回合连击上限。
//
// 目的：`tmp_comboover.mjs`（逐帧采样，峰值 3）与 `tmp_te_behavior.mjs`（报连击峰 14/11）
// 结论冲突。回放帧是用户自己也能在浏览器里核对的物证，用它做第三方裁判。
//
// 用法：node tools/train/tmp_combo_replay.mjs --file logs/replays/replay_20260201_g4_pair.html
import { readFileSync } from 'node:fs';

const A = process.argv.slice(2);
const arg = (k, d) => {
  const i = A.indexOf(`--${k}`);
  return i >= 0 ? A[i + 1] : d;
};
const FILE = arg('file', 'logs/replays/replay_20260201_g4_pair.html');

const html = readFileSync(FILE, 'utf8');
const m = html.match(/window\.__REPLAY__\s*=\s*(\{[\s\S]*?\});?\s*<\/script>/);
if (!m) throw new Error('找不到 window.__REPLAY__');
const rep = JSON.parse(m[1]);

// 帧里 combo 可能出现的几个位置，按优先级找
const comboOf = (st) => {
  if (!st || typeof st !== 'object') return null;
  const cands = [
    st.me?.counters?.combo,
    st.state?.me?.counters?.combo,
    st.players?.[0]?.counters?.combo,
    st.me?.combo,
  ];
  for (const v of cands) if (v != null && Number.isFinite(Number(v))) return Number(v);
  return null;
};

const walk = (o, out, depth = 0) => {
  if (!o || typeof o !== 'object' || depth > 6) return;
  out.push(o);
  for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, out, depth + 1);
};

console.log(`deck ${rep.deck} vs ${rep.oppDeck}｜${rep.games.length} 局｜文件 ${FILE}\n`);

for (const g of rep.games) {
  const steps = Array.isArray(g.steps) ? g.steps : [];
  let peak = 0;
  let peakTurn = null;
  let samples = 0;
  const perTurn = new Map();
  for (const s of steps) {
    const objs = [];
    walk(s, objs);
    for (const o of objs) {
      const c = comboOf(o);
      if (c == null) continue;
      samples += 1;
      const t = Number(s.turn ?? s.T ?? s.step?.turn ?? 0);
      if (c > peak) { peak = c; peakTurn = t; }
      perTurn.set(t, Math.max(perTurn.get(t) ?? 0, c));
    }
  }
  const turns = [...perTurn.keys()].sort((a, b) => a - b);
  console.log(`### ${g.label}（seed ${g.seed}）结果 ${g.result}｜${steps.length} 步｜combo 采样 ${samples} 次`);
  console.log(`  单局 combo 峰值 ${peak}（T${peakTurn}）`);
  console.log('  逐回合峰值：' + (turns.map((t) => `T${t}:${perTurn.get(t)}`).join(' ') || '（无）'));
  console.log('');
}
