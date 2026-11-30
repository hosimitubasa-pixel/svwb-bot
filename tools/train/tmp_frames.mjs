// 单局逐帧 dump：配对口径与 `tmp_pairdiff.mjs` 逐位一致，区别只在于**把指定局的全部帧打出来**。
//
// 为什么需要它：`tmp_pairdiff.mjs --out` 只把【差异局】写进 JSON（`tag = A4输/A7赢` 之类）。
// 用户报的某一局如果 A4 和 A7 恰好同胜负，那一局在 JSON 里根本不存在，无法核对
// 「t2 该下哪张、t5 为什么没有 1 费弹药、t7 解场怎么算的、t9 能不能连击」。
// 所以这里直接单跑那一局，把每帧的（PP、场、手牌、EP/SEP、选了什么）全打出来。
//
// 用法：
//   node tools/train/tmp_frames.mjs --seed 20260205 --k 19 --arm a7
//   node tools/train/tmp_frames.mjs --seed 20260205 --k 19            # both：A4 与 A7 并排
//   --evolve-target-w <w>   ⑨（默认跟 TE_DEFAULTS = 0，即当前生产基线）
//   --combo-gate-w <w>      ⑧（默认跟 TE_DEFAULTS = 0）
//   --node-cap <n>          A7 DFS 预算（默认 TE_OPTS_DEFAULTS.nodeCap = 20000）
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { buildDeployOpts, pickDeployAction, loadDeployModel } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { enumerateActions, applyActionLocally } from '../../src/core/legality.js';
import { makeTeLeaf, makeTeOpts, TE_DEFAULTS, TE_OPTS_DEFAULTS } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';
import { makeLeaderHealNames } from '../../src/decide/evolve-target.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const SEED = Number(arg('seed', 20260205));
const K = Number(arg('k', 19));
const ARM = String(arg('arm', 'both'));
const MAXT = Number(arg('max-turns', 40));
const NODE_CAP = Number(arg('node-cap', TE_OPTS_DEFAULTS.nodeCap));
const A7_GATE_W = Number(arg('combo-gate-w', TE_DEFAULTS.comboGateW));
const A7_EVO_TARGET_W = Number(arg('evolve-target-w', TE_DEFAULTS.evolveTargetW));
const A7_FOE_HEAL_PIVOT = Number(arg('foe-heal-pivot', TE_DEFAULTS.foeHealPivot));
// `--dump-first <turn>`：只在该回合的**首帧**额外跑一遍「每个首步候选各自的最优叶值」。
// 逐帧 dump 只回答「它走了哪条线」，回答不了「它为什么没走另一条线」——后者要的是
// 同一局面下各首步的叶值排序，这里补的就是这一层。
const DUMP_FIRST_TURN = Number(arg('dump-first', 0));

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

const NAME = new Map();
for (const c of cards.cards ?? []) {
  const id = c?.id ?? c?.cardId ?? c?.card_id;
  const nmv = c?.name ?? c?.cardName ?? c?.cn_name;
  if (id != null && nmv) NAME.set(String(id), String(nmv));
}
const nm = (id) => NAME.get(String(id)) ?? `#${id}`;

let model = null;
try {
  model = loadDeployModel(MAIN).model;
} catch {
  model = null;
}
const opts = buildDeployOpts(deck, model);
const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };

const comboNeedOf = makeComboNeedOf(cards.cards);
const foeHealNames = makeLeaderHealNames(cards.cards);
const te = makeTeLeaf(opts.valueFn, {
  comboGateW: A7_GATE_W,
  comboNeedOf,
  evolveTargetW: A7_EVO_TARGET_W,
  foeHealPivot: A7_FOE_HEAL_PIVOT,
  foeHealNames,
});
const A7_PER_FIRST_CAP = Number(arg('per-first-cap', TE_OPTS_DEFAULTS.perFirstCap));
const a7Opts = makeTeOpts(te.valueFn, {
  nodeCap: NODE_CAP,
  drawCap: Number(arg('a7-drawcap', 2)),
  oppBoardAtkPenalty: Number(arg('a7-penalty', 0)),
  perFirstCap: A7_PER_FIRST_CAP,
  // 与 bench.mjs L2284 同口径：只有 ⑧ 开启时叶值才依赖「门槛兑现计数」，
  // 此时去重 key 必须同步带上它（`turn-ends.js` 的 gateFire），否则高分线会被误剪。
  comboNeedOf: A7_GATE_W ? comboNeedOf : null,
});

const stat = { calls: 0, fallback: 0, lastDfs: null };
const dfSeen = new Set();
const pickA4 = (st) => ({ action: pickDeployAction(st, ruleset, opts), dfs: null });
const pickA7 = (st) => {
  stat.calls += 1;
  te.refresh(st);
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (DUMP_FIRST_TURN && st.turn === DUMP_FIRST_TURN && !dfSeen.has(st.turn)) {
    dfSeen.add(st.turn);
    dumpFirst(st, r);
  }
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) {
      stat.lastDfs = { ends: r.ends, pruned: r.pruned, stopDepth: r.stopDepth, exact: r.exact };
      return { action: all[r.index], dfs: stat.lastDfs };
    }
  }
  stat.fallback += 1;
  stat.lastDfs = { ends: r.ends, pruned: r.pruned, stopDepth: r.stopDepth, exact: r.exact };
  return { action: pickDeployAction(st, ruleset, opts), dfs: stat.lastDfs };
};
const oppDecide = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

