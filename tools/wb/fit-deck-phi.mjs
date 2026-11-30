// 每套卡组一套 Φ —— 按卡组机制机械生成 `phi` 覆盖项。
//
// 为什么不是「每套卡组各扫一遍旋钮」：
//   全池配对扫描已经证明，除 sigilWeight 之外的旋钮在 1200~2000 局/格下全是平的
//   （见 heuristic.js TUNED_VALUE 上方那段注释）。逐卡组调参会把噪声当信号写进
//   数据文件，下次评测再复现不出来，最后没人知道哪个值是真的。所以这里的做法是
//   **特征 → 权重**的可审计映射：卡组里出现什么机制，就给 Φ 开对应的定价项。
//
// 目前只有一条规则，也是唯一有 A4 形态大样本实证的一条：
//   土之印（护符 stack）密度够高 ⇒ sigilWeight > 0。
//   依据：土之印存在护符的 `stack` 字段上，既不在 board 也不在 health，
//   旧 Φ 对它定价为 0 —— 这是**结构性漏项**，不是调参问题。
//   实测（svwb-巫师-16，A4 12 步，4 seed 配对）：61.27% → 69.45%（+8.18 pp）。
//
// 特征的取法（刻意收窄）：只数**产生**土之印的卡 ——
//   「使自己的战场上的土之印+N」「土之印数」这类表述。
//   「【土之秘术_N】」是消费方，它本身不产生 stack；把它算进密度会在
//   只有消费者、没有载体的卡组里误开 sigilWeight（给恒定 0 的量定价 ⇒ 纯噪声）。
//
// 用法：
//   node tools/wb/fit-deck-phi.mjs            # 只统计，打印表
//   node tools/wb/fit-deck-phi.mjs --write    # 落盘 phi 字段
//   --threshold=N   产生者张数阈值（默认 6，即 40 张卡组里的 15%）
import fs from 'node:fs';
import path from 'node:path';

const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const WRITE = process.argv.includes('--write');
// 阈值取 12 张（40 张卡组的 30%）不是拍的，是实测边界：
//   产生者 ≥ 12 的 5 套 —— 巫师-04(23) / 巫师-10(19) / 巫师-16(19) / 巫师-05(12) / 巫师-15(12)
//     —— 逐一跑过 A4 1200 局配对，sg1.5 相对 tuned 是 +7.31 / +6.00 / +8.18 / +0.33 / +8.00 pp
//        （0.33 那套是 tuned 已经 75.00% 的近饱和卡组，不是负收益）；
//   产生者 < 12 的 4 套 —— 巫师-03(9) / 巫师-12(8) / 巫师-06(6) / 巫师-14(6) —— 没测过。
// 阈值正好落在「测过 / 没测过」之间，所以规则只覆盖有实证的部分，不外推。
const THRESHOLD = Number(arg('threshold', '12'));
if (!Number.isFinite(THRESHOLD) || THRESHOLD < 0) {
  process.stderr.write('--threshold 必须是非负数字\n');
  process.exit(4);
}
// 开 sigilWeight 时给多少：1.5 是扫描出来的平台起点（1.0→1.5 有增益，1.5 之后平）。
// 写死在这里而不是扫一遍，因为扫参就是上面说的那件事。
const SIGIL_WEIGHT = 1.5;

const ROOT = new URL('../../', import.meta.url);
const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, ROOT), 'utf8'));

const cards = readJson('data/cards/sv-cards.json');
const byId = new Map(cards.map((c) => [String(c.id), c]));
const byName = new Map(cards.map((c) => [c.name, c]));

// 「产生土之印」= 文本里出现「土之印+N」或「土之印数」（后者是读取，说明卡组真的靠它结算）。
const PRODUCE = /土之印\s*\+\s*\d|土之印数/;
const isProducer = (c) => PRODUCE.test(`${c?.text ?? ''}${c?.skillText ?? ''}`);

