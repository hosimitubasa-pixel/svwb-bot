// 逐局完整 log 探针：把「前 4T 没安娜却赢」和「前 4T 有安娜却输」的对局整盘打出来。
//
// 背景：C 臂（只留安娜换牌）里出现反直觉现象 ——
//   前4T 有安娜的局胜率 50.6%，前4T 没安娜的局胜率 69.8%。
// 本探针把两类局摊开：安娜早到手换来什么、代价是什么、纹章到底兑现了几回合。
//
//   node tools/train/tmp_probe_ana_log.mjs --deck 130 --opp-deck 11 --games 150 \
//     --mulligan-ids 10714110 --show 2
import { writeFileSync, mkdirSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { argmaxIndex, scoreCandidates } from '../../src/decide/search.js';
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
const GAMES = Number(arg('games', 150));
const BASE = Number(arg('seed', 20260301));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const SHOW = Number(arg('show', 2)) || 2;
const EARLY = Number(arg('early', 4));
const OUT = String(arg('out', 'logs/train/probe_ana_log.txt'));

const MULLIGAN_IDS = (() => {
  const raw = String(arg('mulligan-ids', '')).trim();
  return raw ? new Set(raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)) : null;
})();
const MCRAW = Number(arg('mulligan-max-cost', NaN));
const MULLIGAN_MAX_COST = Number.isFinite(MCRAW) ? MCRAW : null;
const MULLIGAN_KEEP = !MULLIGAN_IDS && MULLIGAN_MAX_COST === null
  ? null
  : (hc) => (MULLIGAN_IDS ? MULLIGAN_IDS.has(Number(hc?.cardId)) : false)
    || (MULLIGAN_MAX_COST !== null && Number(hc?.cost ?? 99) <= MULLIGAN_MAX_COST);

const ANA = 10714110;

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
const rawId = (c) => Number(c?.cardId ?? c?.id);
const infoOf = (c) => NAMEOF.get(rawId(c)) ?? null;
const nameOf = (c) => {
  const i = infoOf(c);
  if (i) return i.name;
  const n = c?.nameChs || c?.name || c?.nameJa || c?.cardName;
  if (n) return String(n);
  const id = rawId(c);
  return Number.isFinite(id) ? `#${id}` : '?';
};
const cardStr = (c) => {
  const i = infoOf(c);
  const cost = Number(c?.cost ?? i?.cost ?? 0);
  const atk = Number(c?.attack ?? i?.atk ?? 0);
  const hp = Number(c?.health ?? c?.life ?? i?.hp ?? 0);
  const ev = c?.superEvolved ? ' 已超进化' : (c?.evolved ? ' 已进化' : '');
  const isSpell = cost > 0 && atk === 0 && hp === 0;
  return isSpell ? `${nameOf(c)}(${cost}费 法术${ev})` : `${nameOf(c)}(${cost}费 ${atk}/${hp}${ev})`;
};

const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st, which) => {
  const side = which === 'me' ? st?.me : (st?.opponent ?? st?.opp ?? st?.foe);
  return Array.isArray(side?.board) ? side.board : [];
};
const oppOf = (st) => st?.opponent ?? st?.opp ?? st?.foe ?? {};
const turnOf = (st) => Number(st?.turn) || 0;
const hpStr = (st) => `${Number(st?.me?.health ?? 0)} vs ${Number(oppOf(st)?.health ?? 0)}`;
const embZone = (st) => {
  const z = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return z.filter((e) => e && typeof e === 'object');
};
const embOf = (st, id) => embZone(st).find((e) => Number(e.grantCardId ?? e.cardId) === id) ?? null;
// 连击在 me.counters 里（obs.js L101 的取法），且是「本回合已打出张数」⇒ 必须每步现读。
const comboOf = (st) => {
  const c = st?.me?.counters ?? st?.counters ?? {};
  return Number(c.combo ?? c.chain ?? st?.me?.combo ?? 0) || 0;
};

const listStr = (arr) => (arr.length ? arr.map((c) => cardStr(c)).join('  ') : '（空）');

const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: 25,
  anathemaEvoMissingBias: 25,
  anathemaFuelBias: 40,
  anathemaFuelNoEmb: 1,
  anathemaDearPlayBias: 60,
};

