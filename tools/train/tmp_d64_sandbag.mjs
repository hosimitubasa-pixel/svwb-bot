// deck 64 削上限「最速」测速：对手是一动不动的无限血木桩。
//
// 目的：把「对局胜负」「对手强度」「解场压力」三个变量全部摘掉，只量一条：
//   最快第几回合能把对手的生命值最大值削到 OTK 线（10）？
// 上限只被愚者的徽章体削减，`maxHealth = 20 - 2*(N-1)`，N = 愚者累计入场次数，
// 所以 N 到 6（3 本体 + 3 复活，或超进化后牌库多 10 张本体）就是斩杀线。
//
// 用法：node tools/train/tmp_d64_sandbag.mjs [--games 8] [--deck 64]
//        [--max-turns 40] [--hp 999] [--no-dummy 1] [--phi-model <path>]
import { loadDecks } from '../../src/knowledge/decks.js';
import { loadCards } from '../../src/knowledge/cards.js';
import { loadRuleset } from '../../src/knowledge/ruleset.js';
import { createMockAdapter } from '../../src/adapter/mock-game.js';
import { scoreCandidates, argmaxIndex } from '../../src/decide/search.js';
import { positionValue } from '../../src/decide/heuristic.js';
import { loadPhiModel, learnedPhiValue } from '../../src/decide/phi-learned.js';

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i >= 0 && process.argv[i + 1] != null ? process.argv[i + 1] : d;
};
const GAMES = Number(arg('games', 8));
const DI = Number(arg('deck', 64));
const MAX_TURNS = Number(arg('max-turns', 40));
const BAG_HP = Number(arg('hp', 999));
const NO_DUMMY = arg('no-dummy', '') === '1';
const PHI_MODEL = arg('phi-model', null);
// --force-fool 1：只要手上有愚者且费用够，就优先打出去（测「削上限」这条线的
// 理论最速；默认评分下 AI 在无压力局面里几乎不碰愚者）。
// --force-revive 1：传承的意志在墓地有 ≤2 费目标时强制走 m1（亡者召还）。
const FORCE_FOOL = arg('force-fool', '') === '1';
const FORCE_REVIVE = arg('force-revive', '') === '1';
const DBG = arg('dbg', '') === '1';
// --opp-acts 1：木桩对手仍照常打牌（血量仍然无限）。空过模式下我方没有出牌
// 压力，手牌会淤积到上限，新抽到的愚者直接被弃掉，削上限速度被系统性低估。
const OPP_ACTS = arg('opp-acts', '') === '1';
// --force-draw 1：过牌始终优先（不只是手上没愚者时）。超进化前要压缩牌库抢
// 到 3 张愚者，超进化后要塞进 10 张愚者并尽快摸出来，两头都靠过牌提速。
const FORCE_DRAW = arg('force-draw', '') === '1';
const DRAW_IDS = new Set([
  10031310, // 智慧光辉   1 费抽 1
  10833310, // 钢铁的小憩 3 费抽 2（增幅 5+ 时回 2PP，等于白嫖）
  10531310, // 明越花的转变 2 费抽 2 弃 1
  10532120, // 余韵俳谐师 6 费（增幅逐点减费）抽 1 + 谢幕曲全体手牌 +1 增幅
]);
// 护符启动抽牌：理想国·涅格尔赫亚 1 费下、1 费启动抽 1，用掉即进墓地压缩牌库。
const ACTIVATE_IDS = new Set([11003210]);
// --trace 1：把指定一局的每回合手牌与我方出牌逐条打出来（卡牌用名字，不用 id）。
const TRACE = arg('trace', '') === '1';
const TRACE_GID = Number(arg('trace-gid', 0));
// --dump-hand 1：把手牌原始 JSON 打出来，用来确认真实状态里有没有暴露
// 每张牌的【魔力增幅】计数（counters 字段），这是「刷满了再出」的前提。
const DUMP_HAND = arg('dump-hand', '') === '1';
// --boost-order 1：按「增幅经济」重排出牌优先级（收益卡刷满再出、没收益卡就打
// 延迟过牌），对照旧版「过牌一刀切优先」用的开关。
const BOOST_ORDER = arg('boost-order', '') === '1';
// 对照开关：默认吃「愚者降级 + 刷满过牌留到超进化后」这两条新规则，
// 置 1 则退回旧行为（愚者永远最高优先、刷满就出），用来量化这两条到底有没有用。
const FOOL_FIRST = arg('fool-first', '') === '1';
const NO_HOLD_DRAW = arg('no-hold-draw', '') === '1';
// 开局换牌（引擎侧 mock-game 的 mulligan 钩子），--mulligan 选保留策略：
//   1 = 只留大游戏世界 + 愚者（用户原始要求）
//   2 = 1 + 传承的意志（它是那 3 次亡者召还，换掉的话上限根本降不下来）
//   3 = 留所有 <=2 费，换掉 3 费以上（起手当纯燃料，走大游戏世界延迟过牌路线）
//   4 = 只换掉 10 费明月花与 6 费恩爱的大地（起手即废牌，最保守的一组）
//   5 = 留所有 1 费 + 传承的意志（1 费牌占 10/40，铺得最快）
// 每组都作用在我方；对手是木桩，给它换牌只会污染对照。
const MULLIGAN = arg('mulligan', '');
const HEAVY_IDS = new Set([10534120, 10834110]); // 10 费明月花 / 6 费恩爱的大地
const MULLIGAN_KEEP = (() => {
  switch (MULLIGAN) {
    case '1': return (c) => [10503210, 10534110].includes(Number(c?.cardId));
    case '2': return (c) => [10503210, 10534110, 10803310].includes(Number(c?.cardId));
    case '3': return (c) => Number(c?.cost ?? 99) <= 2;
    case '4': return (c) => !HEAVY_IDS.has(Number(c?.cardId));
    case '5': return (c) => Number(c?.cost ?? 99) === 1 || Number(c?.cardId) === 10803310;
    // 6 = 留 <=3 费（比 3 多留琪可与钢铁：它们 3 费，起手也算半个引擎）
    case '6': return (c) => Number(c?.cost ?? 99) <= 3;
    // 7 = 留 1 费 + 传承的意志 + 解谜旋律（解谜旋律本来就是 1 费，所以 7 与 5 等价）
    case '7': return (c) => Number(c?.cost ?? 99) === 1
      || [10803310, 11032310].includes(Number(c?.cardId));
    // 8 = 7 再加审讯（2 费，入场曲塞 1 张神域的物证 = 又一个 1 费抽 1）
    case '8': return (c) => Number(c?.cost ?? 99) === 1
      || [10803310, 11032310, 11033310].includes(Number(c?.cardId));
    // 9 = 1 费里剔掉暴风破（纯解场，起手对手没场面时是死牌）+ 传承
    case '9': return (c) => (Number(c?.cost ?? 99) === 1 && Number(c?.cardId) !== 10131320)
      || Number(c?.cardId) === 10803310;
    // 10 = 9 + 团聚（2 费，回血 2 且每张手牌各 1 次增幅 = 纯粹的增幅加速器）
    case '10': return (c) => (Number(c?.cost ?? 99) === 1 && Number(c?.cardId) !== 10131320)
      || [10803310, 10832310].includes(Number(c?.cardId));
    // 11 = 只留 1 费的过牌/引擎，连愚者与暴风破都换掉（极端：起手只要抽牌）
    case '11': return (c) => [10503210, 11003210, 10031310, 11032310, 10803310]
      .includes(Number(c?.cardId));
    default: return null;
  }
})();
const OTK_CAP = 10;

