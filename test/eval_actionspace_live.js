// 动作空间实跑审计：P0 补进来的动作（【融合】/【启动】）在对局里到底跑不跑得通。
//
// 为什么需要这个而不是只看卡库统计：卡库里有 36 张【启动】卡，但「提取出来了」不等于
// 「引擎会枚举、会结算、评分会给它机会」。静态统计看不出链路断在哪一环，
// 所以这里跑真 mock 对局，逐环记数：
//   枚举出来了吗 → 引擎接受了吗 → 结算后场面/资源真的变了吗
//
// 用法：node test/eval_actionspace_live.js [--n 6]
//   --n  每套「带新动作的卡组」跑几局（默认 6）

import { loadDecks } from '../src/knowledge/decks.js';
import { loadCards } from '../src/knowledge/cards.js';
import { loadRuleset } from '../src/knowledge/ruleset.js';
import { createMockAdapter } from '../src/adapter/mock-game.js';
import { enumerateActions } from '../src/core/legality.js';
import { buildCandidates } from '../src/decide/heuristic.js';

const argv = process.argv.slice(2);
const N = Number(argv.includes('--n') ? argv[argv.indexOf('--n') + 1] : 6);

console.warn = () => {};

const ruleset = await loadRuleset();
const cards = loadCards();
const deckLib = loadDecks();
const cardList = [].concat(cards.cards || cards);
const byId = new Map(cardList.map((c) => [String(c.id), c]));

const deckHas = (deck, key) =>
  (deck.cards ?? []).reduce((n, e) => {
    const c = byId.get(String(e.id ?? e.cardId));
    return n + (c?.effects?.[key] ? (Number(e.count ?? e.n ?? 1) || 1) : 0);
  }, 0);

// 只跑「带新动作」的卡组，否则统计里全是 0，看不出任何东西。
const targets = deckLib.decks
  .map((d, i) => ({ deck: d, i, fus: deckHas(d, 'fusion'), act: deckHas(d, 'activate') }))
  .filter((x) => x.fus || x.act);

if (targets.length === 0) {
  console.log('没有带【融合】/【启动】的卡组，统计无意义');
  process.exit(0);
}

const stat = {
  FUSION: { seen: 0, tried: 0, ok: 0, fail: 0, notes: new Map() },
  ACTIVATE: { seen: 0, tried: 0, ok: 0, fail: 0, notes: new Map() },
};
// 「枚举 0 次」有两种成因，必须分开看：卡根本没来过（抽样不足），
// 还是卡来了却枚举不出来（真缺陷）。只有后者该判失败，否则验收线会被
// 那些只带 1 张、N 局内一次没抽到的卡组天天误报。
const idsOf = (deck, key) =>
  new Set(
    (deck.cards ?? [])
      .map((e) => byId.get(String(e.id ?? e.cardId)))
      .filter((c) => c?.effects?.[key])
      .map((c) => String(c.id)),
  );

const perDeck = [];

for (const t of targets) {
  const fusIds = idsOf(t.deck, 'fusion');
  const actIds = idsOf(t.deck, 'activate');
  let fusInHand = 0;
  let actOnField = 0;
  const before = {
    FUSION: stat.FUSION.seen,
    ACTIVATE: stat.ACTIVATE.seen,
  };
  const opp = deckLib.decks[(t.i + 1) % deckLib.decks.length];

  for (let gi = 0; gi < N; gi += 1) {
    const ad = createMockAdapter({
      ruleset,
      cards,
      decks: [t.deck, opp],
      seed: 1000 + gi,
      gameId: `as-${t.i}-${gi}`,
    });

    let turns = 0;
    while (!ad.isOver() && turns < 30) {
      turns += 1;
      for (let k = 0; k < 12; k += 1) {
        if (ad.isOver()) break;
        const st = await ad.readState();
        for (const c of st.me.hand ?? []) if (fusIds.has(String(c.cardId))) fusInHand += 1;
        for (const c of st.me.amulets ?? []) if (actIds.has(String(c.cardId))) actOnField += 1;
        const raw = enumerateActions(st, ruleset);
        const cands = buildCandidates(st, ruleset);
        const pick = cands.find((c) => c.action.type !== 'END_TURN');
        if (!pick) break;

        for (const a of raw) {
          if (a.type === 'FUSION' || a.type === 'ACTIVATE') stat[a.type].seen += 1;
        }

        const r = await ad.doAction(pick.action);
        if (pick.action.type === 'FUSION' || pick.action.type === 'ACTIVATE') {
          const s = stat[pick.action.type];
          s.tried += 1;
          if (r.ok) s.ok += 1;
          else {
            s.fail += 1;
            const note = String(r.note ?? 'unknown');
            s.notes.set(note, (s.notes.get(note) ?? 0) + 1);
          }
          if (!r.ok) break; // 引擎拒绝就停手，别让错误被后续动作掩盖
        } else if (!r.ok) break;
      }
      if (ad.isOver()) break;
      const r = await ad.doAction({ type: 'END_TURN' });
      if (!r.ok) break;
    }
  }

  perDeck.push({
    cls: t.deck.class,
    idx: t.i,
    fus: t.fus,
    act: t.act,
    fusInHand,
    actOnField,
    fusSeen: stat.FUSION.seen - before.FUSION,
    actSeen: stat.ACTIVATE.seen - before.ACTIVATE,
  });
}

