// 过牌诊断回放：deck 130（r12mixAT0 口径）vs deck 11，把输局逐步打印。
//
// 要回答的问题（用户提的）：
//   「后期没牌用」到底是牌库枯了、还是手牌被卖空了、还是过牌没触发？
//   「优雅的虫风花」(10513310) 抽 X 张、X=当前【连击】，至少过 3~4 张才值钱；
//   那么 bot 到底在连击几的时候把它打出去？
//
// 相对 tmp_loss_log.mjs 的增强：
//   1. line() 里带【连击】数与手牌数、牌库剩余 —— 「没牌」必须能一眼量化。
//   2. 打 10513310 时把当时的连击数打出来，并标「白打」（combo<3）。
//   3. 手上有 10513310、连击已 ≥3、却没打的回合，标「错过窗口」。
//   4. PP 充足（≥3）但手牌 ≤1 的回合，标「无牌可出」。
//   5. 末尾汇总：每局连击过牌次数/连击值分布 + 过牌总量（抽到几张）。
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
const GAMES = Number(arg('games', 60));
const BASE = Number(arg('seed', 20260101));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', ''));
const ONLY_LOSS = arg('all', '') !== '1';
// 与 bench 同名同义：`--combo-draw-min-combo N`，打完至少要 N 连击才许打「抽X张 X=连击」的牌。
const CDC = Number(arg('combo-draw-min-combo', 0)) || 0;
const CGW = Number(arg('combo-gate-draw-wait', 0)) || 0;

const GRACE = '10513310'; // 優雅なる虫風花：3 费法术，抽 X 张，X=【连击】
const GRACE_NAME = '优雅的虫风花';
// 【连击】的口径：**含这张牌自身**。裸出虫风花也算 1 连击 ⇒ 抽 1 张；
// 想触发「连击 3」（抽 3 张）只需要在它之前打出 2 张。
// 引擎与之一致：applyActionLocally 之后 me.counters.combo 已经 +1（见 rollout.js L85/L1350），
// 所以 state 在**打出前**读到的 combo 要 +1 才是结算时的连击值。
const GRACE_MIN_DRAW = 3; // 用户口径：至少过 3~4 张才值这 3 费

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
if (CDC > 0) TUNE.comboDrawMinCombo = CDC;
if (CGW !== 0) TUNE.comboGateDrawWait = CGW;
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
  if (c?.id != null) NAME_BY_ID.set(String(c.id), c.name ?? String(c.id));
}
const cardName = (id) => NAME_BY_ID.get(String(id)) ?? String(id);

// 通用「连击门槛过牌」表：`onPlay.draw` 里带 `gate:{src:'counter',key:'combo',min:N}`。
// 这套牌的主力过牌就是这一类（発芽の組員 抽1、枝葉の舎弟頭 抽2，都是 combo≥3），
// 门槛不达标时它们等于白板 —— 这才是「过牌很多却缺牌」的可疑原因。
// 判定口径与虫风花一致：**含这张牌自身**，即打出后连击 = 打出前 combo + 1。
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
// 留一份候选/分数的旁证，用于在打出虫风花那一步把它的分数跟 top 候选对比：
// 如果它已经拿了很高的分，说明 rollout.js 里 (b) 那段连击罚分在当前口径下没生效。
const DBG = { acts: null, scores: null, st: null };
// 平手统计：top1 与 top2 分数完全相同 ⇒ argmaxIndex 退化成「取第一个候选」。
// 这是「同一个局面选什么全看候选数组顺序」的直接证据，比任何系数都根本。
const tie = { steps: 0, tieSteps: 0, termTie: 0, samples: [] };
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  DBG.acts = actions; DBG.scores = scores; DBG.st = st;
  const picked = actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
  try {
    const n = scores.length;
    if (n >= 2) {
      const ord = Array.from(scores.keys()).sort((x, y) => scores[y] - scores[x]);
      tie.steps += 1;
      if (scores[ord[0]] === scores[ord[1]]) {
        tie.tieSteps += 1;
        if (Math.abs(scores[ord[0]]) >= PHI_LEARNED_TERMINAL * 0.99) tie.termTie += 1;
        if (tie.samples.length < 12) {
          tie.samples.push(`t${st.turn} 连击${comboOf(st)} PP${st.me.resource}/${st.me.maxResource}`
            + ` 手${handOf(st).length} 库${deckLeft(st)} 我HP${st.me.health} 敌HP${st.opponent.health}`
            + ` | top1=${nm(actions[ord[0]])}(${scores[ord[0]].toFixed(1)})`
            + ` top2=${nm(actions[ord[1]])}(${scores[ord[1]].toFixed(1)})`
            + ` 同分${ord.filter((i) => scores[i] === scores[ord[0]]).length}/${n}`
            + ` ⇒ 选中${nm(picked)}`);
        }
      }
    }
  } catch { /* 统计失败不影响决策 */ }
  return picked;
};