// 取牌必须区分区域：PLAY_CARD/FUSION 只查手牌，ATTACK/EVOLVE 只查场面，
// 否则「打出第二张同名牌」会误显示成场上的第一张（已进化）。
const handAt = (st, i) => {
  const h = handOf(st);
  return h[i] ? cardStr(h[i]) : `手#${i}`;
};
const boardAt = (st, i) => {
  const b = boardOf(st, 'me');
  return b[i] ? cardStr(b[i]) : `场#${i}`;
};
const amuletAt = (st, i) => {
  const a = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
  return a[i] ? cardStr(a[i]) : `符#${i}`;
};
const describe = (st, a) => {
  if (!a) return '?';
  switch (a.type) {
    case 'PLAY_CARD': return `打出 ${handAt(st, a.handIndex)}`;
    case 'FUSION': return `融合 ${handAt(st, a.handIndex)} ← ${handAt(st, a.materialIndex)}`;
    case 'ACTIVATE': return `启动护符 ${amuletAt(st, a.amuletIndex)}`;
    case 'ATTACK': {
      const b = boardOf(st, 'opp');
      const tgt = a.targetKind === 'LEADER' ? '敌方主战者' : (b[a.targetIndex] ? cardStr(b[a.targetIndex]) : `敌#${a.targetIndex}`);
      return `攻击 ${boardAt(st, a.attackerIndex)} → ${tgt}`;
    }
    case 'EVOLVE': return `${a.mode === 'super' ? '超进化' : '进化'} ${boardAt(st, a.attackerIndex)}`;
    case 'END_TURN': case 'PASS': case 'WAIT': return '结束回合';
    default: return `${a.type}`;
  }
};

const RESULT_CN = { me: '胜', opponent: '负', draw: '平', unfinished: '未终局' };
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const games = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool', opponentDecider: heurDecide,
    mulligan: MULLIGAN_KEEP ? { keep: MULLIGAN_KEEP } : null,
  });
  await env.observe();

  const lines = [];
  let result = 'unfinished';
  let anaDrawTurn = -1;
  let anaPlayTurn = -1;
  let embTurn = -1;
  let finalTurn = 0;
  let opener = [];
  let lastKey = '';
  // 纹章兑现统计
  let embTurnOpen = false;
  let embTurnHit = false;
  let embTurns = 0;
  let embTurns3 = 0;
  let playedCards = 0;
  // 前 4T 血线/节奏（用来解释「有安娜反而输」）
  let hpDiffAtT5 = null;
  let dmgTakenEarly = null;
  let cardsEarly = 0;
  let boardsEarly = 0;

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;
    if (opener.length === 0) {
      opener = handOf(st).map((c) => cardStr(c));
      lines.push(`  起手（换牌后，${opener.length} 张）: ${opener.join('  ')}`);
    }

    const key = `${turnOf(st)}|${st.activePlayer}`;
    if (key !== lastKey) {
      // 结算上一个我方回合的纹章兑现
      if (embTurnOpen) {
        embTurns += 1;
        if (embTurnHit) embTurns3 += 1;
      }
      embTurnOpen = false;
      embTurnHit = false;
      lastKey = key;
      finalTurn = turnOf(st);
      const mine = st.activePlayer === 'me';
      const emb = embOf(st, ANA);
      if (mine && emb) embTurnOpen = true;
      if (mine && turnOf(st) === 5 && hpDiffAtT5 === null) {
        hpDiffAtT5 = Number(st?.me?.health ?? 0) - Number(oppOf(st)?.health ?? 0);
        dmgTakenEarly = 20 - Number(st?.me?.health ?? 20);
        boardsEarly = boardOf(st, 'me').length;
        if (turnOf(st) === 5) lines.push(`     〔T5 开局血线差 ${hpDiffAtT5 >= 0 ? '+' : ''}${hpDiffAtT5}，前4T 共挨 ${dmgTakenEarly} 伤，前4T 出牌 ${cardsEarly} 张〕`);
      }
      lines.push('');
      lines.push(`  ── T${turnOf(st)} ${mine ? '我方' : '敌方'}   HP ${hpStr(st)}   费用 ${Number(st?.me?.resource ?? 0)}/${Number(st?.me?.maxResource ?? 0)}   PP余 ${Number(st?.me?.pp ?? st?.me?.resource ?? 0)}   连击 ${comboOf(st)}${emb ? `   【纹章在场 剩${Number(emb.countdown ?? emb.remaining ?? '?')}】` : ''}`);
      lines.push(`     我手牌(${handOf(st).length}): ${listStr(handOf(st))}`);
      lines.push(`     我场面: ${listStr(boardOf(st, 'me'))}`);
      lines.push(`     敌场面: ${listStr(boardOf(st, 'opp'))}`);
    }

    const emb = embOf(st, ANA);
    if (emb && embTurn < 0) embTurn = turnOf(st);

    const myTurn = st.activePlayer === 'me';
    if (myTurn) {
      const t = turnOf(st);
      const hi = handOf(st).findIndex((c) => rawId(c) === ANA);
      if (hi >= 0 && anaDrawTurn < 0) anaDrawTurn = t;
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
      const chosenIdx = argmaxIndex(scores);
      const picked = actions[chosenIdx];
      const pickedCard = picked?.type === 'PLAY_CARD' ? handOf(st)[Number(picked.handIndex)] : null;
      if (pickedCard && rawId(pickedCard) === ANA && anaPlayTurn < 0) anaPlayTurn = t;
      if (picked?.type === 'PLAY_CARD') playedCards += 1;
      if (picked?.type === 'PLAY_CARD' && t <= EARLY) cardsEarly += 1;
      const lineIdx = lines.push(`     ▶ ${describe(st, picked)}`) - 1;
      const res = await env.step([chosenIdx]);
      await env.observe();
      if (res.termReason?.[0] != null) { result = res.termReason[0]; break; }
      const cb = comboOf(env.stateAt[0]);
      if (cb >= 1) lines[lineIdx] += `   〔连击 ${cb}〕`;
      if (cb >= 3 && embTurnOpen) embTurnHit = true;
    } else {
      const stepIdx = acts.findIndex((a) => a?.type === 'END_TURN' || a?.type === 'PASS' || a?.type === 'WAIT');
      const res = await env.step([stepIdx >= 0 ? stepIdx : 0]);
      await env.observe();
      if (res.termReason?.[0] != null) { result = res.termReason[0]; break; }
    }
  }
  if (embTurnOpen) { embTurns += 1; if (embTurnHit) embTurns3 += 1; }

  games.push({
    g, seed, result, opener, lines,
    anaDrawTurn, anaPlayTurn, embTurn, embTurns, embTurns3, playedCards,
    hpDiffAtT5, dmgTakenEarly, cardsEarly, boardsEarly,
    noAnaEarly: anaDrawTurn < 0 || anaDrawTurn > EARLY,
    turns: finalTurn,
  });
}

