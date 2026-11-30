// 探针：找两类决策失误，并把实际对局 log 打出来。
//
// 失误 A（用户口径）：「在不能斩杀的情况下，有纹章不打连击」
//   ⇒ 安娜提玛纹章在场、本回合 combo<3（纹章不会兑现 +1/+1）、
//     而且明明还有 PP 和可打出的牌 ⇒ 本可补到 3 却没打。
//   这是纹章空转（55.2% 兑现率）的正面证据。
//
// 失误 B（用户口径）：「弹药不足不超进化鹿王」
//   ⇒ 反过来读：弹药【充足】时不该超进化鹿王（浪费进化点）。
//   弹药 = combo 缺口 vs PP 可打出的张数（按费用贪心）。
//
// 配置取现役 best（fuel40+fuelNoEmb1+dearPlay60），不装任何超进化门，
// 这样看到的就是引擎【自己】的选择，不是被加价推出来的。
//
//   node tools/train/tmp_probe_combo_waste.mjs --deck 130 --opp-deck 11 --games 120
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 120));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const FUEL = Number(arg('fuel', 40)) || 0;
const FUEL_NO_EMB = Number(arg('fuel-no-emb', 1)) === 1 ? 1 : 0;
const DEAR_PLAY = Number(arg('dear-play', 60)) || 0;
const MAXSHOW = Number(arg('max-show', 18)) || 18;

const ANA = 10714110;
const DEAR = 10714120;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

const NAMEOF = new Map();
for (const c of cards.cards) {
  NAMEOF.set(Number(c.cardId ?? c.id), {
    name: c.nameChs || c.name || String(c.cardId),
    cost: Number(c.cost ?? 99),
    atk: Number(c.attack ?? c.atk ?? 0),
    hp: Number(c.life ?? c.hp ?? 0),
  });
}
const infoOf = (c) => NAMEOF.get(Number(c?.cardId ?? c?.id)) ?? { name: `#${c?.cardId ?? c?.id}`, cost: 99, atk: 0, hp: 0 };
const cardStr = (c) => {
  const i = infoOf(c);
  const cost = Number(c?.cost ?? i.cost);
  const kw = [];
  if (c?.keywords?.rush) kw.push('突进');
  if (c?.keywords?.storm || c?.storm) kw.push('疾驰');
  if (c?.keywords?.ward || c?.ward) kw.push('守护');
  return `${i.name}(${cost}费 ${i.atk}/${i.hp}${kw.length ? ` ${kw.join('/')}` : ''})`;
};

// 手牌真实费用：手牌里可能带 cost（0 费奥秘等），优先用它。
const handCost = (c) => {
  const v = Number(c?.cost ?? NaN);
  return Number.isFinite(v) && v >= 0 ? v : infoOf(c).cost;
};

// 按费用贪心，算 PP 最多还能再打几张。
const greedyMaxPlays = (hand, pp) => {
  const costs = [];
  for (let i = 0; i < hand.length; i += 1) {
    const c = handCost(hand[i]);
    if (Number.isFinite(c) && c >= 0) costs.push(c);
  }
  costs.sort((x, y) => x - y);
  let res = pp;
  let n = 0;
  for (let i = 0; i < costs.length; i += 1) {
    if (costs[i] > res) break;
    res -= costs[i];
    n += 1;
  }
  return n;
};

