// 把指定位次回合的我方动作 + 当时手牌/场面摊平，用于和用户口述的错误逐条核对。
// 用法：node tools/train/tmp_dump_turns.mjs <快照.json> <seed> [起始回合] [结束回合]
import { readFileSync } from 'node:fs';

const [file, seedArg, fromArg, toArg] = process.argv.slice(2);
const SEED = Number(seedArg);
const FROM = Number(fromArg ?? 4);
const TO = Number(toArg ?? 9);
const d = JSON.parse(readFileSync(file, 'utf8'));
const g = (d.games ?? []).find((x) => Number(x.seed) === SEED);
if (!g) {
  console.error(`没有 seed ${SEED}`);
  process.exit(1);
}
const RES = { me: '胜', opponent: '负', draw: '平' };
const cardStr = (c) => `${c.name}(${c.cost})`;

for (const s of g.steps ?? []) {
  if (s.turn < FROM || s.turn > TO) continue;
  if (s.activePlayer !== 'me') continue;
  const hand = (s.me?.hand ?? []).map(cardStr).join(' ');
  const board = (s.me?.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health}${u.canAttack ? '·可攻' : ''})`).join(' ');
  const opp = (s.op?.board ?? []).map((u) => `${u.name}(${u.attack}/${u.health})`).join(' ');
  const em = (s.me?.emblems ?? []).map((e) => e.name).join(',');
  console.log(
    `T${s.turn} combo=${s.me?.combo} pp=${s.me?.resource} hp=${s.me?.health}/${s.op?.health}`
    + ` | ${s.actionText || s.action?.type}`
    + (em ? ` 纹章[${em}]` : ''),
  );
  console.log(`      手: ${hand}`);
  console.log(`      我场: ${board || '空'}`);
  console.log(`      敌场: ${opp || '空'}`);
}
console.log(`\n(${file} seed ${SEED} ${RES[g.result] ?? g.result})`);
