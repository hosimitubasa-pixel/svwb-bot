// 同一 seed 上把 A4 与 A7 的对局各录一份完整帧，套 replay-template.html 输出可双击打开的回放页。
//
// 为什么不能直接用 tmp_pairdiff.mjs 的 JSON：那个工具每步只留一行文本摘要（血量/场攻/手牌串），
// 而 replay-template.html 需要完整的 `uid`/随从对象/护符/纹章/`actionText`/`terminal`，
// 才能画出逐帧战场。两边的 state 来源相同（都是 `env.stateAt[0]`），只是留存粒度不同。
//
// 配对为什么成立：`src/train/vec_env.js` L133 每局 seed = f(格级 seed, env 下标 i, episode)，
// **与决策臂无关**；座位 `alternate` 也只由 seed 决定。⇒ 两臂在同一个 (seed, 局序) 上
// 拿到同一副牌序、同一座位。所以 A4 赢 A7 输的两局可以直接对位比较。
//
// 口径：A4 = `buildDeployOpts(deck, V表)` + `pickDeployAction`（= bench `r12mix1`，λ 取 deck 的
// phiMixLambda=1）；A7 = `enumerateTurnEnds` + 同源 valueFn（= bench `te`，nodeCap/penalty 可覆盖）。
//
// 用法：
//   node tools/train/tmp_pairreplay.mjs --targets 20260201:19,20260201:11,20260202:2
//   node tools/train/tmp_pairreplay.mjs --targets 20260201:19 --node-cap 3000 --out-dir logs/replays
// 产物默认落 logs/replays/（回放专用目录，见根目录 AGENTS.md「回放产物规范」）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { enumerateActions } from '../../src/core/legality.js';
import { enumerateTurnEnds } from '../../src/decide/turn-ends.js';
import { loadDeployModel, buildDeployOpts, pickDeployAction } from '../../src/decide/deploy.js';
import { resolvePhi } from '../../src/decide/deck-phi.js';
import { makeTeLeaf, makeTeOpts, TE_OPTS_DEFAULTS, TE_DEFAULTS } from './te-defaults.mjs';
import { makeComboNeedOf } from '../../src/decide/combo-gate.js';
import { makeMulligan } from '../../src/decide/mulligan.js';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};

const MAIN = Number(arg('deck', 142));
const OPP = Number(arg('opp-deck', 39));
const MAXT = Number(arg('max-turns', 40));
const MAX_STEPS = Number(arg('max-steps', 4000));
const NODE_CAP = Number(arg('node-cap', TE_OPTS_DEFAULTS.nodeCap));
const A7_DRAWCAP = Number(arg('a7-drawcap', 2));
const A7_PENALTY = Number(arg('a7-penalty', 0));
// 起手换牌预设（与 `tmp_pairdiff.mjs` 同名同义）。**默认 `none`**，与基准口径一致
// （基准全量带 `--mulligan-preset none`）。传空串可回到「完全不给 mulligan 钩子」的老行为。
const MULLIGAN_SPEC = (() => {
  const raw = String(arg('mulligan-preset', 'none')).trim();
  return raw ? makeMulligan(raw) : null;
})();
// `--trace 1`：把每一帧（帧号 / 回合 / 行动者 / 动作）打到 stdout，用来在交付回放时
// 指出「第一处明显走错的步数与帧号」——HTML 里能看，但命令行比对更快。
const TRACE = Number(arg('trace', 0)) === 1;
// ⑧ 连击门槛兑现权重：默认 0（与历史回放逐位一致）；`--combo-gate-w 18` 才打开。
// ⑧ 连击门槛权重：**默认必须跟 `TE_DEFAULTS` 走**，不能写 0。
// 长期 bug（§8.45 发现）：这里默认 0 而 `tmp_pairdiff.mjs` / `bench.mjs` 是 18，
// 于是「回放里看到的 A7」不是「bench 记的那个 A7」——同一 seed/局号能出现
// pairdiff 判 A7 输、pairreplay 播成 A7 赢的错位，还被当成「回放跑偏」排查过。
const A7_GATE_W = Number(arg('combo-gate-w', TE_DEFAULTS.comboGateW));
// ⑫ 超进化鹿王（§8.44）：默认跟 `TE_DEFAULTS` 走（= 0 关）。要复现剂量扫描的回放就显式传
// `--king-play-w -80`，否则生成的回放里 A7 不是被测的那一版（这是最容易出错的地方）。
const A7_KING_PLAY_W = Number(arg('king-play-w', TE_DEFAULTS.kingPlayW));
// ⑬ 必解场残攻罚 / ⑭ 纹章 3 连击（§8.45）：同上，不传就会生成「不是被测那一版」的回放。
const A7_MUST_CLEAR_W = Number(arg('must-clear-w', TE_DEFAULTS.mustClearAtkW));
const A7_MUST_CLEAR_HP_MUL = Number(arg('must-clear-hp-mul', TE_DEFAULTS.mustClearHpMul));
const A7_EMBLEM_COMBO_W = Number(arg('emblem-combo-w', TE_DEFAULTS.emblemComboW));
const A7_EMBLEM_COMBO_NEED = Number(arg('emblem-combo-need', TE_DEFAULTS.emblemComboNeed));
const A7_ANA_PLAY_W = Number(arg('ana-play-w', TE_DEFAULTS.anaPlayW));
const A7_ANA_CARD_ID = Number(arg('ana-card-id', TE_DEFAULTS.anaCardId));
const A7_ANA_UNTIL_TURN = Number(arg('ana-until-turn', TE_DEFAULTS.anaUntilTurn));
const A7_ANA_EVO_W = Number(arg('ana-evo-w', TE_DEFAULTS.anaEvoW));
const OUT_DIR = String(arg('out-dir', 'logs/replays'));