// 把手牌/场面里的一项翻成名字。readState 已经把 name 带出来了，直接取。
const nmOf = (list, idx) => {
  const it = Array.isArray(list) ? list[Number(idx)] : null;
  return it?.name ? String(it.name) : `#${idx}`;
};
// 一个动作的人话描述：出什么牌、打谁、进化谁。
const describeAction = (s, a) => {
  const hand = s?.me?.hand;
  const board = s?.me?.board;
  const oppBoard = s?.opponent?.board;
  const costOf = (i) => {
    const c = Array.isArray(hand) ? hand[Number(i)] : null;
    return Number.isFinite(Number(c?.cost)) ? ` ${Number(c.cost)}费` : '';
  };
  switch (a?.type) {
    case 'PLAY_CARD': {
      let d = `打出 ${nmOf(hand, a.handIndex)}${costOf(a.handIndex)}`;
      if (Number.isInteger(a.modeIndex)) d += ` [模式${a.modeIndex}]`;
      if (a.targetKind === 'ENEMY_UNIT' || a.targetIndex != null) {
        if (Array.isArray(oppBoard) && oppBoard.length) d += ` → ${nmOf(oppBoard, a.targetIndex)}`;
      }
      return d;
    }
    case 'EVOLVE':
      return `${a.mode === 'super' ? '超进化' : '进化'} ${nmOf(board, a.attackerIndex)}`;
    case 'ATTACK': {
      const tgt = a.targetKind === 'LEADER' ? '对手领袖' : nmOf(oppBoard, a.targetIndex);
      return `${nmOf(board, a.attackerIndex)} 攻击 ${tgt}`;
    }
    case 'ACTIVATE': {
      // amuletIndex 不是 board 下标，按动作自带的 cardId 回查才拿得到名字；
      // 护符没出现在 readState 的 board 里，就退回卡表查。
      const bd = Array.isArray(board) ? board : [];
      const hit = bd.find((u) => String(u?.cardId) === String(a.cardId));
      const cn = hit?.name
        ?? cardsDb?.byId?.(Number(a.cardId))?.name
        ?? cardsDb?.byId?.(String(a.cardId))?.name;
      return `启动 ${cn ? String(cn) : `护符(${a.cardId})`}`;
    }
    case 'END_TURN':
      return '结束回合';
    default:
      return JSON.stringify(a);
  }
};

