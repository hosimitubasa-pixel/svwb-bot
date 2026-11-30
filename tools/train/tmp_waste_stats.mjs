// 量化「可攻却不攻击」「安娜白板」「突进不换怪」三类浪费。
// 用法：node tools/train/tmp_waste_stats.mjs <快照.json> [...更多]
import { readFileSync } from 'node:fs';

const ANA = '10714110';
const ANA_EMBLEM = '安纳提玛';
const files = process.argv.slice(2);
if (!files.length) {
  console.error('用法: node tools/train/tmp_waste_stats.mjs <快照.json> ...');
  process.exit(1);
}

const tot = {
  games: 0, wins: 0,
  // 可攻未攻击
  idleUnits: 0, idleAtk: 0, idleTurns: 0, myTurns: 0,
  // 安娜白板：非进化回合打出 / 整局打出未进化张数
  anaPlays: 0, anaPlaysNoEvoTurn: 0, evoTurnSum: 0, evoTurnN: 0,
  // 突进随从可攻未攻击
  rushUnits: 0, rushAtk: 0,
  // 纹章非安娜时把 combo 打过 3 的次数
  comboNoAnaEmblemTurns: 0, comboNoAnaEmblemExcess: 0,
  // 森林的奥秘在无安娜纹章时打出
  secretNoAna: 0,
};

for (const f of files) {
  const d = JSON.parse(readFileSync(f, 'utf8'));
  for (const g of d.games ?? []) {
    tot.games += 1;
    if (g.result === 'me') tot.wins += 1;
    const steps = g.steps ?? [];

    // 本局进化回合（先手 T5 / 后手 T4 难以从快照判定，用「我方第一次进化发生的回合」近似）
    let firstEvoTurn = null;
    for (const s of steps) {
      if (s.activePlayer !== 'me') continue;
      const t = String(s.actionText ?? '');
      if (/^进化|^超进化|进化「/.test(t)) { firstEvoTurn = s.turn; break; }
    }
    if (firstEvoTurn != null) { tot.evoTurnSum += firstEvoTurn; tot.evoTurnN += 1; }

    // 逐回合检查：我方最后一次「结束回合」前，场上是否有 still canAttack 的随从
    const myEndIdx = [];
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i];
      if (s.activePlayer === 'me' && s.action?.type === 'END_TURN') myEndIdx.push(i);
    }
    for (const i of myEndIdx) {
      // 找该 END_TURN 之前最后一个我方帧
      let prev = null;
      for (let k = i - 1; k >= 0; k -= 1) {
        if (steps[k].activePlayer === 'me') { prev = steps[k]; break; }
        if (steps[k].activePlayer === 'opponent') break;
      }
      if (!prev) continue;
      tot.myTurns += 1;
      const idle = (prev.me?.board ?? []).filter((u) => u?.canAttack);
      if (idle.length) {
        tot.idleTurns += 1;
        tot.idleUnits += idle.length;
        tot.idleAtk += idle.reduce((a, u) => a + (Number(u?.attack) || 0), 0);
        const rush = idle.filter((u) => (u?.keywords ?? []).includes('突进'));
        tot.rushUnits += rush.length;
        tot.rushAtk += rush.reduce((a, u) => a + (Number(u?.attack) || 0), 0);
      }
      // 纹章不是安娜纹章却把 combo 打过 3
      const embs = (prev.me?.emblems ?? []).map((e) => String(e?.name ?? ''));
      const hasAna = embs.some((n) => n.includes(ANA_EMBLEM));
      const combo = Number(prev.me?.combo) || 0;
      if (embs.length && !hasAna && combo > 3) {
        tot.comboNoAnaEmblemTurns += 1;
        tot.comboNoAnaEmblemExcess += combo - 3;
      }
    }

    // 安娜：打出次数 / 其中在「非进化回合」打出的
    for (const s of steps) {
      if (s.activePlayer !== 'me') continue;
      const a = s.action ?? {};
      if (a.type === 'PLAY_CARD' && String(a.cardId) === ANA) {
        tot.anaPlays += 1;
        if (firstEvoTurn == null || s.turn < firstEvoTurn) tot.anaPlaysNoEvoTurn += 1;
      }
      // 森林的奥秘（0费）在无安娜纹章的回合打出
      if (a.type === 'PLAY_CARD' && /森林的奥秘/.test(String(s.actionText ?? ''))) {
        const embs = (s.me?.emblems ?? []).map((e) => String(e?.name ?? ''));
        if (!embs.some((n) => n.includes(ANA_EMBLEM))) tot.secretNoAna += 1;
      }
    }
  }
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '—');
console.log(`对局 ${tot.games}（胜 ${tot.wins}，${pct(tot.wins, tot.games)}）`);
console.log(`\n【可攻未攻击】我方回合 ${tot.myTurns}，其中 ${tot.idleTurns} 个回合结束时场上还有可攻随从（${pct(tot.idleTurns, tot.myTurns)}）`);
console.log(`  累计浪费 ${tot.idleUnits} 个随从、${tot.idleAtk} 点攻击力（均 ${(tot.idleAtk / Math.max(1, tot.games)).toFixed(2)}/局）`);
console.log(`  其中带【突进】的 ${tot.rushUnits} 个 / ${tot.rushAtk} 点攻击力`);
console.log(`\n【安娜】打出 ${tot.anaPlays} 张，其中 ${tot.anaPlaysNoEvoTurn} 张在首次进化之前打出（${pct(tot.anaPlaysNoEvoTurn, tot.anaPlays)}）`);
console.log(`  首次进化回合：均值 ${(tot.evoTurnSum / Math.max(1, tot.evoTurnN)).toFixed(2)}（${tot.evoTurnN} 局）`);
console.log(`\n【无安娜纹章却打满连击】${tot.comboNoAnaEmblemTurns} 个回合 combo>3，超出 ${tot.comboNoAnaEmblemExcess} 次`);
console.log(`【森林的奥秘·无安娜纹章时打出】${tot.secretNoAna} 次`);