const decksDir = new URL('data/decks/', ROOT);
const files = fs.readdirSync(decksDir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();

const rows = [];
for (const f of files) {
  const raw = fs.readFileSync(new URL(f, decksDir), 'utf8');
  let deck;
  try {
    deck = JSON.parse(raw);
  } catch {
    continue;
  }
  const list = Array.isArray(deck?.cards) ? deck.cards : Array.isArray(deck?.decklist) ? deck.decklist : [];
  if (!list.length) continue;
  let producers = 0;
  let total = 0;
  const names = [];
  for (const e of list) {
    const c = (e.id != null ? byId.get(String(e.id)) : null) ?? byName.get(e.name);
    const n = Number(e.count ?? 1) || 0;
    total += n;
    if (c && isProducer(c) && n > 0) {
      producers += n;
      names.push(`${c.name}×${n}`);
    }
  }
  const pct = total > 0 ? (producers / total) * 100 : 0;
  const shouldSigil = producers >= THRESHOLD && producers > 0;
  const prev = deck?.phi && typeof deck.phi === 'object' ? deck.phi : null;
  rows.push({ f, deck, raw, producers, total, pct, shouldSigil, names, prev });
}

// ── 打印 ────────────────────────────────────────────────────────────────
const on = rows.filter((r) => r.shouldSigil).sort((a, b) => b.pct - a.pct);
const off = rows.filter((r) => !r.shouldSigil && r.producers > 0).sort((a, b) => b.pct - a.pct);
console.log(`卡组 ${rows.length} 套 · 阈值 ${THRESHOLD} 张 ⇒ 开 sigilWeight=${SIGIL_WEIGHT} 的 ${on.length} 套\n`);
console.log('【开 sigilWeight】');
for (const r of on) {
  console.log(`  ${r.f.padEnd(22)} 产生者 ${String(r.producers).padStart(2)}/${r.total} = ${r.pct.toFixed(1).padStart(5)}%  ${r.names.join(', ')}`);
}
if (off.length) {
  console.log('\n【有产生者但未达阈值（保持 baseline）】');
  for (const r of off) {
    console.log(`  ${r.f.padEnd(22)} 产生者 ${String(r.producers).padStart(2)}/${r.total} = ${r.pct.toFixed(1).padStart(5)}%  ${r.names.join(', ')}`);
  }
}
const prevWith = rows.filter((r) => r.prev);
if (prevWith.length) {
  console.log('\n【已带 phi 字段的卡组】');
  for (const r of prevWith) console.log(`  ${r.f.padEnd(22)} phi=${JSON.stringify(r.prev)}`);
}

if (!WRITE) {
  console.log('\n（未写盘；加 --write 落盘）');
  process.exit(0);
}

// ── 落盘 ────────────────────────────────────────────────────────────────
// 只动 phi / phiSource 两个键，其余内容原样保留（重新 stringify 会重排格式，
// 所以这里用「从原文尾部插入」的方式最小化 diff 风险）。
let changed = 0;
let cleared = 0;
for (const r of rows) {
  const { deck, raw, f } = r;
  const wantPhi = r.shouldSigil ? { sigilWeight: SIGIL_WEIGHT } : null;
  const wantSrc = r.shouldSigil
    ? `土之印产生者 ${r.producers}/${r.total} = ${r.pct.toFixed(1)}% ≥ 阈值 ${THRESHOLD} 张 ⇒ sigilWeight=${SIGIL_WEIGHT}`
    : null;
  const had = r.prev !== null;
  const same = had && wantPhi && JSON.stringify(r.prev) === JSON.stringify(wantPhi);
  if (same) continue;
  if (!wantPhi && !had) continue;
  // 用对象改键再整体写：键序保持（phi/phiSource 追加在末尾），缩进与原文件一致（2 空格）。
  const next = { ...deck };
  if (wantPhi) {
    next.phi = wantPhi;
    next.phiSource = wantSrc;
  } else {
    delete next.phi;
    delete next.phiSource;
  }
  // 尾换行按原文件来：全池 127 套里 81 套没有尾换行、46 套有，统一加 \n 会制造
  // 与本次改动无关的整文件 diff（行数不变但最后一行变），review 时全是噪声。
  const hadTrail = raw.endsWith('\n');
  const out = JSON.stringify(next, null, 2) + (hadTrail ? '\n' : '');
  fs.writeFileSync(new URL(f, decksDir), out, 'utf8');
  if (wantPhi) changed += 1;
  else cleared += 1;
}
console.log(`\n写入 ${changed} 套，清除 ${cleared} 套`);
