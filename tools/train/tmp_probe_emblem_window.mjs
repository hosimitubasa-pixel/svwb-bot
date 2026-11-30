// 纹章空转窗口探针：把「纹章在世且 combo<3 收手」的每一回合 T，
// 连同前一个我方回合 T-1、后一个我方回合 T+1 的手牌与出牌全序打印出来。
//
// 目的：判断空转到底属于哪一类
//   (a) 手里本来就没牌        -> 抽牌/牌表问题
//   (b) 手里有牌但都太贵      -> 费用曲线问题
//   (c) 手里有便宜牌却没打    -> 决策问题（这时加价/加维度才有意义）
//
//   node tools/train/tmp_probe_emblem_window.mjs --deck 130 --games 32 --seed 20260201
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
const OPPS = String(arg('decks', '130')).split(',').map((s) => Number(s.trim())).filter(Number.isFinite);
const GAMES = Number(arg('games', 32));
const BASE = Number(arg('seed', 20260201));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const PLAY_ANA = Number(arg('play-ana', 25)) || 0;
const EVO_MISS = Number(arg('evo-missing', 25)) || 0;
const FUEL = Number(arg('fuel', 15)) || 0;
const AMMO_GATE = Number(process.env.AMMO_GATE || 0) === 1 ? 1 : 0;
const AMMO_MAXCOST = Number(process.env.AMMO_MAXCOST || 1);
const FUEL_STRICT = Number(arg('fuel-mode-strict', 0)) === 1 ? 1 : 0;
const FUEL_NO_EMB = Number(arg('fuel-no-emb', 0)) === 1 ? 1 : 0;
const DEAR_SEP = Number(arg('dear-super-evo', 0)) || 0;
const DEAR_PLAY = Number(arg('dear-play', 0)) || 0;
// 打印多少个窗口（避免刷屏），0 = 全部
const SHOW = Number(arg('show', 0));

const ANA = 10714110;
const FAIRY = 90011110;
const SECRET = 90011310;
const EVIDENCE = 90001210;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

// id -> {name, cost} 便于打印
const NAMEOF = new Map();
for (const c of cards.cards) NAMEOF.set(Number(c.cardId ?? c.id), { name: c.nameChs || c.name || String(c.cardId), cost: Number(c.cost ?? 99) });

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
  anathemaPlayAnaBias: PLAY_ANA,
  anathemaEvoMissingBias: EVO_MISS,
  anathemaFuelBias: FUEL,
  anathemaFuelCards: '10514120:2,10714120:2,10503210:2,10913310:1,10911110:1,10511310:2,10513310:1',
  anathemaFuelModeStrict: FUEL_STRICT,
  anathemaFuelNoEmb: FUEL_NO_EMB,
  anathemaDearSuperEvoBias: DEAR_SEP,
  anathemaDearPlayBias: DEAR_PLAY,
  anathemaAmmoGate: AMMO_GATE,
  anathemaAmmoMaxCost: AMMO_MAXCOST,
};
const heurDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myDecide = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const idOf = (c) => Number(c?.cardId ?? c?.id ?? -1);
const costOf = (c) => { const v = Number(c?.cost ?? 99); return Number.isFinite(v) ? v : 99; };
const nameOfCard = (c) => NAMEOF.get(idOf(c))?.name ?? `#${idOf(c)}`;
const isEnd = (a) => a?.type === 'END_TURN';

const handStr = (hand) => {
  if (!hand || hand.length === 0) return '（空手牌）';
  return hand
    .map((c) => `${nameOfCard(c)}${costOf(c)}`)
    .join(' ');
};
const actStr = (a, st) => {
  if (!a) return '?';
  if (isEnd(a)) return 'END';
  if (a.type === 'PLAY_CARD') {
    const c = st?.me?.hand?.[Number(a.handIndex ?? -1)];
    const nm = nameOfCard(c);
    const mi = a.modeIndex != null ? `[mode${a.modeIndex}]` : (a.modeIndexes != null ? `[modes${a.modeIndexes}]` : '');
    const pm = a.playMode != null ? `{pm${a.playMode}}` : '';
    return `${nm}${costOf(c)}${mi}${pm}`;
  }
  if (a.type === 'EVOLVE') {
    // legality 写的字段名是 attackerIndex（不是 boardIndex），两者都兜一下。
    const bi = a.attackerIndex ?? a.boardIndex;
    const c = bi != null ? st?.me?.board?.[Number(bi)] : null;
    const md = a.mode ? `[${a.mode}]` : '';
    return `EVOLVE${md}(${c ? nameOfCard(c) : '?'})`;
  }
  if (a.type === 'ATTACK') {
    const c = a.attackerIndex != null ? st?.me?.board?.[Number(a.attackerIndex)] : null;
    return `ATTACK(${c ? nameOfCard(c) : '?'})`;
  }
  return a.type;
};

