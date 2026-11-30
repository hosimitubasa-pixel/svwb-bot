/**
 * 单局面诊断：把 PLAN 的 perFirst 候选全打出来，看最好的那条线在哪、被什么打分压住了。
 *
 * 用法：
 *   node tools/train/tmp_plan_dbg.mjs <sceneId> [--file logs/scenes_all_vs39.json] [--top 12]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { applyActionLocally } from '../../src/core/legality.js';
import {
  CLEAR_PLAN, clearPlanValue, comboOf, foeThreatAtk, deerBoardAtk,
  deerTurnEndKill, hasDeerEmblem, hasSuperDeer, checkComboOrder, kitWasteOf,
} from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const sceneId = argv[0];
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const FILE = arg('file', 'logs/scenes_all_vs39.json');
const TOP = Number(arg('top', 12));
const A7_CAP = Number(arg('a7-cap', 12000));

const ruleset = await loadRuleset();
loadCards();
const cardsMod = await import('../../src/knowledge/cards.js');
const cardsArr = cardsMod.CARDS ?? cardsMod.default?.CARDS ?? [];
const cardsById = new Map();
for (const c of cardsArr) if (c?.id != null) cardsById.set(String(c.id), c);
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}

const j = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(j) ? j : (j.scenes || j.items || []);
const sc = arr.find((x) => String(x.id) === sceneId);
if (!sc) throw new Error(`scene ${sceneId} not found in ${FILE}`);
const start = sc.state ?? sc;

const cname = (id) => cardsById.get(String(id))?.name ?? String(id);
const effFoe = (st) => {
  const w = foeThreatAtk(st?.opponent?.board, CLEAR_PLAN.trashWeight);
  const dmg = deerBoardAtk(st);
  return Math.max(0, w - (dmg > 0 ? deerTurnEndKill(st.opponent.board, dmg, CLEAR_PLAN.trashWeight) : 0));
};

const startFoeAtkW = (() => {
  let s = 0;
  for (const u of start?.opponent?.board ?? []) s += Number(u?.attack ?? u?.atk ?? 0) || 0;
  return s;
})();
/**
 * 手牌里最贵的 combo 门槛 —— 与 tmp_clearplan.mjs 的 inferGate 同口径。
 *
 * ⚠ 这个口径本身就是个可疑设计：手牌里有 gate3 的牌（哪怕这回合出不起、也不该出），
 * 叶值就要求终局 combo>=3。串 combo 是 scope:'turn'（回合开始清零），
 * 所以「本回合凑够」的唯一价值是触发本回合的门槛效果，而不是攒到下一回合。
 */
function inferGate(state) {
  let g = 0;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    const g0 = node.gate;
    if (g0 && String(g0.src ?? '') === 'counter' && String(g0.key ?? '') === 'combo') {
      const mn = Number(g0.min);
      if (Number.isFinite(mn) && mn > g) g = mn;
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') walk(v);
    }
  };
  for (const c of state?.me?.hand ?? []) walk(cardsById.get(String(c?.cardId ?? c?.id))?.effects);
  return g;
}
const GATE = arg('gate', '') === '' ? inferGate(start) : Number(arg('gate', '0'));

const ctx = {
  start,
  startCombo: comboOf(start),
  startFoeHp: Number(start?.opponent?.health ?? 0) || 0,
  startFoeAtkW,
  hadEmblem: hasDeerEmblem(start),
  gate: GATE,
  cfg: CLEAR_PLAN,
};