// 目标局：「seed:局号」。局号沿用 tmp_pairdiff.mjs 的 **0-based `k`**（第 1 局是 局#0），
// 这样 STATUS.md 里抄的「局#19」可以直接当参数用，不必再手工 ±1。
const TARGETS_RAW = String(arg('targets', ''));
const TARGETS = TARGETS_RAW.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
  const [sd, sq] = s.split(':');
  const seed = Number(sd);
  const k = Number(sq);
  if (!Number.isFinite(seed) || !Number.isInteger(k) || k < 0) {
    throw new Error(`--targets 格式应为 seed:局号（局号 0-based，同 tmp_pairdiff 的 k），收到「${s}」`);
  }
  return { seed, k, ep: k + 1 };
});
if (!TARGETS.length) {
  console.error('用法: node tools/train/tmp_pairreplay.mjs --targets 20260201:19,20260202:2 [--node-cap 3000]');
  process.exit(1);
}

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
// ⑧ 连击门槛查表器（cardId → 需要几张牌才吃到门槛）。`comboGateW` 为 0 时叶值不查表，建表也无害。
const comboNeedOf = makeComboNeedOf(cards.cards);
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];

// 卡号 → 卡名（对手打出的牌是公开信息，回放按 cardId 直接印名字）。
const CARD_NAME = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.cardId ?? c?.id ?? '');
  if (!id) continue;
  CARD_NAME.set(id, c.nameJa ?? c.name ?? c.nameEn ?? id);
}
const cardNameOf = (id) => CARD_NAME.get(String(id)) ?? `#${id}`;

// ---- 两臂的 opts ----
// loadDeployModel 找不到专属表会抛；它内部已按 bench `--phi-model auto` 的顺序回落到
// data/phi-learned-d11-blend-pw.json（deck 142 就是走这条）。这里不 try/catch 吞掉：
// 静默退回错位 V 表能把 88.98% 打到 23.33%，宁可直接失败。
const PHI_MODEL = loadDeployModel(MAIN).model;
const a4Opts = buildDeployOpts(deck, PHI_MODEL);
// A7：叶值与 A4 同源（这是 bench `te` 的定义），再套 te-leaf 加法层；
// 口径统一由 `te-defaults.mjs` 提供，避免和 bench 漂开。
const te = makeTeLeaf(a4Opts.valueFn, {
  comboGateW: A7_GATE_W,
  comboNeedOf,
  kingPlayW: A7_KING_PLAY_W,
  mustClearAtkW: A7_MUST_CLEAR_W,
  mustClearHpMul: A7_MUST_CLEAR_HP_MUL,
  emblemComboW: A7_EMBLEM_COMBO_W,
  emblemComboNeed: A7_EMBLEM_COMBO_NEED,
  anaPlayW: A7_ANA_PLAY_W,
  anaCardId: A7_ANA_CARD_ID,
  anaUntilTurn: A7_ANA_UNTIL_TURN,
  anaEvoW: A7_ANA_EVO_W,
});
const a7Opts = makeTeOpts(te.valueFn, {
  nodeCap: NODE_CAP,
  drawCap: A7_DRAWCAP,
  oppBoardAtkPenalty: A7_PENALTY,
});
const a7Stat = { calls: 0, fallback: 0 };

