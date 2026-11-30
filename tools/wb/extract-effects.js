// 从卡面文本提取结构化效果声明。
//
// 为什么需要它：卡牌数值不是静态的（见 src/core/dynamic.js），但卡库里 904 张卡
// 只有自然语言 text，keywordValues 全是空数组。手工标注不可维护——一旦重跑
// build-cards.js 就会被覆盖；所以效果必须在构建期从文本派生出来。
//
// ⚠️ 提取纪律：只匹配**完全确定**的句式，一条规则对应一个写死的语义。
//    无法识别的卡一律不产出 effects。宁可少算也不能算错——算错的效果会让斩杀
//    判定失真（以为能斩却斩不掉，或反之），比不实现更糟，而且更难发现。
//
// 用法：
//   node tools/wb/extract-effects.js            # 只报告覆盖率，不写文件
//   node tools/wb/extract-effects.js --write    # 把 effects 写回卡库

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cardsUrl = new URL('../../data/cards/sv-cards.json', import.meta.url);

/**
 * 规则表。每条规则的 re 必须精确锚定整句，不做模糊匹配。
 *
 * 数值语义统一走 src/core/dynamic.js 的 resolveValue：
 *   { counter: 'combo' }                  计数器当前值
 *   { counter: 'spellboost', times: -1 }  计数器 × 系数
 */
const RULES = [
  {
    id: '连击_入场曲自涨攻击',
    // 屠戮破魔虫：「【入场曲】本随从+X/+0。X为自己的【连击】。」
    // 连击 = 本回合此前已打出的卡牌数，在入场曲结算时读到的就是打出前的值。
    re: /【入场曲】本随从\+X\/\+0。X为自己的【连击】。/,
    build: () => ({ onPlay: { atk: [{ counter: 'combo' }] } }),
  },
  {
    id: '魔力增幅_自身降费',
    // 「【魔力增幅时】使本卡牌的费用-1。」
    re: /【魔力增幅时】使本卡牌的费用-1。/,
    build: () => ({ cost: [{ counter: 'spellboost', times: -1, from: 'card' }] }),
  },
  {
    id: '魔力增幅_自身涨攻防',
    // 「【魔力增幅时】本随从+1/+1。」
    // 手牌中每发动一次增幅就涨一次，所以打出时已累积了「已使用法术数」那么多。
    re: /【魔力增幅时】本随从\+(\d+)\/\+(\d+)。/,
    build: (m) => ({
      onPlay: {
        atk: [{ counter: 'spellboost', times: Number(m[1]), from: 'card' }],
        hp: [{ counter: 'spellboost', times: Number(m[2]), from: 'card' }],
      },
    }),
  },
  {
    id: '魔力增幅_X起始并成长',
    // 「X起始为2。\n【魔力增幅时】使本卡牌的X+1。」——伤害法术的成长值。
    // 记在 x 上供后续结算；当前引擎不结算法术伤害，所以它暂时只用于审计。
    re: /X起始为(\d+)。\s*【魔力增幅时】使本卡牌的X\+(\d+)。/,
    build: (m) => ({ x: { base: Number(m[1]), per: { counter: 'spellboost', times: Number(m[2]), from: 'card' } } }),
  },
  // 注：审计过「本随从+N/+N」的全部触发条件后确认，环境内【入场曲】前缀下**没有**无条件固定值写法
  // （仅有的 3 张都带「若…则…」条件），而【爆能强化_N】等条件下同文案语义完全不同（得多付 PP），
  // 所以这类效果一条都不提取——按入场曲算会凭空给身材，让斩杀虚高。
  // 审计脚本见 tools/wb/probe-effects-audit.js。
  {
    id: '光环_随从入场涨身材',
    // 「自己的随从进入战场时，使其+1/+1。」—— 持续光环：源头在场期间，我方每个登场的从者都变大。
    // 影响斩杀：之后登场的随从身材比卡面数字大，按卡面算会低估。
    // 「其他」只排除光环源自身，而源头是随它入场才生效的，本来也吃不到，两种写法语义一致。
    re: /自己的(?:其他)?随从进入战场时，使其\+(\d+)\/\+(\d+)。/,
    build: (m) => ({ aura: { scope: 'board', atk: Number(m[1]), hp: Number(m[2]) } }),
  },
  {
    id: '入场曲_手牌全体增幅',
    // 「【入场曲】使自己的所有手牌发动1次魔力增幅。」
    // 真实语义是给**手牌里每张带【魔力增幅】的卡各自的计数** +N，所以走 counter 通道并
    // 标 to:'hand'（落点由动态决定，不由计数器名决定）。写成 `spellboost: N` 的老形状
    // 是全局近似，引擎已经不再消费它。
    re: /【入场曲】使自己的所有手牌发动(\d+)次魔力增幅。/,
    build: (m) => ({ onPlay: { counter: [{ name: 'spellboost', amount: Number(m[1]), to: 'hand' }] } }),
  },
  {
    id: '任务_门槛标注',
    // 【协作_20】【唤灵_4】【奥义_5】【解放奥义_10】【土之秘术】——
    // 这些是「攒够 N 才解锁」的任务门槛。**只标注存在**，额外效果（纹章、
    // 自由文本里描述的东西）仍不解析。
    //
    // implemented 跟着 GATE_MARKS 走：协作/唤灵/土之秘术/奥义/解放奥义都已进门槛表，
    // 标记后面的常规效果句会带上 gate 正常结算。字段本身仍是**只写元数据**
    // （src/ 里没有读者），留着给审计用。
    re: /【(协作|唤灵|奥义|解放奥义|土之秘术)_?(\d*)】/,
    all: true,
    build: (m) => ({
      quest: [
        {
          kind: m[1],
          need: m[2] ? Number(m[2]) : null,
          implemented: ['协作', '唤灵', '土之秘术', '奥义', '解放奥义'].includes(m[1]),
        },
      ],
    }),
  },
];

// ─────────────── 造成伤害 ───────────────
// 伤害不能放进上面的 RULES 表：它必须在**句子级**判断上下文。
// 反例：「自己的回合结束时，对对手的战场上的随机2个随从造成2点伤害。」（霸空武神·哪吒）
// 整句文本里确实有「对对手的战场上的随机N个随从造成D点伤害」，若不限上下文就会被
// 当成入场曲结算——凭空多算伤害。所以只有通过 isOnPlayClause 的句子才允许匹配。
//
// target 词表（受控，引擎只需认识这几个）：
//   enemyLeader / selfLeader / bothLeader
//   enemyFollowerAll / enemyFollowerRandom / enemyFollowerChosen
//   allFollower / otherFollowerAll / enemyAll
const DAMAGE_RULES = [
  // 顺序有意义：更具体的组合目标必须排在单目标之前。
  //
  // 「分配N点伤害」不是「每个目标各吃N点」，而是一个总量为 N 的池：按登场先后
  // 顺序逐个扣，前一个随从死亡后剩余点数继续打下一个；卡面允许打主战者时，
  // 随从全部结算完的余量才落到主战者身上（裁定见 architecture.md）。
  // 结算语义在 damage.js 的 distribute 分支，这里只标位。
  {
    id: '分配_敌方随从与主战者',
    re: /对对手的战场上的所有随从和对手的主战者分配(\d+)点伤害/,
    build: (m) => ({ to: 'enemyAll', amount: Number(m[1]), distribute: true }),
  },
  {
    id: '分配_敌方随从全部',
    re: /对对手的战场上的所有随从分配(\d+)点伤害/,
    build: (m) => ({ to: 'enemyFollowerAll', amount: Number(m[1]), distribute: true }),
  },
  {
    id: '伤害_敌方随从与主战者',
    re: /对对手的战场上的所有随从和对手的主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'enemyAll', amount: Number(m[1]) }),
  },
  {
    id: '伤害_双方主战者',
    re: /对所有主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'bothLeader', amount: Number(m[1]) }),
  },
  {
    id: '伤害_敌方随从随机N',
    re: /对对手的战场上的随机(\d+)个随从造成(\d+)点伤害/,
    build: (m) => ({ to: 'enemyFollowerRandom', count: Number(m[1]), amount: Number(m[2]) }),
  },
  {
    id: '伤害_敌方随从选择N',
    // 「选择…对其造成…」在真实规则里由玩家指定目标；本实现由引擎按启发式挑，
    // 不作为决策点（见 mock-game.js）。这会带来偏差，但比不结算更接近真实。
    re: /选择对手的战场上的(\d+)个随从，对其造成(\d+)点伤害/,
    build: (m) => ({ to: 'enemyFollowerChosen', count: Number(m[1]), amount: Number(m[2]) }),
  },
  {
    id: '伤害_敌方随从全部',
    re: /对对手的战场上的所有随从造成(\d+)点伤害/,
    build: (m) => ({ to: 'enemyFollowerAll', amount: Number(m[1]) }),
  },
  {
    id: '伤害_全场随从',
    re: /对战场上的所有随从造成(\d+)点伤害/,
    build: (m) => ({ to: 'allFollower', amount: Number(m[1]) }),
  },
  {
    id: '伤害_其他随从全部',
    re: /对战场上的其他所有随从造成(\d+)点伤害/,
    build: (m) => ({ to: 'otherFollowerAll', amount: Number(m[1]) }),
  },
  {
    id: '伤害_生命值最小的主战者',
    re: /对生命值最小的所有主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'lowestLeader', amount: Number(m[1]) }),
  },
  {
    id: '伤害_敌方主战者',
    re: /对对手的主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'enemyLeader', amount: Number(m[1]) }),
  },
  {
    id: '伤害_己方主战者',
    re: /对自己的主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'selfLeader', amount: Number(m[1]) }),
  },
];

/**
 * 这句话是不是「打出时无条件结算」？
 *
 * 三个否：条件句、模式选项、别的触发时点——都不提取。
 * 漏算只是低估，误算会让斩杀虚高，代价不对称。
 */
export function isOnPlayClause(card, sent, text, at) {
  if (/若|如果|则/.test(sent)) return false; // 条件句：条件不成立时根本不发生
  if (/^（\d+）/.test(sent)) return false; // 模式选项：属于【模式】，不是无条件入场曲
  if (/获得「/.test(sent)) return false; // 「使自己的信仰获得「…」」是给别的对象挂效果，不是立即结算

  // 落在 <sev>…</sev> 区间内的句子是【超进化时】，不是入场曲。
  // （提取器只认「打出时」，超进化要额外付费，混进来会让伤害虚高。）
  const sevOpen = text.lastIndexOf('<sev>', at);
  const sevClose = text.lastIndexOf('</sev>', at);
  if (sevOpen >= 0 && sevOpen > sevClose) return false;

  // 句首触发从句：「自己的妖精·随从进入战场时，…」「自己使用法术时，…」
  // 这类是**持续触发的效果**，不是打出即结算，提取了就等于每张卡都白送一次伤害。
  //
  // 唯一的例外是「本随从进入战场时」：它判的就是这张卡自己——打出时它必然进入战场，
  // 与【入场曲】同义，归到「打出时」不会误算。区别只在于**召唤**出来的场合
  // 入场曲不发动、这条会发动，引擎目前只在打出时结算，属于漏算（安全方向）。
  const firstClause = sent.split(/[，,]/)[0];
  const SELF_ENTER = /^(?:【入场曲】)?本随从进入战场时$/;
  const selfEnter = SELF_ENTER.test(firstClause);
  if (/时$/.test(firstClause) && !selfEnter && !/^【入场曲】/.test(sent)) return false;

  // 句首的【入场曲】之外，句内不应再有任何【…】标记。
  // 有标记就说明这句其实挂在条件或别的时点下：
  //   「【土之秘术_1】对…造成伤害」→ 要先有土之印
  //   「【爆能强化_4】…」          → 要多付 PP
  //   「【超进化时】改为…」         → 只有超进化才发生
  // 这条对法术同样必须查：法术的条件标记就写在句首。
  const rest = sent
    .replace(/^【入场曲】/, '')
    // 「获得【疾驰】」里的【…】是被授予的关键词，不是触发条件，不能当标记拒掉。
    .replace(/获得【[^】]+】/g, '')
    // 「【亡者召还_2】」同理：它写着下划线数字，但语义是效果本体（从墓地召唤），
    // 不是「要先付【爆能强化_4】」那种前置条件，也不是【土之秘术_1】那种消耗门槛。
    // 「…的拥有【谢幕曲】的自己的护符」同理：括号描述的是**被检索对象的属性**，
    // 不是触发条件。不洗掉它，「召唤与被破坏的护符同名的护符」整句会被当成
    // 「挂着【谢幕曲】门槛」而拒收。
    .replace(/拥有【[^】]+】/g, '')
    .replace(/【亡者召还_\d+】/g, '');
  if (/【[^】]+】/.test(rest)) return false;

  if (card.type === 'spell') return true; // 法术打出即结算

  // 从者/护符：必须落在最近一个【入场曲】标记之下。
  // 句子自带【入场曲】前缀时直接成立——否则「【入场曲】对…造成伤害」这类
  // 位于文本开头的句子会因为 head 为空而漏掉（rest 已确认无其他标记）。
  const marker = '【入场曲】';
  if (sent.startsWith(marker)) return true;
  if (selfEnter) return true; // 「本随从进入战场时」自成一个打出时点，不需要【入场曲】前缀

  const head = text.slice(0, at);
  const pos = head.lastIndexOf(marker);
  if (pos < 0) return false;
  // 前缀段里的方括号要按**同一口径**清洗，否则同段第二句会被前一句误伤：
  // 「【入场曲】使…获得【疾驰】。使…获得【屏障】。」里，第二句看到的前缀含
  // 「获得【疾驰】」，粗判就成了「前缀中有新时点标记」而整句丢弃。
  // 以前只在 extractGrant 里靠单句结构侥幸躲开，一旦一句里出现两个授予就漏。
  const headTail = head
    .slice(pos + marker.length)
    .replace(/获得【[^】]+】/g, '')
    .replace(/【亡者召还_\d+】/g, '');
  return !/【[^】]+】/.test(headTail);
}

/**
 * 门槛：成立与否决定后面那句话发不发动。
 *
 * 分两类，靠 `consume` 区分：
 *   - **读型**（无 consume）：只看当前状态，判定不改任何东西。奥义/协作/连击/觉醒。
 *   - **消耗型**（`consume: true`）：成立的同时要付代价——【唤灵_N】扣 N 点墓地、
 *     【土之秘术_N】扣 N 点土之印堆叠。以前这里不收录消耗型，理由是「布尔表达不了
 *     副作用」；现在 gate 对象带上 consume，判定与付款由 core/damage.js 的
 *     gatePasses + payConsumeGate 在同一次 op 结算里完成，扣款按 gate 签名去重
 *     （同一段的多个 op 只付一次），不再有白嫖或重复记账。
 *
 * 消耗不足时的语义统一为「**整句不发动**」：gate 挡掉整段 ops，不是「有多少付多少」。
 *
 * 阈值在**构建期**就物化成具体数字，规则集里不再有第二份同名表格：
 * 引擎只做 `counters[key] >= min` 这种判定，不需要认识「奥义」是什么。
 * 带数字的写法以卡面为准（【协作_20】），不带的用规则默认值。
 */
// 卡面会把门槛写成【<color=Keyword>奥义</color>】——标记本身被包进 color 里，
// 数字却可能在 color 外（【<color=Keyword>协作</color>_20】）。两种位置都要认，
// 否则 splitByGate 剥不掉标记，效果会被当成无条件结算（误算）。
const MARK_ = (name) => new RegExp(`【(?:<color[^>]*>)?${name}(?:<\\/color>)?_?(\\d*)】`);

const GATE_MARKS = [
  // 【解放奥义】必须排在【奥义】前面：两者后缀相同，顺序反了会被短的正则截走。
  {
    id: '解放奥义',
    re: MARK_('解放奥义'),
    // 默认阈值 15：奥义/解放奥义的门槛是固定的，卡面从不带数字（全库核对过）。
    // src 用 ougi（evolved + ougiSlot 合成判定），不是 counter/evolved：
    // 「使自己的所有手牌的奥义槽+1」必须只抬高【奥义】门槛、
    // 不能把「本次对战中自己的进化次数为 N 次或以上」这类条件句一起抬高。
    gate: (m) => ({ src: 'ougi', min: Number(m[1]) || 15 }),
  },
  {
    id: '奥义',
    re: MARK_('奥义'),
    gate: (m) => ({ src: 'ougi', min: Number(m[1]) || 10 }),
  },
  {
    id: '协作',
    re: MARK_('协作'),
    gate: (m) => ({ src: 'counter', key: 'collab', min: Number(m[1]) || 10 }),
  },
  {
    id: '连击',
    re: MARK_('连击'),
    gate: (m) => ({ src: 'counter', key: 'combo', min: Number(m[1]) || 2 }),
  },
  // 【觉醒】的判定是「能量点最大值」不是计数器，所以 src 不同。
  { id: '觉醒', re: MARK_('觉醒'), gate: () => ({ src: 'maxPp', min: 7 }) },
  // 消耗型门槛。卡面一律带数字（【唤灵_10】【土之秘术_1】），默认值只作兜底。
  //
  // key 用的是**引擎侧**计数器名（shadow），不是卡面字面（唤灵）——gatePasses
  // 读 player.counters[key]，两套词表在 counters 里已经对齐过。
  {
    id: '唤灵',
    re: MARK_('唤灵'),
    gate: (m) => ({ src: 'counter', key: 'shadow', min: Number(m[1]) || 1, consume: true }),
  },
  // 【土之秘术】读的是场面上的土之印堆叠总和，不是计数器，所以 src 是 earthSigil。
  // keyword 要与 rulesets/svwb.json 的 counters.earthRite.keyword 一致。
  {
    id: '土之秘术',
    re: MARK_('土之秘术'),
    gate: (m) => ({ src: 'earthSigil', keyword: '土之印', min: Number(m[1]) || 1, consume: true }),
  },
];

/**
 * 条件句（「若…，则…」）。
 *
 * 和上面的标记是同一件事：条件不成立时整条效果不发生。分开写只是因为形态不同——
 * 标记是方括号关键词，条件句是普通日文/中文句式。
 *
 * 为什么必须识别：句号切段会把条件从句和它管辖的效果句拆开，
 * 「若本随从为进化前，则…。回复自己的主战者8点生命值。」的后半句脱离了条件，
 * 就会被当成无条件回血——每回合白送 8 血，AI 的斩杀线判断直接崩掉。
 * 这是**误算**，比漏算危险得多，所以认不出的条件句一律整段丢弃（见 COND_CUT）。
 */