const KEYWORD_VALUE_LOCAL = KEYWORD_VALUE;
const mixOpts = {
  keywords: KEYWORD_VALUE_LOCAL,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE_LOCAL }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: PLAY_ANA,
  anathemaEvoMissingBias: EVO_MISS,
  anathemaFuelBias: FUEL,
  // rollout 只认 "id:weight,id:weight" 字符串或数组；传 JSON 对象会被静默回落成默认表。
  anathemaFuelCards: (() => {
    const raw = String(arg('fuel-cards', '') || '').trim();
    const DEF = '10514120:2,10714120:2,10503210:2,10913310:1,10911110:1';
    return raw || DEF;
  })(),
  anathemaFuelNoEmb: FUEL_NO_EMB,
  anathemaDearPlayBias: DEAR_PLAY,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE_LOCAL });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const isEnd = (a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT';

const embZone = (st) => {
  const z = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return z.filter((e) => e && typeof e === 'object');
};
const embHas = (st, id) => embZone(st).some((e) => Number(e.grantCardId ?? e.cardId) === id);
const embList = (st) => embZone(st).map((e) => {
  const gid = Number(e.grantCardId ?? e.cardId);
  const nm = (NAMEOF.get(gid)?.name) ?? `#${gid}`;
  return `${nm}[吟唱${e.countdown ?? '?'}]`;
});
const boardStr = (side) => {
  const b = Array.isArray(side?.board) ? side.board : [];
  if (!b.length) return '（空）';
  return b.map((u) => cardStr(u)).join('  ');
};
const handStr = (side) => {
  const h = Array.isArray(side?.hand) ? side.hand : [];
  if (!h.length) return '（空）';
  return h.map((c) => cardStr(c)).join('  ');
};
const ppOf = (st) => Number(st?.me?.resource ?? 0) || 0;
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const hpOf = (s) => Number(s?.health ?? s?.hp ?? 0) || 0;

// ── 统计容器 ──────────────────────────────────────────────────────────
const wasteA = [];      // 失误 A：纹章在场、combo<3、还有 PP 与可打牌
const idleNoAmmo = [];  // 纹章在场、combo<3、但弹药确实不够（正常空转）
const cashIn = { n: 0 }; // 纹章在场、combo>=3（兑现）
const sepDear = [];     // 超进化鹿王决策点（含弹药判定）
const embRounds = { n: 0 };
let totalGames = 0;
const results = { me: 0, opponent: 0, draw: 0, unfinished: 0 };

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let result = 'unfinished';
  const gameWaste = [];
  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const myTurn = st.activePlayer === 'me';
    if (myTurn) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];

      // 失误 B 观察点：超进化鹿王
      if (picked?.type === 'EVOLVE' && String(picked.mode ?? '') === 'super') {
        const ai = Number(picked.attackerIndex ?? picked.index ?? 0) || 0;
        const unit = Array.isArray(st.me.board) ? st.me.board[ai] : null;
        const uid = Number(unit?.cardId ?? unit?.id);
        if (uid === DEAR) {
          const comboNow = comboOf(st);
          const gap = Math.max(0, 3 - comboNow);
          const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
          const playable = greedyMaxPlays(hand, ppOf(st));
          sepDear.push({
            g, seed, turn: Number(st.turn) || 0, pp: ppOf(st), combo: comboNow, gap, playable,
            ammoEnough: gap === 0 || playable >= gap,
            deerEmb: embHas(st, DEAR), anaEmb: embHas(st, ANA),
            myHp: hpOf(st.me), oppHp: hpOf(st.opponent),
            hand: handStr(st.me), oppBoard: boardStr(st.opponent),
            score: Number(scores[chosenIdx] ?? NaN),
          });
        }
      }

      // 失误 A 观察点：我方选择结束回合的瞬间
      if (picked?.type === 'END_TURN' || picked?.type === 'PASS' || picked?.type === 'WAIT') {
        const anaEmb = embHas(st, ANA);
        const comboNow = comboOf(st);
        const pp = ppOf(st);
        const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
        const playable = greedyMaxPlays(hand, pp);
        const others = actions.filter((a, i) => i !== chosenIdx && !isEnd(a)).length;
        if (anaEmb) {
          embRounds.n += 1;
          const top = [];
          for (let i = 0; i < actions.length; i += 1) {
            const a = actions[i];
            const cid = Number(a?.cardId ?? a?.card?.cardId ?? 0) || 0;
            const nm = cid ? (NAMEOF.get(cid)?.name ?? `#${cid}`) : '';
            top.push({ s: Number(scores[i] ?? NaN), txt: `${a?.type}${nm ? ` ${nm}` : ''}${a?.modeIndex != null ? ` m${a.modeIndex}` : ''}${a?.index != null ? ` #${a.index}` : ''}` });
          }
          top.sort((x, y) => y.s - x.s);
          const rec = {
            top: top.slice(0, 6),
            g, seed, turn: Number(st.turn) || 0, pp, combo: comboNow,
            gap: Math.max(0, 3 - comboNow), playable, others,
            emblems: embList(st),
            myHp: hpOf(st.me), oppHp: hpOf(st.opponent),
            hand: handStr(st.me),
            myBoard: boardStr(st.me), oppBoard: boardStr(st.opponent),
          };
          if (comboNow >= 3) cashIn.n += 1;
          else if (comboNow + playable >= 3) { wasteA.push(rec); gameWaste.push(rec); }
          else idleNoAmmo.push(rec);
        }
      }

      const stepIdx = chosenIdx;
      const res = await env.step([stepIdx]);
      await env.observe();
      if (res.termReason?.[0] != null) {
        result = res.termReason[0];
        break;
      }
    } else {
      const stepIdx = acts.findIndex(isEnd) >= 0 ? acts.findIndex(isEnd) : 0;
      const res = await env.step([stepIdx]);
      await env.observe();
      if (res.termReason?.[0] != null) {
        result = res.termReason[0];
        break;
      }
    }
  }
  totalGames += 1;
  results[result] = (results[result] ?? 0) + 1;
}

const L = (s) => console.log(s);
const pct = (a, b) => (b > 0 ? `${(a / b * 100).toFixed(1)}%` : 'n/a');

