// T7 首步诊断：A7 到底考虑过哪些首张出牌？每条支线的叶值多少？
// 用法：node tools/train/tmp_t7branch.mjs [seed] [turn] [comboGateW]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { makeTeLeaf, makeTeOpts } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';

const SEED = Number(process.argv[2] ?? 20260201);
const WANT_TURN = Number(process.argv[3] ?? 7);
const W = Number(process.argv[4] ?? 0);
const WANT_GAME = Number(process.argv[5] ?? 0);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[142];
const oppDeck = lib.decks[39];
const needOf = makeComboNeedOf(cards);
const nmOf = (id) => cards.cards.find((c) => String(c.id) === String(id))?.name ?? `#${id}`;
const model = (() => { try { return loadDeployModel(142).model; } catch { return null; } })();
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppDecide = (st) => { const r = pickDeployAction(st, ruleset, oppOpts); return r?.action ?? r; };

const te = makeTeLeaf(opts.valueFn, { comboGateW: W, comboNeedOf: needOf });
const NODE_CAP = Number(process.argv[6] ?? 20000);
const PER_FIRST = Number(process.argv[7] ?? 0);
const teCap = makeTeOpts(te.valueFn, { nodeCap: NODE_CAP, perFirstCap: PER_FIRST, perFirst: 1, comboNeedOf: needOf, hashCombo: Number(process.env.HASH_COMBO ?? 0) });
const desc = (a) => {
  if (!a) return '(无)';
  if (a.type === 'PLAY_CARD') return `出牌${nmOf(a.cardId)}`;
  if (a.type === 'ATTACK') return `攻击#${a.attackerIndex ?? '?'}`;
  if (a.type === 'EVOLVE') return '进化';
  if (a.type === 'ACTIVATE') return '启动';
  return a.type;
};

const env = new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEED,
  maxTurns: 40, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
});
await env.observe();

let turn = -1;
let stepInTurn = 0;
let done = false;
let gameOut = 0;   // 已结束局数

