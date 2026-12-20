// 把卡牌 effects 声明展开成「待执行操作」列表。
//
// 为什么放在 core：这是**语义归一化**（声明 → 标准操作），不含任何引擎细节。
// 操作具体打到谁身上、怎么改血量，由 adapter 执行。core 只回答
// 「这句话到底要求做什么动作」。
//
// 与 dynamic.js 的分工：
//   dynamic.js  数值是多少 —— 读计数器、算有效费用、投影身材
//   effects.js  要做什么动作 —— 伤害谁、几点、几个；召唤什么、几个
//
// 纪律：不认识的 target 一律**跳过而不是猜**。漏结算只是低估强度，
// 猜错会让斩杀虚高，代价不对称。

// ---------------------------------------------------------------- 效果登记表
//
// 场面单位**不携带** effects 对象，只带 cardId。原因纯粹是性能：
// 浅模拟每次动作都要派生整个 state，若每个单位都挂着一棵嵌套的 effects 树，
// 派生成本就随场面线性膨胀（实测一次进化时效果的落地让 mock-game 吞吐掉了 12%）。
// 派生走 core/legality.js 的 forkForSim，按需拷贝顶层字段，不再整树深拷。
//
// effects 的内容由卡库决定、对同一 cardId 恒定不变，因此按 cardId 建一张
// 进程级只读表是安全的：谁登记、谁查询，看到的都是同一份。
const CARD_EFFECTS = new Map();

// 卡面**身份**（职业 / 种族），与 effects 分开登记。
//
// 为什么必须另开一张表：检索型效果（「加入手牌 2 张玛纳利亚魔弹」）在 core/tohand.js
// 里就地造手牌，而那条路径拿不到卡库。手牌实体缺 `tribe` 时，所有「种族·类型」限定
// 的降费（琪可进化后的「玛纳利亚·法术 费用-1」）都会静默漏算——静默是因为
// core/damage.js 的纪律写的是「少算好过错算」。这里把身份按 cardId 存一份，
// 让 tohand.js 造的牌和卡库投影出来的牌字段一致。
//
// 登记不要求 `c.effects`：token 往往没有 effects（魔弹就不是「有效果的卡」），
// 但它们恰恰是最需要 tribe 的那批。
const CARD_META = new Map();

/** 登记一张卡（或一组卡）的 effects。重复登记同一 cardId 是幂等的。 */
export function rememberEffects(cardOrList) {
  if (!cardOrList) return;
  // 兼容卡库包装对象：knowledge/cards.js 的 loadCards() 返回 { cards, byId, ... }，
  // 直接把返回值丢进来时别把整库当成一张卡静默跳过——那会让所有进化时效果全部失声。
  if (!Array.isArray(cardOrList) && Array.isArray(cardOrList.cards)) {
    rememberEffects(cardOrList.cards);
    return;
  }
  const list = Array.isArray(cardOrList) ? cardOrList : [cardOrList];
  for (const c of list) {
    const id = c?.cardId ?? c?.id;
    if (id == null) continue;
    // 身份先登记（不依赖 effects），后面的 effects 登记保持原样。
    if (c && typeof c === 'object') {
      CARD_META.set(String(id), {
        cls: typeof c.cls === 'string' ? c.cls : '',
        tribe: [].concat(c.tribe ?? []),
      });
    }
    if (!c.effects) continue;
    CARD_EFFECTS.set(String(id), c.effects);
  }
}

/** 按 cardId 取卡面身份（职业 / 种族）。没登记过返回 undefined。 */
export function cardMetaOf(cardId) {
  if (cardId == null) return undefined;
  return CARD_META.get(String(cardId));
}

// ------------------------------------------------------------ 卡表补丁（手工修正）
//
// data/cards/sv-cards.json 是自动生成的，手工修正写回去会在下次生成时被覆盖。
// 所以「卡面写着、但卡表 effects 没表达出来」的规则在这里按 cardId 补。
//
// 两条纪律：
//   1. 补丁只**增**不**删**：拿到卡表原 effects 后合并，卡表已经有了的键不动。
//      补丁出现本身就是一个 bug 声明——卡表生成器该修的那天，对应条目要删掉。
//   2. 结果必须**引用稳定**：expandEffects 按对象身份做缓存，每次调用新建对象会让
//      缓存全失效，rollout 十万级节点评估直接被拖死（见下面的 EFFECT_PATCH_CACHE）。
const CARD_EFFECT_PATCH = new Map([
  // 10503210 大遊戯世界（1 费护符，【吟唱_5】）
  //   卡面：「自己使用其他卡牌时，若战场上有原始费用为 X 的其他卡牌，
  //          则本护符的倒计数-1。X 为使用的卡牌的原始费用。」
  //   卡表只有 countdown:5 与 lastWords.draw2，**递减通道整条缺失**，于是它必须硬熬
  //   5 个回合才谢幕——实测 T7 打出，到 T11 终局一次牌都没抽到（用户报的第 4 条）。
  //   这里只留标记；真正的扫场与递减在 adapter（mock-game 的 applyOwnCardPlayedCountdown）。
  ['10503210', (base) => ({
    ...base,
    onOwnCardPlayed: { countdownDec: [{ matchPlayedOriginalCost: true }] },
  })],

  // 10614120 古舊天槍·薩莎妮德（1 费随从）
  //   卡面：「【入场曲】信仰值-10，将 1 张『天枪深渊』加入手牌。
  //          使自己的信仰获得『自己的随从进化时，对对手的主战者造成 1 点伤害』。【虹吸】」
  //   引擎没有「信仰值」这个独立资源，但它在规则上就是**本局的进化次数**——
  //   player.counters.evolved 每次进化 +1，与「信仰值」同源。所以直接用 counter 门槛表达，
  //   不新造机制（新造就要同时接进 gateSatisfied / counters 声明 / 投影三处，
  //   而这三处对同一个数会给出三个答案的风险远大于收益）。
  //   一局进化满 10 次极罕见 ⇒ 入场曲默认不发动，与用户裁定的「信仰默认不触发」一致。
  //   注：卡面后半句「信仰获得『进化时打脸 1 点』」仍未实现——它需要信仰这个被赋予的
  //   监听器，而该监听器只在门槛成立（即本局进化≥10）之后才有意义，此路径现实中不可达。
  ['10614120', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      toHand: (base.onPlay?.toHand ?? []).map((s) => ({
        ...s,
        gate: { src: 'counter', key: 'evolved', min: 10 },
      })),
    },
  })],
  // 10954120 伽罗塔德 对 泽特：补齐模式0自伤2与模式1敌全场打8
  ['10954120', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      modes: [
        {
          ...(base.onPlay?.modes?.[0] ?? {}),
          damage: [{ to: 'selfLeader', amount: 2 }],
        },
        {
          ...(base.onPlay?.modes?.[1] ?? {}),
          damage: [{ to: 'enemyFollowerAll', amount: 8 }],
        },
      ],
    },
  })],
  // 10603210 黑暗次元：自己回合结束时对所有非侵蚀者随从造成2点伤害
  ['10603210', (base) => ({
    ...base,
    onTurnEnd: {
      damage: [{ to: 'allFollower', amount: 2, where: { excludeTribe: '侵蚀者' } }],
    },
  })],
  // 10704110 特殊目标·海雷姆哈妮：攻击随从时给交战对手挂无法攻击与自己回合结束消失
  ['10704110', (base) => ({
    ...base,
    onAttack: {
      ...(base.onAttack ?? {}),
      grant: [
        ...(base.onAttack?.grant ?? []),
        { to: 'attackTarget', keyword: '无法攻击随从或主战者', count: 1, requiresUnitTarget: true },
      ],
      expire: [
        { to: 'attackTarget', mode: 'vanish', at: 'ownTurnEnd', count: 1, requiresUnitTarget: true },
      ],
    },
  })],
  // 10674110 恶劣的纯心·卡密希拉：补召唤1个拙劣的人偶（5费）及己方5费以上其他随从入场自动进化
  ['10674110', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      summon: [
        ...(base.onPlay?.summon ?? []),
        {
          cardId: '10672110',
          name: '拙劣的人偶',
          cost: 5,
          attack: 2,
          health: 1,
          count: 1,
          keywords: ['入场曲'],
        },
      ],
    },
    onUnitEnter: {
      allyOther: {
        selfEvolve: [{ to: 'entrant', times: 1, mode: 'normal', when: { minCost: 5 } }],
      },
    },
  })],
  // 10924110 逆行的罪人·巴巴洛丝：先使已有海盗旗倒计数-5，再召唤倒计数为2(7-5)的新海盗旗
  ['10924110', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      summon: (base.onPlay?.summon ?? []).map((s) =>
        s?.name === '令人战栗的海盗旗' ? { ...s, countdown: 2 } : s,
      ),
      amuletCountdown: [{ name: '令人战栗的海盗旗', delta: -5, count: 99 }],
    },
  })],
  // 10974120 弹哭的变貌·艾兹伊甸：己方创造物随从入场时随机破坏1个敌方随从
  ['10974120', (base) => ({
    ...base,
    onUnitEnter: {
      ally: {
        destroy: [{ to: 'enemyFollowerRandom', count: 1, when: { tribe: '创造物' } }],
      },
    },
  })],
  // 10754120 死亡主持人·马克米朗：己方回合己方亡者随从入场+1/+0+突进+守护并打敌主战者1
  ['10754120', (base) => ({
    ...base,
    onUnitEnter: {
      ally: {
        buff: [{ to: 'entrant', deltaAttack: 1, deltaHealth: 0, when: { tribe: '亡者', ownTurn: true } }],
        grant: [
          { to: 'entrant', keyword: '突进', count: 1, when: { tribe: '亡者', ownTurn: true } },
          { to: 'entrant', keyword: '守护', count: 1, when: { tribe: '亡者', ownTurn: true } },
        ],
        damage: [{ to: 'enemyLeader', amount: 1, when: { tribe: '亡者', ownTurn: true } }],
      },
    },
  })],
  // 10863210 同窗好友：场上有超进化随从时追加1点回复（与原有普通进化分支合计2点）
  ['10863210', (base) => ({
    ...base,
    onTurnEnd: {
      ...(base.onTurnEnd ?? {}),
      heal: [
        ...(base.onTurnEnd?.heal ?? []),
        { to: 'selfLeader', amount: 1, gate: { src: 'boardHas', evolved: 'super' } },
      ],
    },
  })],
  // 10711120 精灵陷阱师：选择1张手牌返回牌组
  ['10711120', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      returnHandToDeck: [{ count: 1 }],
    },
  })],
  // 10853310 改变的流向：1张手牌返牌组 + 抽2（超进化解禁回合费用-1）
  ['10853310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      returnHandToDeck: [{ count: 1 }],
      draw: [
        { count: 2, costDelta: -1, gate: { src: 'superEvolveUnlocked' } },
        { count: 2, gate: { src: 'superEvolveUnlocked', negate: true } },
      ],
    },
  })],
  // 10832110 快乐绽花·萨米&玛莉：追加对手抽1
  ['10832110', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      draw: [...(base.onPlay?.draw ?? []), { to: 'foe', count: 1 }],
    },
  })],
  // 10773310 瞬移斩击：对敌方全场随从造成进入战场创造物种数伤害
  ['10773310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      damage: [
        { to: 'enemyFollowerAll', amountSpec: { ref: 'enterTribeDistinct', tribe: '创造物' } },
        ...(base.onPlay?.damage ?? []),
      ],
    },
  })],
  // 10922310 燃尽之缘：若本牌费用为3，将1张1费燃尽之缘加入手牌
  ['10922310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      toHand: [
        {
          cardId: '10922310',
          name: '燃尽之缘',
          type: 'spell',
          cost: 1,
          count: 1,
          gate: { src: 'cardCostEq', value: 3 },
        },
      ],
    },
  })],
  // 10771310 跑酷：己方入场创造物>=3种时改为全模式
  ['10771310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      modesAllGate: { src: 'enterTribeDistinct', tribe: '创造物', min: 3 },
    },
  })],
  // 10962310 铭刻之约：己方场上存在原始费用>=6的卡牌时改为全模式
  ['10962310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      modesAllGate: { src: 'ownCardCost', min: 6 },
    },
  })],
  // 10623310 惨烈的天剑：爆能强化3改为全模式
  ['10623310', (base) => ({
    ...base,
    enhance: {
      ...(base.enhance ?? {}),
      allModes: true,
    },
  })],
  // 10633310 魔恋的天晶：模式0天晶魔手带疾驰 + 爆能强化6改为全模式
  ['10633310', (base) => ({
    ...base,
    onPlay: {
      ...(base.onPlay ?? {}),
      modes: [
        {
          ...(base.onPlay?.modes?.[0] ?? {}),
          summon: (base.onPlay?.modes?.[0]?.summon ?? []).map((s) => ({
            ...s,
            keywords: ['突进', '疾驰'],
          })),
        },
        ...(base.onPlay?.modes?.slice(1) ?? []),
      ],
    },
    enhance: {
      ...(base.enhance ?? {}),
      allModes: true,
    },
  })],
  // 10923310 黄金时代：爆能强化6改为召唤2张旗帜与敌全场打4
  ['10923310', (base) => ({
    ...base,
    enhance: {
      cost: 6,
      replaceOnPlay: true,
      onPlay: {
        damage: [{ to: 'enemyFollowerAll', amount: 4 }],
        summon: [{ cardId: '90021210', name: '令人战栗的海盗旗', count: 2, type: 'amulet', countdown: 7 }],
      },
    },
  })],
  // 10903210 混沌监狱·阿兹弗特：用齐1-8费后回合结束自毁，谢幕曲先亡者召还4种再全体+3/+3
  ['10903210', (base) => ({
    ...base,
    onTurnEnd: {
      destroy: [{ to: 'selfCard', gate: { src: 'costCoverage', from: 1, to: 8 } }],
    },
    lastWords: {
      undeadReturn: [{ cost: 99, count: 4 }],
      buff: [
        ...(base.lastWords?.buff ?? []).map((b) => ({
          ...b,
          afterUndeadReturn: true,
        })),
      ],
    },
  })],
]);

/** 补丁结果缓存：键是 cardId，值是「原 effects 身份 + 打过补丁的 effects」。 */
const EFFECT_PATCH_CACHE = new Map();

/** 按 cardId 取 effects。没登记过返回 undefined——调用方据此退化为「无效果」。 */
export function effectsFor(cardId) {
  if (cardId == null) return undefined;
  const key = String(cardId);
  const base = CARD_EFFECTS.get(key);
  const patch = CARD_EFFECT_PATCH.get(key);
  if (!patch) return base;
  // 卡表被重新登记过（同一 cardId 换了对象）时补丁要跟着重算，否则会拿到旧 base 的派生。
  const hit = EFFECT_PATCH_CACHE.get(key);
  if (hit && hit.base === base) return hit.effects;
  const effects = patch(base ?? {});
  EFFECT_PATCH_CACHE.set(key, { base, effects });
  return effects;
}

/**
 * 统一取 effects：卡库条目自带 effects 就用自带的，手牌卡 / 场面单位只带 cardId
 * 则查登记表。所有调用点都走这里，避免「有的地方带字段、有的地方查表」这种
 * 半迁移状态——那种状态最典型的症状就是效果在对局里静默失效。
 */
export function effectsOf(cardOrId) {
  if (!cardOrId) return undefined;
  if (typeof cardOrId !== 'object') return effectsFor(cardOrId);
  // 「使其失去所有能力」（silence）：被沉默的单位，卡面上的**任何时点**能力都不再发动
  // ——入场曲早已结算过（不影响），但【谢幕曲】【攻击时】【交战时】【启动】【进化时】
  // 全都必须失效。判据只能放在这里：effectsOf 是所有能力查询的唯一入口，放到各时点
  // 调用点去判，漏一个就等于沉默在那个时点静默失效（谢幕曲照样抽牌、攻击时照样打）。
  // 刻意**不删** unit.effects / 不改 cardId：沉默是可恢复的状态标记，删字段会把
  // 「沉默前是什么」也一起丢掉，回放与调试都对不上。
  if (cardOrId.silenced === true) return undefined;
  let res;
  if (cardOrId.effects) {
    const key = String(cardOrId.cardId ?? cardOrId.id ?? '');
    // 库内原卡 / 测试辅助若直拷了未打补丁的 card.effects，命中补丁表时优先返回补丁版；
    // 若调用方传入了自定义合成对象（!== CARD_EFFECTS.get(key)），保留其自定义声明。
    if (key && CARD_EFFECT_PATCH.has(key) && cardOrId.effects === CARD_EFFECTS.get(key)) {
      res = effectsFor(key);
    } else {
      res = cardOrId.effects;
    }
  } else {
    res = effectsFor(cardOrId.cardId ?? cardOrId.id);
  }
  if (cardOrId.noLastWords === true && res && typeof res === 'object' && res.lastWords !== undefined) {
    const { lastWords: _dropped, ...rest } = res;
    return rest;
  }
  return res;
}

/** 引擎必须认识的 damage target 词表。提取器的输出必须全部落在这里面。 */
export const DAMAGE_TARGETS = Object.freeze([
  'enemyLeader',
  'selfLeader',
  'bothLeader',
  // 「对生命值最小的所有主战者造成N点伤害」（残虐的炸裂）：先比较两边的**当前**生命值，
  // 并列最小就两边都吃。它不是「对敌方」，自己血少时这张卡会打自己——所以不能
  // 折成 enemyLeader。结算在 core/damage.js 的 switch(op.to) 里，两个引擎共用同一个
  // applyDamageOps，加词就够，不必各写一份。
  //
  // 这个词曾经只存在于 damage.js 的分支里、不在本词表里，于是展开期在下面的
  // TARGET_SET 校验处静默丢弃，卡牌在场上完全无效：结算方写好了、入口却关着。
  // logs/_probe_effect_consumers.mjs 的词表校验就是为这类「两边不同步」设的。
  'lowestLeader',
  'enemyFollowerAll',
  'enemyFollowerRandom',
  'enemyFollowerChosen',
  'enemyAnyChosen',
  // 「随机对 1 个随从或主战者造成 X 点伤害」：候选池是敌方随从 **加上** 主战者，
  // 空场时必定打脸。与 enemyFollowerRandom 的区别只在池子里多了主战者这一项。
  'enemyTargetRandom',
  'allFollower',
  'otherFollowerAll',
  'enemyAll',
  // 【攻击时】专用：本次攻击的交战对手。它不是「挑一个」，而是攻击事实本身，
  // 所以结算方必须把这次攻击的目标传进来（见 core/damage.js 的 opts.attackTarget）。
  'attackTarget',
  // 「选择战场上的 1 张卡」——敌我双方都合法，具体指谁由动作的 targetZone 决定。
  'boardCardChosen',
]);

