// 逐局完整复盘 log（滚动保留最新 N 局）。
//
// 设计目的（针对 2026-02 的「安娜提玛【入场曲】连击+1 未实现」事故）：
//   1. 每一步都打 `连击 before→after` 与 `(当前/门槛)`，而不是只打 after ——
//      「打出安娜后连击 1」这件事必须能直接和「应为 2」对照。
//   2. 每一步打状态 delta（连击/手牌/我场/敌场/血量），效果到底有没有生效不用猜。
//   3. 每张牌打出时打 `[effects: ...]`，并做**卡面自检**：
//      卡面写了「连击+N」但 effects 里没有 combo 计数 ⇒ 打 `⚠ 卡面「连击+N」未实现`。
//      这类差异在旧 log 里完全不可见，是本次事故的直接原因。
//   4. 纹章在世的回合，回合末明确判定 `✓ 纹章兑现 / ✗ 纹章未兑现（连击 x < min）`。
//   5. 只保留最新 `--keep` 局（默认 20），旧局滚出，文件不会无限膨胀。
//
//   node tools/train/ana_log.mjs --deck 130 --opp-deck 11 --games 30 --keep 20
//   node tools/train/ana_log.mjs --deck 130 --opp-deck 11 --games 30 --patch-combo 1
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { buildCardIndex } from '../../src/train/obs.js';
import { VectorEnv } from '../../src/train/vec_env.js';
import { argmaxIndex, scoreCandidates } from '../../src/decide/search.js';
import { scoreCandidatesRollout } from '../../src/decide/rollout.js';
import { KEYWORD_VALUE, positionValue } from '../../src/decide/heuristic.js';
import { resolvePhi, resolvePhiKeyCards, resolveActionTuning } from '../../src/decide/deck-phi.js';
import { learnedPhiValue, PHI_LEARNED_TERMINAL, loadPhiModel } from '../../src/decide/phi-learned.js';
import { expandEffects } from '../../src/core/effects.js';

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : dflt;
};
const listArg = (name) => {
  const raw = String(arg(name, '')).trim();
  return raw ? raw.split(',').map((s) => Number(s.trim())).filter(Number.isFinite) : [];
};

const MAIN = Number(arg('deck', 130));
const OPP = Number(arg('opp-deck', 11));
const GAMES = Number(arg('games', 30));
const KEEP = Math.max(1, Number(arg('keep', 20)) || 20);
const BASE = Number(arg('seed', 20260301));
const MAXT = Number(arg('max-turns', 40));
const PHI_PATH = String(arg('phi-model', 'data/phi-learned-d11-blend-pw.json')).trim();
const OUT = String(arg('out', 'logs/train/ana_log.txt'));
const PATCH_COMBO = Number(arg('patch-combo', 0)) === 1;

const ANA = 10714110;
// 连击门槛的**权威来源是引擎运行时的纹章实例**：makeEmblem 把 def.effects 复制进纹章对象，
// 引擎结算时读的就是那一份。所以这里先扫实例，静态 data 文件只在「还没拿到纹章」时兜底——
// 两边不一致时以运行时为准，因为真正被结算的是它。
const walkGates = (o, out) => {
  if (!o || typeof o !== 'object') return out;
  if (Array.isArray(o)) { for (const x of o) walkGates(x, out); return out; }
  if (o.src === 'counter' && o.key === 'combo' && Number.isFinite(Number(o.min))) out.push(Number(o.min));
  for (const v of Object.values(o)) walkGates(v, out);
  return out;
};
const gateOfEmblemInstance = (e) => {
  const mins = walkGates(e?.effects ?? {}, []);
  return mins.length ? Math.min(...mins) : null;
};
const COMBO_GATE_STATIC = (() => {
  for (const p of ['data/emblems.json', '../data/emblems.json']) {
    if (!existsSync(p)) continue;
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      const list = Array.isArray(j) ? j : (j.emblems ?? []);
      for (const e of list) {
        const g = e?.gate;
        if (g && g.src === 'counter' && g.key === 'combo' && Number.isFinite(Number(g.min))) return Number(g.min);
        const mins = walkGates(e?.effects ?? {}, []);
        if (mins.length) return Math.min(...mins);
      }
    } catch { /* 读不到就退回默认值 */ }
  }
  return 3;
})();
// 本局实际生效的门槛（每局开头按运行时纹章刷新；拿不到纹章时用静态值）。
let COMBO_GATE = COMBO_GATE_STATIC;

// —— 留牌：两层。无条件留 3 张 + 次选留 2 张，其余全换（用户口径）。
// 参数名与 bench.mjs 保持一致（--mulligan-tier1 / --mulligan-tier2），
// 同时兼容本工具旧的 --keep-tier1 / --keep-tier2 和单层的 --mulligan-ids。
// 注意（语义待用户确认）：当前实现把两层合并成「这 5 张全部保留」，
// 即「次选」只表示优先级，不改变保留结果。若「次选」另有条件（例如
// 已握有 2 张无条件留牌时放弃次选），需要在这里加门控。
// --mulligan 0 可关掉换牌（用于「不换牌」对照臂）。
const DEFAULT_TIER1 = '10503210,11001110,10714110'; // 大游戏世界 / 爱意天使·艾克夏丝 / 安娜提玛
const DEFAULT_TIER2 = '10514120,10912110';          // 虫风花·魅禄 / 根差刺客
const MULLIGAN_OFF = process.argv.includes('--mulligan')
  && String(process.argv[process.argv.indexOf('--mulligan') + 1] ?? '1').trim() === '0';
