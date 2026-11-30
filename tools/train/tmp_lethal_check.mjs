// 斩杀判断准确率：用**不依赖模拟器精度**的硬判据测漏杀。
//
// 判据：enumerateActions 里出现 {type:'ATTACK', targetKind:'LEADER'}，说明该随从
// 当回合确实能打脸（legality.js L284 已经替我把「守护阻挡」算掉了——对手有守护时
// 根本不会产出 LEADER 目标）。而每个随从一回合只能攻击一次，所以
//     lb = Σ 这些随从的攻击力
// 就是「全部打脸」能打出的伤害，不多不少。于是
//     lb >= 对手血量  ⇒ 本回合**一定**能斩杀
// 这是严格成立的，不需要信任伤害结算。反过来 lb < 血量仍可能靠法术斩杀，
// 所以本探针只能测「漏杀」（明确的机会没抓住），测不了「误判」。
//
// 漏杀定义：某回合出现 lb >= 血量的决策点，但该回合以 END_TURN 收尾时对手还活着。

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { solveTurn } from '../../src/decide/deepsearch.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';
import { positionValue, KEYWORD_VALUE } from '../../src/decide/heuristic.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return dflt;
  return process.argv[i + 1];
}

const GAMES = Number(arg('--games', 400));
const DECKS = String(arg('--decks', '63')).split(',').map(Number).filter(Number.isInteger);
const PLAN = process.argv.includes('--lethal-plan');
const OPP_PLAN = process.argv.includes('--opp-lethal-plan');
/** 我方决策器：heuristic = 单步 delta 打分；deep = solveTurn 穷举整回合；rollout = 每候选贪心走到底再按终局打分。 */
const DECIDER = String(arg('--decider', 'heuristic'));
const USE_DEEP = DECIDER === 'deep';
const USE_ROLLOUT = DECIDER === 'rollout';
const USE_LEARNED = DECIDER === 'learned';
const USE_MIX = DECIDER === 'mix';
const MIX_LAMBDA = Number(arg('--mix-lambda', 100));

const ruleset = await loadRuleset();
const cards = loadCards();
const pool = loadDecks().decks;

const decider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic', { lethalPlan: OPP_PLAN });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

let opp = 0; // 出现明确斩杀机会的次数
let miss = 0; // 其中没抓住的
const missRows = [];
const diag = {
  mineSteps: 0,
  withLeader: 0,
  bestGap: -999,
  bestRow: null,
  near: 0,
  deepAbort: 0,
  lethalAbort: 0,
  lethalSolved: 0,
  lethalPickedFace: 0,
  killByAtk: 0,
  killByOther: 0,
  spellOpp: 0,
  spellMiss: 0,
};
const perDeck = new Map();
const tally = { win: 0, loss: 0, draw: 0 };