// 本次对局是否已经用掉超进化点。超进化要求愚者活着站场，所以在它用完之前
// 不能让愚者主动撞死——否则会把自己唯一的超进化素材清掉（实测超进化率从
// 4/12 掉到更低就是因为这个）。
let superDone = false;

const ID = {
  fool: 10534110,   // 漫步的《愚者》·琳库露 1/1，徽章体削对手上限
  will: 10803310,   // 传承的意志 m1 = 亡者召还_2
  t656: 10834110,   // 恩爱的大地 6 费 5/5 疾驰
  moon: 10534120,   // 明越花，进化 → 4/4 疾驰
};

const ruleset = await loadRuleset();
const cardsDb = loadCards();
const decks = loadDecks().decks;
const deck = decks[DI];
if (!deck) throw new Error(`没有第 ${DI} 套卡组`);

// 叶子打分：无 V 表 = 单步启发式；给了 --phi-model 就把学习项叠加到叶子值上，
// 用来比较「纯启发式」与「带 V 表」两条路的削上限速度。
let model = null;
if (PHI_MODEL) {
  const { pathToFileURL } = await import('node:url');
  model = loadPhiModel(pathToFileURL(PHI_MODEL));
}

// 返回「按优先级排好的候选列表」而不是单个动作：打分器偶尔会把一个
// 打出即失败（not_enough_resource）的动作排在首位，直接 break 会让整局
// 在第 2 回合就断掉，测出来的回合数全是假的。调用方逐个尝试直到成功。
// 墓地里有没有愚者可召还。没有就别打「传承的意志」的亡者召还——2 费打出去
// 上限一点都不降，实测 31 次复活里有 10 次是这种空放。
const cemeteryHasFool = (s) => {
  const ceme = s?.me?.cemetery;
  if (!ceme) return false;
  if (Array.isArray(ceme.entries)) {
    return ceme.entries.some((e) => Number(e?.cardId ?? -1) === ID.fool);
  }
  if (Array.isArray(ceme.names)) return ceme.names.some((n) => String(n).includes('愚者'));
  return false;
};

