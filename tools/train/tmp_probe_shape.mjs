// deck 11（連撃妖）四条条件化规则的**触发机会**探针。
//
// 目的：在跑 bench 之前先回答「这些规则到底有多少次机会咬住决策」，否则权重设多大
// 都是盲调。逐决策点枚举候选、对每个候选做一次浅模拟，按 rollout.js 里新加的四个
// 条件判断命中，并统计「命中候选里有没有 anchor 会选的那个」。
//
// 用法：node tools/train/tmp_probe_shape.mjs [--deck-index 11] [--games 8]

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i < 0 || i + 1 >= process.argv.length ? dflt : process.argv[i + 1];
}

const IDX = Number(arg('--deck-index', 11));
const GAMES = Number(arg('--games', 8));
const MAX_TURNS = 40;
const MAX_STEPS = 400;
const RESOURCE_TEXT = /抽取|加入手牌|加入自己的手牌|从牌组|从牌库|洗回/;
const MAX_TRIG = 3;

const ruleset = await loadRuleset();
// END_TURN 的动作类型名由 ruleset 决定（rollout.js 里同样用 `endTurnType(ruleset)`）。
const endTypeName = String(ruleset?.endTurnType ?? ruleset?.actions?.endTurn ?? 'END_TURN');
const cards = loadCards();
const deck = loadDecks().decks[IDX];

// ---- 安娜提玛 id（按牌名匹配卡库）----
const anathemaIds = new Set();
for (const c of deck?.cards ?? []) {
  const isAna = /アナテマ/.test(String(c.nameJa ?? '')) || /安纳提玛/.test(String(c.name ?? ''));
  if (!isAna) continue;
  for (const hit of cards.byName(c.name) ?? []) anathemaIds.add(String(hit.id));
}
console.log(`[deck ${IDX}] ${deck?.nameJa ?? ''} 安娜提玛 id = ${[...anathemaIds].join(',') || '(未匹配)'}`);

const S = {
  decisions: 0,
  turns: 0,
  stepsWithAnaInHand: 0,
  stepsWithEmblem: 0,
  trigHist: [0, 0, 0, 0],
  r1Cand: 0, r2Cand: 0, r2CrossCand: 0, r3Evo2Cand: 0, r3OtherCand: 0,
  r1Pick: 0, r2Pick: 0, r3Evo2Pick: 0, r3OtherPick: 0,
  r1PickOnNonHit: 0, // anchor 在「有 R1 命中候选」的决策点选了别的牌的次数
  // R2b（罚「差 1~2 张就到 3 连击却结束回合」）的机会窗口，以及 END_TURN 到底被选过几次。
  r2bCand: 0, r2bPick: 0, endChosen: 0, endSc: [],
  evoTotal: 0, evoAna: 0, evoAnaFirst: 0, evoAnaSecond: 0,
  anaPlayed: 0, anaEvolved: 0, firstEmblemTurn: [],
};

function handHasAna(st) {
  return (st?.me?.hand ?? []).some((h) => anathemaIds.has(String(h?.cardId ?? h?.id ?? '')));
}
function emblemState(st) {
  const zone = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
  let count = 0;
  let trig = 0;
  for (const e of zone) {
    if (!e || typeof e !== 'object') continue;
    const gid = String(e.grantCardId ?? e.cardId ?? '');
    if (!anathemaIds.has(gid)) continue;
    count += 1;
    const cd = Number(e.countdown);
    if (Number.isFinite(cd)) trig += Math.max(0, MAX_TRIG - cd);
  }
  return { count, trig };
}