const TARGET_SET = new Set(DAMAGE_TARGETS);

/**
 * 引擎必须认识的 destroy target 词表。
 *
 * 破坏与伤害是两种不同的事：伤害看血量，破坏不看血量。一个 1 点伤害的解场
 * 打不死 5/5，但「破坏」能——把它们混成一个 op 会让评分严重低估破坏类解场。
 * 词表刻意只收「能确定是谁」的形态，带费用/攻击力门槛的一律不进来。
 */
export const DESTROY_TARGETS = Object.freeze([
  'enemyFollowerChosen',
  'enemyFollowerRandom',
  'selfFollowerChosen',
  'selfFollowerRandom',
  // 【攻击时】「破坏交战对手」：目标由这次攻击本身决定，结算期才知道。
  'attackTarget',
  // 【攻击时】「随机N个非交战对手的随从」：随机池要**排除**本次攻击的交战对手。
  // 单独一个词而不是加参数，是因为排除源（attackTarget）只有结算期才存在；
  // 折成 enemyFollowerRandom 会让同一次攻击破坏两个单位。
  'randomEnemyFollowerExceptAttackTarget',
  // 「破坏战场上的随机N个**其他**随从」：敌我双方都要进随机池，但要排除正在结算的自己。
  // 卡面写「战场上的」不写「对手的」时是两侧通杀（充实的《恋人与节制》），
  // 折成 enemyFollowerRandom 会漏掉自己这边、折成 allFollower 会把本体也一起炸掉。
  'otherFollowerRandom',
  // 「消失」类：全场铺开，不需要选目标，所以词表本身能确定是谁。
  'otherFollowerAll',
  'allFollower',
  'enemyFollowerAll',
  'selfFollowerAll',
  // 「破坏自己的战场上的其他所有卡牌」：卡面写的是**卡牌**，不是随从——
  // 护符在 amulets 数组里、不进 board，只走 selfFollowerAll 会白留一地护符。
  // 也不能直接复用 otherFollowerAll（那是敌我双方的其他随从）。
  'selfOtherCardAll',
  // 「使对手的战场上的所有与其同名的随从消失」：同名基准是**本源自己**
  // （打出/超进化的那张卡）。名字在库里有，但结算期才知道本源是哪只
  // （超进化时结算时 selfUnit 才存在），所以只能用一个目标词让结算方去比。
  'enemyFollowerSameName',
  'allAmulet',
  'enemyAmuletAll',
  'selfAmuletAll',
  // 「使自己的战场上的证据-N」（90001210 神域的物证 / 11003210 理想国·涅格尔赫亚的启动、
  // 11073310 最凶恶的收容）：按 where.tribe 从自己的护符区挑 count 张离场。
  // 缺这一条时整个 op 在展开期被 DESTROY_SET 过滤掉——启动只抽牌不消耗证据，
  // 而 11003210 的 onVanish 回血也就永远不会发生（静默少算，不报错）。
  'selfAmuletPick',
  // 「选择战场上的 1 张卡」：敌我随从都可能是目标，由动作的 targetZone 指定。
  'boardCardChosen',
  // 监听器里的两段式：「对手的随从进入战场时，破坏该随从」——「该随从」是**入场者**，
  // 由结算方以 opts.entrant 传入；拿不到就不结算，绝不退回监听者自己。
  'entrant',
  // 「破坏该随从和本卡牌」的「本卡牌」：监听者/打出者自己（护符常见）。
  'selfCard',
]);

const DESTROY_SET = new Set(DESTROY_TARGETS);

/**
 * 引擎必须认识的「使其失去所有能力」(silence) target 词表。
 *
 * 只收**落点完全确定**的形态：「选择…1 个随从」与「所有随从」都能确定是谁，
 * 带费用/攻击力限定的不进来（与 DESTROY_TARGETS 同一条纪律）。
 *
 * 沉默与伤害**同批**结算（core/damage.js 的 applyDamageOps），并且必须排在
 * 同一张卡的伤害段之前——卡面语序是「使其失去所有能力，对其造成N点伤害」，
 * 顺序反了【屏障】还在，那一段伤害会被完全抵消，属于算错而不是少算。
 */
export const SILENCE_TARGETS = Object.freeze([
  'enemyFollowerChosen',
  'selfFollowerChosen',
  'boardCardChosen',
  'enemyFollowerAll',
  'selfFollowerAll',
  'selfUnit',
]);

const SILENCE_SET = new Set(SILENCE_TARGETS);

/**
 * 「受到的伤害 +N」的 target 词表（10474120 唯一王者·别西卜）。
 *
 * 只有主战者能承载这条状态，所以词表只有两边的主战者。落点写错的代价是不对等的
 * ——把「使对手的主战者…」落到自己身上，等于凭空给自己加伤，所以词表外的 to
 * 一律整条不结算，绝不猜。
 */
export const LEADER_DAMAGE_UP_TARGETS = Object.freeze(['foeLeader', 'selfLeader']);

const LEADER_DAMAGE_UP_SET = new Set(LEADER_DAMAGE_UP_TARGETS);

/**
 * 引擎必须认识的「返回手牌」target 词表。
 *
 * 回手与破坏/消失是三件不同的事：破坏进墓地并触发【谢幕曲】，消失什么都不触发，
 * 回手则是**离场但没死**——处理掉目标、把手牌还回去，墓地与谢幕曲都不许碰。
 * 混成 destroy 会凭空给对手记一笔死亡名册（亡灵/亡者召还类效果会因此算多），
 * 把回手当成「伤害到 0 血」还会顺手触发「被破坏时」的监听句。
 *
 * 「选择自己的战场上的1张其他卡牌」（`selfOtherCardChosen`，可含护符）单列，
 * 因为它跨 board/amulets 两个数组，chosenTarget 的索引会有两义。
 * 收它的方式是**不收 pin**：这个词永远走结算期的自动挑法（先随从后护符、各自挑最弱），
 * 玩家/决策层的 `chosenTarget` 贴不上来（`pinZone` 对它恒返回 null）。
 * 少算的是「精确选中哪一张」，而不是「能不能弹」——只有护符可弹的场面也能弹。
 */
export const BOUNCE_TARGETS = Object.freeze([
  // 「选择对手的战场上的1个随从，使其返回手牌」
  'enemyFollowerChosen',
  // 「选择自己的战场上的1张其他随从，使其返回手牌」
  'selfFollowerChosen',
  // 「选择自己的战场上的1张其他卡牌，使其返回手牌」——含护符，无 pin（见上）
  'selfOtherCardChosen',
  // 「使对手的战场上的所有随从返回手牌」
  'enemyFollowerAll',
  // 「本随从/本卡牌返回手牌」
  'selfCard',
]);

const BOUNCE_SET = new Set(BOUNCE_TARGETS);

/**
 * 引擎必须认识的资源回复词表。
 *
 * `maxPp` 是「使能量点最大值+N」（ramp），会同时抬高本回合可用 PP；
 * `pp` 只是补充当前回合余额，上限仍受 maxPp 约束。
 * 进化点分两种：`ep` 普通进化点、`sep` 超进化点。
 */
export const RESTORE_WHAT = Object.freeze(['pp', 'maxPp', 'ep', 'sep']);

const RESTORE_SET = new Set(RESTORE_WHAT);

/**
 * 引擎必须认识的 buff target 词表。
 *
 * 身材增减和伤害是两回事：伤害打完可能不死，减血减到 0 才死；
 * 而 +1/+1 会改变后续所有交换的结果。混进 damage 会把「buff」算成「打自己人」。
 * deltaAttack / deltaHealth 允许为负——「-0/-3」也是同一类操作。
 */
export const BUFF_TARGETS = Object.freeze([
  'enemyFollowerChosen',
  'enemyFollowerAll',
  'selfFollowerChosen',
  'selfFollowerAll',
  // 「随机 1 个自己的随从」：目标由系统抽，玩家无权指定，所以它必须与 *Chosen
  // 分开列——两者的差别不是修辞，而是「能不能被 AI 挑」。抽样本身在
  // core/damage.js 里按身材排序取前 N（确定性，同种子可复现）。
  'selfFollowerRandom',
  // 「使自己的战场上的**从左起的** N 个随从+1/+0」（11043310 俯瞰的目光）：
  // 「从左起」是位置顺序，不是随机、也不是玩家指定——AI 既不该偷看随机结果，
  // 也不该为它多一个动作维度。所以单独一个词，由结算方按 board 数组序取前 N 个。
  'selfFollowerLeftmost',
  'otherSelfFollowerAll',
  'selfUnit',
  'boardCardChosen',
  // 「自己的随从进入战场时，使其-1/-1」里的「其」是**入场者**，不是监听者。
  // 由结算方以 opts.entrant 传入；拿不到就不结算，绝不退回监听者自己
  // （给监听者加身材是误算，比漏算危险）。
  'entrant',
  // 「使自己的牌组中的所有随从+1/+1」：目标不在场上，而在牌库里。
  // 它必须和上面那些分开——core/damage.js 的结算管线只拿得到两个 player 对象，
  // 牌库在 mock 引擎的 ctx.piles 里。所以这个目标展开成 op:'deckBuff'，
  // 由 core/deck.js 的 applyDeckOps 落账。
  'selfDeckFollowerAll',
]);

const BUFF_SET = new Set(BUFF_TARGETS);

/** 目标是否指向牌库（而不是场面/手牌）。是则展开成 op:'deckBuff'。 */
const isDeckTarget = (to) => typeof to === 'string' && to.startsWith('selfDeck');

/**
 * 引擎必须认识的 grant target 词表。
 *
 * 关键词授予改的是**合法动作集合**（疾驰让刚上场的随从当回合能打脸，
 * 守护改掉对手的进攻路线），比单纯的身材变化影响更大。
 * 关键词本身以中文名入库，由 ruleset.grantsOf 在运行期翻成场面标记——
 * 引擎不认关键词字面，只认 marks。
 */
export const GRANT_TARGETS = Object.freeze([
  'selfUnit',
  'selfFollowerChosen',
  'selfFollowerAll',
  'selfFollowerRandom',
  // 「从左起的 N 个」与 buff 侧同一个词：授予与加身材经常是同一句话的上下半句
  // （「使其+1/+0并获得【守护】」），两侧的目标词表必须同步，否则一半会静默丢。
  'selfFollowerLeftmost',
  'otherSelfFollowerAll',
  'enemyFollowerChosen',
  'enemyFollowerAll',
  // 「使对手的战场上的随机X个攻击力为4或以下的随从获得…」：随机授予。
  // 计数可以是动态的（X为自己的纹章数），筛选靠同条目的 where。
  'enemyFollowerRandom',
  'boardCardChosen',
  // 【攻击时】「使交战对手获得…」：由结算方以 opts.attackTarget 传入（同 damage/destroy）。
  'attackTarget',
  // 「自己的其他随从进入战场时，**使其**获得【突进】」：目标不是监听者自己，
  // 而是刚刚入场的那个单位。这个目标只对监听器时点有意义，运行时由
  // applyDamageOps 的 opts.entrant 解析；不在监听时点上取不到就整条不结算。
  'entrant',
]);

const GRANT_SET = new Set(GRANT_TARGETS);

/**
 * 「1回合可以攻击N次」的目标词表。
 *
 * 不并进 GRANT_TARGETS：关键词由 ruleset.grantsOf 翻成 marks，而攻击次数是**数值**
 * （attacksPerTurn / attacksLeft），落点完全不同。目前唯一来源是纹章
 * 「飞跃的姐妹·贝尔迪俪亚&卡诗黛儿」——body 只涉及自己的随从，所以词表刻意窄。
 */
export const ATTACK_TIMES_TARGETS = Object.freeze([
  'selfUnit',
  'selfFollowerChosen',
  'selfFollowerAll',
  'otherSelfFollowerAll',
  'enemyFollowerAll',
  // 监听时点（「自己的…随从攻击随从时，使其…」）的目标是入场者/攻击者本身。
  'entrant',
]);

const ATTACK_TIMES_SET = new Set(ATTACK_TIMES_TARGETS);

/**
 * 引擎必须认识的「变身」目标词表。
 *
 * 变身和 buff 的差别不只是身材：它换掉的是**整张卡**——卡名、卡号、关键词、
 * 之后的【启动】/【谢幕曲】全部跟着换。当成 +N/+M 处理会同时算错三件事。
 * 目前只收「选择战场上的 1 张卡」这一种形态，随机变身与指定手牌变身都不在词表内。
 */
export const TRANSFORM_TARGETS = Object.freeze([
  'boardCardChosen',
  'selfFollowerChosen',
  'enemyFollowerChosen',
  // 「使战场上的其他所有随从变身为『X』」（10553110 致命掠夺者）：敌我双方除本源之外
  // 全在范围内。范围由词表定死，没有「选哪个」的自由，所以不需要 pin。
  'otherFollowerAll',
  // 「使自己的战场上的所有随从分别变身为…」（10533310 壮美的明越花）：只含己方，
  // **含本源自己**——卡面没有「其他」，与上一条是措辞差异即规则差异的老例子。
  'selfFollowerAll',
]);

const TRANSFORM_SET = new Set(TRANSFORM_TARGETS);

/**
 * 回复的合法目标。主战者回血直接影响「对手能不能斩杀我」，
 * 是 scoreAction 里 selfDamage 项和后续存活判断的输入，不能只当文案。
 */
export const HEAL_TARGETS = Object.freeze(['selfLeader', 'selfUnit', 'selfFollowerAll']);

const HEAL_SET = new Set(HEAL_TARGETS);

/**
 * 主战者**生命值最大值**的增减。
 *
 * 与回血（heal）分家：回血是在上限之内补当前血量，回合结束不会掉回去；改上限
 * 改的是整局的斩杀线本身——上限降下去之后，对手回到 20 血的路就被堵死了。
 * 只收两个落点：卡面要么写「使对手的主战者…最大值-2」，要么写自己的主战者。
 */
export const LEADER_MAX_TARGETS = Object.freeze(['selfLeader', 'enemyLeader', 'allLeader']);

const LEADER_MAX_SET = new Set(LEADER_MAX_TARGETS);

/**
 * 「到特定时点就离场」的目标词表。
 *
 * 与破坏（destroy）的区别在**什么时候**离场：破坏是当场结算，这种是给单位挂一个
 * 到期标记，到点上才走。目前只有一种时点「自己的回合结束时」（纹章：安息的继承者·妃花
 * 给对手随从挂的「自己的回合结束时，使本随从消失」），所以目标空间与关键词授予完全一致——
 * 这句话的 grant 和 expire 必须落在**同一批**单位上（见 applyDamageOps 的说明）。
 */
export const EXPIRE_TARGETS = GRANT_TARGETS;

const EXPIRE_SET = new Set(EXPIRE_TARGETS);

/**
 * 「回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害」的目标词表。
 *
 * 与 expire 同一类（挂一份债、到持有者回合结束才兑现），所以目标词也是同一批候选；
 * 但**只收结算方 core/damage.js 的 applyGrantTurnEndOp 真的实现过的那几个**。
 * 提取期多收一个词，就等于允许数据里写一条谁都认不出的 op——那种 op 会被结算方
 * 的 switch 兜底静默吃掉，卡面看起来补齐了、实际一点都不生效。
 */
const TURN_END_TARGETS = Object.freeze([
  'enemyFollowerChosen',
  'enemyFollowerRandom',
  'enemyFollowerAll',
  'boardCardChosen',
  'selfUnit',
]);

const TURN_END_TARGET_SET = new Set(TURN_END_TARGETS);

/**
 * 「发动本随从的【入场曲】」最多重放几层（10604110 恐惧的象征·欧米伽奥提普）。
 *
 * 卡面没有次数限制，而它自己就在入场曲的随机候选里——每一次重放都有相当概率再抽到
 * 那一支，理论上是无界的（只是每层概率递减）。真实对局同样需要实现方封顶，所以这里
 * 明确取 2 层：方向上是**少算**（更深的偶然收益拿不到），不会凭空造出卡面没有的效果。
 * 设成 0 就等于完全不核对这条语句，留作探针测「封顶确实生效」的开关。
 */
const REPLAY_ON_PLAY_LIMIT = 2;

/**
 * 目标池筛选（`spec.where`）：「随机X个**攻击力为4或以下**的随从」里加粗的那部分。
 *
 * 随机/全体类目标没有「选哪个」的自由，但「谁在池子里」是硬规则——不筛就会把
 * 8 攻的大怪一起贴上。这里只做字段白名单校验，语义交给 core/damage.js 的 filterPool：
 * 本文件手上没有场面，判不了攻击力，也不该判。
 */