const rankCandidates = (st, rs) => {
  const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
  if (!actions || !actions.length) return [];

  const head = [];
  let keepSuperForFool = false;
  // 降级后的愚者候选：1 费随时能出，不占最高优先级，等别的层都排完再补上。
  let lateFool = null;
  const t = Number(st?.turn ?? 0);
  // 强制线：优先级 = 超进化愚者 > 出愚者 > 复活愚者 > 愚者送死 > 过牌 > 正常评分。
  if (FORCE_FOOL || FORCE_REVIVE || FORCE_DRAW || BOOST_ORDER) {
    // T1-T2 例外：大游戏世界是 1 费延迟收益（吟唱 5，每出一张牌倒计 1，谢幕曲抽 2），
    // 越早下越早抽到；而愚者的第一张既不减费也不减上限（第二张起才减），
    // 开局先压它等于白扔一个 1 费窗口。所以这两回合把大游戏世界提到愚者之前。
    if (BOOST_ORDER && t <= 2) {
      head.push(...actions.filter((a) => a?.type === 'PLAY_CARD' && Number(a.cardId) === 10503210));
    }
    const bd = Array.isArray(st?.me?.board) ? st.me.board : [];
    const foolIdx = new Set();
    bd.forEach((u, i) => { if (Number(u?.cardId ?? u?.id) === ID.fool) foolIdx.add(i); });
    // 超进化点是否已解锁：gate 由引擎按 ruleset 的 sepFrom 算出，readState 直接给。
    // 「保证超进化那一回合场上有愚者」全靠它，不能靠回合数硬猜。
    const seUnlocked = st?.me?.superEvolveUnlocked === true;

    if (FORCE_FOOL) {
      head.push(...actions.filter((a) => {
        if (a?.type !== 'EVOLVE' || a?.mode !== 'super') return false;
        return foolIdx.has(Number(a.attackerIndex));
      }));
      // 愚者只有 1 费，什么时候都能出 —— 所以它不配占最高优先级：前期把 PP 让给
      // 燃料和延迟过牌引擎，手牌攒得更快。唯一的硬约束是「超进化那回合场上要有愚者」：
      // 超进化点一解锁、或已经超进化过，就必须立刻补一只，否则窗口空转。
      if (superDone || seUnlocked || FOOL_FIRST) {
        head.push(...actions.filter(
          (a) => a?.type === 'PLAY_CARD' && Number(a.cardId) === ID.fool,
        ));
      } else {
        lateFool = actions.filter((a) => a?.type === 'PLAY_CARD' && Number(a.cardId) === ID.fool);
      }
    }
    // 愚者是 1/1 突进：让它在场时主动撞死，才能进墓地给「亡者召还」当素材。
    // 超进化前只送「多余」的那只：留 1 只站着吃超进化，多的撞死喂墓地。
    // 之前一刀切等超进化后再送，结果是墓地在 T7 前永远是空的，3 张传承的
    // 意志全部空放（摸齐 6 张却只削了 5 次）。
    // 但 T4 之前例外：超进化最早也到 T6，这段时间场上那只撞死还能赶上
    // 当回合的复活，是凑入场次数最快的一段。
    // 顺序上送死必须排在复活前面，否则当回合墓地还是空的，复活照样落空。
    if (FORCE_FOOL && (superDone || t <= 4 || foolIdx.size >= 2)) {
      head.push(...actions.filter((a) => {
        if (a?.type !== 'ATTACK') return false;
        return foolIdx.has(Number(a.attackerIndex));
      }));
    }
    if (FORCE_REVIVE && cemeteryHasFool(st)) {
      head.push(...actions.filter(
        (a) => a?.type === 'PLAY_CARD' && Number(a.cardId) === ID.will
          && Number(a.modeIndex) === 1,
      ));
    }
    if (BOOST_ORDER) {
      // —— 增幅经济（按用户的出牌逻辑重排）——
      // 核心不是「过牌优先」，而是「收益卡要等增幅刷够才出」：
      //   手里有收益卡 → 先打便宜的法术/护符当子弹，把 X 刷上去；
      //   手里没收益卡 → 打延迟收益的过牌（大游戏世界、物证、启动），攒牌。
      // 每张牌各自的增幅计数在 readState 的 counters.spellboost 里（按入手
      // 时间分别累积），钢铁的小憩 不单独记，用「手牌最大增幅」近似。
      const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const boostOf = (c) => Number(c?.counters?.spellboost ?? 0) || 0;
      const isPayoff = (c) => Array.isArray(c?.keywords) && c.keywords.includes('魔力增幅时');
      const maxB = hand.length ? Math.max(...hand.map(boostOf)) : 0;
      const payoffCnt = hand.filter(isPayoff).length;
      const oppBd = Array.isArray(st?.opponent?.board) ? st.opponent.board : [];
      const play = (id) => actions.filter(
        (a) => a?.type === 'PLAY_CARD' && Number(a.cardId) === id,
      );
      // 1) 大游戏世界：【吟唱_5】用牌就倒计，T1 下 = 最晚 T6 抽 2，纯延迟收益
      head.push(...play(10503210));
      // 2) 琪可：入场曲塞 2 张魔弹进手 = 未来的免费增幅子弹
      head.push(...play(10833110));
      // 3) 团聚：使全部手牌各发动 1 次增幅，手里收益卡越多越值
      if (payoffCnt >= 1) head.push(...play(10832310));
      // 4) 魔弹：1 费纯刷 1 增幅，本身只是随机 3 伤，留着等收益卡攒够再用
      if (payoffCnt >= 1) head.push(...play(90031310));
      // 5) 纯过牌 / 召唤物证：既补手牌又刷增幅
      //    明越花的转变（2 费抽 2 弃 1）之前只写在 DRAW_IDS 常量里、从没进过任何
      //    优先级层，等于牌组里那 2 张一直是靠打分器随机决定要不要打，白白丢了
      //    净 +1 张手牌的过牌量。它是最直接的「摸到愚者」手段，补进来。
      head.push(...actions.filter((a) => a?.type === 'PLAY_CARD'
        && [10031310, 10531310, 11032310, 11033310, 90001210].includes(Number(a.cardId))));
      // 6) 理想国下场 + 护符启动抽牌（物证/理想国启动都是 1 费抽 1）
      head.push(...play(11003210));
      head.push(...actions.filter((a) => a?.type === 'ACTIVATE'));
      // 7) 钢铁的小憩：X>=5 才回 2PP（等于白嫖），没刷够就是 3 费裸亏。
      //    例外：手上没别的牌可出、费用眼睁睁要浪费时也该打——3 费抽 2 总比空过强。
      //    head 到这一步只装过上面的层，所以空 = 确实没有别的动作。
      // 但接近超进化那几回合要留住：手上有愚者在等超进化，这时候把刷满的过牌
      // 用掉，摸到的还是普通牌；等超进化把 10 张愚者塞进牌库再过，摸的才是愚者。
      const nothingElse = head.length === 0;
      const foolInHand = hand.some((c) => Number(c?.cardId) === ID.fool);
      const nearSuper = seUnlocked || t >= 5; // 超进化最早 T6（后手）/ T7（先手）
      const holdPayoffDraw = !NO_HOLD_DRAW && !superDone && nearSuper && foolInHand;
      if ((maxB >= 5 && !holdPayoffDraw) || nothingElse) head.push(...play(10833310));
      // 8) 恩爱的大地（6 费，牌组 2 张）：X>=10 才给苍奏之四；同样带「无事可做」例外
      if ((maxB >= 10 && !holdPayoffDraw) || nothingElse) head.push(...play(10834110));
      // 9) 萨米&玛莉 / 余韵俳谐师 / 明月花：靠增幅逐点降费，刷够了才便宜
      if ((maxB >= 2 && !holdPayoffDraw) || nothingElse) head.push(...play(10832110));
      //    余韵俳谐师（6 费）：与萨米同一套减费机制，但谢幕曲是「全部手牌各发动 1 次
      //    增幅」——等于一个必然会死的团聚，且入场曲还抽 1。刷到费用 3 就落地，
      //    越早下场越早把全体增幅吃满。
      if ((maxB >= 3 && !holdPayoffDraw) || nothingElse) head.push(...play(10532120));
      if (maxB >= 5) head.push(...play(10534120));
      // 10) 暴风破：X 起始 2，有敌方随从才拿来解场
      if (oppBd.length) head.push(...play(10131320));
    } else if (FORCE_DRAW) {
      // 过牌始终排前面：超进化把 10 张愚者塞进牌库后，摸牌速度直接决定回合数。
      // 手上已经有愚者时它会被上面的规则先打出去，不会在这里被抢走。
      head.push(...actions.filter(
        (a) => a?.type === 'PLAY_CARD' && DRAW_IDS.has(Number(a.cardId)),
      ));
      head.push(...actions.filter(
        (a) => a?.type === 'ACTIVATE' && ACTIVATE_IDS.has(Number(a.cardId)),
      ));
    }
    // 降级后的愚者：别的层都排完了才轮到它（1 费，任何回合都能补）。
    if (lateFool && lateFool.length) head.push(...lateFool);
    // 超进化点必须存着给愚者：不然打分器会把它花在别的随从身上，唯一的
    // 「10 张愚者入牌库」就再也拿不到了。场上暂时没愚者就这回合不超进化。
    // 这里只标记，真正的过滤放在组装 out 时做，避免打乱 actions/scores 的下标。
    keepSuperForFool = !superDone;
  }

  // 其余按打分降序；无 V 表时直接用 scores，有 V 表时叠加叶子值。
  const rest = actions
    .map((a, i) => {
      let s = Number.isFinite(scores[i]) ? scores[i] : -1e9;
      if (model) s += (positionValue(st) ?? 0) + (learnedPhiValue(st, {}, model) ?? 0);
      return { a, s };
    })
    .sort((x, y) => y.s - x.s)
    .map((o) => o.a);

  // 强制项去重后拼在最前
  const seen = new Set();
  const out = [];
  for (const a of [...head, ...rest]) {
    // 超进化点还没用掉时，除了愚者谁都不许超进化——宁可这回合空着。
    if (keepSuperForFool && a?.type === 'EVOLVE' && a?.mode === 'super') {
      const bd2 = Array.isArray(st?.me?.board) ? st.me.board : [];
      if (Number(bd2[Number(a.attackerIndex)]?.cardId ?? -1) !== ID.fool) continue;
    }
    const k = JSON.stringify(a);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(a);
  }
  return out;
};

