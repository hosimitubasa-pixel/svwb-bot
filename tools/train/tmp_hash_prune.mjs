// 【A7 生死判据】终局面哈希去重能把爆炸压下去多少？
//
// 已证否的假设：ACTIVATE 可反复启动（tmp_activate_probe.mjs 显示只出现一次）。
// 因此爆炸来自「出牌顺序」：手牌 8 张、PP 8 ⇒ 可连续打 4~6 张 ⇒ 排列数 8P4~8P6 = 1680~20160，
// 再与 ATTACK/ACTIVATE 交错 ⇒ 10^5~10^6，与采样「20 万节点只到 depth 8~12」吻合。
// 若 A→B ≡ B→A（互不依赖），去重能把 8P4=1680 压到 C(8,4)=70（24 倍）。
// 本探针：同一局面，纯 DFS 计数 vs 带去重计数，看差多少、是否仍撞 cap。
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadDecks } from '../../src/knowledge/decks.js';
import { rememberEffects } from '../../src/core/effects.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';

const RULESET = await loadRuleset();
const lib = await loadCards();
rememberEffects(lib);
const decks = loadDecks();

// 贴近采样分布：手牌 8、PP 7-8、我场 0、敌场 2、护符 1
const HAND8 = ['10031310', '10131320', '10031210', '10731120', '10732310', '10832310', '11033310', '10732110'];

const mk = async (pp, hand, myUnits, oppUnits, amulets) => {
  const ad = createMockAdapter({
    ruleset: RULESET, cards: lib, decks: [decks.decks[63], decks.decks[0]], seed: 'hs', gameId: 'hs',
  });
  ad.clearHand('me');
  ad.clearHand('opponent');
  ad.clearBoard('me');
  ad.clearBoard('opponent');
  ad.setResourceTo('me', pp);
  for (const id of hand) ad.putInHand('me', id);
  for (const id of myUnits) ad.putUnit('me', id);
  for (const id of oppUnits) ad.putUnit('opponent', id);
  for (const id of amulets) {
    try {
      ad.putAmulet('me', id);
    } catch {}
  }
  return ad;
};

/** 终局面哈希：只保留会影响后续决策与评分的可观察量，顺序无关字段一律排序。 */
const hashState = (st) => {
  const me = st?.me ?? {};
  const op = st?.opponent ?? {};
  const hand = (me.hand ?? []).map((c) => c?.id ?? c?.cardId ?? '?').sort().join(',');
  const unit = (u) => `${u?.id ?? u?.cardId ?? '?'}:${u?.attack ?? 0}:${u?.health ?? 0}:${u?.canAttack === false ? 0 : 1}`;
  const mine = (me.board ?? []).map(unit).sort().join('|');
  const foe = (op.board ?? []).map(unit).sort().join('|');
  const amu = (me.amulets ?? []).map((a) => `${a?.id ?? a?.cardId ?? '?'}:${a?.stack ?? 0}`).sort().join('|');
  const famu = (op.amulets ?? []).map((a) => `${a?.id ?? a?.cardId ?? '?'}:${a?.stack ?? 0}`).sort().join('|');
  return `${me.resource ?? 0}#${me.health ?? 0}#${op.health ?? 0}#${hand}#${mine}#${foe}#${amu}#${famu}`;
};

const CAP = Number(process.argv[2] ?? 200000);
const MAXD = 14;

/** 纯 DFS / 带去重 DFS 计数。dedupe=true 时同一 hash 只展开一次。 */
function countTree(root, dedupe) {
  let nodes = 0;
  let leaves = 0;
  let maxDepth = 0;
  let capped = false;
  const seen = dedupe ? new Set() : null;
  const stack = [[root, 0]];
  while (stack.length) {
    if (nodes >= CAP) {
      capped = true;
      break;
    }
    const [s, d] = stack.pop();
    nodes += 1;
    if (d > maxDepth) maxDepth = d;
    if (d >= MAXD || (s?.opponent?.health ?? 1) <= 0 || (s?.me?.health ?? 1) <= 0) {
      leaves += 1;
      continue;
    }
    const acts = enumerateActions(s, RULESET).filter((a) => a?.type !== 'END_TURN');
    if (acts.length === 0) {
      leaves += 1;
      continue;
    }
    for (const a of acts) {
      let ns = null;
      try {
        ns = applyActionLocally(s, a, RULESET);
      } catch {
        ns = null;
      }
      if (!ns) {
        leaves += 1;
        continue;
      }
      if (seen) {
        const k = hashState(ns);
        if (seen.has(k)) continue;
        seen.add(k);
      }
      stack.push([ns, d + 1]);
    }
  }
  return { nodes, leaves, maxDepth, capped };
}

const CASES = [
  { name: 'PP8 手8 无随从 敌2 护符1', pp: 8, hand: HAND8, my: [], opp: ['10731120', '10731120'], amu: ['90031210'] },
  { name: 'PP8 手8 我2 敌2 护符1', pp: 8, hand: HAND8, my: ['10731120', '10732110'], opp: ['10731120', '10731120'], amu: ['90031210'] },
  { name: 'PP7 手6 我1 敌2 护符2', pp: 7, hand: HAND8.slice(0, 6), my: ['10731120'], opp: ['10731120', '10731120'], amu: ['90031210', '90031210'] },
  { name: 'PP10 手8 我2 敌2 护符1', pp: 10, hand: HAND8, my: ['10731120', '10732110'], opp: ['10731120', '10731120'], amu: ['90031210'] },
];

console.log(`cap=${CAP} maxDepth=${MAXD}`);
console.log('局面                        | 纯DFS nodes depth capped ms | 去重 nodes depth capped ms | 压缩比');
for (const c of CASES) {
  const ad = await mk(c.pp, c.hand, c.my, c.opp, c.amu);
  const st = await ad.readState();
  const t0 = Date.now();
  const a = countTree(st, false);
  const ms0 = Date.now() - t0;
  const t1 = Date.now();
  const b = countTree(st, true);
  const ms1 = Date.now() - t1;
  const ratio = b.nodes > 0 ? (a.nodes / b.nodes).toFixed(1) : '-';
  console.log(
    `${c.name.padEnd(26)} | ${String(a.nodes).padStart(6)} ${String(a.maxDepth).padStart(5)} ${String(a.capped).padEnd(6)} ${String(ms0).padStart(4)} | ` +
      `${String(b.nodes).padStart(6)} ${String(b.maxDepth).padStart(5)} ${String(b.capped).padEnd(6)} ${String(ms1).padStart(4)} | ${ratio}x`,
  );
}