console.log(`== ${sceneId}  turn ${sc.turn ?? '?'}  pp ${start?.me?.resource}  combo ${comboOf(start)}  gate ${GATE}`);
console.log(`   敌: ${(start?.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`).join(' ') || '(空)'}  原始场攻 ${startFoeAtkW}  加权 ${foeThreatAtk(start?.opponent?.board, CLEAR_PLAN.trashWeight).toFixed(2)}`);
console.log(`   我: ${(start?.me?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`).join(' ') || '(空)'}  纹章 ${hasDeerEmblem(start) ? '有' : '无'}`);
console.log(`   手: ${(start?.me?.hand ?? []).map((c) => `${cname(c.id ?? c.cardId)}(${c.cost ?? c.pp ?? '?'})`).join(' / ')}`);

const t0 = Date.now();
const res = enumerateTurnEnds(start, ruleset, {
  valueFn: (s) => clearPlanValue(s, ctx),
  nodeCap: CLEAR_PLAN.nodeCap,
  prune: Number(arg('prune', '1')),
  dedupe: Number(arg('dedupe', '1')),
  drawCap: Number(arg('drawcap', '2')), threatWeight: 0, perFirst: 1,
  trackClear: 1,
  hashCombo: Number(arg('hashcombo', '0')),
});
console.log(`\nA7: nodes ${res.nodes} ends ${res.ends} exact ${res.exact} ${Date.now() - t0}ms`);
if (res.clearMoves) {
  const ord0 = checkComboOrder(start, res.clearMoves, { cardsById, defaultGate: GATE });
  console.log(`可达最小残留 ${res.clearAtk}  线: ${res.clearMoves
    .map((m) => (m.type === 'PLAY_CARD' ? `出${cname(m.cardId)}` : m.type === 'ATTACK' ? '攻' : m.type === 'EVOLVE' ? `进化${m.mode ?? ''}` : m.type))
    .join(' > ')}  fired ${ord0.fired} bad ${ord0.bad}`);
}

const rows = [];
for (const [firstIdx, cand] of res.perFirst) {
  const end = cand.st;
  const ord = checkComboOrder(start, cand.moves, { cardsById, defaultGate: GATE });
  const kit = kitWasteOf(start, cand.moves, { cardsById, ruleset, cfg: CLEAR_PLAN });
  const v2 = cand.v + ord.fired * CLEAR_PLAN.firedBonus - ord.bad * CLEAR_PLAN.blankPlayPenalty
    - kit.waste * CLEAR_PLAN.kitWasteWeight;
  const plays = (cand.moves ?? []).filter((a) => a.type === 'PLAY_CARD');
  rows.push({
    firstIdx, v: cand.v, v2, depth: cand.depth,
    eff: end ? effFoe(end) : NaN,
    face: (end ? foeThreatAtk(end?.opponent?.board, CLEAR_PLAN.trashWeight) : NaN),
    fired: ord.fired, bad: ord.bad, combo: ord.combo,
    kit: kit.waste, kitSpent: kit.spent,
    superDeer: end ? hasSuperDeer(end) : false,
    plays: plays.map((a) => cname(a.cardId)).join('+') || '(无出牌)',
    moves: (cand.moves ?? []).map((a) => `${a.type}:${a.cardId ? cname(a.cardId) : (a.unitId ?? a.mode ?? '')}`).join(' > '),
  });
}
rows.sort((a, b) => b.v2 - a.v2);
console.log(`\nperFirst 候选 ${rows.length} 条（按 v2 降序，前 ${TOP}）`);
console.log('  #  首步 v     v2    叶真残留 出牌                                        fired/bad combo 手段费 鹿超');
for (let i = 0; i < Math.min(TOP, rows.length); i += 1) {
  const r = rows[i];
  console.log(`  ${String(i + 1).padStart(2)} ${String(r.firstIdx).padStart(3)} ${r.v.toFixed(0).padStart(5)} ${r.v2.toFixed(0).padStart(6)} ${(Number.isFinite(r.eff) ? r.eff.toFixed(2) : '  -').padStart(7)}  ${r.plays.padEnd(40).slice(0, 40)} ${r.fired}/${r.bad} ${String(r.combo).padStart(3)} ${r.kit.toFixed(2).padStart(6)} ${r.superDeer ? '✓' : '·'}`);
}
const bestEff = rows.reduce((m, r) => (Number.isFinite(r.eff) && r.eff < m.eff ? r : m), { eff: Infinity });
console.log(`\n真实残留最低的一条：首步 ${bestEff.firstIdx}  v2 ${bestEff.v2.toFixed(0)}  叶真残留 ${bestEff.eff.toFixed(2)}  出牌 ${bestEff.plays}`);
console.log(`  moves: ${bestEff.moves}`);

// --replay：把 best 候选的 moves 用 applyActionLocally 重放一遍，逐步对账。
// 评测脚本 (tmp_clearplan) 走的是这条重放路径，而本文件的「叶真残留」用的是 A7 内部
// cand.st。两者不一致时，先看这里哪一步抛错 —— replayMoves 里是 `catch { break }`，
// 一旦某步抛错就会静默截断，把「解了」误报成「没解」。
if (arg('replay', '')) {
  const bestRow = rows[0];
  const cand = res.perFirst.get(bestRow.firstIdx);
  console.log(`\n==== 重放对账（首步 ${bestRow.firstIdx}）====`);
  let s = start;
  let i = 0;
  for (const a of cand.moves ?? []) {
    i += 1;
    const tag = `${a.type}${a.cardId ? ':' + cname(a.cardId) : ''}`
      + `${a.targetIndex != null ? `@t${a.targetIndex}` : ''}${a.mode ? ':' + a.mode : ''}`;
    try {
      const ns = applyActionLocally(s, a, ruleset);
      if (!ns) {
        console.log(`  ${i} ${tag.padEnd(46)} ⇒ 返回空，重放会在此截断`);
        break;
      }
      s = ns;
      console.log(`  ${i} ${tag.padEnd(46)} ok  敌方 ${JSON.stringify((s.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`))}  加权 ${foeThreatAtk(s.opponent?.board, CLEAR_PLAN.trashWeight).toFixed(2)}`);
    } catch (e) {
      console.log(`  ${i} ${tag.padEnd(46)} ✗ 抛错：${e?.message}  ← 评测脚本会在此静默截断`);
      break;
    }
  }
  console.log(`  重放终局：加权 ${foeThreatAtk(s?.opponent?.board, CLEAR_PLAN.trashWeight).toFixed(2)}  |  A7 叶：${bestRow.eff.toFixed(2)}`);
}
const jsonIdx = arg('json', '');
if (jsonIdx !== '') {
  const pick = jsonIdx === 'best'
    ? rows.find((r) => r.firstIdx === bestEff.firstIdx)
    : rows[Math.max(0, Number(jsonIdx) - 1)];
  const cand = res.perFirst.get(pick.firstIdx);
  console.log(`\n==== moves 原始 JSON（首步 ${pick.firstIdx}）====`);
  console.log(JSON.stringify(cand.moves, null, 1));
}
