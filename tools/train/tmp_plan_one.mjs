/**
 * 单局面「只走 planClear」的对账脚本：不和 dbg 的手工复算混在一起。
 *
 * 用途：当评测脚本 (tmp_clearplan) 与 tmp_plan_dbg 对同一局面给出不同残留时，
 * 用本脚本在**干净起点**上跑 planClear，看它到底选了什么、真残留多少。
 *
 * 用法：node tools/train/tmp_plan_one.mjs <sceneId> [--file logs/scenes_all_vs39.json] [--kit 45]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { applyActionLocally } from '../../src/core/legality.js';
import {
  CLEAR_PLAN, planClear, comboOf, foeThreatAtk, deerBoardAtk, deerTurnEndKill, comboGateOfCard,
} from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const sceneId = argv[0];
const arg = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
};
const FILE = arg('file', 'logs/scenes_all_vs39.json');
const KIT = Number(arg('kit', CLEAR_PLAN.kitWasteWeight));

const ruleset = await loadRuleset();
loadCards();
const cardsMod = await import('../../src/knowledge/cards.js');
const cardsArr = cardsMod.CARDS ?? cardsMod.default?.CARDS ?? [];
const cardsById = new Map();
for (const c of cardsArr) if (c?.id != null) cardsById.set(String(c.id), c);
// `loadCards()` 之后 CARDS 可能仍是空数组（取决于调用时序），此时退回卡表文件。
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}
console.log(`[cards] CARDS ${cardsArr.length} 条 ⇒ 索引 ${cardsById.size} 张`);
const cname = (id) => cardsById.get(String(id))?.name ?? String(id);

const j = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(j) ? j : (j.scenes || j.items || []);
const sc = arr.find((x) => String(x.id) === sceneId);
if (!sc) throw new Error(`scene ${sceneId} not found`);
const start = sc.state;

const TRASH_W = CLEAR_PLAN.trashWeight;
const effFoe = (st) => {
  const w = foeThreatAtk(st?.opponent?.board, TRASH_W);
  const dmg = deerBoardAtk(st);
  return dmg > 0 ? Math.max(0, w - deerTurnEndKill(st?.opponent?.board, dmg, TRASH_W)) : w;
};

// 与 tmp_clearplan.mjs 的 inferGate 同口径：手牌里最贵的 combo 门槛。
// 不同口径会让两边在「凑连击 vs 解场」上选出不同的线，对账时必踩。
const inferredGate = (() => {
  let g = 0;
  for (const c of start?.me?.hand ?? []) {
    const card = cardsById.get(String(c?.cardId ?? c?.id));
    const v = Number(comboGateOfCard(card) ?? 0) || 0;
    if (v > g) g = v;
  }
  return g;
})();
const GATE = arg('gate', '') === '' ? inferredGate : Number(arg('gate', '0'));

const plan = planClear(start, ruleset, {
  gate: GATE,
  cardsById,
  plan: { nodeCap: 20000, trashWeight: TRASH_W, kitWasteWeight: KIT },
});

console.log(`== ${sceneId}  pp ${start?.me?.resource}  combo ${comboOf(start)}  gate ${GATE}  kitWasteWeight ${KIT}`);
console.log(`   敌: ${(start?.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`).join(' ') || '(空)'}  加权 ${foeThreatAtk(start?.opponent?.board, TRASH_W).toFixed(2)}`);
console.log(`   手: ${(start?.me?.hand ?? []).map((c) => `${cname(c.id ?? c.cardId)}(${c.cost ?? c.pp})`).join(' / ')}`);
console.log(`\nplanClear ⇒ 首步 ${plan.index}  value ${plan.value.toFixed(0)}  raw ${plan.rawValue.toFixed(0)}  kitWaste ${plan.kitWaste.toFixed(2)}  fired ${plan.orderFired} bad ${plan.orderBad}  nodes ${plan.nodes} exact ${plan.exact}  ${plan.ms}ms`);
console.log(`   moves: ${plan.moves.map((a) => `${a.type}${a.cardId ? ':' + cname(a.cardId) : ''}${a.targetIndex != null ? '@t' + a.targetIndex : ''}`).join(' > ')}`);

// 逐步重放 + 真残留
let s = start;
for (const a of plan.moves) {
  try {
    const ns = applyActionLocally(s, a, ruleset);
    if (!ns) {
      console.log('   ⚠ 重放返回空，后续截断');
      break;
    }
    s = ns;
  } catch (e) {
    console.log(`   ⚠ 重放抛错 ${e?.message}`);
    break;
  }
}
console.log(`\n   重放终局敌方: ${(s?.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`).join(' ') || '(空)'}`);
console.log(`   账面加权 ${foeThreatAtk(s?.opponent?.board, TRASH_W).toFixed(2)}  含鹿真残留 ${effFoe(s).toFixed(2)}`);
