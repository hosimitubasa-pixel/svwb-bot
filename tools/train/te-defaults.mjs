// A7（bench `te` 臂）**当前默认口径**的一站式装配，给一次性对照/回放工具共用。
//
// 为什么要有这个文件：`bench.mjs` 里 A7 的口径由十几个命令行旋钮决定，默认值分散在
// L1360-1452。`tmp_pairdiff.mjs` / `tmp_pairreplay.mjs` 这类工具如果各自手抄一份，
// 迟早会跟 bench 漂开——历史上就出现过「回放工具 threatWeight=0 而 bench=1.0」，
// 画面看着没问题、结论却对不上 bench 的胜率。
//
// **改这里的任何默认值，必须同步 `bench.mjs` L1360-1452**（bench 是口径的权威记录，
// 它还要支持逐项命令行覆盖，所以没法反过来 import 本文件）。
//
// 当前对应：bench `te` = 8 seed × 60 局 vs39、nodeCap 3000 → **70.96%**（STATUS §8.24⑥）。
import { buildTeLeaf, boardThreat } from '../../src/decide/te-leaf.js';
import { effectsOf } from '../../src/core/effects.js';

// 叶值加法层的权重与威胁度因子（= bench L1420-1452 的默认值）。
export const TE_DEFAULTS = Object.freeze({
  bigLeftW: 1,        // 对手残留威胁 × 威胁度 的罚分权重
  halfClearW: 8,      // 「解一半」（残留数 < 回合起点数 且仍 > 0）的定额罚分
  superEffW: 8,       // 我方「已超进化 + 带持续效果」单位的奖励（补偿鹿王回合末必扫 7 伤未在浅模拟结算的场面价值）
  drawW: 6,           // 过牌权重：手牌**已 ≥ lowHand** 时的**每张罚分**（摸牌在饱和时是负担）
                      // 实测：1 → 赢 43 帧；6 → 赢 44 帧（且 T4 不浪费进化点）；15 → 负 55 帧（罚过头，连该抽的也不抽）
  drawLowW: 10,       // 过牌权重：手牌 < lowHand 时的档位（用户口径「手牌小于 5 就要过牌」）
  lowHand: 5,         // 「手牌不足」阈值
  drawOptionW: 2.5,   // ㉗ 余费抽牌信息期权：有余费时先抽牌→实局立刻重搜按新牌调路线
  // ㉝ 「神域的物证」`90001210` 的补位奖励：它的启动抽牌**不缩牌库**（`deckCutTotal` 恒 0、
  // 净增手牌 = 0），③ 的低手牌档奖励完全看不见它 ⇒ 手牌不足（`lowHand` 档位）时手里
  // 每压着一张就白压一张。按张数奖励「本回合用掉」。默认 2.5（小于一张 0 费弹药的
  // 4 分档，不会盖过真正的解场/连击收益）。
  evidenceHoldPenalty: 2.5,
  comboW: 3,          // 回合末连击数每点的奖励（positionValue 对它零计价）
  comboGateW: 18,             // ⑧ 连击门槛兑现。默认 18（§8.34）：去重 key 补上 gateFire 后
                            // 内部枚举与外部重放口径一致，8 seed 83.22% vs 81.34%（+1.88pp，
                            // 配对 t=1.49 不显著），代价节点/次 882→1011。g19 T9 因此真的打出
                            // 「鹿王→奥秘→枝叶@3」。必须同时注入 comboNeedOf，否则恒 0。
                            // 传 0 回到「叶值不看牌序」的旧口径。
  engineDrawExempt: 1, // ③ 过牌罚的「引擎抽牌」豁免：门槛兑现时多抽的牌不算浪费
  rushKeepW: 4,       // 我方存活 1 攻突进/疾驰单位每个的奖励（妖精＝解场牌，不随便卖）
  faceW: 2,           // 斩杀/压线窗口内打脸的奖励权重
  // ②-b 已移除「进化前不抢血」硬限制（其原意仅为 T5 不无视敌方场面强行抢血，由威胁度解场承担）；
  // 默认 1 = 进化前不强行归零 faceW，保留旋钮兼容旧实验。
  facePreEvoMul: 1,
  // ⑪ 「不乱交 1 费」（§8.41）：本回合在没有值得解的威胁（对手存活单位 max(攻,血) ≤
  // `cheapNoClearThreatMax`）时，白名单里的 1 费牌每交出一张罚 |bias|。默认 **−8**。
  // 必须写在 `te-leaf.js`（A7 的叶值），**不能**写在 `rollout.js` 的 `scoreCandidatesRollout`（那是 A4）。
  cheapNoClearHoldBias: -8,
  cheapNoClearThreatMax: 2,
  cheapNoClearMaxCost: 1,
  cheapNoClearCards: [90011110, 10614120, 10911110],
  // ⑫ 「超进化鹿王」（§8.44）：起点手上有白名单牌（默认 `冰界鹿王 10714120`）、场上还没有、
  // 且 `me.resource >= kingPlayMinPp`，而本回合没打出它 ⇒ 罚 |kingPlayW|。默认 0（关）。
  kingPlayW: 0,
  kingPlayMinPp: 6,
  kingPlayCards: [10714120],
  // ⑬ 「没斩杀就必须清场」（§8.45）：非斩杀局面里 `foeBoardAtk * mustClearHpMul >= myHp`
  // 时按**残留攻击力**罚 `mustClearAtkW × foeBoardAtk`。① 解场只按单只威胁度、门槛 `minThreat=6`，
  // 于是「4/2 + 2/2 + 1/1 压 8 血」这种致命小怪群在叶面上**完全没有价格**。
  // 8 seed 剂量（§8.45）：6 ⇒ 84.00（+0.19）/ 12 ⇒ 84.60（+0.79）；与 ⑧-b `extraPpEarlyW 3`
  // 叠乘 ⇒ 84.85（+1.04）⇒ 默认 **12**。
  mustClearAtkW: 12,
  mustClearHpMul: 2,
  // ⑭ 「有纹章后，打 3 连击」（§8.45）：有未过期纹章却没打到 `emblemComboNeed` 连击时按缺口罚。
  // 口径来自 `data/emblems.json`：`冰界鹿王` / `操量的安纳提玛·达斯特迪兹` 都是
  // 【吟唱_3】+ 回合结束时【连击_3】，回合末 combo<3 ⇒ 吟唱照减、效果不发生。
  // 8 seed 剂量：10 ⇒ 83.17（−0.64）/ 12+缺口截断 ⇒ 83.37（−0.44），噪声内但方向为负 ⇒ 默认 **0**。
  emblemComboW: 0,
  emblemComboNeed: 3,
  // ⑮ 「尽早进化安娜提玛」（§8.45）：进化回合（含）之前，终点手牌里安娜提玛还在 ⇒ 罚 `anaPlayW`。
  // 用户四条硬约束之一「尽早进化安娜提玛」。默认 0（关），剂量见 §8.45。
  anaPlayW: 0,
  anaCardId: 10714110,
  anaUntilTurn: 5,
  // ⑮-b 「进化回合当回合把安娜提玛进化掉」（对称奖惩，见 `te-leaf.js` 声明段）：
  //   晋级判据从「终点手牌还有安娜提玛」换成「进化回合当回合终点场上有没有**已进化的**安娜提玛」，
  //   并且要求**决策起点手上真有**这张牌（`root.anaInHand`），否则抽不到的局面会被白罚。
  //   有 ⇒ `d -= W`；没有 ⇒ `d += W`。默认 0（关），剂量见 §8.46。
  anaEvoW: 0,
  nearLethalBonus: 50,// 把敌血压到 nearLethalHp 以内的定额奖励
  nearLethalHp: 8,
  evolveWasteW: 12,   // 本回合进化了但没换来留存收益（无已进化持续单位、无新增纹章）的罚分
                      // 必须压过「进化 +2/+2 身材」在 base valueFn 里的白拿收益，否则 A7 永远进化天使
                      // 上限约束：仍要明显小于解场收益（鹿王单只威胁 22.5），否则「为解场而进化」被压掉
  emblemW: 14,        // 我方每枚未过期纹章的奖励（进化安纳提玛 10714110 / 超进化鹿王 10714120 的收益落点）
  emblemTrigW: 32,    // ⑭-b 纹章当回合触发纯正向奖励（压过非保命单拍赛德斯的微弱分差，优先兑现双纹章/3连击）
  // ⑨ 进化**目标质量**：这次进化落在「有【进化时】/【超进化时】效果、或带疾驰」的单位上时，
  // 按质量分给奖励。实测 3 档显著净化超进化目标（鹿王 9→17、萨莎妮德 11→3）。
  evolveTargetW: 3,
  // ⑩ 「对手回血多」的判定阈值（`foeHealScore` 累加值，见 `src/decide/evolve-target.js`）。
  // 达到阈值时，疾驰/突进**不再**给进化质量加分 —— 用户口径：「如果对手回血多，
  // 疾驰随从就不优先进化」。回血证据只取对手**已露出**的部分（墓地卡名 + 场上单位）。
  foeHealPivot: 2,
  extraPpKeepW: 3,    // 后手额外 PP 用满 2 次的罚分（用户口径「第二个额外 pp 尽量保留」）
  extraPpTotal: 2,    // = ruleset.extraPp.totalUses
  extraPpKeepTurn: 6, // 只在此回合以内罚（= ruleset.extraPp.refreshAtOwnTurn）
  extraPpEarlyW: 12,  // ⑧-b 额外 PP **早用**罚：T1–T3 只有 1 把钥匙（T6 才刷新），早烧会锁死 T4 4+1。
  extraPpEarlyAnaW: 28, // ⑧-c 手上有安娜提玛时在 T4 前花掉额外 PP 的追加罚分（12+28=40 压过 T3 连击诱惑）
  anaHoldCheapW: 18,  // ⑯ 进化前 1 回合手握安娜时保留 ≥1 张 ≤1 费弹药的奖励（稳压先手 T4 裸拍莫埃尔/妖精）
  emblemOverComboW: 6, // ⑰ 纹章防过冲省弹药：无大怪威胁且已达 3 连击时，多打纯 0/1 费弹药扣分省给下回合
  // ---- 土片巫师专有项（连击妖默认全 0 关；由 teProfileForDeck 对土法开启） ----
  wasteSpellW: 0,     // ⑱ A7 版防空打废法术（空场丢魔弹/暴风破、满血无增幅丢团聚）
  sigilReserveW: 0,   // ⑲ 断土预警 / 拉拉安瑟姆留土线
  activateOrderW: 0,  // ⑳ 先拍启动受益者（迷歌侦探/审讯）再点启动
  tempoElfPlan: false, // 节奏妖专属特征（由 teProfileForDeck 对节奏妖开启）
  // ---- 威胁度因子（见 src/decide/te-leaf.js 顶部） ----
  minThreat: 6,       // 低于此威胁度不进罚分（≈ 4/4 白板）
  persistMul: 3,      // 回合末持续效果（鹿王级）
  attackMul: 1.5,     // 攻击时触发
  lastWordsMul: 1.2,  // 谢幕曲
  superMul: 1.5,      // 已超进化
  immuneMul: 0.3,     // 同时免伤 + 免破坏
  scaryMul: 1.5,      // 毁灭/必杀/剧毒/吸血/守护/疾驰/突进
  trashMul: 0.35,     // 1 攻且无威胁异能
  highAtkFrom: 5,     // 高攻加性尾巴的起点
  highAtkW: 1,
});

