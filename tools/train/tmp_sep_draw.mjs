// deck 130 专项诊断：超进化目标分布 + 门槛过牌按「抽几张」拆开算账。
//
// 要回答的两件事（用户提的）：
//   1. bench 里超进化到底有没有优先 鹿王(10714120) / 曲千代(10914110)？
//      `actionTuning.evolveKeyCards` + `superKeyBias` 是配了，但配了不等于生效，
//      必须数出每次 `EVOLVE mode:'super'` 的目标是谁。
//   2. 「抽1可以卖、抽2尽量触发」—— 现在 comboGateDrawWait 对 抽1(発芽の組員) 和
//      抽2(枝葉の舎弟頭) 一视同仁地扣分。若数据显示两者白打率差别很大，
//      就该分档：只对抽2 重罚、抽1 轻罚甚至不罚。
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 24));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', 'tmp_sep_draw.log'));
const CGW_RAW = arg('combo-gate-draw-wait', null);
// 注意：deck JSON 里已经带 comboGateDrawWait=25，`resolveActionTuning` 会带进来。
// 所以必须区分「没传」和「显式传 0」——旧写法 `Number(...)||0` 让 0 变成"不覆盖"，
// 于是想跑真基线时反而跑成了 25，标签还会写 CGW=0，属于会骗人的坑。
const CGW = CGW_RAW == null ? null : (Number(CGW_RAW) || 0);

const KEY_DEER = '10714120'; // 冰界鹿王
const KEY_QCD = '10914110'; // 曲千代

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = loadPhiModel('data/phi-learned-d130-pw.json');
const MIX_LAMBDA = Number(arg('mix-lambda', 3));

const TUNE = { ...resolveActionTuning(deck) };
delete TUNE.evolveKeyCards;
if (CGW != null) TUNE.comboGateDrawWait = CGW;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...TUNE,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};

const NAME_BY_ID = new Map();
for (const c of (cards.cards ?? [])) {
  if (c?.id != null) NAME_BY_ID.set(String(c.id), c.nameJa ?? c.name ?? String(c.id));
}
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);

// 连击门槛过牌表：`onPlay.draw` 里带 `gate:{src:'counter',key:'combo',min:N}`。
const COMBO_DRAW = new Map();
for (const c of (cards.cards ?? [])) {
  const arr = c?.effects?.onPlay?.draw;
  if (!Array.isArray(arr)) continue;
  for (const d of arr) {
    const g = d?.gate;
    if (g && String(g.src ?? '') === 'counter' && String(g.key ?? '') === 'combo' && Number(g.min) > 0) {
      COMBO_DRAW.set(String(c.id), {
        name: c.nameJa ?? c.name ?? String(c.id),
        min: Number(g.min),
        count: Number(d.count) || 0,
        gatedCost: Number(c.cost) || 0,
      });
      break;
    }
  }
}

const heurOpts = { keywords: KEYWORD_VALUE };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st) => (Array.isArray(st?.me?.board) ? st.me.board : []);

// 超进化统计：每次 EVOLVE 记 mode + 目标 + 是否 key card。
const sep = {
  normal: 0, super: 0,
  superByCard: new Map(), // id -> { name, n, turns[] }
  superNonKey: [],
  superOnTurn: new Map(), // turn -> n
  normalByCard: new Map(),
  superRejected: 0, // 「场上有鹿王/曲千代却没超进化它」的次数（按回合去重）
};
// 门槛过牌按抽数分档：count=1 / count=2 / 其它。
const gd = new Map(); // count -> { plays, waste, draw, wouldDraw, earlyWaste(打时PP<=cost且combo<min) }
const initGd = (k) => {
  if (!gd.has(k)) gd.set(k, { plays: 0, waste: 0, draw: 0, wouldDraw: 0, wastedByCard: new Map(), wastePP: [] });
  return gd.get(k);
};
let games = 0; let wins = 0; let losses = 0; let draws = 0;
const lines = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  let over = null;
  const evoLog = [];
  const missTurns = new Set();
  for (let steps = 0; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const picked = myDecide(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    const combo = comboOf(st);
    const pp = Number(st?.me?.resource ?? 0) || 0;

    // ---- 超进化统计 ----
    if (act?.type === 'EVOLVE') {
      const u = boardOf(st)[Number(act.attackerIndex)];
      const id = String(u?.cardId ?? u?.id ?? '');
      const nmv = cardName(id);
      if (act.mode === 'super') {
        sep.super += 1;
        const k = id;
        if (!sep.superByCard.has(k)) sep.superByCard.set(k, { name: nmv, n: 0, turns: [] });
        const rec = sep.superByCard.get(k);
        rec.n += 1; rec.turns.push(st.turn);
        sep.superOnTurn.set(st.turn, (sep.superOnTurn.get(st.turn) ?? 0) + 1);
        if (id !== KEY_DEER && id !== KEY_QCD) sep.superNonKey.push(`t${st.turn} ${nmv}`);
        evoLog.push(`t${st.turn} 超进化 ${nmv}`);
      } else {
        sep.normal += 1;
        const k = String(u?.cardId ?? u?.id ?? '');
        if (!sep.normalByCard.has(k)) sep.normalByCard.set(k, { name: nmv, n: 0 });
        const rec = sep.normalByCard.get(k);
        rec.n += 1;
        evoLog.push(`t${st.turn} 普通进化 ${nmv}`);
      }
    }
    // 「场上有鹿王/曲千代、本次超进化却给了别人」⇒ 优先级违规（每回合只记第一次）
    if (act?.type === 'EVOLVE' && act.mode === 'super' && !missTurns.has(`s${st.turn}`)) {
      const hasKey = boardOf(st).some((u) => [KEY_DEER, KEY_QCD].includes(String(u?.cardId ?? u?.id ?? '')));
      const u = boardOf(st)[Number(act.attackerIndex)];
      const id = String(u?.cardId ?? u?.id ?? '');
      if (hasKey && id !== KEY_DEER && id !== KEY_QCD) {
        missTurns.add(`s${st.turn}`);
        sep.superRejected += 1;
      }
    }

    // ---- 门槛过牌分档统计 ----
    if (act?.type === 'PLAY_CARD' && COMBO_DRAW.has(String(act.cardId ?? ''))) {
      const info = COMBO_DRAW.get(String(act.cardId));
      const after = combo + 1;
      const rec = initGd(info.count);
      rec.plays += 1;
      rec.wouldDraw += info.count;
      if (after >= info.min) {
        rec.draw += info.count;
      } else {
        rec.waste += 1;
        rec.wastePP.push(pp);
        const b = rec.wastedByCard.get(info.name) ?? 0;
        rec.wastedByCard.set(info.name, b + 1);
      }
    }

    lines.push(`s${seed} t${st.turn} ${act?.type === 'END_TURN' ? '结束' : act?.type}`
      + `${act?.type === 'PLAY_CARD' ? ' ' + cardName(act.cardId) : ''}`
      + ` | 连击${combo} PP${pp}/${st.me.maxResource} 手${handOf(st).length}`);

    const res = await env.step([ai]);
    over = res.termReason[0];
    await env.observe();
    if (over !== null) break;
  }
  games += 1;
  if (String(over) === 'me') wins += 1;
  else if (String(over) === 'opponent') losses += 1;
  else draws += 1;
}

