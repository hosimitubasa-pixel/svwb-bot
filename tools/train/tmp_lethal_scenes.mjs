/**
 * 斩杀窗口 A/B：对进窗口的局面，看 `planClear` 关/开斩杀项时终局敌方血量。
 *
 * 「解场都能解，但手上伤害够能不能杀」——进窗口的局面本来就少（286 局 29 个，
 * 10.1%），所以这里逐局列出，不做胜率推断。
 *
 * 用法：node tools/train/tmp_lethal_scenes.mjs [--file logs/scenes_all_vs39.json] [--margin 0]
 *        [--win-bonus 5000] [--face-w 20] [--node-cap 12000]
 */
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { applyActionLocally } from '../../src/core/legality.js';
import { inLethalRange, maxLethalUpper } from '../../src/decide/lethal.js';
import { CLEAR_PLAN, planClear, comboOf, comboGateOfCard } from '../../src/decide/clear-plan.js';

const argv = process.argv.slice(2);
const arg = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};
const FILE = arg('file', 'logs/scenes_all_vs39.json');
const MARGIN = Number(arg('margin', 0)) || 0;
const WIN_BONUS = Number(arg('win-bonus', 5000));
const FACE_W = Number(arg('face-w', 20));
const NODE_CAP = Number(arg('node-cap', 12000)) || 12000;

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
const cname = (id) => cardsById.get(String(id))?.name ?? String(id);

const j = JSON.parse(readFileSync(FILE, 'utf8'));
const arr = Array.isArray(j) ? j : (j.scenes || j.items || []);
const items = arr.filter((x) => x?.state);

const inferGate = (st) => {
  let g = 0;
  for (const c of st?.me?.hand ?? []) {
    const v = Number(comboGateOfCard(cardsById.get(String(c?.cardId ?? c?.id))) ?? 0) || 0;
    if (v > g) g = v;
  }
  return g;
};

const replay = (st, acts) => {
  let s = st;
  for (const a of acts) {
    try {
      const ns = applyActionLocally(s, a, ruleset);
      if (!ns) break;
      s = ns;
    } catch { break; }
  }
  return s;
};

const run = (st, gate, plan) =>
  planClear(st, ruleset, { gate, cardsById, plan: { nodeCap: NODE_CAP, ...plan } });

const wins = items.filter((x) => inLethalRange(x.state, ruleset, MARGIN));
console.log(`局面 ${items.length}｜进窗口 ${wins.length}（margin ${MARGIN}）`);
console.log(`B = { lethalMode:1, lethalWinBonus:${WIN_BONUS}, lethalFaceWeight:${FACE_W} }\n`);

const hdr = `${'id'.padEnd(15)} ${'t'.padStart(3)} ${'敌血'.padStart(4)} ${'上界'.padStart(4)} ${'A终血'.padStart(5)} ${'B终血'.padStart(5)} ${'A账'.padStart(6)} ${'B账'.padStart(6)} A首 B首`;
console.log(hdr);
console.log('-'.repeat(hdr.length));

let aKill = 0;
let bKill = 0;
let aCleared = 0;
let bCleared = 0;
let changed = 0;
const worse = [];
for (const it of wins) {
  const st = it.state;
  const gate = inferGate(st);
  const hp0 = Number(st?.opponent?.health ?? 0) || 0;
  let A;
  let B;
  try { A = run(st, gate, {}); } catch (e) { A = { err: e?.message }; }
  try { B = run(st, gate, { lethalMode: 1, lethalWinBonus: WIN_BONUS, lethalFaceWeight: FACE_W }); } catch (e) { B = { err: e?.message }; }
  if (A.err || B.err) {
    console.log(`${String(it.id).padEnd(15)} ERR ${A.err ?? ''} ${B.err ?? ''}`);
    continue;
  }
  const sa = replay(st, A.moves);
  const sb = replay(st, B.moves);
  const hpa = Number(sa?.opponent?.health ?? 0) || 0;
  const hpb = Number(sb?.opponent?.health ?? 0) || 0;
  const boa = (sa?.opponent?.board ?? []).length;
  const bob = (sb?.opponent?.board ?? []).length;
  if (hpa <= 0) aKill += 1;
  if (hpb <= 0) bKill += 1;
  if (boa === 0) aCleared += 1;
  if (bob === 0) bCleared += 1;
  const diff = A.index !== B.index;
  if (diff) changed += 1;
  // B 既没多杀、解场也没更好、还把血打得更少 ⇒ 记成退步样本
  if (hpb > hpa && bob > boa) worse.push({ id: it.id, hpa, hpb, boa, bob });
  console.log(
    `${String(it.id).padEnd(15)} ${String(st?.turn ?? 0).padStart(3)} ${String(hp0).padStart(4)} ${String(maxLethalUpper(st, ruleset)).padStart(4)} ${String(hpa).padStart(5)} ${String(hpb).padStart(5)} ${A.value.toFixed(0).padStart(6)} ${B.value.toFixed(0).padStart(6)} ${String(A.index).padStart(3)} ${String(B.index).padStart(3)}${diff ? '  *' : ''}`,
  );
}

console.log('-'.repeat(hdr.length));
console.log(`A 击杀 ${aKill}/${wins.length}｜B 击杀 ${bKill}/${wins.length}｜A 清空 ${aCleared}｜B 清空 ${bCleared}｜首步不同 ${changed}`);
if (worse.length) {
  console.log(`\nB 更差（血没多打、场面反而更差）${worse.length} 局：`);
  for (const w of worse) console.log(`  ${w.id} 血 ${w.hpa}→${w.hpb}  敌随从 ${w.boa}→${w.bob}`);
}