// 每局 -> 我方回合记录数组
const windows = [];
let statWindows = 0, statHandEmpty = 0, statHandAllExpensive = 0, statHadCheapUnplayed = 0;
let statEndReachable = 0, statSedesFirst = 0;
let sumHandAtT = 0, sumCheapAtT = 0, sumAmmoAtT = 0, sumPpAtT = 0;

for (const OPP of OPPS) {
  const oppDeck = lib.decks[OPP];
  for (let g = 0; g < GAMES; g += 1) {
    const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
    const env = new VectorEnv({
      ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
      deckMode: 'vsPool', opponentDecider: heurDecide,
    });
    await env.observe();
    const turns = new Map(); // turn -> record
    const order = [];        // 我方回合号顺序
    for (let steps = 0; steps < 6000; steps += 1) {
      const st = env.stateAt[0];
      const acts = env.actions[0];
      if (!st || !Array.isArray(acts) || acts.length === 0) break;
      const picked = myDecide(st);
      let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
      const endIdx = acts.findIndex(isEnd);
      if (a < 0) a = endIdx >= 0 ? endIdx : acts.length - 1;
      const act = acts[a];
      const res = await env.step([a]);
      await env.observe();
      if (st.activePlayer !== 'me') {
        if (res.termReason?.[0] != null) break;
        continue;
      }
      const turn = Number(st.turn) || 0;
      const hand = Array.isArray(st.me.hand) ? st.me.hand : [];
      const combo = Number(st.me.counters?.combo ?? 0) || 0;
      const pp = Number(st.me.resource ?? 0) || 0;
      const emblem = (st.me.emblems ?? []).some((e) => e && Number(e.grantCardId) === ANA);
      let rec = turns.get(turn);
      if (!rec) {
        rec = {
          turn, startHand: hand.slice(), startPp: pp, startCombo: combo,
          hadEmblem: false, plays: [], endCombo: combo, endHand: hand.slice(), endPp: pp,
        };
        turns.set(turn, rec);
        order.push(turn);
      }
      if (emblem) rec.hadEmblem = true;
      if (isEnd(act)) {
        rec.endCombo = combo;
        rec.endHand = hand.slice();
        rec.endPp = pp;
        rec.endEmblem = emblem;
      } else {
        rec.plays.push({ kind: act.type, txt: actStr(act, st), comboBefore: combo, ppBefore: pp });
      }
      if (res.termReason?.[0] != null) break;
    }
    // 找所有 T：收手时纹章在世且 combo<3
    for (let i = 0; i < order.length; i += 1) {
      const rec = turns.get(order[i]);
      if (!rec || rec.endEmblem !== true) continue;
      if (Number(rec.endCombo ?? 0) >= 3) continue;
      const prev = i > 0 ? turns.get(order[i - 1]) : null;
      const next = i + 1 < order.length ? turns.get(order[i + 1]) : null;
      statWindows += 1;
      const hT = rec.startHand ?? [];
      const cheapT = hT.filter((c) => costOf(c) <= 1).length;
      const ammoT = hT.filter((c) => [FAIRY, SECRET, EVIDENCE].includes(idOf(c))).length;
      sumHandAtT += hT.length; sumCheapAtT += cheapT; sumAmmoAtT += ammoT; sumPpAtT += Number(rec.startPp ?? 0);
      if (hT.length === 0) statHandEmpty += 1;
      else if (cheapT === 0) statHandAllExpensive += 1;
      const nPlay = (rec.plays ?? []).filter((p) => p.kind === 'PLAY_CARD').length;
      if (cheapT > 0 && nPlay === 0) statHadCheapUnplayed += 1;
      // 收手时点是否本可达成 combo>=3：用剩余 PP 贪心买 0/低费牌，看能否补足缺口
      const gap = 3 - Number(rec.endCombo ?? 0);
      let ppLeft = Number(rec.endPp ?? 0);
      let nCan = 0;
      const costsNow = (rec.endHand ?? []).map(costOf).sort((x, y) => x - y);
      for (const cx of costsNow) { if (cx <= ppLeft) { ppLeft -= cx; nCan += 1; } }
      const reachable = nCan >= gap;
      if (reachable) statEndReachable += 1;
      // T 回合第一个 PLAY 是否为 7 费赛德斯（吃光 PP）
      const firstPlay = (rec.plays ?? []).find((p) => p.kind === 'PLAY_CARD');
      const sedesFirst = firstPlay != null && firstPlay.txt.startsWith('离合有终');
      if (sedesFirst) statSedesFirst += 1;
      windows.push({ game: `${OPP}#${g} seed=${seed}`, rec, prev, next, reachable, sedesFirst, gap, nCan });
    }
  }
}

const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '-');
const avg = (n, d) => (d > 0 ? (n / d).toFixed(2) : '-');

