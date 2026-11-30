// 只读探针：现役 r12mix1 到底会不会「宁愿空过也不打 2 费法术」。
//
// 用户的问法：「那现在还是否是宁愿空过也不打2费的那两张法术」。
// 这套牌里的 2 费法术有三张 —— 其乐融融的团聚(10832310，增幅引擎)、
// 暴食的零嘴(10732310)、诺茵华薇儿的审讯(11033310)。这里逐张统计：
//   · 可打机会 = 该卡在手、PP 够 ⇒ 候选里出现
//   · 被选中 = argmax 就是它
//   · 空过 = argmax 是 END_TURN（即便它可打）
// 并给出「这手牌里最好的 2 费法术」与 argmax 的分数差。
//
//   node tools/train/tmp_2cost_probe.mjs --opp-deck 0 --games 10 --seed 20260101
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
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 10));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const STEPS = Number(arg('steps', 12));

const SPELL2 = new Map([
  ['10832310', '其乐融融的团聚'],
  ['10732310', '暴食的零嘴'],
  ['11033310', '诺茵华薇儿的审讯'],
]);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const MIX_LAMBDA = Number(arg('mix-lambda', 1));
const PHI_MODEL = loadPhiModel(String(arg('phi-model', '')).trim() || undefined);

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: STEPS,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const stat = () => ({ avail: 0, picked: 0, idle: 0, gapSum: 0, gapMin: Infinity });
const T = {
  decisions: 0, games: 0, wins: 0,
  allAvail: 0, allPicked: 0, allIdle: 0,
  per: new Map([...SPELL2].map(([id]) => [id, stat()])),
  idleFoeAtkSum: 0, idleFoeUnitsSum: 0,
  examples: [],
};
const ppOf = (st) => Number(st.me?.resource ?? st.me?.playPoints ?? st.me?.pp ?? 0) || 0;
const maxPpOf = (st) => Number(st.me?.maxResource ?? st.me?.maxPp ?? 0) || 0;
const foeBoard = (st) => (st.opponent?.board ?? []).filter((u) => u && u.health > 0);
const foeAtk = (st) => foeBoard(st).reduce((s, u) => s + (Number(u.attack) || 0), 0);

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  T.games += 1;
  let over = null;
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const envActs = env.actions[0];
    if (!st || !Array.isArray(envActs) || envActs.length === 0) break;
    let picked = null;
    if (st.activePlayer === 'me') {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const best = argmaxIndex(scores);
      const bestAct = actions[best];
      picked = bestAct;
      T.decisions += 1;
      const pp = ppOf(st);

      // 本手里所有「PP 够的 2 费法术」候选
      const cand = new Map(); // cardId -> 该卡最好的分数
      for (let i = 0; i < actions.length; i += 1) {
        const a = actions[i];
        if (a?.type !== 'PLAY_CARD' || a.handIndex == null) continue;
        const hid = String(st.me?.hand?.[a.handIndex]?.cardId ?? st.me?.hand?.[a.handIndex]?.id ?? '');
        if (!SPELL2.has(hid)) continue;
        const cur = cand.get(hid);
        if (cur === undefined || scores[i] > cur) cand.set(hid, scores[i]);
      }
      if (cand.size > 0) {
        T.allAvail += 1;
        const isIdle = bestAct?.type === 'END_TURN';
        if (isIdle) {
          T.allIdle += 1;
          T.idleFoeAtkSum += foeAtk(st);
          T.idleFoeUnitsSum += foeBoard(st).length;
        }
        let pickedAny = false;
        for (const [hid, sc] of cand) {
          const s = T.per.get(hid);
          s.avail += 1;
          if (!pickedAny && bestAct?.type === 'PLAY_CARD' && bestAct.handIndex != null) {
            const pid = String(st.me?.hand?.[bestAct.handIndex]?.cardId ?? '');
            if (pid === hid) pickedAny = true;
          }
          const gap = scores[best] - sc;
          s.gapSum += gap;
          if (gap < s.gapMin) s.gapMin = gap;
          if (isIdle) s.idle += 1;
        }
        if (pickedAny) T.allPicked += 1;
        if (isIdle && T.examples.length < 6) {
          const items = [...cand].map(([hid, sc]) => `${SPELL2.get(hid)}=${sc.toFixed(1)}`).join(' ');
          T.examples.push(
            `  种子 ${seed} 局中 #${T.decisions}：我 HP${st.me?.health} PP${pp}/${maxPpOf(st)} 手${(st.me?.hand ?? []).length} 场[${(st.me?.board ?? []).map((u) => `${u?.name ?? ''}(${u?.attack}/${u?.health})`).join(' ') || '-'}]` +
            ` | 敌 HP${st.opponent?.health} 场[${foeBoard(st).map((u) => `${u?.name ?? ''}(${u?.attack}/${u?.health})`).join(' ') || '-'}]` +
            ` ⇒ END_TURN ${scores[best].toFixed(1)} vs ${items}`,
          );
        }
      }
    }
    if (!picked) {
      const r = scoreCandidatesRollout(st, ruleset, mixOpts);
      picked = r.actions[argmaxIndex(r.scores)] ?? { type: 'END_TURN' };
    }
    let a = envActs.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) a = envActs.findIndex((x) => x?.type === 'END_TURN');
    if (a < 0) a = envActs.length - 1;
    const res = await env.step([a]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  if (over === 'me') T.wins += 1;
  process.stderr.write(`  局 ${g + 1}: ${String(over)}\n`);
}

const pct = (a, b) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : '-');
const out = [];
out.push(`=== 2 费法术探针：deck ${MAIN} ${deck.name ?? ''} vs deck ${OPP} ${oppDeck.name ?? ''} ===`);
out.push(`局数 ${GAMES}  我方决策点 ${T.decisions}  胜 ${T.wins}  steps ${STEPS}  boostWeight ${W.boostWeight}  evolveBias ${W.evolveBias}`);
out.push('');
out.push(`有「PP 够的 2 费法术」的决策点 ${T.allAvail}（${pct(T.allAvail, T.decisions)} of 全部）`);
out.push(`  真的打出其中一张 ${T.allPicked}（${pct(T.allPicked, T.allAvail)} of 这些）`);
out.push(`  选了 END_TURN 空过 ${T.allIdle}（${pct(T.allIdle, T.allAvail)}）`);
out.push(`  空过时敌方场攻均 ${(T.idleFoeAtkSum / Math.max(1, T.allIdle)).toFixed(1)}，敌随从数均 ${(T.idleFoeUnitsSum / Math.max(1, T.allIdle)).toFixed(1)}`);
out.push('');
out.push('--- 逐张 ---');
for (const [id, name] of SPELL2) {
  const s = T.per.get(id);
  if (s.avail === 0) { out.push(`  ${name}(${id})：一次都没可打过`); continue; }
  out.push(`  ${name}(${id})：可打 ${s.avail}，其中空过 ${s.idle}（${pct(s.idle, s.avail)}）；该卡落后 argmax 均 ${(s.gapSum / s.avail).toFixed(1)} 分（最小 ${s.gapMin.toFixed(1)}）`);
}
out.push('');
out.push('--- 空过样例 ---');
out.push(T.examples.length ? T.examples.join('\n') : '  （无）');
console.log(out.join('\n'));