// `pickDeployAction` 返回 `{action, index, actions, scores}`，这里统一成裸 action。
const pickA4 = (st) => pickDeployAction(st, ruleset, a4Opts)?.action ?? { type: 'END_TURN' };
const pickA7 = (st) => {
  a7Stat.calls += 1;
  te.refresh(st);   // 每个决策点重填「起点威胁数/手牌/敌血」
  const r = enumerateTurnEnds(st, ruleset, a7Opts);
  if (r.exact && r.index != null) {
    const all = enumerateActions(st, ruleset);
    if (all[r.index]) return all[r.index];
  }
  // 截断的 DFS 首步没有语义保证 ⇒ 与 bench 一致，回落 A4。
  a7Stat.fallback += 1;
  return pickA4(st);
};

const oppOpts = { weights: resolvePhi(oppDeck), phi: resolvePhi(oppDeck) };
const oppPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', oppOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// ---- 快照：只留复盘需要的字段 ----
const slimCard = (c) => (c ? {
  cardId: c.cardId, name: c.name, cost: c.cost, type: c.type,
  attack: c.attack, health: c.health, text: c.text ?? '', keywords: c.keywords ?? [],
} : null);
const slimUnit = (u) => (u ? {
  uid: u.uid, cardId: u.cardId, name: u.name, cost: u.cost,
  attack: u.attack, health: u.health, maxHealth: u.maxHealth,
  keywords: u.keywords ?? [], grants: u.grants ?? [],
  evolved: !!u.evolved, canAttack: !!u.canAttack,
  attacksLeft: u.attacksLeft ?? 0, hasAttacked: !!u.hasAttackedThisTurn,
} : null);
const slimAmulet = (a) => (a ? { uid: a.uid, cardId: a.cardId, name: a.name, cost: a.cost } : null);
const slimSide = (s, withHand) => (s ? {
  name: s.name, health: s.health, maxHealth: s.maxHealth,
  resource: s.resource, maxResource: s.maxResource,
  handCount: s.handCount, deckCount: s.deckCount,
  ep: s.epRemaining, sep: s.sepRemaining,
  combo: Number(s?.counters?.combo ?? 0) || 0,
  superUnlocked: !!s.superEvolveUnlocked,
  evolvedThisTurn: !!s.evolvedThisTurn,
  hand: withHand ? (Array.isArray(s.hand) ? s.hand.map(slimCard) : []) : null,
  board: (Array.isArray(s.board) ? s.board : []).map(slimUnit),
  amulets: (Array.isArray(s.amulets) ? s.amulets : []).map(slimAmulet),
  emblems: (Array.isArray(s.emblems) ? s.emblems : []).map(slimAmulet),
  cemeteryNames: (s?.cemetery?.names ?? []).slice(-6),
} : null);
const snapOf = (st) => ({
  turn: Number(st.turn) || 0,
  activePlayer: st.activePlayer,
  me: slimSide(st.me, true),
  op: slimSide(st.opponent, false),
  opPlayed: Array.isArray(st.playedByOpponent) ? st.playedByOpponent.slice(-8) : [],
});