const COND_MARKS = [
  // 「若本随从为进化前，则…」：判源单位自己。前=未进化，后=已进化（含超进化）。
  {
    re: /^若(?:本随从)?为进化(前|后)[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'evolved', want: m[1] === '后' }),
  },
  // 「若自己的战场上有(超)进化后的随从，则…」：判行动方场面。
  {
    re: /^若自己的战场上有(超)?进化后的随从[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'boardHas', evolved: m[1] ? 'super' : 'normal' }),
  },
  // 「若为【觉醒】，则…」：与【觉醒】标记同源，判能量点上限。
  { re: /^若为【觉醒】[，,]\s*则?\s*/, gate: () => ({ src: 'maxPp', min: 7 }) },
  // 「若自己的能量点最大值为N，则…」：与上面的【觉醒】同源，N 直接写死在句子里。
  // 用 min 而不是 eq：能量点上限封顶 10，所以「为10」与「≥10」等价。
  {
    re: /^若自己的能量点最大值为(\d+)[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'maxPp', min: Number(m[1]) || 0 }),
  },
  // 「若为超进化已解禁的回合，则…」：判本回合数是否到了 ruleset 的解禁回合，
  // 先手后手不同，所以提取期只登记判据种类，真正的比较在结算期由适配器物化。
  {
    re: /^若为超进化已解禁的回合[，,]\s*则?\s*/,
    gate: () => ({ src: 'superEvolveUnlocked' }),
  },
  // 「若自己的战场上有原始费用为N或以上的随从，则…」：判行动方随从的**原始**费用。
  {
    re: /^若自己的战场上有原始费用为(\d+)或以上的随从[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'ownUnitCost', min: Number(m[1]) || 0 }),
  },
  // 「若自己的战场上有『X』，则…」：判**具名卡**在不在自己场上（随从区 + 护符区）。
  // 必须排在 boardHas 之后：那条以「进化后的随从」收尾，这条以『』里的卡名收尾，
  // 两者不会互吞，但顺序仍然按「具体到泛化」放，省得以后加泛化式被抢先。
  {
    re: /^若自己的战场上有『([^』]+)』[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'boardHasName', name: m[1] }),
  },
  // 「若战场上有其他原始费用为N的卡牌，则…」：「战场」不限归属，「其他」排除源单位自己。
  {
    re: /^若战场上有其他原始费用为(\d+)的卡牌[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'otherCardCost', eq: Number(m[1]) || 0 }),
  },
  // 「若自己的主战者的生命值大于对手的主战者的生命值，则…」：比较双方主战者。
  {
    re: /^若自己的?主战者的?生命值大于对手的?主战者的?生命值[，,]\s*则?\s*/,
    gate: () => ({ src: 'lifeGtFoe' }),
  },
  // 「若自己的主战者的生命值为N或以下，则…」（狼人族首领·契特那类「血量见底才进化」）。
  // 判源是行动方主战者当前生命值，结算期直接比大小，不需要额外状态。
  {
    re: /^若自己的?主战者的?生命值为(\d+)或以下[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'selfLifeMax', max: Number(m[1]) || 0 }),
  },
  // 「若自己的随从在自己的上一回合中攻击过主战者，则…」：判**上一回合**的进攻记录。
  // 提取期只登记判据种类；「上一回合到底有没有打过脸」由适配器在回合切换时物化到
  // PlayerState 上（与 superEvolveUnlocked 同一手法：core 保持 ruleset-free）。
  {
    re: /^若自己的?随从在自己的?上一回合[中里]攻击过主战者[，,]\s*则?\s*/,
    gate: () => ({ src: 'attackedLeaderLastTurn' }),
  },
  // 「若本次对战中进入战场的自己的其他『X』的张数为N张或以上，则…」：
  // 判源是「同名卡本局登场次数」。计数器键是 `enter:<卡名>`，由 bumpCounters 在每次
  // 打出从者**之后**累加，所以读到的值天然不含正在结算的这张牌（对应卡面的「其他」）。
  {
    re: /^若本次对战中进入战场的自己的(?:其他)?『([^』]+)』的张数为(\d+)张或以上[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'enterByName', name: m[1], min: Number(m[2]) || 1 }),
  },
  // 「若自己的战场上的护符的张数为N张或以上，则…」：判源是行动方**护符区**张数。
  // 为什么不复用 counter：护符在 player.amulets 里，进出场会让张数变化，
  // 另存一份计数器迟早与场面漂移（与 earthSigil 同一条理由）。
  // 「张数」必须原样带：少了它就会误吃「若自己的手牌中的护符的张数…」这类句子，
  // 把判源从场面换成手牌，条件松紧完全不同。
  {
    re: /^若自己的战场上的护符的张数为(\d+)张或以上[，,]\s*则?\s*/,
    gate: (m) => ({ src: 'ownAmuletCount', min: Number(m[1]) || 1 }),
  },
];

/**
 * 把一段文本按门槛标记切成「带条件的段」。
 *
 * 三条判据，缺一条就会误伤：
 *   1. 门槛必须**在句首**。【连击】有两种完全不同的用法：
 *        「【连击_3】造成3点伤害」   ← 门槛，条件不成立这条效果不发生
 *        「X为自己的【连击】」      ← X 的取值来源，标记出现在句尾
 *      只按标记出现位置切分，会把后者当门槛切走，X 的定义就丢了，
 *      整张卡的提取结果退化成空——比不提取更糟。
 *   2. 管辖范围是**该句及其后所有句**，直到下一个门槛句：一张卡写
 *      「【协作_20】使自己获得纹章。本随从进化。」时两句都受协作约束。
 *   3. 句首的【入场曲】不算标记，只是触发时点前缀，先剥掉再判门槛。
 *
 * 标记本身从文本里删掉，让各 extractor 只看到干净的句子：
 * 它们各自都带「句内不许有别的【…】标记」的守卫，标记留着就永远进不来。
 * 段内句子顺序与原文一致，所以 isOnPlayClause 的相对位置判断依旧成立。
 */
function splitByGate(text) {
  // 原文开头的第一个标记（通常是【入场曲】）。段内容会被单独交给各 extractor，
  // 而它们靠「句首是否有【入场曲】」判断该不该算入场曲——切段后前置标记落在
  // 第一段，后面的段就成了孤儿会被全部拒掉，所以给缺前缀的段补回来。
  const head = (text.match(/^\s*(【[^】]+】)/) ?? [null, ''])[1];
  const LEAD = /^(\s*(?:【入场曲】)?\s*)/;

  // 按句切分并保留句末标点，这样拼回去与原文逐字一致。
  const sentences = text.split(/(?<=[。\n])/);

  const out = [];
  let cur = { body: '', gate: null };
  // 认不出的条件句一旦出现，它管辖的后续句子就既不能算无条件、也无从判断条件，
  // 只能整段丢弃。「若自己的牌组中没有重复卡牌，则抽取2张」这类句子若被当成
  // 无条件抽 2 张，AI 会凭一张根本不存在的资源去规划——误算比漏算危险得多。
  let dead = false;

  const flush = () => {
    if (!cur.body) return;
    const body = cur.body.startsWith('【入场曲】') ? cur.body : head + cur.body;
    out.push({ body, gate: cur.gate });
  };

  for (const sentence of sentences) {
    const lead = (sentence.match(LEAD) ?? [null, ''])[1];
    const rest = sentence.slice(lead.length);

    let gate = null;
    let body = sentence;
    for (const g of GATE_MARKS) {
      const m = rest.match(new RegExp(`^${g.re.source}`));
      if (!m) continue;
      gate = g.gate(m);
      body = lead + rest.slice(m[0].length);
      break;
    }
    // 条件句与标记同构，只是形态不同。放在标记之后试：一张卡同时写标记和条件句
    // 时以标记为准（标记的语义更硬，且两者叠加的卡极罕见）。
    if (!gate) {
      for (const g of COND_MARKS) {
        const m = rest.match(g.re);
        if (!m) continue;
        gate = g.gate(m);
        body = lead + rest.slice(m[0].length);
        break;
      }
    }

    // 条件写在**句内中段**：「本随从进入战场时，若…为5张或以上，则本随从+3/+3。」
    // 句号切段把它和触发句捆成一句，条件就再也剥不掉——早期实现要么整条丢掉，
    // 要么把效果当无条件结算（后者是误算，会让斩杀虚高）。这里把它拆成两段：
    // 前半（触发句/无条件部分）自成一段，后半补回前半作前缀并挂上门。
    //
    // 为什么不直接不拆：isOnPlayClause 见到句中有「若/则」就整句拒绝，
    // 而「本随从进入战场时」又必须留在句首才能被认成打出时点。两段正好各取所需。
    if (!gate) {
      const inner = rest.match(/^([^。]{1,40}?[，,])\s*(若[\s\S]*)$/);
      if (inner) {
        let innerGate = null;
        let effect = '';
        for (const g of COND_MARKS) {
          const cm = inner[2].match(g.re);
          if (!cm) continue;
          innerGate = g.gate(cm);
          effect = inner[2].slice(cm[0].length);
          break;
        }
        flush();
        if (!innerGate) {
          // 认不出的句内条件：与句首条件同样处理，整段丢弃。
          cur = { body: '', gate: null };
          dead = true;
        } else {
          out.push({ body: lead + inner[1], gate: null });
          cur = { body: lead + inner[1] + effect, gate: innerGate };
          dead = false;
        }
        continue;
      }
    }

    // 换了门槛就另起一段；没有门槛的句子并入当前段（保持原有条件继承）。
    // 空行（文本用 \n\n 分段）与 <hr>/<sev> 是段落边界：条件从句的管辖到此为止，
    // 之后的句子属于新的一段，不该跟着一起丢弃。
    if (!sentence.trim() || /<hr>|<sev>/.test(sentence)) dead = false;

    if (gate) {
      flush();
      cur = { body, gate };
      dead = false;
    } else if (!dead && /^\s*(?:【入场曲】)?\s*(?:若|如果)/.test(sentence)) {
      // 认不出的条件句：本段到此为止，后面的句子全部丢弃，直到下一个可识别的门槛。
      flush();
      cur = { body: '', gate: null };
      dead = true;
    } else if (!dead) {
      cur.body += body;
    }
  }
  flush();
  return out.length ? out : [{ body: text, gate: null }];
}

/** 给一段提取结果里的每个 op 挂上门槛。已带 gate 的不覆盖（更靠近的标记优先）。 */
function tagGate(piece, gate) {
  for (const list of Object.values(piece)) {
    if (!Array.isArray(list)) continue;
    for (const op of list) {
      if (op && typeof op === 'object' && !op.gate) op.gate = gate;
    }
  }
}

// X 的数值来源白名单。卡面写「造成X点伤害」时，X 常常在下一句才定义// （「X为本随从的攻击力。」），而且定义千奇百怪（创造物种类数、消失的张数、
// 抽取的卡牌费用…）。这里只认能落到引擎已有数据的两种，其余一律放弃——
// 猜错 X 等于凭空放大伤害，比不提取危险得多。
const X_SPECS = [
  { id: 'X=本随从攻击力', re: /X为本随从的攻击力/, spec: { ref: 'selfAttack' } },
  { id: 'X=连击', re: /X为自己的【连击】/, spec: { counter: 'combo', times: 1 } },
  // 以下四类是「场面直接读得到」的来源，结算那一刻求值即可，无须任何历史状态。
  { id: 'X=本卡牌费用', re: /X为本卡牌的费用/, spec: { ref: 'selfCost' } },
  { id: 'X=自己战场随从数', re: /X为自己的战场上的随从的张数/, spec: { ref: 'selfBoardCount' } },
  // 「其他卡牌」= 随从 + 护符 - 自己。与上一条的区别是**护符也算**、且排除自己，
  // 所以是两个 ref：折成 selfBoardCount 会漏掉护符的张数（破坏的继承者·阿克西娅）。
  { id: 'X=自己战场其他卡牌数', re: /X为自己的战场上的其他卡牌(?:的)?张数/, spec: { ref: 'selfOtherCardCount' } },
  { id: 'X=战场随从总数', re: /X为战场上的随从的张数/, spec: { ref: 'boardCount' } },
  {
    id: 'X=双方随从数之差',
    re: /X为「?对手的战场上的随从数减去自己的战场上的随从数」?/,
    spec: { ref: 'boardDiff' },
  },
  { id: 'X=自己手牌中护符数', re: /X为自己的手牌中的护符的张数/, spec: { ref: 'handAmuletCount' } },
  // 「原始费用为5或以上的随从的张数」：阈值是句式里的数字，不能写死进 ref ——
  // 同一句式在别的卡上可能是 3 或 7。所以带 build，从捕获组取阈值。
  {
    id: 'X=自己战场高费随从数',
    re: /X为自己的战场上的原始费用为(\d+)或以上的随从的张数/,
    build: (m) => ({ ref: 'selfFollowerHighCostCount', minCost: Number(m[1]) }),
  },
];

/**
 * 找出这段文本里 X 的定义；找不唯一就不认。
 *
 * 同一张卡出现两个不同的 X 定义时，「造成X点伤害」到底指哪个无法从文本判定，
 * 所以要求 `X为` 在整段里只出现一次。
 */
function findXSpec(text) {
  const defs = (text.match(/X为/g) ?? []).length;
  if (defs !== 1) return null;
  // 静态 spec 直接返回；带 build 的从捕获组里取参数（阈值之类的数字）。
  for (const s of X_SPECS) {
    const m = text.match(s.re);
    if (m) return s.build ? s.build(m) : s.spec;
  }
  return null;
}

// X 版本的伤害句式：只覆盖「目标形态与静态规则完全一致、只把数值换成 X」的几种。
// 目标词表仍然受控，不因为数值是动态的就放宽目标判定。
const DAMAGE_X_RULES = [
  // X 版分配：同样是一个池，只是总量由 X 决定。
  {
    id: '分配X_敌方随从与主战者',
    re: /对对手的战场上的所有随从和对手的主战者分配X点伤害/,
    build: () => ({ to: 'enemyAll', distribute: true }),
  },
  {
    id: '分配X_敌方随从全部',
    re: /对对手的战场上的所有随从分配X点伤害/,
    build: () => ({ to: 'enemyFollowerAll', distribute: true }),
  },
  // 不加 ^$ 锚定：句首常挂着【超进化时】【入场曲】这类时点标记，
  // 锚定会让带标记的那一句（也就是第一句）永远匹配不上。
  { id: '伤害X_敌方主战者', re: /对对手的主战者造成X点伤害/, build: () => ({ to: 'enemyLeader' }) },
  { id: '伤害X_敌方随从全部', re: /对对手的战场上的所有随从造成X点伤害/, build: () => ({ to: 'enemyFollowerAll' }) },
  // 「战场上的所有随从」不分敌我（日珥咆哮）：连自己的一起打，这是它的实际代价。
  { id: '伤害X_全场随从', re: /对战场上的所有随从造成X点伤害/, build: () => ({ to: 'allFollower' }) },
  {
    id: '伤害X_敌方随从选择N',
    re: /选择对手的战场上的(\d+)个随从，对其造成X点伤害/,
    build: (m) => ({ to: 'enemyFollowerChosen', count: Number(m[1]) }),
  },
  {
    id: '伤害X_敌方随从随机N',
    re: /对对手的战场上的随机(\d+)个随从造成X点伤害/,
    build: (m) => ({ to: 'enemyFollowerRandom', count: Number(m[1]) }),
  },
];

function matchDamageX(sent, xSpec) {
  for (const rule of DAMAGE_X_RULES) {
    const m = sent.match(rule.re);
    if (m) return { ...rule.build(m), amountSpec: xSpec };
  }
  return null;
}

/** 句子级扫描全部伤害句式。返回 op 片段数组，交给 core 的 expandEffects 归一化。 */
function extractDamage(card, text, xSpec = null) {
  const out = [];

  // 含 <ridx=> 的卡是「从以下能力中随机发动 N 个」的选项组：
  // 每个分支只有一定概率发生，期望伤害不等于任一分支，整体不提取。
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 动态数值优先：静态规则的 (\d+) 匹配不到「造成X点伤害」，不会重复命中。
    if (xSpec) {
      const xHit = matchDamageX(sent, xSpec);
      if (xHit) {
        out.push(xHit);
        continue;
      }
    }

    for (const rule of DAMAGE_RULES) {
      const m = sent.match(rule.re);
      if (!m) continue;
      out.push(rule.build(m));
      break; // 一句只归一条规则，避免同一句被两种解释重复计费
    }
  }
  return out;
}

/**
 * 句子级扫描「召唤N个『X』」，把名字换成内联身材。
 *
 * 为什么内联而不是留名字：引擎的两个结算点（adapter/mock-game.js、core/legality.js）
 * 都不持有卡库。构建期查一次、把 atk/life/keywords 写进 effects，运行时零依赖，
 * 这是本项目一贯的「构建期派生」做法（见本文件头部）。
 *
 * 只认规整句式：召唤必须带『』或「」名字。160 张卡 / 170 处全部能对上卡库（探针实测），
 * 其余「随机从牌组召唤」「召唤复制随从」「召唤对应数量」等变体一律留给后续，
 * 因为它们的身材依赖对局状态，内联不了。
 */
function extractSummon(card, text, byName) {
  const out = [];

  // <ridx=> 是「随机发动 N 个」的选项组，每个分支只有一定概率发生，不提取。
  if (/<ridx=/.test(text)) return out;
  if (!byName) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 「召唤1个与本随从同名的随从」= 召唤本卡自身（驱逐死神）。
    // 名字不用查库：身材就在 card 上，内联即可。
    if (/与本随从同名的随从|与本从者同名的从者/.test(sent)) {
      const selfCount = sent.match(/召唤(\d+)个/);
      const count = selfCount ? Number(selfCount[1]) : 1;
      const selfLife = Number(card.life);
      if (Number.isFinite(count) && count > 0 && Number.isFinite(selfLife) && selfLife > 0) {
        out.push({
          cardId: String(card.id),
          name: card.name,
          attack: Number(card.atk) || 0,
          health: selfLife,
          count,
          keywords: Array.isArray(card.keywords) ? [...card.keywords] : [],
        });
        continue;
      }
    }

    // 「召唤N个本随从的复制随从」：复制体按**卡面**数值内联，不抄场上被加过的身材
    // ——复制是对卡牌本身的复制，不是对当前状态的快照。
    // 带条件的那句（「若本随从的费用不为3，则召唤2个…」）本轮不认：
    // 「若…则…」没有对应的 gate 通道，硬提取会在费用正好为 3 时白召唤 2 只。
    if (!/若/.test(sent) && !/，则/.test(sent)) {
      const copy = sent.match(/召唤(\d+)个本随从的复制随从/);
      if (copy) {
        const count = Number(copy[1]);
        const copyLife = Number(card.life);
        if (Number.isFinite(count) && count > 0 && Number.isFinite(copyLife) && copyLife > 0) {
          out.push({
            cardId: String(card.id),
            name: card.name,
            attack: Number(card.atk) || 0,
            health: copyLife,
            count,
            keywords: Array.isArray(card.keywords) ? [...card.keywords] : [],
          });
          continue;
        }
      }
    }

    // 一句里可能有多个召唤（「召唤1个A、1个B和1个C」），必须 matchAll。
    // 正则每次新建：带 g 的共享正则会被 lastIndex 污染。
    //
    // 「召唤1个『X』，使其获得【疾驰】」里的「其」就是召唤出来的那只，
    // 关键词属于衍生物本身，必须并入 summon。漏掉它会让「惨烈的剑王」
    // 这类打脸核心卡少算一整轮伤害。
    const granted = sent.match(/使其获得【([^】]+)】/);
    // 「使其+1/+0」把身材修正内联到衍生物身上。只认紧贴「使其」的形态：
    // 句子别处出现的 +N/+N（门槛、自身增益）绝不能被挪到衍生物身上。
    // 一次召唤多只时「其」指全部，所以对每只都生效。
    const bump = sent.match(/使其([+-]\d+)\/([+-]\d+)/);
    // 「召唤1张『X』」与「召唤1个『X』」同义，量词按目标卡的实际类型选（护符用「张」）。
    // 句子里混着两种量词时 matchAll 一并吃下。
    for (const m of sent.matchAll(/召唤(\d+)[个张][『「]([^』」]+)[』」]/g)) {
      const count = Number(m[1]);
      if (!Number.isFinite(count) || count <= 0) continue;

      const target = byName.get(m[2].trim());
      if (!target) continue;
      // 随从上场，护符进护符区（带【吟唱_N】倒计数）。法术衍生物跳过——不猜。
      if (target.type !== 'minion' && target.type !== 'amulet') continue;

      if (target.type === 'amulet') {
        // 护符没有身材，只有倒计数与谢幕曲；后者由 cardId 查库在结算期取，
        // 所以这里只要把 countdown 内联进来。
        const cdv = Number(target.effects?.countdown);
        out.push({
          cardId: String(target.id),
          name: target.name,
          count,
          type: 'amulet',
          ...(Number.isFinite(cdv) && cdv > 0 ? { countdown: cdv } : {}),
        });
        continue;
      }

      const life = Number(target.life);
      if (!Number.isFinite(life) || life <= 0) continue;

      const keywords = Array.isArray(target.keywords) ? [...target.keywords] : [];
      if (granted && !keywords.includes(granted[1])) keywords.push(granted[1]);

      out.push({
        cardId: String(target.id),
        name: target.name,
        attack: (Number(target.atk) || 0) + (bump ? Number(bump[1]) : 0),
        health: life + (bump ? Number(bump[2]) : 0),
        count,
        keywords,
      });
    }
  }
  return out;
}

