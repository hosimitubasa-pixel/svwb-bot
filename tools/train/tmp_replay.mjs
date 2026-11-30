// 对局快照抓取：把每一手（我方与对手）的完整局面压成 JSON，供 replay.html 逐帧回放。
//
// 为什么需要它：文本 log 只能印一行摘要，看不到「手里到底有什么、场上随从攻防多少」，
// 而这两点正是复盘判断失误的依据。本脚本把 stateAt[0] 的真实字段原样留存。
//
// 用法：
//   node tools/train/tmp_replay.mjs --deck 130 --opp-deck 11 --seeds 20291777,20307615 --out replay-130v11.json
//   node tools/train/tmp_replay.mjs --deck 130 --opp-deck 11 --games 24 --seed 20260101 --only-loss --out replay-low.json
//
// 说明：`--games N --seed B` 复现的局 seed 与 tmp_std3.mjs 完全一致（B + g*7919），
// 所以直接用探针里看到的负局 seed 也能单点复现（--seeds）。
import { writeFileSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, loadPhiModel, PHI_LEARNED_TERMINAL } from '../../src/decide/phi-learned.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const MAXT = Number(arg('max-turns', 40));
const OUT = String(arg('out', 'tmp_replay.json'));
const ONLY_LOSS = process.argv.includes('--only-loss');
const MAX_STEPS = Number(arg('max-steps', 4000));

const seedsArg = arg('seeds', null);
const GAMES = Number(arg('games', 24));
const BASE = Number(arg('seed', 20260101));
const SEEDS = seedsArg
  ? String(seedsArg).split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n))
  : Array.from({ length: GAMES }, (_, g) => (BASE + g * 7919) >>> 0);

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
// 卡号 → 日文卡名。对手打出的牌是公开信息（真实对局里你也看得见），
// 所以回放可以按 cardId 直接印名字，不必写成「敌方手牌」。
const CARD_NAME = new Map();
for (const c of cards.cards ?? []) {
  const id = String(c?.cardId ?? c?.id ?? '');
  if (!id) continue;
  CARD_NAME.set(id, c.nameJa ?? c.name ?? c.nameEn ?? id);
}
const cardNameOf = (id) => CARD_NAME.get(String(id)) ?? `#${id}`;
const deck = lib.decks[MAIN];
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
// 以前这里硬编码 data/phi-learned-d130-pw.json，且下一行 delete 掉了 evolveKeyCards。
// 两者都会让回放的对局和 bench 口径不一致：
//   1) bench 无 --phi-model 时用的是 d11-blend-pw，换成 d130-pw 就是另一套 V 表；
//   2) deck 的 actionTuning 配了 evolveKeyCards + superKeyBias，而 deck-phi.js 明确
//      「没有 evolveKeyCards 就把 superKeyBias 一起丢掉」⇒ 删前者等于让超进化目标退化成瞎选。
// 现在统一到 bench 的默认口径，可用 --phi-model 覆盖。
const PHI_JSON = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json'));
const PHI_MODEL = loadPhiModel(PHI_JSON);
const TUNE = { ...resolveActionTuning(deck) };
const MIX_LAMBDA = Number(arg('mix-lambda', 3));
// 安娜提玛纹章链接通实验（默认全关 ⇒ 与原行为逐位相同）。
const ANA_CARDS = String(arg('anathema-cards', '')).split(',').map((s) => s.trim()).filter(Boolean);
const ANA_PLAY = Number(arg('ana-play', 0)) || 0;
const ANA_EVO = Number(arg('ana-evo', 0)) || 0;
if (ANA_CARDS.length) {
  TUNE.anathemaCards = ANA_CARDS;
  if (ANA_PLAY !== 0) TUNE.anathemaPlayAnaBias = ANA_PLAY;
  if (ANA_EVO !== 0) TUNE.anathemaEvoMissingBias = ANA_EVO;
}
// 行为验证用的临时覆盖（0/缺省 ⇒ 完全沿用 deck 的 actionTuning）。
// `rushIdlePenalty` 读 `rollout.js` 新增的「回合末还站着没动过的突进随从」罚分。
const RUSH_IDLE = Number(arg('rush-idle-penalty', 0)) || 0;
if (RUSH_IDLE !== 0) TUNE.rushIdlePenalty = RUSH_IDLE;
// 纹章连击达标叶面项（0/缺省 ⇒ 完全沿用 deck 的 actionTuning）。
// 用来在具体局面上验证「凑 3 连击」是否真的压过「6 费单张鹿王」。
const EMBLEM_COMBO = Number(arg('emblem-combo-bias', 0)) || 0;
if (EMBLEM_COMBO !== 0) TUNE.emblemComboBias = EMBLEM_COMBO;
const mixOpts = {
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  ...TUNE,
  keyCards: KC,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + MIX_LAMBDA * v;
  },
};
const heurOpts = { keywords: KEYWORD_VALUE };
const heurPick = (st) => {
  const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', heurOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};
const myPick = (st) => {
  const { actions, scores } = scoreCandidatesRollout(st, ruleset, mixOpts);
  return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
};

// ---- 快照：只留人类复盘需要的字段，去掉 deck 列表等大数组 ----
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
  // 对手已打出的牌是公开信息（跨回合累计），用来给对手动作补上卡名
  opPlayed: Array.isArray(st.playedByOpponent) ? st.playedByOpponent.slice(-8) : [],
});