const sumAtk = (b) => (Array.isArray(b) ? b : []).reduce((s, u) => s + (Number(u?.attack) || 0), 0);
const aliveN = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0).length;

function actStr(a, st) {
  if (!a || typeof a !== 'object') return String(a);
  const t = a.type ?? '?';
  if (t === 'PLAY_CARD') return `出牌 ${nm(st?.me?.hand?.[a.handIndex]?.cardId ?? a.cardId)}`;
  if (t === 'ATTACK') {
    const leader = String(a.targetKind ?? '').toUpperCase().includes('LEADER');
    return `攻击[${a.attackerIndex ?? '?'}]→${leader ? '打脸' : `换随从#${a.targetIndex ?? '?'}`}`;
  }
  if (t === 'EVOLVE') return `${a.mode === 'super' ? '超进化' : '进化'}[${a.attackerIndex ?? '?'}]`;
  if (t === 'FUSION') return `融合(手牌#${a.handIndex} 材料#${a.materialIndex})`;
  if (t === 'ACTIVATE') return `启动(护符#${a.amuletIndex ?? a.handIndex ?? '?'})`;
  if (t === 'END_TURN') return '结束回合';
  return `${t} ${JSON.stringify(a)}`;
}
const boardStr = (b) => (Array.isArray(b) ? b : []).filter((u) => (Number(u?.health) || 0) > 0)
  .map((u) => `${nm(u?.cardId ?? u?.id)}(${u?.attack}/${u?.health})`).join(' ') || '空';

async function runOne(SEEDv, pickFn) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed: SEEDv,
    maxTurns: MAXT, deckMode: 'vsPool', seatMode: 'alternate', opponentDecider: oppDecide,
  });
  await env.observe();
  const out = [];
  let cur = null;
  for (let step = 0; cur === null || out.length < K + 1; step += 1) {
    if (step > 400000) break;
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) { await env.observe(); continue; }
    if (!cur) cur = { k: out.length, log: [] };
    const pick = pickFn(st);
    const picked = pick?.action ?? { type: 'END_TURN' };
    let a = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (a < 0) {
      const e = acts.findIndex((x) => x?.type === 'END_TURN');
      a = e >= 0 ? e : acts.length - 1;
    }
    const act = acts[a];
    const me = st?.me ?? {};
    const op = st?.opponent ?? {};
    const before = {
      turn: st.turn, seat: me.seat ?? null,
      myHp: Number(me.health ?? 0), opHp: Number(op.health ?? 0),
      pp: Number(me.resource ?? 0),
      myBoard: boardStr(me.board), opBoard: boardStr(op.board),
      hand: (Array.isArray(me.hand) ? me.hand : []).map((c) => nm(c?.cardId ?? c?.id)).join('、'),
      ep: Number(me.epRemaining ?? 0), sep: Number(me.sepRemaining ?? 0),
      oppAtk: sumAtk(op.board), oppUnits: aliveN(op.board),
      // 原始字段：核对「谁挨了打、有没有真死」时不能只看 attack/health 的拼串，
      // grants / tempGrants（超进化免伤免破坏挂在 tempGrants）与数组真实长度都要看。
      opRaw: (Array.isArray(op.board) ? op.board : []).map((u) => `${nm(u?.cardId ?? u?.id)} a=${u?.attack} h=${u?.health} g=[${(u?.grants ?? []).join(',')}] tg=[${(u?.tempGrants ?? []).join(',')}]`),
      myRaw: (Array.isArray(me.board) ? me.board : []).map((u) => `${nm(u?.cardId ?? u?.id)} a=${u?.attack} h=${u?.health} g=[${(u?.grants ?? []).join(',')}] tg=[${(u?.tempGrants ?? []).join(',')}]`),
    };
    const res = await env.step([a]);
    cur.log.push({ ...before, act: actStr(act, st), dfs: pick?.dfs ?? null });
    if (res.termReason[0] !== null) {
      cur.winner = res.termReason[0];
      cur.myHp = Number(res?.termInfo?.[0]?.health?.me ?? me.health ?? 0);
      cur.opHp = Number(res?.termInfo?.[0]?.health?.opponent ?? op.health ?? 0);
      cur.steps = cur.log.length;
      out.push(cur);
      cur = null;
    }
    await env.observe();
  }
  return out[K] ?? null;
}

// `STEP_DUMP=1`：每一步都打印**动作前**的场面，用来核对「这一步到底打了谁、谁死了」。
// 只在回合首帧打印是不够的——同回合内索引会随死亡重排，光看动作字符串会读错目标。
const STEP_DUMP = Number(process.env.STEP_DUMP ?? 0);