const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const deckLeft = (st) => {
  const d = st?.me?.deck;
  if (Array.isArray(d)) return d.length;
  if (Number.isFinite(st?.me?.deckCount)) return st.me.deckCount;
  return '?';
};
const idOf = (c) => String(c?.cardId ?? c?.id ?? '');
const hasGrace = (st) => handOf(st).some((c) => idOf(c) === GRACE);

const nm = (x) => {
  if (!x) return '?';
  const t = x.type ?? '?';
  if (t === 'END_TURN') return '结束回合';
  const label = x.name ?? (x.cardId != null ? cardName(x.cardId) : '');
  const tgt = x.targetUid != null ? ` -> u${x.targetUid}` : '';
  return label ? `${t} ${label}${tgt}` : `${t}${tgt}`;
};
const unitStr = (u) => `${u.name ?? u.cardId}(${u.atk ?? u.attack ?? '?'}/${u.hp ?? u.health ?? '?'})`;
const boardStr = (b) => (Array.isArray(b) && b.length ? b.map(unitStr).join(' ') : '-');
const handStr = (h) => (Array.isArray(h) && h.length
  ? h.map((c) => `${c.name ?? c.cardId}${c.cost != null ? `(${c.cost})` : ''}`).join(' ')
  : '-');
const amuletStr = (a) => (Array.isArray(a) && a.length
  ? a.map((u) => `${u.name ?? u.cardId}${u.countdown != null ? `(吟${u.countdown})` : ''}`).join(' ')
  : '-');

function line(st) {
  const me = st.me;
  const op = st.opponent;
  return `t${String(st.turn).padStart(2)} ${st.activePlayer === 'me' ? '我方' : '敌方'}`
    + ` | 我 HP${me.health} PP${me.resource ?? '?'}/${me.maxResource}`
    + ` 手${handOf(st).length} 库${deckLeft(st)} 连击${comboOf(st)}`
    + ` 场[${boardStr(me.board)}] 护[${amuletStr(me.amulets)}]`
    + ` | 敌 HP${op.health} 场[${boardStr(op.board)}]`;
}

// 全场统计
const gracePlays = []; // { seed, turn, combo, drew }
const stat = { games: 0, wins: 0, losses: 0, draws: 0, noCardTurns: 0, gracePlays: 0, graceWaste: 0, graceMiss: 0,
  cdPlays: 0, cdWaste: 0, cdDraw: 0, cdWouldDraw: 0 };