const noAnaWin = games.filter((x) => x.noAnaEarly && x.result === 'me');
const hasAnaLose = games.filter((x) => !x.noAnaEarly && x.result === 'opponent');
const hasAnaWin = games.filter((x) => !x.noAnaEarly && x.result === 'me');
const noAnaLose = games.filter((x) => x.noAnaEarly && x.result === 'opponent');

const out = [];
const L = (s = '') => { out.push(s); };

const armLabel = MULLIGAN_IDS ? `换牌：只留 ${[...MULLIGAN_IDS].join(',')}（其余全换）`
  : (MULLIGAN_MAX_COST !== null ? `换牌：cost<=${MULLIGAN_MAX_COST}` : '不换牌');

const dump = (title, list, n) => {
  L('');
  L('═'.repeat(78));
  L(`${title}   （共 ${list.length} 局，展示前 ${Math.min(n, list.length)} 局完整 log）`);
  L('═'.repeat(78));
  for (const x of list.slice(0, n)) {
    L('');
    L('─'.repeat(78));
    L(`局 #${x.g}  seed=${x.seed}  结果=${RESULT_CN[x.result] ?? x.result}  终局 T${x.turns}`);
    L(`安娜 首进手 T${x.anaDrawTurn < 0 ? '×' : x.anaDrawTurn} / 首次打出 T${x.anaPlayTurn < 0 ? '×' : x.anaPlayTurn} / 得纹章 T${x.embTurn < 0 ? '×' : x.embTurn}`);
    L(`纹章在世我方回合 ${x.embTurns} 个，其中连击达到 3 的 ${x.embTurns3} 个${x.embTurns ? `（兑现率 ${((x.embTurns3 / x.embTurns) * 100).toFixed(0)}%）` : ''}`);
    L(`T5 开局血线差 ${x.hpDiffAtT5 == null ? '-' : (x.hpDiffAtT5 >= 0 ? '+' : '') + x.hpDiffAtT5}  前4T 挨打 ${x.dmgTakenEarly ?? '-'}  前4T 出牌 ${x.cardsEarly} 张`);
    L('─'.repeat(78));
    for (const ln of x.lines) L(ln);
  }
};

