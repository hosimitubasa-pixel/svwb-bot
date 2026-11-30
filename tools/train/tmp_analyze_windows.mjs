// 解析 logs/train/emblem_window.txt，统计 T 回合内的 PLAY 与「开局是否有纹章」的交叉。
// 目的：验证用户三条纠正在实际窗口里的占比。
import { readFileSync } from 'node:fs';

const path = process.argv[2] || 'logs/train/emblem_window.txt';
const L = readFileSync(path, 'utf8').split(/\r?\n/);

const blocks = [];
let cur = null;
for (const ln of L) {
  if (/^=+\s+\[\d+\/17\]/.test(ln)) { cur = { head: ln.trim(), rows: [] }; blocks.push(cur); continue; }
  if (cur) cur.rows.push(ln);
}

const ANA = /出牌\d+：操量的安纳提玛/;
const SED = /出牌\d+：离合有终/;
const stag = { anaWithEmb: 0, anaNoEmb: 0, sedWithEmb: 0, sedNoEmb: 0 };
const det = [];

for (const b of blocks) {
  let sec = null;
  let emb = null;
  for (const ln of b.rows) {
    if (/^\s+T\s+T\d+/.test(ln)) { sec = 'T'; emb = /纹章=有/.test(ln); continue; }
    if (/^\s+T[+-]1\s+T\d+/.test(ln)) { sec = null; continue; }
    if (sec !== 'T') continue;
    if (ANA.test(ln)) {
      if (emb) stag.anaWithEmb++; else stag.anaNoEmb++;
      det.push(`${b.head}\n      -> 打出安娜提玛（T 回合开局纹章=${emb ? '有' : '无'}）`);
    }
    if (SED.test(ln)) {
      if (emb) stag.sedWithEmb++; else stag.sedNoEmb++;
      det.push(`${b.head}\n      -> 打出赛德斯（T 回合开局纹章=${emb ? '有' : '无'}）`);
    }
  }
}

console.log(`窗口总数: ${blocks.length}`);
console.log(`T 回合打出安娜提玛:  已有纹章 ${stag.anaWithEmb} 次 / 无纹章 ${stag.anaNoEmb} 次`);
console.log(`T 回合打出赛德斯:    已有纹章 ${stag.sedWithEmb} 次 / 无纹章 ${stag.sedNoEmb} 次`);
console.log('');
for (const d of det) console.log(d);
