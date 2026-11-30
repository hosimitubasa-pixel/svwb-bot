import { positionValue, TUNED_VALUE } from '../../src/decide/heuristic.js';
const st = {
  me: { health: 20, board: [], hand: [] },
  opponent: { health: 20, board: [], hand: [] },
};
const w = { ...TUNED_VALUE };
console.log('TUNED_VALUE.selfDamage =', w.selfDamage);
const hp10 = { me: { ...st.me, health: 10 }, opponent: st.opponent };
console.log('HP20 默认   =', positionValue(st, { weights: w }).toFixed(3));
console.log('HP10 默认   =', positionValue(hp10, { weights: w }).toFixed(3));
console.log('HP20 myHpGain=', positionValue(st, { weights: w, myHpGain: true }).toFixed(3));
console.log('HP10 myHpGain=', positionValue(hp10, { weights: w, myHpGain: true }).toFixed(3));
