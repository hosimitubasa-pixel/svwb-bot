// 硬验证：positionValue 里的 evidenceWeight / collabWeight 到底有没有梯度。
// 直接构造最小 state 调用，绕开 bench / rollout 的全部传递层。
import { positionValue, VALUE } from '../../src/decide/heuristic.js';

const side = (evidN, collab) => ({
  health: 20,
  board: [],
  hand: [],
  emblems: [],
  amulets: Array.from({ length: evidN }, () => ({
    uid: `a${Math.random()}`,
    name: '神域的物证',
    attack: 0,
    health: 1,
    tribe: ['证据'],
  })),
  counters: { collab },
});

const mk = (evidN, collab) => ({ me: side(evidN, collab), opponent: side(0, 0) });

console.log('oppUnitDiscount =', VALUE.oppUnitDiscount);
console.log('collabCap       =', VALUE.collabCap);

console.log('\n--- evidenceWeight × 我方证据张数 ---');
for (const w of [0, 5, 60]) {
  const row = [0, 1, 2].map((n) => positionValue(mk(n, 0), { evidenceWeight: w }));
  console.log(`w=${String(w).padStart(2)}  n=0:${row[0].toFixed(2)}  n=1:${row[1].toFixed(2)}  n=2:${row[2].toFixed(2)}  (n=2 − n=0 = ${(row[2] - row[0]).toFixed(2)})`);
}

console.log('\n--- collabWeight × 我方协作值 ---');
for (const w of [0, 1, 6]) {
  const row = [0, 10, 20].map((c) => positionValue(mk(0, c), { collabWeight: w }));
  console.log(`w=${String(w).padStart(2)}  c=0:${row[0].toFixed(2)}  c=10:${row[1].toFixed(2)}  c=20:${row[2].toFixed(2)}  (c=20 − c=0 = ${(row[2] - row[0]).toFixed(2)})`);
}