const t1Arg = [...listArg('keep-tier1'), ...listArg('mulligan-tier1')];
const t2Arg = [...listArg('keep-tier2'), ...listArg('mulligan-tier2')];
const KEEP_TIER1 = t1Arg.length ? t1Arg : DEFAULT_TIER1.split(',').map(Number);
const KEEP_TIER2 = t2Arg.length ? t2Arg : DEFAULT_TIER2.split(',').map(Number);
const KEEP_LEGACY = listArg('mulligan-ids');
const KEEP_SET = new Set([...KEEP_TIER1, ...KEEP_TIER2, ...KEEP_LEGACY]);
const MULLIGAN_KEEP = KEEP_SET.size && !MULLIGAN_OFF ? (hc) => KEEP_SET.has(Number(hc?.cardId)) : null;

const lib = loadDecks();
const cards = loadCards();
const ruleset = await loadRuleset();
const cardIdx = buildCardIndex(cards.cards);
const deck = lib.decks[MAIN];
// 卡组顶层 `actionTuning` 的默认值（与 `bench.mjs` 同一口径）。**必须铺底**，
// 否则 ana_log 会一直跑在「没有卡组自带旋钮」的口径上，与 bench 的胜率对不上 ——
// 上一轮就是这么把「加分没生效」误判成「加分无效」的。
const DECK_TUNING = resolveActionTuning(deck);
const oppDeck = lib.decks[OPP];
const W = resolvePhi(deck);
const KC = resolvePhiKeyCards(deck);
const PHI_MODEL = PHI_PATH ? loadPhiModel(PHI_PATH) : null;

// —— 卡表索引与卡面自检 ——
const CARD_OF = new Map();
for (const c of cards.cards) CARD_OF.set(Number(c.cardId ?? c.id), c);
const COMBO_TEXT_RE = /连击】?\s*\+\s*\d/;
const hasComboOp = (c) => JSON.stringify(c?.effects ?? {}).indexOf('"combo"') >= 0;
const comboTextMissing = (c) => COMBO_TEXT_RE.test(String(c?.text ?? '') + String(c?.evoText ?? '')) && !hasComboOp(c);
// 卡面效果的 op 名清单。优先走引擎的 expandEffects——那是结算真正用的展开器，
// 「打出这张牌会发生什么」只有一个来源；log 自己遍历一遍 JSON 结构迟早跟引擎分叉
// （例如卡表里写 emblemGain 而引擎展开成 emblemGain+gate、或 counter 被并进 buff）。
// 引擎展开不了（结构古怪/抛错）才退回结构扫描，至少不显示成「无」。
const PHASES = ['onPlay', 'onEvolve', 'onAttack', 'onDeath', 'onTurnStart', 'onTurnEnd', 'passive'];
const opNamesRaw = (c) => {
  const ops = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    for (const [k, v] of Object.entries(o)) {
      if (k === 'onPlay' || k === 'onEvolve' || k === 'onAttack' || k === 'onDeath') { walk(v); continue; }
      ops.add(k);
      if (v && typeof v === 'object') walk(v);
    }
  };
  walk(c?.effects ?? {});
  return [...ops].filter((k) => !['name', 'to', 'count', 'amount', 'ref', 'deltaAttack', 'deltaHealth', 'deltaHealthSpec', 'negate'].includes(k));
};
const opNames = (c) => {
  const fx = c?.effects;
  if (!fx || typeof fx !== 'object') return [];
  const out = new Set();
  let ok = false;
  for (const phase of PHASES) {
    if (!fx[phase]) continue;
    try {
      const ops = expandEffects(fx, { phase });
      if (!Array.isArray(ops)) continue;
      ok = true;
      for (const o of ops) if (o && typeof o === 'object' && typeof o.op === 'string') out.add(o.op);
    } catch { /* 展开失败，交给下面的回退 */ }
  }
  return ok && out.size ? [...out] : opNamesRaw(c);
};

if (PATCH_COMBO) {
  for (const c of cards.cards) {
    if (comboTextMissing(c)) {
      c.effects ??= {};
      c.effects.onPlay ??= {};
      c.effects.onPlay.counter ??= [{ name: 'combo', amount: 1 }];
    }
  }
}

const rawId = (c) => Number(c?.cardId ?? c?.id);
const cardName = (c) => {
  const def = CARD_OF.get(rawId(c));
  return def?.nameChs || def?.name || def?.nameJa || c?.nameChs || c?.nameJa || `#${rawId(c)}`;
};
const cardStr = (c) => {
  if (!c) return '?';
  const def = CARD_OF.get(rawId(c));
  const cost = Number(c?.cost ?? def?.cost ?? 0);
  const atk = Number(c?.attack ?? def?.attack ?? 0);
  const hp = Number(c?.health ?? c?.life ?? def?.life ?? 0);
  const ev = c?.superEvolved ? ' 已超进化' : (c?.evolved ? ' 已进化' : '');
  const isSpell = atk === 0 && hp === 0 && cost > 0;
  return isSpell ? `${cardName(c)}(${cost}费 法术${ev})` : `${cardName(c)}(${cost}费 ${atk}/${hp}${ev})`;
};

