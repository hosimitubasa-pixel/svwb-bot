// 安娜纹章触发账：把快照里「我方每个回合结束时的连击 / 纹章在不在 / 手牌还有几张」摊平，
// 直接看 buff 为什么凑不满 3 次。纹章是【吟唱_3】，每回合结束 combo>=3 才算 1 次。
import { readFileSync } from 'node:fs';

const FILE = process.argv[2] || 'tmp_ana19.json';
const ANA = '10714110';
const d = JSON.parse(readFileSync(FILE, 'utf8'));
const RES = { me: '胜', opponent: '负', draw: '平' };

for (const g of d.games ?? []) {
  const steps = g.steps ?? [];
  let evolveTurn = null;
  let anaPlayTurn = null;
  const ends = [];
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (s.activePlayer !== 'me') continue;
    const a = s.action ?? {};
    if (a.type === 'PLAY_CARD' && String(a.cardId) === ANA && anaPlayTurn == null) anaPlayTurn = s.turn;
    if (a.type === 'EVOLVE') {
      const bid = String(s.me?.board?.[a.attackerIndex]?.cardId ?? '');
      if (bid === ANA && evolveTurn == null) evolveTurn = s.turn;
    }
    if (a.type === 'END_TURN') {
      // 快照帧存的是「动作之后」的状态，结束回合这一帧 combo 已经被清零，
      // 真正要读的是上一个我方帧（＝最后一张牌打出之后）的连击。
      let prev = null;
      for (let k = i - 1; k >= 0; k -= 1) {
        if (steps[k].activePlayer === 'me') { prev = steps[k]; break; }
        if (steps[k].activePlayer === 'opponent') break;
      }
      const src = prev ?? s;
      const em = (src.me?.emblems ?? []).some((e) => String(e?.name ?? '').includes('安纳提玛'));
      const combo = Number(src.me?.combo) || 0;
      const hand = (src.me?.hand ?? []).length;
      const pp = Number(src.me?.resource) || 0;
      const usable = (src.me?.hand ?? []).filter((c) => (Number(c?.cost) || 0) <= pp).length;
      ends.push({ turn: s.turn, combo, em, hand, usable, pp, buff: em && combo >= 3 });
    }
  }
  const buffs = ends.filter((e) => e.buff).length;
  console.log(`\n=== seed ${g.seed} ${RES[g.result] ?? g.result} ｜ 安娜 出${anaPlayTurn ?? '—'} 进${evolveTurn ?? '—'} ｜ buff ${buffs} 次 ===`);
  console.log('t   combo  纹章  手牌  可打  pp   buff');
  for (const e of ends) {
    const mark = e.em ? (e.buff ? ' ✓buff' : (e.combo === 2 ? ' ←差1' : '')) : '';
    console.log(
      String(e.turn).padStart(2) + String(e.combo).padStart(7)
      + String(e.em ? '有' : '—').padStart(6)
      + String(e.hand).padStart(6) + String(e.usable).padStart(6) + String(e.pp).padStart(5) + mark,
    );
  }
}