/**
 * 提取「从自己的牌组随机召唤」。
 *
 * 与 extractSummon 的根本区别：目标不是具名卡，而是「符合筛选条件的一堆卡」，
 * 构建期**无法**内联身材——牌组内容属于对局状态。
 * 所以这里只把筛选条件写进 effects，由**持有牌库的**结算方（adapter 的 ctx.piles）抽取。
 *
 * 只认规整句式：
 *   「召唤随机N个/种自己的牌组中费用为X或以下的(职业·)随从」
 * 其中「种」= 同名只取一次（distinct），「个」= 允许重复。
 *
 * 不认的（保持不结算，属有意低估）：
 *   · 「与本次对战中被破坏的…同名」——需要墓地内容，不是牌组
 *   · 「自己牌组中费用最高的随从」等非阈值筛选
 *   · 目标为护符/法术的（引擎只支持随从上场）
 */
function extractSummonDeck(card, text) {
  const out = [];
  // <ridx=> 的选项组里有「召唤1个『神圣猎鹰』」，那是具名召唤，走 extractSummon；
  // 这里的整段跳过只影响本函数，不影响彼处。
  if (!text) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 「自己的牌组中」是硬要求：没有它就无法确定抽取来源（「对手的牌组」=复制，不召唤）。
    for (const m of sent.matchAll(
      /召唤随机(\d+)(个|种)自己的牌组中费用为(\d+)或以下的(?:([^，,。·]+?)·)?随从/g,
    )) {
      const count = Number(m[1]);
      const maxCost = Number(m[3]);
      if (!Number.isFinite(count) || count <= 0) continue;
      if (!Number.isFinite(maxCost) || maxCost < 0) continue;
      const entry = { count, maxCost, distinct: m[2] === '种' };
      // 职业限定（「主教·随从」）原样带走，结算期用卡库的 cls 比对。
      if (m[4]) entry.cls = m[4].trim();
      // 「使其超进化」的「其」紧贴召唤句时，指的就是刚召唤出来的那只。
      if (/使其超进化/.test(sent)) entry.evolve = 'super';
      out.push(entry);
    }
  }
  return out;
}

/**
 * 提取「变身」。
 *
 * 官方中文句式：「选择战场上的1张卡牌，使其变身为『X』」。
 * 目标写成 `boardCardChosen`：变身的对象**不分敌我**（「战场上的1张卡牌」），
 * 到底打哪一边由动作的 `targetZone` 决定，提取器不替玩家定。
 *
 * 变身后的身材/关键词同样在构建期内联（与 extractSummon 同一套纪律）：
 * 引擎两个结算点都不持有卡库，查一次写成常量，运行时零依赖。
 *
 * 只收「选择/指定 … 变身」的形态：卡面里还有「随机变身为」，那是系统决定，
 * 建模成玩家选择等于凭空多一次选择权。
 * 「变身成对手牌组中随机1张卡牌的复制」这类依赖牌组内容的句子同样是不可内联的，
 * 它的名字不是字面量，`变身为『X』` 匹配不上，自然被漏掉——这是对的。
 */
function extractTransform(card, text, byName) {
  const out = [];
  if (/<ridx=/.test(text)) return out;
  if (!byName) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;
    if (!/选择|指定/.test(sent)) continue;
    // 变身目标必须在**战场**上。菲亚是「选择自己的手牌中的1张人偶·随从，使其变身为
    // 『屠戮人偶』」——手牌里的卡根本不在战场上，当成 boardCardChosen 会去打场上的卡，
    // 这是算错而不是漏算。牌组/墓地的同类句式一并拒掉。
    if (/手牌|牌组|卡组|墓地/.test(sent)) continue;

    const m = sent.match(/变身(?:为|成)\s*[『「]([^』」]+)[』」]/);
    if (!m) continue;

    const target = byName.get(m[1].trim());
    if (!target) continue;
    // 引擎只支持随从形态。变身为法术/护符不建模——不猜。
    if (target.type !== 'minion') continue;

    const life = Number(target.life);
    if (!Number.isFinite(life) || life <= 0) continue;

    out.push({
      to: 'boardCardChosen',
      cardId: String(target.id),
      name: target.name,
      attack: Number(target.atk) || 0,
      health: life,
      keywords: Array.isArray(target.keywords) ? [...target.keywords] : [],
    });
  }
  return out;
}

/**
 * 提取「使自己的所有手牌发动N次魔力增幅」→ 计数器加值。
 *
 * 真实语义是每张手牌各自的增幅计数 +N，所以产出 to:'hand' 的 counter op，
 * 由结算方（core/damage.js）逐张加到带【魔力增幅】的手牌上。
 */
/**
 * 提取「使自己的战场上的土之印+N」→ 土之印堆叠加值。
 *
 * 语义（用户裁决）：土之印住在护符上，+N 是给**已有的**土之印护符加 N 层堆叠，
 * 不是额外铺 N 张——一张土之印护符无论 stack 多少都只占 1 格场地。
 * 场上没有土之印护符时是无操作（卡面不会无中生有），这条判断在结算期由
 * core/dynamic.js 的 addEarthSigil 做，提取期只看数字。
 *
 * 该卡面句式全库只有一种写法（「使自己的战场上的土之印+4」），所以不认别的变体。
 */
function extractEarthSigil(card, text) {
  const out = [];
  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const m = sent.match(/土之印\s*[+＋]\s*(\d+)/);
    if (!m) continue;
    const delta = Number(m[1]);
    if (Number.isFinite(delta) && delta > 0) out.push({ delta });
  }
  return out;
}

function extractCounter(card, text) {
  const out = [];
  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const m = sent.match(/使自己的所有手牌发动(\d+)次魔力增幅/);
    if (!m) continue;
    const amount = Number(m[1]);
    if (Number.isFinite(amount) && amount > 0) out.push({ op: 'counter', name: 'spellboost', amount, to: 'hand' });
  }
  return out;
}

/**
 * 提取「破坏 / 消灭」。
 *
 * 官方中文是两段式：「选择对手的战场上的1个随从，破坏该随从」。
 * 只收能落到「谁 + 几个」的形态；带费用/攻击力门槛、带 X、带否定的一律跳过——
 * 破坏是最容易把「不可能的解场」写成可能的一类效果，宁可漏。
 */
function extractDestroy(card, text, xSpec = null) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;
    // 否定：「不会被能力破坏」不是破坏效果。
    if (/不会|无法|不能/.test(sent)) continue;

    // 动态张数：「随机X个随从」。与伤害同一条纪律——提取期只记来源，
    // 结算期由 damage.js 求值；求不出来就是 0 个，不会凭空多破坏。
    if (xSpec) {
      const rndX = sent.match(/破坏(对手|自己)的战场上的随机X个随从/);
      if (rndX) {
        out.push({
          to: rndX[1] === '对手' ? 'enemyFollowerRandom' : 'selfFollowerRandom',
          countSpec: xSpec,
        });
        continue;
      }
    }

    const twoStep = sent.match(/选择(对手|自己)的战场上的(\d+)个随从，破坏(?:该随从|这些随从)/);
    if (twoStep) {
      const count = Number(twoStep[2]);
      if (Number.isFinite(count) && count > 0) {
        out.push({
          to: twoStep[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
          count,
        });
      }
      continue;
    }

    // 「选择…使其消失」：与破坏同一套清场流程，只是给单位打 vanished 标记，
    // 由 settleDeaths / simLastWords 分流成「不进墓地、不发动谢幕曲」。
    // 卡面写「1张卡牌」——护符不在 board 上，这里只会命中随从，属漏算方向。
    const vanish = sent.match(/选择(对手|自己)的战场上的(\d+)张卡牌，使其消失/);
    if (vanish) {
      const count = Number(vanish[2]);
      if (Number.isFinite(count) && count > 0) {
        out.push({
          to: vanish[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
          count,
          via: 'vanish',
        });
      }
      continue;
    }

    // 监听器式两段：「对手的随从进入战场时，破坏该随从和本卡牌。」
    // 这里已经没有前置的「选择…」句（那种走上面的 twoStep），所以「该随从」
    // 唯一可能指的就是**入场者**；「本卡牌」是监听者/打出者自己。
    const entrantKill = sent.match(/破坏该随从(?:和(本卡牌|这张卡牌|本护符))?/);
    if (entrantKill) {
      out.push({ to: 'entrant', count: 1 });
      if (entrantKill[1]) out.push({ to: 'selfCard', count: 1 });
      continue;
    }

    const random = sent.match(/破坏(对手|自己)的战场上的随机(\d+)个随从/);
    if (random) {
      const count = Number(random[2]);
      if (Number.isFinite(count) && count > 0) {
        out.push({
          to: random[1] === '对手' ? 'enemyFollowerRandom' : 'selfFollowerRandom',
          count,
        });
      }
    }

    // 「破坏自己的战场上的其他所有卡牌」：卡面写「卡牌」，护符也算，
    // 单独一个 target 词（selfOtherCardAll），不能折成 selfFollowerAll。
    // 句子里带「其他」时排除本卡自己，由结算期用 selfUnit 判断。
    if (/破坏自己的战场上的其他所有卡牌/.test(sent)) {
      out.push({ to: 'selfOtherCardAll' });
    }
  }
  return out;
}

/**
 * 提取「返回手牌」（bounce）。
 *
 * 与破坏/消失是**三种不同的离场**：破坏进墓地并发动【谢幕曲】，消失什么都不发动，
 * 回手既不进墓地也不发动谢幕曲——只把卡还给拥有者的手牌。折成 destroy 会让
 * 对手白拿一次死亡计数（「本局被破坏的随从数」类效果直接算多），还要误触发谢幕曲。
 *
 * 句式只收**目标与落点都写死**的两种：
 *   选择对手的战场上的N个随从，使其返回手牌。      → enemyFollowerChosen
 *   选择自己/对手的战场上的N个其他随从，使其返回手牌。→ selfFollowerChosen + excludeSelf
 * 「选择自己的战场上的1张卡牌，使其返回手牌」刻意**不收**：卡面写的是「卡牌」，
 * 含护符，而护符在 amulets 数组里、与 board 是两个数组，chosenTarget 索引会有两义。
 * 收进来就会把护符当成随从、弹走一张并不存在的目标——宁可少算。
 *
 * 与 extractDestroy 一样逐句扫、过 isOnPlayClause，所以入场曲/超进化时/谢幕曲/
 * 启动四个时点自动共用这一条；非入场曲时点由 cutPhase 加【…】前缀，正则不受影响。
 */
function extractBounce(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;
    // 否定句（「不会返回手牌」）不是效果。
    if (/不会|无法|不能/.test(sent)) continue;
    // 「返回手牌」只认这一种动词短语；「返回牌组」等其它落点由别的 op 负责。
    const m = sent.match(
      /选择(对手|自己)的战场上的(\d+)个(其他)?(?:(?:\p{Script=Han}+)·)?随从，使其返回手牌/u,
    );
    if (!m) continue;
    const count = Number(m[2]);
    if (!Number.isFinite(count) || count <= 0) continue;
    const entry = {
      to: m[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
      count,
    };
    // 「其他随从」排除正在结算的本卡自己——由结算期用 selfUnit 判，
    // 提取期只记下这个限定，别把「其他」当成修饰语丢掉。
    if (m[3]) entry.excludeSelf = true;
    out.push(entry);
  }
  return out;
}

/**
 * 提取身材增减（+X/+Y、-X/-Y）。
 *
 * 只收「目标 + 数字都写在句子里」的形态：指定单体、全体、其他全体。
 * 手牌 buff、随机、带筛选条件的（攻击力最大）、以及 <ridx=> 的分支一律跳过。
 * 「若为【觉醒】，则改为+3/+3」里的「改为」是替换而非追加，含这种句子的整卡跳过。
 */
function extractBuff(card, text, xSpec = null, byName = null) {
  const out = [];
  if (/<ridx=/.test(text)) return out;
  if (/改为/.test(text)) return out; // 条件替换，静态取哪一边都是错的

  // 数字允许带符号；全角加号/减号在 toSigned 里归一。
  const N = '[+＋－-]?\\d+';
  // 官方中文两种句式，且都不在句首（前面常挂【入场曲】）：
  //   两段式  选择对手的战场上的2个其他随从，使其+3/+3
  //   直接式  使对手的战场上的所有随从-0/-9 ／ 使自己的战场上的其他所有随从+1/+1
  const RE_TWO_STEP = new RegExp(`选择(对手|自己)的战场上的(\\d+)个(其他)?(?:(\\p{Script=Han}+)·)?随从，使其(${N})/(${N})`, 'u');
  const RE_DIRECT = new RegExp(
    `使(对手|自己)的战场上的(其他)?(?:所有)?(?:(\\p{Script=Han}+)·)?随从(${N})/(${N})`,
    'u',
  );

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const trimmed = raw.trim();
    const sent = trimmed.replace(/<nobr>|<\/nobr>/g, '');
    const at = trimmed ? text.indexOf(trimmed, offset) : -1;
    if (at >= 0) offset = at + trimmed.length;
    if (!sent || at < 0) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 动态形态一：「本随从+X/+X」（脚踩天穹的倒吊人：X 为连击）。
    if (xSpec && /本随从\+X\/\+X/.test(sent)) {
      out.push({ to: 'selfUnit', deltaAttackSpec: xSpec, deltaHealthSpec: xSpec, count: 1 });
      continue;
    }

    // 动态形态二：「使其+0/-X」这类只有一侧带 X 的（操量的安纳提玛：-0/-X）。
    if (xSpec) {
      const mixed = sent.match(/选择(对手|自己)的战场上的(\d+)个(其他)?随从，使其([+＋－-]?\d+)\/([+＋－-]?X)/);
      if (mixed) {
        const count = Number(mixed[2]);
        const rawAtk = toSigned(mixed[4]);
        if (Number.isFinite(count) && count > 0) {
          const healthSpec = mixed[5].startsWith('-') || mixed[5].startsWith('－') ? { ...xSpec, negate: true } : xSpec;
          out.push({
            to: mixed[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
            deltaAttack: rawAtk,
            deltaHealthSpec: healthSpec,
            count,
          });
          continue;
        }
      }
    }

    // 「本随从+4/+4」：目标就是这张卡自己。
    const self = sent.match(new RegExp(`本随从(${N})/(${N})`));
    if (self) {
      const deltaAttack = toSigned(self[1]);
      const deltaHealth = toSigned(self[2]);
      if (deltaAttack || deltaHealth) out.push({ to: 'selfUnit', deltaAttack, deltaHealth, count: 1 });
      continue;
    }

    const two = sent.match(RE_TWO_STEP);
    if (two) {
      const deltaAttack = toSigned(two[5]);
      const deltaHealth = toSigned(two[6]);
      if (!deltaAttack && !deltaHealth) continue;
      const count = Number(two[2]);
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({
        to: two[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
        deltaAttack,
        deltaHealth,
        count,
        ...(two[4] ? { cls: two[4] } : {}),
      });
      continue;
    }

    const dir = sent.match(RE_DIRECT);
    if (dir) {
      const deltaAttack = toSigned(dir[4]);
      const deltaHealth = toSigned(dir[5]);
      if (!deltaAttack && !deltaHealth) continue;
      const isOther = Boolean(dir[2]);
      let to;
      if (dir[1] === '对手') to = 'enemyFollowerAll';
      else to = isOther ? 'otherSelfFollowerAll' : 'selfFollowerAll';
      out.push({ to, deltaAttack, deltaHealth, count: 1, ...(dir[3] ? { cls: dir[3] } : {}) });
      continue;
    }

    // 具名随机单个：「使自己的战场上的随机1个『双轮夜行·吟雪&夕月』+1/+0」。
    // 这句**不写「随从」**，所以必须回查卡库确认那张卡确实是随从：
    // 少了这一步，一个护符名也会被当成身材增益目标，在目标池里当然找不到，
    // 于是静默变成空操作——漏算还看不出原因。
    // 对手侧刻意不支持：BUFF_TARGETS 只有 selfFollowerRandom，
    // 与其为一个句式临时加词表外目标，不如整句丢弃（漏算优于算错）。
    const namedRandom = byName
      ? sent.match(new RegExp(`使(对手|自己)的战场上的随机(\\d+)个[『「]([^』」]+)[』」](${N})/(${N})`, 'u'))
      : null;
    if (namedRandom) {
      const target = byName.get(namedRandom[3].trim());
      const count = Number(namedRandom[2]);
      const deltaAttack = toSigned(namedRandom[4]);
      const deltaHealth = toSigned(namedRandom[5]);
      if (
        namedRandom[1] === '自己' &&
        target?.type === 'minion' &&
        Number.isFinite(count) && count > 0 &&
        (deltaAttack || deltaHealth)
      ) {
        out.push({
          to: 'selfFollowerRandom',
          deltaAttack,
          deltaHealth,
          count,
          where: { name: target.name },
        });
      }
    }
  }
  return out;
}

/**
 * 卡面限定词 → op 字段。
 *
 * 卡面把「目标范围」和「目标种类」写在同一句里：
 *   「使自己的战场上的所有妖精·随从获得【毁灭】」   ← 部族
 *   「使自己的战场上的其他所有皇家护卫·随从获得【屏障】」 ← 职业（卡面别名）
 *   「选择自己的战场上的1个式神·随从，使其获得【疾驰】」  ← 部族 + 指定
 * 以前这几种整句被 `/·随从/` 一刀切拒收，于是「带限定的授予」全军覆没。
 *
 * 现在分成两条互不重叠的通道：
 *   职业 → `op.cls`（core/damage.js 用 clsPrefixMatch 做前缀双向匹配，
 *          所以卡面写「皇家护卫」而卡库写「皇家」也能对上，不必维护别名表）；
 *   部族 → `op.where.tribe`（单位上的 tribe 是**数组**，结算期用包含判定）。
 * 认不出来的词返回 null，调用方整句丢弃——宁可少贴，不可乱贴。
 */
const CLS_WORDS = new Set(['精灵', '皇家', '皇家护卫', '巫师', '龙', '梦魇', '主教', '复仇者']);

/**
 * 卡库里实际出现过的部族名。
 *
 * 刻意在运行时从卡库收集而不是手抄一份白名单：部族是卡数据的属性，
 * 新卡包会带来新部族，手抄的表一定会过期，而过期的表会把新部族的句子
 * 悄悄判成「认不出的限定词」——退化成漏算，且没人会发现。
 * 由 extractAll() 播种；单独调用提取器（探针）时也能工作，只是首次为空集。
 */
let TRIBE_NAMES = null;
function seedTribeNames(cards) {
  const s = new Set();
  for (const c of cards ?? []) {
    for (const t of Array.isArray(c.tribe) ? c.tribe : []) if (t) s.add(String(t));
  }
  TRIBE_NAMES = s;
  return s;
}

function qualifierOf(word) {
  const w = String(word ?? '').trim();
  if (!w) return {};
  // 职业优先：若某个部族名恰好与职业同名，按职业解释（卡面「X·随从」里的 X
  // 在官方卡面上永远是职业或部族二者之一，同名时职业写法更常见）。
  if (CLS_WORDS.has(w)) return { cls: w };
  if (TRIBE_NAMES && TRIBE_NAMES.has(w)) return { where: { tribe: w } };
  return null;
}

/**
 * 提取「使X的战场上的所有随从的攻击力变为N」。
 *
 * 赋值不是增减：原攻击力 5 的随从会被**降到** 4，所以不能折成 buff 的
 * deltaAttack（那是相对值，永远只能加）。
 *
 * 只认全场形态，且归属必须明写（「对手的」/「自己的」）。单体形态
 * （「选择1个随从，使其攻击力变为N」）要选目标，猜一个比不认更容易算错——
 * 把对手的攻击力集体压低会让评分系统高估这次交换。
 * 数值只收字面整数：「变为X」「变为与其攻击力相同」都不认。
 */
function extractSetAttack(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  const RE = /使(对手|自己)的战场上的所有随从的攻击力变为(\d+)/;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!/攻击力变为/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const m = sent.match(RE);
    if (!m) continue;
    const attack = Number(m[2]);
    if (!Number.isFinite(attack) || attack < 0) continue;
    out.push({ to: m[1] === '对手' ? 'enemyFollowerAll' : 'selfFollowerAll', attack });
  }
  return out;
}

