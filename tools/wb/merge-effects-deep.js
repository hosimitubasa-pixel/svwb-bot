// 嵌套级 effects 合并：**只补缺失路径，绝不覆盖已有值**。
//
// 为什么需要它：`merge-effects.js` 只做**顶层键**判断。目标卡已经有 `effects.onPlay`
// 时，提取器后来补出来的 `effects.onSuperEvolve` 就永远进不去卡库——补了句式也落不了盘。
// 而 `extract-effects.js --write` / `build-cards.js` 是整对象覆盖，会抹掉手写字段，
// 于是「嵌套新键」这一整类数据实际上没有安全通道。
//
// 契约（与 merge-effects.js 同样窄，只是下沉一层）：
//   1. 只在目标**缺这个路径**时补。已有路径一律不动，哪怕值不一样——
//      值不一样的写进「冲突」清单，人工判断，脚本自己绝不改。
//   2. 数组视为一个整体值（modes 这类数组不逐项合并）：已有就跳过。
//   3. 默认 dry-run，`--apply` 才写盘，写盘前备份带时间戳的副本。
//
// 用法：
//   node tools\wb\merge-effects-deep.js --only=10674110            # dry
//   node tools\wb\merge-effects-deep.js --only=10674110 --apply
//   node tools\wb\merge-effects-deep.js                            # dry，全书扫描
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractAll } from './extract-effects.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cardsUrl = path.resolve(here, '../../data/cards/sv-cards.json');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const verbose = argv.includes('--verbose');
const onlyArg = argv.find((a) => a.startsWith('--only='));
const only = onlyArg
  ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim()).filter(Boolean))
  : null;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 把 src 里 dst 缺失的路径补进 dst。
 * @returns {boolean} dst 是否被改动
 */
function mergeMissing(dst, src, prefix, report) {
  let changed = false;
  for (const [k, v] of Object.entries(src)) {
    const p = prefix ? `${prefix}.${k}` : k;
    if (!(k in dst)) {
      dst[k] = v;
      report.added.push(p);
      changed = true;
      continue;
    }
    if (isObj(dst[k]) && isObj(v)) {
      if (mergeMissing(dst[k], v, p, report)) changed = true;
      continue;
    }
    // 路径已存在：值不同只登记，绝不改写。
    if (!same(dst[k], v)) report.conflict.push(p);
  }
  return changed;
}

const raw = fs.readFileSync(cardsUrl, 'utf8');
const cards = JSON.parse(raw);
if (!Array.isArray(cards)) throw new Error('sv-cards.json 顶层不是数组，拒绝继续');

const { annotated } = extractAll(cards);
const byId = new Map(annotated.map((a) => [String(a.card.id), a]));

const rows = []; // { id, name, added: [], conflict: [] }
let touchedCards = 0;

for (const card of cards) {
  const id = String(card.id);
  if (only && !only.has(id)) continue;
  const a = byId.get(id);
  if (!a || !a.effects) continue;

  // 空 effects 的卡直接补整个对象（和键级脚本行为一致）。
  if (!isObj(card.effects)) {
    if (Object.keys(a.effects).length === 0) continue;
    rows.push({ id, name: card.name, added: ['effects(整键)'], conflict: [] });
    touchedCards++;
    if (apply) card.effects = a.effects;
    continue;
  }

  const target = JSON.parse(JSON.stringify(card.effects)); // 先在副本上算，确定要写才回填
  const report = { added: [], conflict: [] };
  const changed = mergeMissing(target, a.effects, 'effects', report);
  if (!report.added.length && !report.conflict.length) continue;
  rows.push({ id, name: card.name, ...report });
  if (changed) {
    touchedCards++;
    if (apply) card.effects = target;
  }
}

const addPaths = rows.reduce((n, r) => n + r.added.length, 0);
const confPaths = rows.reduce((n, r) => n + r.conflict.length, 0);
console.log(`卡库 ${cards.length} 张${only ? `（限定 ${only.size} 张）` : ''}`);
console.log(`${apply ? 'APPLY' : 'DRY-RUN'}：可补 ${touchedCards} 张卡 / ${addPaths} 条路径；冲突（不改写）${confPaths} 条`);

const show = rows.filter((r) => r.added.length || (verbose && r.conflict.length));
if (show.length) {
  console.log('\n--- 逐卡 ---');
  for (const r of show) {
    console.log(`  ${r.id} ${r.name}`);
    for (const p of r.added) console.log(`    + ${p}`);
    for (const p of r.conflict) console.log(`    ≠ ${p}（已有值不同，未改写）`);
  }
}

const onlyConflicts = rows.filter((r) => !r.added.length && r.conflict.length);
if (onlyConflicts.length && !verbose) {
  console.log(`\n（另有 ${onlyConflicts.length} 张卡只有冲突、无可补路径；加 --verbose 看明细）`);
}

if (!apply) {
  console.log('\n（dry-run，未写盘。审查无误后加 --apply）');
  process.exit(0);
}
if (!touchedCards) {
  console.log('\n没有需要写入的卡，未写盘。');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${cardsUrl}.bak-merge-${stamp}`;
fs.copyFileSync(cardsUrl, backup);
console.log(`\n已备份 → ${path.basename(backup)}`);

const text = `${JSON.stringify(cards, null, 2)}\n`;
if (text.includes('\r')) throw new Error('序列化结果含 \\r，拒绝写盘（卡库只允许 LF）');
fs.writeFileSync(cardsUrl, text, 'utf8');
const bytes = Buffer.byteLength(text, 'utf8');
console.log(`已写入 ${path.basename(cardsUrl)}（${bytes.toLocaleString('en-US')} 字节，CR=0）`);