const pct = (a, b) => (b ? `${((a / b) * 100).toFixed(1)}%` : '-');
const R = [];
R.push(`[汇总] deck${MAIN} vs deck${OPP} ${games} 局：胜${wins} 负${losses} 平${draws}  CGW=${CGW == null ? `继承deck(${TUNE.comboGateDrawWait ?? 0})` : CGW}`);
R.push('');
R.push('=== 一、超进化目标分布 ===');
R.push(`超进化 ${sep.super} 次 / 普通进化 ${sep.normal} 次`);
const superRows = [...sep.superByCard.entries()].sort((a, b) => b[1].n - a[1].n);
const keyN = superRows.filter(([id]) => id === KEY_DEER || id === KEY_QCD).reduce((a, [, v]) => a + v.n, 0);
R.push(`其中打到 key card（鹿王/曲千代）${keyN} 次 = ${pct(keyN, sep.super)}`);
R.push('  卡名                                     次数   占比   回合分布');
for (const [id, v] of superRows) {
  const tag = id === KEY_DEER ? ' [key]' : id === KEY_QCD ? ' [key]' : '';
  R.push(`  ${(v.name + tag).padEnd(38)} ${String(v.n).padStart(3)}  ${pct(v.n, sep.super).padStart(6)}   t${v.turns.join(',')}`);
}
if (sep.superNonKey.length) {
  R.push(`  ✗ 非 key 卡超进化 ${sep.superNonKey.length} 次：${sep.superNonKey.slice(0, 14).join(' | ')}`);
}
R.push(`  场上有鹿王/曲千代却把超进化给了别人：${sep.superRejected} 次（按回合去重）`);
const nt = [...sep.superOnTurn.entries()].sort((a, b) => a[0] - b[0]);
R.push(`  超进化发生的回合：${nt.map(([t, n]) => `t${t}×${n}`).join(' ') || '（无）'}`);
R.push('');
R.push('=== 二、门槛过牌按「抽几张」拆开 ===');
for (const k of [...gd.keys()].sort((a, b) => a - b)) {
  const v = gd.get(k);
  R.push(`  抽${k}张档：打出 ${v.plays} 次，白打 ${v.waste} 次 = ${pct(v.waste, v.plays)}；`
    + `实抽 ${v.draw} / 应抽 ${v.wouldDraw} 张 = ${pct(v.draw, v.wouldDraw)}`);
  if (v.wastedByCard.size) {
    R.push(`    白打明细：${[...v.wastedByCard.entries()].map(([n, c]) => `${n}×${c}`).join('  ')}`);
  }
  if (v.wastePP.length) {
    R.push(`    白打时的 PP：${v.wastePP.join(',')}`);
  }
}
R.push('');
R.push('=== 三、按卡分别看 ===');
const byCard = new Map();
for (const [id, info] of COMBO_DRAW) byCard.set(info.name, { ...info, plays: 0, waste: 0 });
R.push(`  （见下方逐局日志；这里只列牌池）${[...COMBO_DRAW.values()].map((v) => `${v.name}(抽${v.count}/min${v.min}/费${v.gatedCost})`).join('  ')}`);

const text = [...R, '', '--- 逐动作流水（前 400 行）---', ...lines.slice(0, 400)].join('\n');
writeFileSync(OUT, text, 'utf8');
console.log(R.join('\n'));
console.log(`\n[写完] ${OUT}  共 ${text.split('\n').length} 行`);