// ---- 动作 → 中文短句 ----
const nameOfHand = (st, i) => (Array.isArray(st?.me?.hand) ? (st.me.hand[Number(i)]?.name ?? `#${i}`) : `#${i}`);
const nameOfUnit = (st, side, i) => {
  const b = side === 'me' ? st?.me?.board : st?.opponent?.board;
  return Array.isArray(b) ? (b[Number(i)]?.name ?? `#${i}`) : `#${i}`;
};
const describe = (st, act) => {
  if (!act) return '（无动作）';
  const side = st.activePlayer === 'me' ? 'me' : 'op';
  const targetName = (i, zone) => {
    const k = Number(i);
    if (String(zone ?? '') === 'own') {
      const a = st?.me?.board?.[k]?.name;
      return a ? `${a}（我方）` : `#${k}`;
    }
    const b = st?.opponent?.board?.[k]?.name;
    if (b) return `${b}（敌方）`;
    const a = st?.me?.board?.[k]?.name;
    return a ? `${a}（我方）` : `#${k}`;
  };
  switch (act.type) {
    case 'END_TURN': return '结束回合';
    case 'PLAY_CARD': {
      const nm = st.activePlayer === 'me' ? nameOfHand(st, act.handIndex) : cardNameOf(act.cardId);
      let s = `打出「${nm}」`;
      if (act.playMode) s += `（${act.playMode}）`;
      if (Number.isFinite(Number(act.targetIndex))) s += ` → ${targetName(act.targetIndex, act.targetZone)}`;
      return s;
    }
    case 'ATTACK': {
      const a = nameOfUnit(st, side, act.attackerIndex);
      if (act.targetKind === 'LEADER') return `「${a}」攻击主战者`;
      return `「${a}」攻击「${nameOfUnit(st, side === 'me' ? 'opponent' : 'me', act.targetIndex)}」`;
    }
    case 'EVOLVE': {
      const a = nameOfUnit(st, side, act.attackerIndex);
      return `${act.mode === 'super' ? '超进化' : '进化'}「${a}」`;
    }
    case 'ACTIVATE': {
      const am = st?.[side === 'me' ? 'me' : 'opponent']?.amulets?.[Number(act.amuletIndex)]?.name;
      return `启动护符「${am ?? `#${act.amuletIndex}`}」`;
    }
    case 'FUSION': {
      const nm = st.activePlayer === 'me' ? nameOfHand(st, act.handIndex) : cardNameOf(act.cardId);
      return `融合「${nm}」`;
    }
    default: return String(act.type);
  }
};

const mkEnv = (seed) => new VectorEnv({
  ruleset, cards, deckPool: [deck, oppDeck], cardIdx,
  numEnvs: 1, seed,
  maxTurns: MAXT,
  deckMode: 'vsPool',
  seatMode: 'alternate',
  opponentDecider: oppPick,
  mulligan: MULLIGAN_SPEC ? { keep: MULLIGAN_SPEC.keep } : null,
});

// 跑一局，capture=true 时留存全部帧。返回本局结果（'me' / 'opponent' / 'draw' / null=未结束）。
async function playOne(env, pickFn, capture) {
  const steps = [];
  if (capture) {
    steps.push({ i: 0, ...snapOf(env.stateAt[0]), actor: null, actionText: '开局', action: null });
  }
  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) {
      await env.observe();
      continue;
    }
    const picked = st.activePlayer === 'me' ? pickFn(st) : oppPick(st);
    let ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    const actor = st.activePlayer === 'me' ? 'me' : 'op';
    const text = describe(st, act);
    // 终局时 env 内部已 _resetOne，stateAt 读到的会是**下一局开局**（踩过：末帧血量突然回满），
    // 所以终局帧必须用动作执行前的快照，终局信息从 termInfo 取。
    const before = capture ? snapOf(st) : null;
    const turnOf = Number(st.turn) || 0;

    const sres = await env.step([ai]);
    const over = sres?.termReason?.[0] ?? null;
    if (over) {
      if (capture) {
        steps.push({
          i: steps.length, ...before, actor, actionText: text, action: act,
          turnOf, terminal: sres?.termInfo?.[0] ?? null,
        });
      }
      // 与 tmp_pairdiff.mjs 一致：终局那步之后也要 observe，否则下一局读到的
      // 还是上一局的残影（stateAt/actions 缓存未刷新）⇒ 局序整体错位。
      await env.observe();
      return { result: String(over), steps };
    }
    await env.observe();
    if (capture) {
      const afterState = env.stateAt[0];
      steps.push({
        i: steps.length, ...(afterState ? snapOf(afterState) : before),
        actor, actionText: text, action: act, turnOf,
      });
    }
  }
  return { result: null, steps };
}