/**
 * 提取关键词授予（获得【疾驰】/【守护】/…）。
 *
 * 只收「目标写在句子里」的形态：本随从、指定、全体，三者都可带限定词
 * （`妖精·随从` / `皇家护卫·随从`，见 qualifierOf）。
 * 跳过：召唤物的（「召唤1个『X』，使其获得【Y】」属于那张衍生物的入场属性，
 * 归 summon 管）、以及条件/模式分支。
 */
function extractGrant(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  const KW = '【([^】]+)】';
  // 限定词：最多 8 个不含标点/书名号/方括号/间隔号的字符再加一个间隔号。
  // 「妖精·随从」「皇家护卫·随从」「式神·随从」「巨像·随从」都在这个范围内。
  const QUA = '([^，。『』【】·]{1,8})·';
  const RE_SELF = new RegExp(`本随从[^，。]*?获得${KW}`);
  const RE_CHOSEN = new RegExp(`选择(对手|自己)的战场上的(\\d+)个(其他)?(?:${QUA})?随从，使其获得${KW}`);
  const RE_ALL = new RegExp(`使(对手|自己)的战场上的(其他)?(?:所有)?(?:${QUA})?随从[^，。]*?获得${KW}`);
  // 具名全体：「使自己的战场上的所有『霸道之金龙』获得【疾驰】」。
  // 具名不给 where 之外的余地：卡名精确相等，绝不前缀匹配
  // （「霸道之金龙」与「霸道之银龙」共享前缀，模糊匹配会两只都贴）。
  const RE_NAMED = new RegExp(`使(对手|自己)的战场上的(?:所有)?『([^』]+)』获得${KW}`);

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const at = text.indexOf(trimmed, offset);
    if (at >= 0) offset = at + trimmed.length;
    if (at < 0 || !/获得【/.test(trimmed)) continue;
    if (!isOnPlayClause(card, trimmed, text, at)) continue;

    const self = trimmed.match(RE_SELF);
    if (self) {
      out.push({ to: 'selfUnit', keyword: self[1], count: 1 });
      continue;
    }

    const chosen = trimmed.match(RE_CHOSEN);
    if (chosen) {
      const count = Number(chosen[2]);
      if (!Number.isFinite(count) || count <= 0) continue;
      // 限定词认不出就整句丢弃：给「随便一个随从」贴疾驰会把斩杀算穿。
      const q = qualifierOf(chosen[4]);
      if (!q) continue;
      out.push({
        to: chosen[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen',
        keyword: chosen[5],
        count,
        ...q,
      });
      continue;
    }

    const named = trimmed.match(RE_NAMED);
    if (named) {
      const nm = String(named[2]).trim();
      if (!nm) continue;
      out.push({
        to: named[1] === '对手' ? 'enemyFollowerAll' : 'selfFollowerAll',
        keyword: named[3],
        count: 1,
        where: { name: nm },
      });
      continue;
    }

    const all = trimmed.match(RE_ALL);
    if (all) {
      const q = qualifierOf(all[3]);
      if (!q) continue;
      const isOther = Boolean(all[2]);
      let to;
      if (all[1] === '对手') to = 'enemyFollowerAll';
      else to = isOther ? 'otherSelfFollowerAll' : 'selfFollowerAll';
      out.push({ to, keyword: all[4], count: 1, ...q });
    }
  }
  return out;
}

/**
 * 提取「（对手的回合结束前，）使其获得「无法攻击随从或主战者」」。
 *
 * 为什么不并进 extractGrant：那里只认【方括号】关键词，且目标写在同一句里
 * （「选择…，使其获得【X】」）。这里的关键词是**书名号**，目标还不在本句——它承接
 * 前一句「选择对手的战场上的1个随从」的「其」。没有前一句就没有目标，所以整段必须
 * 同时出现「选择对手的战场上的」，否则宁可弃权：凭空落一个禁攻比漏掉更糟。
 *
 * 时限「对手的回合结束前」原样透传成 until，结算方据此记临时标记（到期时机由引擎判）。
 */
function extractCannotAttack(sent, whole = '') {
  const out = [];
  const RE = /对手的回合结束前，使其获得「无法攻击随从或主战者」/;
  if (!RE.test(sent)) return out;
  // 目标由**前一句**承接：整段文本里，「选择对手的战场上的」必须出现在这句之前。
  // 门槛切分后本段已经不含前一句，所以只能对着完整文本回溯位置——限定「之前」
  // 是为了不让谢幕曲等别的段落里出现的同一句话蹭到入场曲的选择。
  const at = whole.indexOf(sent.trim());
  if (at < 0) return out;
  if (!/选择对手的战场上的/.test(whole.slice(0, at))) return out;
  out.push({
    to: 'enemyFollowerChosen',
    keyword: '无法攻击随从或主战者',
    count: 1,
    until: 'opponentTurnEnd',
  });
  return out;
}

/**
 * 提取「消失」。消失不看血量、不吃伤害减免，是比破坏更硬的解场。
 *
 * 只收目标明确的两种句式：
 *   「选择对手的战场上的N个随从，使其消失」 → 指定
 *   「使对手的战场上的随机N个随从消失」     → 随机
 * 跳过「N张卡牌」（可能指向护符，引擎只认随从）与带「生命值为N或以下」筛选的形态。
 */
function extractVanish(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  const RE_CHOSEN = /选择(对手|自己)的战场上的(\d+)个随从，使其消失/;
  const RE_RANDOM = /使(对手|自己)的战场上的随机(\d+)个随从消失/;

  // 全场形态：目标不需要选，词表本身就确定了范围，所以不适用「宁可漏」的保守策略。
  //
  // 带血量上限的全场形态（「使对手的战场上的所有生命值为3或以下的随从消失」，
  // 铁拳神父 10062110）也在这里：范围仍是「全场」，只是加了一道池筛。
  // 筛选条件走 op.where.maxHealth，由 core/damage.js 的 filterPool 在结算期判，
  // 与「随机N个生命值≤X的随从」那种既要筛池又要抽签的形态不同——后者对抽签
  // 结果敏感，仍然不认。血量门槛必须排在无门槛的同类规则**之前**，
  // 否则「所有随从消失」会先把带门槛的句子匹配走。
  const HP_ALL = /使(对手|自己)的战场上的所有生命值为(\d+)或以下的随从消失/;
  const ALL_FORMATS = [
    { re: /使战场上的其他所有随从消失/, to: 'otherFollowerAll' },
    { re: /使战场上的所有随从消失/, to: 'allFollower' },
    { re: HP_ALL, kind: 'follower', maxHealth: 2 },
    { re: /使(对手|自己)的战场上的所有随从消失/, kind: 'follower' },
    { re: /使战场上的所有护符消失/, to: 'allAmulet' },
    { re: /使(对手|自己)的战场上的所有护符消失/, kind: 'amulet' },
  ];

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/消失/.test(sent)) continue;
    // 带血量/费用门槛的是条件解，静态取「随便一个」会凭空造出不该有的解场。
    // 唯一的例外是上面 HP_ALL 那条全场形态——它的门槛能精确落进 where。
    if (/生命值为|攻击力为|费用为/.test(sent) && !HP_ALL.test(sent)) continue;
    // 纹章没有建模，带纹章的句子整条跳过，别把它当成随从清场。
    if (/纹章/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const chosen = sent.match(RE_CHOSEN);
    if (chosen) {
      const count = Number(chosen[2]);
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({ to: chosen[1] === '对手' ? 'enemyFollowerChosen' : 'selfFollowerChosen', count });
      continue;
    }

    const random = sent.match(RE_RANDOM);
    if (random) {
      const count = Number(random[2]);
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({ to: random[1] === '对手' ? 'enemyFollowerRandom' : 'selfFollowerRandom', count });
      continue;
    }

    // 「使对手的战场上的所有与其同名的随从消失」：同名的基准是**本源自己**
    // （打出/超进化的那张卡），不是某个具名卡，所以名字不写进数据——
    // 结算期由 damage.js 用 selfUnit.name 比。
    // 只认「对手的」那一侧：己方那半需要排除本源，词表里没有这一支，宁可不算。
    if (/使对手的战场上的所有与其同名的随从消失/.test(sent)) {
      out.push({ to: 'enemyFollowerSameName' });
      continue;
    }

    let matched = false;
    for (const f of ALL_FORMATS) {
      const m = sent.match(f.re);
      if (!m) continue;
      const foeSide = m[1] === '对手';
      const to =
        f.to ??
        (f.kind === 'amulet' ? (foeSide ? 'enemyAmuletAll' : 'selfAmuletAll') : foeSide ? 'enemyFollowerAll' : 'selfFollowerAll');
      // 血量门槛在第 2 个捕获组（第 1 个是「对手|自己」）。读不到就当作没这道门槛——
      // 那会把「生命值≤3」变成「全场」，属于放大，所以宁可整条不认。
      const op = { to };
      if (f.maxHealth) {
        const hp = Number(m[2]);
        if (!Number.isFinite(hp) || hp <= 0) break;
        op.where = { maxHealth: hp };
      }
      out.push(op);
      matched = true;
      break;
    }
    if (matched) continue;
  }
  return out;
}

/**
 * 提取「资源回复 / 扩张」。
 *
 * 四类句式，语义各不相同，全都收：
 *   使自己的能量点最大值+N  → maxPp（ramp，抬整局上限，当回合立刻多 N 点可用 PP）
 *   回复自己N点能量点        → pp（只补余额）
 *   回复自己N点超进化点      → sep
 *   回复自己N点进化点        → ep
 * 只收「使…最大值+N」的扩张形态；「若能量点最大值为10，则…」这类是条件，不是动作，跳过。
 */
function extractRestore(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!/能量点|进化点/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 先匹配 ramp：它含「能量点」字样，不能落到下面的「回复…能量点」规则里。
    const ramp = sent.match(/使自己的能量点最大值\+(\d+)/);
    if (ramp) {
      const amount = Number(ramp[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ what: 'maxPp', amount });
      continue;
    }

    const sep = sent.match(/回复自己(\d+)点超进化点/);
    if (sep) {
      const amount = Number(sep[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ what: 'sep', amount });
      continue;
    }

    const pp = sent.match(/回复自己(\d+)点能量点/);
    if (pp) {
      const amount = Number(pp[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ what: 'pp', amount });
      continue;
    }

    const ep = sent.match(/回复自己(\d+)点进化点/);
    if (ep) {
      const amount = Number(ep[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ what: 'ep', amount });
    }
  }
  return out;
}

/**
 * 提取「本随从进化。」
 *
 * 天梯里 36 张卡 / 116 套次带这个句式，是「进化」之外最大的一块免费收益。
 * 它比「使其进化」好提取的地方在于**对象唯一**：要进化的就是刚打出的这一张，
 * 不需要目标选择，所以能留下确定的 op。反过来「使其进化」「该随从和本随从进化」
 * 要么对象不明、要么一次进化多个，一律不提取——不认识的写法比漏掉更贵。
 *
 * 只认独立成句的「本随从进化」：条件句（「若X为2或以上，则本随从进化」）由
 * isOnPlayClause 的 /若|如果|则/ 守卫拒掉，门槛句（「【土之秘术_1】本随从进化」）
 * 由「句中还有别的【…】」守卫拒掉——这两类都需要对局状态才能判定，当前不收。
 */
function extractSelfEvolve(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    // 超进化写法单独认（「本随从超进化」），普通写法是「本随从进化」。
    // 前者不能按普通进化的数值结算，认不出就整句跳过。
    if (/^(?:【入场曲】)?本随从超进化$/.test(sent)) {
      if (!isOnPlayClause(card, sent, text, at)) continue;
      out.push({ times: 1, mode: 'super' });
      continue;
    }
    const m = sent.match(/^(?:【入场曲】)?本随从进化$/);
    if (m) {
      if (!isOnPlayClause(card, sent, text, at)) continue;
      out.push({ times: 1, mode: 'normal' });
      continue;
    }
    // 「选择自己的战场上的 1 个 (进化前的)(其他)(X·) 随从，使其(超)进化」。
    // 目标由玩家在**自己**的战场上挑，所以不能像上面两支那样落到「本随从」。
    // 三个限定词各进各的通道（结算见 core/damage.js 的 selfEvolveChosenPool）：
    //   进化前的 → unevolvedOnly    其他 → excludeSelf    X·随从 → where.nameIncludes = X
    // 数量只认「1 个 / 1 张」：结算期只作用于单个目标，认成 2 会静默少算一个进化。
    // 句尾**不锚定**：同一句后面还可能挂着「，使其+3/+3」（10032110），那一段由 buff 提取。
    const picked = sent.match(
      /^(?:【[^】]{1,12}】)?选择自己的战场上的(?:1张|1个)(.{0,12}?)随从，使其(超)?进化(?:[，,。]|$)/,
    );
    if (picked) {
      if (!isOnPlayClause(card, sent, text, at)) continue;
      const entry = { times: 1, mode: picked[2] ? 'super' : 'normal', to: 'selfFollowerChosen' };
      let sel = String(picked[1] ?? '').trim();
      // 限定词的顺序不固定（卡面写「进化前的其他随从」），所以循环剥而不是按位置切。
      for (let guard = 0; guard < 3 && sel; guard += 1) {
        if (sel.startsWith('进化前的')) {
          entry.unevolvedOnly = true;
          sel = sel.slice('进化前的'.length);
          continue;
        }
        if (sel.startsWith('其他')) {
          entry.excludeSelf = true;
          sel = sel.slice('其他'.length);
          continue;
        }
        break;
      }
      sel = sel.replace(/·$/, '').trim();
      if (sel) {
        // 剥完只剩「X·随从」这一种限定才收。其余修饰（「费用5以下的」等）认不出来就
        // 整句跳过——把它当成系列名去筛池子，会挑出卡面并不允许进化的单位来。
        // 判据：系列名是**名字里的一段**，读起来像卡名，不会带数字，也不带「的」
        // 这种从句式的定语（一旦带，后面接的是条件而不是名字）。
        if (!/^[^，,。·\d]{1,8}$/.test(sel)) continue;
        if (/的|费用|攻击力|生命值|以下|以上|进化/.test(sel)) continue;
        entry.where = { nameIncludes: sel };
      }
      out.push(entry);
      continue;
    }
  }
  return out;
}

/**
 * 提取「本护符的倒计数±N」。
 *
 * 【吟唱_N】的倒计数在持有者自己的回合开始时自动 -1（mock-game.js 的 tickCountdowns），
 * 但卡面另有**手动**改倒计数的写法，最常见的就是启动护符的第二句：
 *   「【启动】本护符的倒计数-1。」（加速收掉一张吟唱护符）
 *   「【启动】本护符的倒计数-X。X为自己的纹章数。」（X 要结算期才知道）
 * 这类句子的主体是**本护符自己**，与触发时点无关：句子落在哪个时点数组里，
 * 就在那个时点生效。所以这里只认主体，时点交给 gatedOps 的调用方。
 *
 * 三类别的主语一律不在这里认（各有各的承载者，硬塞进本护符会改错对象）：
 *   自己的『纹章：X』的倒计数±N     → 纹章区（emblemCountdown）
 *   自己的所有纹章的倒计数+N        → 纹章区（emblemCountdown, scope:all）
 *   自己的战场上的(随机1张|所有)『X』的倒计数±N → 场上具名护符
 *
 * X 的取值也只认「X为自己的纹章数」这一种确定写法；其余「X为…」留给 findXSpec 的
 * 体系，认不出就整句跳过——倒计数减错格数等于白送一个回合的吟唱，比漏掉更贵。
 */
function extractAmuletCountdown(body) {
  const out = [];
  const text = String(body ?? '');
  if (!text) return out;

  // X 的形态先判：`-X。X为自己的纹章数。`（两句，中间可能夹换行）。
  const mx = text.match(/本护符的倒计数\s*([+\-−])\s*X\s*[。，,]?\s*X为自己的纹章数/);
  if (mx) {
    out.push({ delta: mx[1] === '+' ? 1 : -1, times: { ref: 'emblemCount' } });
    return out;
  }

  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    if (!sent) continue;
    // 允许句首带一个时点/费用标记（「费用1【启动】本护符的倒计数-1」兜底）。
    const m = sent
      .replace(/^(?:费用\s*\d+\s*)?【[^】]*】/, '')
      .trim()
      .match(/^本护符的倒计数\s*([+\-−])\s*(\d+)$/);
    if (!m) continue;
    const n = Number(m[2]);
    if (!Number.isFinite(n) || n <= 0) continue;
    out.push({ delta: m[1] === '+' ? n : -n });
  }
  return out;
}

/**
 * 提取「自己的『纹章：X』的倒计数±N」与「自己的所有纹章的倒计数+N」。
 *
 * 与 extractAmuletCountdown 是**两条**通道：那条改本卡自己的吟唱倒计数（护符区），
 * 这条改纹章区里某个纹章的倒计数。承载者不同 → 结算语义不同（纹章归零是"时间到"，
 * 不进 selfDeaths；护符归零是被破坏，要触发【谢幕曲】），所以 op 也分开。
 *
 * 只认两个完全确定的主语形态：
 *   使/使自己的『纹章：X』的倒计数±N     → { name: X, delta }
 *   使/使自己的所有纹章的倒计数±N        → { scope: 'all', delta }
 * 其余（「自己的战场上的随机1张『X』的倒计数±N」等）主语不是纹章区，整句跳过。
 *
 * 时点由调用方给：句子落在哪个时点数组里，就在那个时点生效。
 */
function extractEmblemCountdown(body) {
  const out = [];
  const text = String(body ?? '');
  if (!text) return out;

  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim().replace(/^(?:费用\s*\d+\s*)?【[^】]*】/, '').trim();
    if (!sent) continue;

    // 具名：「使自己的『纹章：X』的倒计数-1」
    const named = sent.match(/^使?自己的『纹章：([^』]+)』的倒计数\s*([+\-−])\s*(\d+)$/);
    if (named) {
      const n = Number(named[3]);
      if (!Number.isFinite(n) || n <= 0) continue;
      out.push({ name: named[1].trim(), delta: named[2] === '+' ? n : -n });
      continue;
    }

    // 全体：「使自己的所有纹章的倒计数+1」
    const all = sent.match(/^使?自己的所有纹章的倒计数\s*([+\-−])\s*(\d+)$/);
    if (all) {
      const n = Number(all[2]);
      if (!Number.isFinite(n) || n <= 0) continue;
      out.push({ scope: 'all', delta: all[1] === '+' ? n : -n });
    }
  }
  return out;
}

/**
 * 提取「舍弃手牌」。
 *
 * 只收「选择自己的N张手牌，舍弃该手牌/这些手牌」这个形态，记张数不记具体卡：
 * 手牌内容对 AI 是部分可见的（对手只看得到张数），把具体哪张写死等于用全知信息。
 *
 * 注意区分两件不同的事：
 *   「舍弃」= 主动丢弃，不触发谢幕曲（谢幕曲只认「被破坏」）；
 *   「本卡牌被舍弃时」是**别的**卡的监听器，属于监听器机制，不在这里处理。
 */