function whereOf(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const out = {};
  for (const k of ['maxAttack', 'minAttack', 'maxHealth', 'minHealth']) {
    const v = Number(spec[k]);
    if (Number.isFinite(v)) out[k] = v;
  }
  if (typeof spec.lastWords === 'boolean') out.lastWords = spec.lastWords;
  // 种族与具名：卡面「使自己的战场上的所有妖精·随从获得【毁灭】」「使自己的战场上的
  // 所有『霸道之金龙』获得【疾驰】」。这两种限定以前一律拒收（见 extractGrant 的
  // `·随从` 守卫），因为静态取「全体」会给不该贴的单位也贴关键词——污染斩杀计算。
  //
  // 现在改为**带条件地收**：限定词必须原样进 where，由 core/damage.js 的 filterPool
  // 在结算期按单位真身判断。判据是数据不是修辞——单位上 tribe 是数组、name 是字符串，
  // 都在 project() 之外的真实对象上，所以这里只做字段白名单，不猜语义。
  //
  // 职业限定（「皇家护卫·随从」）不走这里：它已经有专门的 `op.cls` 通道，
  // 且用前缀匹配处理「库里写皇家、卡面写皇家护卫」。两条通道并存会是两套真相。
  if (typeof spec.tribe === 'string' && spec.tribe.trim()) out.tribe = spec.tribe.trim();
  if (typeof spec.excludeTribe === 'string' && spec.excludeTribe.trim()) out.excludeTribe = spec.excludeTribe.trim();
  if (typeof spec.name === 'string' && spec.name.trim()) out.name = spec.name.trim();
  // 系列名（「巨像·随从」「式神·随从」）：卡面指的是名字里带这个词的一族，不是某一张卡。
  // 所以它必须和上面的 `name` 分开——`name` 是精确相等（挡「金龙/银龙」诱饵），
  // 这一条是包含匹配。两条通道并存不是两套真相，而是两种不同的卡面措辞。
  if (typeof spec.nameIncludes === 'string' && spec.nameIncludes.trim()) {
    out.nameIncludes = spec.nameIncludes.trim();
  }
  // 「受伤的随从」（10341120 风雪龙人「破坏对手的战场上的所有受伤的随从」）：
  // 判据是「当前血量 < 上限」，这只有在场面对象上才成立，所以同样只搬标位。
  if (typeof spec.damaged === 'boolean') out.damaged = spec.damaged;
  // 关键词限定（「破坏对手的战场上的随机2个拥有【守护】的随从」10874110）：
  // 关键词是中文字面（「守护」），与单位的 keywords 数组同源；这里只搬标位，
  // 由 filterPool 结算期按 `u.keywords.includes` 判——与 tribe/name 同一套口径。
  if (typeof spec.keyword === 'string' && spec.keyword.trim()) out.keyword = spec.keyword.trim();
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 把一份 effects 声明展开成操作列表。
 *
 * @param {object|null} effects  卡库里的 effects 字段
 * @param {object} [opts]
 * @param {number} [opts.chosenTarget] 玩家为「选择 N 个」类效果指定的场面索引（指 `chosenZone` 那个数组）。
 *        不传则维持旧的自动降级（打血最少的），传了就按玩家选的那个打。
 * @param {string} [opts.chosenZone] `chosenTarget` 指的是哪个区：'foe'（缺省，对手随从）或 'own'
 *        （自己随从）。「选择战场上的 1 张卡」类效果两边都可能是目标，靠这个区分——
 *        不带这个字段时一切照旧，所以旧调用方行为不变。
 * @param {string} [opts.phase] 'onPlay'（默认）、'onEvolve'、'onSuperEvolve'、'onTranscend'、'onActivate' 或 'onDeath'——同一个提取器
 *        产出多份，触发时点不同，结算入口也不同。'onDeath' 读的是【谢幕曲】，'onTranscend' 读的是【瞬念召唤】被召唤时的能力。
 * @param {number} [opts.modeIndex] 这张牌带【模式】时，玩家选了第几个分支（0 起）。
 *        不传则取第 0 个；超出范围也回落到第 0 个，而不是把全部分支都结算。
 * @param {number[]} [opts.modeIndexes] 「【模式】选择2个能力发动」这类**多选**的【模式】：
 *        玩家同时选了哪几个分支（0 起，顺序无关，重复会自动去掉）。
 *        一旦传了这个非空数组就按它选，`opts.modeIndex` 被忽略；越界下标直接丢掉，
 *        全部越界才回落到第 0 个（与单选同一条兜底纪律：宁可少算，不可全结算）。
 * @returns {Array<object>} 操作列表，按 op 字段区分：
 *   { op:'damage', to, amount, count, chosenTarget? }  伤害（见 core/damage.js）
 *   { op:'summon', cardId, name, attack, health, count, keywords }  召唤（见 core/summon.js）
 *   { op:'toHand', cardId, name, type, cost, attack, health, count, keywords }
 *        加入手牌（见 core/tohand.js）——具名卡，费用/类型/身材同样是构建期内联的
 *   { op:'destroy', to, count, chosenTarget? }  破坏（由 core/damage.js 统一清场）
 *   { op:'buff', to, deltaAttack, deltaHealth, count, chosenTarget? }  身材增减
 *   { op:'grant', to, keyword, count, chosenTarget? }  关键词授予（keyword 为中文名）
 *   { op:'heal', to, amount }  回复生命（to 为 selfLeader / selfUnit）
 *   { op:'transform', to, cardId, name, attack, health, keywords, chosenTarget? }
 *        变身：把目标原地换成另一张卡（见 core/damage.js 的 applyTransformOp）
 *
 * 带 `chosenTarget` 的 op 一律同时带 `chosenZone`（'foe' 或 'own'），结算方按区取值。
 */
/**
 * 把源条目上的门槛搬到结算 op 上。
 *
 * 门槛形如 `{ src: 'counter', key: 'evolved', min: 5 }`，由提取器在构建期物化
 * （见 tools/wb/extract-effects.js 的 GATE_MARKS）——引擎不认识「奥义」是什么，
 * 只会做 `counters[key] >= min`。成不成立在结算期才知道，所以不在这里静态丢弃。
 * 没有门槛时不引入额外字段，保持既有 op 形状不变。
 */
const gateOf = (o) => (o && o.gate ? { gate: o.gate } : {});

/**
 * 把两条门槛合成「且」。
 *
 * 用在「【解放奥义】改为…」：原文分支本身可能已经带门槛（例如【模式】的某个分支
 * 只有满足条件才生效），而「改为全部发动」是额外加的一道闸，两道必须同时成立。
 * 合成后走 `gate.all`（见 core/dynamic.js 的 gatePasses），判定规则不变。
 */
const mergeGate = (a, b) => (!a ? b : !b ? a : { all: [a, b] });

/**
 * 展开结果缓存：键是「声明来源对象」（effects.onPlay 之类，由卡库持有、全程不可变），
 * 二级键是 (phase, who, 模式选择)。
 *
 * 为什么可以缓存：不传 chosenTarget / chosenZone / enhance 时，展开结果**只**由
 * 声明来源决定——pin() 全程 no-op，没有任何结算期信息参与。此时每个动作都要把同一张
 * 卡的正文重新走一遍词表校验，而同一张卡一局里会被展开几十次（枚举 + 每个候选的浅模拟）。
 *
 * 纪律：缓存里存的是模板，命中后必须交克隆体。结算方会就地写 op（例如 buff 结算补字段），
 * 交出模板会被跨动作污染。
 */
const EXPAND_CACHE = new WeakMap();

/**
 * 【模式】选择的缓存键片段。
 *
 * ⚠️ 多选必须整体进键：「选(1,2)」与「选(1,3)」展开出的 op 列表不同，只按`modeIndex`
 *    取键会让后一次直接命中前一次的缓存，两张不同的组合被当成同一种打法——
 *    错得非常安静（只结算了另一个组合，日志上看不出）。
 * 单选的键与历史完全一致（数字或 'd'），所以既有缓存语义不变。
 */
function modeSelectKey(opts) {
  if (Array.isArray(opts.modeIndexes) && opts.modeIndexes.length > 0) {
    const sel = [...new Set(opts.modeIndexes.filter((i) => Number.isInteger(i)))].sort((a, b) => a - b);
    if (sel.length > 0) return sel.join('+');
  }
  return Number.isInteger(opts.modeIndex) ? String(opts.modeIndex) : 'd';
}

/**
 * 这次展开要发动哪几个【模式】分支（下标升序、去重、已过滤越界）。
 *
 * 单选与多选共用同一处收敛：`modeIndexes`（多选，非空数组时优先）→ `modeIndex`（单选）
 * → 都没有则第 0 个。越界下标一律丢掉；一个都不剩才回落到第 0 个。
 * 「宁可少算，不可全结算」——把越界当成「全部发动」会让一张牌凭空多出三倍收益。
 */
function modeIndicesPicked(modeCount, opts) {
  if (Array.isArray(opts.modeIndexes) && opts.modeIndexes.length > 0) {
    const sel = [
      ...new Set(opts.modeIndexes.filter((i) => Number.isInteger(i) && i >= 0 && i < modeCount)),
    ].sort((a, b) => a - b);
    if (sel.length > 0) return sel;
  }
  const wanted = Number.isInteger(opts.modeIndex) ? opts.modeIndex : 0;
  return [wanted >= 0 && wanted < modeCount ? wanted : 0];
}

/**
 * 纹章定义注入点。
 *
 * core 层不读 data/emblems.json（分层纪律：resolver 里不做文件 IO），所以
 * extractor 只写 `emblemName`，由上层在启动时注册一个「名字 → 完整定义」的查表函数。
 * 没注册时 `emblemName` 原样留着——`core/damage.js` 见不到 `op.emblem` 就不结算，
 * 结果是漏算而不是算错，符合纹章缺口的处理纪律。
 */
let emblemResolver = null;
// 缓存键里带上版本：resolver 是后注册的，早先展开的空结果不能继续命中。
let emblemResolverVersion = 0;

export function setEmblemResolver(fn) {
  emblemResolver = typeof fn === 'function' ? fn : null;
  emblemResolverVersion += 1;
  return emblemResolverVersion;
}

const cacheKey = (opts) =>
  `${opts.phase ?? ''}|${opts.who ?? ''}|${modeSelectKey(opts)}|e${emblemResolverVersion}`;

/** 监听器形态相位的桶名。这三个键之外的一切都算「自指」正文。 */
const LISTENER_BUCKETS = new Set(['ally', 'allyOther', 'enemy']);

/**
 * 相位对象的**自指**部分（`who: 'self'`）。
 *
 * 同一个相位键可能有两种写法，语义不同：
 *   - 监听器「自己的卡牌在战场上消失时，若为自己的回合，则…」（11052110 永住守墓人）
 *     按 `ally/allyOther/enemy` 分桶，结算方扫场上还活着的监听者；
 *   - 自指「本卡牌在战场上消失时，…」（11003210 理想国·涅格尔赫亚）ops 直接落在
 *     相位对象的顶层，触发者就是刚消失的那张卡——它已经不在场上，扫不到自己，
 *     只能由结算方指名「跑它自己的这份」。
 *
 * 分不清这两者时曾把自指那份静默吞掉（顶层 `{heal:[…]}` 上取 `['ally']` 得
 * undefined → 展开为空，不报错也不结算）。这里按桶名剔除后若还有内容才算自指，
 * 空对象返回 null，避免掉进 onPlay 兜底把入场曲再跑一遍。
 */
function selfPhaseOps(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const own = {};
  let n = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (LISTENER_BUCKETS.has(k)) continue;
    own[k] = v;
    n += 1;
  }
  return n === 0 ? null : own;
}

/** cloneOp：模板 → 可自由修改的一次性 op。嵌套引用一并断开。 */
function cloneOp(o) {
  const c = { ...o };
  if (Array.isArray(c.keywords)) c.keywords = c.keywords.slice();
  if (c.amountSpec) c.amountSpec = { ...c.amountSpec };
  if (c.countSpec) c.countSpec = { ...c.countSpec };
  if (c.where) c.where = { ...c.where };
  if (c.gate) c.gate = { ...c.gate };
  // 嵌套择签的外层约束链：复制一份，免得缓存命中时多个调用方共用同一个数组。
  if (Array.isArray(c.pickParents)) c.pickParents = c.pickParents.slice();
  // 纹章定义本身是只读模板，但缓存命中会把它分发给多个调用方，浅拷一层防就地改写。
  if (c.emblem) c.emblem = { ...c.emblem };
  return c;
}

/**
 * 「随机发动 N 个」的分支签名：同一份声明在不同结算段各自展开时用它对齐抽签结果。
 *
 * 只取**语义字段**，不取下标或对象引用——组号每次展开都会重排，引用每次都是新的，
 * 只有内容在同一声明内稳定。分支之间用 `/` 分隔，保证「(1)(2)」与「(1)(2)(3)」的
 * 签名不会撞车。
 */
function pickSignature(branches) {
  return branches
    .map((bs) =>
      bs
        .map((o) =>
          [
            o.op,
            o.to ?? '',
            o.amount ?? '',
            o.delta ?? '',
            o.cardId ?? '',
            o.name ?? '',
            o.count ?? '',
          ].join(':'),
        )
        .join(','),
    )
    .join('/');
}

/**
 * 「自己抽到费用为1、3、5的卡牌时…」两支的择一。
 *
 * 结构写成 `{ odd: {...}, even: {...} }`：奇偶是**规则判定**（1/3/5 vs 2/4/6），
 * 不是又一层条件句，所以在这里就折成一支、走同一套展开，而不是给每条 op 挂 gate
 * ——挂 gate 会让每个 op 各自判一次，读起来像是两个独立效果。
 *
 * 费用未知（0 费 / 缺字段 / 浅模拟只知道抽几张，不知道抽到什么）时返回 null：
 * 不猜。方向上是漏算，不会凭空多召唤一只随从。
 */
function drawBranch(src, cost) {
  if (!src || typeof src !== 'object') return null;
  const n = Number(cost);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 卡面把费用逐一点名（1、3、5 与 2、4、6），所以「只有一个区间」也是卡面信息，
  // 写在数据里（minCost / maxCost），不在这里硬编码——否则下一张纹章区间不同就得改引擎。
  const min = Number(src.minCost ?? 0);
  const max = Number(src.maxCost ?? Infinity);
  if (Number.isFinite(min) && n < min) return null;
  if (Number.isFinite(max) && n > max) return null;
  return (n % 2 === 1 ? src.odd : src.even) ?? null;
}

/**
 * 一次进化应该展开哪几个能力阶段。
 *
 * 卡面上「进化时」与「超进化时」的关系有两种，**不能靠相位列表硬编码**：
 *
 * - **追加**（多数）：「【进化时】召唤2个『怨灵』。」+「【超进化时】使其获得【虹吸】。」
 *   两句各自独立，超进化时**两个阶段都跑**。
 * - **替换**（6 张）：「【进化时】回复2点。」+「【超进化时】**改为**回复4点。」
 *   超进化时那一句顶替掉进化时那一句，只跑后者。
 *
 * 判据写在 `onSuperEvolve.replacesOnEvolve`（数据），而不是「有没有 onSuperEvolve 就独占」：
 * 用「存在即独占」会连带打错 5 张「两句都要跑」的卡（多情的唤灵师会丢掉召唤那半句）。
 *
 * 两个引擎都必须走这里——各写一份相位列表就是双引擎漂移的入口。
 *
 * @param {object|null} effects 卡库里的 effects
 * @param {string} [mode] 动作的 mode：'super' 为超进化，其余是普通进化
 * @returns {string[]} 按结算顺序排列的相位名
 */
export function evolutionPhases(effects, mode) {
  if (mode !== 'super') return ['onEvolve'];
  const sev = effects?.onSuperEvolve;
  if (sev && typeof sev === 'object' && sev.replacesOnEvolve === true) return ['onSuperEvolve'];
  return ['onEvolve', 'onSuperEvolve'];
}