const sideOf = (st, which) => (which === 'me' ? st?.me : (st?.opponent ?? st?.opp ?? st?.foe));
const handOf = (st) => (Array.isArray(st?.me?.hand) ? st.me.hand : []);
const boardOf = (st, which) => (Array.isArray(sideOf(st, which)?.board) ? sideOf(st, which).board : []);
const amuletOf = (st) => (Array.isArray(st?.me?.amulets) ? st.me.amulets : []);
const embZone = (st) => {
  const z = Array.isArray(st?.me?.emblems) ? st.me.emblems
    : (Array.isArray(st?.me?.emblemZone) ? st.me.emblemZone : []);
  return z.filter((e) => e && typeof e === 'object');
};
const comboOf = (st) => Number(st?.me?.counters?.combo ?? 0) || 0;
const turnOf = (st) => Number(st?.turn ?? 0);
const listStr = (arr) => (arr.length ? arr.map((c) => cardStr(c)).join('  ') : '（空）');

// 状态快照：用来算每一步的 delta，效果有没有生效不必猜
const snap = (st) => ({
  combo: comboOf(st),
  hand: handOf(st).length,
  my: boardOf(st, 'me').length,
  op: boardOf(st, 'opp').length,
  myHp: Number(st?.me?.health ?? 0),
  opHp: Number(sideOf(st, 'opp')?.health ?? 0),
  emb: embZone(st).length,
});
const deltaStr = (b, a) => {
  const out = [];
  if (a.combo !== b.combo) out.push(`连击 ${b.combo}→${a.combo}`);
  if (a.hand !== b.hand) out.push(`手牌 ${b.hand}→${a.hand}`);
  if (a.my !== b.my) out.push(`我场 ${b.my}→${a.my}`);
  if (a.op !== b.op) out.push(`敌场 ${b.op}→${a.op}`);
  if (a.myHp !== b.myHp) out.push(`我血 ${b.myHp}→${a.myHp}`);
  if (a.opHp !== b.opHp) out.push(`敌血 ${b.opHp}→${a.opHp}`);
  if (a.emb !== b.emb) out.push(`纹章 ${b.emb}→${a.emb}`);
  return out.length ? out.join('  ') : '无状态变化';
};

const describe = (st, a) => {
  if (!a) return '?';
  switch (a.type) {
    case 'PLAY_CARD': return `打出 ${cardStr(handOf(st)[Number(a.handIndex)])}`;
    case 'FUSION': return `融合 ${cardStr(handOf(st)[Number(a.handIndex)])} ← ${cardStr(handOf(st)[Number(a.materialIndex)])}`;
    case 'ACTIVATE': return `启动护符 ${cardStr(amuletOf(st)[Number(a.amuletIndex)])}`;
    case 'ATTACK': {
      const tgt = a.targetKind === 'LEADER' ? '敌方主战者' : cardStr(boardOf(st, 'opp')[Number(a.targetIndex)]);
      return `攻击 ${cardStr(boardOf(st, 'me')[Number(a.attackerIndex)])} → ${tgt}`;
    }
    case 'EVOLVE': return `${a.mode === 'super' ? '超进化' : '进化'} ${cardStr(boardOf(st, 'me')[Number(a.attackerIndex)])}`;
    case 'END_TURN': case 'PASS': case 'WAIT': return '结束回合';
    default: return String(a.type);
  }
};

// —— 引擎事件 → 一行可读文本 ——
// 这里只做「翻译」，不做推断：数值、谁触发、生效几条，全部照抄引擎事件字段。
const EV_CN = {
  SUMMON: '召唤', AMULET_ROSTER_SUMMON: '护符召唤', ATTACK: '攻击', EVOLVE: '进化',
  DRAW: '抽牌', DISCARD: '弃牌', FATIGUE: '疲劳', TO_HAND: '入手', FUSION: '融合',
  ACTIVATE: '启动', LAST_WORDS: '遗言', VANISH_SELF: '自灭', EXPIRE_VANISH: '吟唱结束',
  EMBLEM_GAIN: '得纹章', EMBLEM_TRIGGER: '纹章触发', EMBLEM_EXPIRE: '纹章消失',
  TURN_END_HURT: '回合末自伤', TRANSCEND: '超凡', BOUNCE: '弹回', DECK_ADD: '牌库+',
  FROM_DESTROYED: '破坏后登场', RETURN_HAND: '回手', SUMMON_FOR_FOE: '给对方召唤',
  TRANSFORM_HAND: '手牌变身', UNDEAD_RETURN: '亡灵返场', UNIT: '单位', PLAY_CARD: '出牌',
  LEADER: '主战者',
};
// 值得写进复盘的事件。没列的（UNIT 之类高频噪音）略过。
const ENG_SHOW = new Set(['SUMMON', 'ATTACK', 'EVOLVE', 'DRAW', 'DISCARD', 'FATIGUE', 'TO_HAND',
  'FUSION', 'ACTIVATE', 'LAST_WORDS', 'VANISH_SELF', 'EXPIRE_VANISH', 'EMBLEM_GAIN', 'EMBLEM_EXPIRE',
  'TURN_END_HURT', 'TRANSCEND', 'BOUNCE', 'RETURN_HAND', 'AMULET_ROSTER_SUMMON', 'UNDEAD_RETURN',
  'FROM_DESTROYED', 'SUMMON_FOR_FOE', 'TRANSFORM_HAND', 'DECK_ADD', 'PLAY_CARD', 'LEADER']);