function extractDiscard(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/舍弃/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;
    // 「选择对手的…舍弃」是让对手弃牌，与自己的手牌无关，交给别的规则。
    if (/对手的/.test(sent)) continue;

    const m = sent.match(/选择自己的(\d+)张手牌[，,]舍弃/);
    if (!m) continue;
    const count = Number(m[1]);
    if (Number.isFinite(count) && count > 0) out.push({ count, from: 'selfHand' });
  }
  return out;
}

/**
 * 提取「抽卡」。
 *
 * 全部只收**筛选条件无歧义**的句式，共五条：
 *   1. 抽取N张卡牌                              → { count }
 *   2. 抽取N种费用为M的法术                      → { count, type, costEq, distinct }
 *   3. 抽取N张费用为M或以下的法术                → { count, type, maxCost }
 *   4. 抽取N张费用为M的法术                      → { count, type, costEq }
 *   5. 抽取N张法术                              → { count, type }
 *
 * 两条语义容易写错的细节：
 *   · 「N种」是**不同卡名**的 N 张（distinct），不是 N 张；
 *   · 「费用为M」是**等值**（costEq），「费用为M或以下」才是上限（maxCost）。
 *
 * 一律跳过：带职业限定的（皇家护卫·随从）、带关键词限定的（拥有【K】的超越者·随从）、
 * 变量费用的（费用为X的随从）、「费用为M或以上」（没有 minCost 通道）、
 * 对手抽牌（不是自己的收益，且本引擎的 draw 通道只结算自己——写成自己抽就是白送一张）。
 *
 * 「抽取所有『X』」是**具名检索**，走的仍是本通道但语义不同：不是摸牌库顶 N 张，
 * 而是把牌库里同名的卡全部取出（`all:true` + `name`，结算见 core/draw.js）。
 * 后缀「，使其获得【K】」指的是**这批抽到的卡**，所以关键词并进同一条 op
 * （`handKeyword`）——单开一个「给手牌加关键词」的 op 会连带加强此前就已在手的同名卡，
 * 那是多算。
 */
const DRAW_TYPE_WORDS = { 法术: 'spell', 随从: 'minion', 护符: 'amulet' };

function extractDraw(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/抽取(?:\d+[张种]|所有)/.test(sent)) continue;
    // 对手抽牌：句子里只要出现「对手」就不是自己的收益（「对手抽取1张卡牌」）。
    // 「抽牌时」这类监听句也带「抽取」，但它们没有「抽取N张」的目标形态，走不到这里。
    if (/对手/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    // 「抽取所有『X』，使其获得【K】」：具名全取 + 抽到的这批卡获得关键词。
    // 关键词不在这里白名单校验：结算期 grantsFor 会把它交给 ruleset.grantsOf，
    // 认不出就映射成空（decisionOnly 关键词自然落空），与场上 grant 同一套纪律。
    const allNamed = sent.match(/抽取所有『([^』]+)』(?:，使其获得【([^】]+)】)?/);
    if (allNamed) {
      const name = allNamed[1];
      const kw = allNamed[2];
      out.push({ count: 1, all: true, name, ...(kw ? { handKeyword: kw } : {}) });
      continue;
    }

    const plain = sent.match(/抽取(\d+)张卡牌/);
    if (plain) {
      const count = Number(plain[1]);
      if (Number.isFinite(count) && count > 0) out.push({ count });
      continue;
    }

    const typed = (m) => DRAW_TYPE_WORDS[m[3]];
    const distinct = sent.match(/抽取(\d+)种费用为(\d+)的(法术|随从|护符)/);
    if (distinct && typed(distinct)) {
      const count = Number(distinct[1]);
      const cost = Number(distinct[2]);
      if (count > 0 && Number.isFinite(cost)) {
        out.push({ count, type: typed(distinct), costEq: cost, distinct: true });
      }
      continue;
    }
    const capped = sent.match(/抽取(\d+)张费用为(\d+)或以下的(法术|随从|护符)/);
    if (capped && typed(capped)) {
      const count = Number(capped[1]);
      const cost = Number(capped[2]);
      if (count > 0 && Number.isFinite(cost)) out.push({ count, type: typed(capped), maxCost: cost });
      continue;
    }
    const costed = sent.match(/抽取(\d+)张费用为(\d+)的(法术|随从|护符)/);
    if (costed && typed(costed)) {
      const count = Number(costed[1]);
      const cost = Number(costed[2]);
      if (count > 0 && Number.isFinite(cost)) out.push({ count, type: typed(costed), costEq: cost });
      continue;
    }
    const byType = sent.match(/抽取(\d+)张(法术|随从|护符)/);
    if (byType) {
      const count = Number(byType[1]);
      if (count > 0) out.push({ count, type: DRAW_TYPE_WORDS[byType[2]] });
      continue;
    }
  }
  return out;
}

/**
 * 提取「将 N 张『X』加入手牌」。
 *
 * 与「抽取」本质不同：抽卡从牌库随机取，具体是哪张不可知，只能记张数；
 * 而「加入手牌」是**具名卡**，构建期就能查表把费用/类型/身材内联进来。
 * 这类检索在天梯卡组里极密（精灵的『妖精』、梦魇的『蝙蝠』、复仇者的创造物），
 * 少了它，决策层完全看不到「下一张能打什么」，检索牌会被当成 1 张废牌。
 *
 * 条件句、概率分支、给对手加牌一律跳过 —— 这些内联了就是把不确定写成确定。
 */
function extractToHand(card, text, byName) {
  const out = [];
  if (/<ridx=/.test(text)) return out;
  if (!byName) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/加入手牌/.test(sent)) continue;
    if (/对手的手牌/.test(sent)) continue;
    // isOnPlayClause 已拒掉「若/如果/则」的条件句，这里不再重复判断。
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const pushNamed = (n, name) => {
      const count = Number(n);
      if (!Number.isFinite(count) || count <= 0) return;

      const target = byName.get(String(name).trim());
      if (!target) return;
      if (!['minion', 'spell', 'amulet'].includes(target.type)) return;

      const isMinion = target.type === 'minion';
      out.push({
        cardId: String(target.id),
        name: target.name,
        type: target.type,
        cost: Number(target.cost) || 0,
        // 非随从不带身材：法术/护符留在手里时没有攻击力与生命的语义。
        attack: isMinion ? Number(target.atk) || 0 : 0,
        health: isMinion ? Number(target.life) || 1 : 0,
        keywords: Array.isArray(target.keywords) ? [...target.keywords] : [],
        count,
      });
    };

    // 并联具名：「将1张『怨灵』和1张『蝙蝠』加入手牌」——两个检索共用一个落点。
    // 单独成一条规则，而不是把下面的正则放宽成 `+`：放宽后两个「将…」之间
    // 的关系就完全交给卡面自由书写，一旦混进「若/则」「或」这类分支，
    // 就会把不确定写成确定（两张都进手牌），直接虚高后续可用资源。
    const pair = /将(\d+)张[『「]([^』」]+)[』」]\s*(?:和|与|以及)\s*将?(\d+)张[『「]([^』」]+)[』」]加入手牌/.exec(sent);
    if (pair) {
      pushNamed(pair[1], pair[2]);
      pushNamed(pair[3], pair[4]);
      continue;
    }

    for (const m of sent.matchAll(/将(\d+)张[『「]([^』」]+)[』」]加入手牌/g)) {
      pushNamed(m[1], m[2]);
    }
  }
  return out;
}

/**
 * 提取「将 N 张『X』加入牌组」。
 *
 * 与「加入手牌」同一个形态，只是落点是牌库：牌库张数是公开信息，塞进去的又是具名卡，
 * 所以构建期同样能内联（结算期只需把卡库条目塞进 pile）。
 *
 * 对决策的影响体现在两处：牌库变厚会推后疲劳，而且「抽到这张」的概率变了。
 * 不做的话这两件事都看不见。
 */
function extractDeckAdd(card, text, byName) {
  const out = [];
  if (/<ridx=/.test(text)) return out;
  if (!byName) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/加入牌组/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    for (const m of sent.matchAll(/将(\d+)张[『「]([^』」]+)[』」]加入牌组/g)) {
      const count = Number(m[1]);
      if (!Number.isFinite(count) || count <= 0) continue;

      const target = byName.get(m[2].trim());
      if (!target) continue;
      if (!['minion', 'spell', 'amulet'].includes(target.type)) continue;

      const isMinion = target.type === 'minion';
      out.push({
        cardId: String(target.id),
        name: target.name,
        type: target.type,
        cost: Number(target.cost) || 0,
        attack: isMinion ? Number(target.atk) || 0 : 0,
        health: isMinion ? Number(target.life) || 1 : 0,
        keywords: Array.isArray(target.keywords) ? [...target.keywords] : [],
        count,
      });
    }
  }
  return out;
}

/**
 * 提取「【亡者召还_N】」：从自己的墓地召唤 1 个费用为 N 的随从。
 *
 * 目标不是具名卡——姓名取决于本局谁死过，构建期无从内联，所以只记费用与次数，
 * 结算期由持死亡名册的一方（adapter）抽取。浅模拟没有名册，忽略这类 op（漏算，安全）。
 *
 * 三种写法都要认：
 *   「发动【亡者召还_4】」
 *   「发动【亡者召还_2】和【亡者召还_1】」  ← 第二个标记前面没有「发动」
 *   「发动3次【亡者召还_2】」                ← 「N次」只修饰紧跟其后的那一个标记
 * 所以按标记逐个扫描，再回头看紧邻的前缀里有没有「发动N次」，而不是按「发动」切句。
 */
/**
 * 「召唤随机N种/张与本次对战中被破坏的…自己的护符同名的护符」。
 *
 * 读的不是具名卡，也不是随从名册——是**护符名册**（ctx.destroyedAmulets），
 * 所以构建期只能记下筛选条件，结算期由持名册的一方抽取（effects.summonAmuletByRoster）。
 *
 * 只认两种写法，且都要求「自己的」：
 *   - 费用上限型：「原始费用为2或以下的拥有【谢幕曲】的自己的护符」
 *   - 费用最大型：「原始费用最大的自己的护符」
 * 「拥有【X】」只接受【谢幕曲】：名册里钉的是 lastWords 布尔值，
 * 其余关键词要回查卡库，多一个分支就多一份可能算错的地方。
 * 「对手的护符」一律丢弃——引擎只有自己的护符名册，
 * 写成随机取自己的就是**凭空多给**，方向比漏算危险得多。
 */
function extractSummonAmuletByRoster(card, text, when = '打出时') {
  const out = [];
  if (/<ridx=/.test(text)) return out;
  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/同名的护符/.test(sent)) continue;
    // 「打出时」这条路的 body 是**整卡正文**，【谢幕曲】/【超进化时】段里的句子
    // 一样在里面；不查这一关，米维的谢幕曲会被当成入场曲，白召一个护符。
    if (when === '打出时' && !isOnPlayClause(card, sent, text, at)) continue;

    // 费用上限型。分组：1=随机N 2=费用上限 3=关键词（可缺） 4=各M张（可缺）
    const limited = /召唤随机(\d+)(?:种|张)与本次对战中被破坏的[『「]?原始费用为(\d+)或以下的(?:拥有【([^】]+)】的)?自己的护符[』」]?同名的护符(?:各(\d+)张)?/u.exec(
      sent,
    );
    if (limited) {
      const pickCount = Number(limited[1]);
      const costMax = Number(limited[2]);
      const keyword = limited[3] ?? '';
      const count = limited[4] ? Number(limited[4]) : 1;
      if (keyword && keyword !== '谢幕曲') continue;
      if (!Number.isFinite(pickCount) || pickCount <= 0) continue;
      if (!Number.isFinite(costMax) || costMax < 0) continue;
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({ pickCount, count, costMax, ...(keyword ? { keyword } : {}) });
      continue;
    }

    // 费用最大型：「原始费用最大的」= 先取本次被破坏的护符里费用最高的那一档，
    // 再在其中随机取（多个同费用时才是「随机」）。这个语义与 costMax 不同：
    // costMax 是「不超过」，留空会被当成「不限」而随机到任意护符，是**误算**。
    const maxed = /召唤随机(\d+)(?:种|张)与本次对战中被破坏的原始费用最大的自己的护符同名的护符(?:各(\d+)张)?/u.exec(
      sent,
    );
    if (maxed) {
      const pickCount = Number(maxed[1]);
      const count = maxed[2] ? Number(maxed[2]) : 1;
      if (!Number.isFinite(pickCount) || pickCount <= 0) continue;
      if (!Number.isFinite(count) || count <= 0) continue;
      out.push({ pickCount, count, pickMode: 'maxCost' });
    }
  }
  return out;
}

function extractUndeadReturn(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out; // 分支型（随机/模式）留给上层，不当无条件结算
  const merged = new Map();

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/亡者召还/.test(sent)) continue;
    // 路由守卫必须查：<sev> 段里的「【超进化时】发动2次【亡者召还_1】」若被当成
    // 入场曲结算，凯尔贝洛斯一打出就白召两个，是**误算**而不是漏算。
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const re = /【亡者召还_(\d+)】/g;
    let m = re.exec(sent);
    while (m) {
      const cost = Number(m[1]);
      if (Number.isFinite(cost) && cost >= 0) {
        const before = sent.slice(Math.max(0, m.index - 12), m.index);
        const times = /发动(\d+)次$/.exec(before);
        const count = times ? Number(times[1]) : 1;
        if (Number.isFinite(count) && count > 0) {
          // 同一费用重复出现（「_2」写两次）就合并次数：墓地里的候选是同一个池子。
          merged.set(cost, (merged.get(cost) ?? 0) + count);
        }
      }
      m = re.exec(sent);
    }
  }
  for (const [cost, count] of merged) out.push({ cost, count, kind: 'follower' });
  return out;
}

/**
 *
 * 目标不是具名卡，而是**本局死亡名册**里的一条——构建期无从内联姓名，
 * 所以只记数量与种族限定，结算期由持名册的一方（adapter）抽取。
 * 浅模拟没有名册，直接忽略这类 op（漏算，安全方向）。
 */
function extractFromDestroyed(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0) continue;
    if (!/被破坏的自己的/.test(sent) || !/同名的卡牌/.test(sent)) continue;
    if (!/加入手牌/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const m = /将随机(\d+)张与本次对战中被破坏的自己的(?:([^\s·・]{1,4})[·・])?随从同名的卡牌/.exec(sent);
    if (!m) continue;
    const count = Number(m[1]);
    if (!Number.isFinite(count) || count <= 0) continue;

    out.push({ count, ...(m[2] ? { tribe: m[2] } : {}), kind: 'follower' });
  }
  return out;
}

/**
 * 提取「回复生命」。
 *
 * 官方中文是「回复自己的主战者5点生命值」——动词和目标之间隔着「自己的主战者」，
 * 所以不能写成「回复\d+点」。带 X、条件【觉醒】、模式分支的一律跳过。
 */
function extractHeal(card, text) {
  const out = [];
  if (/<ridx=/.test(text)) return out;

  const RE_LEADER = /回复(?:自己的|对手的)?主战者(\d+)点生命值/;
  const RE_UNIT = /本随从回复(\d+)点生命值/;

  let offset = 0;
  for (const raw of text.split(/[。\n]/)) {
    const sent = raw.trim();
    const at = sent ? text.indexOf(sent, offset) : -1;
    if (at >= 0) offset = at + sent.length;
    if (!sent || at < 0 || !/回复/.test(sent)) continue;
    // X 回复量算不出来；「对手的主战者回血」也不是我们自己的收益。
    if (/X点生命值/.test(sent) || /对手的主战者/.test(sent)) continue;
    if (!isOnPlayClause(card, sent, text, at)) continue;

    const leader = sent.match(RE_LEADER);
    if (leader) {
      const amount = Number(leader[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ to: 'selfLeader', amount });
      continue;
    }

    const unit = sent.match(RE_UNIT);
    if (unit) {
      const amount = Number(unit[1]);
      if (Number.isFinite(amount) && amount > 0) out.push({ to: 'selfUnit', amount });
    }
  }
  return out;
}