for (const idx of DECKS) {
  const deck = pool[idx];
  if (!deck) continue;
  const stat = { idx, name: deck.name ?? `#${idx}`, opp: 0, miss: 0, games: 0, spellOpp: 0, spellMiss: 0 };
  for (let gi = 0; gi < GAMES; gi += 1) {
    const seed = (20260101 * 1000003 + idx * 7919 + gi * 104729) >>> 0;
    const mySeat = gi % 2 === 0 ? 'first' : 'second';
    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [deck, deck],
      seed,
      mySeat,
      maxTurns: 40,
      opponentDecider: decider,
    });
    let guard = 0;
    let markedTurn = -1;
    let markedLb = 0;
    let spellMarkedTurn = -1;
    let markedHp = 0;
    while (!ad.isOver() && guard < 400) {
      guard += 1;
      const st = await ad.readState();
      const acts = enumerateActions(st, ruleset);
      if (acts.length === 0) break;
      // readState() 的 activePlayer 取值是 'me' / 'opponent'，不是坐席名；
      // 而 mock 会把对手回合在 doAction 内部整段结算完，所以每个决策点都是我方决策点。
      const mine = st.activePlayer === 'me';
      if (mine) {
        const leaderAtks = acts.filter((a) => a.type === 'ATTACK' && a.targetKind === 'LEADER');
        let lb = 0;
        for (const a of leaderAtks) {
          lb += Number(st.me.board?.[a.attackerIndex]?.attack) || 0;
        }
        const hp = Number(st.opponent.health) || 0;
        diag.mineSteps += 1;
        if (leaderAtks.length > 0) diag.withLeader += 1;
        const gap = lb - hp;
        if (gap > diag.bestGap) {
          diag.bestGap = gap;
          diag.bestRow = { turn: st.turn, lb, hp, attackers: leaderAtks.length };
        }
        if (gap >= -3) diag.near += 1;
        // 第二类斩杀判据：**单卡法术/效果直接致死**。浅模拟（applyActionLocally）
        // 走的是和 adapter 同一套 applyDamageOps，所以伤害数字是准的；它不结算破坏/
        // 回复/关键词，因此这里只认「打完之后对手血量 <=0」这一件事，不去推断别的。
        // 覆盖不到的是「法术+随从」组合斩杀，那类只能靠搜索，判据测不了。
        if (hp > 0 && hp <= 15) {
          let spellIdx = -1;
          for (let i = 0; i < acts.length; i += 1) {
            const a = acts[i];
            if (a.type === 'ATTACK' || a.type === 'END_TURN') continue;
            let nx;
            try {
              nx = applyActionLocally(st, a, ruleset);
            } catch {
              continue;
            }
            if ((Number(nx?.opponent?.health) || 0) <= 0) {
              spellIdx = i;
              break;
            }
          }
          if (spellIdx >= 0 && spellMarkedTurn !== st.turn) {
            spellMarkedTurn = st.turn;
            diag.spellOpp += 1;
            stat.spellOpp += 1;
          }
        }
        if (markedTurn !== st.turn && lb > 0 && lb >= hp) {
          markedTurn = st.turn;
          markedLb = lb;
          markedHp = hp;
          opp += 1;
          stat.opp += 1;
          // 在「明确能斩」的这个决策点上，单独问一次 solveTurn 解没解出来。
          if (USE_DEEP) {
            const sv = solveTurn(st, ruleset, { lethalPlan: PLAN });
            if (sv.aborted) diag.lethalAbort += 1;
            else {
              diag.lethalSolved += 1;
              const picked = acts[sv.index];
              if (picked?.type === 'ATTACK' && picked.targetKind === 'LEADER') diag.lethalPickedFace += 1;
            }
          }
        }
      }

      let act = null;
      if (USE_DEEP) {
        const solved = solveTurn(st, ruleset, { lethalPlan: PLAN });
        if (solved.aborted) diag.deepAbort += 1;
        else if (solved.index >= 0) act = acts[solved.index] ?? null;
      } else if (USE_ROLLOUT) {
        const { actions: ra, scores: rs2 } = scoreCandidatesRollout(st, ruleset, {});
        act = ra[argmaxIndex(rs2)] ?? null;
      } else if (USE_LEARNED || USE_MIX) {
        // R3 口径：rollout 内部策略不变，只把叶子估值换成 V(PhiVec)。
        // weights 取该卡组的 Φ（deck63 = TUNED + sigilWeight 1.5），且不传 keywords，
        // 与采集训练数据时的 opts 完全一致。
        const w = resolvePhi(pool[idx]);
        const valueFn = USE_MIX
          ? (s) => {
              const v = learnedPhiValue(s, { weights: w });
              if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
              return positionValue(s, { weights: w, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
            }
          : (s) => learnedPhiValue(s, { weights: w });
        const { actions: ra, scores: rs2 } = scoreCandidatesRollout(st, ruleset, {
          steps: 12,
          weights: w,
          valueFn,
        });
        act = ra[argmaxIndex(rs2)] ?? null;
      }
      if (!act) {
        const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { lethalPlan: PLAN });
        act = actions[argmaxIndex(scores)];
      }
      if (!act) act = acts.find((x) => x.type === 'END_TURN') ?? acts[0];

      // 结束回合前结算这一次机会
      if (act.type === 'END_TURN') {
        const hpNow = Number(st.opponent.health) || 0;
        const hadMark = markedTurn === st.turn;
        if (hadMark && hpNow > 0) {
          miss += 1;
          stat.miss += 1;
          if (missRows.length < 25) {
            missRows.push({ deck: idx, gi, turn: st.turn, lb: markedLb, hpAtMark: markedHp, hpNow });
          }
        }
        markedTurn = -1;
        if (spellMarkedTurn === st.turn && hpNow > 0) {
          diag.spellMiss += 1;
          stat.spellMiss += 1;
        }
        spellMarkedTurn = -1;
      }
      await ad.doAction(act);
      // 斩杀发生在攻击/法术动作之后，循环随即退出，走不到上面的 END_TURN 分支，
      // 所以在这里判「本回合是我方收的尾」，并区分是不是随从判据覆盖过的那一回合。
      if (ad.isOver()) {
        const endSt = await ad.readState();
        const eOpp = Number(endSt.opponent?.health) || 0;
        const eMe = Number(endSt.me?.health) || 0;
        if (eOpp <= 0 && eMe > 0) {
          if (markedTurn === st.turn) diag.killByAtk += 1;
          else diag.killByOther += 1;
        }
        break;
      }
    }
    // 对局在机会标记后直接结束 = 斩掉了，也要清标记免得串到下一局
    stat.games += 1;
    const fin = await ad.readState();
    const myHp = Number(fin.me.health) || 0;
    const oppHpFinal = Number(fin.opponent.health) || 0;
    if (oppHpFinal <= 0 && myHp > 0) tally.win += 1;
    else if (myHp <= 0 && oppHpFinal > 0) tally.loss += 1;
    else tally.draw += 1;
  }
  perDeck.set(idx, stat);
}