for (let step = 0; step < 40000 && !done; step += 1) {
  if (gameOut > WANT_GAME) break;
  const st = env.stateAt[0];
  const acts = env.actions[0];
  if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
  if (st.turn !== turn) { turn = st.turn; stepInTurn = 0; }
  stepInTurn += 1;

  if (gameOut === WANT_GAME && turn === WANT_TURN && stepInTurn === 1) {
    const pp = st.me.resource;
    console.log(`=== seed ${SEED} T${turn} 首步（gate=${W}）PP=${pp}/${st.me.maxResource} combo=${st.me.counters?.combo ?? 0} ===`);
    console.log(`手牌: ${(st.me.hand ?? []).map((c) => `${nmOf(c.cardId)}(${c.cost}${needOf(c.cardId) ? `,n${needOf(c.cardId)}` : ''})`).join(' ') || '(空)'}`);
    const ud = (u) => `${nmOf(u.cardId)} ${u.atk ?? u.attack ?? '?'}/${u.health ?? '?'}${u.evolved ? 'E' : ''}`;
    console.log(`我方场面: ${(st.me.board ?? []).map(ud).join(' ') || '(空)'}  护符 ${(st.me.amulets ?? []).map(ud).join(' ') || '(空)'}`);
    console.log(`对方场面: ${(st.opponent?.board ?? []).map(ud).join(' ') || '(空)'}  对方血 ${st.opponent?.health}｜我方血 ${st.me.health}/${st.me.maxHealth}`);
    te.refresh(st);
    const r = enumerateTurnEnds(st, ruleset, teCap);
    const all = enumerateActions(st, ruleset);
    console.log(`\nA7 全局最优: 叶值 ${r.value.toFixed(2)}｜首步 ${desc(all[r.index])}｜整线 ${(r.moves ?? []).map(desc).join(' → ')}`);
    console.log(`搜索规模: ends=${r.ends} deduped=${r.deduped} pruned=${r.pruned} nodes=${r.nodes} exact=${r.exact} stopDepth=${r.stopDepth} nodeCap=${NODE_CAP} perFirstCap=${PER_FIRST}`);
    // 诊断派生的 `perFirst` 表：搜索**内部**对每个首步子树记下的 Φ 最优叶端。
    // 它和下面的「手动 applyActionLocally 再重搜」口径不同：前者是搜索自己走过的，
    // 后者是外部重放。两者若不一致，说明搜索内部对某个首步**没有真的走到**那条线。
    if (r.perFirst) {
      const pf = [...r.perFirst.entries()].sort((x, y) => y[1].v - x[1].v);
      console.log(`\n--- perFirst（搜索内部每首步子树的 Φ 最优，共 ${pf.length} 个首步）---`);
      for (const [k, o] of pf) {
        console.log(`  #${k} ${desc(all[k]).padEnd(20)} 叶值 ${o.v.toFixed(2).padStart(8)} depth=${o.depth}  后续 ${(o.moves ?? []).map(desc).join(' → ') || '(结束)'}`);
      }
    } else {
      console.log('\n(perFirst 表缺失)');
    }
    console.log(`\n--- 第一张分别打出各候选牌后，再求最优线的叶值 ---`);
    // 数一条线里 need 牌真正触发的次数 + 各 need 牌落在第几张
    const comboStats = (moves) => {
      let n = 0; let fire = 0; const pos = [];
      for (const a of moves ?? []) {
        if (a?.type !== 'PLAY_CARD') continue;
        n += 1;
        const nd = needOf(a.cardId);
        if (!nd) continue;
        const ok = n >= nd;
        if (ok) fire += 1;
        pos.push(`${nmOf(a.cardId)}@${n}${ok ? '✓' : '✗'}`);
      }
      return { plays: n, fire, pos: pos.join(',') };
    };
    const rows = [];
    for (let i = 0; i < all.length; i += 1) {
      const a = all[i];
      if (a.type !== 'PLAY_CARD') continue;
      const s2 = applyActionLocally(structuredClone(st), a, ruleset);
      if (!s2) { rows.push({ t: desc(a), v: NaN, line: '(不可执行)' }); continue; }
      te.refresh(s2);
      const r2 = enumerateTurnEnds(s2, ruleset, teCap);
      const cs = comboStats(r2.moves);
      rows.push({
        t: desc(a), v: r2.value, line: (r2.moves ?? []).map(desc).join(' → '),
        exact: r2.exact, fire: cs.fire, plays: cs.plays, pos: cs.pos,
      });
    }
    rows.sort((x, y) => (Number.isNaN(y.v) ? -1e9 : y.v) - (Number.isNaN(x.v) ? -1e9 : x.v));
    for (const x of rows) {
      console.log(`  ${x.t.padEnd(22)} 叶值 ${Number.isNaN(x.v) ? '  不可行' : x.v.toFixed(2).padStart(8)}${x.exact === false ? ' [截断]' : ''}  出${x.plays ?? '?'}张 门槛触发${x.fire ?? '?'}次 [${x.pos ?? ''}]`);
      console.log(`      后续: ${x.line || '(结束)'}`);
    }
    // 还列出非出牌动作的最优（攻击/进化/启动/结束）
    const nonPlay = r.moves ?? [];
    if (nonPlay.length && nonPlay[0]?.type !== 'PLAY_CARD') {
      console.log(`\n注：A7 首步不是出牌，而是 ${desc(nonPlay[0])}`);
    }

    // === 决定性对比：同一个「冰界鹿王」首步，搜索内部 vs 外部重放 ===
    // 两者本应给出同一个叶值。若不同，说明搜索内部对该首步**没有真的走到**外部能到达的那条线。
    const idxLu = all.findIndex((a) => a.type === 'PLAY_CARD' && /冰界鹿王/.test(nmOf(a.cardId)));
    if (idxLu >= 0 && r.perFirst?.has(idxLu)) {
      const inLu = r.perFirst.get(idxLu);
      const s2lu = applyActionLocally(structuredClone(st), all[idxLu], ruleset);
      if (s2lu) {
        te.refresh(s2lu);
        const r2lu = enumerateTurnEnds(s2lu, ruleset, teCap);
        const outBest = r2lu.perFirst
          ? [...r2lu.perFirst.entries()].sort((x, y) => y[1].v - x[1].v)[0]?.[1] ?? null
          : null;
        const dump = (label, sv, v) => {
          const me = sv?.me ?? {}; const op = sv?.opponent ?? {};
          const ud = (u) => `${nmOf(u.cardId)} ${u.attack}/${u.health}${u.evolved ? 'E' : ''}`;
          console.log(`\n[${label}] 叶值 ${Number(v).toFixed(2)}`);
          console.log(`  PP ${me.resource}/${me.maxResource} combo=${me.counters?.combo} 我血 ${me.health} 敌血 ${op.health}`);
          console.log(`  手牌 ${(me.hand ?? []).map((c) => nmOf(c.cardId)).join(',') || '(空)'}`);
          console.log(`  我场 ${(me.board ?? []).map(ud).join(' ') || '(空)'}  护符 ${(me.amulets ?? []).map(ud).join(' ') || '(空)'}`);
          console.log(`  敌场 ${(op.board ?? []).map(ud).join(' ') || '(空)'}`);
        };
        dump('内部 鹿王首步终局', inLu.st, inLu.v);
        dump(`外部重放 鹿王首步终局 (r2=${r2lu.value.toFixed(2)} nodes=${r2lu.nodes} deduped=${r2lu.deduped} exact=${r2lu.exact})`, outBest?.st, outBest?.v);
      }
    }
    done = true;
    break;
  }

  // 与 tmp_t7.mjs 一致：用 A7 推进，否则到不了同一个 T7 状态
  te.refresh(st);
  const r = enumerateTurnEnds(st, ruleset, teCap);
  const all = enumerateActions(st, ruleset);
  const picked = (r.exact && r.index != null ? all[r.index] : null)
    ?? (pickDeployAction(st, ruleset, opts)?.action ?? pickDeployAction(st, ruleset, opts))
    ?? { type: 'END_TURN' };
  let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
  if (ai < 0) { ai = acts.findIndex((x) => x?.type === 'END_TURN'); if (ai < 0) ai = acts.length - 1; }
  const res = await env.step([ai]);
  await env.observe();
  if (res.termReason[0] !== null) {
    gameOut += 1;
    turn = -1;
    stepInTurn = 0;
    continue;
  }
  if (gameOut === WANT_GAME && turn > WANT_TURN) break;
}

if (!done) console.log(`未到达 g${WANT_GAME} T${WANT_TURN}（已结束 ${gameOut} 局）`);