/** 「+2」「-0」「−1」→ 带符号整数。全角减号也要认。 */
function toSigned(s) {
  const t = String(s).replace(/[＋+]/g, '+').replace(/[－−]/g, '-');
  const n = Number(t);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 这个【…】块是不是**效果本体**的一部分，而不是新的触发时点？
 *
 * 两个已知例外：
 *   「获得【疾驰】」  —— 括号里的关键词是被授予的对象
 *   「【亡者召还_2】」 —— 括号里是效果本身（从墓地召唤），只是借用了【…_N】的写法
 * 把它们当段落终止符，正文会被截在这里，整条效果消失。
 */
function isBodyMark(tail, index) {
  if (tail.slice(Math.max(0, index - 2), index) === '获得') return true;
  // 「…的拥有【谢幕曲】的自己的护符」：这里的括号**描述被检索对象的属性**，
  // 既不是时点标记也不是门槛。不认它，cutPhase 会在「拥有」处切段，
  // 整句被截成「召唤随机1张…原始费用为2或以下的拥有」——
  // 「召唤与被破坏的护符同名的护符」就永远提不出来。
  if (tail.slice(Math.max(0, index - 2), index) === '拥有') return true;
  return tail.startsWith('【亡者召还_', index);
}

/**
 * 找下一个**真正的**段落终止标记（【…_N】或 <sev>）的位置，没有则 -1。
 * isBodyMark 认定的「效果本体括号」不算终止符。
 */
function markStop(tail) {
  const re = /【[^】]*_\d+】|<sev>/g;
  let m;
  while ((m = re.exec(tail))) {
    if (isBodyMark(tail, m.index)) continue;
    return m.index;
  }
  return -1;
}

/**
 * 截出【攻击时】段的正文：从标记之后到下一个**功能性**标记为止。
 *
 * 「获得【屏障】」里的括号是被授予的关键词，不是新触发时点，不能当终止符——
 * 否则「【攻击时】本随从获得【屏障】」会被截成空串。
 */
function attackBody(tail) {
  const re = /【|<sev>/g;
  let m;
  while ((m = re.exec(tail))) {
    if (m[0] === '【' && isBodyMark(tail, m.index)) continue;
    return tail.slice(0, m.index);
  }
  return tail;
}

/**
 * 截出一个触发时点段的正文：从标记之后到下一个**功能性**标记为止。
 *
 * 「获得【疾驰】」里的括号是被授予的关键词，不是新时点标记，不能当终止符——
 * 否则「【超进化时】本随从获得【疾驰】」会被截成「本随从获得」。
 * soft=true 时只在空行处断行（段内允许折行），用于 <sev> 这类可跨行的区间。
 */
/** tail 的 i 处是不是一个门槛标记（【土之秘术_N】/【唤灵_N】/【奥义】…）。 */
function isGateMarkAt(tail, i) {
  const rest = tail.slice(i);
  return GATE_MARKS.some((m) => m.re.exec(rest)?.index === 0);
}

function cutPhase(tail, soft = false) {
  const re = soft ? /【|<sev>|<hr>|\n\s*\n/g : /【|<sev>|<hr>|\n/g;
  let m;
  while ((m = re.exec(tail))) {
    if (m[0] === '【' && isBodyMark(tail, m.index)) continue;
    // 【谢幕曲】【土之秘术_2】召唤1个…：门槛标记紧跟时点标记，它就是这段正文的
    // 开头，不是段落边界。停在这里会切出空串，整句连同门槛一起被丢掉。
    // 跳过它继续找真正的边界，gate 便留在 body 里交给 splitByGate（近者优先）。
    if (m[0] === '【' && !tail.slice(0, m.index).trim() && isGateMarkAt(tail, m.index)) continue;
    return tail.slice(0, m.index);
  }
  return tail;
}

// 攻击时的三类句式。目标词表刻意收得很窄：
//   attackTarget —— 交战对手，由结算方传入（这次攻击打的是谁，不是猜的）
//   自己的随从全体 + 自己主战者 —— 卡面明写，没有选择空间
//   本随从获得【X】 —— 整句就是这一件事
// 【交战时】允许的目标：交战对手、对手主战者、以及无目标的 op（to 缺失 → null）。
const CLASH_TARGET_OK = new Set(['attackTarget', 'enemyLeader', null]);

const ATTACK_DAMAGE_RULES = [
  { id: '攻击时_交战对手伤害', re: /对交战对手造成(\d+)点伤害/, build: (m) => ({ to: 'attackTarget', amount: Number(m[1]) }) },
  // 「对对手的主战者造成N点伤害」：目标不是交战对手，所以以前（交战时归一到 onAttack）
  // 被窄口守卫整句拒掉。现在交战时是独立时点，打主战者时根本不会展开，可以安全采纳。
  { id: '攻击时_对手主战者伤害', re: /对对手的主战者造成(\d+)点伤害/, build: (m) => ({ to: 'enemyLeader', amount: Number(m[1]) }) },
  {
    id: '攻击时_双方主战者伤害',
    re: /对所有主战者造成(\d+)点伤害/,
    build: (m) => ({ to: 'bothLeader', amount: Number(m[1]) }),
  },
];

const ATTACK_HEAL_RULES = [
  {
    id: '攻击时_回复全体随从与主战者',
    re: /回复自己的战场上的所有随从和自己的主战者(\d+)点生命值/,
    build: (m) => [
      { to: 'selfFollowerAll', amount: Number(m[1]) },
      { to: 'selfLeader', amount: Number(m[1]) },
    ],
  },
  {
    id: '攻击时_回复主战者',
    re: /回复自己的主战者(\d+)点生命值/,
    build: (m) => [{ to: 'selfLeader', amount: Number(m[1]) }],
  },
];

const ATTACK_DESTROY_RULES = [
  // 「非交战对手」必须排在「交战对手」前面：前者字面上**包含**后者四个字，
  // 顺序反了虽然这里的 /破坏交战对手/ 有「破坏」紧邻约束不会误吃，但一旦以后有人
  // 把它放宽成 /交战对手/，短规则就会把「非」字留在句子里，目标变成交战对手 ——
  // 同一次攻击破坏两个单位，是误算。
  {
    id: '攻击时_破坏非交战对手_随机',
    re: /破坏对手的战场上的?随机(\d+)个?非交战对手的随从/,
    build: (m) => ({
      to: 'randomEnemyFollowerExceptAttackTarget',
      count: Number(m[1]) || 1,
    }),
  },
  { id: '攻击时_破坏交战对手', re: /破坏交战对手/, build: () => ({ to: 'attackTarget' }) },
];

const ATTACK_COUNTER_RULES = [
  {
    id: '攻击时_全体手牌增幅',
    re: /使自己的所有手牌发动(\d+)次魔力增幅/,
    build: (m) => ({ name: 'spellboost', amount: Number(m[1]), to: 'hand' }),
  },
];

const ATTACK_GRANT_RULES = [
  { id: '攻击时_自身关键词', re: /^本随从获得【([^】]+)】$/, build: (m) => ({ to: 'selfUnit', keyword: m[1] }) },
];

/**
 * 【攻击时】的自我身材增减。「回合结束前」必须原样带走——把它当永久增益
 * 会让斩杀线随回合数线性虚高，而回合结束本该回退。
 */
const ATTACK_BUFF_RULES = [
  {
    id: '攻击时_本随从_回合结束前',
    re: /^回合结束前，本随从\+(\d+)\/\+(\d+)/,
    build: (m) => ({
      to: 'selfUnit',
      deltaAttack: Number(m[1]),
      deltaHealth: Number(m[2]),
      until: 'endOfTurn',
    }),
  },
  {
    id: '攻击时_本随从',
    re: /^本随从\+(\d+)\/\+(\d+)/,
    build: (m) => ({
      to: 'selfUnit',
      deltaAttack: Number(m[1]),
      deltaHealth: Number(m[2]),
    }),
  },
];

/**
 * 提取【攻击时】段。
 *
 * 与入场曲的差别只有触发时点，但有两处必须单独处理：
 *   1. 「若攻击随从，则…」这类**条件前缀**在结算期是可判定的（这次攻击打的是谁
 *      是已知事实），丢掉会白扔一整类效果，所以标成 requiresUnitTarget 透传，
 *      由 core/damage.js 在真正结算时判条件是否成立。
 *   2. 其余任何条件（「若自己的随从已攻击过主战者」「若本随从为进化后」）没有
 *      数据支撑，整句拒——误记等于让对局凭空多出伤害。
 */
function extractAttackTime(card, text) {
  const piece = {};
  // 【交战时】单独一个桶：两个时点可能同时存在于同一张卡上，合并会丢掉
  // 「只在随从对随从的战斗中发动」这个信息，打主战者时会白嫖一次。
  const clashPiece = {};
  if (!/【攻击时】|【交战时】/.test(text)) return { attack: piece, clash: clashPiece };

  const pushTo = (bucket, key, item) => {
    bucket[key] = [...(bucket[key] ?? []), item];
  };

  // 当前正在扫描的段所属的门槛（由 scanBody 逐段设置）。emit 读它。
  let segGate = null;

  // narrow = true 表示这段来自【交战时】：它只在随从对随从的攻击中触发，比【攻击时】窄。
  // 归一到 onAttack 是安全的**前提**是效果只作用于「交战对手」——打主战者时
  // attackTarget 为 null，这些 op 在 core/damage.js 里会自然落空。
  // 一旦出现指向主战者/全场的 op（「回复自己的主战者」「对对手的主战者造成伤害」），
  // 归一就会在打脸时白嫖一次，所以整条不采纳：漏算优于误算。
  const emit = (narrow, key, item) => {
    // 【交战时】不再需要在提取期剔除「非交战对手」的 op：onClash 只在随从对随从的
    // 战斗中展开，打主战者时根本不会被调用，所以「对对手的主战者造成1点伤害」可以采纳。
    // 但目标词表仍要收窄：卡面里交战时那句之后常紧跟另一种触发时点的句子
    // （「自己的回合结束时，回复自己的主战者4点生命值。」），attackBody 按【】标记
    // 切段切不到它，会把整句卷进交战时桶里——每个交战回合都白回 4 血。
    // 无目标 op（如「使自己的所有手牌发动1次魔力增幅」）的 to 为 null，照常放行。
    // counter op 的 to 不是「目标」而是「加给哪里」（to:'hand' = 手里每张带增幅的卡），
    // 不指向对手，也不指向主战者/全场，所以不参与下面的目标收窄。
    if (narrow && key !== 'counter' && !CLASH_TARGET_OK.has(item?.to ?? null)) return;
    // 本段若来自条件句，条件挂到 op 上：结算期由 core/damage.js 统一判定。
    // 已有 gate 的不覆盖（更靠近 op 的条件优先）。
    pushTo(narrow ? clashPiece : piece, key, segGate && item && typeof item === 'object' && !item.gate
      ? { ...item, gate: segGate }
      : item);
  };

  const scanSentences = (body, narrow, gate) => {
    segGate = gate ?? null;
    // X 的数值来源只在本段内判定：「X为本随从的攻击力」紧跟在效果句之后。
    const xSpec = findXSpec(body);

    for (const raw of body.split(/[。\n]/)) {
      let sent = raw.trim();
      if (!sent) continue;

      let requiresUnitTarget = false;
      let requiresLeaderTarget = false;
      let requiresDamagedTarget = false;
      // 顺序有意义：「若攻击受伤的随从」是「若攻击随从」的**更窄**版本。两者第三个字
      // 就不一样（随 / 受），不会互相吃掉，但窄的必须先判——否则将来若有人把宽版
      // 改成 `^若攻击`，受伤限定会被悄悄吞掉，变成对满血随从也发动（误算）。
      if (/^若攻击受伤的随从，则/.test(sent)) {
        requiresUnitTarget = true;
        requiresDamagedTarget = true;
        sent = sent.replace(/^若攻击受伤的随从，则/, '');
      } else if (/^若攻击随从，则/.test(sent)) {
        requiresUnitTarget = true;
        sent = sent.replace(/^若攻击随从，则/, '');
      } else if (/^若攻击主战者，则/.test(sent)) {
        requiresLeaderTarget = true;
        sent = sent.replace(/^若攻击主战者，则/, '');
      }

      // 「发动N次「…」」是**包壳**，不是效果本身：壳里那句话才是一条完整效果句。
      // 不剥壳，里面那句永远匹配不上任何规则（「」还是被下面的守卫直接拒掉的字符）；
      // 剥了壳却丢掉 N，就会把「发动3次」算成 1 次——那是漏算，且是**数量级**的漏算。
      // N 记在 op.repeat 上，由 core/damage.js 展开成 N 份副本结算。
      // 上限 10 只是防呆：卡面最大也只见过「发动4次」，写坏了不该炸出四位数。
      let repeat = 1;
      const wrap = /^发动(\d+)次「([\s\S]+)」$/.exec(sent);
      if (wrap) {
        const n = Number(wrap[1]);
        if (!Number.isFinite(n) || n < 1) continue;
        repeat = Math.min(10, n);
        sent = wrap[2].trim();
      }

      /**
       * 把三个「攻击对象限定」标志统一贴到 op 上。
       *
       * 为什么不各块手写：漏贴一个块就是把有条件的 op 当成无条件的——「若攻击受伤的
       * 随从，则造成3点伤害」会变成每次攻击都白打 3 点。统一入口后新增规则块时
       * 只要调它就不会漏，而漏贴的代价是**误算**，比漏算严重得多。
       * counter / buff 那几个块不调它：它们的 to 不指向攻击目标，句子里出现攻击
       * 对象限定时说明句子被误读，那些块本身就是直接 continue 的。
       */
      const attachTargetConds = (o) => {
        if (requiresUnitTarget) o.requiresUnitTarget = true;
        if (requiresLeaderTarget) o.requiresLeaderTarget = true;
        if (requiresDamagedTarget) o.requiresDamagedTarget = true;
        // 「发动N次「…」」的重复次数：不属于目标条件，但同样必须在**每个**块上贴到，
        // 漏贴一个块就等于把「发动3次」静默降成 1 次。
        if (repeat > 1) o.repeat = repeat;
        return o;
      };
      // 剩下的条件、替代句、嵌套授予一律不解。『…』/「…」是给别的对象挂效果。
      if (/若|如果|则|改为/.test(sent)) continue;
      if (/[「『]/.test(sent)) continue;

      for (const r of ATTACK_DAMAGE_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        const d = r.build(m);
        if (!(d.amount > 0)) continue;
        emit(narrow, 'damage', attachTargetConds(d));
      }
      // 「对交战对手造成X点伤害」（X为本随从的攻击力）：数值来源只记录，结算期求值。
      if (xSpec && /对交战对手造成X点伤害/.test(sent)) {
        const d = { to: 'attackTarget', amount: 0, amountSpec: xSpec };
        emit(narrow, 'damage', attachTargetConds(d));
      }
      for (const r of ATTACK_DESTROY_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        emit(narrow, 'destroy', attachTargetConds(r.build(m)));
      }
      for (const r of ATTACK_COUNTER_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        if (requiresUnitTarget || requiresLeaderTarget || requiresDamagedTarget) continue;
        emit(narrow, 'counter', r.build(m));
      }
      for (const r of ATTACK_HEAL_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        for (const h of r.build(m)) {
          if (!(h.amount > 0)) continue;
          // 条件标记由 core/damage.js 的结算期判定统一处理（它对每个 op 都检查），
          // 所以 heal/grant 也能带着条件走，不必在这里丢弃。
          emit(narrow, 'heal', attachTargetConds(h));
        }
      }
      for (const r of ATTACK_GRANT_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        emit(narrow, 'grant', attachTargetConds(r.build(m)));
      }
      // 「回合结束前，本随从+1/+0」：只动自己，不涉及攻击目标，所以
      // 三个攻击对象限定标记在这里要拒（否则会漏算，但那几个标记本来就不该出现在
      // 自我增益句上——出现了说明句子被误读）。
      for (const r of ATTACK_BUFF_RULES) {
        const m = sent.match(r.re);
        if (!m) continue;
        if (requiresUnitTarget || requiresLeaderTarget || requiresDamagedTarget) continue;
        emit(narrow, 'buff', r.build(m));
      }
    }
  };

  /**
   * 【攻击时】/【交战时】的入口：先按门槛切段，再逐段扫句子。
   *
   * 切段是必要的——「【攻击时】若自己的随从在自己的上一回合中攻击过主战者，
   * 则回合结束前，本随从+1/+0」这种整句形态，不切就只有两种结局：整句被
   * 「若/则」守卫拒掉（漏算），或者把 +1/+0 当无条件（误算，斩杀线虚高）。
   * 切段后条件落到 gate 上，由 core/damage.js 在结算期统一判。
   */
  const scanBody = (body, narrow) => {
    // 分支/超进化区间的文字不属于这个时点的无条件效果。
    if (/<ridx=|<sev>/.test(body)) return;
    // 「若攻击随从，则…」这类**攻击对象**限定不是真门槛：它判的是本次攻击的目标，
    // 结算期由 requiresUnitTarget / requiresLeaderTarget 标志直接挡住，不需要
    // gatePasses。先换成占位符再切段，否则 splitByGate 会把它当「认不出的条件」
    // 整段丢弃（特殊目标·海雷姆哈妮的【屏障】就是这样丢的）。
    //
    // 三个掩码必须**长在前、短在后**：`若攻击受伤的随从，则` 若排在 `若攻击随从，则`
    // 之后才替换，虽然第三条字不同不会互相吃掉，但一旦有人把长句写短（`受伤的` 省略），
    // 短掩码会先把前半段切走，剩下的 `受伤的随从，则…` 就成了认不出的残句而被丢弃——
    // 结果是**条件消失、效果变成无条件**。宁可在这里多一层顺序约束。
    const masked = body
      .replace(/若攻击受伤的随从，则/g, 'ATTACKDAMAGEDMARK')
      .replace(/若攻击随从，则/g, 'ATTACKUNITMARK')
      .replace(/若攻击主战者，则/g, 'ATTACKLEADERMARK');
    for (const seg of splitByGate(masked)) {
      const restore = (t) =>
        t
          .replace(/ATTACKDAMAGEDMARK/g, '若攻击受伤的随从，则')
          .replace(/ATTACKUNITMARK/g, '若攻击随从，则')
          .replace(/ATTACKLEADERMARK/g, '若攻击主战者，则');
      scanSentences(restore(seg.body), narrow, seg.gate);
    }
  };

  for (const mk of text.matchAll(/【攻击时】/g)) {
    scanBody(attackBody(text.slice(mk.index + mk[0].length)), false);
  }
  for (const mk of text.matchAll(/【交战时】/g)) {
    scanBody(attackBody(text.slice(mk.index + mk[0].length)), true);
  }

  // 一个操作都没提出来就不要留下空的 onAttack 键，否则「有没有这段效果」无从判断。
  // 两个桶分开交回：调用方分别落到 effects.onAttack / effects.onClash。
  return { attack: piece, clash: clashPiece };
}

/** 对单张卡跑一遍规则表，合并所有命中结果。 */
export function extractEffects(card, ctx = {}) {
  const text = card?.text ?? '';
  // 主文本为空但【进化时】有内容的卡（自律的圣鸟·汉萨、纯真孩童…）不能整张丢掉：
  // 入场曲那批句子级提取扫的是 text，提不到是正常的；evoText 段是独立字段，
  // 走的是下面的独立分支，与 text 是否为空无关。
  if (!text && !card?.evoText) return null;

  const out = {};
  const hits = [];

  const merge = (piece) => {
    for (const [k, v] of Object.entries(piece)) {
      if (k === 'onPlay') {
        out.onPlay = { ...(out.onPlay ?? {}), ...v };
      } else if (Array.isArray(v)) {
        out[k] = [...(out[k] ?? []), ...v];
      } else {
        out[k] = v;
      }
    }
  };

  for (const rule of RULES) {
    if (rule.all) {
      // all 规则要扫全篇（一张卡可能挂着多个任务门槛），原正则不带 g，这里补上副本，
      // 避免污染规则表里的正则对象（带 g 的 re 复用会受 lastIndex 影响）。
      const re = new RegExp(rule.re.source, `${rule.re.flags.replace('g', '')}g`);
      const ms = [...text.matchAll(re)];
      if (!ms.length) continue;
      for (const m of ms) merge(rule.build(m, card));
      hits.push(rule.id);
      continue;
    }

    const m = text.match(rule.re);
    if (!m) continue;
    merge(rule.build(m, card));
    hits.push(rule.id);
  }

  // 下面全是句子级提取（需要上下文判断哪种触发从句配它）。
  //
  // 【进化时】的文本是独立字段 evoText，句式与入场曲完全一致，只是触发时点不同。
  // 与其给八个提取函数各加一个 marker 参数，不如把 evoText 里的标记换成入场曲标记
  // 再跑同一批规则——【超进化时】等其它标记不在替换范围内，这些句子照旧被拒。
  /**
   * 纹章授予：卡面写「使自己获得『X』」（前面可能挂【入场曲】/【超进化时】/【谢幕曲】/
   * 【连击_N】等，那些由 splitByGate 与各时点的切分负责，这里只看句子本身）。
   *
   * 只搬纹章名字，不内联定义：正文与 effects 都在 data/emblems.json，由知识层在
   * 结算前注册进 core/effects.js 的 resolver 查表补全。这样卡库和纹章库各自更新，
   * 改一个纹章正文不必重刷全部授予卡。
   *
   * 只认「使自己」：「使对手获得」的那份是**对手**的持有状态，静态提取拿不出，
   * 硬塞进自己的 effects 会把对手的纹章长到自己身上——那是算错，比漏算贵。
   */
  // when 决定「这段 body 是怎么来的」，也就决定了归属该由谁判：
  //   - '打出时' 通道拿的是**全卡文本**（L2138 的 flatText），里面混着别的时点。
  //     能回原文定位的句子（at>=0）必须靠【入场曲】标记判归属——
  //     转动的《命运之轮》·斯洛士 那类「自己的回合结束时，若…则使对手获得纹章」
  //     会被 splitByGate 剥走「若/则」，守卫就认不出条件句了，只剩标记这一道。
  //     定位不到的则来自爆能强化/模式分支的切片，代码显式补了【入场曲】前缀，
  //     那是转写事实，放行。
  //   - 其余时点（回合结束时/谢幕曲/启动/进化时/超进化时）拿的是**本时点切片**，
  //     补前缀只为让 isOnPlayClause 认，整段就是该时点的正文，直接接受。
  function extractEmblemGain(body, when, hasGate = false) {
    const out = [];
    const re = /(?:使)?(自己(?:和对手)?|对手)获得[『「]([^』」]{1,30})[』」](?:\s*纹章)?/g;
    let offset = 0;
    for (const raw of body.split(/[。\n]/)) {
      const sent = raw.trim();
      if (!sent) continue;
      // splitByGate 的 flush 会把段首标记补回来，于是「【谢幕曲】使自己获得…」这段
      // 会被拼成「【谢幕曲】【谢幕曲】使自己获得…」，整串在原文本里查不到。
      // 拿剥完标记的句子主体回原文本定位，位置才落在真正的标记之后。
      const core = sent.replace(/^(?:【[^】]+】\s*)+/, '');
      if (!core) continue;
      const at = text.indexOf(core, offset);
      if (at >= 0) offset = at + core.length;
      if (when === '打出时') {
        if (at >= 0) {
          // 全卡文本通道：句子归哪个时点只能由原文自己说，交给 isOnPlayClause——
          // 它同时守着 <sev> 区域、句中残留标记、句首「时」从句、以及【入场曲】
          // 标记的相对位置（「自己的回合结束时，若…则使自己获得纹章」这类句子
          // 的「若/则」会被 splitByGate 剥走，只剩标记这一道判据）。
          // 唯一的补充：本段带着门槛标记（【奥义_10】【协作_20】【土之秘术_1】…），
          // splitByGate 已经把它转成 gate 了，句子本身干净，归属无疑，放行。
          if (!hasGate && !isOnPlayClause(card, core, text, at)) continue;
        } else if (!sent.startsWith('【入场曲】')) {
          // 切片通道（爆能强化/模式分支）：代码显式补了前缀，剥掉后就该是干净句子。
          continue;
        }
      }
      for (const m of core.matchAll(re)) {
        const name = m[2].trim().replace(/^纹章\s*[：:]\s*/, '');
        if (!name) continue;
        // 授予对象：「使对手获得」给对手（4 张），「使自己和对手获得」给双方（堕落），
        // 其余给自自己。自己获得是默认值，不写进数据，保持旧条目的形状不变。
        const who = m[1] === '对手' ? 'foe' : m[1] === '自己和对手' ? 'both' : 'self';
        out.push(who === 'self' ? { name } : { name, to: who });
      }
    }
    return out;
  }

  const sentenceOps = (body, when, hasGate = false) => {
    const piece = {};
    const put = (key, list, base) => {
      if (list.length) {
        piece[key] = list;
        hits.push(`${base}_${when}`);
      }
    };

    // X 的数值来源只在本段内判定（「X为…」常与效果句同段或紧邻）。
    const xSpec = findXSpec(body);
    put('damage', extractDamage(card, body, xSpec), '伤害');
    // 召唤需要名字 → 身材的构建期查表。
    put('summon', extractSummon(card, body, ctx.byName), '召唤');
    // 从牌组随机召唤：构建期内联不了，只带筛选条件，结算期由持牌库的一方抽取。
    put('summonDeck', extractSummonDeck(card, body), '牌组召唤');
    // 变身同样是名字 → 身材的构建期查表；目标落在敌我双方的战场，由动作定区。
    put('transform', extractTransform(card, body, ctx.byName), '变身');
    // 检索：具名卡，构建期内联费用/类型/身材。
    put('toHand', extractToHand(card, body, ctx.byName), '加入手牌');
    // 检索回牌库：同样具名，只是落点是牌库（结算期才需要牌库）。
    put('deckAdd', extractDeckAdd(card, body, ctx.byName), '加入牌组');
    // 从本局死亡名册随机取同名卡加入手牌：构建期只有数量与种族限定。
    put('fromDestroyed', extractFromDestroyed(card, body), '亡者同名加入手牌');
    // 从本局死亡名册按费用召唤：同样只有费用与次数，结算期由持名册的一方抽取。
    put('undeadReturn', extractUndeadReturn(card, body), '亡者召还');
    // 与被破坏的护符同名召唤：名册不同（护符名册），落点不同（护符区），
    // 取法也不同（随机N种），所以是独立 op 而不是复用亡者召还。
    put('summonAmuletByRoster', extractSummonAmuletByRoster(card, body, when), '护符名册召唤');
    put('destroy', extractDestroy(card, body, xSpec), '破坏');
    // 回手单独一条通道：离场但不进墓地、不发动【谢幕曲】，与破坏不可合并。
    put('bounce', extractBounce(card, body), '返回手牌');
    put('buff', extractBuff(card, body, xSpec, ctx.byName), '身材增减');
    // 「使其攻击力变为N」：赋值语义，与 buff 的相对增减分开一条通道。
    put('setAttack', extractSetAttack(card, body), '攻击力赋值');
    put('heal', extractHeal(card, body), '回复');
    put('draw', extractDraw(card, body), '抽卡');
    put('discard', extractDiscard(card, body), '舍弃手牌');
    put('vanish', extractVanish(card, body), '消失');
    put('restore', extractRestore(card, body), '资源');
    // 关键词授予分两条语法：句内的【关键词】与承接前句目标的「「无法攻击随从或主战者」」。
    put(
      'grant',
      [...extractGrant(card, body), ...extractCannotAttack(body, flatText)],
      '关键词授予',
    );
    put('counter', extractCounter(card, body), '计数器');
    // 土之印堆叠（护符资源）：结算期由 core/dynamic.js 的 addEarthSigil 落到
    // 场上**已有**的土之印护符上，不新铺场地。
    put('earthSigil', extractEarthSigil(card, body), '土之印');
    // 纹章：给自己挂一个纹章区里的持久效果。只搬名字，定义体由结算期 resolver 查表补全。
    put('emblemGain', extractEmblemGain(body, when, hasGate), '纹章');
    // 由效果造成的进化：对象是刚打出的这张，不需要目标选择。
    put('selfEvolve', extractSelfEvolve(card, body), '本随从进化');
    // 「本护符的倒计数±N」：主体是本卡自己的吟唱倒计数，不涉及目标与数值来源
    // 以外的任何上下文，和 selfEvolve 同级。
    // 「打出时」这条路**刻意不提取**：主文本扫描不区分【启动】正文（启动段的句子
    // 在 flatText 里一样通过 isOnPlayClause），而护符刚打出那一刻没有任何卡面依据
    // 去改自己的倒计数——放进来会让 10061210 打出时白减 2 格吟唱。
    put('amuletCountdown', when === '打出时' ? [] : extractAmuletCountdown(body), '倒计数');
    // 「自己的『纹章：X』的倒计数±N」：改的是纹章区，不是护符区。
    // 与上面那条同样排除「打出时」——启动/超进化时才改纹章倒计数的句子落在
    // 主线扫描里也会过 isOnPlayClause，打出时不该白减一格纹章。
    put('emblemCountdown', when === '打出时' ? [] : extractEmblemCountdown(body), '纹章倒计数');
    return piece;
  };

  // 门槛切分在最外层做一次：主文本和模式分支都走这条路径，各自自动获得 gate。
  // 合并规则是「同组数组拼接」，因为门槛前后的两段会各自产出同名的组。
  const gatedOps = (body, when) => {
    const merged = {};
    for (const seg of splitByGate(body)) {
      // hasGate 要透传：splitByGate 把【奥义_10】【协作_20】这类门槛标记剥成了
      // seg.gate，句子里再也看不到标记，光靠原文/句子判归属会把整卡漏掉。
      const one = sentenceOps(seg.body, when, !!seg.gate);
      if (seg.gate) tagGate(one, seg.gate);
      for (const [k, v] of Object.entries(one)) {
        if (Array.isArray(v)) merged[k] = [...(merged[k] ?? []), ...v];
        else merged[k] = v;
      }
    }
    // 纹章授予句经常整句挂在**提取器认不出**的条件里，例如
    // 「之后，若自己的牌组中没有重复卡牌，则使自己获得『纹章：X』」——
    // splitByGate 会把认不出的条件从句整段丢掉，纹章就跟着一起没了。
    // 用户裁定这类条件按**无条件**处理（默认获得），所以对原文再扫一遍补 emblemGain。
    // 只补 emblemGain：其它效果照旧服从条件剥离（那是漏算的安全方向）。
    // rawHasGate 是必须的——原文里若带【奥义_10】【协作_20】这类门槛，
    // 这一段就还没到「无条件」的程度，必须让 extractEmblemGain 照常拒绝。
    const lead = (body.match(/^(?:\s*【[^】]+】)*/) ?? [''])[0];
    const rawHasGate = GATE_MARKS.some((g) => g.re.test(lead));
    const seenEmblem = new Set((merged.emblemGain ?? []).map((g) => g.name));
    for (const g of extractEmblemGain(body, when, rawHasGate)) {
      if (seenEmblem.has(g.name)) continue;
      seenEmblem.add(g.name);
      (merged.emblemGain ??= []).push(g);
      // hits 必须记：--write 与调用方都靠 hits 判断这张卡到底提没提到东西，
      // 补扫绕过了 put()，不在这里补记，整张卡会被当成「什么都没提到」丢掉。
      hits.push(`纹章_${when}`);
    }
    return merged;
  };

  // 【模式】：<ridx=N>…</ridx> 是**互斥**分支，打出时玩家选一个。
  //
  // 两条纪律：
  //   1. 平铺文本必须先剥掉这些区间，否则「（1）造成4点伤害」和「（2）回复3点」
  //      会叠成一次结算——这正是以前这些卡要么提取为空、要么数值虚高的原因。
  //   2. 分支内容交给**同一批** extractor，但要抹掉句首的「（N）」，
  //      否则 isOnPlayClause 的模式选项守卫会把整个分支拒掉。
  //      分支内部的条件标记（如【土之秘术_2】）仍然由那条守卫照常拒掉。
  //
  // 只认「【模式】选择1个能力发动」这种玩家有选择权的形态：
  // 「随机发动N个」「按顺序发动」是系统决定，建模成可选分支等于给 AI 凭空多一次选择。
  const pickOne = /【模式】[^。]*选择1个能力发动/.test(text);
  const branches = pickOne
    ? [...text.matchAll(/<ridx=(\d+)>([\s\S]*?)<\/ridx>/g)]
    : [];
  // 【模式】分支的**时点要跟着它所在的段落走**，不是一律入场曲。
  //
  // 卡面把【模式】写进 <sev> 段的卡（10434110 水之法则·瓦姆杜斯：
  // 「<sev>【超进化时】【模式】选择1个能力发动。<ridx=0>…</ridx><ridx=1>…</ridx></sev>」），
  // 分支只在超进化时发动。以前不区分段落，一律装进 onPlay，那张卡就变成
  // 「打出即给其他全体随从【屏障】/对敌方全体分配 X 点伤害」——这不是漏算，
  // 是**凭空多算**，比缺口贵得多（同一条纪律：宁可少算也不能算错）。
  // 主文本里的分支（其余 52 张卡）仍旧是入场曲。
  const sevSpans = [...text.matchAll(/<sev>([\s\S]*?)<\/sev>/g)].map((m) => [
    m.index,
    m.index + m[0].length,
  ]);
  const inSevSpan = (i) => sevSpans.some(([a, b]) => i >= a && i < b);
  const mainBranches = branches.filter((b) => !inSevSpan(b.index));
  const sevBranches = branches.filter((b) => inSevSpan(b.index));
  const flatText = text.replace(/<ridx=\d+>[\s\S]*?<\/ridx>/g, '');

  // 监听器：句首触发从句（「自己的其他随从进入战场时，…」「自己使用法术时，…」）
  // 不是「打出即结算」的文法，isOnPlayClause 会正确地把它们拒掉——但拒掉就等于
  // 这些卡在引擎里彻底没有效果。它们的**效果部分**与入场曲是同一批文法，
  // 所以剥掉触发前缀单独提取，存进两个新 phase，由引擎在事件发生时结算。
  //
  // 只剥前缀、不剥条件：剥完还剩「若…则…」的句子照旧被拒（漏算安全方向）。
  const WATCH_MARKS = [
    { re: /自己使用法术时[，,]\s*/g, key: 'onSpellCast', who: 'ally' },
    // 「其他」是关键字：它排除监听器自己，也排除「本随从进入战场时」（那条归 onPlay）。
    // 中间的修饰词是**职业**限定（「其他梦魇·随从」只对梦魇职业的随从生效），
    // 必须一起提出来：丢掉这层限制就会给任何随从白送【突进】，而误算让斩杀虚高，
    // 比漏算贵得多。职业名认不出来就整条不采纳（同样的低估方向）。
    { re: /(?:自己的)?其他(?:([^。，,]{1,20}?))?随从进入战场时[，,]\s*/g, key: 'onUnitEnter', who: 'allyOther', captureCls: 1 },
    { re: /自己的随从进入战场时[，,]\s*/g, key: 'onUnitEnter', who: 'ally' },
    { re: /对手的随从进入战场时[，,]\s*/g, key: 'onUnitEnter', who: 'enemy' },
  ];
  for (const raw of flatText.split(/[。\n]/)) {
    const sent = raw.trim();
    if (!sent) continue;
    let mark = null;
    let hit = null;
    for (const w of WATCH_MARKS) {
      w.re.lastIndex = 0;
      const m = w.re.exec(sent);
      if (m) {
        mark = w;
        hit = m;
        break;
      }
    }
    if (!mark) continue;
    const body = sent.replace(mark.re, '').trim();
    if (!body || body === sent) continue;

    // 「其他X·随从」的 X 是职业。对不上就不触发——不是「宽松一点也能用」，
    // 而是会给错的随从贴关键词，直接污染斩杀计算。
    const CLS_NAME = /^(精灵|皇家|巫师|龙|梦魇|主教|复仇者)$/;
    let cls;
    if (mark.captureCls) {
      const rawCls = String(hit?.[mark.captureCls] ?? '').replace(/[·・]$/, '').trim();
      if (rawCls) {
        if (!CLS_NAME.test(rawCls)) continue;
        cls = rawCls;
      }
    }
    // 「使其获得【X】」的「其」是**入场者**，不是监听者自己。grant 词表加了
    // to:'entrant'，运行期由 applyDamageOps 的 opts.entrant 解析；拿不到入场者
    // 时那条 op 自己跳过，不会退回监听者——不这么做就会给监听者白送关键词。
    let ops;
    const letG = body.match(/^使其获得(?:【([^】]+)】|「([^」]+)」)/);
    if (letG) {
      const keyword = String(letG[1] ?? letG[2] ?? '').trim();
      ops = keyword ? { grant: [{ to: 'entrant', keyword, count: 1, ...(cls ? { cls } : {}) }] } : {};
    } else if (/^使其/.test(body)) {
      // 「使其+1/+1」之类：buff 的目标词表没有 entrant，硬套会给监听者自己
      // 加身材——误算，整条不采纳。
      ops = {};
    } else {
      // 【入场曲】前缀是**事实的转写**，不是放宽：每个 extractor 的路由守卫
      // （isOnPlayClause）要求随从的效果句挂在【入场曲】标记之下，监听句本身
      // 没有那个标记，补上去才能走同一批提取器——与【进化时】/【启动】/【回合结束时】
      // 三个 phase 的做法完全一致。
      ops = gatedOps(`【入场曲】${body}`, '监听时');
    }
    if (!Object.keys(ops).length) continue;
    const byWho = (out[mark.key] ??= {});
    const prev = byWho[mark.who] ?? {};
    // 同一张卡可能有多条监听句（同一 who 出现两次），数组要拼接而不是覆盖。
    const merged = { ...prev };
    for (const [k, v] of Object.entries(ops)) {
      merged[k] = Array.isArray(v) ? [...(merged[k] ?? []), ...v] : v;
    }
    byWho[mark.who] = merged;
    // hits 是「这张卡提到了什么」的记账，也是 extractEffects 判空的唯一依据
    // （`return hits.length ? … : null`）。只写 out 不记 hits，像徒姬这种
    // 「整张卡只有一条监听句」的会被判成没效果，等于白做。
    if (!hits.includes('监听时')) hits.push('监听时');
  }

  const onPlay = gatedOps(flatText, '打出时');
  // 【入场曲】【土之秘术_1】【模式】…：门槛写在【模式】之前，它管的是**整组**分支，
  // 而每个分支的正文只从 <ridx> 里取，看不到那句门槛。先把【模式】前紧邻的门槛摘出来，
  // 当公共前缀拼给每个分支（分支内部自带门槛时，近者优先的规则照旧成立）。
  const modeGateLead = (flatText.match(/【(?:土之秘术|唤灵)_?\d*】\s*(?=【模式】)/) ?? [''])[0].trim();
  if (mainBranches.length >= 2) {
    const modes = [];
    let anyOp = false;
    for (const b of mainBranches) {
      // 分支整体位于【入场曲】【模式】之下。sentenceOps 只拿得到分支 body，
      // 而 isOnPlayClause 要求**随从**的句子必须躺在最近一个【入场曲】标记下面
      // （法术走 type === 'spell' 短路）。不补这个前缀，所有随从卡的模式分支
      // 都会被静默拒掉——之前提出来的模式卡全是法术，原因就在这里。
      // 补的是事实：这些句子确实挂在【入场曲】下，不是放宽条件。
      const piece = gatedOps(`【入场曲】${modeGateLead}${b[2].replace(/（\d+）/g, '')}`, '打出时');
      if (Object.keys(piece).length) anyOp = true;
      modes.push(piece);
    }
    if (anyOp) {
      onPlay.modes = modes;
      hits.push('模式_打出时');
    }
  }
  if (Object.keys(onPlay).length) out.onPlay = { ...(out.onPlay ?? {}), ...onPlay };

  // 「【协作_N】改为N张」：条件改写前一句的张数。
  //
  // 卡面里只有三处「改为N张」：另外两处是【爆能强化_5】（额外付费分支，有独立的
  // enhance 通道）和 <sev>【超进化时】改为3张（超进化时点），都不是读型门槛，
  // 所以这里只认协作。
  //
  // 语义是「门槛成立时**改成**2张」，不是「门槛成立**才给**2张」：引擎的 gate 是
  // 整条 op 跳过，直接写 count:2 + gate 会让门槛不成立时变成 0 张。所以拆成两条——
  // 基础 1 张无条件，门槛成立再追加 1 张，两种情况都对。
  const rewrite = text.match(/【协作_?(\d*)】改为(\d+)张/);
  if (rewrite && out.onPlay?.toHand?.length) {
    const last = out.onPlay.toHand[out.onPlay.toHand.length - 1];
    const extra = Number(rewrite[2]) - (Number(last.count) || 0);
    if (extra > 0) {
      out.onPlay.toHand.push({
        ...last,
        count: extra,
        gate: { src: 'counter', key: 'collab', min: Number(rewrite[1]) || 10 },
      });
    }
  }

  // 【攻击时】：攻击宣告后、战斗伤害之前发动（卡面与规则同一顺序）。
  const { attack: atkPiece, clash: clashOld } = extractAttackTime(card, text);
  if (Object.keys(atkPiece).length) {
    out.onAttack = atkPiece;
    hits.push('攻击时');
  }
  if (Object.keys(clashOld).length) {
    // 【交战时】：独立时点，只在随从对随从的战斗中发动，由两个引擎在战斗伤害前结算。
    out.onClash = clashOld;
    hits.push('交战时');
  }

  // 【爆能强化_N】：自己的 PP 为 N 或以上时，打出改为付 N 点 PP 并追加这一段效果。
  //
  // 以前完全没建模，于是这些卡按卡面 base 费用结算——露莉亚按 2 费打（实际要 8），
  // 宣扬的龙人按 2 费打却召唤不出东西。这是**算错**，不只是缺功能。
  //
  // 爆能强化是强制的（PP 够就必须付），不是玩家选项，所以不需要动作维度；
  // 需要的是一个「费用随 PP 变化」的函数。因此即使这一段的效果一句都提不出来，
  // 也要把 cost 记下来——费用算错比效果缺失更贵。
  //
  // 段落边界：标记之后到下一个【…_N】标记或 <sev> 为止。
  // 只认「追加」形态：「改为发动所有能力」这类替代句里的动作提不出来，
  // 于是自然落空，不会被错记成「额外追加一次」。
  for (const m of text.matchAll(/【爆能强化_(\d+)】/g)) {
    const cost = Number(m[1]);
    if (!Number.isFinite(cost) || cost <= 0) continue;
    const tailText = text.slice(m.index + m[0].length);
    // 「【爆能强化_7】发动【亡者召还_5】…」：段内的亡者召还标记是效果本体，
    // 不能当终止符，否则整段只剩「发动」两个字。
    const stop = markStop(tailText);
    const body = stop < 0 ? tailText : tailText.slice(0, stop);
    if (/<ridx=/.test(body)) continue; // 分支型强化归【模式】管，不在这里叠
    // 这些句子确实在「打出时」结算，补【入场曲】前缀让 isOnPlayClause 认；
    // 段落内部的【土之秘术_N】等条件标记仍会被那条守卫照常拒掉。
    const enhOnPlay = gatedOps(`【入场曲】${body}`, '打出时');
    out.enhance = Object.keys(enhOnPlay).length
      ? { cost, onPlay: enhOnPlay }
      : { cost };
    hits.push(Object.keys(enhOnPlay).length ? '爆能强化_打出时' : '爆能强化_仅费用');
  }

  // 【融合】<材料类别>：把另一张符合条件的手牌融进本卡。
  //
  // 关键事实：**融合动作本身不结算任何东西**。它只是给本卡打上「已融合 N 种」的印记，
  // 收益要到本卡打出时才兑现（「若已与本卡牌【融合】，则改为抽取2张」/
  // 「X 为与本卡牌【融合】的种类」）。所以这里不提效果，只提动作合法性需要的材料类别，
  // 外加两个供评分判断这笔投资值不值的标记。
  //
  // 只认「材料说明」形态：文本里另有「自己进行【融合】时，对…造成2点伤害」这种
  // **触发**句式（遗产的炮击 / 篡夺的团结者），它描述的不是可融合的卡，
  // 靠 (?!时) 与「·卡牌」结构把它挡在外面。
  const fuseM = text.match(/【融合】((?:[\u4e00-\u9fa5]+·)?卡牌)(?!时)/);
  if (fuseM) {
    const spec = fuseM[1];
    const material = /精灵/.test(spec)
      ? 'elf'
      : /财宝/.test(spec)
        ? 'treasure'
        : /机械/.test(spec)
          ? 'machine'
          : /自然/.test(spec)
            ? 'nature'
            : /创造物/.test(spec)
              ? 'creature'
              : 'any';
    // 融合段正文：材料说明之后到下一个【…】标记或 <sev> 为止。
    // 换行不能当终止符——赛菲的卡面是「【融合】卡牌\n与本卡牌【融合】时，…」，
    // 材料说明和正文之间就隔着一个换行，按行截断会把正文整段吃掉。
    // 只有正文写明「与本卡牌【融合】时，…」的才是**融合动作本身**的效果
    // （万术的罪人·赛菲：消耗自己2点能量点，召唤1个沉溺的实验体）。
    // 其余卡（花园的指引 / 奉还的剑闪 / 陶醉的才女）的融合段正文讲的是**打出时**，
    // 已经由 onPlay 提过一遍，在这里再提一次就是凭空多结算一次效果。
    const fuseTail = text.slice(fuseM.index + fuseM[0].length);
    const fuseStop = fuseTail.search(/<sev>|【(?!融合)/);
    const fuseBody = (fuseStop < 0 ? fuseTail : fuseTail.slice(0, fuseStop)).trim();
    const fuseTriggered = /与本卡牌【融合】时/.test(fuseBody);
    const fuseCostM = fuseTriggered ? /消耗自己\s*(\d+)\s*点能量点/.exec(fuseBody) : null;
    const onFuse = fuseTriggered
      ? gatedOps(`【入场曲】${fuseBody.replace(/与本卡牌【融合】时[，,]\s*/g, '')}`, '融合时')
      : {};
    out.fusion = {
      material,
      // 融合动作本身要花的 PP（多数融合免费，赛菲的融合要 2 点）
      ...(fuseCostM ? { cost: Number(fuseCostM[1]) } : {}),
      ...(Object.keys(onFuse).length ? { onFuse } : {}),
      // 「X 为与本卡牌【融合】的种类」→ 融合次数直接变成效果规模，投得越多打得越狠
      counts: /与本卡牌【融合】的种类/.test(text),
      // 「若已与本卡牌【融合】，则改为…」→ 融合与否是两个不同强度的效果
      boost: /若已与本卡牌【融合】/.test(text),
    };
    hits.push(`融合_${material}`);
  }

  // 【启动】：场上的护符/随从「费用N【启动】<效果>」，每回合一次，不消耗手牌。
  //
  // 以前完全没建模，于是带启动的护符在引擎里等于一块砖——玩家明明能每回合用它换资源，
  // 枚举层却看不见这个选项。
  //
  // 段落边界：标记之后到下一个【…】标记或换行为止。
  // 「自己【启动】护符时，本随从获得【疾驰】」描述的是**别人**启动时我获得什么，
  // 不是这张卡自己能启动。这类句式的特征是「【启动】」后面先出现一个宾语再跟「时，」，
  // 所以段首到第一个逗号之间若含「时」就整段跳过。
  for (const m of text.matchAll(/(?:费用\s*(\d+)\s*)?【启动】/g)) {
    const cost = m[1] ? Number(m[1]) : 0;
    const tailText = text.slice(m.index + m[0].length);
    if (/^\s*[^。\n]{0,10}时[，,]/.test(tailText)) continue;
    const body = cutPhase(tailText).trim();
    const selfDestroy = /破坏本卡牌/.test(body);
    // 正文补【入场曲】前缀：这些句子确实在这张卡被使用时结算，
    // 只是触发时点叫「启动」而不叫入场曲，isOnPlayClause 的随从守卫不该拒它。
    const ops = body ? gatedOps(`【入场曲】${body}`, '启动时') : {};
    const opCount = Object.keys(ops).length;
    if (!selfDestroy && !opCount && !cost) continue; // 免费又提不出任何东西，不值得进动作空间
    out.activate = {
      cost,
      ...(selfDestroy ? { selfDestroy: true } : {}),
      ...(opCount ? { onActivate: ops } : {}),
    };
    hits.push(opCount ? '启动_有效果' : '启动_仅费用');
    break; // 一张卡只有一段【启动】
  }

  // 【谢幕曲】：随从/护符离场时结算一次，是卡组覆盖数最大的缺口
  // （98 套卡组里有 222 套次用到了带谢幕曲的卡，而它们此前 effects 全空）。
  //
  // 与【启动】同一套处理：结算内容同构于入场曲，只是触发时点不同。
  // 补【入场曲】前缀是因为 isOnPlayClause 会按「最近的标记」判断句子归谁——
  // 不补的话随从/护符的谢幕曲句子会被当成无归属而整段丢弃。
  //
  // 段落边界：到下一个【…】标记、<sev> 或换行为止。
  // 「自己的其他随从被破坏时，…」这类**他人触发**句式不会以【谢幕曲】开头，
  // 天然落在边界外。
  // 只看**时点标记**那一处：卡面里「拥有【谢幕曲】的自己的护符」是属性描述，
  // 若一并认下，segment 会从「的自己的护符」中间切起，把整段效果丢给 lastWords 的空正文。
  const lwM = text.match(/【谢幕曲】(?!的)/);
  if (lwM) {
    const tailText = text.slice(lwM.index + lwM[0].length);
    const body = cutPhase(tailText).trim();
    const ops = body ? gatedOps(`【入场曲】${body}`, '谢幕曲') : {};
    if (Object.keys(ops).length) {
      out.lastWords = ops;
      hits.push('谢幕曲_有效果');
    }
    // 提不出内容的谢幕曲不记 hit：hits 非空会让本卡带着空的 effects 写回卡库，
    // 之后任何「这张卡有没有 effects」的判断都会被空对象骗过。
  }

  // 【吟唱_N】：护符的倒计数。卡面上它是关键词标记而不是效果句，但引擎得靠这个
  // 数字决定护符什么时候自毁——所以只把 N 抄成数字，倒计时规则留在引擎里。
  // 必须记 hit：吟唱卡若是「只有吟唱、没有可提取效果句」，不记 hit 就会整张丢掉。
  const cdM = text.match(/【吟唱_?(\d+)】/);
  if (cdM) {
    out.countdown = Number(cdM[1]);
    hits.push('吟唱_倒计数');
  }

  // 「自己的回合结束时，…」：触发时点同构于入场曲，只是结算时刻在自己回合末尾。
  // 段落切法照抄【谢幕曲】：到下一个【…】标记、<sev> 或换行为止。
  const teM = text.match(/自己的回合结束时[，,]/);
  if (teM) {
    const tail = text.slice(teM.index + teM[0].length);
    const body = cutPhase(tail).trim();
    if (body) {
      // 补【入场曲】前缀是为了让 isOnPlayClause 认得出这段句子归这个时点，
      // 与谢幕曲同一套理由。条件句由 splitByGate 统一处理成 gate，
      // 认不出的条件句会在那里被整段丢弃，所以这里不必再截断。
      const ops = gatedOps(`【入场曲】${body}`, '回合结束时');
      if (Object.keys(ops).length) {
        out.onTurnEnd = ops;
        hits.push('回合结束时_有效果');
      }
    }
  }

  // 【进化时】的正文是独立字段 evoText，句式与入场曲完全一致，只换标记后跑同一批规则。
  //
  // 两种句式必须额外处理，否则整段**静默**丢失（提不出 op 就等于这张卡进化时没效果）：
  //   1. 「发动与【入场曲】相同的能力」42 张：正文没有自己的内容，只记一个指针
  //      replayOnPlay，结算时把 onPlay 的 op 再跑一遍——与【超进化时】的同一套语义，
  //      复制一份正文会让两份随改动漂移。
  //   2. 「本随从进化时，…」：没有【进化时】前缀，isOnPlayClause 认不出这段句子
  //      归哪个时点，于是整段被拒。补成【入场曲】前缀才进得了同一批提取器
  //      （与谢幕曲、回合结束时同一套办法）。
  const evoRaw = String(card.evoText ?? '');
  const evo = evoRaw
    .replace(/【进化时】/g, '【入场曲】')
    .replace(/本(随从|卡牌)进化时[，,]/g, '【入场曲】');
  if (evoRaw) {
    if (/发动与【入场曲】相同的能力/.test(evoRaw)) {
      out.onEvolve = { replayOnPlay: true };
      hits.push('进化时_重放入场曲');
    } else if (evo !== text) {
      const onEvolve = gatedOps(evo, '进化时');
      if (Object.keys(onEvolve).length) out.onEvolve = onEvolve;
    }
  }

  // 【瞬念召唤】：卡面写「在牌组中发动。自己的回合开始时，若…则【瞬念召唤】本卡牌」。
  // 语义按用户裁定简化成「条件满足就直接从牌组召唤到场上」：不付费用、不占手牌。
  //
  // 条件目前只认两种写法，且都必须落到引擎已有的判定词表上：
  //   1. 「本次对战中自己的随从的进化次数为N次或以上」→ src:'counter' key:'evolved'
  //      （奥义/解放奥义用的也是这个计数器）
  //   2. 「本次对战中自己使用的卡牌的原始费用包含A到B所有数值」→ src:'costCoverage'
  //      （判费用**取值覆盖**，不是次数；见 dynamic.js 的 costUsed 位掩码）
  // **抓不到条件就不产出 transcend**：宁可漏算，也不能退化成「每回合无条件拉出来」。
  {
    const tm = text.match(/【瞬念召唤】本卡牌/);
    if (tm) {
      const sent = (text.slice(0, tm.index).match(/[^。\n]*$/) ?? [''])[0];
      const cm = /自己的随从的进化次数为(\d+)次或以上/.exec(sent);
      const cc = /原始费用包含\s*(\d+)\s*到\s*(\d+)\s*所有数值/.exec(sent);
      const cond = cm
        ? { src: 'counter', key: 'evolved', min: Number(cm[1]) }
        : cc
          ? { src: 'costCoverage', from: Number(cc[1]), to: Number(cc[2]) }
          : null;
      if (cond) {
        out.transcend = {
          from: 'deck',
          timing: /自己的回合结束时/.test(sent) ? 'ownTurnEnd' : 'ownTurnStart',
          cond,
          // 「本卡牌返回手牌」：瞬念召唤只是把人拉出来办事，办完回手。
          returnToHand: /本卡牌返回手牌/.test(text),
        };
        hits.push('瞬念召唤');
      }
    }
    // 「本卡牌被【瞬念召唤】时，使自己获得『纹章：X』」——时点切片照抄【谢幕曲】。
    const tseM = text.match(/本卡牌被【瞬念召唤】时[，,]/);
    if (tseM) {
      const body = cutPhase(text.slice(tseM.index + tseM[0].length)).trim();
      if (body) {
        const ops = gatedOps(`【入场曲】${body}`, '瞬念召唤');
        if (Object.keys(ops).length) {
          out.onTranscend = ops;
          hits.push('瞬念召唤时_有效果');
        }
      }
    }
  }

  // 【超进化时】：与【进化时】同构，只是要另付 SEP 才触发。卡面把它包在
  // <sev>…</sev> 里，另一种写法是「本随从超进化时，…」。以前整段不认，
  // 于是 103 张卡（权重 243 套次）的超进化段落全部丢失——这是「真缺 effects」里最大的一块。
  //
  // 与谢幕曲同一套办法：正文补【入场曲】前缀，让 isOnPlayClause 认得出这段句子归这个时点，
  // 条件句照旧交给 splitByGate。「使自己获得『纹章：X』」这类纹章句会被规则层自然丢弃
  // （纹章的能力文本不在卡库里，见纹章缺口），所以不必在这里特判。
  {
    const sevBodies = [...text.matchAll(/<sev>([\s\S]*?)<\/sev>/g)].map((m) => m[1]);
    // 没有 <sev> 包裹但写了【超进化时】的，整段正文当候选。
    if (!sevBodies.length && /【超进化时】/.test(text)) sevBodies.push(text);
    for (const raw of sevBodies) {
      const segM = raw.match(/【超进化时】|本随从超进化时[，,]|本卡牌超进化时[，,]/);
      if (!segM) continue;
      const tail = raw.slice(segM.index + segM[0].length);
      // 「发动与【入场曲】相同的能力」：正文没有自己的内容，只记一个指针，
      // 结算时把 onPlay 的 op 再跑一遍（复制正文会让两份错开）。
      if (/发动与【入场曲】相同的能力/.test(tail)) {
        out.onSuperEvolve = { replayOnPlay: true };
        hits.push('超进化时_重放入场曲');
        break;
      }
      const body = cutPhase(tail, true).trim();
      if (!body) continue;
      const ops = gatedOps(`【入场曲】${body}`, '超进化时');
      if (Object.keys(ops).length) {
        out.onSuperEvolve = ops;
        hits.push('超进化时_有效果');
        break;
      }
    }
    // 【模式】写在 <sev> 段里的卡（10434110）：分支属于超进化时，不是入场曲。
    // 与平铺效果并存时合并进同一个容器；分支自身仍走同一套 extractor（只是补
    // 【入场曲】前缀当通行证，与上面 gatedOps 的写法一致）。
    if (sevBranches.length >= 2) {
      const modes = [];
      let anyMode = false;
      for (const b of sevBranches) {
        const piece = gatedOps(`【入场曲】${modeGateLead}${b[2].replace(/（\d+）/g, '')}`, '超进化时');
        if (Object.keys(piece).length) anyMode = true;
        modes.push(piece);
      }
      // replayOnPlay 是「超进化时重放整段入场曲」的另一套语义，不与模式并存。
      if (anyMode && !out.onSuperEvolve?.replayOnPlay) {
        out.onSuperEvolve = { ...(out.onSuperEvolve ?? {}), modes };
        hits.push('超进化时_模式');
      }
    }
  }

  return hits.length ? { effects: out, hits } : null;
}

/** 对整份卡库跑提取，返回统计与被标注的卡。 */
export function extractAll(cards) {
  // 部族词表随卡库走，必须在任何提取器之前播种（见 seedTribeNames 的注释）。
  seedTribeNames(cards);
  const annotated = [];
  const byRule = new Map();
  for (const rule of RULES) byRule.set(rule.id, 0);
  byRule.set('伤害_打出时', 0);
  byRule.set('召唤_打出时', 0);
  byRule.set('牌组召唤_打出时', 0);
  byRule.set('加入手牌_打出时', 0);
  byRule.set('模式_打出时', 0);
  byRule.set('超进化时_模式', 0);
  byRule.set('爆能强化_打出时', 0);
  byRule.set('爆能强化_仅费用', 0);

  // 召唤目标要靠名字查身材，索引只建一次。
  const byName = new Map();
  for (const c of cards) if (c?.name && !byName.has(c.name)) byName.set(c.name, c);
  const ctx = { byName };

  for (const card of cards) {
    const r = extractEffects(card, ctx);
    if (!r) continue;
    annotated.push({ card, effects: r.effects, hits: r.hits });
    for (const h of r.hits) byRule.set(h, (byRule.get(h) ?? 0) + 1);
  }
  return { annotated, byRule, total: cards.length };
}

// ---- CLI ----
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const write = process.argv.includes('--write');
  const raw = JSON.parse(fs.readFileSync(cardsUrl, 'utf8'));
  const cards = raw.cards ?? raw;
  const { annotated, byRule, total } = extractAll(cards);

  console.log(`卡库 ${total} 张，命中 ${annotated.length} 张（${((annotated.length / total) * 100).toFixed(2)}%）`);
  console.log('\n--- 各规则命中数 ---');
  for (const [id, n] of byRule) console.log(`  ${String(n).padStart(4)}  ${id}`);

  console.log('\n--- 样例（每种规则各 2 张）---');
  const seen = new Map();
  for (const a of annotated) {
    for (const h of a.hits) {
      const list = seen.get(h) ?? [];
      if (list.length >= 2) continue;
      list.push(a);
      seen.set(h, list);
    }
  }
  for (const [id, list] of seen) {
    console.log(`\n[${id}]`);
    for (const a of list) {
      console.log(`  ${a.card.name} (${a.card.cls} ${a.card.cost}费 ${a.card.atk ?? '-'}/${a.card.life ?? '-'})`);
      console.log(`    ${JSON.stringify(a.effects)}`);
    }
  }

  if (write) {
    let n = 0;
    // 卡面派生的合法性关键词：「可以无视【守护】进行攻击」在卡面上不是【】标记，
    // 卡库的 keywords 里自然没有它，但它属于攻击合法性（legality.js 认 ignoreGuard
    // 标记），必须补进 keywords，否则 grantsOf 永远拿不到这个标记。
    for (const card of cards) {
      if (!/无视【守护】/.test(card.text ?? '')) continue;
      const kw = Array.isArray(card.keywords) ? card.keywords : (card.keywords = []);
      if (!kw.includes('无视守护')) kw.push('无视守护');
    }
    // 「1回合可以攻击N次」同理：它是攻击次数的合法性事实，卡库没有字段承载。
    // 只认「本随从自己就有」的那句（独立成句）。前面紧邻「（即「获得「1回合
    // 可以攻击N次」」这种授权句）的跳过——那是给别人的，不该记在本卡身上；
    // <sev> 内的超进化时授予同理剔除，它们不该在召唤当回合就生效。
    for (const card of cards) {
      const t = String(card.text ?? '').replace(/<sev>[\s\S]*?<\/sev>/g, '');
      const m = /(?<!「)1回合可以攻击(\d+)次/.exec(t);
      if (m) card.attackTimes = Number(m[1]);
      else delete card.attackTimes;
    }
    // 先整体清空再赋值：提取器是全量重算，上一轮的 effects 必须丢弃。
    // 否则规则一旦收紧，被剔除的标注会残留在卡库里，probe 读到的仍是脏数据
    // （曾经表现为「已经从规则里删掉的伤害还挂在卡上」）。
    for (const card of cards) delete card.effects;
    for (const a of annotated) {
      a.card.effects = a.effects;
      n += 1;
    }
    fs.writeFileSync(cardsUrl, JSON.stringify(raw, null, 2) + '\n');
    console.log(`\n已写入 ${n} 张卡的 effects → data/cards/sv-cards.json`);
  } else {
    console.log('\n（未写文件；加 --write 才会写回）');
  }
}