// 木桩不会行动：任何回合都直接结束回合。
const sandDecider = () => ({ type: 'END_TURN' });
// 照常打牌的对手：走同一条启发式打分，只是打不死人。
const oppDecider = (st, rs) => {
  const { actions, scores } = scoreCandidates(st, rs, 'heuristic');
  if (!actions || !actions.length) return { type: 'END_TURN' };
  return actions[argmaxIndex(scores)];
};

const rows = [];
// trace 模式下每个回合只打一次手牌快照（同一回合内会有多次动作采样）。
const printedTurns = new Set();
for (let gid = 0; gid < GAMES; gid += 1) {
  const ad = createMockAdapter({
    ruleset,
    cards: cardsDb,
    decks: [deck, deck],   // 对手卡组无所谓：它一次牌都不会打
    seed: 77001 + gid * 6151,
    gameId: `sb-${gid}`,
    maxTurns: MAX_TURNS,
    mySeat: gid % 2 === 0 ? 'first' : 'second',
    opponentDecider: OPP_ACTS ? oppDecider : sandDecider,
    sandbag: { hp: BAG_HP, dummy: !NO_DUMMY },
    // 开局换牌只作用于我方：对手是木桩/假 AI，给它换牌只会污染对照。
    mulligan: MULLIGAN_KEEP ? { keep: (c) => MULLIGAN_KEEP(c) } : null,
  });
  superDone = false;
  const rec = {
    gid,    seat: gid % 2 === 0 ? '先' : '后',
    capAtTurn: {},      // 我方第 T 回合开始时的对手上限
    foolPlayed: 0,
    foolRevived: 0,
    willMode: [0, 0, 0],
    superTurn: -1,
    superOnFool: 0,
    willWhiff: 0,       // 复活时墓地其实没有愚者：次数算上了，上限却没降
    deckFoolAtSuper: -1, // 超进化瞬间牌库里还有几张愚者（验证 deckAdd 注入）
    otkTurn: -1,        // 首次 cap <= 10 的我方回合
    turns: 0,
    endCap: 20,
  };
  const cemeteryHasFoolForRec = cemeteryHasFool;
  let stepUsed = 0;
  let stopReason = 'steps';
  for (let step = 0; step < 1200; step += 1) {
    stepUsed = step;
    if (ad.isOver()) { stopReason = 'isOver'; break; }
    const st = await ad.readState();
    const t = Number(st?.turn ?? 0);
    const isMine = st?.activePlayer === 'me';
    const cap = Number(st?.opponent?.maxHealth);
    rec.turns = Math.max(rec.turns, t);
    if (Number.isFinite(cap)) {
      rec.endCap = cap;
      if (isMine) {
        // 同一回合内多次 sampling 取最小（上限只会单调下降）
        rec.capAtTurn[t] = rec.capAtTurn[t] == null ? cap : Math.min(rec.capAtTurn[t], cap);
        if (cap <= OTK_CAP && rec.otkTurn < 0) rec.otkTurn = t;
      }
    }
    const traceOn = TRACE && gid === TRACE_GID;
    if (traceOn && isMine && !printedTurns.has(t)) {
      printedTurns.add(t);
      const names = (st?.me?.hand ?? []).map((c) => `${c.name}(${c.cost})`);
      console.log(`\n--- T${t} 手牌 ${names.length} 张 | 对手上限 ${cap} | EP=${
        st?.me?.epRemaining}/${st?.me?.sepRemaining}\n    ${names.join(' / ') || '(空)'}`);
      if (DUMP_HAND) {
        const raw = (st?.me?.hand ?? []).map((c) => ({
          n: c.name, cost: c.cost, oc: c.originalCost, t: c.type,
          ctr: c.counters, kw: c.keywords, atk: c.attack, hp: c.health,
        }));
        console.log(`    [raw] ${JSON.stringify(raw)}`);
      }
    }
    const cands = rankCandidates(st, ruleset);
    if (!cands.length) { if (DBG) console.log(`  [stop] g${gid} T${t} 无候选`); stopReason = 'noCand'; break; }
    let picked = null;
    let lastRes = null;
    for (const c of cands) {
      const r = await ad.doAction(c);
      if (r?.ok) { picked = c; break; }
      lastRes = r;
      // 只在候选确实执行不了时回退到下一个；成功即停，动作序列与
      // 「取 argmax」完全一致（argmax 就是列表第一项）。
    }
    if (!picked) {
      if (DBG) console.log(`  [stop] g${gid} T${t} 全部候选失败 n=${cands.length} last=${JSON.stringify(lastRes)}`);
      stopReason = 'allFail';
      break;
    }
    if (traceOn) console.log(`    → ${describeAction(st, picked)}`);
    if (picked?.type === 'PLAY_CARD') {
      const cid = Number(picked.cardId);
      if (cid === ID.fool) rec.foolPlayed += 1;
      if (cid === ID.will) {
        const mi = Number.isInteger(picked?.modeIndex) ? picked.modeIndex : 0;
        if (mi >= 0 && mi < 3) rec.willMode[mi] += 1;
        if (mi === 1) {
          rec.foolRevived += 1;
          // 打出去那一刻墓地必须已经有愚者，否则这次 2 费纯粹白花。
          if (!cemeteryHasFoolForRec(st)) rec.willWhiff += 1;
        }
      }
    }
    if (picked?.type === 'EVOLVE' && picked?.mode === 'super') superDone = true;
    if (picked?.type === 'EVOLVE' && picked?.mode === 'super' && rec.superTurn < 0) {
      rec.superTurn = t;
      const bd = Array.isArray(st?.me?.board) ? st.me.board : [];
      const u = bd[Number(picked.attackerIndex)];
      if (Number(u?.cardId ?? u?.id) === ID.fool) rec.superOnFool = 1;
    }
  }
  if (DBG) {
    const tail = await ad.readState();
    console.log(`  [end] g${gid} stop=${stopReason} step=${stepUsed} T=${Number(tail?.turn ?? -1)} `
      + `myHp=${tail?.me?.health}/${tail?.me?.maxHealth} oppHp=${tail?.opponent?.health}/${tail?.opponent?.maxHealth} `
      + `myDeck=${tail?.me?.deckCount ?? '?'} oppDeck=${tail?.opponent?.deckCount ?? '?'}`);
  }
  rows.push(rec);
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(2) : '-');