export function expandEffects(effects, opts = {}) {
  const ops = [];
  if (!effects) return ops;
  const chosen = Number.isInteger(opts.chosenTarget) ? opts.chosenTarget : null;
  // 这次选择落在哪个区。缺省 'foe'（对手随从），与旧动作形状完全一致；
  // 'own' 指自己的随从——「选择自己战场上的 1 张卡」类效果需要它。
  const chosenZone = typeof opts.chosenZone === 'string' ? opts.chosenZone : null;

  /**
   * 这个 target 词能不能接住玩家这一次选择；能就返回要写进 op 的取值区。
   *
   * 分开判是因为三个词的目标空间不同：`enemyFollowerChosen` 只认对手区、
   * `selfFollowerChosen` 只认自己区、`boardCardChosen` 两边都认。
   * 不匹配就返回 null，让 op 退回自动降级——**绝不能把一次「选自己随从」
   * 落到对手身上**，那会凭空多打一次对手。
   */
  const pinZone = (to) => {
    if (chosen === null) return null;
    if (to === 'boardCardChosen') return chosenZone === 'own' ? 'own' : 'foe';
    if (to === 'enemyAnyChosen') {
      if (chosenZone === 'foeLeader') return 'foeLeader';
      return chosenZone === null || chosenZone === 'foe' ? 'foe' : null;
    }
    if (to === 'enemyFollowerChosen') return chosenZone === null || chosenZone === 'foe' ? 'foe' : null;
    if (to === 'selfFollowerChosen') return chosenZone === 'own' ? 'own' : null;
    // 「破坏对手的战场上的所有与其同名的随从」（11074110 兰佩吉）：这句的锚点是
    // **上一条 op 选中的那个随从**，不带区——pin 到对手区，让 damage.js 用
    // chosenUnit 取名字（锚点缺省时仍读源单位卡名，旧卡行为不变）。
    if (to === 'enemyFollowerSameName') return chosenZone === 'own' ? null : 'foe';
    return null;
  };

  /**
   * 【攻击时】的两类结算期条件，统一搬上 op：
   *   requiresUnitTarget / requiresLeaderTarget / requiresDamagedTarget —— 描述这次攻击打在
   *   什么目标上，只有在结算期拿 opts.attackTarget 才判得了（见 core/damage.js 的三个 guard）；
   *   repeat —— 卡面「发动N次「…」」的重复次数，由 core/damage.js 在 op 循环入口摊平。
   *
   * 必须逐个显式搬运：下面每个分支都是「新建字面量对象再 push」，字段没搬就是**静默丢失**，
   * 而这里丢失的后果不是少算而是**算错**——「若攻击受伤的随从，则破坏交战对手」会退化成
   * 见谁杀谁（2026-10 萝泽探针实测踩到过）。新增分支时记得在这一步之后调一次。
   */
  const carrySettleConds = (op, s) => {
    if (s.requiresUnitTarget === true) op.requiresUnitTarget = true;
    if (s.requiresLeaderTarget === true) op.requiresLeaderTarget = true;
    if (s.requiresDamagedTarget === true) op.requiresDamagedTarget = true;
    const n = Number(s.repeat);
    if (Number.isFinite(n) && n > 1 && n <= 10) op.repeat = n;
    return op;
  };

  /** 把玩家选择贴到 op 上（三个字段一起写，缺一不可）。 */
  const pin = (op, to) => {
    const zone = pinZone(to);
    if (zone === null) return;
    op.chosenTarget = chosen;
    op.chosenZone = zone;
  };
  // 爆能段先算、后拼：结算顺序要跟着卡面文字走（入场曲在前、爆能强化在后），
  // 但展开爆能段又不能被下面的 src 判空吞掉，所以先收进 boostOps，两个出口各拼一次。
  const boostOps = [];
  let enhanceAllModes = false;

  // 【爆能强化_N】：PP 够时打出会自动多结算这一段，与入场曲**叠加**（或 replaceOnPlay 时替代）。
  //
  // 必须先于 src 的判空：有的卡只有爆能段、没有普通入场曲（宣扬的龙人），
  // 放在后面会被 `if (!src) return ops` 提前吞掉。
  // 是否触发由调用方按剩余 PP 判定，这里只负责「触发时把它展开」；
  // 不传 enhance 时完全不动，旧调用方的结果与以前一模一样。
  if (opts.enhance === true || (typeof opts.enhance === 'number' && opts.enhance > 0)) {
    const paid = typeof opts.enhance === 'number' ? opts.enhance : Infinity;
    if (Array.isArray(effects.enhances) && effects.enhances.length > 0) {
      const tiers = effects.enhances
        .filter((e) => e && Number(e.cost) > 0 && Number(e.cost) <= paid)
        .sort((a, b) => Number(a.cost) - Number(b.cost));
      for (const t of tiers) {
        if (t.onPlay && typeof t.onPlay === 'object') {
          boostOps.push(
            ...expandEffects({ onPlay: t.onPlay }, { chosenTarget: opts.chosenTarget, chosenZone: opts.chosenZone }),
          );
        }
      }
    } else if (!opts.phase || opts.phase === 'onPlay') {
      const enh = effects.enhance;
      const enhCost = Number(enh?.cost);
      if (!Number.isFinite(enhCost) || paid >= enhCost) {
        if (enh?.allModes === true) enhanceAllModes = true;
        const boost = enh?.onPlay;
        if (boost && typeof boost === 'object') {
          // 与 onPlay 同构，递归展开以复用同一套词表校验。
          const expandedBoost = expandEffects(
            { onPlay: boost },
            { chosenTarget: opts.chosenTarget, chosenZone: opts.chosenZone },
          );
          if (enh?.replaceOnPlay === true) {
            return expandedBoost;
          }
          boostOps.push(...expandedBoost);
        }
      }
    }
  }

  // 触发时点 → 声明来源。onActivate 不是 effects 的顶层键（它是 activate.onActivate，
  // 因为【启动】还带费用/自毁等自身属性），所以单列一支；其余两个时点保持原样。
  let src =
    opts.phase === 'onEvolve'
      ? effects.onEvolve ?? null
      : opts.phase === 'onAttack'
        // onAttack 有两种写法，靠 who 区分：不带 who 是**攻击者自己**的能力
        //（卡面「攻击时，…」，扁平结构）；带 who 是**监听器**形态
        //（「自己的海洋·随从攻击时…」，按 ally / allyOther / enemy 分桶）。
        // 不能把扁平的那种也改成桶——739 张卡的 onAttack 都写在第一层。
        ? (opts.who ? effects.onAttack?.[opts.who] ?? null : effects.onAttack ?? null)
        : opts.phase === 'onActivate'
          ? effects.activate?.onActivate ?? null
        // 「自己【启动】证据·护符时，…」：**监听器**时点，与 onActivate 分开两支。
        // onActivate 是这张卡自己的启动效果（activate.onActivate，带费用/自毁等自身属性），
        // 而这里说的是「别人启动了，我该有反应」——两者若共用一键，
        // 场上监听者要么读到自己的启动效果、要么读到空，都会静默结算成错的。
        // 按 who 分桶，形状与 onFuse 一致。
        : opts.phase === 'onAllyActivate'
          ? effects.onAllyActivate?.[opts.who] ?? null
          : opts.phase === 'onDeath'
            ? effects.lastWords ?? null
            : opts.phase === 'onTurnEnd'
              ? effects.onTurnEnd ?? null
              // 「自己的回合开始时，…」：纹章最常见的另一个时点。与 onTurnEnd 对称，
              // 但落点在 beginTurn 而不是 resolveTurnEnd——两个时点各占一支，
              // 缺了它就会掉进末尾的 onPlay 兜底，静默展开成空。
              : opts.phase === 'onTurnStart'
                ? effects.onTurnStart ?? null
              // 「对手的回合结束时，…」：纹章持有者视角的**对方**回合结束。
              // 必须有自己的键——落回 onTurnEnd 会在自己的回合结束时发动，时点差一整个回合
              //（拉拉安瑟姆的【吟唱_1】纹章整张就靠这个时点）。
              : opts.phase === 'onOpponentTurnEnd'
                ? effects.onOpponentTurnEnd ?? null
              : opts.phase === 'onSuperEvolve'
                ? effects.onSuperEvolve ?? null
              // 【瞬念召唤】是独立时点：既不是从手牌打出，也不是进化，
              // 所以必须有自己的 decl 键。缺这一支时它掉进末尾的 onPlay 兜底，
              // 而那类卡根本没有 onPlay，展开结果静默为空——不报错、不结算。
              : opts.phase === 'onTranscend'
                ? effects.onTranscend ?? null
              // 监听器两个时点按事件对象分桶（ally / allyOther / enemy），
              // 桶的形状与 onPlay 同构，op 展开完全复用，不写第二套词表。
              : opts.phase === 'onUnitEnter'
                ? effects.onUnitEnter?.[opts.who] ?? null
                : opts.phase === 'onSpellCast'
                  ? effects.onSpellCast?.[opts.who] ?? null
                  // 「自己使用随从时，…」：只在**从手牌使用**随从时触发，召唤与
                  // 【瞬念召唤】都不算「使用」，所以不能复用 onUnitEnter。同为监听器形态，
                  // 按 ally / allyOther / enemy 分桶。
                  : opts.phase === 'onPlayMinion'
                    ? effects.onPlayMinion?.[opts.who] ?? null
                    // 「自己通过【爆能强化】使用卡牌时，…」：条件是**这一手有没有走爆能强化**，
                    // 与用了什么牌无关，所以要独立时点，不能挂在 onSpellCast / onPlayMinion 上。
                    : opts.phase === 'onEnhanceUse'
                      ? effects.onEnhanceUse?.[opts.who] ?? null
                    // 「自己的随从受到伤害且没被破坏时，…」：时点在那次伤害落地之后，
                    // 入场者就是受伤的随从。屏障全免的那次不算，由结算方判。
                    : opts.phase === 'onDamaged'
                      ? effects.onDamaged?.[opts.who] ?? null
                    // 「自己的卡牌在战场上消失时，…」：【消失】是独立事件——它不进墓地、
                    // 不触发【谢幕曲】、不涨破坏计数（见 mock-game 的 settleDeaths），
                    // 所以既不能复用 onDeath，也不是「进入战场」的镜像时点，只能有自己的
                    // 一支。同为监听器形态，按 ally / allyOther / enemy 分桶。
                    // 没有这一支时它会掉进末尾的 onPlay 兜底：轻则空展开，重则把入场曲
                    // 当成消失时机的效果再跑一遍——静默误算，必须显式返回 null。
                    : opts.phase === 'onVanish'
                      ? opts.who === 'self'
                        ? selfPhaseOps(effects.onVanish)
                        : effects.onVanish?.[opts.who] ?? null
                    : opts.phase === 'onClash'
                    ? effects.onClash ?? null
                    // 「自己抽到费用为1、3、5的卡牌时…」（雾卷花·茎白纹章）：抽牌是独立
                    // 时点——既不是回合时点，也不是打出/召唤，只能有自己的一支。
                    // 两支按抽到那张卡的**费用奇偶**择一，见 drawBranch。
                    : opts.phase === 'onDraw'
                      ? drawBranch(effects.onDraw, opts.drawCost)
                    // 「自己【融合】N·卡牌时，…」：融合是独立动作，既不是使用也不是召唤，
                    // 入场者是**被消耗的材料卡**。缺这一支会掉进 onPlay 兜底并静默展开成空。
                    : opts.phase === 'onFuse'
                      ? effects.onFuse?.[opts.who] ?? null
                    // 「自己的主战者回复时，…」（10961110 条规成员）：回复生命是独立事件——
                    // 既不是抽牌、也不是受伤，没有现成时点可复用。同为监听器形态，按
                    // ally / allyOther / enemy 分桶。缺这一支会掉进末尾的 onPlay 兜底，
                    // 把入场曲当成「主战者回复时」再跑一遍——静默误算，必须显式返回 null。
                    : opts.phase === 'onLeaderHeal'
                      ? effects.onLeaderHeal?.[opts.who] ?? null
                    : effects.onPlay ?? null;
  // 「【进化时】/【超进化时】发动与【入场曲】相同的能力」：不复制一份正文，只留一个指针，
  // 结算时把 onPlay 的 op 再跑一遍——否则改一处漏一处，两份会漂移。
  //
  // 进化时与超进化时共用这一个指针键：两种写法的语义完全一样，都是「把入场曲再跑一遍」，
  // 分成 replayOnPlay / replayOnPlayOnEvolve 两个键只会让提取器多一条冗余分支。
  if ((opts.phase === 'onEvolve' || opts.phase === 'onSuperEvolve') && src && src.replayOnPlay) {
    src = effects.onPlay ?? null;
  }
  // 只有「与结算期无关」的调用可缓存：无指定目标、无爆能段。
  // 带 replayDepth 的调用是「重放入场曲」的内层展开：它的 pickGroup 组号取自
  // 当时的 ops.length，天然每次不同，落进缓存只会把上一局的组号喂给下一局。
  const cacheable = chosen === null && chosenZone === null && !opts.enhance && !opts.replayDepth;
  if (!src) {
    ops.push(...boostOps);
    return ops;
  }
  if (cacheable) {
    const hit = EXPAND_CACHE.get(src)?.get(cacheKey(opts));
    if (hit) return hit.map(cloneOp);
  }

  // 「使其失去所有能力」（10433110 缅怀之火·埃尔默特 / 10474120 唯一王者·别西卜）。
  // 这个分支必须 push 在 damage 之前：applyDamageOps 缺省按 push 顺序执行，而卡面
  // 语序是「使其失去所有能力，对其造成N点伤害」——先沉默再打，【屏障】才会如期消失。
  // 带 seq 的批次仍由结算期重排，所以两种写法都能对上卡面（见 core/damage.js 的 ordered）。
  for (const s of src.silence ?? []) {
    if (!s || typeof s.to !== 'string') continue;
    if (!SILENCE_SET.has(s.to)) continue; // 词表外的 target：不猜，直接不结算
    const op = { op: 'silence', to: s.to, ...gateOf(s) };
    // 「选择对手的战场上的2个随从」（10474120）：动作协议只给得出一个索引，
    // 剩余目标由结算方按同一套确定性挑法补齐——与伤害的 enemyFollowerChosen 同口径，
    // 否则会出现「沉默了 A、却打了 B」的目标错配。
    const rawCount = Number(s.count);
    if (Number.isFinite(rawCount) && rawCount > 0) op.count = Math.trunc(rawCount);
    carrySettleConds(op, s);
    if (s.when && typeof s.when === 'object') op.when = s.when;
    // 卡面明文规定先于同批其他 op 时用它（「…，然后使其失去所有能力」这类反序写法）。
    if (Number.isFinite(Number(s.seq))) op.seq = Number(s.seq);
    pin(op, s.to);
    ops.push(op);
  }

  for (const d of src.damage ?? []) {
    if (!d || typeof d.to !== 'string') continue;
    if (!TARGET_SET.has(d.to)) continue; // 词表外的 target：不猜，直接不结算

    // 数值可以是静态数字，也可以是动态来源（「造成X点伤害，X为本随从的攻击力」）。
    // 动态来源在这里只搬运不求值：求值需要知道是谁在结算，交给 core/damage.js。
    const amountSpec = d.amountSpec && typeof d.amountSpec === 'object' ? d.amountSpec : null;
    const amount = Number(d.amount);
    if (!amountSpec && (!Number.isFinite(amount) || amount <= 0)) continue;

    const rawCount = Number(d.count);
    // 「发动X次『对对手的战场上的随机1个随从造成8点伤害』，X为因本能力舍弃的张数」
    // （11044110 天噬三恶·莱特欧芙）：次数和数值一样要到结算期才知道，走同一条
    // countSpec 通道（物化点在 damage.js，与 grant/expire 共用）。
    const countSpec = d.countSpec && typeof d.countSpec === 'object' ? d.countSpec : null;
    const count = countSpec ? 0 : Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = { op: 'damage', to: d.to, amount: amountSpec ? 0 : amount, count, ...gateOf(d) };
    if (amountSpec) op.amountSpec = amountSpec;
    if (countSpec) op.countSpec = countSpec;
    // 「分配N点伤害」是一个总量池，不是每个目标各吃 N 点。标位原样透传给
    // damage.js 结算——这里不能求值，池要按登场顺序逐个扣才准。
    if (d.distribute === true) op.distribute = true;
    // 【攻击时】的条件前缀（「若攻击随从，则…」）在结算期是可判定的——
    // 这次攻击打在随从还是主战者是已知事实，所以不静态丢弃，只把条件标在 op 上。
    // 注意「若攻击受伤的随从」判的是**攻击宣告时**的血量：攻击时能力先于战斗伤害结算，
    // 所以此时读到的血量还没被这一击改动。
    carrySettleConds(op, d);
    const dmgWhere = whereOf(d.where);
    if (dmgWhere) op.where = dmgWhere;
    // 「若选择了自己的护符，则…」（10664110 崇高的憎恶·康蒂玛）：前半句拆的是哪张卡，
    // 只有结算期才知道，所以整句的条件只能在 damage.js 的批首预判，这里只把标位搬过去。
    // 与 requiresPrevDestroy 不同，它不能靠「上一条 op 的返回值」串线——破坏段在 flat 里
    // 排在伤害段之后（本文件先展开 damage 再展开 destroy），返回值传不过来。
    if (d.requiresPrevSelfAmulet === true) op.requiresPrevSelfAmulet = true;
    // 监听时点的入场者条件（「自己使用玛纳利亚·法术时，…」）：描述的是入场者而不是
    // 监听者，所以只能带到结算期由 entrantMatches 判定，归一化这里判不了。
    if (d.when && typeof d.when === 'object') op.when = d.when;
    // 卡面明文规定先于同批其他 op 时用它（见 applyDamageOps 的 ordered 注释）。
    // 本文件先展开 damage 再展开 destroy，所以缺省顺序里伤害段**在前**；而
    // 「破坏…，X 为因本能力破坏的张数，造成 X 点伤害」（10163110）必须倒过来，
    // 只能靠 seq 把破坏段提到伤害段之前，否则 X 恒为 0（伤害凭空消失）。
    if (Number.isFinite(Number(d.seq))) op.seq = Number(d.seq);
    // 只有「指定」类目标才能把选择权交回调用方。随机类由系统抽，玩家无权指定，
    // 这里若也接受 chosenTarget，就等于允许 AI 偷看随机结果。
    pin(op, d.to);
    ops.push(op);
  }

  // 「使对手的主战者获得『受到的伤害+1』」（10474120 唯一王者·别西卜）。
  // 刻意排在 damage 段**之后**：本文件的分支顺序是固定的，数据里的键序不参与排序，
  // 所以「加伤 + 同批打脸」的两种卡面语序只能靠它自己站对位置。默认站后面是保守方向
  // （同一批里先生效只会把这一批的伤害算大）；卡面确实要求先加伤再打同一批时，
  // 数据里给这条 op 和那条伤害各写一个 seq 即可（applyDamageOps 会按 seq 重排）。
  for (const u of src.leaderDamageUp ?? []) {
    if (!u || typeof u !== 'object') continue;
    if (!LEADER_DAMAGE_UP_SET.has(u.to)) continue; // 词表外的 target：不猜，直接不结算
    const amount = Math.trunc(Number(u.amount));
    if (!Number.isFinite(amount) || amount === 0) continue;
    const op = { op: 'leaderDamageUp', to: u.to, amount, ...gateOf(u) };
    carrySettleConds(op, u);
    if (u.when && typeof u.when === 'object') op.when = u.when;
    if (Number.isFinite(Number(u.seq))) op.seq = Number(u.seq);
    ops.push(op);
  }

  // 召唤：目标身材由提取器在构建期内联（含关键词），所以这里不需要卡库。
  // 缺 name 或 count 非正的条目直接跳过——不认识的召唤比不召唤更容易掩盖错误。
  for (const s of src.summon ?? []) {
    if (!s || typeof s !== 'object' || !s.name) continue;
    const count = Number(s.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    // 「召唤2个『纯真卖报人』，使其变为攻击力X/生命值Y，X/Y为本随从的攻击力/生命值」
    //（安逸爱好家）：目标卡是具名的，但身材要等到结算点才知道。内联的 attack/health
    // 只作为浅模拟的兜底（那里可能没有 selfUnit 实体），实际数值由 core/summon.js
    // 用 statsFrom 指定的来源覆盖。取值只认白名单，避免数据里写错来源变成静默 0/0。
    const statsFrom = s.statsFrom === 'selfUnit' ? 'selfUnit' : null;
    // 护符衍生物没有身材，只有【吟唱_N】倒计数；随从必须有正血量。
    const isAmulet = s.type === 'amulet';
    const health = isAmulet ? 1 : Number(s.health);
    if (!isAmulet && !statsFrom && (!Number.isFinite(health) || health <= 0)) continue;
    const countdown = Number(s.countdown);
    // 费用也要内联：召唤出来的卡要能被「与其他卡同费」类门槛读到，
    // 而 core 侧没有卡库可查。缺省就当 0（效果召唤本来不付费用）。
    const cost = Number(s.cost);
    // 「召唤X，使其进化」（拉拉安瑟姆）与「使其超进化」同理：进化的种类是召唤的一部分，
    // 结算时由 core/summon.js 调 evolveByEffect 落地（+2/+2、【突进】、不触发进化时）。
    const evolve = s.evolve === 'super' ? 'super' : s.evolve === 'normal' || s.evolve === true ? 'normal' : null;
    ops.push({
      op: 'summon',
      cardId: s.cardId == null ? undefined : String(s.cardId),
      name: String(s.name),
      ...(isAmulet ? { type: 'amulet' } : {}),
      ...(isAmulet && Number.isFinite(countdown) && countdown > 0 ? { countdown } : {}),
      attack: Number(s.attack) || 0,
      health,
      count,
      ...(statsFrom ? { statsFrom } : {}),
      ...(Number.isFinite(cost) && cost >= 0 ? { cost } : {}),
      ...(evolve ? { evolve } : {}),
      // 「【土之秘术_2】该随从和本随从进化」（米蕾耶&莉赛特）：召唤本身无条件，
      // 进化才是条件句。所以门槛不能挂在 summon 的 gate 上——那会变成
      // 「没土之印就不召唤」，把一只白给的随从也一起吃掉。
      ...(evolve && s.evolveGate && typeof s.evolveGate === 'object'
        ? { evolveGate: { ...s.evolveGate } }
        : {}),
      // 「该随从和本随从进化」：本随从也是这条效果的对象。
      ...(evolve && s.alsoSelf === true ? { alsoSelf: true } : {}),
      ...(s.loseLastWords === true ? { loseLastWords: true } : {}),
      keywords: Array.isArray(s.keywords) ? s.keywords : [],
      // 种族同样要内联：衍生物的 tribeIds 在卡库里，而 core 侧没有卡库可查。
      // 「自己的巨像·随从进入战场时」（元素支配者）判的就是召唤出来的衍生物，
      // 少了这一条，衍生物进场时 tribe 为空 → 监听器一个都匹配不上，而且不报错。
      ...(Array.isArray(s.tribe) && s.tribe.length > 0 ? { tribe: [...s.tribe] } : {}),
      // 「在**对手**的战场上召唤」（雾卷花·茎白纹章）：落点由 op 决定，不由结算方决定。
      // 这里只透传标记，换边在结算点做——core/summon.js 拿到的 side 就是落点。
      ...(s.to === 'foe' ? { to: 'foe' } : {}),
      // 「召唤随机1个『A』或『B』」：候选写成一个组，结算时才抽一个。
      // 折叠成一组而不是两条 op，是因为两条 op 会各召唤一只——多出一整只随从。
      ...(s.randomOne === true
        ? { randomOne: true, ...(Number.isFinite(Number(s.randomGroup)) ? { randomGroup: Number(s.randomGroup) } : {}) }
        : {}),
      ...gateOf(s),
    });
  }

  // 「召唤N个本随从的复制随从」（巨型熊 / 真理的团结者）：目标不是具名卡，而是
  // **结算中的这个随从**，身材/关键词/种族都只能在结算点从 selfUnit 复制，构建期
  // 内联不了。所以这里只带数量与门槛，其余交给 core/summon.js。
  // 没有 selfUnit 的场合（浅模拟不知道谁是本随从）整条跳过——凭空造一只 0/0
  // 复制体比不召唤更糟。方向是漏算，不误算。
  for (const s of src.selfCopy ?? []) {
    if (!s || typeof s !== 'object') continue;
    const count = Number(s.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const op = { op: 'selfCopy', count, ...gateOf(s) };
    if (Number.isFinite(Number(s.deltaAttack)) && Number(s.deltaAttack) !== 0) {
      op.deltaAttack = Math.trunc(Number(s.deltaAttack));
    }
    if (Number.isFinite(Number(s.deltaHealth)) && Number(s.deltaHealth) !== 0) {
      op.deltaHealth = Math.trunc(Number(s.deltaHealth));
    }
    if (s.preEvolve === true) op.preEvolve = true;
    ops.push(op);
  }

  // 从牌组随机召唤：目标不是具名卡，构建期无法内联身材，只带筛选条件。
  // 结算必须有牌库内容——adapter 的 ctx.piles 有，core/legality.js 的浅模拟没有，
  // 于是浅模拟直接忽略这类 op。方向是漏算（候选看不见这批随从），不会凭空多出伤害。
  for (const s of src.summonDeck ?? []) {
    if (!s || typeof s !== 'object') continue;
    const count = Number(s.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const maxCost = Number(s.maxCost);
    if (!Number.isFinite(maxCost) || maxCost < 0) continue;
    const op = { op: 'summonDeck', count, maxCost, distinct: s.distinct === true, ...gateOf(s) };
    if (typeof s.cls === 'string' && s.cls) op.cls = s.cls;
    if (s.evolve === 'super') op.evolve = 'super';
    if (s.fromTop === true) op.fromTop = true;
    ops.push(op);
  }

  // 「选择自己的手牌中的1张…，召唤对应数量的复制随从」（新时代地理学者）。
  // 目标在**手牌**里，手牌内容只有 adapter 的 ctx.hands 有；浅模拟没有手牌内容，
  // 忽略 → 漏算（不给自己多算场面）。
  // 「复制」是硬语义：原卡留在手牌，不许当成打出去（用户裁定的口径）。
  // where 是**手牌筛选条件**，与场面目标池的 filterPool 不是一回事（后者作用在 board
  // 上），所以这里单独白名单，只收「费用/种族/职业」这三类能确定的限定。
  for (const s of src.summonHandCopy ?? []) {
    if (!s || typeof s !== 'object') continue;
    const count = Number(s.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    const op = { op: 'summonHandCopy', count, ...gateOf(s) };
    const w = s.where;
    if (w && typeof w === 'object') {
      const where = {};
      for (const k of ['maxCost', 'minCost']) {
        const n = Number(w[k]);
        if (Number.isFinite(n)) where[k] = n;
      }
      if (typeof w.tribe === 'string' && w.tribe) where.tribe = w.tribe;
      if (typeof w.cls === 'string' && w.cls) where.cls = w.cls;
      if (Object.keys(where).length > 0) op.where = where;
    }
    ops.push(op);
  }

  // 「将对手的手牌中的随机1张卡牌的复制卡牌以非公开形式加入自己的手牌」（温泉度假猴）。
  // 三件事 core 都做不到，所以这条 op 只**登记意图**，落地全在 adapter：
  //   1. 对手手牌内容不在 core 视野里（信息卫生，见 mock-game 的 ctx.hands）；
  //   2. 「复制」要按卡库条目重建一张新手牌，core 不认识卡库；
  //   3. 「随机」要用可复现的 rng，那在 adapter 的 ctx 上。
  // 浅模拟（legality）没有收集器 → 什么都不发生 = 漏算，不会给自己多算一张牌。
  // 词表只收 foeHand：写成 ''/别的词一律丢弃。「以非公开形式」不是额外字段——
  // 手牌本来就对对手不可见（readState 对 opponent 返回 hand: null），无需再标记。
  for (const s of src.copyFoeHandCard ?? []) {
    if (!s || typeof s !== 'object') continue;
    if (s.from != null && s.from !== 'foeHand') continue;
    const count = Number(s.count ?? 1);
    if (!Number.isFinite(count) || count <= 0) continue;
    const op = { op: 'copyCard', from: 'foeHand', to: 'selfHand', count: Math.trunc(count), ...gateOf(s) };
    // 「有目标才发动」这类结算前置条件必须原样带过去，否则会退化成无条件发动。
    carrySettleConds(op, s);
    ops.push(op);
  }

  // 「使自己的手牌中的…变身为『X』」（玫瑰皇后 / 菲亚 / 莱奥）。
  // 目标与落点都在**手牌**里，只有持有手牌的一方（adapter 的 ctx.hands / 浅模拟的
  // me.hand）能结算，所以这里只把「筛谁 + 变成什么」归一化，落地在 core/tohand.js。
  // 目标卡的费用/类型/身材/职业/种族一律**内联**（与 toHand、summonHandCopy 同一
  // 构建期约束）：引擎不查卡库，缺字段就会造出一张打不出去的牌。
  // pick 三值：all（整批）/ random（要可复现的 rng）/ chosen（玩家指定手牌索引）。
  for (const s of src.transformHand ?? []) {
    if (!s || typeof s !== 'object') continue;
    const into = s.into;
    if (!into || typeof into !== 'object') continue;
    // 「变身为对手的牌组中的随机1张卡牌的复制卡牌」（10602210 被侵略的世界）：
    // 变成什么在结算期才确定，构建期只记「抽哪一方的牌组」。类型/费用/身材都不内联，
    // 因为这里根本不知道是哪张卡——落地由 core/tohand.js 从 opts.piles 里抽。
    const fromDeck = into.fromDeck === 'foe' ? 'foe' : into.fromDeck === 'self' ? 'self' : null;
    if (!fromDeck) {
      if (!into.name) continue;
      if (!['minion', 'spell', 'amulet'].includes(into.type)) continue;
    }
    const pick = s.pick == null ? 'all' : s.pick;
    if (!['all', 'random', 'chosen'].includes(pick)) continue;
    const op = {
      op: 'transformHand',
      pick,
      into: fromDeck
        ? { fromDeck }
        : {
            cardId: into.cardId == null ? undefined : String(into.cardId),
            name: String(into.name),
            type: into.type,
            cost: Number(into.cost) || 0,
            attack: Number(into.attack) || 0,
            health: Number(into.health) || 0,
            keywords: Array.isArray(into.keywords) ? into.keywords : [],
            ...(typeof into.cls === 'string' && into.cls ? { cls: into.cls } : {}),
            ...(Array.isArray(into.tribe) ? { tribe: into.tribe.slice() } : {}),
          },
      ...gateOf(s),
    };
    if (pick === 'all') {
      // 「全部」不需要数量；写成 0/负数也没有意义，只有 count 出现时才当「全变 N 张」。
    } else {
      const count = Number(s.count ?? 1);
      if (!Number.isFinite(count) || count <= 0) continue;
      op.count = Math.trunc(count);
    }
    if (s.costZero === true) op.costZero = true;
    const w = s.where;
    if (w && typeof w === 'object') {
      const where = {};
      for (const k of ['maxCost', 'minCost']) {
        const n = Number(w[k]);
        if (Number.isFinite(n)) where[k] = n;
      }
      if (typeof w.tribe === 'string' && w.tribe) where.tribe = w.tribe;
      if (typeof w.cls === 'string' && w.cls) where.cls = w.cls;
      if (w.type != null) {
        // 类型词写错就整条丢弃：忽略 type 条件会让「只变随从」退化成「变全部」，
        // 那是**多算**方向，比什么都不做危险得多。
        if (!['minion', 'spell', 'amulet'].includes(w.type)) continue;
        where.type = w.type;
      }
      if (Object.keys(where).length > 0) op.where = where;
    }
    carrySettleConds(op, s);
    ops.push(op);
  }

  // 加入手牌：与召唤同样是构建期内联的具名卡，因此这里也不需要查卡库。  // 与「抽卡」的区别很重要：抽卡只知道张数（牌库顺序被 project 隐藏），
  // 加入手牌知道是哪一张，能真的进手牌参与后续回合的打牌决策。
  for (const t of src.toHand ?? []) {
    if (!t || typeof t !== 'object' || !t.name) continue;
    const count = Number(t.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    // 手牌卡没有合法类型就无法判断能不能打出，直接跳过。
    if (!['minion', 'spell', 'amulet'].includes(t.type)) continue;
    ops.push({
      op: 'toHand',
      cardId: t.cardId == null ? undefined : String(t.cardId),
      name: String(t.name),
      type: t.type,
      cost: Number(t.cost) || 0,
      attack: Number(t.attack) || 0,
      health: Number(t.health) || 0,
      count,
      keywords: Array.isArray(t.keywords) ? t.keywords : [],
      // 「将1张『X』加入手牌，【连击_3】使其获得【K】」（潜伏者 10912110）：
      // 「其」指这次新产出的那一张，所以关键词是手牌产物的属性，不是卡库的属性。
      // 落地在 core/tohand.js 的 intoHand：复制 keywords 再追加，不改卡库共享数组。
      ...(typeof t.handKeyword === 'string' && t.handKeyword ? { handKeyword: t.handKeyword } : {}),
      ...(t.loseLastWords === true ? { loseLastWords: true } : {}),
      ...gateOf(t),
    });
  }

  // 「将 N 张『X』加入牌组」：与加入手牌同一形态，落点是牌库。
  // 只有持牌库的一方（adapter）能结算；浅模拟没有牌库内容，忽略即可。
  for (const t of src.deckAdd ?? []) {
    if (!t || typeof t !== 'object' || !t.name) continue;
    const count = Number(t.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    if (!['minion', 'spell', 'amulet'].includes(t.type)) continue;
    ops.push({
      op: 'deckAdd',
      cardId: t.cardId == null ? undefined : String(t.cardId),
      name: String(t.name),
      type: t.type,
      cost: Number(t.cost) || 0,
      attack: Number(t.attack) || 0,
      health: Number(t.health) || 0,
      count,
      keywords: Array.isArray(t.keywords) ? t.keywords : [],
      ...gateOf(t),
    });
  }

  // 「将随机N张与本次对战中被破坏的自己的随从同名的卡牌加入手牌」：
  // 姓名要等结算期从死亡名册里抽，这里只搬数量与种族限定。
  for (const t of src.fromDestroyed ?? []) {
    if (!t || typeof t !== 'object') continue;
    const count = Number(t.count);
    if (!Number.isFinite(count) || count <= 0) continue;
    ops.push({
      op: 'fromDestroyed',
      count,
      ...(typeof t.tribe === 'string' && t.tribe ? { tribe: t.tribe } : {}),
      ...gateOf(t),
    });
  }

  // 【亡者召还_N】：从自己的墓地召唤 1 个费用为 N 的随从。
  // 具体是哪一张取决于本局谁死过，构建期内联不了，只搬费用与次数。
  for (const t of src.undeadReturn ?? []) {
    if (!t || typeof t !== 'object') continue;
    const count = Number(t.count);
    const cost = Number(t.cost);
    if (!Number.isFinite(count) || count <= 0) continue;
    if (!Number.isFinite(cost) || cost < 0) continue;
    ops.push({ op: 'undeadReturn', count, cost, ...gateOf(t) });
  }

  // 「召唤随机N种与本次对战中被破坏的『原始费用为X以下的拥有【谢幕曲】的自己的护符』
  // 同名的护符各M张」（崇高的憎恶·康蒂玛）。
  //
  // 与 undeadReturn 同源——都要读「本局死过什么」，构建期内联不了——但三处不同，
  // 所以是独立的 op 而不是复用：
  //   1. 落点是**护符区**（amulets），不是随从区。混进 board 会污染「攻击第 N 个随从」
  //      的索引语义，也让护符能被当成随从目标。
  //   2. 取法是「随机 N **种**」：先按名去重，再随机挑 N 种，而不是按费用优先排队。
  //      护符没有身材，费用高低排不出优劣，卡面写的是随机就不该替它择优。
  //   3. 名册不同。护符不是随从，随从名册（ctx.destroyed）刻意不记护符；
  //      这里读的是 separate 的护符名册，两个名册互不影响。
  //
  // keyword 是「拥有【X】」的过滤词（目前只有「谢幕曲」一种用法），空串表示不过滤。
  for (const t of src.summonAmuletByRoster ?? []) {
    if (!t || typeof t !== 'object') continue;
    const count = Number(t.count ?? 1);
    const pickCount = Number(t.pickCount ?? 1);
    const costMax = Number(t.costMax);
    if (!Number.isFinite(count) || count <= 0) continue;
    if (!Number.isFinite(pickCount) || pickCount <= 0) continue;
    // 费用上限缺省视为「不限」，但显式写了非法值（负数/NaN）就整条丢弃：
    // 把 NaN 当不限会让「2费或以下」变成全拿，方向是凭空多给。
    if (t.costMax !== undefined && (!Number.isFinite(costMax) || costMax < 0)) continue;
    // pickMode:'maxCost' = 「被破坏的**原始费用最大**的护符」。
    // 它不能靠「不给 costMax」近似：缺省是不限费用，会随机到任意护符；
    // 也不能写成 costMax:最高费用，构建期根本不知道名册里有什么。
    const pickMode = t.pickMode === 'maxCost' ? 'maxCost' : '';
    ops.push({
      op: 'summonAmuletByRoster',
      count,
      pickCount,
      ...(Number.isFinite(costMax) && t.costMax !== undefined ? { costMax } : {}),
      ...(pickMode ? { pickMode } : {}),
      ...(typeof t.keyword === 'string' && t.keyword ? { keyword: t.keyword } : {}),
      ...gateOf(t),
    });
  }

  // 「本随从进化」：由卡牌效果造成的进化（ruleset.evolution.byEffect）。
  // 提取期只记「发生几次、哪种模式」；能不能真的进化（是否已进化、规则集有没有声明
  // 这条路径）留到结算期判定——那需要场面，而归一化这里没有场面。
  for (const e of src.selfEvolve ?? []) {
    if (!e || typeof e !== 'object') continue;
    const times = Number(e.times);
    if (!Number.isFinite(times) || times <= 0) continue;
    // to:'entrant' = 「使其进化」：监听器（纹章/护符）在结算期把对象换成入场者。
    // 与 grant / buff 同一条口径：when 过滤的是**入场者**（「自己的巨像·随从进入战场时，
    // 使其进化」——被进化的对象是新进来的那只，监听者自己不动）。
    const op = { op: 'selfEvolve', times, mode: e.mode === 'super' ? 'super' : 'normal', ...(e.to ? { to: e.to } : {}), ...gateOf(e) };
    if (e.when && typeof e.when === 'object') op.when = e.when;
    // 「选择自己的战场上的1个(进化前的)(其他)(X·)随从，使其进化」：限定词是硬规则，
    // 原样搬上 op，由 core/damage.js 的 selfEvolveChosenPool 在挑人之前筛掉。
    if (e.excludeSelf === true) op.excludeSelf = true;
    if (e.unevolvedOnly === true) op.unevolvedOnly = true;
    // where 与其它组同形：数据里是嵌套的 `{ where: {…} }`（与 damage/grant 一致），
    // 不是把 maxAttack/tribe 直接铺在条目上——whereOf 收的就是那个内层对象。
    const evoWhere = whereOf(e.where);
    if (evoWhere) op.where = evoWhere;
    // 玩家这一次的选择只在自己区贴得上：pinZone 对 selfFollowerChosen 要求
    // chosenZone==='own'，落到对手区就整条不贴，结算期退回降级挑法。
    if (e.to === 'selfFollowerChosen') pin(op, 'selfFollowerChosen');
    ops.push(op);
  }

  // 「使自己的战场上的所有进化前的随从进化」（【奥义】）/「改为超进化」（【解放奥义】）。
  // 与 selfEvolve 的区别只在作用范围：selfEvolve 是「本随从」，这里是场面上的其它随从，
  // 所以不能在展开期确定是谁——只记「范围（all / count 个）」与模式，结算期再挑。
  //   to:'selfBoardUnevolved'  己方战场上的进化前随从（不含本随从）
  //   alsoSelf:true            本随从也跟着进化（「该随从与本随从进化」）
  for (const e of src.evolveBoard ?? []) {
    if (!e || typeof e !== 'object') continue;
    const all = e.all === true;
    const count = Number(e.count);
    if (!all && (!Number.isFinite(count) || count <= 0)) continue;
    const to = typeof e.to === 'string' && e.to ? e.to : 'selfBoardUnevolved';
    ops.push({
      op: 'evolveBoard',
      to,
      mode: e.mode === 'super' ? 'super' : 'normal',
      ...(all ? { all: true } : { count: Math.trunc(count) }),
      ...(e.alsoSelf === true ? { alsoSelf: true } : {}),
      ...gateOf(e),
    });
  }

  // 「破坏自己的『纹章：X』」：把纹章区里的同名纹章移出去。
  // 纹章自己倒计数到 0 也会消失，但那是**被动到期**；这里是主动破坏，
  // 两件事在数据上分开（countdown 归 tickEmblems，emblemRemove 归这里）。
  //
  // 顺序：先暂存、等 emblemGain 展开完再追加。同一张牌既「获得纹章」又
  // 「破坏自己的纹章」时（堕落），破坏必须发生在获得之后才匹配得上刚拿到的那枚；
  // 按字段自然顺序 push 会变成「先破坏一个还不存在的纹章」而静默空转。
  const pendingEmblemRemove = [];
  for (const e of src.emblemRemove ?? []) {
    const raw = typeof e === 'string' ? e : (e?.name ?? e?.emblemName ?? '');
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    pendingEmblemRemove.push({ op: 'emblemRemove', emblemName: name, ...(typeof e === 'object' ? gateOf(e) : {}) });
  }

  // 破坏 / 消失：都不看血量，直接把目标移出场面。
  // 两者的差别只在「是否触发谢幕曲」，而引擎目前没有谢幕曲，所以结算走同一条路径，
  // 用 via 字段把语义留住——将来补谢幕曲时按 via 分流，不必重跑提取。
  // chosenTarget 只对「对手单体」开放：自毁一个随从通常是无从选择的代价。
  for (const [field, via] of [
    ['destroy', undefined],
    ['vanish', 'vanish'],
  ]) {
    for (const d of src[field] ?? []) {
      if (!d || typeof d.to !== 'string') continue;
      if (!DESTROY_SET.has(d.to)) continue;

      const rawCount = Number(d.count);
      const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

      const op = { op: 'destroy', to: d.to, count, ...gateOf(d) };
      // 动态张数（「破坏随机X个随从，X=敌我随从数之差」）与伤害同一条规则：
      // 提取期只带来源，结算期由 damage.js 的 evalAmount 物化，覆盖 op.count。
      if (d.countSpec && typeof d.countSpec === 'object') op.countSpec = d.countSpec;
      // 目标池筛选（「破坏随机1张**拥有【谢幕曲】的**卡牌」）。
      const where = whereOf(d.where);
      if (where) op.where = where;
      // 与上一条破坏 op 串联：「自己那半破坏成功，对手那半才发动」。
      if (d.requiresPrevDestroy === true) op.requiresPrevDestroy = true;
      // 「若选择了自己的护符，则…」（10664110）：只有把「拆自己的护符」写成本卡
      // 收益前提的卡面才会带这个标位。选择通道缺失时由 damage.js 按它挑池，
      // 预判也走同一个 helper，两者不会分叉。
      if (d.selfAmuletFirst === true) op.selfAmuletFirst = true;
      // 「选择**自己的**战场上的 1 张其他卡牌」（10372210 破坏的荒野）：区与「其他」
      // 是卡面硬规则，不是玩家的自由。缺省（不写）时一切照旧——结算方仍退回
      // 「挑对手残血随从」的旧口径，所以这条通道只影响显式声明了区的卡。
      if (d.zone === 'own' || d.zone === 'foe') op.zone = d.zone;
      if (d.excludeSelf === true) op.excludeSelf = true;
      // 「破坏对手的战场上的所有与其同名的随从」的锚点（11074110 兰佩吉）：
      // 缺省读源单位卡名（旧卡口径），'chosen' 读上一条 op 选中的那个随从。
      if (typeof d.anchor === 'string' && d.anchor) op.anchor = d.anchor;
      // 卡面明文规定先于同批其他 op 时用它（见 applyDamageOps 的 ordered 注释）。
      if (Number.isFinite(Number(d.seq))) op.seq = Number(d.seq);
      // 「若攻击受伤的随从，则破坏交战对手」这类攻击对象条件不能只写在 damage 上：
      // 破坏分支原本一个 requires* 都不搬，条件是**静默失效**的（见 carrySettleConds 注释）。
      carrySettleConds(op, d);
      if (via) op.via = via;
      // 「使其消失，召唤对应数量的复制随从」（10652310 最强的诱惑 / 10272120 阿基姆 / 11064120 亚教偶像）
      if (d.summonCopy === true) op.summonCopy = true;
      // 自毁/变身方向同样要认区：`selfFollowerChosen` 只吃 'own'，`boardCardChosen` 两边都吃。
      pin(op, d.to);
      ops.push(op);
    }
  }

  // 返回手牌：离场但不进墓地、不触发【谢幕曲】。与破坏分成两个 op，
  // 是因为两者的**副作用完全不同**（墓地/谢幕曲/被破坏监听），
  // 合成一个 op 就只能靠 via 字段在结算期分流，而 via 已经用来分「消失」了。
  // 计数缺省 1：卡面「选择…1个随从」不会写没写张数的情形，但护符类的
  // 「本卡牌返回手牌」没有 count，缺省 1 正好对上。
  for (const d of src.bounce ?? []) {
    if (!d || typeof d.to !== 'string') continue;
    if (!BOUNCE_SET.has(d.to)) continue;

    const rawCount = Number(d.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = { op: 'bounce', to: d.to, count, ...gateOf(d) };
    // 目标池筛选与破坏同一条通道：「使对手的攻击力为2或以下的随从返回手牌」。
    const where = whereOf(d.where);
    if (where) op.where = where;
    // 「其他」= 排除正在结算的本卡（selfFollowerChosen 的自动挑法也要剔）。
    if (d.excludeSelf === true) op.excludeSelf = true;
    pin(op, d.to);
    ops.push(op);
  }

  // 身材增减：两个分量都可以为负。攻击力 0、血量 0 的增减没有意义，但仍允许
  // （「+1/+0」这种纯攻击 buff 很常见），只在两个分量都为 0 时才跳过。
  for (const b of src.buff ?? []) {
    if (!b || typeof b.to !== 'string') continue;
    if (!BUFF_SET.has(b.to)) continue;

    // 分量同样可以是动态来源（「本随从+X/+X，X为自己的【连击】」）。
    const atkSpec = b.deltaAttackSpec && typeof b.deltaAttackSpec === 'object' ? b.deltaAttackSpec : null;
    const hpSpec = b.deltaHealthSpec && typeof b.deltaHealthSpec === 'object' ? b.deltaHealthSpec : null;
    const deltaAttack = atkSpec ? 0 : Number(b.deltaAttack) || 0;
    const deltaHealth = hpSpec ? 0 : Number(b.deltaHealth) || 0;
    if (!atkSpec && !hpSpec && deltaAttack === 0 && deltaHealth === 0) continue;

    const rawCount = Number(b.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = {
      op: isDeckTarget(b.to) ? 'deckBuff' : 'buff',
      to: b.to,
      deltaAttack,
      deltaHealth,
      count,
      ...gateOf(b),
    };
    // 「自己的海洋·随从进入战场时，使其+1/+1」这类监听：when 描述**入场者**要满足
    // 什么条件（tribe / keyword / name），由结算方拿 opts.entrant 去比。
    if (b.when && typeof b.when === 'object') op.when = b.when;
    // 「回合结束前，使其+1/+0」：临时增益不进身材，挂在 tempBuffs 上由 revertTempBuffs
    // 在持有者自己的回合结束时回收。不转发这个字段会把一次性的增益变成永久增益。
    if (b.until) op.until = b.until;
    // 卡面明文规定先于同批其他 op 时用它（见 applyDamageOps 的 ordered 注释）：
    // 10371110「破坏的肯定者」必须先按其他卡牌的张数加身材，再毁掉那批卡牌。
    if (Number.isFinite(Number(b.seq))) op.seq = Number(b.seq);
    if (atkSpec) op.deltaAttackSpec = atkSpec;
    if (hpSpec) op.deltaHealthSpec = hpSpec;
    // 目标池筛选（「使自己的战场上的所有『天晶魔手』+1/+0」）：与 grant / destroy 同一条
    // 口径，这里只搬标位，语义交给 core/damage.js 的 filterPool（本文件手上没有场面）。
    // 不搬这一条，where 会在展开层**静默蒸发**：正例照样过，只有反例能露。
    const buffWhere = whereOf(b.where);
    if (buffWhere) op.where = buffWhere;
    if (b.afterUndeadReturn === true) op.afterUndeadReturn = true;
    pin(op, b.to);
    ops.push(op);
  }

  // 「选择自己的手牌中的1张随从，使其+N/+M」（载运飞龙 +2/+2、诚实的诅咒师·丝姬 +3/+0）：
  // 目标是**手牌投影**（mock-game 的 ctx.hands），不是场面单位；出牌时 makeUnit 照这份
  // 投影的 attack/health 生成单位，所以直接改投影字段就是正确的传播路径。
  // type 缺省 follower（卡面写「随从」），tribe 是中文种族名数组，都可选。
  for (const h of src.handBuff ?? []) {
    if (!h || typeof h !== 'object') continue;
    const deltaAttack = Number(h.deltaAttack) || 0;
    const deltaHealth = Number(h.deltaHealth) || 0;
    if (deltaAttack === 0 && deltaHealth === 0) continue;
    const type = typeof h.type === 'string' && h.type ? h.type : 'follower';
    if (type !== 'follower' && type !== 'spell' && type !== 'amulet') continue;
    const rawCount = Number(h.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;
    const op = { op: 'handBuff', deltaAttack, deltaHealth, count, type, ...gateOf(h) };
    if (typeof h.tribe === 'string' && h.tribe) op.tribe = h.tribe;
    ops.push(op);
  }

  // 「本随从失去【守护】」（约束的《正义》·伊兰翠）：移除关键词带来的**全部**场面标记。
  // 与 grant 相反——keyword 是中文字面，标记集合由 ruleset.grantsOf 在结算期解析。
  // 目标词沿用 GRANT_SET（selfUnit/selfFollowerChosen 等），不另开一套词表。
  for (const r of src.removeKeyword ?? []) {
    if (!r || typeof r.keyword !== 'string' || !r.keyword) continue;
    if (!GRANT_SET.has(r.to)) continue;
    const op = { op: 'removeKeyword', to: r.to, keyword: r.keyword, ...gateOf(r) };
    if (r.when && typeof r.when === 'object') op.when = r.when;
    ops.push(op);
  }

  // 「使对手的战场上的所有随从的攻击力变为4」：赋值，不是增减。
  // 不能折成 buff（「变为 N」既可能抬高也可能压低，而 buff 的分量是相对值）；
  // 目标词仍走 BUFF_SET——它们本来就是「一片随从」，只是动作不同。
  for (const s of src.setAttack ?? []) {
    if (!s || typeof s.to !== 'string') continue;
    if (!BUFF_SET.has(s.to)) continue;
    const attack = Number(s.attack);
    if (!Number.isFinite(attack) || attack < 0) continue;
    if (s.attackSpec && typeof s.attackSpec === 'object') continue; // 动态赋值暂不支持，宁可不算
    ops.push({ op: 'setAttack', to: s.to, attack, ...gateOf(s) });
  }

  // 「选择对手的战场上的1个随从，使其生命值变为1」（纯洁冰晶·莉莉）：赋值当前生命值，
  // **不动 maxHealth**——卡面写的是"生命值变为1"，不是"上限变为1"；上限跟着降会把
  // 之后的治疗一并压死。也不能折成 buff：「变为N」是绝对值，而 buff 的分量是相对值。
  // 目标词与 setAttack 同一套 BUFF_SET（含 *Chosen，玩家的那次选择贴在 op 上）。
  // health < 1 一律不展开：卡面没有「变为0」的写法，遇到就是数据错，宁可不结算。
  for (const s of src.setHealth ?? []) {
    if (!s || typeof s.to !== 'string') continue;
    if (!BUFF_SET.has(s.to)) continue;
    const health = Number(s.health);
    if (!Number.isFinite(health) || health < 1) continue;
    // pin 必须调：它才是把玩家那次「选择」贴到 op 上的唯一通道。漏掉不会报错，
    // 只会静默降级成「替玩家挑一只」——那正是最该避免的决策偏差。
    const op = { op: 'setHealth', to: s.to, health, ...gateOf(s) };
    pin(op, s.to);
    ops.push(op);
  }

  // 变身：把目标原地换成另一张卡。身材/关键词与召唤一样在构建期内联，
  // 因为「变身为『伊鞠的小鬼』」后面跟的是一张具体卡，不查卡库也能确定身材。
  // 没有目标就不展开——变身必须知道变谁，猜一个比不变身更容易算错。
  for (const t of src.transform ?? []) {
    if (!t || typeof t.to !== 'string') continue;
    if (!TRANSFORM_SET.has(t.to)) continue;
    if (!t.name) continue;
    const health = Number(t.health);
    if (!Number.isFinite(health) || health <= 0) continue;
    const op = {
      op: 'transform',
      to: t.to,
      cardId: t.cardId == null ? undefined : String(t.cardId),
      name: String(t.name),
      attack: Number(t.attack) || 0,
      health,
      keywords: Array.isArray(t.keywords) ? t.keywords : [],
      ...gateOf(t),
    };
    pin(op, t.to);
    ops.push(op);
  }

  // 「变身为（某一方）牌组中的随机1张…的复制」（10533310 壮美的明越花）。
  // 与上一条的差别只有**变身的来源**：上面在构建期就能内联出目标卡，这里要等到
  // 结算期才知道抽到哪一张（而且同一次效果里每个随从各抽一次）。所以只记下
  // 「抽谁的牌组 + 要不要按类型过滤」，落地在 core/damage.js 的
  // applyTransformRandomOp——牌组只有持有对局的那一层才拿得到（opts.piles）。
  for (const t of src.transformRandom ?? []) {
    if (!t || typeof t !== 'object' || typeof t.to !== 'string') continue;
    if (!TRANSFORM_SET.has(t.to)) continue;
    // deck 三值取自卡面：self/foe。写错的一律按 self——这一侧是**自己**的牌组内容，
    // 自己的牌组对双方都可见；反过来一旦错认成对手牌组，就会把对手的牌库内容
    // 当成可预期的答案，等于凭空多出一份信息优势。
    const deck = t.deck === 'foe' ? 'foe' : 'self';
    const filter = t.filter === 'minion' ? 'minion' : null;
    const op = { op: 'transformRandom', to: t.to, deck, filter, ...gateOf(t) };
    pin(op, t.to);
    ops.push(op);
  }

  // 关键词授予：keyword 是中文名，marks 在运行期由 ruleset 翻。
  // 「使其获得『【谢幕曲】召唤1个与本随从同名的随从』」（纹章：理想国之神·列加尔）。
  // 它不能走下面那条 grant：grant 只认 ruleset.grantsOf 里的**关键词标记**，而这里
  // 授予的是一整条谢幕曲正文。所以单列一个 op，由结算期把"本随从"快照挂到单位上，
  // 死亡时再补成一条 summon（见 adapter 的 resolveLastWords / 浅模拟的 simLastWords）。
  for (const g of src.grantDeathSummon ?? []) {
    if (!g || typeof g !== 'object') continue;
    const to = typeof g.to === 'string' ? g.to : 'entrant';
    if (!GRANT_SET.has(to)) continue;
    ops.push({ op: 'grantDeathSummon', to, ...gateOf(g) });
  }

  for (const g of src.grant ?? []) {
    if (!g || typeof g.to !== 'string' || !GRANT_SET.has(g.to)) continue;
    const keyword = String(g.keyword ?? '').trim();
    if (!keyword) continue;

    // count 可以是动态的（「随机X个」，X为自己的纹章数）：与 damage 同一条路，
    // 只搬运来源，求值留给结算期。
    const countSpec = g.countSpec && typeof g.countSpec === 'object' ? g.countSpec : null;
    const rawCount = Number(g.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;
    if (!countSpec && count <= 0) continue;

    const op = { op: 'grant', to: g.to, keyword, count: countSpec ? 0 : count, ...gateOf(g) };
    if (countSpec) op.countSpec = countSpec;
    // 「使那2个『怨灵』获得【虹吸】」：limit 是**范围上限**（最多 N 个），与 count
    // （抽几个目标）不是一回事。全体类目标（selfFollowerAll / enemyFollowerAll）
    // 结算时不读 count，而库里现有 5 条全体授予都带 count:1（卡面写的是「所有…」）——
    // 把 count 兼作上限会把它们从「全体」缩成「1 个」，那是误算而不只是少算。
    // 所以上限单开一个字段，只有明确写了 limit 的条目才收窄。
    const rawLimit = Number(g.limit);
    if (Number.isFinite(rawLimit) && rawLimit > 0) op.limit = Math.trunc(rawLimit);
    // 目标池筛选（「攻击力为4或以下的随从」）。随机/全体类目标靠它把不可及的单位挡在外面。
    const where = whereOf(g.where);
    if (where) op.where = where;
    // 职业限定（「其他所有皇家护卫·随从获得【屏障】」）走 op.cls 这条独立通道，
    // 与 buff / 手牌 / 入场者三处用的是同一套前缀匹配。搬漏了不会报错，
    // 只会让「皇家护卫吃到屏障」变成「全队吃到屏障」——算错而不是少算。
    if (typeof g.cls === 'string' && g.cls) op.cls = g.cls;
    // 时限（「对手的回合结束前，使其获得…」）原样透传：结算方按它把授予记成临时标记，
    // 提取期不判断到期时机，只搬运卡面写的那个词。
    if (g.until) op.until = g.until;
    // 卡名/卡号限定（「选择自己的战场上的1个『绝叫与爱绝的显现·鲁鲁纳伊&巴娜蕾卡』，
    // 使其获得【疾驰】」）。只搬**显式写了**的那一项，缺省仍是不限。
    //
    // 这一项搬漏了不会报错，只会让 applyGrantOp 退化成「贴给场上最强的那个」——
    // 疾驰落到别的随从身上就是凭空多一次攻击，方向是**多算**。与 limit / cls /
    // where 属同一类陷阱：提取期少搬一个筛选字段，结算期就把范围放大。
    if (g.cardId != null) op.cardId = String(g.cardId);
    if (typeof g.name === 'string' && g.name) op.name = g.name;
    // 与 buff 同一条：when 过滤的是入场者（「自己的妖精·随从进入战场时，使其获得【疾驰】」）。
    if (g.when && typeof g.when === 'object') op.when = g.when;
    // 与 buff 同一条 seq 通道：卡面写明「+2/+2 且获得【突进】」时，两条 op 落在同一个
    // 随机目标上，必须先贴关键词再改身材（改完身材 pickTargets 的排序前提就变了）。
    // 不搬这一行时 grant 的 seq 恒为 0，只能靠数组顺序，改 op 顺序就会静默错位。
    if (Number.isFinite(Number(g.seq))) op.seq = Number(g.seq);
    carrySettleConds(op, g);
    pin(op, g.to);
    ops.push(op);
  }

  // 「获得『回合结束时，对自己的主战者造成N点伤害，对本随从造成M点伤害』」
  // （10774120 之外的第二处延迟时点）：给对方随从挂一份"到期自伤债"。
  // 与 expire 分成两段而不是复用：expire 兑现的是**离场**，这条兑现的是**伤害**，
  // 两者的执行者（expireMarkedDeaths / resolveTurnEnd 的 a0 段）不同。
  // 目标词只收结算方真的实现过的那几个——写了没人认识，就是一条永不兑现的死 op。
  for (const x of src.grantTurnEnd ?? []) {
    if (!x || typeof x.to !== 'string' || !TURN_END_TARGET_SET.has(x.to)) continue;
    const leader = Number(x.leader) || 0;
    const unit = Number(x.unit) || 0;
    if (leader <= 0 && unit <= 0) continue;

    const countSpec = x.countSpec && typeof x.countSpec === 'object' ? x.countSpec : null;
    const rawCount = Number(x.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = { op: 'grantTurnEnd', to: x.to, leader, unit, count, ...gateOf(x) };
    if (countSpec) op.countSpec = countSpec;
    const where = whereOf(x.where);
    if (where) op.where = where;
    if (x.when && typeof x.when === 'object') op.when = x.when;
    carrySettleConds(op, x);
    pin(op, x.to);
    ops.push(op);
  }

  // 「使自己的牌组中的所有费用为1、3、5、7、9的卡牌消失」（破灭屠戮者）。
  // 牌库内永久移除，与 deckBuff 同属"摸不到的东西"，只在真实引擎结算；
  // 浅模拟看不到牌库内容（见 core/deck.js 文件头），这一段在那里是空操作。
  // 费用清单原样搬运，不做任何补全——多认一个费用就是凭空删掉牌库里的牌。
  for (const v of src.vanishDeck ?? []) {
    if (!v || typeof v !== 'object') continue;
    const costs = Array.isArray(v.costs)
      ? v.costs.map((c) => Number(c)).filter((c) => Number.isFinite(c) && c >= 0)
      : [];
    // 「原始费用为N或以下」：卡面给上界时用 maxCost（与 costs 清单互斥，见 deck.js）。
    const maxCost = Number(v.maxCost);
    const minCost = Number(v.minCost);
    const hasRange = Number.isFinite(maxCost) || Number.isFinite(minCost);
    if (costs.length === 0 && !hasRange) continue;
    const op = { op: 'vanishDeck', to: 'selfDeck', costs };
    if (Number.isFinite(maxCost) && maxCost >= 0) op.maxCost = Math.trunc(maxCost);
    if (Number.isFinite(minCost) && minCost >= 0) op.minCost = Math.trunc(minCost);
    ops.push(op);
  }

  // 「使自己的牌组中的重复卡牌消失并只保留1张」（试炼的石板）。
  // 与 vanishDeck 同族：牌库内的永久移除，只在真实引擎结算，浅模拟看不到牌库内容。
  // 「重复」按 cardId 判（与 deckUnique 投影同一口径），保留**牌库中靠前**的那张——
  // 卡面没规定留哪一张，靠前的那张决定后续抽牌顺序，留它最不扰动牌序。
  // 元素写成对象只为将来能挂门槛（gateOf）。
  for (const d of src.dedupeDeck ?? []) {
    if (!d || typeof d !== 'object') continue;
    ops.push({ op: 'dedupeDeck', to: 'selfDeck', ...gateOf(d) });
  }

  // 「使自己的牌组中的所有卡牌的费用变为一半」（绚丽凤凰·小凤）。
  // 与 vanishDeck / dedupeDeck 同族：牌库内容只有 mock 引擎握着，浅模拟看不到
  // （见 core/deck.js 文件头），所以这条 op 在那里是空操作——延迟收益要等牌
  // **抽上来之后**才影响候选评分，这是刻意接受的漏算方向。
  // 落点固定 'selfDeck'：数据里不给 to，多一个可填的字段就多一处填错的机会。
  for (const h of src.deckCostHalf ?? []) {
    if (!h || typeof h !== 'object') continue;
    ops.push({ op: 'deckCostHalf', to: 'selfDeck', ...gateOf(h) });
  }

  // 「使自己的所有手牌返回牌组。抽取X张卡牌。X为因本能力返回牌组的张数。」
  // （高洁哲学家 / 奥夜花·释藤）
  //
  // 返回与抽取**合成一条 op**，不拆成 returnHand + draw 两条：
  //   1. X 只有返回之后才知道，draw 通道拿不到这个数；
  //   2. 入场曲的通道顺序是固定的分段（伤害→召唤→…→检索→抽牌→牌库），
  //      拆开就只能「先返回再抽」，而卡面上的「发动N次」要求的是
  //      返回→抽→返回→抽；各自 repeat 会变成 返回→返回→抽→抽
  //      （第二次返回时手牌已经是空的，X 变 0）。
  // 落点是手牌与牌库内容，两样都只有 adapter 有（见 resolveReturnHandOps），
  // 所以这条 op 不吃 gate 以外的参数：drawSame 缺省 false，
  // 卡面没写「抽取」时不能凭默认值多抽一手牌。
  for (const r of src.returnHandToDeck ?? []) {
    if (!r || typeof r !== 'object') continue;
    const op = { op: 'returnHand', to: 'selfDeck', drawSame: r.drawSame === true, ...gateOf(r) };
    // 「选择自己的1张手牌，使其返回牌组」（懒惰女仆）与「使自己的所有手牌返回牌组」
    // 共用一条 op：count 缺省 = 全部（既有语义），写了有限正整数才是「只返回 N 张」。
    // 0 / 负数 / NaN 一律不透传——那会把「全部返回」悄悄缩成「一张不返回」，
    // 而后续的抽牌照抽，等于白送手牌，属于算错而不是少算。
    const rawCount = Number(r.count);
    if (Number.isFinite(rawCount) && rawCount > 0) op.count = Math.trunc(rawCount);
    carrySettleConds(op, r);
    ops.push(op);
  }

  // 「自己的回合结束时，使本随从消失」：挂到期标记，不当场结算。
  // 与 grant 分成两段而不是并成一段，是因为它可以独立出现（没有关键词授予也有到期离场），
  // 而两段必须用**同一个** count / countSpec / where 才能抽到同一批单位——
  // pickTargets 是确定性的（按血量、攻击力排序），参数一致就必然落在同一批上。
  for (const x of src.expire ?? []) {
    if (!x || typeof x.to !== 'string' || !EXPIRE_SET.has(x.to)) continue;
    // 只认「自己的回合结束时」这一个时点。别的时点没有到期执行者，
    // 收进来就是个永不兑现的标记，不如不收——漏算优于算错。
    const at = String(x.at ?? 'ownTurnEnd');
    if (at !== 'ownTurnEnd') continue;

    const countSpec = x.countSpec && typeof x.countSpec === 'object' ? x.countSpec : null;
    const rawCount = Number(x.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = { op: 'expire', to: x.to, at, mode: x.mode === 'destroy' ? 'destroy' : 'vanish', count: countSpec ? 0 : count, ...gateOf(x) };
    if (countSpec) op.countSpec = countSpec;
    const where = whereOf(x.where);
    if (where) op.where = where;
    if (x.when && typeof x.when === 'object') op.when = x.when;
    carrySettleConds(op, x);
    pin(op, x.to);
    ops.push(op);
  }

  // 「1回合可以攻击N次」的授予：与 grant 分家，因为关键词表里没有这一条，
  // ruleset.grantsOf 翻不出标记，能改的只有 attacksPerTurn / attacksLeft 两个数。
  // 允许的目标集合刻意比 grant 窄：这条只会出现在「自己/入场者」身上（目前唯一来源是
  // 纹章：贝尔迪俪亚&卡诗黛儿，body 写的是「自己的超进化后的随从攻击随从时」）。
  for (const a of src.attackTimes ?? []) {
    if (!a || typeof a.to !== 'string' || !ATTACK_TIMES_SET.has(a.to)) continue;
    // delta 缺省 1；小于等于 0 的增量没有意义（卡面只有「攻击N次」这一种方向）。
    const delta = Number(a.delta) || 1;
    if (delta <= 0) continue;

    const rawCount = Number(a.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? rawCount : 1;

    const op = { op: 'attackTimes', to: a.to, delta, count, ...gateOf(a) };
    if (a.until) op.until = a.until;
    if (a.when && typeof a.when === 'object') op.when = a.when;
    if (a.cls) op.cls = a.cls;
    pin(op, a.to);
    ops.push(op);
  }

  // 「使自己的墓场+2」（纹章：末日变换·格莫瑞）。墓场在本引擎里是一个**数字**
  // （side.cemetery），被破坏的卡只把计数加上去，没有可搬的卡牌实体——所以这条
  // 只改计数，不影响任何卡牌区。delta 为 0 直接丢：写 0 等于没印（同一口径见
  // leaderMaxHealth），绝不能悄悄写一个求值为 0 的键。
  for (const c of src.cemetery ?? []) {
    if (!c || typeof c !== 'object') continue;
    const delta = Number(c.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const op = { op: 'cemetery', delta, ...gateOf(c) };
    if (c.to === 'enemy') op.to = 'enemy';
    ops.push(op);
  }

  // 主战者生命值最大值的增减。delta 是**带符号**的（卡面印的是「最大值-2」），
  // 所以 0 是唯一被丢掉的写法——写成 0 等于没印。
  //
  // 另有两种**非增量**写法（卡面不写「±N」，写的是「变为…」）：
  //   ratio —— 「变为一半」（11074110 人灭三恶·兰佩吉）：改成当前上限的比例；
  //   set   —— 「变为1」（90004310 阿斯塔罗特的宣判）：改成绝对值。
  // 三者互斥；同时出现时按 ratio > set > delta 的顺序取（卡面只会写一种）。
  for (const m of src.leaderMaxHealth ?? []) {
    if (!m || typeof m.to !== 'string' || !LEADER_MAX_SET.has(m.to)) continue;
    const delta = Number(m.delta);
    const ratio = Number(m.ratio);
    const setTo = Number(m.set);
    const hasRatio = m.ratio != null && Number.isFinite(ratio) && ratio > 0 && ratio < 1;
    const hasSet = m.set != null && Number.isFinite(setTo) && setTo > 0;
    if (!hasRatio && !hasSet && (!Number.isFinite(delta) || delta === 0)) continue;
    const op = { op: 'leaderMaxHealth', to: m.to, delta: Number.isFinite(delta) ? delta : 0, ...gateOf(m) };
    if (hasRatio) op.ratio = ratio;
    if (hasSet) op.set = setTo;
    if (m.when && typeof m.when === 'object') op.when = m.when;
    ops.push(op);
  }

  // 「本纹章的倒计数-1」：改的是纹章自己的倒计数，不是身材、不是费用、也不是伤害，
  // 所以单列一个 op。scope 缺省 'self'（只动监听者这个纹章）；
  // 另一类写法「使自己的所有纹章的倒计数+N」用 scope:'all'。
  // 永久纹章（countdown 为 null）不吃这条，由结算方判——那不是这里的事。
  for (const c of src.emblemCountdown ?? []) {
    if (!c || typeof c !== 'object') continue;
    const delta = Number(c.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const op = { op: 'emblemCountdown', delta, ...gateOf(c) };
    if (c.scope === 'all') op.scope = 'all';
    // 具名纹章：卡面写「自己的『纹章：X』的倒计数-1」时，承载者是纹章区里那个
    // 名字对得上的纹章，而不是当前结算单位。名字原样透传，结算期按完全相等匹配
    // ——纹章名里有「·」和长前缀（『纹章：狡诈的堕天司·彼列』），前缀匹配会误伤。
    if (typeof c.name === 'string' && c.name.trim()) op.name = c.name.trim();
    if (c.when && typeof c.when === 'object') op.when = c.when;
    ops.push(op);
  }

  // 「本护符的倒计数±N」：改的是这张护符自己的吟唱倒计数。与纹章那条同构，
  // 但承载者是 amulets 区，归零要真的触发【谢幕曲】（纹章归零不算破坏、不进墓地，
  // 护符归零算），所以结算方分开写。times 走 countSpec 那条通用物化通道。
  for (const c of src.amuletCountdown ?? []) {
    if (!c || typeof c !== 'object') continue;
    const delta = Number(c.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const op = { op: 'amuletCountdown', delta, ...gateOf(c) };
    if (c.times && typeof c.times === 'object') op.countSpec = c.times;
    if (c.when && typeof c.when === 'object') op.when = c.when;
    // 具名目标（「使自己的战场上的随机1张『月影指环』的倒计数+1」10764110）：
    // 承载者是护符区里名字对得上的那（几）张，而不是当前结算单位自己。名字原样透传，
    // 结算期按完全相等匹配；具名路径下 count 是「选几张」，不再是本卡自带的倍数语义。
    if (typeof c.name === 'string' && c.name.trim()) op.name = c.name.trim();
    if (c.count != null && Number.isFinite(Number(c.count))) op.count = Number(c.count);
    ops.push(op);
  }

  // 「回合结束前，使自己的所有手牌的费用+N/-N」（纹章：转动的《命运之轮》·斯洛士）。
  // 手牌是**投影**对象，费用改动直接写回 card.cost，再由 core/damage.js 记下原始值、
  // 在持有者自己的回合结束时还原（与临时增益同一套到期纪律）。
  // 这里只搬带符号的 delta——下限、回滚都不在这里做。
  for (const h of src.handCost ?? []) {
    if (!h || typeof h !== 'object') continue;
    const delta = Number(h.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const op = { op: 'handCost', delta, ...gateOf(h) };
    if (h.until) op.until = h.until;
    // 职业限定：「自己的手牌中的所有梦魇·卡牌的费用-2」（赛蕾丝）。中立卡不吃。
    if (h.cls) op.cls = h.cls;
    // 类型/种族限定（「自己的手牌中的所有玛纳利亚·法术的费用-1」10833110）：
    // type 用手牌投影的引擎词（follower/spell/amulet），tribe 是中文种族名数组。
    if (typeof h.type === 'string' && h.type) op.type = h.type;
    if (typeof h.tribe === 'string' && h.tribe) op.tribe = h.tribe;
    // 没有「回合结束前」的写法是**永久**减费，不能进临时账（见 damage.js applyHandCostOp）。
    if (h.permanent === true) op.permanent = true;
    if (h.when && typeof h.when === 'object') op.when = h.when;
    ops.push(op);
  }

  // 「从以下未发动的能力中随机发动 1 个」（转动的《命运之轮》·斯洛士，随从与纹章各一份）：
  // 每个模式先各自展开成一份完整 op 列表，再打包成**一条** randomUnfired。
  // 不能摊平成同级 op —— 摊平会把三个模式在同一个时点一起结算，等于每回合白拿三份收益；
  // 择一必须发生在结算期（那时才知道哪些已经发动过），见 core/unfired.js。
  //
  // 与它并列的 sequentialUnfired 是同一种打包，只是择一规则换成「按顺序」：
  // 卡面写「**按顺序**发动以下 1 个未发动的能力」（纹章：诺茵华薇儿的审讯、
  // 千金大参谋·阿尔梅莉洁），写「随机」的才走上面那条。两者的记账共用一份 `unfired`。
  for (const key of ['randomUnfired', 'sequentialUnfired']) {
    const list = src[key];
    if (!Array.isArray(list)) continue;
    const modes = [];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      // 模式内部与普通正文同构，所以递归复用同一套词表校验，不再写第二份解析。
      // 递归时丢掉 chosenTarget：模式里目前只有自方全场/主战者这类无选择目标，
      // 带着外层 pin 反而会把它钉到与本模式无关的目标上。
      const inner = expandEffects({ onPlay: m }, {});
      if (inner.length > 0) modes.push(inner);
    }
    if (modes.length === 0) continue;
    const op = { op: 'randomUnfired', modes };
    if (key === 'sequentialUnfired') op.order = 'sequential';
    ops.push(op);
  }

  // 回复：只在主战者/本卡自己身上发生，没有「选择回复哪个随从」的形态。
  for (const h of src.heal ?? []) {
    if (!h || typeof h.to !== 'string' || !HEAL_SET.has(h.to)) continue;
    const amount = Number(h.amount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const op = { op: 'heal', to: h.to, amount, ...gateOf(h) };
    if (h.when && typeof h.when === 'object') op.when = h.when;
    carrySettleConds(op, h);
    ops.push(op);
  }

  // 资源回复 / 扩张：能量点（PP）与进化点（EP/SEP）。
  // 「使能量点最大值+1」和「回复2点能量点」是不同的事，前者改写整局的资源上限，
  // 后者只是补充当前回合的余额——混成同一个数值会让 ramp 卡被当成废牌。
  for (const r of src.restore ?? []) {
    if (!r || typeof r !== 'object') continue;
    if (!RESTORE_SET.has(r.what)) continue;
    // 「回复自己X点能量点，X为自己的战场上的其他随从的张数」（10573110 神经遮蔽者）：
    // 与伤害、增益同一条动态通道——提取期只带来源，结算期由 damage.js 的
    // evalAmount 物化并覆盖 op.amount。静态写法（大部分 ramp 卡）仍走 amount。
    const ppSpec = r.amountSpec && typeof r.amountSpec === 'object' ? r.amountSpec : null;
    const amount = Number(r.amount);
    if (!ppSpec && (!Number.isFinite(amount) || amount === 0)) continue;
    const op = { op: 'restore', what: r.what, amount: ppSpec ? 0 : amount, ...gateOf(r) };
    if (ppSpec) op.amountSpec = ppSpec;
    // 「若选择了自己的护符，则回复2点能量点」（10663210 崇高的天书）：条件挂在
    // **同批前一条破坏**上，不是 gate 能表达的东西（gate 只看局面/计数器）。
    // 结算方在批首按 requiresPrevSelfAmulet 预判一次，与破坏段看到同一个结论。
    if (r.requiresPrevSelfAmulet === true) op.requiresPrevSelfAmulet = true;
    ops.push(op);
  }

  // 计数器加值：「使自己的所有手牌发动N次魔力增幅」→ spellboost +N。
  // 引擎不知道哪个计数器叫什么，名字、数值与**落点**都由 op 带，结算方按 ruleset 的
  // counters 声明去找位置（见 core/dynamic.js 的 addCounter / bumpHandCounters）。
  // to:'hand' 表示加在每张手牌各自的计数上（【魔力增幅】），缺省是玩家级计数。
  for (const c of src.counter ?? []) {
    if (!c || typeof c.name !== 'string' || !c.name) continue;
    const amount = Number(c.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    ops.push({ op: 'counter', name: c.name, amount, ...(c.to ? { to: c.to } : {}), ...gateOf(c) });
  }

  // 抽牌：没有目标，只有张数，所以不需要词表校验，任何 count 都能安全降级成 1。
  // 结算由 core/draw.js 负责（真实摸牌 / 浅模拟只计数）。
  //
  // 带过滤键时是**定向抽牌**（「抽取1张生命值为4的随从」「抽取1张土之印护符」）：
  // 不是摸牌库顶，而是从牌库里挑一张符合描述的卡。过滤键与 summonDeck 同名同义，
  // 多出一个 healthEq（生命值恰为 N——卡面写「生命值为4」是等值，不是上限）。
  for (const d of src.draw ?? []) {
    const raw = Number(d?.count);
    const count = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
    if (count <= 0) continue;
    const op = { op: 'draw', count, ...gateOf(d) };
    if (typeof d?.type === 'string' && d.type) op.type = d.type;
    if (typeof d?.tribe === 'string' && d.tribe) op.tribe = d.tribe;
    // 职业限定（「抽取2张皇家护卫·随从」）：与 type/tribe 同一条定向通道。
    // 搬漏了不会报错，只会退化成「抽牌库顶的任意一张」——算错而不是少算。
    if (typeof d?.cls === 'string' && d.cls) op.cls = d.cls;
    const maxCost = Number(d?.maxCost);
    if (Number.isFinite(maxCost) && maxCost >= 0) op.maxCost = Math.trunc(maxCost);
    // 「抽取1张原始费用为5或以上的卡牌」（11042310 收集的显现）：与 maxCost 对称的下界，
    // 少了它这条检索会退化成「抽牌库顶任意一张」——是误算，不是漏算。
    const minCost = Number(d?.minCost);
    if (Number.isFinite(minCost) && minCost >= 0) op.minCost = Math.trunc(minCost);
    // 「费用为N」是等值，与 maxCost 是两件事（卡面写「费用为1的法术」不是「1费或以下」）。
    const costEq = Number(d?.costEq);
    if (Number.isFinite(costEq) && costEq >= 0) op.costEq = Math.trunc(costEq);
    // 「费用为X的随从，X为自己的【连击】」：X 在结算那一刻才知道，展开期只搬运来源。
    // 形状校验与物化都在 core/draw.js（它握着 ruleset 的计数器声明表）；
    // 认不出就整条 op 不结算——退化成「抽 0 费」等于把随机检索换成一张具体卡。
    if (d?.costEqSpec && typeof d.costEqSpec === 'object' && !Array.isArray(d.costEqSpec)) {
      op.costEqSpec = d.costEqSpec;
    }
    // 「抽取X张卡牌。X为自己的【连击】」（10513310 优雅的虫风花）：张数本身也是变量。
    // 与 costEqSpec 同一条纪律——展开期只搬运来源，形状校验与物化在 core/draw.js。
    // 少了这条通道，`count` 缺失会兜底成 1 张：卡面写「抽 X 张」的牌永远只抽 1 张，
    // 是**静默的少抽**，比报错更难查。
    if (d?.countSpec && typeof d.countSpec === 'object' && !Array.isArray(d.countSpec)) {
      op.countSpec = d.countSpec;
    }
    // 「N种」= 不同卡名的 N 张。缺了它会把「抽取2种费用为1的法术」当成抽两张同名卡。
    if (d?.distinct === true) op.distinct = true;
    // 「抽取所有『X』」：具名全取。name 与场上池的 where.name 同义（卡名精确相等，
    // 绝不前缀匹配——「魔煌的诡谲者·拉斯提」与带后缀的同系列卡共享前缀）。
    if (typeof d?.name === 'string' && d.name) op.name = d.name;
    if (d?.all === true) op.all = true;
    // 「，使其获得【K】」：给**这次抽到的卡**加关键词。挂在同一条 op 上是刻意的，
    // 否则会变成「所有同名手牌都获得」，含此前已经在手的那几张。
    if (typeof d?.handKeyword === 'string' && d.handKeyword) op.handKeyword = d.handKeyword;
    // 「抽取1张拥有【融合】的卡牌」（11072110 人灭富豪）：按**卡牌自带的关键词**过滤，
    // 与上一条 handKeyword（抽到后追加上去）语义相反，所以单开一个键。
    // 【融合】就落在卡库 keywords 里，直接字符串比对（见 core/draw.js 的 drawMatches）。
    if (typeof d?.keyword === 'string' && d.keyword) op.keyword = d.keyword;
    const healthEq = Number(d?.healthEq);
    if (Number.isFinite(healthEq) && healthEq > 0) op.healthEq = Math.trunc(healthEq);
    if (d?.to === 'foe') op.to = 'foe';
    const costDelta = Number(d?.costDelta);
    if (Number.isFinite(costDelta) && costDelta !== 0) op.costDelta = Math.trunc(costDelta);
    ops.push(op);
  }

  // 「使自己的战场上的土之印+N」：护符堆叠的增减（见 core/dynamic.js 的 addEarthSigil）。
  // 与 counter 同形但不是计数器——土之印住在护符上，不在 player.counters 里。
  for (const e of src.earthSigil ?? []) {
    const delta = Number(e?.delta);
    if (!Number.isFinite(delta) || delta === 0) continue;
    ops.push({ op: 'earthSigil', delta, ...gateOf(e) });
  }

  // 舍弃手牌：手牌内容对 AI 不完全可见（对手）或价值未知（自己），
  // 所以只记张数，具体丢哪张由结算方按规则决定（见 core/damage.js）。
  //
  // 两个可选的收窄键（缺省时行为与旧口径完全一致）：
  //   pickMode:'minCost' —— 「使自己的手牌中的随机1张费用最小的卡牌消失」
  //                          （90061140 地害之兔）：先按卡面挑出费用最小的那张。
  //   vanish:true       —— 「消失」而不是「舍弃」：卡不进墓地（地狱/墓地计数不吃）。
  for (const d of src.discard ?? []) {
    const raw = Number(d?.count);
    const count = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 1;
    if (count <= 0) continue;
    const op = { op: 'discard', count, from: d?.from ?? 'selfHand', ...gateOf(d) };
    if (typeof d?.pickMode === 'string' && d.pickMode) op.pickMode = d.pickMode;
    if (d?.vanish === true) op.vanish = true;
    // 与 damage/buff 同一条 seq 通道：「舍弃…，发动X次伤害，X为舍弃的张数」
    // （11044110）里伤害必须排在舍弃之后，而展开期的固有顺序是「伤害在前、
    // 舍弃在后」（discard 排在展开函数末尾）。数据给两条各写一个 seq 即可。
    if (Number.isFinite(Number(d?.seq))) op.seq = Number(d.seq);
    // 「若自己的手牌中有证据·护符，则舍弃其中随机1张」（11042310 收集的显现 /
    // 11043110 天噬抢劫犯）与「舍弃自己的手牌中的**所有**证据·护符」（11044110）：
    // 挑哪一张由判据决定，不能退化成「随机弃一张」。判据只认三种，写错就整条不弃
    // （方向是漏算，不会把关键手牌白丢）。
    if (d?.where && typeof d.where === 'object' && !Array.isArray(d.where)) {
      const where = {};
      if (typeof d.where.tribe === 'string' && d.where.tribe) where.tribe = d.where.tribe;
      if (typeof d.where.type === 'string' && d.where.type) where.type = d.where.type;
      if (typeof d.where.keyword === 'string' && d.where.keyword) where.keyword = d.where.keyword;
      if (Object.keys(where).length > 0) {
        op.where = where;
        if (d?.all === true) op.all = true;
      }
    }
    ops.push(op);
  }

  // 纹章：给自己挂一个纹章区里的持久效果。定义体不在 core 里（core 不读卡库），
  // 这里只搬名字，末尾的 resolver 再补成完整定义。
  for (const e of src.emblemGain ?? []) {
    const raw = typeof e === 'string' ? e : (e?.name ?? '');
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    // to 只有「使对手获得」/「使双方获得」才写；「使自己获得」是默认，不占字段
    const to = typeof e === 'object' && e?.to ? { to: e.to } : {};
    ops.push({ op: 'emblemGain', emblemName: name, ...to, ...(typeof e === 'object' ? gateOf(e) : {}) });
  }

  // 上面暂存的「破坏自己的纹章」在这里落地：顺序固定在 emblemGain 之后。
  if (pendingEmblemRemove.length > 0) ops.push(...pendingEmblemRemove);

  // 【模式】：同一张牌打出时由玩家从若干分支里选。
  // 平铺的 op 与该选择并存（「【入场曲】召唤3个骑士。【模式】选择1个能力发动」
  // 两件事都会发生），所以平铺部分照常展开完，再追加被选中的那个分支。
  // 不传 modeIndex 时默认取第 0 个分支：这保证「无模式偏好」的旧调用方
  // 拿到的是确定结果，而不是把全部分支叠加。
  //
  // 也有「选择2个能力发动」这种**多选**（启程的退场）。单选与多选走同一条路：
  // 先把选择收敛成一个下标数组 picked，再把每个被选中的分支各自展开追加。
  // 多选时分支顺序按卡面下标升序，与玩家点选顺序无关——同一组选择只有一种结算顺序，
  // 否则缓存与日志都会随点击顺序漂移。
  const modes = Array.isArray(src.modes) ? src.modes : [];
  if (modes.length > 0) {
    const picked = enhanceAllModes ? modes.map((_, i) => i) : modeIndicesPicked(modes.length, opts);
    for (const idx of picked) {
      const pickedMode = modes[idx];
      if (!pickedMode || typeof pickedMode !== 'object') continue;
      // 分支内容与 onPlay 同构，递归展开以复用同一套词表校验。
      ops.push(
        ...expandEffects(
          { onPlay: pickedMode },
          { chosenTarget: opts.chosenTarget, chosenZone: opts.chosenZone },
        ),
      );
    }
    // 「【解放奥义】改为发动所有能力」：门槛成立时，**未选中**的分支也一并发动。
    //
    // 门槛挂在每个 op 上而不是整段上：结算期本来就逐 op 判 gatePasses，这样它与
    // 平铺部分的前后顺序、与其它 op 的相互影响都不需要额外机制。与分支自带门槛
    // 合成「且」（mergeGate）——分支自己的条件不能因为选了它就被绕过去。
    const allGate = src.modesAllGate && typeof src.modesAllGate === 'object' ? src.modesAllGate : null;
    if (allGate) {
      for (let i = 0; i < modes.length; i += 1) {
        if (picked.includes(i)) continue;
        const m = modes[i];
        if (!m || typeof m !== 'object') continue;
        const extra = expandEffects(
          { onPlay: m },
          { chosenTarget: opts.chosenTarget, chosenZone: opts.chosenZone },
        );
        for (const o of extra) ops.push({ ...o, gate: mergeGate(o.gate, allGate) });
      }
    }
  }

  // 「从以下能力中**随机**发动N个」（魔猫戏法）：与【模式】相反，玩家不选、且可以
  // 同时发动多个分支。每个分支先各自展开成完整 op 列表，再逐条打上**同一组标记**，
  // 由结算入口按组抽签、丢掉没抽中的整支（见 core/randompick.js）。
  //
  // 不能在这里就抽：core 没有随机源，而且同一份声明会被伤害段/召唤段各自展开一次——
  // 在这里抽签等于每段各抽一次，三个分支会全被发动（多算一支收益）。
  // 门槛挂在**每条**分支 op 上（而不是整段一条 gate）：卡面写【土之秘术_2】时，
  // 整段不成立就一支都不发动，逐条判恰好就是这个语义；消耗由同一本账去重，
  // 不会因为分成两支就扣两遍（见 core/damage.js 的 ctx.spent）。
  if (src.randomPick && typeof src.randomPick === 'object') {
    const rp = src.randomPick;
    const list = Array.isArray(rp.modes) ? rp.modes : [];
    const branches = [];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      // 分支内部与普通正文同构，递归复用同一套词表校验（与 randomUnfired 同一写法）。
      let inner = expandEffects({ onPlay: m }, {});
      // 「本随从+4/+4。发动本随从的【入场曲】。」（10604110 恐惧的象征·欧米伽奥提普）：
      // 重放的是**整张卡**的入场曲，不是这一支自己。所以这里递归展开 effects.onPlay，
      // 与进化时的 replayOnPlay 指针同源——那条是时点复用（展开期换掉 src），
      // 这条是**同一次结算里再发动一次**，只能靠 op 列表承载。
      //
      // 重新抽签是语义的一部分：重放是一次新的「随机发动2个」，递归展开会生成新的
      // pickGroup（组号取 ops.length），这一次抽到哪几支与本体那次无关。共用同一本
      // pickBook 也不会串组——键是「组号+签名」，组号变了就是新的一次抽签。
      //
      // 里层的 op 也不能被外层的组标记覆盖：它还受「外层这支有没有被抽中」约束。
      // 两种约束靠 pickParents 链同时成立（见 core/randompick.js）。
      if (m.replayOnPlay === true) {
        const depth = Number(opts.replayDepth) || 0;
        if (depth < REPLAY_ON_PLAY_LIMIT) {
          inner = inner.concat(
            expandEffects(effects, { ...opts, phase: 'onPlay', replayDepth: depth + 1 }),
          );
        }
      }
      if (inner.length > 0) branches.push(inner);
    }
    const rawCount = Number(rp.count);
    const count = Number.isFinite(rawCount) && rawCount > 0 ? Math.trunc(rawCount) : 1;
    if (branches.length > 0) {
      // 组号必须带上**重放深度**：递归展开时 ops 是新的空数组，`ops.length` 恒为 0，
      // 只靠它的话重放出来的组会和本体撞成同一组——两边的候选池合并，
      // 「随机发动2个」就变成了从 8 条里抽 2 条，语义完全走样。
      const group = `rp${Number(opts.replayDepth) || 0}-${ops.length}`;
      const sig = pickSignature(branches);
      const segGate = rp.gate && typeof rp.gate === 'object' ? rp.gate : null;
      const parent = { group, sig, count };
      for (let i = 0; i < branches.length; i += 1) {
        for (const o of branches[i]) {
          // 已经带组标记的是更里层那一次抽签的 op：保留它自己的组，只把本层挂到
          // pickParents 链尾。直接覆盖会把「里层也要抽一次」这个事实抹掉，
          // 于是重放出来的分支无论如何都全量发动。
          const nested = typeof o.pickGroup === 'string';
          const op = nested
            ? { ...o, pickParents: [...(o.pickParents ?? []), { ...parent, index: i }] }
            : { ...o, pickGroup: group, pickIndex: i, pickCount: count, pickSig: sig };
          if (segGate) op.gate = mergeGate(op.gate, segGate);
          ops.push(op);
        }
      }
    }
  }

  // 纹章定义补全：extractor 只写 emblemName，这里换成完整定义，damage.js 直接吃。
  // 放在写缓存之前，缓存里存的就是补全后的结果，命中路径不必再跑一遍。
  if (emblemResolver) {
    for (const o of ops) {
      if (o.op === 'emblemGain' && o.emblemName && !o.emblem) {
        const def = emblemResolver(o.emblemName);
        if (def) o.emblem = def;
      }
    }
  }

  // 监听器桶上的 when（「自己的创造物·随从进入战场时，…」）：桶级写法才是自然直觉，
  // 但结算期 entrantMatches 读的是 **op** 级 when。只认条目内写法的话，桶级 when 会被
  // 静默吞掉——实测「奋厉追赶·米乌」因此连非创造物入场也照打 3 点伤害。
  // 这里统一下放到每个 op：条目自带的 when 优先，不覆盖。放在写缓存之前，
  // 缓存里存的就是补完的结果，命中路径不必再补一遍。
  if (src && src.when && typeof src.when === 'object') {
    for (const o of ops) {
      if (!o.when) o.when = src.when;
    }
  }

  // 爆能段最后拼上：卡面文字里它在入场曲之后，结算顺序照抄。
  // 缓存写入放在拼 boostOps 之前：能进缓存的调用本来就没有爆能段。
  if (cacheable) {
    const bucket = EXPAND_CACHE.get(src) ?? new Map();
    // 存克隆体：本次调用方拿到的是 ops 本体，它会就地写，模板不能与它共享引用。
    bucket.set(cacheKey(opts), ops.map(cloneOp));
    EXPAND_CACHE.set(src, bucket);
  }
  ops.push(...boostOps);
  return ops;
}
