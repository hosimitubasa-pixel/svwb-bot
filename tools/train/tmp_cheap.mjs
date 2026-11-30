// 「不跑 DFS，直接算场攻」能不能替代回合末枚举做解场判定？
//
// 用户的方案：先廉价算一遍场攻，差得太多就直接判定「必须解场」，只在那个分支上用
// 贵的算法；不必每回合都展开整棵回合末树（A7 的 DFS）。
//
// 本工具只做一件事：拿已知的漏解场景（logs/scenes_vs39.json），把几种**零搜索**
// 的廉价判据跟 DFS 真值（`enumerateTurnEnds` 的 `clearAtk`）逐条对照。
// 判据都是 O(手牌) 的整数算术，比 DFS 便宜四五个数量级。
//
// 用法：
//   node tools/train/tmp_cheap.mjs --file logs/scenes_vs39.json --limit 40
import { readFileSync } from 'node:fs';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { reachDamageUpperBound } from '../../src/decide/rollout.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const FILE = arg('file', 'logs/scenes_vs39.json');
const LIMIT = Number(arg('limit', 40));
const CAP = Number(arg('node-cap', 20000));

const ruleset = await loadRuleset();
const lib = loadCards();
const fixture = JSON.parse(readFileSync(FILE, 'utf8'));

const sum = (b, k) => (Array.isArray(b) ? b : []).reduce((s, u) => s + (Number(u?.[k]) || 0), 0);
const live = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0);

const RUSH_KW = new Set(['rush', '突进', 'storm', 'charge', '疾驰']);
const kwOf = (c) => {
  const card = lib.byId?.[String(c?.cardId ?? c?.id ?? '')];
  return [...(Array.isArray(c?.keywords) ? c.keywords : []), ...(Array.isArray(card?.keywords) ? card.keywords : [])];
};

// 手牌里**当回合就能打到敌方随从**的伤害：突进/疾驰随从的攻击力，按 PP 预算贪心取最大。
// 这是 reachDamageUpperBound 完全漏掉的一块 —— 它只认「入场曲减敌方血」（安娜式），
// 而连击妖真正的解场手段恰恰是打低费突进随从。这也是漏解场景里大量出现
// 「我上界 0 但 DFS 说可清」的原因。
function handRushAtk(st) {
  const pp = Number(st?.me?.resource ?? 0) || 0;
  const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
  const cands = [];
  for (const c of hand) {
    if (!c) continue;
    const cost = Number(c.cost ?? 0) || 0;
    if (cost > pp) continue;
    if (!kwOf(c).some((k) => RUSH_KW.has(String(k)))) continue;
    const card = lib.byId?.[String(c?.cardId ?? c?.id ?? '')];
    const atk = Number(c.attack ?? c.atk ?? card?.atk ?? 0) || 0;
    if (atk > 0) cands.push({ cost, atk });
  }
  cands.sort((a, b) => b.atk / Math.max(1, a.cost) - a.atk / Math.max(1, b.cost));
  let bud = pp;
  let out = 0;
  for (const o of cands) {
    if (o.cost <= bud) {
      bud -= o.cost;
      out += o.atk;
    }
  }
  return out;
}

// 零搜索的伤害上界 = 场上攻击力 + 一次进化加成 + 手牌突进攻击力 + 手牌减血（安娜式）。
function dmgBound(st) {
  const foe = live(st?.opponent?.board);
  if (!foe.length) return 0;
  const mine = live(st?.me?.board);
  const myAtk = sum(mine, 'attack');
  const sep = Number(st?.me?.sepRemaining ?? 0) || 0;
  const ep = Number(st?.me?.epRemaining ?? 0) || 0;
  const evo = mine.length ? (sep > 0 ? 3 : ep > 0 ? 2 : 0) : 0;
  // reachDamageUpperBound 已经把「场攻 + 进化 + 减血」合成了一个数，倒推出减血那部分。
  let reduce = 0;
  try {
    reduce = Math.max(0, reachDamageUpperBound(st, 0) - myAtk - evo);
  } catch {
    reduce = 0;
  }
  return myAtk + evo + reduce + handRushAtk(st);
}