const evText = (e) => {
  const k = String(e.kind ?? e.type ?? '?');
  const raw = e.by ?? e.side;
  const who = raw === 'me' ? '我' : raw === 'opponent' ? '敌' : '';
  if (k === 'EMBLEM_TRIGGER') return `${who}纹章触发[${e.phase}] ${e.card}  生效 ${e.live}/${e.ops}`;
  const bits = [who, EV_CN[k] ?? k];
  if (e.card ?? e.name) bits.push(String(e.card ?? e.name));
  for (const [f, cn] of [['amount', '值'], ['count', '数量'], ['damage', '伤害'], ['heal', '回复'],
    ['attack', '攻'], ['mode', '模式'], ['reason', '原因'], ['target', '目标']]) {
    const v = e[f];
    if (v != null && typeof v !== 'object') bits.push(`${cn}${v}`);
  }
  return bits.filter(Boolean).join(' ');
};

const opts = {
  ...DECK_TUNING,
  keywords: KEYWORD_VALUE,
  weights: W,
  steps: 12,
  valueFn: (st) => {
    const v = learnedPhiValue(st, { weights: W, keyCards: KC }, PHI_MODEL);
    if (Math.abs(v) >= PHI_LEARNED_TERMINAL) return v;
    return positionValue(st, { weights: W, keywords: KEYWORD_VALUE }) + 1 * v;
  },
  anathemaCards: [ANA],
  anathemaMaxTrig: 3,
  anathemaPlayAnaBias: 25,
  anathemaEvoMissingBias: 25,
  anathemaFuelBias: 40,
  anathemaFuelNoEmb: 1,
  anathemaDearPlayBias: 60,
  // 「不能斩杀就优先 3 连击」的剂量旋钮：纹章在世且 combo 未达标时，按
  // 「多贵 1 费/连击」扣分（knee 3.0，7 费巨牌 eff=7.0 ⇒ 满额 3 倍）。
  // ana_log 是取证工具，兑现率才是这枚旋钮的直接指标；胜率噪声太大看不出它。
  anathemaCostEffBias: Number(arg('cost-eff', 0)) || 0,
  // 连击窗口调度（牌序）：自带 combo gate 的牌，兑现时加价 / 打早（且补得上）时扣分。
  // 口径见 rollout.js 同名 const；胜率口径走 bench 的 --window-bias / --window-miss。
  comboWindowBias: Number(arg('window-bias', 0)) || 0,
  comboWindowMissBias: Number(arg('window-miss', 0)) || 0,
  // 反向杠杆：不罚贵牌，按 gain/max(1,cost) 奖励高效的 combo 牌（森林的奥秘 ∞ > 根差/ミロク
  // 1.00 > 鹿王/アナテマ 0.50 > 巨牌 0.14）。用来测「先凑 3 连击再打巨牌」里唯一可能成功的路径。
  anathemaGainEffBias: Number(arg('gain-eff', 0)) || 0,
  // 用户裁定的直接实现「有纹章必须 3 连击，除非能斩杀」：两个旋钮**必须成对打开** ——
  // 只开 cheap-bias 不开 combo3-end-bias 时，「结束回合」拿 0 分而打贵牌拿负分，
  // 引擎会退化成什么都不做。sc 越大越好，所以 cheap-bias 取负 = 罚贵牌，
  // combo3-end-bias 取负 = 罚「差 1~2 张就收手」。两者都在 `Math.abs(sc) < lethal` 内，
  // 即「能斩杀」时自动豁免（见 rollout.js 的块门控）。
  anathemaCheapBias: Number(arg('cheap-bias', 0)) || 0,
  anathemaCombo3EndBias: Number(arg('combo3-end-bias', 0)) || 0,
  // 可行性判据（只奖不罚）：纹章在场且 combo 未达标时，奖励「打完这张还剩够 PP + 手牌补满
  // 3 张」的路线。这是用户口径「有纹章必须 3 连击，除非能斩杀」在引擎里的直接实现。
  anathemaFeasibleBias: Number(arg('feasible-bias', 0)) || 0,
  // 「超进化优先 鹿王/曲千代」的取证入口：与 bench.mjs 的 `--evolve-key-cards` +
  // `--super-key-bias` 同一口径，用来验证这枚旋钮是否真的改变了超进化目标分布
  // （胜率口径仍走 bench，这里只回答「行为变没变」）。
  ...(() => {
    const skbCli = Number(arg('super-key-bias', 0)) || 0;
    const idsCli = String(arg('evolve-key-cards', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
    // CLI 显式给了就以 CLI 为准；没给才用卡组自带的默认值 `actionTuning.evolveKeyCards`
    // （`rollout.js` 认的键名是 `keyCards`，这里做一次改名，与 bench.mjs 一致）。
    const skb = skbCli !== 0 ? skbCli : (Number(DECK_TUNING.superKeyBias) || 0);
    const ids = idsCli.length ? idsCli
      : (Array.isArray(DECK_TUNING.evolveKeyCards) ? DECK_TUNING.evolveKeyCards : []);
    if (!ids.length || skb === 0) return {};
    return { keyCards: ids, superKeyBias: skb };
  })(),
};

const RESULT_CN = { me: '胜', opponent: '负', draw: '平', unfinished: '未终局' };
const games = [];

for (let g = 0; g < GAMES; g += 1) {
  const seed = (BASE + g * 7919 + OPP * 104729) >>> 0;
  const env = new VectorEnv({
    ruleset, cards, deckPool: [deck, oppDeck], cardIdx, numEnvs: 1, seed, maxTurns: MAXT,
    deckMode: 'vsPool',
    opponentDecider: (st) => {
      const { actions, scores } = scoreCandidates(st, ruleset, 'heuristic', { keywords: KEYWORD_VALUE });
      return actions[argmaxIndex(scores)] ?? { type: 'END_TURN' };
    },
    mulligan: MULLIGAN_KEEP ? { keep: MULLIGAN_KEEP } : null,
  });
  await env.observe();

  const lines = [];
  const L = (s = '') => lines.push(s);
  let result = 'unfinished';
  let finalTurn = 0;
  let lastKey = '';
  let embOpen = false;
  let embHit = false;
  let embTurns = 0;
  let embTurnsHit = 0;
  let played = 0;
  let comboWarn = 0;
  let opener = [];
  let openerCost = 0;
  let embName = '';      // 本回合在世的我方纹章名（回查引擎事件用）
  let evCursor = 0;      // 本回合已消费到的 events 下标
  let engGap = 0;        // 引擎事件缺失的次数（纹章结算无记录、结算事件没带 combo）
  // —— 兑现率归因 ——
  // 「纹章在世却没兑现」有两种完全不同的病理：一是 PP 被单张巨牌整口吃掉，
  // 换回来的 combo 只有 +1（7 费打 1 张 vs 同样 6~7 PP 打 3 张 1~2 费）；
  // 二是手里确实没便宜牌可打。判据只用引擎给的事实：本回合打了哪些牌、各自几费。
  // BIG_COST 取 7：130 卡组里 7 费只有「离合有终·赛德斯&梅希亚」这一档。
  const BIG_COST = 7;
  let turnPlays = [];    // 本回合打出的牌的（费）清单
  let bigTurns = 0;      // 纹章在世回合里出现 ≥BIG_COST 费巨牌的回合数
  let bigHit = 0;        // ……其中引擎判定兑现的次数
  let smallTurns = 0;    // 纹章在世且整回合没出巨牌的回合数
  let smallHit = 0;      // ……其中兑现的次数
  // 「兼得」的可行性证据：combo3 至少要打 3 张牌（≥3 PP），再加 7 费巨牌，
  // 一个回合至少需要 10 PP 才可能两件事都做到。统计起始 PP ≥10 的纹章回合，
  // 若这类回合为 0（或全兑现），就说明「先凑 3 连击再打巨牌」在这套卡组里
  // 没有可执行的回合——不是 AI 没选，是费用上不存在这个选项。
  let turnPPStart = 0;
  let roomTurns = 0;     // 起始 PP ≥ 10 的纹章在世回合数（唯一可能兼得的一档）
  let roomMiss = 0;      // ……其中未兑现的次数

  for (let steps = 0; steps < 6000; steps += 1) {
    const st = env.stateAt[0];
    const acts = env.actions[0];
    if (!st || !Array.isArray(acts) || acts.length === 0) break;

    if (opener.length === 0) {
      const hc0 = handOf(st);
      opener = hc0.map((c) => cardStr(c));
      openerCost = hc0.length ? hc0.reduce((s, c) => s + Number(c?.cost ?? 0), 0) / hc0.length : 0;
      L(`  起手（换牌后 ${opener.length} 张，均费 ${openerCost.toFixed(2)}）: ${opener.join('  ')}`);
    }

    const key = `${turnOf(st)}|${st.activePlayer}`;
    if (key !== lastKey) {
      if (embOpen) {
        embTurns += 1;
        // —— 兑现判定以引擎为准 ——
        // 纹章在「自己回合结束」结算，而那批事件在**对手回合开始**时就被 prevEvents
        // 归档覆盖掉了——到我方下次观察时，prevEvents 里只剩对手回合的增量，于是
        // 「自己回合结束时纹章是否发动」永远读不到（曾经因此长期误报兑现 0）。
        // 引擎为此单独按 side 归档了结束阶段事件（mock-game resolveTurnEnd 的 evMark），
        // 这里读那份，而不是拿 combo 跟门槛硬比——门槛写在引擎里，
        // log 自己再比一遍迟早会分叉。
        const pv = Array.isArray(st?.turnEndEvents?.me) ? st.turnEndEvents.me : [];
        const trg = pv.filter((e) => String(e.kind ?? e.type) === 'EMBLEM_TRIGGER'
          && e.by === 'me' && e.phase === 'onTurnEnd');
        const engHit = trg.some((e) => Number(e.live) > 0);
        if (engHit) embTurnsHit += 1;
        if (trg.length) {
          const t0 = trg[0];
          // combo 取引擎在结算当下记进事件里的那一份。log 不再拿 combo 跟门槛硬比：
          // 门槛由 gateSatisfied 判定，复现一遍只会分叉——结算阶段的计数随后就被
          // 下一次 beginTurn 重置，事后读状态拿到的永远是清零后的 0。
          const hasCombo = Number.isFinite(Number(t0.combo));
          if (!hasCombo) engGap += 1;
          // 归因：本回合打了几张、花了几费、其中几张巨牌。全是引擎落地的事实。
          const spentPP = turnPlays.reduce((a, b) => a + b, 0);
          const nBig = turnPlays.filter((c) => c >= BIG_COST).length;
          if (nBig > 0) { bigTurns += 1; if (engHit) bigHit += 1; } else { smallTurns += 1; if (engHit) smallHit += 1; }
          // 「可能兼得」= 本回合实际花掉 ≥10 PP（起始 PP 或途中 PP 增益都可能凑够）。
          // 不能只看出生 PP：实测有「起始 9 却花了 10」的回合（中途有资源增益）。
          const roomy = spentPP >= 10 || turnPPStart >= 10;
          if (roomy) { roomTurns += 1; if (!engHit) roomMiss += 1; }
          const why = engHit ? '' : (nBig > 0
            ? `   ← 巨牌吃掉 ${spentPP} PP 只换 ${turnPlays.length} 张牌`
            : (spentPP >= turnPlays.length * 2 ? `   ← 手里只剩贵牌，凑不出第 3 张` : `   ← 没有更多可打的牌`));
          L(`     〔回合末·引擎〕${engHit
            ? `✓ 纹章兑现（EMBLEM_TRIGGER 生效 ${t0.live}/${t0.ops}）`
            : `✗ 纹章未兑现（EMBLEM_TRIGGER 生效 0/${t0.ops}）`}`
            + `   结算时 combo ${hasCombo ? t0.combo : '缺失'}/${COMBO_GATE}（门槛由引擎判定，此处仅展示）`
            + `   本回合 ${turnPlays.length} 张 / ${spentPP} PP（起始 ${turnPPStart}）${nBig ? `（含 ${nBig} 张 ≥${BIG_COST} 费）` : ''}${why}`);
        } else {
          // 我方上一回合确实有纹章在世，但结束阶段归档里没有我方发动的记录。
          // 这是真缺口——引擎没结算，或者归档没带出来。记一次并打进摘要。
          L(`     〔回合末·引擎〕⚠ 上一回合有纹章在世（${embName || '纹章名未知'}），`
            + `但 turnEndEvents.me 里没有 by=me/onTurnEnd 的 EMBLEM_TRIGGER`
            + `（归档 ${pv.length} 条）—— 纹章没结算，或归档没带出事件`);
          for (const e of pv) L(`        · ${JSON.stringify(e)}`);
          engGap += 1;
        }
      }
      embOpen = false;
      embHit = false;
      embName = '';
      lastKey = key;
      turnPlays = [];
      evCursor = Array.isArray(st?.events) ? st.events.length : 0;
      finalTurn = turnOf(st);
      const mine = st.activePlayer === 'me';
      const emb0 = embZone(st)[0] ?? null;
      // 门槛跟着实际拿到的纹章走
      if (emb0) {
        const g0 = gateOfEmblemInstance(emb0);
        if (g0 != null && g0 !== COMBO_GATE) COMBO_GATE = g0;
      }
      if (mine && embZone(st).length) { embOpen = true; embName = String(emb0?.name ?? ''); }
      L('');
      // PP 就是 resource（引擎没有 `pp` 字段）。原先写 `st.me.pp ?? st.me.resource`，
      // 投影一改名就会静默取到 0 而不报错——这里直接读引擎字段并在缺失时明说。
      const ppNow = Number(st?.me?.resource);
      const ppTxt = Number.isFinite(ppNow) ? ppNow : '缺失(st.me.resource)';
      L(`── T${turnOf(st)} ${mine ? '我方' : '敌方'}  HP ${Number(st?.me?.health ?? 0)} vs ${Number(sideOf(st, 'opp')?.health ?? 0)}`
        + `   PP ${ppTxt}/${Number(st?.me?.maxResource ?? 0)}`
        + `   EP ${Number(st?.me?.epRemaining ?? 0)}  SEP ${Number(st?.me?.sepRemaining ?? 0)}`
        + `   连击 ${comboOf(st)}/${COMBO_GATE}`
        + `${emb0 ? `   【纹章 剩 ${Number(emb0.countdown ?? emb0.remaining ?? '?')}】` : ''}`);
      L(`   我手牌(${handOf(st).length}): ${listStr(handOf(st))}`);
      L(`   我场面: ${listStr(boardOf(st, 'me'))}${amuletOf(st).length ? `   护符: ${listStr(amuletOf(st))}` : ''}`);
      L(`   敌场面: ${listStr(boardOf(st, 'opp'))}`);
      // 该回合起始 PP——回合末归因要用它算「还剩多少 PP 没用」。
      // 必须在上面回合末判定之后赋值，否则读到的是新回合的值。
      turnPPStart = Number.isFinite(ppNow) ? ppNow : 0;
    }

    const mine = st.activePlayer === 'me';
    let stepIdx = 0;
    let act = acts[0];
    if (mine) {
      const { actions, scores } = scoreCandidatesRollout(st, ruleset, opts);
      stepIdx = argmaxIndex(scores);
      act = actions[stepIdx] ?? { type: 'END_TURN' };
    } else {
      stepIdx = acts.findIndex((x) => x?.type === 'END_TURN' || x?.type === 'PASS' || x?.type === 'WAIT');
      if (stepIdx < 0) stepIdx = 0;
      act = acts[stepIdx];
    }

    const before = snap(st);
    const txt = describe(st, act);
    const res = await env.step([stepIdx]);
    const tr = res?.termReason?.[0] ?? null;
    await env.observe();
    const nst = env.stateAt[0];
    // 终局那一步 VectorEnv 会立刻重置该 env：stateAt 已经是新一局（T1、满血），
    // 拿它算 delta / finalTurn 会出现「终局 T1」「敌血 3→20」这类假象，必须置空。
    const after = tr != null ? null : snap(nst);

    if (mine) {
      if (act.type === 'PLAY_CARD') {
        played += 1;
        const hc0c = handOf(st)[Number(act.handIndex)];
        turnPlays.push(Number(hc0c?.cost ?? 0));
      }
      let tail = '';
      if (act.type === 'PLAY_CARD') {
        const hc = handOf(st)[Number(act.handIndex)];
        const def = CARD_OF.get(rawId(hc));
        const ops = opNames(def);
        tail = `   [effects: ${ops.join(',') || '无'}]`;
        if (def && comboTextMissing(def)) {
          comboWarn += 1;
          tail += `   ⚠ 卡面「连击+N」但 effects 无 combo 计数（连击少算 ${(String(def.text).match(/连击】?\s*\+\s*(\d)/) || [])[1] ?? 1}）`;
        }
      }
      const gateNote = after && act.type !== 'END_TURN' ? `  (${after.combo}/${COMBO_GATE})` : '';
      L(`   ▶ ${txt}${' '.repeat(Math.max(1, 26 - txt.length))}${after ? deltaStr(before, after) : '终局'}${gateNote}${tail}`);
      if (after && after.combo >= COMBO_GATE && embOpen) embHit = true;
    } else {
      L(`   ◀ ${txt}${' '.repeat(Math.max(1, 26 - txt.length))}${after ? deltaStr(before, after) : '终局'}`);
    }

    // —— 引擎事件回放 ——
    // 没换回合：`nst.events` 是本回合增量，从游标处接着读。
    // 换了回合：刚结束那回合的完整事件流已归档进 `nst.prevEvents`，而 `nst.events` 是新回合
    // 刚产生的那点（抽牌等）。两批一起打，正好把「上一回合怎么结束 / 新回合怎么开始」说完。
    if (nst && tr == null) {
      const turnChanged = turnOf(nst) !== turnOf(st);
      const raw = turnChanged
        ? [...(Array.isArray(nst.prevEvents) ? nst.prevEvents : []),
          ...(Array.isArray(nst.events) ? nst.events : [])]
        : (Array.isArray(nst.events) ? nst.events.slice(evCursor) : []);
      evCursor = Array.isArray(nst.events) ? nst.events.length : 0;
      for (const e of raw) {
        const k = String(e.kind ?? e.type ?? '');
        // 纹章触发由「回合末·引擎」那一行统一报告，这里跳过避免重复
        if (k === 'EMBLEM_TRIGGER' || !ENG_SHOW.has(k)) continue;
        L(`      〔引擎〕${evText(e)}`);
      }
      // 纹章可能在我方回合中途才拿到：从这一刻起本回合就算「纹章在世」，
      // 否则打出安娜提玛的那一回合会被漏统计。
      if (!turnChanged && st.activePlayer === 'me') {
        const ez = embZone(nst);
        if (ez.length && !embOpen) { embOpen = true; embName = String(ez[0]?.name ?? ''); }
      }
    }

    finalTurn = tr != null ? turnOf(st) : turnOf(nst);
    if (tr != null) { result = tr; break; }
  }
  if (embOpen) {
    // 本局在这个回合里结束：引擎的回合末事件没有下一次投影可以承载，观察不到就不猜，
    // 也不计入兑现率——宁可少一条样本，不要一条口径不同的样本。
    L('     〔回合末〕本局在此回合结束，引擎回合末事件无投影可观察（不计入兑现率）');
  }

  games.push({ g, seed, result, finalTurn, lines, opener, openerCost, embTurns, embTurnsHit, played, comboWarn, engGap, bigTurns, bigHit, smallTurns, smallHit, roomTurns, roomMiss });
  process.stdout.write(`  局 #${g} seed=${seed} ${RESULT_CN[result] ?? result} T${finalTurn}  纹章兑现 ${embTurnsHit}/${embTurns}  均费 ${openerCost.toFixed(2)}  卡面告警 ${comboWarn}\n`);
}

// —— 只保留最新 KEEP 局 ——
const kept = games.slice(Math.max(0, games.length - KEEP));
const wins = games.filter((x) => x.result === 'me').length;
const loses = games.filter((x) => x.result === 'opponent').length;

const out = [];
const L = (s = '') => out.push(s);
L('═'.repeat(80));
L(`ana_log · deck ${MAIN} vs ${OPP} · 共 ${GAMES} 局 · 保留最新 ${kept.length} 局 · combo 门槛 ${COMBO_GATE}`
  + `${opts.anathemaCostEffBias ? ` · cost-eff ${opts.anathemaCostEffBias}` : ''}`
  + `${opts.anathemaGainEffBias ? ` · gain-eff ${opts.anathemaGainEffBias}` : ''}`
  + `${opts.anathemaCheapBias ? ` · cheap-bias ${opts.anathemaCheapBias}` : ''}`
  + `${opts.anathemaCombo3EndBias ? ` · combo3-end-bias ${opts.anathemaCombo3EndBias}` : ''}`
  + `${opts.anathemaFeasibleBias ? ` · feasible-bias ${opts.anathemaFeasibleBias}` : ''}`);
L(`留牌: ${KEEP_SET.size ? [...KEEP_SET].map((id) => cardName(CARD_OF.get(id) ?? { cardId: id })).join(' / ') : '不换牌'}`
  + `${PATCH_COMBO ? '   [--patch-combo 已开启：运行时补上「连击+N」]' : ''}`);
L(`总胜率 ${wins + loses ? ((wins / (wins + loses)) * 100).toFixed(1) : '-'}%  （${wins} 胜 / ${loses} 负 / ${games.length - wins - loses} 其他）`);
const allWarn = games.reduce((s, x) => s + x.comboWarn, 0);
L(`卡面「连击+N」未实现告警合计 ${allWarn} 次${allWarn ? '  ← 非 0 说明卡表仍缺，combo 被系统性少算' : '  ← 0 说明卡表已完整'}`);
const et = games.reduce((s, x) => s + x.embTurns, 0);
const eh = games.reduce((s, x) => s + x.embTurnsHit, 0);
L(`纹章在世我方回合 ${et}，达标 ${eh}${et ? `（兑现率 ${((eh / et) * 100).toFixed(1)}%）` : ''}`);
// 兑现率归因：同一个分母按「本回合有没有打出巨牌」切开。
// 这一刀能直接判断缺口是打法问题（PP 花在巨牌上）还是弹药问题（手里没便宜牌）。
const bt = games.reduce((s, x) => s + x.bigTurns, 0);
const bh = games.reduce((s, x) => s + x.bigHit, 0);
const st2 = games.reduce((s, x) => s + x.smallTurns, 0);
const sh = games.reduce((s, x) => s + x.smallHit, 0);
const rt = games.reduce((s, x) => s + x.roomTurns, 0);
const rm = games.reduce((s, x) => s + x.roomMiss, 0);
if (bt || st2) {
  L(`  ├ 出过 ≥7 费巨牌的回合 ${bt} 个，达标 ${bh}${bt ? `（${((bh / bt) * 100).toFixed(1)}%）` : ''}`
    + `   ← 巨牌一次性吃掉整个回合的 PP，换回的 combo 只有 +1`);
  L(`  └ 没出巨牌的回合 ${st2} 个，达标 ${sh}${st2 ? `（${((sh / st2) * 100).toFixed(1)}%）` : ''}`
    + `   ← 这才是卡组正常兑现水位`);
  if (rt || rm) {
    L(`  └ 本回合花掉 ≥10 PP 的纹章回合 ${rt} 个，未兑现 ${rm} 个`
      + `   ← combo3(≥3 张牌) + 7 费巨牌 至少需 10 PP；这一类越少，「兼得」越无意义`);
  }
}
// 引擎事件缺口：非 0 表示「纹章在世但结束阶段没有结算记录」或「结算事件没带 combo」。
// 这两类都是引擎/投影的问题，不是打法问题——非 0 时上面那个兑现率不可当结论用。
const gapAll = games.reduce((s, x) => s + x.engGap, 0);
L(`引擎事件缺口 ${gapAll} 次${gapAll ? '  ← 非 0：纹章结算没记录或事件缺 combo，兑现率不可直接采信' : '  ← 0：每一步判定都能在引擎事件里找到出处'}`);
const avgOpenerCost = games.length ? games.reduce((s, x) => s + x.openerCost, 0) / games.length : 0;
const avgPlayed = games.length ? games.reduce((s, x) => s + x.played, 0) / games.length : 0;
L(`起手均费 ${avgOpenerCost.toFixed(2)}   每局出牌 ${avgPlayed.toFixed(1)} 张   平均终局 T${(games.reduce((s, x) => s + x.finalTurn, 0) / Math.max(1, games.length)).toFixed(1)}`);
L('═'.repeat(80));

for (const x of kept) {
  L('');
  L('─'.repeat(80));
  L(`局 #${x.g}  seed=${x.seed}  结果=${RESULT_CN[x.result] ?? x.result}  终局 T${x.finalTurn}`
    + `  纹章兑现 ${x.embTurnsHit}/${x.embTurns}  出牌 ${x.played} 张`);
  L('─'.repeat(80));
  for (const ln of x.lines) L(ln);
}

mkdirSync('logs/train', { recursive: true });
writeFileSync(OUT, `${out.join('\n')}\n`, 'utf8');
process.stdout.write(`\n完整输出写入 ${OUT}（最新 ${kept.length} 局）\n`);
