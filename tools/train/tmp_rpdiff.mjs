// 两份 tmp_replay.mjs 快照的**逐回合对照**：同一个 seed、同一对手，两个卡组的胜负分叉在哪。
//
// 用法：node tools/train/tmp_rpdiff.mjs <A.json> <B.json> [--watch 10612120]
//
// 口径说明：帧里 `actor` 是**刚行动完**的一方，所以「我方回合末局面」= 最后一条 actor==='me' 的帧，
// 且下一帧 actor==='op'。这里按 turn 聚合，每回合取该 turn 内 actor==='me' 的最后一帧。
import { readFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const pos = argv.filter((a) => !a.startsWith('--'));
const watchIdx = argv.indexOf('--watch');
const WATCH = watchIdx >= 0 ? String(argv[watchIdx + 1] ?? '') : '';
const [fa, fb] = pos;
if (!fa || !fb) {
  console.error('用法: node tools/train/tmp_rpdiff.mjs <A.json> <B.json> [--watch <cardId>]');
  process.exit(1);
}

const load = (f) => {
  const p = JSON.parse(readFileSync(f, 'utf8'));
  const g = p.games?.[0];
  if (!g) throw new Error(`${f} 没有对局`);
  return { p, g };
};

const fieldOf = (side) => {
  if (!side) return null;
  const b = Array.isArray(side.board) ? side.board : [];
  return {
    hp: side.health,
    n: b.length,
    atk: b.reduce((s, u) => s + (Number(u.attack) || 0), 0),
    names: b.map((u) => `${u.name}${u.canAttack ? '*' : ''}${u.attack}/${u.health}`).join(' '),
    hand: side.handCount,
    combo: side.combo ?? 0,
    res: side.resource,
  };
};

// 每回合我方最后一次行动后的局面
const byTurn = (steps) => {
  const out = new Map();
  for (const s of steps) {
    const t = Number(s.turn) || 0;
    if (s.actor !== 'me') continue;
    out.set(t, { frame: s.i, me: fieldOf(s.me), op: fieldOf(s.op), text: s.actionText });
  }
  return out;
};

const A = load(fa);
const B = load(fb);
const ta = byTurn(A.g.steps);
const tb = byTurn(B.g.steps);
const allTurns = [...new Set([...ta.keys(), ...tb.keys()])].sort((x, y) => x - y);

const RES = { me: '胜', opponent: '负', draw: '平' };
const pad = (s, n) => String(s).padEnd(n);
const cell = (x) => (x ? `${x.hp}血 ${x.n}体/${x.atk}攻 ${x.hand}手${x.combo ? ` 连${x.combo}` : ''}` : '—');

console.log(`A = deck ${A.p.deck} (${A.p.deckName})  ${RES[A.g.result] ?? A.g.result}  ${A.g.steps.length} 帧`);
console.log(`B = deck ${B.p.deck} (${B.p.deckName})  ${RES[B.g.result] ?? B.g.result}  ${B.g.steps.length} 帧`);
console.log(`seed ${A.g.seed} / ${B.g.seed}   对手 deck ${A.p.oppDeck} (${A.p.oppName})`);
console.log('');

// 血量轨迹：只看双方主战者，最直观
const hpTrail = (steps) => {
  // 终局帧带 terminal，血量取最后一条含 terminal 的帧之前的 before 快照
  const out = [];
  let last = null;
  for (const s of steps) {
    if (s.me) last = s;
  }
  return last;
};

console.log('=== 逐回合（我方行动结束时） ===');
console.log(pad('T', 3) + pad('A 我方', 26) + pad('A 敌方', 22) + '| ' + pad('B 我方', 26) + 'B 敌方');
console.log('-'.repeat(110));
for (const t of allTurns) {
  const a = ta.get(t);
  const b = tb.get(t);
  const mark = a && b ? ' ' : a ? '<' : '>';
  console.log(
    pad(t, 3)
    + pad(cell(a?.me), 26) + pad(cell(a?.op), 22)
    + '| ' + pad(cell(b?.me), 26) + cell(b?.op)
    + (mark === '<' ? '   ← A 多打一回合' : mark === '>' ? '   ← B 多打一回合' : ''),
  );
}

// 终局
const termOf = (g) => {
  const last = g.steps[g.steps.length - 1];
  const t = last?.terminal;
  return {
    turn: last?.turn,
    hpMe: last?.me?.health,
    hpOp: last?.op?.health,
    reason: t?.reason ?? t?.winner ?? JSON.stringify(t ?? null).slice(0, 120),
  };
};
const ea = termOf(A.g);
const eb = termOf(B.g);
console.log('');
console.log('=== 终局 ===');
console.log(`A: t${ea.turn}  我 ${ea.hpMe} / 敌 ${ea.hpOp}   reason=${ea.reason}`);
console.log(`B: t${eb.turn}  我 ${eb.hpMe} / 敌 ${eb.hpOp}   reason=${eb.reason}`);

// 指定卡的出场帧
if (WATCH) {
  for (const [tag, src] of [['A', A.g], ['B', B.g]]) {
    const hits = src.steps.filter((s) => {
      const nm = JSON.stringify(s.action ?? '');
      return s.actor === 'me' && nm.includes(WATCH);
    });
    console.log('');
    console.log(`=== ${tag} 打出 ${WATCH} 的帧（${hits.length} 次）===`);
    for (const h of hits) {
      console.log(`  t${h.turn} frame ${h.i}  我 ${h.me?.health}血 场${h.me?.board?.length}体 敌 ${h.op?.health}血 场${h.op?.board?.length}体  — ${h.actionText}`);
    }
  }
}