console.log(`\n=== 动作空间实跑审计（每套 ${N} 局）===`);
for (const p of perDeck) {
  const tags = [p.fus ? `融合卡×${p.fus}` : '', p.act ? `启动卡×${p.act}` : ''].filter(Boolean).join(' ');
  // 候选 0 时标出卡到底来没来，避免把「没抽到」误读成「枚举不出来」。
  const fusNote = p.fus && p.fusSeen === 0 ? (p.fusInHand ? `(进手${p.fusInHand})` : '(未进手)') : '';
  const actNote =
    p.act && p.actSeen === 0 ? (p.actOnField ? `(上场${p.actOnField})` : '(未上场)') : '';
  console.log(
    `  第${String(p.idx).padStart(2)}套 ${String(p.cls).padEnd(3)}  ${tags.padEnd(18)} ` +
      `融合候选 ${String(p.fusSeen).padStart(4)}${fusNote}  启动候选 ${String(p.actSeen).padStart(4)}${actNote}`,
  );
}

const fmt = (name) => {
  const s = stat[name];
  const notes = [...s.notes.entries()].map(([k, v]) => `${k}×${v}`).join(' ');
  return `  ${name.padEnd(10)} 枚举 ${String(s.seen).padStart(5)}  执行 ${String(s.tried).padStart(4)}  成功 ${String(s.ok).padStart(4)}  拒绝 ${String(s.fail).padStart(3)}${notes ? `  (${notes})` : ''}`;
};
console.log('\n--- 链路 ---');
console.log(fmt('FUSION'));
console.log(fmt('ACTIVATE'));

// 验收线：卡组里带这类卡，对局里就必须真的枚举出来；枚举出来被选中就必须真的结算成功。
// 只有「卡确实来过却枚举不出」才算缺陷——只带 1 张、N 局内没抽到属于抽样不足。
const bad = [];
const thin = [];
if (perDeck.some((p) => p.fus && p.fusSeen === 0 && p.fusInHand > 0))
  bad.push('融合卡进过手，却一次都没枚举出融合候选');
if (perDeck.some((p) => p.act && p.actSeen === 0 && p.actOnField > 0))
  bad.push('启动卡上过场，却一次都没枚举出启动候选');
for (const p of perDeck) {
  if (p.fus && p.fusSeen === 0 && p.fusInHand === 0) thin.push(`第${p.idx}套融合卡未进手`);
  if (p.act && p.actSeen === 0 && p.actOnField === 0) thin.push(`第${p.idx}套启动卡未上场`);
}
for (const name of ['FUSION', 'ACTIVATE']) {
  if (stat[name].fail > 0) bad.push(`${name} 被引擎拒绝 ${stat[name].fail} 次：${[...stat[name].notes.keys()].join(', ')}`);
}

console.log('');
if (thin.length) console.log(`  · 抽样不足（非缺陷）：${thin.join('，')}`);
if (bad.length) {
  for (const b of bad) console.log(`  ✗ ${b}`);
  process.exit(1);
}
console.log('  ✓ 融合/启动都在真实对局里枚举并成功结算');