// ---- 动作描述：尽量写成中文短句 ----
const nameOfHand = (st, i) => (Array.isArray(st?.me?.hand) ? (st.me.hand[Number(i)]?.name ?? `#${i}`) : `#${i}`);
const nameOfUnit = (st, side, i) => {
  const b = side === 'me' ? st?.me?.board : st?.opponent?.board;
  return Array.isArray(b) ? (b[Number(i)]?.name ?? `#${i}`) : `#${i}`;
};
const describe = (st, act) => {
  if (!act) return '（无动作）';
  const side = st.activePlayer === 'me' ? 'me' : 'op';
  // 打出类动作的目标可能落在两个区（对手随从 / 自己随从）。
  // 判定顺序**不能**按「先查我方再查敌方」猜：`enemyFollowerChosen` 的目标索引来自
  // 对手战场，索引 0 在我们两边都合法，猜就会把敌人错标成「（我方）」。
  // 权威判据是动作本身自带的 `targetZone`（core/legality.js 只在自家目标上写 'own'，
  // 敌方目标的 zones 里只有 'foe' ⇒ 不下发 targetZone），所以：
  //   targetZone === 'own' ⇒ 只查我方；否则只查对手。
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
      const nm = st.activePlayer === 'me'
        ? nameOfHand(st, act.handIndex)
        : cardNameOf(act.cardId);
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
    default: return String(act.type);
  }
};

// ---- 跑局 ----
const games = [];
const lines = [];
for (const seed of SEEDS) {
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed,
    maxTurns: MAXT, deckMode: 'vsPool', opponentDecider: heurPick,
  });
  await env.observe();
  const steps = [];
  let over = null;
  // 帧 0：开局原始局面
  steps.push({ i: 0, ...snapOf(env.stateAt[0]), actor: null, actionText: '开局', action: null });

  for (let n = 0; n < MAX_STEPS; n += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;

    let ai = -1;
    const picked = st.activePlayer === 'me' ? myPick(st) : heurPick(st);
    ai = acts.findIndex((x) => JSON.stringify(x) === JSON.stringify(picked));
    if (ai < 0) ai = acts.findIndex((x) => x?.type === 'END_TURN');
    if (ai < 0) ai = acts.length - 1;
    const act = acts[ai];
    const actor = st.activePlayer === 'me' ? 'me' : 'op';
    const text = describe(st, act);
    const before = snapOf(st);

    const sres = await env.step([ai]);
    over = sres?.termReason?.[0] ?? null;
    const termInfo = sres?.termInfo?.[0] ?? null;
    // 注意：终局时 step 内部已经 _resetOne，stateAt 读到的是**下一局开局**（踩过：
    // 最后一帧血量突然回到 20/20）。所以终局帧必须用动作执行前的 before 快照，
    // 终局信息从 termInfo 取。
    if (over) {
      steps.push({
        i: steps.length, ...before,
        actor, actionText: text, action: act,
        turnOf: Number(st.turn) || 0, terminal: termInfo,
      });
      break;
    }
    await env.observe();
    const afterState = env.stateAt[0];

    // 记「执行后」的局面（这才是要看的结果态），动作文字取执行前的名字
    steps.push({
      i: steps.length, ...(afterState ? snapOf(afterState) : before),
      actor, actionText: text, action: act,
      turnOf: Number(st.turn) || 0,
    });
  }

  const result = over ? String(over) : 'draw';
  games.push({ seed, result, steps });
  const tag = result === 'me' ? '胜' : result === 'opponent' ? '负' : '平';
  lines.push(`seed ${seed}  ${tag}  步数 ${steps.length}`);
  console.log(`seed ${seed}  ${tag}  步数 ${steps.length}`);
}

const kept = ONLY_LOSS ? games.filter((g) => g.result === 'opponent') : games;
const payload = {
  generatedAt: new Date().toISOString(),
  deck: MAIN, oppDeck: OPP,
  deckName: deck.name ?? `deck${MAIN}`, oppName: oppDeck.name ?? `deck${OPP}`,
  games: kept,
};
writeFileSync(OUT, JSON.stringify(payload), 'utf8');
console.log(`\n共 ${games.length} 局，保留 ${kept.length} 局 → ${OUT}`);
console.log(lines.join('\n'));