console.log(`=============== 纹章空转窗口 deck=${MAIN} opp=${OPPS.join(',')} games=${GAMES}/each ===============`);
console.log(`配置：play-ana=${PLAY_ANA} evo-missing=${EVO_MISS} fuel=${FUEL} ammoGate=${AMMO_GATE} fuelModeStrict=${FUEL_STRICT}`);
console.log(`空转窗口（纹章在世且 combo<3 收手）${statWindows} 个`);
console.log('');
console.log('--- T 回合开局状态归类 ---');
console.log(`  开局空手牌            ${statHandEmpty} / ${statWindows} = ${pct(statHandEmpty, statWindows)}`);
console.log(`  开局有牌但全 >=2 费    ${statHandAllExpensive} / ${statWindows} = ${pct(statHandAllExpensive, statWindows)}`);
console.log(`  开局有 <=1 费牌但一张没打 ${statHadCheapUnplayed} / ${statWindows} = ${pct(statHadCheapUnplayed, statWindows)}`);
console.log(`  收手时点本可补足 combo>=3 ${statEndReachable} / ${statWindows} = ${pct(statEndReachable, statWindows)}   <== 纯决策可救`);
console.log(`  T 回合第一个 PLAY 是 7 费赛德斯 ${statSedesFirst} / ${statWindows} = ${pct(statSedesFirst, statWindows)}   <== PP 清零元凶`);
console.log(`  开局手牌数均值 ${avg(sumHandAtT, statWindows)}  其中 <=1 费均值 ${avg(sumCheapAtT, statWindows)}  其中妖精/奥秘/证据均值 ${avg(sumAmmoAtT, statWindows)}  开局 PP 均值 ${avg(sumPpAtT, statWindows)}`);
console.log('');
{
  const rs = windows.filter((w) => w.reachable).map((w, i) => w.game);
  const sd = windows.filter((w) => w.sedesFirst).map((w) => w.game);
  console.log(`  可达窗口：${rs.length ? rs.join(', ') : '—'}`);
  console.log(`  赛德斯开局窗口：${sd.length ? sd.join(', ') : '—'}`);
  console.log('');
}

const dump = (label, r, prevRec) => {
  if (!r) { console.log(`  ${label}  —— 无该回合`); return; }
  // 纹章口径：`hadEmblem` 取本回合第一帧，可能早于回合内的得纹章动作，也可能因
  // L147-150 跳过非我方帧而丢动作。更硬的口径是「上一回合收手时的 endEmblem」，
  // 两者并列打印，不一致处用 ⚠ 标出。
  const prevEmb = label === 'T' && prevRec ? prevRec.endEmblem : undefined;
  const embTxt = r.hadEmblem ? '有' : '无';
  const prevTxt = prevEmb === undefined ? '' : `  上回合收手纹章=${prevEmb ? '有' : '无'}`;
  const warn = prevEmb !== undefined && prevEmb !== r.hadEmblem ? ' ⚠不一致' : '';
  console.log(`  ${label} T${r.turn}  开局 PP=${r.startPp} combo=${r.startCombo} 纹章=${embTxt}${prevTxt}${warn}`);
  console.log(`    开局手牌(${(r.startHand ?? []).length})：${handStr(r.startHand)}`);
  const ps = r.plays ?? [];
  if (ps.length === 0) console.log('    出牌：无（直接 END）');
  else {
    ps.slice(0, 14).forEach((p, i) => console.log(`    出牌${i + 1}：${p.txt}   (combo ${p.comboBefore}->?, PP ${p.ppBefore})`));
    if (ps.length > 14) console.log(`    ...省略 ${ps.length - 14} 步`);
  }
  console.log(`    收手 combo=${r.endCombo} PP=${r.endPp} 残手(${(r.endHand ?? []).length})：${handStr(r.endHand)}`);
  if (r.endEmblem === true && Number(r.endCombo ?? 0) < 3) {
    const gap = 3 - Number(r.endCombo ?? 0);
    let ppL = Number(r.endPp ?? 0);
    let nC = 0;
    const cs = (r.endHand ?? []).map(costOf).sort((x, y) => x - y);
    for (const cx of cs) if (cx <= ppL) { ppL -= cx; nC += 1; }
    if (nC >= gap) console.log(`    ★★★ 本可补足：缺口 ${gap} 张，剩余 PP ${r.endPp} 仍能打出 ${nC} 张（打完 PP 余 ${ppL}）`);
    else if (Number(r.endPp ?? 0) >= 2) console.log(`    ！ PP 剩 ${r.endPp} 但手里能打的只有 ${nC} 张（缺口 ${gap}）`);
  }
};

const shown = SHOW > 0 ? Math.min(SHOW, windows.length) : windows.length;
for (let i = 0; i < shown; i += 1) {
  const w = windows[i];
  console.log(`=========== [${i + 1}/${statWindows}] ${w.game}  T=${w.rec.turn}${w.reachable ? '  ★本可达成' : ''}${w.sedesFirst ? '  ◆赛德斯开局' : ''} ===========`);
  dump('T-1', w.prev);
  dump('T  ', w.rec, w.prev);
  dump('T+1', w.next);
  console.log('');
}
if (shown < windows.length) console.log(`（仅显示前 ${shown} 个窗口，共 ${windows.length}）`);