const rows = [];
const scenes = (fixture.scenes ?? []).slice(0, LIMIT);
console.log(`fixture ${FILE}｜场景 ${scenes.length}｜nodeCap ${CAP}\n`);

for (const sc of scenes) {
  const st = sc.state;
  const foe = live(st?.opponent?.board);
  const res = enumerateTurnEnds(st, ruleset, {
    valueFn: () => 0,
    threatWeight: 0,
    nodeCap: CAP,
    maxMoves: 20,
    dedupe: 1,
    trackClear: 1,
  });
  if (!res.exact) continue;
  rows.push({
    id: sc.id,
    turn: sc.turn,
    clearAtk: res.clearAtk,
    dmg: dmgBound(st),
    foeLife: sum(foe, 'health'),
    myAtk: sum(live(st?.me?.board), 'attack'),
    foeAtk: sum(foe, 'attack'),
    gapAtk: sum(foe, 'attack') - sum(live(st?.me?.board), 'attack'),
    foeN: foe.length,
    cleared: sc.foeAtkAfter === 0,
  });
}

const n = rows.length;
const yes = rows.filter((r) => r.clearAtk === 0);
const no = rows.filter((r) => r.clearAtk > 0);
console.log(`可判定 ${n}｜DFS 说物理可清到 0：${yes.length}｜清不到 0：${no.length}\n`);

// 判据 1：伤害上界 ≥ 敌方总血量 ⇒ 预测「可清」
let tp = 0;
let fp = 0;
for (const r of yes) if (r.dmg >= r.foeLife) tp += 1;
for (const r of no) if (r.dmg >= r.foeLife) fp += 1;
console.log('判据1「伤害上界 ≥ 敌方总血量 ⇒ 可清」');
console.log(`  召回 ${tp}/${yes.length}（${yes.length ? ((tp / yes.length) * 100).toFixed(0) : 0}%）｜误报 ${fp}/${no.length}`);
console.log(`  一致率 ${(((tp + (no.length - fp)) / n) * 100).toFixed(0)}%（它只会漏报，不会凭空造出「不可清」）\n`);

// 判据 3：敌方每个单位都被独立覆盖 ⇒ 可清（更严，忽略伤害只能分配一次）
let tp3 = 0;
let fp3 = 0;
for (const sc of scenes) {
  const st = sc.state;
  const foe = live(st?.opponent?.board);
  const hit = rows.find((r) => r.id === sc.id);
  if (!hit || !foe.length) continue;
  let all = true;
  for (let i = 0; i < foe.length; i += 1) {
    let reach = 0;
    try {
      reach = reachDamageUpperBound(st, i);
    } catch {
      reach = 0;
    }
    if (reach < (Number(foe[i]?.health) || 0)) {
      all = false;
      break;
    }
  }
  if (all && hit.clearAtk === 0) tp3 += 1;
  if (all && hit.clearAtk > 0) fp3 += 1;
}
console.log('判据3「每个敌方单位都被 reachDamageUpperBound 单独覆盖 ⇒ 可清」');
console.log(`  召回 ${tp3}/${yes.length}｜误报 ${fp3}/${no.length}\n`);

console.log('逐场景（按伤害缺口排序）');
const show = [...rows].sort((a, b) => (b.foeLife - b.dmg) - (a.foeLife - a.dmg));
for (const r of show.slice(0, 20)) {
  console.log(`  ${r.id.padEnd(22)} t${String(r.turn).padStart(2)} 敌${r.foeN}只 敌场攻${String(r.foeAtk).padStart(2)} 我场攻${String(r.myAtk).padStart(2)} 差${String(r.gapAtk).padStart(3)} 敌总血${String(r.foeLife).padStart(2)} 我上界${String(r.dmg).padStart(2)} 缺口${String(r.foeLife - r.dmg).padStart(3)} DFS=${r.clearAtk}`);
}