console.log(`\n===== deck ${DI} 削上限最速测（木桩，对手空过，上限 ${BAG_HP === 999 ? '打不死' : BAG_HP}）=====`);
console.log(`局 | 座 | 愚者本体 | 复活m1 | 超进化回合 | 超进化愚者 | 首次cap<=${OTK_CAP} | 终局cap | 回合`);
for (const r of rows) {
  console.log(
    `${String(r.gid).padStart(2)} | ${r.seat} | ${String(r.foolPlayed).padStart(8)} | `
    + `${String(r.foolRevived).padStart(6)} | ${String(r.superTurn < 0 ? '-' : r.superTurn).padStart(10)} | `
    + `${String(r.superOnFool).padStart(10)} | ${String(r.otkTurn < 0 ? '未达' : r.otkTurn).padStart(12)} | `
    + `${String(r.endCap).padStart(6)} | ${String(r.turns).padStart(4)}`,
  );
}
const hit = rows.filter((r) => r.otkTurn >= 0);
const win = rows.filter((r) => r.otkTurn >= 0 && r.otkTurn <= 10);
console.log(`\n--- 汇总 ---`);
console.log(`达到 OTK 线（cap<=${OTK_CAP}）${hit.length}/${rows.length} 局`);
console.log(`【10 回合内达线】${win.length}/${rows.length} 局 —— 成功率 ${f1(100 * win.length / rows.length)}%`);
console.log(`最快到达回合 ${hit.length ? Math.min(...hit.map((r) => r.otkTurn)) : '-'}，平均 ${f1(avg(hit.map((r) => r.otkTurn)))}`);
console.log(`愚者本体 ${f1(avg(rows.map((r) => r.foolPlayed)))} 张/局，复活 ${f1(avg(rows.map((r) => r.foolRevived)))} 次/局`);
console.log(`复活空放 ${rows.reduce((s, r) => s + r.willWhiff, 0)} 次（墓地没愚者，2 费白花）`);
console.log(`传承的意志 m0/m1/m2 = ${[0, 1, 2].map((i) => f1(avg(rows.map((r) => r.willMode[i])))).join(' / ')}`);
console.log(`终局上限 ${f1(avg(rows.map((r) => r.endCap)))}`);

// 上限曲线：按我方回合号取所有局的均值，看削上限的速度形状
{
  const turns = new Set();
  for (const r of rows) for (const k of Object.keys(r.capAtTurn)) turns.add(Number(k));
  const list = [...turns].sort((a, b) => a - b);
  console.log(`\n--- 上限曲线（我方回合 → 对手上限均值） ---`);
  const cells = [];
  for (const t of list) {
    const vals = rows.map((r) => r.capAtTurn[t]).filter((v) => Number.isFinite(v));
    if (!vals.length) continue;
    cells.push(`T${t}:${avg(vals).toFixed(1)}`);
  }
  console.log(cells.join('  '));
}