// 搜索参数（= bench L1360-1390 默认中的「实际使用档」）。
// `nodeCap` 必须用 bench 默认的 20000：实测 3000 档枚举树会被整棵丢弃
// （`turn-ends.js` 里 `nodes > cfg.nodeCap` ⇒ `aborted = true; return`），
// `pickA7` 看到 `exact=false` 就**回退到 A4 的贪心** —— 于是「A7 不打连击 / 不过牌 /
// 不启动物证」这三条用户反馈全都是 A4 在打，不是 A7 的锅。慢 5~7 倍是必须付的代价。
export const TE_OPTS_DEFAULTS = Object.freeze({
  nodeCap: 20000,
  // 首步保底预算（见 `turn-ends.js` 的 `perFirstCap`）。**默认 600 已开启**。
  // 8 seed 摊平实测 0 → 82.15 / 600 → 81.34 / 2000 → 81.61（STATUS §8.32⑥）：
  // 胜率上是中性的，选 600 是因为它同样快（节点/次 904 vs 925、单步 43.5 vs 55.1 ms）。
  // 传 0 退回旧行为（逐字节相同）。改这个默认值会让所有历史 A7 数字失效，必须重跑 8 seed。
  perFirstCap: 600,
  maxMoves: 20,
  prune: 0,
  dedupe: 1,
  drawCap: 2,
  threatWeight: 1.0,      // ← 注意 bench 默认 1.0，不是 0
  oppBoardAtkPenalty: 0,
  wastePpPenalty: 0,
  penaltyGapMin: 0,
  penaltyOnMustClear: 0,
});

/**
 * 把 A4 的叶值包装成 A7 的叶值（同源 Φ+λV + 加法层），并给出每个决策点必须调用的
 * `refresh(st)` —— 加法层需要「本次决策起点」的敌场威胁数 / 手牌数 / 敌血，而整棵枚举树
 * 共用同一个函数，只能靠可变变量把这个起点传进去。
 *
 * @param {(s:any)=>number} baseFn A4 的同源 valueFn
 * @param {object} [overrides] 覆盖 TE_DEFAULTS 的任意键（传数值，别传 undefined）
 */