L('');
L('═'.repeat(78));
L(`逐局完整 log · deck ${MAIN} vs deck ${OPP} · ${GAMES} 局 · ${armLabel}`);
L('═'.repeat(78));
const wr = (w, l) => (w + l ? `${((w / (w + l)) * 100).toFixed(1)}%` : '-');
L(`  前4T 无安娜：${noAnaWin.length + noAnaLose.length} 局 —— 胜 ${noAnaWin.length} / 负 ${noAnaLose.length}   胜率 ${wr(noAnaWin.length, noAnaLose.length)}`);
L(`  前4T 有安娜：${hasAnaWin.length + hasAnaLose.length} 局 —— 胜 ${hasAnaWin.length} / 负 ${hasAnaLose.length}   胜率 ${wr(hasAnaWin.length, hasAnaLose.length)}`);
const agg = (arr) => {
  const et = arr.reduce((s, x) => s + x.embTurns, 0);
  const e3 = arr.reduce((s, x) => s + x.embTurns3, 0);
  const pc = arr.reduce((s, x) => s + x.playedCards, 0);
  const n = arr.length || 1;
  const hp = arr.filter((x) => x.hpDiffAtT5 != null);
  const hpAvg = hp.length ? hp.reduce((s, x) => s + x.hpDiffAtT5, 0) / hp.length : NaN;
  const dmgAvg = hp.length ? hp.reduce((s, x) => s + x.dmgTakenEarly, 0) / hp.length : NaN;
  const ceAvg = arr.length ? arr.reduce((s, x) => s + x.cardsEarly, 0) / n : NaN;
  return `纹章在世回合 ${et}（兑现 ${e3}，${et ? ((e3 / et) * 100).toFixed(1) : '-'}%）  `
    + `平均出牌 ${(pc / n).toFixed(1)} 张/局  前4T出牌 ${ceAvg.toFixed(2)} 张/T  `
    + `T5血线差 ${Number.isFinite(hpAvg) ? (hpAvg >= 0 ? '+' : '') + hpAvg.toFixed(2) : '-'}  前4T挨打 ${Number.isFinite(dmgAvg) ? dmgAvg.toFixed(2) : '-'}`;
};
L(`  前4T 无安娜组：${agg(noAnaWin.concat(noAnaLose))}`);
L(`  前4T 有安娜组：${agg(hasAnaWin.concat(hasAnaLose))}`);
L('');
L('  四分组明细（关键是血线差与前期出牌数）：');
for (const [label, arr] of [
  ['无安娜·胜', noAnaWin], ['无安娜·负', noAnaLose],
  ['有安娜·胜', hasAnaWin], ['有安娜·负', hasAnaLose],
]) {
  if (!arr.length) { L(`    ${label.padEnd(8)}（0 局）`); continue; }
  const hp = arr.filter((x) => x.hpDiffAtT5 != null);
  const hpAvg = hp.length ? hp.reduce((s, x) => s + x.hpDiffAtT5, 0) / hp.length : NaN;
  const dmg = hp.length ? hp.reduce((s, x) => s + x.dmgTakenEarly, 0) / hp.length : NaN;
  const ce = arr.reduce((s, x) => s + x.cardsEarly, 0) / arr.length;
  const et = arr.reduce((s, x) => s + x.embTurns, 0);
  const e3 = arr.reduce((s, x) => s + x.embTurns3, 0);
  const tn = arr.reduce((s, x) => s + x.turns, 0) / arr.length;
  const ad = arr.filter((x) => x.anaDrawTurn > 0);
  const adAvg = ad.length ? ad.reduce((s, x) => s + x.anaDrawTurn, 0) / ad.length : NaN;
  L(`    ${label.padEnd(8)}${String(arr.length).padStart(3)} 局  T5血线差 ${Number.isFinite(hpAvg) ? (hpAvg >= 0 ? '+' : '') + hpAvg.toFixed(2) : '-'}`
    + `  前4T挨打 ${Number.isFinite(dmg) ? dmg.toFixed(2) : '-'}`
    + `  前4T出牌 ${ce.toFixed(2)}/T`
    + `  场均终局 T${tn.toFixed(1)}`
    + `  安娜均进手 ${Number.isFinite(adAvg) ? 'T' + adAvg.toFixed(2) : '-'}`
    + `  纹章兑现 ${et ? ((e3 / et) * 100).toFixed(0) + '%' : '-'}`);
}

dump('A 类：前 4T 没安娜却赢（要看的就是这类）', noAnaWin, SHOW);
dump('B 类（对照）：前 4T 有安娜却输', hasAnaLose, SHOW);

mkdirSync('logs/train', { recursive: true });
writeFileSync(OUT, `${out.join('\n')}\n`, 'utf8');
process.stdout.write(`${out.join('\n')}\n`);
process.stdout.write(`\n完整输出写入 ${OUT}\n`);