L('');
L('══════════════════════════════════════════════════════════════════════');
L(`失误探针：deck ${MAIN} vs deck ${OPP}（heur 对手，交叉口径）`);
L(`配置：fuel=${FUEL} fuelNoEmb=${FUEL_NO_EMB} dearPlay=${DEAR_PLAY}（无任何超进化门）`);
L(`样本：${totalGames} 局 · 赢 ${results.me} / 输 ${results.opponent} / 平 ${results.draw} / 未终局 ${results.unfinished}`);
L(`胜率：${pct(results.me, totalGames)}`);
L('══════════════════════════════════════════════════════════════════════');
L('');
L('【失误 A】纹章在场却不打够 combo');
L(`  纹章在世的我方回合数：${embRounds.n}`);
L(`  兑现（combo>=3）      ：${cashIn.n}  (${pct(cashIn.n, embRounds.n)})`);
L(`  空转但有弹药可补      ：${wasteA.length}  (${pct(wasteA.length, embRounds.n)})   ← 失误 A`);
L(`  空转且弹药也不够      ：${idleNoAmmo.length}  (${pct(idleNoAmmo.length, embRounds.n)})`);
L('');
const byTurn = new Map();
for (const r of wasteA) byTurn.set(r.turn, (byTurn.get(r.turn) ?? 0) + 1);
if (wasteA.length) {
  L(`  失误 A 的回合分布：${[...byTurn.entries()].sort((a, b) => a[0] - b[0]).map(([t, n]) => `T${t}:${n}`).join('  ')}`);
  L(`  gap 分布：${JSON.stringify([1, 2, 3].map((k) => `${k}:${wasteA.filter((r) => r.gap === k).length}`))}`);
  L(`  可补张数分布：${JSON.stringify([1, 2, 3, 4, 5].map((k) => `${k}:${wasteA.filter((r) => r.playable === k).length}`))}`);
}
L('');
L(`【失误 B】弹药充足时仍超进化鹿王（共 ${sepDear.length} 个超进化鹿王决策点）`);
const sepAmmo = sepDear.filter((r) => r.ammoEnough).length;
L(`  弹药充足(ammoEnough=true)：${sepAmmo}  (${pct(sepAmmo, sepDear.length)})`);
L(`  鹿王纹章已在场          ：${sepDear.filter((r) => r.deerEmb).length}`);
L(`  安娜纹章已在场          ：${sepDear.filter((r) => r.anaEmb).length}`);
L('');

if (wasteA.length) {
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ 失误 A 明细（前 ${Math.min(MAXSHOW, wasteA.length)} 例 / 共 ${wasteA.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, wasteA.length); i += 1) {
    const r = wasteA[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  我 ${r.myHp} 血 / 对手 ${r.oppHp} 血`);
    L(`│  纹章：${r.emblems.join('  ') || '（无）'}`);
    L(`│  本回合 combo=${r.combo}（需要 3）  缺口=${r.gap}  剩余PP=${r.pp}  还能再打 ${r.playable} 张就被动结束`);
    L(`│  此刻仍可选的其它动作 ${r.others} 个`);
    L(`│  分最高的 6 个候选：${r.top.map((t) => `${t.txt}=${Number.isFinite(t.s) ? t.s.toFixed(1) : 'NaN'}`).join('  |  ')}`);
    L(`│  手牌：${r.hand}`);
    L(`│  我场：${r.myBoard}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}

const sepAmmoList = sepDear.filter((r) => r.ammoEnough);
if (sepAmmoList.length) {
  L('');
  L('══════════════════════════════════════════════════════════════════════');
  L(`■ 失误 B 明细（弹药充足却超进化鹿王，前 ${Math.min(MAXSHOW, sepAmmoList.length)} 例 / 共 ${sepAmmoList.length} 例）`);
  L('══════════════════════════════════════════════════════════════════════');
  for (let i = 0; i < Math.min(MAXSHOW, sepAmmoList.length); i += 1) {
    const r = sepAmmoList[i];
    L('');
    L(`┌─ [${i + 1}] seed=${r.seed}（第 ${r.g + 1} 局） T${r.turn}  我 ${r.myHp} 血 / 对手 ${r.oppHp} 血`);
    L(`│  combo=${r.combo}  缺口=${r.gap}  剩余PP=${r.pp}  可打 ${r.playable} 张 ⇒ 弹药充足`);
    L(`│  鹿王纹章=${r.deerEmb ? '有' : '无'}  安娜纹章=${r.anaEmb ? '有' : '无'}  选中分=${r.score.toFixed(1)}`);
    L(`│  手牌：${r.hand}`);
    L(`│  对场：${r.oppBoard}`);
    L('└────────────────────────────────────────────────────────────────────');
  }
}
L('');