// 每个 seed 只建一次 env，顺序推进到目标局；同 seed 的多个目标局一趟录完。
const bySeed = new Map();
for (const t of TARGETS) {
  if (!bySeed.has(t.seed)) bySeed.set(t.seed, new Set());
  bySeed.get(t.seed).add(t.ep);
}

const captured = [];   // { seed, k, arm, result, steps }
for (const [seed, eps] of bySeed) {
  const maxEp = Math.max(...eps);
  for (const arm of ['A4', 'A7']) {
    const env = mkEnv(seed);
    await env.observe();
    const pickFn = arm === 'A4' ? pickA4 : pickA7;
    let done = 0;
    let guard = 0;
    while (done < maxEp && guard < maxEp * 40) {
      guard += 1;
      const epNow = done + 1;
      const capture = eps.has(epNow);
      const { result, steps } = await playOne(env, pickFn, capture);
      if (result == null) {
        // 局没走完（候选为空/步数打满）⇒ 不推进局号，重试一次观察。
        await env.observe();
        continue;
      }
      done += 1;
      if (capture) {
        captured.push({ seed, k: epNow - 1, arm, result, steps });
        const tag = result === 'me' ? '胜' : result === 'opponent' ? '负' : '平';
        // 起手手牌一并打印：与 `tmp_pairdiff.mjs` 的「起手：…」逐字比对，是判断两个工具
        // 是否真的在播同一局的最快手段（口径漂移时帧数会打架，但帧数打架有多种成因）。
        const openHand = (steps[0]?.me?.hand ?? []).map((c) => c?.name ?? '').join('、');
        console.log(`seed ${seed} 局#${epNow - 1} ${arm}  ${tag}  ${steps.length} 帧  起手[${openHand}]`);
        if (TRACE) {
          for (const s of steps) {
            const who = s.actor === 'me' ? '我' : s.actor === 'op' ? '敌' : '—';
            console.log(`    #${s.i}  T${s.turn}  ${who}  ${s.actionText}`);
          }
        }
      }
    }
    if (done < maxEp) {
      console.warn(`⚠ seed ${seed} ${arm} 只推进到第 ${done} 局（目标 ${maxEp}），该局可能缺失`);
    }
  }
}

// ---- 每个目标局输出一个 HTML（A4 局 + A7 局并排可选）----
const tpl = readFileSync(join(here, 'replay-template.html'), 'utf8');
mkdirSync(OUT_DIR, { recursive: true });
const written = [];
for (const t of TARGETS) {
  const mine = captured.filter((c) => c.seed === t.seed && c.k === t.k);
  if (mine.length !== 2) {
    console.warn(`⚠ seed ${t.seed} 局#${t.k} 只录到 ${mine.length} 臂，跳过 HTML`);
    continue;
  }
  const games = mine.map((c) => ({
    // seed 保持数字；臂名放 label，模板会拼成「seed X  <label>  胜/负  N 手」。
    seed: c.seed,
    label: `${c.arm} 决策（局#${c.k}）`,
    result: c.result,
    steps: c.steps,
  }));
  const payload = {
    generatedAt: new Date().toISOString(),
    deck: MAIN, oppDeck: OPP,
    deckName: deck.name ?? `deck${MAIN}`, oppName: oppDeck.name ?? `deck${OPP}`,
    games,
  };
  // 内联进 <script> 的 JSON 必须转义 <，否则卡名里出现 </script> 会提前闭合标签。
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  const html = tpl.replace('/*__PAYLOAD__*/null', json);
  const out = resolve(OUT_DIR, `replay_${t.seed}_g${t.k}_pair.html`);
  writeFileSync(out, html, 'utf8');
  written.push(out);
  const frames = games.reduce((n, g) => n + g.steps.length, 0);
  console.log(`已生成 ${out}：2 局 / ${frames} 帧 / ${(html.length / 1024).toFixed(1)} KB`);
}

console.log(`\nA7：决策 ${a7Stat.calls} 次，回落 A4 ${a7Stat.fallback} 次`);
console.log(`共 ${written.length} 个 HTML`);