console.log(
  `总对局 ${DECKS.length * GAMES}（每套 ${GAMES} 局，镜像自对弈，我方 ${
    USE_DEEP ? 'solveTurn 穷举' : USE_LEARNED ? 'rollout + V(PhiVec)' : USE_ROLLOUT ? 'rollout 贪心走到底' : 'heuristic 单步'
  }）\n`,
);
console.log(
  `诊断：我方决策点 ${diag.mineSteps}，其中有可打脸随从 ${diag.withLeader}，lb-hp 最优 ${diag.bestGap} ${JSON.stringify(
    diag.bestRow,
  )}，lb-hp>=-3 的步数 ${diag.near}，solveTurn 超预算 ${diag.deepAbort}\n`,
);
if (USE_DEEP) {
  console.log(
    `斩杀局面上的 solveTurn：解出 ${diag.lethalSolved} 次（其中选打脸 ${diag.lethalPickedFace}），超预算放弃 ${diag.lethalAbort} 次\n`,
  );
}
console.log(`明确斩杀机会 ${opp} 次`);
console.log(`其中漏杀     ${miss} 次   漏杀率 ${opp ? ((miss / opp) * 100).toFixed(2) : '-'}%`);
console.log(`转化率       ${opp ? (((opp - miss) / opp) * 100).toFixed(2) : '-'}%\n`);
const totalKill = diag.killByAtk + diag.killByOther;
console.log(
  `本回合斩杀成功 ${totalKill} 次：随从判据覆盖 ${diag.killByAtk}，法术/效果收尾（判据看不见）${diag.killByOther}` +
    `  ⇒ 判据盲区占比 ${totalKill ? ((diag.killByOther / totalKill) * 100).toFixed(1) : '-'}%\n`,
);
console.log(
  `单卡法术斩杀机会 ${diag.spellOpp} 次（模拟判据），其中没打出去 ${diag.spellMiss} 次` +
    `  ⇒ 法术漏杀率 ${diag.spellOpp ? ((diag.spellMiss / diag.spellOpp) * 100).toFixed(2) : '-'}%\n`,
);
const decided = tally.win + tally.loss;
console.log(
  `我方(plan=${PLAN}) vs 敌方(plan=${OPP_PLAN})：胜 ${tally.win} 负 ${tally.loss} 平 ${tally.draw}` +
    `  ⇒ 胜率 ${decided ? ((tally.win / decided) * 100).toFixed(2) : '-'}%\n`,
);
console.log('按卡组分：');
for (const s of perDeck.values()) {
  console.log(
    `  #${String(s.idx).padStart(3)} ${String(s.name).padEnd(22)} 机会 ${String(s.opp).padStart(5)}  漏杀 ${String(s.miss).padStart(4)}  ${
      s.opp ? ((s.miss / s.opp) * 100).toFixed(1) + '%' : '-'
    }`,
  );
}
if (missRows.length) {
  console.log('\n漏杀样本（最多 25 条）：');
  for (const r of missRows) console.log('  ' + JSON.stringify(r));
}