const out = [];
for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurDecide,
  });
  await env.observe();
  const buf = [];
  let over = null;
  let steps = 0;
  let lastHand = null;
  let gameGrace = [];
  // 「错过窗口」按回合去重：一回合内 combo 一旦达标，后续每一步都会命中同一判定，
  // 若逐步累加会严重虚高（实测 2 → 7 就是这个口径问题，不是行为变化）。
  const gameMissTurns = new Set();
  for (; steps < 5000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    const picked = myDecide(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    const combo = comboOf(st);
    const hl = handOf(st).length;
    const marks = [];

    // (1) 打出优雅的虫风花：结算连击 = 打出前 combo + 1（含自身），抽那么多张
    const drew = combo + 1;
    if (act?.type === 'PLAY_CARD' && String(act.cardId ?? '') === GRACE) {
      const waste = drew < GRACE_MIN_DRAW;
      marks.push(`★连击过牌 打出前连击=${combo} ⇒ 结算连击=${drew} ⇒ 抽${drew}张`
        + `${waste ? ` 【不足${GRACE_MIN_DRAW}张!】` : ' 【达标】'}`);
      // 把它这一手的分数和 top3 打出来：分很高 ⇒ (b) 的罚分没生效；分很低却仍被选中 ⇒ 其它候选更差。
      if (DBG.st === st && DBG.acts && DBG.scores && DBG.acts.length === acts.length) {
        const ord = Array.from(DBG.scores.keys()).sort((x, y) => DBG.scores[y] - DBG.scores[x]).slice(0, 3);
        marks.push(`[分] ${ord.map((i) => `${nm(DBG.acts[i])}=${DBG.scores[i].toFixed(1)}`).join('  ')}`);
      }
      gameGrace.push({ turn: st.turn, combo, drew, waste });
      stat.gracePlays += 1;
      if (waste) stat.graceWaste += 1;
    }
    // (2) 手上有它、再出一张就能到 3 连击、却没打 ⇒ 错过窗口（按回合去重）
    if (hasGrace(st) && drew >= GRACE_MIN_DRAW && !(act?.type === 'PLAY_CARD' && String(act.cardId ?? '') === GRACE)) {
      const playable = acts.some((a) => a?.type === 'PLAY_CARD' && String(a.cardId ?? '') === GRACE);
      if (playable && !gameMissTurns.has(st.turn)) {
        gameMissTurns.add(st.turn);
        marks.push(`☆错过窗口 t${st.turn} 手中有虫风花 打出即抽${drew}张 却没打（本回合首次）`);
        stat.graceMiss += 1;
      }
    }
    // (2b) 连击门槛过牌（発芽の組員 / 枝葉の舎弟頭 …）：门槛没到就是白板，必须标出来。
    if (act?.type === 'PLAY_CARD' && COMBO_DRAW.has(String(act.cardId ?? ''))) {
      const info = COMBO_DRAW.get(String(act.cardId));
      const after = combo + 1;
      stat.cdPlays += 1;
      if (after >= info.min) {
        stat.cdDraw += info.count;
        stat.cdWouldDraw += info.count;
        marks.push(`◆门槛过牌 ${info.name} 连击${after}≥${info.min} ⇒ 抽${info.count}张`);
      } else {
        stat.cdWaste += 1;
        stat.cdWouldDraw += info.count;
        marks.push(`◆门槛过牌未触发 ${info.name} 连击${after}<${info.min} ⇒ 抽0张 【白打，本该抽${info.count}张】`);
      }
    }
    // (3) PP 够但手牌见底 ⇒ 「无牌可出」
    if (st.activePlayer === 'me' && (Number(st.me.resource) || 0) >= 3 && hl <= 1) {
      marks.push(`■无牌可出 PP${st.me.resource} 手${hl}`);
      stat.noCardTurns += 1;
    }

    buf.push(`${line(st)}   => ${nm(act)}${marks.length ? '   ' + marks.join('  ') : ''}`);
    const res = await env.step([ai]);
    over = res.termReason[0];
    await env.observe();
    lastHand = env.stateAt[0] ? handOf(env.stateAt[0]).length : lastHand;
    if (over !== null) break;
  }
  const winner = String(over ?? '?');
  stat.games += 1;
  if (winner === 'me') stat.wins += 1; else if (winner === 'opponent') stat.losses += 1; else stat.draws += 1;
  const isLoss = winner === 'opponent';
  for (const x of gameGrace) gracePlays.push({ seed, ...x });
  if (!ONLY_LOSS || isLoss) {
    const stEnd = env.stateAt[0];
    buf.push(`  ── 终局：winner=${winner} 回合${stEnd?.turn ?? '?'} 我HP${stEnd?.me?.health ?? '?'}`
      + ` 手${stEnd ? handOf(stEnd).length : '?'} 库${stEnd ? deckLeft(stEnd) : '?'} 连击${stEnd ? comboOf(stEnd) : '?'}`
      + ` 虫风花打出${gameGrace.length}次${gameGrace.filter((x) => x.waste).length ? `(白打${gameGrace.filter((x) => x.waste).length}次)` : ''}`);
    out.push(`=== seed=${seed} turns=${steps + 1} 虫风花×${gameGrace.length} ===`, ...buf, '');
  }
}

const head = `[汇总] deck${MAIN} vs deck${OPP} ${GAMES} 局：胜${stat.wins} 负${stat.losses} 平${stat.draws}`
  + ` | 虫风花打出${stat.gracePlays}次，其中连击<3白打${stat.graceWaste}次`
  + ` | 错过窗口${stat.graceMiss}次 | 无牌可出回合${stat.noCardTurns}`
  + ` | 门槛过牌打出${stat.cdPlays}次(白打${stat.cdWaste}次, 实抽${stat.cdDraw}张/应抽${stat.cdWouldDraw}张)`;
const dist = {};
for (const p of gracePlays) dist[p.drew] = (dist[p.drew] ?? 0) + 1;
const distLine = `[虫风花结算连击分布（=抽几张）] ${Object.keys(dist).sort((a, b) => a - b).map((k) => `抽${k}张:${dist[k]}次`).join('  ') || '（本批没打出过）'}`;
const tieLine = `[平手统计] 共${tie.steps}步决策，top1==top2 ${tie.tieSteps}步 (${(tie.steps ? (tie.tieSteps / tie.steps) * 100 : 0).toFixed(1)}%)`
  + `，其中落在 ±1000 终端值 ${tie.termTie}步`;
const text = [head, distLine, tieLine, '', '--- 平手样本（同分 ⇒ argmax 取第一个候选）---',
  ...tie.samples, '', ...out].join('\n');
if (OUT) writeFileSync(OUT, text, 'utf8');
console.log(head);
console.log(distLine);
console.log(`\n[写完] ${OUT || '(仅 stdout)'}  共 ${text.split('\n').length} 行`);