const heuristicDecider = (state, rs) => {
  const { actions, scores } = scoreCandidates(state, rs, 'heuristic');
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset, cards, decks: [deck, deck],
    seed: 20260109 + gid * 7919,
    gameId: `probe-shape-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: heuristicDecider,
  });
  let lastTurn = -1;
  for (let s = 0; s < MAX_STEPS; s += 1) {
    if (ad.isOver()) break;
    const st = await ad.readState();
    const acts = enumerateActions(st, ruleset);
    if (!acts.length) break;
    const chosen = heuristicDecider(st, ruleset);
    const chosenKey = `${chosen?.type}|${chosen?.cardId ?? ''}|${chosen?.handIndex ?? ''}|${chosen?.attackerIndex ?? chosen?.index ?? ''}`;
    const turn = Number(st?.turn) || 0;
    if (turn !== lastTurn) { S.turns += 1; lastTurn = turn; }
    S.decisions += 1;
    const hasAna = handHasAna(st);
    const emb = emblemState(st);
    if (hasAna) S.stepsWithAnaInHand += 1;
    if (emb.count > 0) {
      S.stepsWithEmblem += 1;
      S.trigHist[Math.min(MAX_TRIG, emb.trig)] += 1;
      if (S.firstEmblemTurn.length < GAMES) S.firstEmblemTurn.push(turn);
    }
    const cb = Number(st?.me?.counters?.combo ?? 0) || 0;
    let hasR1Hit = false;
    for (const a of acts) {
      const next = (() => { try { return applyActionLocally(st, a, ruleset); } catch { return st; } })();
      const key = `${a?.type}|${a?.cardId ?? ''}|${a?.handIndex ?? ''}|${a?.attackerIndex ?? a?.index ?? ''}`;
      const isChosen = key === chosenKey;
      if (a?.type === 'PLAY_CARD') {
        const hc = Array.isArray(st?.me?.hand) ? st.me.hand[Number(a.handIndex)] : null;
        const text = String(hc?.text ?? '');
        const cid = String(hc?.cardId ?? hc?.id ?? '');
        if (!hasAna && RESOURCE_TEXT.test(text)) {
          S.r1Cand += 1; hasR1Hit = true;
          if (isChosen) S.r1Pick += 1;
        }
        if (hasAna) {
          const ca = Number(next?.me?.counters?.combo ?? cb) || 0;
          if (ca >= 3) {
            S.r2Cand += 1;
            if (cb < 3) S.r2CrossCand += 1;
            if (isChosen) S.r2Pick += 1;
          }
        }
        if (anathemaIds.has(cid)) S.anaPlayed += 1;
      }
      if (a?.type === 'EVOLVE') {
        S.evoTotal += 1;
        const ai = Number(a.attackerIndex ?? a.index ?? 0) || 0;
        const bu = Array.isArray(st?.me?.board) ? st.me.board[ai] : null;
        const cid = String(bu?.cardId ?? bu?.id ?? '');
        const isAna = anathemaIds.has(cid);
        if (isAna) { S.evoAna += 1; if (emb.count >= 1) S.evoAnaSecond += 1; else S.evoAnaFirst += 1; }
        if (isAna && emb.count >= 1) {
          S.r3Evo2Cand += 1;
          if (isChosen) S.r3Evo2Pick += 1;
        }
        if (!isAna && (emb.count >= 1 || hasAna)) {
          S.r3OtherCand += 1;
          if (isChosen) S.r3OtherPick += 1;
        }
      }
    }
    if (hasR1Hit && !(chosen?.type === 'PLAY_CARD') && S.r1Pick === 0) S.r1PickOnNonHit += 1;
    // R2b 机会：纹章在场、连击 ∈ {1,2}（差 1~2 张就到门槛）⇒ 此时罚 END_TURN 才算数。
    if (emb.count >= 1 && cb >= 1 && cb < 3) {
      const endAct = acts.find((a) => a?.type === endTypeName);
      if (endAct) {
        S.r2bCand += 1;
        if (chosen?.type === endTypeName) S.r2bPick += 1;
      }
    }
    if (chosen?.type === endTypeName) S.endChosen += 1;
    const r = await ad.doAction(chosen);
    if (!r.ok) break;
  }
  const res = ad.getResult?.() ?? null;
  if (res) process.stdout.write(`  g${gid} 结果=${res.winner ?? res.outcome ?? '?'}\n`);
}

const per = (n) => (n / Math.max(1, GAMES)).toFixed(2);
console.log('\n==== 触发机会（%d 局，anchor=heuristic 推进）====', GAMES);
console.log(`决策点 ${S.decisions}（${(S.decisions / Math.max(1, GAMES)).toFixed(1)}/局），回合段 ${S.turns}`);
console.log(`手上有安娜提玛的决策点 ${S.stepsWithAnaInHand}（${(100 * S.stepsWithAnaInHand / Math.max(1, S.decisions)).toFixed(1)}%）`);
console.log(`场上有纹章的决策点 ${S.stepsWithEmblem}，纹章已激发次数分布 trig0/1/2/3 = ${S.trigHist.join('/')}`);
console.log(`首次纹章回合：${S.firstEmblemTurn.join(',') || '(无)'}`);
console.log('\n-- 候选命中数（占全部候选/局）--');
console.log(`R1 无安娜提玛时的过牌候选 ${S.r1Cand}（${per(S.r1Cand)}/局），其中被选中 ${S.r1Pick}`);
console.log(`R2 有安娜提玛且 combo>=3 的候选 ${S.r2Cand}（${per(S.r2Cand)}/局），跨门槛 ${S.r2CrossCand}，被选中 ${S.r2Pick}`);
console.log(`R3 第二张安娜提玛进化候选 ${S.r3Evo2Cand}，被选中 ${S.r3Evo2Pick}`);
console.log(`R3' 进化点花在非安娜提玛 ${S.r3OtherCand}，若加罚会打到的已选 ${S.r3OtherPick}`);
console.log(`R2b 纹章在场且连击∈{1,2} 的决策点 ${S.r2bCand}（${per(S.r2bCand)}/局），其中 anchor 选了结束回合 ${S.r2bPick}`);
console.log(`anchor 全程选「结束回合」次数 ${S.endChosen}（${per(S.endChosen)}/局），END_TURN 类型名 = ${endTypeName}`);
console.log('\n-- 进化/安娜提玛统计 --');
console.log(`EVOLVE 候选总数 ${S.evoTotal}，安娜提玛目标 ${S.evoAna}（一层纹章前 ${S.evoAnaFirst} / 后 ${S.evoAnaSecond}）`);
console.log(`安娜提玛被作为 PLAY_CARD 候选出现 ${S.anaPlayed} 次`);