function dump(label, g) {
  if (!g) { console.log(`${label}: 没跑到第 ${K} 局`); return; }
  console.log(`\n=== ${label}  seed=${SEED} k=${K}  结果=${g.winner}  我${g.myHp}血 敌${g.opHp}血  步数=${g.steps} ===`);
  let lastTurn = null;
  g.log.forEach((f, i) => {
    if (f.turn !== lastTurn) {
      lastTurn = f.turn;
      console.log(`\n-- T${f.turn}${f.seat === 'second' || f.seat === 1 ? '(后手)' : ''} 我${f.myHp} 敌${f.opHp} PP${f.pp} EP${f.ep} SEP${f.sep}`
        + `\n   我场[${f.myBoard}] 敌场[${f.opBoard}] 敌攻击${f.oppAtk}/${f.oppUnits}只`
        + `\n   手牌[${f.hand}]`);
    }
    const d = f.dfs ? `  {ends=${f.dfs.ends} pruned=${f.dfs.pruned} stop=${f.dfs.stopDepth} exact=${f.dfs.exact}}` : '';
    if (STEP_DUMP) {
      console.log(`      [前] 我场[${f.myBoard}] 敌场[${f.opBoard}] 我${f.myHp} 敌${f.opHp} PP${f.pp} EP${f.ep} SEP${f.sep}`);
      for (const s of f.myRaw ?? []) console.log(`           我 ${s}`);
      for (const s of f.opRaw ?? []) console.log(`           敌 ${s}`);
    }
    console.log(`   #${i} ${f.act}${d}`);
  });
}

// 同一局面下「每个首步候选各自的最优叶值」。逐帧 dump 只能说明它走了哪条线，
// 说明不了它为什么没走另一条线；这一层把两条线的叶值摊开对比。
function dumpFirst(st, r) {
  const all = enumerateActions(st, ruleset);
  const me = st.me ?? {};
  const op = st.opponent ?? {};
  console.log(`\n######## T${st.turn} 首帧候选叶值（gate=${A7_GATE_W} nodeCap=${NODE_CAP}）########`);
  console.log(`我场[${boardStr(me.board)}] 敌场[${boardStr(op.board)}] 我${me.health} 敌${op.health} PP${me.resource}/${me.maxResource} EP${me.epRemaining} SEP${me.sepRemaining}`);
  console.log(`手牌[${(Array.isArray(me.hand) ? me.hand : []).map((c) => nm(c?.cardId ?? c?.id)).join('、')}]`);
  console.log(`A7 全局最优 叶值 ${Number(r.value).toFixed(2)}｜首步 ${actStr(all[r.index], st)}｜整线 ${(r.moves ?? []).map((a) => actStr(a, st)).join(' → ')}`);
  const pfCap = { ...a7Opts, perFirst: 1, perFirstCap: 0 };
  te.refresh(st);
  const rp = enumerateTurnEnds(st, ruleset, pfCap);
  if (rp.perFirst) {
    const pf = [...rp.perFirst.entries()].sort((x, y) => y[1].v - x[1].v);
    console.log(`--- 搜索内部 perFirst（${pf.length} 个首步）---`);
    for (const [k, o] of pf) {
      console.log(`  #${k} ${String(actStr(all[k], st)).padEnd(24)} 叶值 ${Number(o.v).toFixed(2).padStart(8)} depth=${o.depth}  后续 ${(o.moves ?? []).map((a) => actStr(a, st)).join(' → ') || '(结束)'}`);
    }
  } else {
    console.log('--- perFirst 表缺失 ---');
  }
  const rows = [];
  for (const a of all) {
    if (a.type !== 'PLAY_CARD' && a.type !== 'EVOLVE') continue;
    const s2 = applyActionLocally(structuredClone(st), a, ruleset);
    if (!s2) continue;
    te.refresh(s2);
    const r2 = enumerateTurnEnds(s2, ruleset, pfCap);
    rows.push({ t: actStr(a, st), v: r2.value, line: (r2.moves ?? []).map((x) => actStr(x, st)).join(' → ') });
  }
  rows.sort((x, y) => (Number(y.v) || -1e9) - (Number(x.v) || -1e9));
  console.log('--- 外部重放：先走该首步，再求最优线 ---');
  for (const x of rows) {
    console.log(`  ${String(x.t).padEnd(24)} 叶值 ${Number(x.v).toFixed(2).padStart(8)}  后续 ${x.line || '(结束)'}`);
  }
  te.refresh(st); // 外部重放动过叶子的内部计数，复位后再让主搜索用它
  console.log('########\n');
}

const arms = ARM === 'both' ? ['a4', 'a7'] : [ARM];
for (const arm of arms) {
  stat.calls = 0; stat.fallback = 0;
  const g = await runOne(SEED, arm === 'a7' ? pickA7 : pickA4);
  dump(arm.toUpperCase(), g);
  if (arm === 'a7') console.log(`\nA7：决策 ${stat.calls} 次，回落 A4 ${stat.fallback} 次`);
}
