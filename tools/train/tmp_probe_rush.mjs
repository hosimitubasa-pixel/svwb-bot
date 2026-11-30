// 探针：快照里的我方随从单位是否带 keywords/grants/canAttack/attacksLeft ——
// `rollout.js` 新增的 `rushIdlePenalty` 靠这几个字段判「闲置的突进」。
// 用法：node tools/train/tmp_probe_rush.mjs tmp_ana19.json
import fs from 'node:fs';

const file = process.argv[2] ?? 'tmp_ana19.json';
const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
const keysSeen = new Map();
let rushUnits = 0;
let rushIdle = 0;
const samples = [];
for (const g of snap.games ?? []) {
  for (const st of g.steps ?? []) {
    const board = st?.me?.board;
    if (!Array.isArray(board)) continue;
    for (const u of board) {
      for (const k of Object.keys(u ?? {})) keysSeen.set(k, (keysSeen.get(k) ?? 0) + 1);
      const kws = Array.isArray(u?.keywords) ? u.keywords : [];
      const grs = Array.isArray(u?.grants) ? u.grants : [];
      const isRush = kws.includes('突进') || (grs.includes('rush') && !grs.includes('canHitLeader'));
      if (!isRush) continue;
      rushUnits += 1;
      const idle = u?.hasAttackedThisTurn !== true && u?.hasAttacked !== true
        && u?.canAttack !== false
        && (u?.attacksLeft === undefined || Number(u.attacksLeft) !== 0);
      if (idle) rushIdle += 1;
      if (samples.length < 6) {
        samples.push({
          name: u?.name, keywords: kws, grants: grs,
          canAttack: u?.canAttack, attacksLeft: u?.attacksLeft,
          hasAttacked: u?.hasAttacked, hasAttackedThisTurn: u?.hasAttackedThisTurn,
          idle,
        });
      }
    }
  }
}
console.log('[字段出现次数]');
for (const [k, v] of [...keysSeen.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(22)} ${v}`);
}
console.log(`\n[突进单位] 共 ${rushUnits} 个帧例，其中「可动未动」${rushIdle} 个`);
console.log('[样本]');
for (const s of samples) console.log(' ', JSON.stringify(s));
