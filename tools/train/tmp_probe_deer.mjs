/**
 * 探针：出冰界鹿王之后，手牌里到底有没有「森林的奥秘」，以及还能出哪些牌。
 * 用来判定 `鹿王 > 森林的奥秘 > 绯岸橙醉`（combo 3 恰好触发）这条线为何不在搜索树里。
 *
 * 用法：node tools/train/tmp_probe_deer.mjs [sceneId]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { applyActionLocally, enumerateActions } from '../../src/core/legality.js';
import { comboOf, clearPlanValue, checkComboOrder, CLEAR_PLAN } from '../../src/decide/clear-plan.js';

const sceneId = process.argv[2] || '20260216_t9_9';
const ruleset = await loadRuleset();
loadCards();
const cardsMod = await import('../../src/knowledge/cards.js');
const cardsById = new Map();
for (const c of cardsMod.CARDS ?? []) if (c?.id != null) cardsById.set(String(c.id), c);
if (cardsById.size === 0) {
  const raw = JSON.parse(readFileSync('data/cards/sv-cards.json', 'utf8'));
  for (const c of Array.isArray(raw) ? raw : Object.values(raw)) {
    if (c?.id != null) cardsById.set(String(c.id), c);
  }
}
const cname = (id) => cardsById.get(String(id))?.name ?? String(id);

const j = JSON.parse(readFileSync('logs/scenes_all_vs39.json', 'utf8'));
const list = Array.isArray(j) ? j : (j.scenes ?? j.items ?? []);
const rec = list.find((r) => (r.id ?? r.sceneId) === sceneId)
  ?? list.find((r) => JSON.stringify(r).includes(sceneId));
let start = rec?.state ?? rec?.start ?? rec;
if (start?.state) start = start.state;

const hand = (st) => (st?.me?.hand ?? []).map((c) => cname(c?.cardId ?? c?.id)).join(' / ') || '(空)';
const show = (tag, st) => console.log(
  `${tag}  pp ${st?.me?.resource}  combo ${comboOf(st)}  handCap ${ruleset?.handCap ?? '?'}\n  手: ${hand(st)}`,
);

show('[起始]', start);

// 找出手牌里的冰界鹿王
const deerIdx = (start?.me?.hand ?? []).findIndex((c) => String(c?.cardId ?? c?.id) === '10714120');
if (deerIdx < 0) { console.log('手牌里没有鹿王，退出'); process.exit(0); }

const s1 = applyActionLocally(start, { type: 'PLAY_CARD', handIndex: deerIdx, cardId: '10714120', boardIndex: 0 }, ruleset);
show('[出了鹿王]', s1);

const acts = enumerateActions(s1, ruleset) ?? [];
console.log(`\n可行动作 ${acts.length} 个：`);
const counts = new Map();
for (const a of acts) {
  const key = a.type === 'PLAY_CARD' ? `PLAY ${cname(a.cardId)}` : a.type;
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
for (const [k, n] of counts) console.log(`  ${k} × ${n}`);

// ---- 手工走「鹿王 > 奥秘 > 奥秘 > 绯岸橙醉」并算叶值，与 perFirst 的最优比 ----
const pick = (st, cardId) => {
  const idx = (st?.me?.hand ?? []).findIndex((c) => String(c?.cardId ?? c?.id) === cardId);
  return idx < 0 ? null : { type: 'PLAY_CARD', handIndex: idx, cardId, boardIndex: 0 };
};
let cur = s1;
const trail = ['冰界鹿王'];
for (const cid of ['90011310', '90011310', '10913310']) {
  const a = pick(cur, cid);
  if (!a) { console.log(`\n✗ 出不了 ${cname(cid)}（手牌里没有）`); cur = null; break; }
  const nxt = applyActionLocally(cur, a, ruleset);
  if (!nxt) { console.log(`\n✗ applyActionLocally 返回空：${cname(cid)}`); cur = null; break; }
  cur = nxt;
  trail.push(cname(cid));
}
if (cur) {
  const ord = checkComboOrder(start, trail.map((n, i) => ({ type: 'PLAY_CARD', cardId: ['10714120', '90011310', '90011310', '10913310'][i], n })), { cardsById, defaultGate: 3 });
  console.log(`\n手工线 ${trail.join(' > ')}`);
  console.log(`  pp ${cur?.me?.resource}  combo ${comboOf(cur)}  fired ${ord.fired} bad ${ord.bad}`);
  const ctx = {
    start, startCombo: comboOf(start),
    startFoeHp: Number(start?.opponent?.health ?? 0) || 0,
    startFoeAtkW: (start?.opponent?.board ?? []).reduce((s, u) => s + (Number(u?.attack ?? u?.atk) || 0), 0),
    hadEmblem: false, gate: 3, cfg: CLEAR_PLAN,
  };
  console.log(`  叶 v = ${clearPlanValue(cur, ctx).toFixed(2)}  （对比 perFirst 首步0 最优 v = -298）`);
  console.log(`  账面敌场: ${(cur?.opponent?.board ?? []).map((u) => `${u.attack ?? u.atk}/${u.health ?? u.life}`).join(' ') || '(空)'}`);
}