export function makeTeLeaf(baseFn, overrides = {}) {
  const cfg = {};
  for (const [k, v] of Object.entries({ ...TE_DEFAULTS, ...overrides })) {
    // 数值旋钮照旧；**函数钩子**（`comboNeedOf` 这类查表器）原样透传 ——
    // 早期只放行 number，把 `comboNeedOf` 静默吞掉，⑧ 门槛项会恒为 0 且毫无报错。
    // `Map` 也要放行：⑩ 的 `foeHealNames`（卡名 → 回血权重）就是 Map，
    // 被吞掉的话「对手回血多」这条永远为 0，⑩ 变成静默死开关。
    if (typeof v === 'number' && Number.isFinite(v)) cfg[k] = v;
    else if ((k === 'comboElfLongGame' || k === 'royalTempo' || k === 'anaPlan' || k === 'midnmPlan' || k === 'artifactPlan' || k === 'aggroNmPlan' || k === 'faceDragonPlan' || k === 'tempoElfPlan') && typeof v === 'boolean') cfg[k] = v;
    else if (typeof v === 'function') cfg[k] = v;
    else if (v instanceof Map) cfg[k] = v;
    // ⑪ 的白名单既接受 number[] 也接受逗号串（`te-leaf.js` 自带解析）。
    // 早期只放行上面三类，数组会被静默吞掉 ⇒ ⑪ 退回内置默认名单、`cheapNoClearCards`
    // 传什么都不生效 —— 又是一种「权重改了、读数逐位不变」。
    else if (Array.isArray(v)) cfg[k] = v;
    else if (typeof v === 'string' && v.trim() !== '') cfg[k] = v;
  }
  let big = 0;
  let hand = 0;
  let foeHp = 0;
  let deck = 0;
  let emblems = 0;
  let extraPp = 0;
  let evolved = 0;
  let kingReady = false;
  let anaInHand = false;
  let combo0 = 0;
  let foeTopThreat = 0;
  let myHp0 = 20;
  let emblemNames0 = new Set();
  let superEp0 = 0;
  let hasMultiAtk0 = false;
  let handGrowSum0 = 0;
  let highCoreCount0 = 0;
  let foeMaxHp0 = 20;
  let foolWashed0 = false;
  let foolAddedCount0 = 0;
  let foolInHand0 = 0;
  let pp0 = 0;
  let ep0 = 0;
  let superEvolvedEffectUnits0 = 0;
  let lalaLowResNoCore0 = false;
  let ticoNormalEvolved0 = 0;
  let foolNormalEvolved0 = 0;
  let restMaxSb0 = -1;
  let foeBigUnits0 = 0;
  let foeBoardCount0 = 0;
  let hasPlayable0 = false;
  let cheapRhyme0 = 0;
  const cheapBoostDrawMap0 = new Map();
  const ROYAL_GROW_IDS = new Set([11021110, 11022110, 11023110, 11024110]);
  const RABBIT_HIGH_IDS = new Set([11064110, 11062310, 10864120, 11063110]);
  // `root.me.deckCount` 是 ③ 过牌项的**唯一可靠口径**：手牌差会被「摸到就立刻打出」抵消，
  // 只有牌库变薄才能证明「本回合真的额外摸了一张」。缺这个 getter 时 ③ 恒为 0（死代码）。
  // `root.emblems` 给 ⑦ 做基准：进化安纳提玛拿到的纹章必须能和「回合起点已有几枚」区分开，
  // 否则「本来就有纹章」会被当成这次进化的收益，浪费罚永远不发。
  // `root.extraPpUses` 给 ⑧-b 做基准：用户口径「后手额外 PP 尽量留到 4t 用」——
  // 缺这个 getter 时「这一手花掉的是第 1 次还是第 2 次」分不清，只有两次都用光才罚（旧 ⑧），
  // 于是 T1 就烧掉第 1 次额外 PP 的行为完全没有代价。
  // `root.evolvedUnits` 给 ⑨ 做基准：场上 `evolved === true` 的单位里混着**上回合的存量**，
  // 不和回合起点做差的话，「这一回合新进化的那一只」定位不出来，⑨ 会对存量反复计价。
  // `root.kingReady` 给 ⑫ 做判据（默认 0 ⇒ 不读）。它必须是**布尔 getter**，
  // 而 `te-leaf.js` 的 `rootNum()` 会把返回值 `Number()` 掉、布尔变 NaN→0，
  // 所以 ⑫ 自己走 `root.kingReady?.() === true`，不要往 `rootNum` 里塞。
  const root = {
    bigCount: () => big,
    hand: () => hand,
    foeHp: () => foeHp,
    emblems: () => emblems,
    extraPpUses: () => extraPp,
    evolvedUnits: () => evolved,
    kingReady: () => kingReady,
    // ⑮-b 需要「本次决策起点手上到底有没有安娜提玛」：终点手牌里看不出来（打出去就没了），
    // 而没有这个 getter 时 ⑮-b 会对「本来就抽不到」的局面也发罚（常数项，白压叶值）。
    anaInHand: () => anaInHand,
    // ⑧ 门槛兑现需要决策起点已有的连击数（回合中第 2/3 步重搜时 path 不含前面已打出的牌）。
    combo: () => combo0,
    // ⑪ 不乱交 1 费与 ⑱ 土法防空打法术必须看决策起点的敌方最大威胁。
    foeTopThreat: () => foeTopThreat,
    myHp: () => myHp0,
    emblemNames: () => emblemNames0,
    superEp: () => superEp0,
    hasMultiAtk: () => hasMultiAtk0,
    handGrowSum: () => handGrowSum0,
    highCoreCount: () => highCoreCount0,
    foeMaxHp: () => foeMaxHp0,
    foolWashed: () => foolWashed0,
    foolAddedCount: () => foolAddedCount0,
    foolInHand: () => foolInHand0,
    pp: () => pp0,
    ep: () => ep0,
    superEvolvedEffectUnits: () => superEvolvedEffectUnits0,
    lalaLowResNoCore: () => lalaLowResNoCore0,
    ticoNormalEvolved: () => ticoNormalEvolved0,
    foolNormalEvolved: () => foolNormalEvolved0,
    restMaxSb: () => restMaxSb0,
    foeBigUnits: () => foeBigUnits0,
    foeBoardCount: () => foeBoardCount0,
    hasPlayable: () => hasPlayable0,
    cheapRhyme: () => cheapRhyme0,
    cheapBoostDrawReady: (cid) => cheapBoostDrawMap0.get(Number(cid)) ?? 0,
    me: { deckCount: () => deck },
  };
  const valueFn = buildTeLeaf(baseFn, { ...cfg, lethal: 1000, root });
  const refresh = (st) => {
    if (cfg.bigLeftW || cfg.halfClearW || cfg.emblemOverComboW) big = boardThreat(st?.opponent?.board, cfg).count;
    if (cfg.drawW || cfg.drawLowW) hand = Array.isArray(st?.me?.hand) ? st.me.hand.length : 0;
    if (cfg.faceW || cfg.nearLethalBonus) foeHp = Number(st?.opponent?.health ?? 0) || 0;
    if (cfg.evolveWasteW || cfg.emblemW || cfg.evolveTargetW) {
      const list = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
      const activeList = list.filter((e) => e && !e.expired);
      emblems = activeList.length;
      emblemNames0 = new Set(activeList.map((e) => String(e.name ?? '')).filter(Boolean));
    }
    const deckNow = Number(st?.me?.deckCount ?? 0) || 0;
    const sepNow = Number(st?.me?.sepRemaining ?? st?.me?.superEvolvePoints ?? 0) || 0;
    ep0 = Number(st?.me?.epRemaining ?? st?.me?.evolvePoints ?? 0) || 0;
    superEp0 = sepNow;
    superEvolvedEffectUnits0 = (Array.isArray(st?.me?.board) ? st.me.board : [])
      .filter((u) => {
        if (!u || !((Number(u.health) || 0) > 0) || u.superEvolved !== true) return false;
        try { return Boolean(effectsOf(u)?.onSuperEvolve); } catch { return false; }
      }).length;
    // 精确桌面公开状态：deckAdd 累计（10 = 洗1次，20 = 洗2次）；兼容合成单测无此字段时为 0
    foolAddedCount0 = Number(st?.me?.deckAddedCount ?? 0) || 0;
    foolWashed0 = foolAddedCount0 >= 10;
    pp0 = Number(st?.me?.resource ?? 0) || 0;
    const handList0 = Array.isArray(st?.me?.hand) ? st.me.hand : [];
    foolInHand0 = handList0.filter((c) => Number(c?.cardId ?? c?.id) === 10534110).length;
    if (cfg.lalaLowResDrawW || cfg.lalaDetectiveEmbW) {
      const turn0 = Number(st?.turn) || 0;
      const hasLalaHand = handList0.some((c) => Number(c?.cardId ?? c?.id) === 10734110);
      const hasHighCard = handList0.some((c) => (Number(c?.cost ?? 0) || 0) >= 5);
      const embList0 = Array.isArray(st?.me?.emblems) ? st.me.emblems : [];
      const hasLalaEmb = embList0.some((e) => e && !e.expired && String(e.name ?? '').includes('拉拉安瑟姆'));
      lalaLowResNoCore0 = turn0 >= 6 && !hasLalaHand && !hasLalaEmb && !hasHighCard;
    } else {
      lalaLowResNoCore0 = false;
    }
    if (cfg.foolRestGateW) {
      let maxRest = -1;
      for (const c of handList0) {
        if (Number(c?.cardId ?? c?.id) === 10833310) {
          maxRest = Math.max(maxRest, Number(c?.counters?.spellboost ?? 0) || 0);
        }
      }
      restMaxSb0 = maxRest;
    }
    if (cfg.ticoEvoBonusW) {
      const b0 = Array.isArray(st?.me?.board) ? st.me.board : [];
      ticoNormalEvolved0 = b0.filter((u) => u && (Number(u.health) || 0) > 0 && Number(u.cardId ?? u.id) === 10833110 && u.evolved === true && u.superEvolved !== true).length;
      foolNormalEvolved0 = b0.filter((u) => u && (Number(u.health) || 0) > 0 && Number(u.cardId ?? u.id) === 10534110 && u.evolved === true && u.superEvolved !== true).length;
    }
    deck = deckNow;
    foeMaxHp0 = Number(st?.opponent?.maxHealth ?? 20) || 20;
    if (cfg.foolReserveSuperW) superEp0 = sepNow;
    if (cfg.comboGateW) combo0 = Number(st?.me?.counters?.combo ?? 0) || 0;
    if (cfg.cheapNoClearHoldBias || cfg.wasteSpellW || cfg.foolBigClearW || cfg.foolAroHoldW || cfg.foolPassPenaltyW) {
      let top = 0;
      let bigCnt = 0;
      let bdCnt = 0;
      for (const u of Array.isArray(st?.opponent?.board) ? st.opponent.board : []) {
        if (!u || !((Number(u.health) || 0) > 0)) continue;
        const ua = Number(u.attack ?? u.atk) || 0;
        const uh = Number(u.health) || 0;
        bdCnt += 1;
        top = Math.max(top, ua, uh);
        if (ua >= 4 || uh >= 5) bigCnt += 1;
      }
      foeTopThreat = top;
      foeBigUnits0 = bigCnt;
      foeBoardCount0 = bdCnt;
    }
    if (cfg.foolPassPenaltyW || cfg.foolCheapDrawPlanW || cfg.foolPreWashHoldW) {
      const BOOST_DISCOUNT_IDS = new Set([10534120, 10832110, 10532120]);
      const effCostOf = (c) => {
        const raw = Number(c?.cost ?? 99);
        const cid = Number(c?.cardId ?? c?.id);
        if (!BOOST_DISCOUNT_IDS.has(cid)) return raw;
        const sb = Number(c?.counters?.spellboost ?? 0) || 0;
        return Math.max(0, raw - sb);
      };
      if (cfg.foolPassPenaltyW) {
        const amuList0 = Array.isArray(st?.me?.amulets) ? st.me.amulets : [];
        const handPlayable = handList0.some((c) => effCostOf(c) <= pp0);
        const canActivate = pp0 >= 1 && amuList0.some((a) => {
          if (!a || a.hasActivatedThisTurn === true) return false;
          const aid = Number(a?.cardId ?? a?.id);
          return aid === 11003210 || aid === 90001210;
        });
        hasPlayable0 = handPlayable || canActivate;
      }
      if (cfg.foolCheapDrawPlanW || cfg.foolPreWashHoldW) {
        cheapRhyme0 = 0;
        cheapBoostDrawMap0.clear();
        for (const c of handList0) {
          const cid = Number(c?.cardId ?? c?.id);
          const costNow = effCostOf(c);
          const sbNow = Number(c?.counters?.spellboost ?? 0) || 0;
          if (cid === 10532120 && costNow <= 1) {
            cheapRhyme0 += 1;
            cheapBoostDrawMap0.set(cid, (cheapBoostDrawMap0.get(cid) ?? 0) + 1);
          } else if (cid === 10832110 && costNow <= 1) {
            cheapBoostDrawMap0.set(cid, (cheapBoostDrawMap0.get(cid) ?? 0) + 1);
          } else if (cid === 10833310 && sbNow >= 5) {
            cheapBoostDrawMap0.set(cid, (cheapBoostDrawMap0.get(cid) ?? 0) + 1);
          }
        }
      }
    }
    if (cfg.wasteSpellW || cfg.controlHealW) myHp0 = Number(st?.me?.health ?? 20) || 0;
    if (cfg.reserveSuperMultiW) {
      superEp0 = Number(st?.me?.superEvolvePoints ?? 0) || 0;
      const hand0 = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      hasMultiAtk0 = hand0.some((c) => Number(c?.cardId ?? c?.id) === 10924120 || Number(c?.attackTimes ?? 1) >= 2);
    }
    if (cfg.handGrowW) {
      let gsum = 0;
      for (const hc of (Array.isArray(st?.me?.hand) ? st.me.hand : [])) {
        if (ROYAL_GROW_IDS.has(Number(hc?.cardId ?? hc?.id))) {
          gsum += (Number(hc?.attack) || 0) + (Number(hc?.health) || 0);
        }
      }
      handGrowSum0 = gsum;
    }
    if (cfg.rabbitFodderGuardW) {
      let hcCnt = 0;
      for (const hc of (Array.isArray(st?.me?.hand) ? st.me.hand : [])) {
        if (RABBIT_HIGH_IDS.has(Number(hc?.cardId ?? hc?.id))) hcCnt += 1;
      }
      highCoreCount0 = hcCnt;
    }
    if (cfg.extraPpKeepW || cfg.extraPpEarlyW || cfg.extraPpEarlyAnaW) {
      extraPp = Number(st?.me?.extraPp?.uses ?? 0) || 0;
    }
    if (cfg.evolveTargetW) {
      const b = Array.isArray(st?.me?.board) ? st.me.board : [];
      evolved = b.filter((u) => u && (Number(u.health) || 0) > 0 && u.evolved === true).length;
    }
    if (cfg.anaEvoW || cfg.extraPpEarlyAnaW || cfg.emblemOverComboW) {
      const hand0 = Array.isArray(st?.me?.hand) ? st.me.hand : [];
      const wantId = String(cfg.anaCardId ?? 10714110);
      anaInHand = hand0.some((c) => String(c?.cardId ?? c?.id ?? '') === wantId);
    }
    if (cfg.kingPlayW) {      // ⑫ 判据三件套：**起点**手上有鹿王、场上还没有、PP 够打（默认 6）。
      // 注意 `refresh` 是每个决策点调一次，所以 `kingReady` 反映的是「当前这一刻」而不是
      // 回合零点 —— 一旦真的打出鹿王，手牌里就没了、`kingReady` 自然变 false，
      // 于是 ⑫ 只会对「整回合都没打」的方案发罚，不会对「已经打了」的方案再罚一次。
      // `cfg.kingPlayCards === null` 表示显式关掉（`te-leaf.js` 同样按 null 判），
      // 否则会静默退回默认白名单。
      const raw = cfg.kingPlayCards;
      const ids = raw === null
        ? null
        : (raw instanceof Set
          ? raw
          : new Set((Array.isArray(raw) ? raw : [10714120])
            .map((x) => Number(String(x).trim())).filter(Number.isFinite)));
      if (!ids) {
        kingReady = false;
      } else {
        const idOf = (x) => Number(x?.cardId ?? x?.id);
        const hand = Array.isArray(st?.me?.hand) ? st.me.hand : [];
        const board = Array.isArray(st?.me?.board) ? st.me.board : [];
        const handHas = hand.some((c) => ids.has(idOf(c)));
        const isLalaKing = ids.has(10734110);
        // 拉拉安瑟姆需要连续拍（先手 6/7/8、后手 5/6/7）：上回合挂的纹章在对手回合结束复活 1 只 6/6 拉拉站场，
        // 若沿用 !boardHas 会导致 T7/T8 场上已有复活拉拉时连拍激励全部失效；因此拉拉只判「身上无未到期拉拉纹章」。
        const boardHas = isLalaKing
          ? false
          : board.some((u) => u && (Number(u.health) || 0) > 0 && ids.has(idOf(u)));
        const exAvail = st?.me?.extraPp?.available && !st?.me?.extraPp?.usedThisTurn ? 1 : 0;
        const pp = (Number(st?.me?.resource ?? 0) || 0) + (cfg.kingPlayCountExtraPp ? exAvail : 0);
        const seatKey = st?.mySeat === 'second' ? 'second' : 'first';
        const turnLo = cfg.kingPlayTurnFrom ? Number(cfg.kingPlayTurnFrom[seatKey]) || 0 : 0;
        const turnHi = cfg.kingPlayTurnTo ? Number(cfg.kingPlayTurnTo[seatKey]) || 99 : 99;
        const turnNow = Number(st?.turn) || 0;
        let extraCond = turnNow >= turnLo && turnNow <= turnHi;
        if (isLalaKing) {
          const sigs = (Array.isArray(st?.me?.amulets) ? st.me.amulets : [])
            .reduce((acc, a) => acc + Math.max(0, Number(a?.stack) || 0), 0);
          const hasLalaEmblem = (Array.isArray(st?.me?.emblems) ? st.me.emblems : [])
            .some((e) => e && !e.expired && String(e.name ?? '').includes('拉拉安瑟姆'));
          // 生存护栏：若对手场攻已接近致命（>= 我方当前血量 - 4），豁免强拍拉拉罚分，优先解场/回血保命。
          const myHp0 = Number(st?.me?.health ?? 20) || 20;
          const foeAtk0 = (Array.isArray(st?.opponent?.board) ? st.opponent.board : [])
            .filter((u) => u && (Number(u.health) || 0) > 0)
            .reduce((acc, u) => acc + (Number(u.attack) || 0), 0);
          const safeToPlay = foeAtk0 < Math.max(6, myHp0 - 4);
          extraCond = extraCond && sigs >= 1 && !hasLalaEmblem && safeToPlay;
        }
        // 费用门槛：配了 kingPlayTurnFrom 时按手牌实际费用判「付得起」，否则沿用固定 kingPlayMinPp
        let payOk = pp >= (Number(cfg.kingPlayMinPp ?? 6) || 0);
        if (cfg.kingPlayTurnFrom) payOk = hand.some((c) => ids.has(idOf(c)) && (Number(c?.cost) || 0) <= pp);
        kingReady = handHas && !boardHas && payOk && extraCond;
      }
    }
  };
  return { valueFn, refresh, cfg };
}

