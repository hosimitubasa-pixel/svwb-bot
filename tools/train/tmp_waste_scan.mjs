// 统计「刷空气」在实战里到底出现多少、以及 wastePenalty 是否真的翻转过决策。
//
// 输出四类计数：
//   hit       某个 PLAY_CARD 候选被 isWastePlay 判定为空过
//   hitPicked 该空过候选**本来**（wastePenalty=0）就是 argmax —— 只在这时惩罚才有意义
//   flipped   wastePenalty>0 之后 argmax 换了（惩罚真的生效）
//   freed     翻转后选中的动作不再是那个空过牌
//
// 用法：node tools/train/tmp_waste_scan.mjs --games 8 --waste-penalty 40
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout, isWastePlay } from '../../src/decide/rollout.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 63));
const OPP = Number(arg('opp-deck', 0));
const GAMES = Number(arg('games', 8));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const WP = Number(arg('waste-penalty', 40)) || 0;

const decksLib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = decksLib.decks[MAIN];
const oppDeck = decksLib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);

const NAME = new Map();
for (const c of (cards.cards ?? [])) if (c?.id != null) NAME.set(String(c.id), c.name ?? String(c.id));
const nm = (x) => {
  if (!x) return '?';
  if (x.type === 'END_TURN') return '结束回合';
  const label = x.name ?? (x.cardId != null ? NAME.get(String(x.cardId)) : '') ?? '';
  return `${x.type}${label ? ` ${label}` : ''}`;
};

// 与 bench 的 r12mix1 同一份 opts（唯一的差别是 wastePenalty 由本脚本覆盖）。
const leaf = (st, lambda) => {
  const v = learnedPhiValue(st, { weights: W, keyCards: KC }, null);
  if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
  return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + lambda * v;
};
const optsFor = (wp) => ({
  keywords: KEYWORD_VALUE,
  weights: wp === null ? W : { ...W, wastePenalty: wp },
  steps: 12,
  ...(deck?.phiEndTurnNoApply === true ? { endTurnNoApply: true } : {}),
  valueFn: (st) => leaf(st, 1),
});

const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const cnt = { steps: 0, hit: 0, hitPicked: 0, flipped: 0, freed: 0, raw: 0, rawPicked: 0 };
const hits = [];

const O0 = optsFor(0);
const OW = optsFor(WP);

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset,
    cards,
    deckPool: [deck, oppDeck],
    cardIdx,
    numEnvs: 1,
    seed,
    maxTurns: MAXT,
    deckMode: 'vsPool',
    opponentDecider: heurDecide,
  });
  await env.observe();
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    cnt.steps += 1;
    const r0 = scoreCandidatesRollout(st, ruleset, O0);
    if (r0.actions.length === acts.length) {
      // 逐候选复用 scoreCandidatesRollout 内部的判定口径：只用它的 after 状态。
      for (let i = 0; i < r0.actions.length; i += 1) {
        const a = r0.actions[i];
        if (a?.type !== 'PLAY_CARD') continue;
        const next = r0.nexts?.[i] ?? null;
        // 粗口径（不含任何豁免）：打的是法术、手牌净少一张、Φ 没涨。
        // 用来对照「严格口径 0 次」到底是真没发生，还是被豁免挡掉了。
        const hc = (st.me.hand ?? [])[Number(a.handIndex)] ?? null;
        if (next && next !== st && hc?.type === 'spell'
          && (next.me?.hand?.length ?? 0) < (st.me.hand?.length ?? 0)) {
          const pvAfter = O0.valueFn(next);
          const pvBefore = O0.valueFn(st);
          if (!(pvAfter > pvBefore)) {
            cnt.raw += 1;
            if (i === argmaxIndex(r0.scores)) {
              cnt.rawPicked += 1;
              // 明细：这张牌为什么没被判成空过（豁免命中了哪一条）。
              const txt = String(hc?.text ?? '');
              const why = [];
              if (/抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/.test(txt)) why.push('卡面换资源');
              const payoff = (st.me.hand ?? []).some((h) => h
                && (Number(h?.counters?.spellboost) > 0
                  || (typeof h.text === 'string' && h.text.includes('魔力增幅'))));
              if (payoff) why.push('手里有增幅收益卡');
              hits.push(`粗口径选中 g${g} t${st.turn} PP${st.me.resource}/${st.me.maxResource}`
                + ` 我HP${st.me.health} 敌HP${st.opponent.health}`
                + ` 手${(st.me.hand ?? []).length} → ${nm(a)}`
                + ` 得分${r0.scores[i].toFixed(1)} 豁免=[${why.join(',') || '无'}]`
                + ` 卡面=${txt.slice(0, 40)}`);
            }
          }
        }
        if (!isWastePlay(st, a, next, O0)) continue;
        cnt.hit += 1;
        const isPicked = i === argmaxIndex(r0.scores);
        if (isPicked) {
          cnt.hitPicked += 1;
          hits.push(`g${g} t${st.turn} PP${st.me.resource}/${st.me.maxResource}`
            + ` 我HP${st.me.health} 敌HP${st.opponent.health}`
            + ` 手${(st.me.hand ?? []).length} → ${nm(a)} 得分${r0.scores[i].toFixed(1)}`
            + ` END=${r0.scores[r0.actions.findIndex((x) => x?.type === 'END_TURN')]?.toFixed(1)}`);
        }
      }
    }
    // 惩罚后的 argmax 是否换了
    const rw = scoreCandidatesRollout(st, ruleset, OW);
    let picked = -1;
    if (rw.actions.length === r0.actions.length) {
      const p0 = argmaxIndex(r0.scores);
      const pw = argmaxIndex(rw.scores);
      if (p0 !== pw) {
        cnt.flipped += 1;
        const wasWaste = isWastePlay(st, r0.actions[p0], r0.nexts?.[p0] ?? null, O0);
        if (wasWaste) {
          cnt.freed += 1;
          hits.push(`  翻转 g${g} t${st.turn}: ${nm(r0.actions[p0])} → ${nm(rw.actions[pw])}`);
        }
      }
      // 选中的动作
      picked = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(rw.actions[pw]));
    }
    const endIdx = acts.findIndex((x) => x?.type === 'END_TURN');
    const a = picked >= 0 ? picked : (endIdx >= 0 ? endIdx : acts.length - 1);
    const res = await env.step([a]);
    await env.observe();
    if (res.termReason[0] !== null && res.termReason[0] !== undefined) break;
  }
}

console.log(`wastePenalty=${WP}  对局 ${GAMES}  决策点 ${cnt.steps}`);
console.log(`空过候选 ${cnt.hit}  其中本来就被选中 ${cnt.hitPicked}  惩罚后翻转 ${cnt.flipped}（因空过翻转 ${cnt.freed}）`);
console.log(`粗口径（无豁免）${cnt.raw}  其中本来就被选中 ${cnt.rawPicked}`);
for (const h of hits.slice(0, 40)) console.log('  ' + h);
if (hits.length > 40) console.log(`  … 共 ${hits.length} 条`);