/** A7 的 search opts（`valueFn` 由调用方填）。 */
export function makeTeOpts(valueFn, overrides = {}) {
  return { ...TE_OPTS_DEFAULTS, ...overrides, valueFn };
}

/**
 * 按卡组返回隔离的 A7 专有叶值配置：
 * - 连击妖（含安娜提玛 10714110 / 冰界鹿王 10714120）：沿用 TE_DEFAULTS（v3 口径逐位不变）；
 * - 6 费拉拉安瑟姆土法（含 10734110）：关闭全部连击妖项，开启拉拉安瑟姆 T5 5+1 保额外 PP、断土预警与防空打；
 * - 证据土片巫师（含炼金炉/土印权重）：关闭连击妖项，强化迷歌侦探/琪可/审讯纹章、防空打、先拍受益者再启动与断土保护；
 * - 其余卡组：仅保留通用威胁度解场与进化/超进化基础项。
 */
export function teProfileForDeck(deck) {
  const entries = [...(deck?.decklist ?? []), ...(deck?.cards ?? [])]
    .filter((c) => Number(c?.count ?? 1) > 0);
  const ids = new Set(entries.map((c) => String(c?.id ?? c?.cardId ?? '')).filter(Boolean));
  const names = new Set(entries.map((c) => String(c?.name ?? '')).filter(Boolean));
  const hasCard = (id, name) => ids.has(String(id)) || names.has(String(name));
  const deckName = String(deck?.nameZh ?? deck?.name ?? '');
  const deckCls = String(deck?.class ?? deck?.cls ?? '');
  const deckArch = String(deck?.archetype ?? '');

  if (hasCard('10714110', '操量的安纳提玛·达斯特迪兹') || hasCard('10714120', '冰界鹿王')) {
    const isAnomaly = hasCard('11014120', '播撒生命的异形') || /异形/.test(deckName);
    if (isAnomaly) {
      return { ...TE_DEFAULTS, extraPpEarlyUntil: 4 };
    }
    const comboElfProfile = {
      ...TE_DEFAULTS,
      extraPpEarlyUntil: 4,
      emblemW: 24,
      evolveWasteW: 20,
      sepSaveW: 16,
      drawW: 0,
      lowHand: 7,
      // ㉜ 大游戏世界 (10503210) 是 1 费吟唱_draw2 护符：叶值里既无身材也无即时抽牌，
      // 不开这条就与 END_TURN 同分被丢弃（T1 只有 1 PP 时世界常是唯一可出牌，会整回合空过）。
      // 14 与愚者增幅档位一致（fool 的 worldEarlyW: 14，已实测有效）。
      worldEarlyW: 14,
      comboElfLongGame: true,
      royalTempo: process.env.COMBO_ELF_ROYAL_TEMPO === '1',
      anaPlan: process.env.COMBO_ELF_ANA_PLAN !== '0',
      anaDrawW: Number(process.env.COMBO_ELF_ANA_DRAW ?? 3),
      ...(deckName.includes('连击妖终极6')
        ? {
            emblemW: 12,
            emblemTrigW: 16,
            comboGateW: 10,
            anaHoldCheapW: 10,
            sepSaveW: 10,
          }
        : {}),
    };
    const overrides = deck?.teProfileOverrides && typeof deck.teProfileOverrides === 'object' ? deck.teProfileOverrides : null;
    return overrides ? { ...comboElfProfile, ...overrides } : comboElfProfile;
  }
  // 愚者增幅巫师（含漫步的《愚者》·琳库露 10534110）必须在 isEarthrite 之前识别，
  // 防止外挂「魔女的炼金炉」作 1 费过牌/启动载体时被误判为土片巫师。
  const isFoolSpellboost = hasCard('10534110', '漫步的《愚者》·琳库露');
  if (isFoolSpellboost) {
    return {
      ...TE_DEFAULTS,
      comboW: 0,
      comboGateW: 0,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      extraPpEarlyUntil: 5,
      extraPpEarlyW: 10,
      evolveWasteW: 48,
      emblemW: 26,
      superEffW: 6,
      evolveTargetW: 5,
      wasteSpellW: 24,
      activateOrderW: 12,
      activateBeforeQuestW: 18,
      controlHealW: 7,
      bigLeftW: 1.35,
      mustClearAtkW: 16,
      drawLowW: 4,
      drawW: 0,
      lowHand: 5,
      faceW: 1.5,
      nearLethalBonus: 60,
      nearLethalHp: 10,
      foolSuperEvoW: 90,
      foolMaxHpDropW: 44,
      tatraHoldW: 48,
      ticoEvoOrderW: 14,
      worldEarlyW: 14,
      foolHoldForSuperW: 108,
      foolReserveSuperW: 72,
      foolPreWashHoldW: 42,
      foolPostWashDrawW: 52,
      foolSevoBeforeDrawW: 80,
      ticoEvoBonusW: 26,
      foolRestGateW: 34,
      foolOverdrawW: 110,
      foolInheritHoldW: 36,
      foolAroHoldW: 48,
      foolHoldBigOnly: 1,
      foolPassPenaltyW: 84,
      foolCheapDrawPlanW: 28,
      foolBigClearW: 36,
    };
  }
  const isEarthrite = Number(deck?.phi?.sigilWeight ?? 0) > 0 || hasCard('10031210', '魔女的炼金炉');
  if (isEarthrite) {
    const isLala = hasCard('10734110', '万食的安纳提玛·拉拉安瑟姆');
    const baseEarth = {
      ...TE_DEFAULTS,
      comboW: 0,
      comboGateW: 0,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      superEffW: 6,
      evolveTargetW: 3,
      wasteSpellW: 24,
      sigilReserveW: 10,
      activateOrderW: 8,
    };
    if (isLala) {
      const primaryList = Array.isArray(deck?.cards) && deck.cards.length > 0
        ? deck.cards
        : (Array.isArray(deck?.decklist) ? deck.decklist : []);
      const chimeraCount = primaryList
        .filter((c) => String(c?.id ?? c?.cardId ?? '') === '11034120' || c?.name === '劫焰奇美拉')
        .reduce((acc, c) => acc + Math.max(0, Number(c?.count ?? 1)), 0);
      const isLalaEvidence = hasCard('11032110', '无聊顾问');
      return {
        ...baseEarth,
        emblemW: 18,
        interrogationEmblemMul: 0.3,
        evolveWasteW: 0,
        epOverflowW: 18,
        preEvoHoldRushW: Number(process.env.LALA_HOLD_RUSH ?? 0),
        minThreat: 4.5,
        anaCardId: 10734110,
        extraPpEarlyUntil: 5,
        extraPpEarlyW: isLalaEvidence ? 20 : 45,
        extraPpEarlyAnaW: isLalaEvidence ? 16 : 28,
        activateOrderW: 12,
        activateBeforeQuestW: 16,
        controlHealW: 6,
        kingPlayW: 16,
        kingPlayMinPp: 6,
        kingPlayCards: [10734110],
        ...(process.env.LALA_NEW === '0' ? {} : {
          kingPlayW: Number(process.env.LALA_KW ?? 14),
          kingPlayTurnFrom: { first: 6, second: 5 },
          kingPlayTurnTo: { first: 8, second: 7 },
          kingPlayCountExtraPp: 1,
          sweetChainW: Number(process.env.LALA_SW ?? 10),
          faceW: Number(process.env.LALA_FW ?? 2.5),
          lalaT56PushW: isLalaEvidence ? 16 : 18,
          lalaSigilRampW: isLalaEvidence ? 14 : 12,
          chimeraSigilGateW: chimeraCount >= 1 ? (isLalaEvidence ? 16 : 14) : 0,
        }),
        sigilSoftCapW: chimeraCount >= 2 ? 0 : 1.2,
        evolveTargetW: 5,
        faceW: 2.5,
        // 土法中速/证据过牌（如启动神域的物证）在手牌未近爆牌线（<7）时应为正向补牌，取消手牌>=5时的-4倒扣（与愚者增幅巫师同口径）
        lowHand: 7,
        drawLowW: 7,
        drawW: 0,
        drawFirstW: 1.5,
        ...(isLalaEvidence ? {} : { superEffW: 12 }),
        sepSaveW: isLalaEvidence ? (chimeraCount >= 2 ? 8 : 16) : 22,
        chimeraOrderW: chimeraCount >= 1 ? 28 : 0,
        lala342SevoW: 16,
        lalaLowResDrawW: 8,
        lalaDetectiveEmbW: 16,
        freeActivateW: 10,
        epGainW: 0,
      };
    }
    return {
      ...baseEarth,
      emblemW: 15,
      sigilReserveW: 0,
      activateOrderW: 12,
      activateBeforeQuestW: 16,
      controlHealW: 4,
      extraPpEarlyUntil: 4,
      extraPpEarlyW: 18,
      // 土法中速/证据过牌在手牌未近爆牌线（<7）时应为正向补牌，取消手牌>=5时的-4倒扣
      lowHand: 7,
      drawLowW: 6,
      drawW: 0,
      drawFirstW: 1.5,
      freeActivateW: 10,
      epGainW: 0,
    };
  }
  // 证据皇家（含表里侦探·诺·莱芙 / 安逸爱好家 / 纯真卖报人）：偏控制、重回血、先启动再问答、留超进化给武皇斩 15
  const isEvidenceRoyal = hasCard('11024110', '表里侦探·诺·莱芙') || hasCard('11023110', '安逸爱好家');
  if (isEvidenceRoyal) {
    const baseEvidenceRoyal = {
      ...TE_DEFAULTS,
      comboW: 0,
      comboGateW: 0,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      extraPpEarlyUntil: 3,
      extraPpEarlyW: 10,
      emblemW: 16,
      superEffW: 5,
      evolveTargetW: 5,
      faceW: 1.5,
      nearLethalBonus: 45,
      nearLethalHp: 8,
      reserveSuperMultiW: 28,
      controlHealW: 5,
      bigLeftW: 1.2,
      activateBeforeQuestW: 18,
      handGrowW: 2.5,
    };
    const isCtrlEvidenceRoyal =
      hasCard('10804110', '阿尔比昂巴哈姆特') ||
      hasCard('10804120', '高洁的黑翼·奥莉薇') ||
      /控制/.test(deckName) ||
      deckArch === 'control';
    if (isCtrlEvidenceRoyal) {
      return {
        ...baseEvidenceRoyal,
        controlHealW: 7,
        bigLeftW: 1.3,
        faceW: 1.2,
        handGrowW: 3.0,
        lowHand: 6,
        drawLowW: 7,
        drawW: 0,
        emblemW: 18,
        activateBeforeQuestW: 18,
        reserveSuperMultiW: 28,
      };
    }
    return baseEvidenceRoyal;
  }
  // 兔教（含进化兔教1中速平衡档 / 普通兔教高节奏抢血档）
  const isRabbitBishop = hasCard('11064110', '地害三恶·拉碧妲赫特') || hasCard('11062310', '荒废的繁殖');
  if (isRabbitBishop) {
    const rabbitBase = {
      ...TE_DEFAULTS,
      comboW: 0,
      comboGateW: 0,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      extraPpEarlyUntil: 3,
      extraPpEarlyW: 10,
      extraPpKeepW: 0,
      emblemW: 22,
      superEffW: 6,
      evolveTargetW: 3,
      faceW: 4.5,
      nearLethalBonus: 70,
      nearLethalHp: 10,
      rabbitPressureW: 6,
      rabbitFodderGuardW: 14,
      bigLeftW: 0.7, // 偏抢血与压迫，适当降低非致命小怪解场拖慢节奏
    };
    const isEvoRabbit =
      hasCard('10564110', '思念的《力量》·索菲娜') ||
      hasCard('10864110', '飞跃的姐妹') ||
      /进化兔教/.test(deckName);
    if (isEvoRabbit) {
      return {
        ...rabbitBase,
        bigLeftW: 1.2,
        faceW: 1.8,
        controlHealW: 7,
        lowHand: 5,
        drawLowW: 6,
        drawW: 0,
        sepSaveW: 12,
        rabbitPressureW: 3,
        rabbitCoreGuardW: 14,
        rabbitPlanW: 10,
      };
    }
    const isRabbit2 =
      hasCard('10861120', '勤劳的女祭司·泰瑞莎') ||
      /兔教2/.test(deckName);
    if (isRabbit2) {
      return {
        ...rabbitBase,
        bigLeftW: 1.2,
        faceW: 1.8,
        controlHealW: 7,
        lowHand: 6,
        drawLowW: 7,
        drawW: 0,
        rabbitPressureW: 2,
        rabbitPlanW: 10,
      };
    }
    return rabbitBase;
  }
  // 节奏妖（含兽语侦探·诺榭 / 鸟兽述怀）：前期铺1费滚雪球抢血，T6 诺榭超进化全场+2/+0施压，直伤疾驰收尾
  const isTempoElf = hasCard('11014110', '兽语侦探·诺榭') || hasCard('11012310', '鸟兽述怀');
  if (isTempoElf) {
    return {
      ...TE_DEFAULTS,
      tempoElfPlan: true,
      comboW: 0,
      comboGateW: 8,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      extraPpEarlyW: 16,
      extraPpEarlyUntil: 3,
      extraPpKeepW: 0,
      emblemW: 18,
      worldEarlyW: 16,
      superEffW: 6,
      evolveTargetW: 5,
      faceW: 4.5,
      nearLethalBonus: 65,
      nearLethalHp: 10,
      bigLeftW: 0.75,
      lowHand: 5,
      drawLowW: 6,
      drawW: 0,
    };
  }
  // 人灭仇 / 融合仇（含人灭三恶·兰佩吉 / 最凶恶的收容）：前期囤证据稳血控场，T9 兰佩吉融合后半减对手生命上限，衔接疾驰斩杀
  const isRampageNemesis = hasCard('11074110', '人灭三恶·兰佩吉') || hasCard('11073310', '最凶恶的收容');
  if (isRampageNemesis) {
    return {
      ...TE_DEFAULTS,
      comboW: 0,
      comboGateW: 0,
      emblemTrigW: 0,
      rushKeepW: 0,
      cheapNoClearHoldBias: 0,
      anaHoldCheapW: 0,
      emblemOverComboW: 0,
      extraPpEarlyAnaW: 0,
      foolMaxHpDropW: 40,
      controlHealW: 7,
      emblemW: 20,
      activateBeforeQuestW: 14,
      bigLeftW: 1.25,
      superEffW: 6,
      evolveTargetW: 5,
      faceW: 2.0,
      nearLethalBonus: 60,
      nearLethalHp: 10,
      lowHand: 6,
      drawLowW: 6,
      drawW: 0,
      extraPpEarlyUntil: 5,
      extraPpEarlyW: 12,
    };
  }
  const nonComboBase = {
    ...TE_DEFAULTS,
    comboW: 0,
    comboGateW: 0,
    emblemTrigW: 0,
    rushKeepW: 0,
    cheapNoClearHoldBias: 0,
    anaHoldCheapW: 0,
    emblemOverComboW: 0,
    extraPpEarlyAnaW: 0,
  };

  // 中速梦魇2（含徒姬 + 伊斯坦戴德）：前期结晶上尉 / 横铺留场 / 格莫瑞开纹章 / 长短线超进化分流 / 944 墓场保护
  const isAggroHint =
    hasCard('10924110', '逆行的罪人·巴巴洛丝') ||
    /快攻|打脸|海盗|アグロ|フェイス|海賊/.test(deckName) ||
    deckArch === 'aggro';
  if (
    deckCls.includes('梦魇') &&
    !isAggroHint &&
    hasCard('10754110', '傍死的安纳提玛·徒姬') &&
    hasCard('10954110', '伊斯坦戴德 对 玛尔奇盖特')
  ) {
    return {
      ...nonComboBase,
      midnmPlan: true,
      midnmCrystallizeW: 16,
      midnmWideW: 2.5,
      midnmIstendadSevoW: 18,
      midnmTohimeSevoW: 15,
      midnmMacmillanShadowW: 7,
      midnmGremoryEvoW: -12,
      midnmCatEvoW: 20,
      midnmSlotOverflowW: 10,
      midnmExtraPpT5W: 14,
      midnmSepGuardW: 18,
      midnmElfBoardW: 7,
      midnmRoyalBoardW: 6,
      emblemW: 10,
      evolveWasteW: 16,
      evolveTargetW: 6,
      superEffW: 6,
      sepSaveW: 14,
      extraPpEarlyUntil: 4,
      extraPpEarlyW: 24,
      faceW: 2.5,
      nearLethalBonus: 55,
      nearLethalHp: 9,
      bigLeftW: 1.05,
      lowHand: 5,
      drawLowW: 6,
      drawW: 0,
    };
  }

  // 控制跳费龙（含波摇花·夕夜 / 天噬三恶 / 阿尔比昂巴哈姆特 / 水龙神的慈雨 / 尼普顿 或名含 控制）
  const isDragonDeck = deckCls.includes('龙') || hasCard('10042310', '龙之启示');
  const isCtrlRampDragon =
    isDragonDeck &&
    (hasCard('10544120', '波摇花·夕夜') ||
      hasCard('11044110', '天噬三恶·莱特欧芙') ||
      hasCard('10243110', '苍海的制裁·尼普顿') ||
      hasCard('10804110', '阿尔比昂巴哈姆特') ||
      hasCard('11041310', '水龙神的慈雨') ||
      /控制/.test(deckName) ||
      deckArch === 'control');
  if (isCtrlRampDragon) {
    return {
      ...nonComboBase,
      emblemW: 22,
      controlHealW: 8,
      bigLeftW: 1.3,
      superEffW: 6,
      evolveTargetW: 5,
      faceW: 1.5,
      nearLethalBonus: 55,
      nearLethalHp: 10,
      lowHand: 6,
      drawLowW: 7,
      drawW: 0,
      extraPpEarlyUntil: 5,
      extraPpEarlyW: 0,
    };
  }

  // 造物仇（含虚刻的安纳提玛·斯卡雷特 / 奋厉追赶·米乌）：保留旧版稳健基础旋钮，只开启先拍引擎再出造物顺序锁与核心进化超进化
  const isArtifactNemesis =
    deckCls.includes('复仇者') &&
    (hasCard('10774110', '虚刻的安纳提玛·斯卡雷特') || hasCard('10774120', '奋厉追赶·米乌'));
  if (isArtifactNemesis) {
    return {
      ...nonComboBase,
      artifactPlan: true,
      artifactTypeW: 0,
      artifactOrderW: 12,
      artifactCoreEvoW: 12,
      extraPpEarlyUntil: 3,
      emblemW: 8,
      extraPpEarlyW: 10,
    };
  }

  // 通用快攻模板（快攻梦魇、打脸龙及海盗皇等通用 aggro）
  const isAggroDeck =
    hasCard('10924110', '逆行的罪人·巴巴洛丝') ||
    /快攻|打脸|海盗|アグロ|フェイス|海賊/.test(deckName) ||
    deckArch === 'aggro';

  // 快攻梦魇（血量领先联动 / 前期不空费 / 副总长超进化直伤）
  if (
    deckCls.includes('梦魇') &&
    (isAggroDeck || hasCard('10953110', '激烈的副总长') || hasCard('10851130', '兔耳恶魔·莉蜜儿'))
  ) {
    return {
      ...nonComboBase,
      aggroNmPlan: true,
      aggroNmTempoW: 10,
      aggroNmBurnEvoW: 16,
      aggroNmHpLeadW: 6,
      extraPpEarlyUntil: 2,
      extraPpEarlyW: 8,
      extraPpKeepW: 0,
      faceW: 5.0,
      nearLethalBonus: 75,
      nearLethalHp: 11,
      bigLeftW: 0.65,
      emblemW: 12,
      superEffW: 5,
      evolveTargetW: 5,
      lowHand: 5,
      drawLowW: 6,
      drawW: 0,
    };
  }

  // 打脸龙系（打脸连击链 / 弃牌保护核心终结卡与波菈莱弃跳 / 吉尔沃超进化与防空费）
  if (
    isDragonDeck &&
    (isAggroDeck || hasCard('11044120', '龙惧·吉尔沃') || hasCard('10944110', '穿孔的罪人·安缇马丽亚'))
  ) {
    return {
      ...nonComboBase,
      faceDragonPlan: true,
      faceDragonChainW: 18,
      faceDragonDiscardGuardW: 14,
      faceDragonCoreEvoW: 24,
      extraPpEarlyUntil: 2,
      extraPpEarlyW: 8,
      extraPpKeepW: 0,
      faceW: 6.2,
      nearLethalBonus: 75,
      nearLethalHp: 11,
      bigLeftW: 0.5,
      emblemW: 14,
      superEffW: 5,
      evolveTargetW: 5,
      lowHand: 5,
      drawLowW: 6,
      drawW: 0,
    };
  }

  if (isAggroDeck) {
    return {
      ...nonComboBase,
      extraPpEarlyUntil: 2,
      extraPpEarlyW: 8,
      extraPpKeepW: 0,
      faceW: 4.5,
      nearLethalBonus: 70,
      nearLethalHp: 10,
      bigLeftW: 0.72,
      emblemW: 14,
      superEffW: 5,
      evolveTargetW: 4,
      lowHand: 5,
      drawLowW: 6,
      drawW: 0,
    };
  }

  // 普通跳费龙（含龙之启示或佐伊且非快攻）
  if (isDragonDeck && (hasCard('10042310', '龙之启示') || hasCard('10444120', '世界的伙伴·佐伊'))) {
    return {
      ...nonComboBase,
      controlHealW: 5,
      emblemW: 18,
      bigLeftW: 1.15,
      superEffW: 6,
      evolveTargetW: 5,
      faceW: 2.5,
      nearLethalBonus: 60,
      nearLethalHp: 10,
      lowHand: 6,
      drawW: 0,
      extraPpEarlyUntil: 3,
      extraPpEarlyW: 10,
    };
  }

  // 通用控制兜底模板（含其它控制变种）
  if (deckArch === 'control' || /控制|コントロール|龟/.test(deckName)) {
    return {
      ...nonComboBase,
      controlHealW: 7,
      bigLeftW: 1.3,
      emblemW: 18,
      superEffW: 6,
      evolveTargetW: 5,
      faceW: 1.2,
      nearLethalBonus: 45,
      nearLethalHp: 8,
      handGrowW: 2.5,
      lowHand: 6,
      drawLowW: 7,
      drawW: 0,
      extraPpEarlyUntil: 3,
      extraPpEarlyW: 10,
    };
  }

  return {
    ...nonComboBase,
    extraPpEarlyUntil: 3,
    emblemW: 8,
    extraPpEarlyW: 10,
  };
}
