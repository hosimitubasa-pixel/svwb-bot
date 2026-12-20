// 本地启发式评分 + 候选动作构建。
//
// 两个职责：
//   1. 给每个候选算一句「净效果摘要」——这是把精确算术从 LLM 手里拿回来的关键
//   2. 作为 LLM 超时/失败时的兜底（降级路径）
//
// ⚠️ 当前评分是最简版本，只做「场面价值 + 血量」的贪心。它的作用是跑通链路和兜底，
//    不是要打败谁。要提升它就替换 scoreAction，接口不变。

import { enumerateActions, applyActionLocally } from '../core/legality.js';
import { attackPolicyOf } from '../core/states.js';
import { effectsOf, effectsFor, expandEffects } from '../core/effects.js';
import { config } from '../../config.js';

// 导出是为了让扫参脚本能构造一张**完整**的覆盖表（缺字段会算出 NaN），
// 而不是在脚本里把 20 个数字抄一遍——两处抄写必然漂移。
export const VALUE = {
  unitWeight: 1.0, // 场面价值系数
  // ⚠️ 攻击力与血量不能等权：一个 3/5 的守护和一个 5/3 的从者威胁完全不同。
  //    等权会让「打残但没打死」被误判成划算——1/1 撞 3/5 守护会被算成净赚 0.7，
  //    而实际上守护的攻击力一点没减、威胁还在，我方白送了一个从者。
  //    拆成 攻×1.5 + 血×0.5 之后，同一个交换变成净亏。
  atkWeight: 1.5, // 从者攻击力（威胁）权重
  hpWeight: 0.5, // 从者血量（缓冲）权重
  oppUnitDiscount: 0.9, // 对手单位的威胁折算
  faceDamage: 0.8, // 打脸价值
  selfDamage: 1.0, // 自己掉血
  // 手牌上【魔力增幅】计数的单价。默认 0 = 完全不计价（现有全部基线的口径）。
  //
  // 为什么需要它：`handCardValue` 只算 cost/atk/health，而【魔力增幅】是每张手牌
  // 各自的 `counters.spellboost`，在评估里**没有任何价格**。于是 rollout 那句
  // 「打到回合末再比较静态势能」会得出：打一张法术 = 手牌减一 + PP 消耗 + 场面
  // 不变 = 净亏，于是系统性地不肯打法术。实测巫师四套 A4 形态 20~41%，而同一套
  // 牌在 A0 形态（只看单步 delta，不评估手牌总量）是 51~53%，A0 配 tuned 表甚至
  // 到 69.6% —— 差别只在评估视野，不在 Φ。
  //
  // 增幅的回报**当场就落在手牌 counters 上**，不需要跨回合视野，叶节点看得到；
  // 缺的只是价格。注意它必须与 `handWeight` 一起开：单开 handWeight 只会让手牌
  // 更值钱、更不肯出牌，反而加剧病症。法术卡没有 atk/hp，1 费法术的
  // `handCardValue` 仅 ≈0.5，所以留出的平衡空间很小，别从大值起步。
  // 手牌机会成本默认 0（仅当显式传 opts.handWeight 或卡组 phi.handWeight 时计入）。
  handWeight: 0.0,
  boostWeight: 0.0,
  lethal: 1000, // 斩杀
  evolveGain: 1.6, // 进化带来的数值增益折算
  superGain: 2.4, // 超进化增益更高（+3/+3，且击杀对方从者时追加 1 点主战者伤害）
  // 【已进化】本身在场面上的价格 —— 这是 Φ 里此前完全缺失的一项。
  //
  // 为什么缺：`boardValue` 只算 `atk×atkWeight + health×hpWeight`，而进化的
  // +2/+2 已经被这一项吃掉了。**进化状态本身**（纹章/进化时效果已兑现/突进）
  // 没有任何价格，所以「花 1 EP 换 +2/+2」在叶节点上恒等于一笔平价交易，
  // 再叠加 EP 的机会成本就永远排在出牌后面。
  //
  // 实测（deck63 vs heur，10~12 局）：有 EVOLVE 候选的决策点只占 6.0%/9.6%，
  // 其中真的进化 33.3%/6.9%；最佳 EVOLVE 平均落后 argmax 仅 2.7 分（打快攻）
  // 和 10.2 分（打控制），且 4/6 次是**并列第 1** 只在 tie-break 里被挤掉 ——
  // 说明差的只是几个点的定价，不是结构性的「不肯进化」。
  //
  // 三个键分开是因为它们回答三个不同的问题，混成一个数就没法审计：
  //   · `evolvedUnitWeight`    —— 「这只随从已经进化」值多少（纹章/突进/已兑现）
  //   · `superEvolvedUnitWeight` —— 超进化的**额外**加价（同一单位，第二份）
  //   · `evolveEffectWeight`   —— 该卡带【进化时】效果时的加价（效果已兑现的证明）
  // 默认全 0 ⇒ 恒不加分 ⇒ 全部既有基线 bit-identical。
  evolvedUnitWeight: 0.0,
  superEvolvedUnitWeight: 0.0,
  evolveEffectWeight: 0.0,
  // 第四个键：`evolveBias` —— 给 EVOLVE **候选**按次加一笔固定分，由
  // `rollout.js` 的 scoreCandidatesRollout 读取（positionValue 故意不读它）。
  //
  // 为什么前三个键解决不了「尽量进化」（实测结论，不是推测）：
  //   logs/tmp_evo_d62_w4.txt / tmp_evo_d62_w8.txt / tmp_evo_w8_noep.txt 与基线
  //   **逐行 bit-identical**（301 决策点、EVOLVE 2、落后均 10.2）。diag2 探针在
  //   单个决策点上直接比 w=0 与 w=8 的分数：bestEVO −26.09→−18.09、bestEND
  //   −16.61→−8.61，**两者同步 +8，差值恒为 −9.48**。原因：12 步 rollout 走完时，
  //   「我方场上有几只已进化随从」在两个分支里是同一个数（模拟里迟早都会进化），
  //   EP 消耗同理。存量不是动作 ⇒ 叶值对「这一步进不进化」结构性不敏感。
  //   把 EP/SEP 的 V 系数清零（--zero-ep）也不动分毫，进一步排除了「V 表给 EP
  //   定价压过进化收益」这个假设。
  //   只有在 steps=3 这种短前瞻下前三键才开始有一点点作用（进化 6→8 次），
  //   因为那时进化过的随从还活不到被模拟掉。
  // 所以真正的旋钮只能落在候选层。默认 0 ⇒ 不加分 ⇒ 既有基线 bit-identical。
  evolveBias: 0.0,
  // 「刷空气」惩罚：给「打出去之后 Φ 一点没涨、手牌却净少一张」的 PLAY_CARD 候选
  // 扣的分，由 `rollout.js` 的 scoreCandidatesRollout 读取（positionValue 故意不读）。
  //
  // 为什么落在候选层而不是 Φ：Φ 是**局面**的函数，而「这一步白扔了一张牌」是
  // **动作**的属性——同一个局面，收手不扣分、空打一张才扣分。语义与 `evolveBias`
  // 同构（那里的证据说明存量不是动作、叶值对动作不敏感）。默认 0 ⇒ 逐位不变。
  wastePenalty: 0.0,
  // 【融合】是预备动作：材料进墓地换印记，印记到这张卡打出时才兑现。
  // 兑现点还没建模（「若已与本卡牌【融合】」的分支效果归 P2），所以这里只能给一个
  // 体面的估值，否则融合会被算成「白丢一张手牌」而被永远排在最后——
  // 而赛菲/才女正是我们这套牌的核心，融合是必须打得出来的。
  fusionMarkGain: 2.6, // 印记潜力：一次「若已融合」分支 ≈ 一张 2 费牌的效果
  fusionMatCost: 0.35, // 材料只是从手牌挪进墓地，它本来也未必打得出去，按 3.5 折计
  // 后攻补偿「透支 PP」：这一步本身不改变任何东西，价值全在「多出来的 1 点让手上
  // 哪张牌现在打得出去」。按那张牌的粗估值打折计入——透支额度一局只有 2 次，
  // 而且用过之后要等第 6 回合才回一把，所以它的价值必然低于「那张牌本身」。
  extraPpDiscount: 0.8,
  // 「住在护符上的资源」的单价——典型就是土之印（力场巫师的 stack），默认 0 = 完全不计价。
  //
  // 为什么需要它：`positionValue` 只累加 `me.board` / `opp.board` 与双方血量，而 stack
  // 住在 `amulets[]` 上，所以「使自己的战场上的土之印+N」在评估里是**纯亏**
  // ——手牌 −1、PP −1、`board` 不变。于是所有以土之印为燃料的兑现卡（土之秘术_N、
  // 劫焰奇美拉的「X 为土之印数」）永远等不到资源：模型不会去铺印，后期也就没有爆发。
  // 实测土片法师（archetype 土之秘术巫师）在 A4 形态只有 41.97%（默认表）/47.00%（调优表），
  // 而同表同形态的纯静态形态（steps=0）是 34.08%/39.83%——搜索没能救回这层缺口。
  //
  // 只统计带 `stack` 字段的护符（`Number(u.stack) || 0`）：普通护符不写这个字段，
  // 天然不受影响，所以这个旋钮打开与否对非土之印卡组近似 no-op。
  sigilWeight: 0.0,
  // 主战者「生命值上限」损失的计价。默认 0 ⇒ 整段跳过，所有既有基线逐位不变。
  //
  // 为什么需要它：引擎的 leaderMaxHealth 实现是
  //   maxHealth = max(1, maxHealth + delta); health = min(health, maxHealth)
  // （core/damage.js 的 leaderMaxHealth 分支），所以当**当前血已经低于新上限**时，
  // 上限下降在 health 上完全不可见。而 positionValue 只累加 `opp.health` 与随从身材，
  // 于是「使对手生命值最大值-2」这类永久收益（漫步的《愚者》·琳库露，纹章 onUnitEnter
  // → enemyLeader -2）在评分里恒为 0 分。
  //
  // 实测（tmp_fool_score_probe 空场局面、tmp_maxhp_probe）：对方 20/20 出愚者后
  // 浅模拟给出 health=18 maxHealth=18，对方 17/20 时给 health=17 **maxHealth=18**
  // ——后半段正是 Φ 看不见的那 2 点。愚者卡组（deck 64 愚者增幅）的对局里，
  // 前期一次打脸就会把对手压到上限以下，从此每张愚者都白出。
  //
  // 上限损失是**永久且不可回复**的，量纲上应不低于 1 点当前血（faceDamage 默认 1.35）。
  oppMaxHpWeight: 0.0,
  // 前期打脸折价（见 positionValue 里 faceW 的注释）。默认 0/1 ⇒ 关闭，逐位不变。
  // earlyFaceUntil = 生效到第几回合（含），earlyFaceScale = 该区间 faceDamage 的倍数。
  earlyFaceUntil: 0,
  earlyFaceScale: 1.0,
  // 叶值「敌方场面残留」罚项（rollout.js 里 oppAtkPenalty 的实际消费处）。
  // 这里登记成 VALUE 的键，是为了让 deck json 的 `phi` 块能带上它
  // （deck-phi.js 的 ALLOWED = Object.keys(VALUE)），默认 0 ⇒ 逐位不变。
  // deck 64 实测：0→48.57 / 2→50.75 / 3→51.28 / 5→52.15 / 8→56.53 / 12→55.72（4×120）
  oppBoardAtkPenalty: 0,
  // 敌方小随从**容忍**：把「不值得花资源去清」的敌方随从从叶值的敌方场面罚项里剔除。
  // 默认全 0 ⇒ 整段跳过，所有既有基线逐位不变。
  //
  // 用户口径（deck 130 三局复盘的共同失分模式）：
  //   「进化回合前，如果不好解，可以留场面 2 攻以下；进化回合后可以留 1 攻或 1 只怪。」
  // 动机是「把 4 点伤害/一张 3 费解牌花在 2/2 上」这类动作在叶值上没有任何收益——
  // 敌方 2/2 的罚分是 2×1.5+2×0.5=4 分，而它下回合最多换掉我方一个单位或打 2 点脸
  // （opponentSwing 侧 2×faceAgainstMe×threatWeight ≈ 1 分）。豁免这 4 分之后，
  // 「留着不清」才可能在本回合的候选排序里赢过「花解牌清掉」。
  //
  // 进化回合不硬编码：@ruleset evolution.evolve.fromTurn = 先手 5 / 后手 4，
  // 判据读 `state.mySeat`（mock-game 投影里透出的座位）。
  oppTolerateAtk: 0, // 进化回合**之前**：attack ≤ 该值的敌方随从不计威胁
  oppTolerateAtkAfter: 0, // 进化回合**之后**（含当回合）：同上
  oppTolerateCountAfter: 0, // 进化回合**之后**（含当回合）：敌方随从数 ≤ 该值时全部不计
  oppEvolveTurnFirst: 5, // 进化回合（先手）
  oppEvolveTurnSecond: 4, // 进化回合（后手）
  // 纹章计价（组合妖/进化妖的制胜入口）。默认 0 ⇒ 整段跳过，所有既有基线逐位不变。
  //
  // 为什么必须放进 Φ，而不能指望搜索自己发现：deck 11 的赢法是 T4 操量的安纳提玛
  // ·达斯特迪兹 进化 → 获得『纹章：吟唱_3 + 回合结束【连击_3】给自己牌库全体随从
  // +1/+1』，靠三次回合结束把牌库养肥，再抽上来用疾驰斩杀。这条线的收益要跨 3 个
  // 回合才兑现，而 A4 的 12 步前瞻只有约 1.5 回合——**结构上看不见**，所以进化在
  // 前瞻里永远是纯亏（实测探针：达斯特迪兹每局打出 0.63 次、进化仅 0.13 次）。
  // 学习式 V 表也救不了：phiVector 的 32 维里没有纹章、也没有【连击】（见
  // data/phi-learned-d11-pw.json 的 names），特征空间里根本没有这两项。
  //
  // 计价口径：纹章每剩 1 点吟唱 = 未来还会再来一次全体 +1/+1，按时限线性计分。
  emblemWeight: 0,
  // 【证据】护符计价（deck 129 証拠ロイヤル 的制胜入口之一）。默认 0 ⇒ 整段跳过。
  //
  // 为什么需要：场上每张『神域的物证』= 一次【启动】（抽 1 张）+ 一次「手牌 swap」机会
  // （卖报人/设计师/好事家/表里侦探 四张卡共享同一句手牌被动：启动证据护符时交换攻防并
  // +1/+0）。设计师 1/4 交换后变 5/1，而它的【入场曲】是「造成 X 点伤害，X=自身攻击力」
  // ——也就是 5 点解场。这份收益只在「启动那一刻这张牌已经在手牌里」才兑现。
  //
  // 探针实测（tmp_d129_probe.mjs）：一局启动 10.75 次、场上证据峰值常见 4 张，但四张
  // swap 卡打出时的攻击力**全是卡面值**——证据都被在「swap 卡还没上手」的早期烧掉了。
  // 于是这里给证据本身定价：保留证据 = 等手牌到齐再换，而不是立刻抽 1 张。
  //
  // 判据走 tribe（含「证据」），与 core/damage.js 里 wipeAmulets 的 tribe 判据同一套，
  // 不硬编码 token 的 cardId。
  evidenceWeight: 0,
  // 【协作_N】计数计价（同一张卡的制胜入口之二）。默认 0 ⇒ 整段跳过。
  //
  // ruleset.counters.collab = 本局己方从者**登场**次数（scope: game，只增不减，护符不算）。
  // 这套牌有两条硬门槛挂在上面：吉尔达利娅【协作_20】（获得纹章 + 自我进化，且之后
  // 己方从者登场带【突进】）和 巴妮＆巴隆【协作_20】（4 点直伤）；无音的包围是【协作_10】。
  //
  // 探针实测：吉尔达利娅打出 15 次、巴妮＆巴隆 17 次，collab>=20 的次数是 **0**——
  // 两张牌的门槛收益一次都没兑现，等于三分之一的牌在当白板打。
  //
  // collabCap 默认 20：超过门槛不再加分，避免为了计数而无限铺场。
  collabWeight: 0,
  collabCap: 20,
};

// 关键词定价。量纲与 boardValue 对齐：1 攻 = 1.5，1 血 = 0.5（即 3/3 身板 = 6.0）。
// 只认 ruleset 注入的 grants 标记（如 rush / canHitLeader），不认中文关键词字面——
// 关键词表是规则集的事，换一套规则就要换一张表。
//
// 为什么必须给关键词定价：boardValue 只看「攻×1.5 + 血×0.5」时，一个 2/2 守护
// 和一个 2/2 白板同价，于是「铺守护挡刀」和「铺白板」在评分上完全等价；
// 疾驰从者也拿不到「本回合就能打脸」的溢价，斩杀线之外的疾驰卡会被系统性排到后面。
export const KEYWORD_VALUE = {
  canHitLeader: 2.6, // 疾驰（rush + canHitLeader）：当回合就能打主战者，不必先过场
  rush: 1.2, // 突进：当回合多一次解场
  guard: 2.0, // 守护：对手必须先解掉它才能碰主战者
  stealth: 1.5, // 潜行：下回合攻击必中，且本回合不能被对手指定
  ward: 1.0, // 威慑：一段伤害杀不掉，要两段
  aura: 1.0, // 灵气：不能被对手指定
  barrier: 1.0, // 屏障：白挡一次伤害
  destroy: 1.5, // 毁灭：交换时无视对方血量
  bane: 1.5, // 必杀：交换时直接毁灭对方单位（与毁灭同源，原先整个关键词无定价）
  drain: 2.5, // 虹吸：每次攻击都回血（比毁灭更值钱：不用换掉也能赚）
  cantBeAttacked: 1.0, // 不能被攻击
};

// ── 调优表：用「胜率预言机」坐标下降定出来的，不是拿胜负标签回归出来的 ──
//
// 为什么不能回归：冻结 win 头在全池上 AUC 0.4958~0.4968（分游戏切分后），也就是
// 「这局谁赢」在这个信息集下就是 50%，标签里没有可学的信号。但**相对偏好**有信号：
// 同样的搜索、同样的对手，只换这张表，胜率就动了。所以只能拿胜率当目标函数。
//
// 证据（全部配对 A/B：同 seed、同卡组、同对手、同步数；v = 已除去平局局数）
//   · 7 套卡组池，A4 形态 vs 跑默认表的 A0：69.22%(4000) → 73.69%(4000)，+4.47 pp
//   · 换 seed 20260202 复现：69.23%(3000) → 73.48%(3000)，+4.25 pp
//   · 镜像口径（A0 形态 vs A0 形态——决策规则与搜索深度完全一致，只差这张表）
//     6000 局：56.12%（3335胜 2608负 57平），+6.1 pp ≈ 9.5σ
//     对照组：A0(默认) vs A0(默认) 52.5%(300)、A0(调优) vs A0(调优) 49.87%(2000)
//     ⇒ 框架本身是对称的，56.12% 不是座位偏差。
//   · 同深度镜像（决定性）：`--me rollout --opp-me rollout`，我方 12 步搜索 vs 对手
//     12 步搜索，仍然只差这张表 —— 2000 局 54.48%（1082胜 904负 14平），≈4σ；
//     对照 A4(默认) vs A4(默认) 50.70%（1010胜 982负）⇒ 框架对称，差异真实。
//     这是唯一能排除「A4 只是在欺负不会搜索的对手」的测法，结果与前两条一致：
//     表调优的边际收益不随搜索深度消失，说明它是 Φ 的质量，不是某个深度的补丁。
//
// 只改了两个数字，因为其余旋钮配对扫描出来都是平的（每格 1200~2000 局，SE≈1.0~1.3 pp）：
//   · atkWeight 1.5→2.1 = −2.8 pp，→1.05 = −0.6 pp
//   · oppUnitDiscount →0.63 = −0.7 pp、→0.80 = −0.2 pp、→1.26 = −1.5 pp（默认 0.9 已是最优）
//   · evolveGain ×1.4/×0.7、canHitLeader ×1.4/×0.7、guard 2.8/1.4：全在 ±0.3 pp 内
//   · rush 1.2→1.68 = −1.9 pp（明确有害）；→0.84 = +0.55 pp（不显著，未采纳）
//   · faceDamage 1.35→1.6 = 持平 ⇒ 在 1.35 附近饱和（A4 复测 1.7 也只 +0.21 pp，仍是噪声）
//
// ⚠️ 扫参深度会改变结论，这点踩过坑：把「我方也换成 1-ply」（`--me heuristic`）后单格
//    成本降 7~16 倍（1500~2300 步/秒 vs 460），能扫到 12000 局/格（SE≈0.46 pp），于是
//    扫出了 atkWeight 1.5→0.6 = +2.36 pp、faceDamage→2.1 = +1.50 pp、hpWeight→0.95 =
//    +1.23 pp 这类「增益」，而且大样本下都远在噪声之上。但搬到 A4 形态复测全部塌回噪声：
//    73.29%(atk0.6)、73.90%(atk0.6+face1.7) vs 基准 73.69%（4000 局，SE≈0.7 pp）。
//    机制：1-ply 下 Φ 的单位定价（一个攻击力值多少）**直接**决定决策，搜索没有机会纠正；
//    12 步 rollout 会自己算出「高攻随从到底值多少」，所以只有**价值取向**（打脸 vs 场面）
//    这类搜索无法自行推断的偏好才迁移得过去 —— 这也正好解释了为什么 face↑ 两种深度都有效，
//    而 atk↓ 只在浅深度有效。
//    ⇒ 教训：A0 形态只配做粗筛，任何结论必须在 A4 形态上复测才算数。
//
// 结构含义：默认表把「场面交换」定得比「推进斩杀」贵太多——3/3 身板算 6.0，
// 而 1 点打脸只值 0.8，等于 20 点主战者血量只抵两个 3/3。实测要把 face 抬到 1.35、
// 同时把血量权重 0.5→0.7（耐久比攻击力更值钱）才涨胜率。face 这条和 SWB-RL 的
// LEADER_DAMAGE_WEIGHT 2.4 方向一致；但它的 HAND_CARD_WEIGHT 0.6 在我们这儿被
// 证伪过（P0：手牌项等于对「出牌」收一道平税，w=0 反而最好）。
//
// ⚠️ 展开 VALUE 只是为了补齐字段（覆盖表必须是完整一张，缺字段会算出 NaN），
//    不是要跟 VALUE 联动——下面两行才是这张表的全部内容。
export const TUNED_VALUE = {
  ...VALUE,
  hpWeight: 0.7,
  faceDamage: 1.35,
};

function grantsValue(grants, K = KEYWORD_VALUE) {
  if (!Array.isArray(grants)) return 0;
  let s = 0;
  for (const g of grants) s += K[g] ?? 0;
  return s;
}

// 权重覆盖的唯一入口。不传 opts 就是默认表——所有既有基线（A0~A6、69.1% 那条）
// 都跑在默认表上，所以「不传 = bit-identical」是硬约束，不能有任何隐式状态。
// 传进来的表必须是**完整**的一张（缺字段会算出 NaN），扫参脚本负责补齐。
// 导出给 `phi-vector.js` 用：Φ 的分项必须与 `positionValue` 走**同一张表**，
// 否则「分项之和 ≠ Φ」——两处各抄一份权重是这类漂移唯一可靠的来源。
export const weightsOf = (opts) => opts?.weights ?? VALUE;
const keywordsOf = (opts) => opts?.keywords ?? KEYWORD_VALUE;

/**
 * 该 cardId 是否带【进化时】/【超进化时】能力。
 *
 * 只用来回答「进化这只随从会不会额外兑现一次效果」，所以判据是**相位展开后是否
 * 为空**，而不是卡面文字匹配。结果按 cardId 记忆化：这函数只在
 * `evolveEffectWeight !== 0` 时才会被调用，且一个卡组的 cardId 集合很小。
 *
 * 查的是登记表而不是 `effectsOf(unit)`：后者还带沉默判定等运行时语义，
 * 而「这张卡有没有进化时能力」是卡面属性，与场上状态无关。
 */
const EVO_EFFECT_MEMO = new Map();
function hasEvolveEffect(cardId) {
  if (cardId == null) return false;
  const k = String(cardId);
  const hit = EVO_EFFECT_MEMO.get(k);
  if (hit !== undefined) return hit;
  let yes = false;
  try {
    const fx = effectsFor(k);
    yes = Boolean(
      fx &&
        ((expandEffects(fx, { phase: 'onEvolve' }) ?? []).length ||
          (expandEffects(fx, { phase: 'onSuperEvolve' }) ?? []).length),
    );
  } catch {
    yes = false; // 卡面数据脏就当作没有，不能让一次评估抛错
  }
  EVO_EFFECT_MEMO.set(k, yes);
  return yes;
}

/**
 * 场面估值。
 *
 * 导出给 `search.js` 复用：威胁推演必须和单步评分用**同一套**单位定价，
 * 否则「打出一张 3/3 得 6 分」和「被吃掉一张 3/3 亏 6 分」会不同量纲，
 * 前瞻项就会盖掉或压不住单步项——那是最难归因的一类错误。
 */
export function boardValue(board, opts) {
  const W = weightsOf(opts);
  const K = keywordsOf(opts);
  return board.reduce(
    (s, m) => s + ((m.attack ?? 0) * W.atkWeight + (m.health ?? 0) * W.hpWeight) + grantsValue(m.grants, K),
    0,
  );
}

/**
 * 局面势能 Φ(s)：只看「现在这个局面值多少钱」，与「这一步做了什么」无关。
 *
 * 与 `scoreAction` 的分工：那个是**差分**（打完这一步，局面净变化多少），
 * 必须同时握住 before 和 after；本函数是**积分**，只要一个状态，因此可以在
 * 任意多步模拟之后复用——rollout 的收尾评估必须是它，不可能是 scoreAction。
 *
 * 量纲与 `scoreAction` 一致（同一张 `VALUE` 表，同一套单位定价），所以两者
 * 可以直接相加、相减、比较大小，不会出现「前瞻项盖掉单步项」那类归因困难。
 *
 * 没有常数项（比如起始血量）——比较两个局面时它们相消，写进来只是噪声。
 *
 * 手牌项默认**关闭**（`opts.handWeight = 0`）：Φ 的历史口径是「只看场面与血量」，
 * 所有既有基线（A0~A6、69.1% 那条）都建立在那个口径上，不能静默改掉默认行为。
 * 开启后计入 `+ handValue(me.hand) * handWeight`：
 *
 *   - 手牌是**我方**资产，真实状态里完全可见；浅模拟里它会随「打出」而减少，
 *     所以这一项能表达「打出这张牌 = 用掉一张未来资源」，也就是 Φ 原来缺的
 *     那层权衡——rollout 一路「不肯收手」正因为它看不见手牌在掉。
 *   - 对方手牌**内容不可见**（投影里只有 handCount），所以绝不给对手加这一项。
 *     加进去就是把隐藏信息塞进评估函数，那是另一种作弊。
 *
 * 量纲提示：一张 3 费 2/2 的 `handCardValue` ≈ 3.9，打出去落地成 3/3 得
 * `boardValue` 6.0。所以 `handWeight` 就是「手牌的机会成本」的折算率，取值
 * 超过 ~1.5 会让策略变成「宁可不打牌」，扫参时别从大值起步。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {{handWeight?: number}} [opts]
 * @returns {number} 越大对我越好；±VALUE.lethal 表示已经分出胜负
 */
export function positionValue(state, opts = {}) {
  const W = weightsOf(opts);
  const me = state?.me ?? {};
  const opp = state?.opponent ?? {};
  const oppHp = Number(opp.health ?? 0);
  const myHp = Number(me.health ?? 0);
  if (oppHp <= 0) return W.lethal;
  if (myHp <= 0) return -W.lethal;
  // 只算活着的随从。真实状态里不会有 0 血随从，所以这一层过滤在真实局面上是
  // no-op；但浅模拟**不结算破坏**（见 legality.js applyActionLocally 的说明），
  // 多步模拟之后会残留 0 血随从——不过滤的话它们仍按攻击力计价，把「已经被
  // 换掉的场面」估成「还在场上」。
  const alive = (board) => (Array.isArray(board) ? board.filter((u) => (u?.health ?? 0) > 0) : []);
  // ⚠️ 我方血量项的符号：默认 -1 是历史口径（`- myHp * selfDamage`，即「HP 越高 Φ 越低」）。
  // 这与 `selfDamage: 1.0` 的常量语义（正值）冲突，实测证据见 logs/tmp_endturn_diag.txt：
  // deck63 vs deck0 一局里我方 HP 16→16→13→11→9→7→5→3 被一路打穿，而每个决策点
  // 的 END_TURN 分数是 -42.8→-4.1→30.9→58.7→65.8→69.1→145.0 —— 分数随「我方快死」
  // 单调上升。V 表侧（Φ 的 `w.myHp = myHp * selfDamage`，a[3]=+1.6556）方向是「HP 高
  // 更好」，两处相反，抬升 leaf 值的是 V、被拉低的是 positionValue。
  // `opts.myHpGain = true` 把这一项翻成 `+ myHp * selfDamage` 做对照实验；
  // 默认 -1 ⇒ 不传时逐位不变。
  const hpSign = opts.myHpGain === true || Number(opts.myHpGain) === 1 ? 1 : -1;
  // 前期打脸折价：`earlyFaceUntil` 回合（含）之前，把 faceDamage 乘上 `earlyFaceScale`。
  // 默认 earlyFaceUntil=0 ⇒ 整段短路，faceW 恒等于 faceDamage，所有既有基线逐位不变。
  //
  // 为什么需要独立一项：deck 64（愚者增幅）的制胜手段是「愚者把对手生命值上限-2」
  // 再靠 655 疾驰/明月花斩杀，前期抢血属于**超额伤害**——满血 20 已被打掉 3 之后，
  // 愚者把上限压到 18 时 `health = min(17, 18)` 仍停在 17，那 -2 一点都没兑现
  // （见 core/damage.js 的 leaderMaxHealth 分支）。而 faceDamage 是全期权重，
  // 下调它会连带削弱斩杀回合的打脸价值，所以只能在「前 N 回合」打折。
  //
  // 注意这一项只改 positionValue（leaf 值），不改 L585 那处单步增量：
  // 单步增量是 `heur` 对手与 A0 口径，动了会污染对照臂。
  const turnNow = Number(state?.turn ?? state?.turnNumber ?? 0) || 0;
  const earlyUntil = Number(W.earlyFaceUntil ?? 0) || 0;
  let faceW = earlyUntil > 0 && turnNow > 0 && turnNow <= earlyUntil
    ? W.faceDamage * (Number(W.earlyFaceScale ?? 1) || 0)
    : W.faceDamage;
  // 「抢够就收手」的血量地板：对手血量 ≤ `faceFloorAt` 时，把 faceDamage 再乘
  // `faceFloorScale`（默认 0 ⇒ 剩余血量完全不值钱）。
  //
  // 用户口径（证据皇家）：「没有减费，靠场面和回血拖到 10 回合，前期只用抢 5」。
  // 这条不是折扣，而是**目标函数的阶段性切换**：前 5 点血靠早中期随从抢，剩下 15 点
  // 交给 T10 的武皇（超进化 3 次攻击）+ 塞扎尔收。既然收尾由大牌负责，那么为了让对手
  // 从 5 掉到 4 而多换掉一个随从、或为多打 1 点脸而放弃解场，都是亏的 —— 而这种亏
  // 在 `faceDamage` 是线性权重时无法表达（1 点脸伤恒等于 1 点脸伤）。
  //
  // 与 `earlyFaceUntil` 的区别：那条按**回合**打折，这条按**对手剩余血量**打折，
  // 两者可独立启用。默认 faceFloorAt=0 ⇒ 整段短路，既有基线逐位不变。
  // 注意这里只改 positionValue（leaf 值），不改 L585 的单步增量，与 earlyFace 同口径。
  const floorAt = Number(W.faceFloorAt ?? 0) || 0;
  if (floorAt > 0) {
    const floorScale = Number(W.faceFloorScale ?? 1);
    if (Number.isFinite(floorScale) && oppHp > 0 && oppHp <= floorAt) faceW *= floorScale;
  }
  // 敌方小随从容忍（oppTolerate*，默认全 0 ⇒ oppCounted 就是 oppAlive，逐位不变）。
  // 只在叶值（positionValue）上生效，不动 scoreAction 的单步增量——与 earlyFace /
  // faceFloor 同一条纪律：改了单步增量会污染「A0 对手」那套对照口径。
  const oppAlive = alive(opp.board);
  let oppCounted = oppAlive;
  {
    const tolPre = Number(opts.oppTolerateAtk ?? W.oppTolerateAtk ?? 0) || 0;
    const tolPost = Number(opts.oppTolerateAtkAfter ?? W.oppTolerateAtkAfter ?? 0) || 0;
    const tolCnt = Number(opts.oppTolerateCountAfter ?? W.oppTolerateCountAfter ?? 0) || 0;
    if (tolPre > 0 || tolPost > 0 || tolCnt > 0) {
      const evoFirst = Number(W.oppEvolveTurnFirst ?? 5) || 5;
      const evoSecond = Number(W.oppEvolveTurnSecond ?? 4) || 4;
      const evoTurn = state?.mySeat === 'second' ? evoSecond : evoFirst;
      const afterEvolve = turnNow > 0 && turnNow >= evoTurn;
      if (afterEvolve && tolCnt > 0 && oppAlive.length <= tolCnt) {
        // 「只留 1 只怪也可以」：数量已经在容忍范围内，整片不计威胁。
        oppCounted = [];
      } else {
        const thr = afterEvolve ? tolPost : tolPre;
        if (thr > 0) {
          oppCounted = oppAlive.filter((u) => (Number(u?.attack ?? u?.atk) || 0) > thr);
        }
      }
    }
  }
  let base =
    boardValue(alive(me.board), opts) * W.unitWeight -
    boardValue(oppCounted, opts) * W.unitWeight * W.oppUnitDiscount -
    oppHp * faceW +
    hpSign * myHp * W.selfDamage;
  // 护符堆叠（土之印）：默认 sigilWeight=0 ⇒ 这一段整个跳过，热路径上没有额外开销，
  // 也不会改变任何一个既有基线的数值。只有带 stack 字段的护符计入，普通护符为 0。
  const sigilW = Number(W.sigilWeight ?? 0) || 0;
  if (sigilW !== 0) {
    const sigilsOf = (p) => {
      const list = Array.isArray(p?.amulets) ? p.amulets : [];
      let s = 0;
      for (const u of list) s += Math.max(0, Number(u?.stack) || 0);
      return s;
    };
    base += (sigilsOf(me) - sigilsOf(opp) * W.oppUnitDiscount) * sigilW;
  }
  // 纹章计价（emblemWeight，默认 0 ⇒ 整段跳过）。动机与口径见 VALUE.emblemWeight 注释。
  // 只认「有吟唱时限」的纹章：永续纹章（无 countdown）不在这里计价，否则会把
  // 「已经到手的常驻效果」重复计入每一帧。
  const emblemW = Number(W.emblemWeight ?? 0) || 0;
  if (emblemW !== 0) {
    const ticksOf = (p) => {
      const list = Array.isArray(p?.emblems) ? p.emblems : [];
      let s = 0;
      for (const e of list) {
        const cd = Number(e?.countdown ?? e?.remaining ?? 0);
        if (Number.isFinite(cd) && cd > 0) s += cd;
      }
      return s;
    };
    base += (ticksOf(me) - ticksOf(opp) * W.oppUnitDiscount) * emblemW;
  }
  // 【证据】护符计价（evidenceWeight，默认 0 ⇒ 整段跳过）。口径见 VALUE.evidenceWeight。
  // 只数 tribe 含「证据」的护符：就是『神域的物证』这一族 token。普通护符不计。
  const evidW = Number(opts.evidenceWeight ?? W.evidenceWeight ?? 0) || 0;
  if (evidW !== 0) {
    const evidenceOf = (p) => {
      const list = Array.isArray(p?.amulets) ? p.amulets : [];
      let s = 0;
      for (const u of list) {
        const tr = u?.tribe;
        const hit = Array.isArray(tr)
          ? tr.some((x) => String(x ?? '').includes('证据'))
          : String(tr ?? '').includes('证据');
        // 证据护符合并成一个栏位、层数记在 stack：按层计价，否则「证据×3」与「证据×1」
        // 等价，叠起来的那两层在评分里等于不存在。
        if (hit) s += Math.max(1, Number(u?.stack) || 1);
      }
      return s;
    };
    base += (evidenceOf(me) - evidenceOf(opp) * W.oppUnitDiscount) * evidW;
  }
  // 【协作_N】计价（collabWeight，默认 0 ⇒ 整段跳过）。口径见 VALUE.collabWeight。
  // cap 默认 20：门槛之上不再加分，免得为了计数而无限铺场。
  // 注意这是「本局累计登场数」，与场面无关——所以它给的是**打过就算**的额外奖励，
  // 正好对上一套靠低费从者铺场冲门槛的卡组。
  const collabW = Number(opts.collabWeight ?? W.collabWeight ?? 0) || 0;
  if (collabW !== 0) {
    const cap = Number(W.collabCap ?? 20) || 20;
    const collabOf = (p) => Math.min(cap, Math.max(0, Number(p?.counters?.collab) || 0));
    base += (collabOf(me) - collabOf(opp) * W.oppUnitDiscount) * collabW;
  }
  // 主战者生命值上限损失：默认 oppMaxHpWeight=0 ⇒ 整段跳过，热路径无额外开销，
  // 也不改变任何一个既有基线的数值（只有显式配了这个键的卡组才生效）。
  // 基准取 opts.leaderHealth，缺省 20（ruleset.leaderHealth 的默认口径）。
  const maxHpW = Number(W.oppMaxHpWeight ?? 0) || 0;
  if (maxHpW !== 0) {
    const baseMax = Number(opts?.leaderHealth ?? 20) || 20;
    const oppMaxNow = Number(opp.maxHealth ?? baseMax) || baseMax;
    const myMaxNow = Number(me.maxHealth ?? baseMax) || baseMax;
    const oppLoss = Math.max(0, baseMax - oppMaxNow);
    const myLoss = Math.max(0, baseMax - myMaxNow);
    // 对手上限被打下去是收益，我方上限被打下去是损失（用 oppUnitDiscount 做对称折扣，
    // 与随从一侧「对方单位按折扣计价」的既有口径一致）。
    base += (oppLoss - myLoss * W.oppUnitDiscount) * maxHpW;
  }
  // 【已进化】计价。三个键默认全 0 ⇒ 整段跳过，热路径上没有额外开销。
  //
  // 位置的讲究：必须加在 `base`（场面势能）里、而不是 `scoreAction` 的差分里。
  // 差分只看得见「这一步把某只随从标成 evolved」，而 rollout 的叶节点用的是
  // 这个函数 —— 只有落在这里，「进化后的局面比不进化值钱多少」才会真正进入
  // 候选比较，也才能解释“尽量进化”这个诉求。
  const evoW = Number(W.evolvedUnitWeight ?? 0) || 0;
  const superEvoW = Number(W.superEvolvedUnitWeight ?? 0) || 0;
  const evoEffW = Number(W.evolveEffectWeight ?? 0) || 0;
  if (evoW !== 0 || superEvoW !== 0 || evoEffW !== 0) {
    for (const u of alive(me.board)) {
      if (!u.evolved) continue;
      base += evoW;
      if (u.superEvolved) base += superEvoW;
      if (evoEffW !== 0 && hasEvolveEffect(u.cardId)) base += evoEffW;
    }
  }
  // 旁路而不是乘 0：这个函数在真实对局里每步都要进，多算一遍 Σ 手牌是白花的。
  const handWeight = Number(opts?.handWeight ?? W.handWeight ?? 0) || 0;
  // 两条路互斥：开了 `boostEffectWeight` 就用「按效果兑现」口径，否则走历史的计数器口径。
  let boost = Number(opts?.boostEffectWeight ?? 0) !== 0
    ? boostEffectHandValue(me.hand, state, opts)
    : boostHandValue(me.hand, opts);
  // 「增幅留牌折价」：敌方场上每 1 点攻击力，就把增幅留牌的价值按 1/(1+k·敌场攻) 打折。
  // 默认 k=0 ⇒ 整段跳过，任何一个既有基线的数值都不变。
  //
  // 为什么要动这一项（logs/tmp_idle_diag.txt，deck63 vs deck0，逐维拆解）：
  // 收手（END_TURN）胜出的**全部** Φ 差都来自 `6:w.boost` 这一维——
  // 决策点 #2/#3/#4 的 ΔΦ(收手−出牌) = +4.0 / +10.0 / +72.5，其余 31 维的 ΔΦ 恒为 0，
  // 而学到的 V 在该维系数 a[6]=0（训练认为它无预测力）⇒ 这个偏好纯粹来自手写先验。
  //
  // 【更正】早前把这一项读成「手牌张数 × 全局增幅值」是错的：dump 手牌 counters
  // 全量（logs/tmp_idle_diag2.txt）显示引擎**只给带【魔力增幅时】的卡打计数**，
  // 其余卡是 `{}`（审讯/诺茵华薇儿/琪可/魔女炼金炉全为 `{}`），所以 Σ 本来就只
  // 累加有收益的卡，且与手牌张数无关。真问题是无上限 —— 见 boostCountOf 的注释。
  //
  // 全局加权扫描（4×120 vs heur）显示留牌本身是对的：
  // boostWeight 0→73.38 / 0.25→77.29 / 0.5→81.67 / 1.0→83.38（单调向上）。
  // 折价这条路已实测无效，**不要启用**：0.2→76.77 / 0.5→75.53（均低于 81.67）。
  const boostThreatWeight = Number(opts?.boostThreatWeight ?? 0) || 0;
  if (boostThreatWeight !== 0 && boost !== 0) {
    const foeAlive = alive(opp.board);
    let foeAtk = 0;
    for (let k = 0; k < foeAlive.length; k += 1) {
      foeAtk += Number(foeAlive[k]?.atk ?? foeAlive[k]?.attack ?? 0) || 0;
    }
    if (foeAtk > 0) boost /= 1 + boostThreatWeight * foeAtk;
  }
  const v = handWeight === 0 ? base : base + handValue(me.hand, opts) * handWeight;
  return v + boost;
}

/** 一张手牌的粗估值，用来给融合材料定价。量纲与 boardValue 对齐。 */
function handCardValue(c, opts) {
  if (!c) return 0;
  const W = weightsOf(opts);
  return (
    (c.cost ?? 0) * 0.5 + (c.attack ?? 0) * W.atkWeight * 0.6 + (c.health ?? 0) * W.hpWeight * 0.6
  );
}

/**
 * 手牌总估值：Σ 单张粗估值。
 *
 * 导出是因为 `rollout.js` 的内层打分也可以挂同一项（`innerHandWeight`）——
 * 叶节点认为手牌值钱、内层却认为可以随便打光，两个尺度不一致时 rollout 会
 * 自我矛盾。要一起调就得用同一杆秤。
 */
export function handValue(hand, opts) {
  if (!Array.isArray(hand)) return 0;
  let s = 0;
  for (const c of hand) s += handCardValue(c, opts);
  return s;
}

/**
 * 0/1 背包：在费用上限 `cap` 内，用一组手牌能凑出的最大 `handCardValue` 总和。
 *
 * 为什么需要它：透支 PP（`ruleset.extraPp`）这类「使能器」动作，价值**不在它自己
 * 做了什么**（零场面变化），而在「多这 1 点，本回合能打出的牌组合变好了多少」。
 * 老口径只扫「有没有一张牌正好差 1 费」，漏掉了组合：后手 t4 资源 4/4、手上
 * 安娜提玛(4 费)+任意 1 费牌时，`cost > res` 对 4 费那张为假、对 1 费那张也为假
 * ⇒ 一张都不入选 ⇒ 透支得 0 分 ⇒ 任何正分动作都会压过它，于是永远打不出
 * 「安娜提玛 + 1 费牌」这两动。背包口径下：cap=4 只能选安娜提玛，cap=5 能选
 * 安娜提玛 + 1 费牌，差额就是那第 5 点的真实价值。
 *
 * 手牌通常 ≤ 10 张、cap ≤ 12，DP 是常数级开销，不必做剪枝。
 */
function bestPlayableValue(hand, cap, opts) {
  const limit = Math.max(0, Math.trunc(cap));
  if (!Array.isArray(hand) || !hand.length || limit <= 0) return 0;
  const dp = new Float64Array(limit + 1);
  for (const c of hand) {
    const cost = Math.max(0, Math.trunc(Number(c?.cost) || 0));
    if (cost > limit) continue;
    const v = handCardValue(c, opts);
    if (!(v > 0)) continue;
    for (let r = limit; r >= cost; r -= 1) {
      const cand = dp[r - cost] + v;
      if (cand > dp[r]) dp[r] = cand;
    }
  }
  let best = 0;
  for (let r = 0; r <= limit; r += 1) if (dp[r] > best) best = dp[r];
  return best;
}

/**
 * 透支 1 点 PP 的**组合**增量价值：`cap = res+1` 与 `cap = res` 的最优可打出手牌
 * 价值之差。返回 ≤ 0 时按 0 处理（透不过就不要透支）。
 *
 * 这是 `scoreAction` 里 `USE_EXTRA_PP` 分支用的口径。老口径（只找「正好差 1 费的
 * 单张」）是本口径的一个特例，所以它不会被削弱，只是补上了组合那一块。
 */
function extraPpComboGain(hand, res, opts) {
  const a = bestPlayableValue(hand, res, opts);
  const b = bestPlayableValue(hand, res + 1, opts);
  return Math.max(0, b - a);
}

/**
 * 一张手牌上【魔力增幅】的**有效**次数（按卡面封顶）。
 *
 * 引擎里 `counters.spellboost` **只会出现在带【魔力增幅时】的卡上**——
 * 实测（logs/tmp_idle_diag2.txt，deck63 手牌 counters 全量 dump）：
 *   其乐融融的团聚 {} / 钢铁的小憩 {spellboost:8} / 审讯 {} / 诺茵华薇儿 {}
 * 所以 Σ 天然只累加有收益的卡，不存在「手牌张数 × 全局计数」这种乘法。
 *
 * 真正的问题是**无上限**：卡面收益其实都有封顶，多出来的增幅一分不值。
 *   - 10833310 钢铁的小憩：X≥5 就全额回 2 血 + 返 2 费 ⇒ 封顶 5
 *   - 10534120 明越花·阿罗：每点增幅 −1 费，10 费减到 0 即封顶 ⇒ 封顶 10
 *   - 10131320 暴风破：X = 2+增幅次数，伤害型无显式阈值 ⇒ 软上限 `opts.boostXCap`（默认 8）
 * 旧实现按 Σ counters 线性计价，于是决策点 #4 两张 104 次的钢铁 + 81 次的暴风破
 * 被估成 289 次（× 0.5 = 144.5 分），实际有效值只有 5+5+8 = 18 次。
 */
export function boostCountOf(card, opts) {
  const n = Number(card?.counters?.spellboost ?? card?.counters?.['魔力增幅'] ?? 0) || 0;
  if (n <= 0) return 0;
  if (opts?.boostLinear) return n; // 回退：旧的无封顶 Σ counters 口径
  const cap = boostCapOf(card, opts);
  if (cap <= 0) return 0;
  if (n <= cap) return n;
  // 超过封顶的部分按 `boostCapDecay` 打折。**默认 1 = 不打折 = 历史口径 bit-identical**。
  // 折价扫描（4×120 vs heur，logs/tmp_bench_cap_*.txt）单调变差：
  // decay 1→81.67（基线自检）/ 0.5→77.90 / 0.25→71.67 / 0（硬封顶）→59.24。
  // 也就是说「超过卡面阈值后的增幅」在这套牌的实战里仍然有正价值（多半是
  // 「手上还握着高计数牌」这件事本身代表打牌量/资源运转），**不要往下调**。
  const decay = Math.max(0, Number(opts?.boostCapDecay ?? 1) || 0);
  return cap + (n - cap) * decay;
}

/**
 * 单张卡的增幅收益封顶（0 = 无收益/不该计价的卡）。
 * 只看卡面 effects，与 `counters` 无关，因此可安全用于任意手牌对象。
 */
export function boostCapOf(card, opts) {
  const eff = effectsOf(card);
  if (!eff) return 0;
  // 1) 减费型（明越花）：每点增幅 −1 费，减到 0 费之后再攒没有任何用处。
  if (Array.isArray(eff.cost) && eff.cost.some((e) => e?.counter === 'spellboost')) {
    const base = Number(card?.originalCost ?? card?.cost ?? 0) || 0;
    return base > 0 ? base : 0;
  }
  // 2) X 型：卡面写了「若X为N或以上 / 若为M或以上」就是阈值型（如钢铁的小憩 N=5，坦忒拉&拉缇卡 N=10/20），取最大阈值封顶。
  if (eff.x?.per?.counter === 'spellboost') {
    const txt = String(card?.text ?? '');
    if (/X为\d+或以上/.test(txt)) {
      let maxTh = 0;
      for (const m of txt.matchAll(/(?:X)?为(\d+)或以上/g)) {
        const val = Number(m[1]) || 0;
        if (val > maxTh) maxTh = val;
      }
      if (maxTh > 0) return maxTh;
    }
    // 伤害型（暴风破）：没有阈值，只能按「常见随从血量」给个软上限。
    return Math.max(0, Number(opts?.boostXCap ?? 8) || 0);
  }
  return 0;
}

/**
 * 【魔力增幅】按**卡面效果实时兑现能力**定价，取代「计数器次数 × 单价」。
 *
 * 为什么换：`boostHandValue` 把「手里攥着高计数牌」本身当收益，于是同一个计数器
 * 无论那笔收益此刻能否兑现都在加分。三种增幅牌其实完全不同：
 *
 *   1) 减费型（10534120 明越花：`【魔力增幅时】费用-1`）
 *      收益 = 已经省掉的 PP，封顶于原始费用。**越接近 0 费越值钱**，攒满后不再涨。
 *      兑现条件：无（随时可出）⇒ 持有即有价值。
 *   2) 伤害型（10131320 暴风破：`X起始为2，X为2+增幅次数，对一个随从造成X点伤害`）
 *      收益 = **此刻能击杀的那只随从的价值**。对手空场、或场上随从血量都 > X 时，
 *      这笔伤害一点都兑现不了 ⇒ 价值 0。
 *      这正是「这种卡牌要解场才有效果，不能看它值钱就拿在手里」：
 *      手里 10 增幅的暴风破对面空场时不加分，于是「打出去换场面」不会被硬压住。
 *   3) 资源型（10833310 钢铁的小憩：`X≥5 时回复2点生命+2点能量点`，另有抽2）
 *      抽牌与回血回费都**随时能兑现、且封顶于 5**。既然什么时候打都不亏，
 *      把它留在手里就不产生任何额外收益 ⇒ 持有价值 0。
 *      （打出去的收益由动作层的 rollout 兑现：手牌+2、PP+2、HP+2 都是状态变化。）
 *
 * 返回值量纲与 `boardValue` 对齐。默认 `boostEffectWeight = 0` ⇒ 不启用本路径。
 */
export function boostEffectValue(card, state, opts) {
  const eff = effectsOf(card);
  if (!eff) return 0;
  const n = Number(card?.counters?.spellboost ?? card?.counters?.['魔力增幅'] ?? 0) || 0;
  if (n <= 0) return 0;
  // 1) 减费型：省下的 PP 是真收益。封顶于原始费用（减到 0 费后再攒没有用处）。
  if (Array.isArray(eff.cost) && eff.cost.some((e) => e?.counter === 'spellboost')) {
    const base = Number(card?.originalCost ?? card?.cost ?? 0) || 0;
    if (base <= 0) return 0;
    return Math.min(n, base) * (Number(opts?.boostEffectPpValue ?? 0.5) || 0);
  }
  if (eff.x?.per?.counter !== 'spellboost') return 0;
  const x = (Number(eff.x.base ?? 0) || 0) + n;
  // 2) 伤害型：只按「现在打出去能杀掉谁」计价，杀不掉就是 0。
  if (/造成X点伤害/.test(String(card?.text ?? ''))) {
    const foe = Array.isArray(state?.opponent?.board) ? state.opponent.board : [];
    let best = 0;
    for (const u of foe) {
      const hp = Number(u?.health ?? u?.life ?? 0) || 0;
      if (hp <= 0 || hp > x) continue;
      const one = boardValue([u], opts);
      if (one > best) best = one;
    }
    return best;
  }
  // 3) 资源型：随时可兑现且已封顶 ⇒ 留牌不加分。
  return 0;
}

/** 手牌 Σ `boostEffectValue`，乘单价 `opts.boostEffectWeight`。默认关 ⇒ 返回 0。 */
export function boostEffectHandValue(hand, state, opts) {
  const unit = Number(opts?.boostEffectWeight ?? 0) || 0;
  if (unit === 0 || !Array.isArray(hand)) return 0;
  let sum = 0;
  for (const c of hand) sum += boostEffectValue(c, state, opts);
  return sum * unit;
}

/**
 * 手牌上【魔力增幅】的有效总价（`VALUE.boostWeight` 单价 × Σ 有效次数）。
 *
 * 存在的理由是 `handValue` 看不见它：`handCardValue` 只算 cost/atk/health，而
 * 【魔力增幅】是每张手牌各自的 `counters.spellboost`。所以「打一张法术、攒一次
 * 增幅」在任何评估里都是**净亏**（手牌少一张、PP 少一点、场面不变），代价是
 * 靠法术攒增幅的卡组会系统性拒牌。实测：巫师 6 套里 4 套 A4 形态 20~41%，而
 * 同一套牌在 A0 形态全部 51~53%（A0 只看单步 delta，不评估手牌总量，所以没机会
 * 犯这个错）；其中两套 A0 配 tuned 表能到 69.6% / 64.5%。
 *
 * 它与 `handWeight` 是**两件事**，刻意解耦：
 *   - `handWeight` 给整叠手牌定价 ⇒ 越高越不肯出牌，正是病因的放大器；
 *   - 本项只给「增幅有效次数」定价 ⇒ 出牌换来的增幅有正收益，攒到封顶后不再加分。
 * 所以修复只需要开 `boostWeight`，`handWeight` 保持 0。
 *
 * 默认 `boostWeight = 0` ⇒ 恒返回 0 ⇒ 全部既有基线 bit-identical。
 */export function boostHandValue(hand, opts) {
  const W = weightsOf(opts);
  const unit = Number(W.boostWeight ?? 0) || 0;
  if (unit === 0 || !Array.isArray(hand)) return 0;
  if (opts?.boostDedup === true) {
    // 同名卡去重：实际只会打出其中 1 张，两张都攒到 104 次并没有双倍收益。
    // 这是「留牌过重」更温和的修法（对比 boostCapDecay 的硬封顶）。
    const best = new Map();
    for (const c of hand) {
      const k = String(c?.cardId ?? c?.name ?? '?');
      const v = boostCountOf(c, opts);
      const cur = best.get(k);
      if (cur === undefined || v > cur) best.set(k, v);
    }
    let sum = 0;
    for (const v of best.values()) sum += v;
    return sum * unit;
  }
  let sum = 0;
  for (const c of hand) sum += boostCountOf(c, opts);
  return sum * unit;
}

/** 单步评分。越大越好。 */
export function scoreAction(state, action, next, opts) {
  const W = weightsOf(opts);
  // 斩杀直接返回
  if (next.opponent.health <= 0) return W.lethal;
  // 自杀式操作重罚
  if (next.me.health <= 0) return -W.lethal;

  const myBefore = boardValue(state.me.board, opts);
  const myAfter = boardValue(next.me.board, opts);
  const oppBefore = boardValue(state.opponent.board, opts);
  const oppAfter = boardValue(next.opponent.board, opts);

  let s = 0;
  s += (myAfter - myBefore) * W.unitWeight;
  s -= (oppAfter - oppBefore) * W.unitWeight * W.oppUnitDiscount;
  s += (state.opponent.health - next.opponent.health) * W.faceDamage;
  s -= (state.me.health - next.me.health) * W.selfDamage;

  // 【进化回合前的「攻击力交换净值」】
  //
  // 用户口径（連撃妖 deck 130）：「特指进化回合前，2攻能打脸 +2分，如果换敌方2攻怪，平，
  // 换1攻怪，-1，如果换不掉自杀，-2。同理31换11也是-2。」
  //
  // 这五条其实是同一个公式：**净收益 = 敌方损失攻击力 − 我方损失攻击力**
  // （打脸时敌方的损失按我方攻击力计）：
  //     2攻打脸        → 2 − 0 = +2
  //     2攻换2攻怪     → 2 − 2 =  0
  //     2攻换1攻怪     → 1 − 2 = −1
  //     2攻打不死反被杀 → 0 − 2 = −2
  //     3/1 换 1/1     → 1 − 3 = −2
  //
  // 为什么需要独立一项：`boardValue` 把攻击力和血量一起折进「单位价值」，于是
  // 「用 2/3 换掉对方 1/1」只掉一点生命值，看起来接近免费；但进化回合前真正稀缺的
  // 是**能打脸的攻击力**，血量只是耐久。血量维度的差分看不见这个不对称。
  //
  // 只在**进化回合前**生效：进化后双方都有突进/进化点，换场面的价值结构变了，
  // 沿用同一把尺子会把「进化后该解的场」判成亏。
  // 回合判定与 `positionValue` 的 `oppTolerate*` 同一口径（`mySeat` + ruleset 默认 5/4）。
  // 默认 earlyAtkTradeWeight = 0 ⇒ 整段短路，所有既有基线逐位不变。
  // 双读（`W.x ?? opts.x`）与 `positionValue` 的 `oppTolerate*` 同一套模式：
  //   · `W` = `opts.weights ?? VALUE`，bench 的 weights 类旋钮走这条；
  //   · 顶层键在 `ensembleValue` 的多表分支会被丢弃，但 `rolloutTo` 的内部 greedy
  //     （rollout.js L316）拿的是**同一个 opts**，顶层在这条路径上不会被覆盖。
  // 两条都读 ⇒ 不管调用方从哪一侧注入都能生效。
  const atkTradeW = Number(W.earlyAtkTradeWeight ?? opts?.earlyAtkTradeWeight ?? 0) || 0;
  if (atkTradeW !== 0 && action.type === 'ATTACK') {
    const evoFirstAt = Number(W.oppEvolveTurnFirst ?? 5) || 5;
    const evoSecondAt = Number(W.oppEvolveTurnSecond ?? 4) || 4;
    const evoTurnAt = state?.mySeat === 'second' ? evoSecondAt : evoFirstAt;
    const turnAt = Number(state?.turn ?? state?.turnNumber ?? 0) || 0;
    if (turnAt > 0 && turnAt < evoTurnAt) {
      // 只算活着的随从：浅模拟不结算破坏，残留的 0 血单位不该继续计攻击力
      // （与 `positionValue` 的 `alive` 过滤同一理由）。
      const atkSum = (b) => (Array.isArray(b) ? b : [])
        .filter((u) => (u?.health ?? 0) > 0)
        .reduce((acc, u) => acc + (Number(u?.attack ?? u?.atk) || 0), 0);
      // 「投入」= **攻击者自身的攻击力**，不是「我方损失掉的攻击力」。
      // 早期版本扣的是后者（只在攻击者阵亡时非零），于是「我方存活换怪」与
      // 「打脸」同分（都是 oppLost − 0），权重 1/8/20 给出逐位相同的胜率——
      // 因为绝大多数换怪我方不死。用户的 -1 是**资源效率**口径：
      // 用 2 点攻击力去消灭 1 点攻击力就是亏 1，与攻击者是否存活无关。
      const attackerAtk = Number(
        state.me?.board?.[action.attackerIndex]?.attack
        ?? state.me?.board?.[action.attackerIndex]?.atk
        ?? 0,
      ) || 0;
      let gain;
      const attacker = state.me?.board?.[action.attackerIndex];
      // 与 legality.js L45 的 has() 同一判据：grants 与 tempGrants 一视同仁，
      // 否则「本回合授予的突进/守护」会被漏判。
      const hasG = (u, g) => (Array.isArray(u?.grants) && u.grants.includes(g))
        || (Array.isArray(u?.tempGrants) && u.tempGrants.includes(g));
      if (action.targetKind === 'LEADER') {
        // 打脸：兑现的是英雄实际掉的血，投入记为 0（随从留在场上，不是消耗品）。
        gain = (Number(state.opponent?.health) || 0) - (Number(next.opponent?.health) || 0);
      } else {
        // 「投入」= 攻击力的**机会成本**，只在「本可以打脸」时才等于攻击力。
        // 两种情况打不了脸，此时换怪是唯一出路、机会成本为 0（换到就是赚）：
        //   1. 突进（rush 但无 canHitLeader）——与 legality.canHitLeader L295-301 同一判据。
        //      用户口径：2 攻突进撞 2/2 或 1/1 都是**赚**，不是「打平/亏 1」。
        //   2. 对方有【守护】且攻击者无 ignoreGuard —— 与 legality L822 的 leaderIsOpen 同源。
        //      根本没有打脸这个选项，把「本该打脸」记成成本会系统性劝阻解场。
        const oppAlive = (Array.isArray(state.opponent?.board) ? state.opponent.board : [])
          .filter((u) => (u?.health ?? 0) > 0);
        const guarded = oppAlive.some((u) => hasG(u, 'guard'));
        // 卡面禁令（states.attackPolicyOf 的 leader 维）：cannotHitLeader / cannotAttack 标记。
        // 这类随从同样没有「打脸」这个选项，机会成本也是 0。
        const policy = attackPolicyOf(attacker);
        const faceForbidden = policy ? policy.leader === false : false;
        const cannotHitFace = faceForbidden
          || (hasG(attacker, 'rush') && !hasG(attacker, 'canHitLeader'))
          || (guarded && !hasG(attacker, 'ignoreGuard'));
        const opportunityCost = cannotHitFace ? 0 : attackerAtk;
        // 多个小怪啃一个大怪：每步只看「这一步消灭了多少攻击力」，合计等于
        // 「总投入 − 总收益」，所以 5 个 1/1 啃死 5/5 是 −1×4 +4 = 净 0，语义自洽。
        // 中间步骤为负是**真实**的：单看那一步确实还没兑现，靠 rollout 前瞻补齐。
        gain = atkSum(state.opponent?.board) - atkSum(next.opponent?.board) - opportunityCost;
      }
      s += gain * atkTradeW;
    }
  }

  // 主战者生命值上限差：与 positionValue 里的同名项同一口径（默认 0 ⇒ 逐位不变）。
  // 为什么单步差分必须自己算一遍：positionValue 只在 rollout 的叶节点被调用，
  // 纯 heuristic 臂（以及所有单步诊断）只看 scoreAction —— 少了这一项，
  // 「复活愚者让对手上限再 -2」在单步评分里价值恰好为 0。
  // 实测（deck64 vs deck10，传承的意志三个模式同分对比）：m0=1.90 m1=0.10 m2=3.10，
  // m1 明明在削上限却垫底，复活线因此整条瘫痪。
  const maxHpDeltaW = Number(W.oppMaxHpWeight ?? 0) || 0;
  if (maxHpDeltaW !== 0) {
    const oppCapDrop = (Number(state.opponent?.maxHealth ?? 0) || 0)
      - (Number(next.opponent?.maxHealth ?? 0) || 0);
    const myCapDrop = (Number(state.me?.maxHealth ?? 0) || 0)
      - (Number(next.me?.maxHealth ?? 0) || 0);
    s += (oppCapDrop - myCapDrop * W.oppUnitDiscount) * maxHpDeltaW;
  }

  // 资源效率：鼓励把资源用干净，但价值很低，只作为同分时的倾向
  if (action.type === 'PLAY_CARD' || action.type === 'EVOLVE') {
    s += (state.me.resource - next.me.resource) * 0.05;
  }

  // 【融合】：模拟已经算了即时效果（赛菲的召唤实验体落在场上），这里补两项它算不到的：
  //   1. 材料机会成本——材料从手牌进墓地，那张牌的潜在价值没体现在场面差分里
  //   2. 印记潜力——「若已与本卡牌【融合】」/「X 为融合种类」的收益到打出时才兑现
  // 逐张材料枚举后必须逐张定价，否则引擎会随手融掉最有价值的那张手牌。
  if (action.type === 'FUSION') {
    const mat = state.me.hand[action.materialIndex];
    const fus = effectsOf(state.me.hand[action.handIndex])?.fusion;
    s -= handCardValue(mat, opts) * W.fusionMatCost;
    // counts（X=融合种类）是线性收益，boost（若已融合）是一次性开关，先按同价计入。
    if (fus?.boost || fus?.counts) s += W.fusionMarkGain;
    if (next.me.board.length > state.me.board.length) s += 0.5; // 融合当回合就铺了场，优先
  }

  // 【启动】：模拟已算效果与自毁代价。额外只惩罚「用掉资源挤掉后面的牌」。
  if (action.type === 'ACTIVATE') {
    s += (state.me.resource - next.me.resource) * 0.05;
    const act = effectsOf(state.me.amulets?.[action.amuletIndex] ?? state.me.board[action.attackerIndex])?.activate;
    // 有自毁又没抽到效果的空壳启动会被模拟判成净亏，这里稍微抬一点回来：
    // 「本来就要送掉的护符换成一张牌」在节奏上是赚的，模拟看不见这点。
    if (act?.selfDestroy) s += 0.4;
  }

  // 进化点是不可再生资源，用了本身不亏，而且带来即时数值增益
  if (action.type === 'EVOLVE') {
    const a = state.me.board[action.attackerIndex];
    const gain = action.mode === 'super' ? W.superGain : W.evolveGain;
    // 两种进化都给突进，所以「进化后当回合能攻击」是必然的，不再是区分项。
    // 值不值得要看能不能马上换到东西：突进不能打主战者，对方空场时这次进化当回合无事可做。
    const atkAfter = (a?.attack ?? 0) + (action.mode === 'super' ? 3 : 2);
    const oppBoard = state.opponent?.board ?? [];
    const canKill = oppBoard.some((d) => (d.health ?? 0) <= atkAfter);
    const impactful = canKill ? 1 : oppBoard.length > 0 ? 0.7 : 0.35;
    s += gain * impactful;
  }

  // 后攻补偿「透支 PP」：动作本身零场面变化，价值全部来自「多这 1 点，
  // 手上就有牌打得出来了」。所以按「正好差 1 费」的最贵手牌定价；
  // 一张都不差 1 费就返回 0 —— 教师不该仅仅因为「有个免费动作」就去点它，
  // 否则真实对局里那 728 次「启用又退还」会被教成「见一次点一次」。
  if (action.type === 'USE_EXTRA_PP') {
    const res = Number(state.me.resource) || 0;
    let best = 0;
    for (const c of state.me.hand ?? []) {
      const cost = Number(c.cost) || 0;
      if (cost > res && cost <= res + 1) best = Math.max(best, handCardValue(c, opts));
    }
    // 组合口径：透支的价值是「本回合能打出的牌组合变好了多少」，而不是
    // 「有没有一张牌正好差 1 费」。后者漏掉「4 费安娜提玛 + 1 费牌」这类两动，
    // 而这类两动恰恰是连击妖把连击堆到 3 的唯一手段（安娜提玛入场曲还让连击 +1）。
    // `opts.extraPpComboValue = 0` 可退回逐位不变的老行为。
    const comboOn = opts?.extraPpComboValue !== 0 && opts?.extraPpComboValue !== false;
    if (comboOn) {
      best = Math.max(best, extraPpComboGain(state.me.hand ?? [], res, opts));
    }
    s += best * W.extraPpDiscount;
    return s;
  }

  return s;
}

/**
 * 目标短语。指定了目标就把目标写进摘要，否则同一张卡打「对手 1/1」和打
 * 「自己 5/5」两行会长得一模一样，看的人（或模型）无从区分。
 *
 * 目标可能落在对面，也可能落在自己场上（「选择自己战场上的 1 张卡」），
 * 所以必须如实写出是哪一边：同一句「指向第 1 个」，两边完全不同。
 */
function aimOf(me, opp, action) {
  if (action.targetIndex === undefined) return '';
  const own = action.targetZone === 'own';
  const pool = own ? me.board : opp.board;
  const label = `${own ? '自己' : '对手'}${action.targetIndex + 1}`;
  const d = pool[action.targetIndex];
  return d ? ` 指向 [${label}] ${d.attack}/${d.health}` : ` 指向 [${label}]`;
}

/** 生成一句净效果摘要（本地计算，不让 LLM 自己算）。 */
export function summarize(state, action, next, ruleset) {
  const me = state.me;
  const opp = state.opponent;
  // 资源池的名字由规则集声明（二代是 PP，别的游戏可能是法力/费用/能量）
  const res = ruleset?.resource?.label ?? '资源';

  switch (action.type) {
    case 'PLAY_CARD': {
      const c = me.hand[action.handIndex];
      if (!c) return '打出未知卡牌';
      const body = c.type === 'follower' ? ` ${c.attack}/${c.health}` : '';
      const aim = aimOf(me, opp, action);
      return `${c.name}(${c.cost}费${body}) 打出${aim} → 余 ${next.me.resource} ${res}`;
    }
    case 'ATTACK': {
      const a = me.board[action.attackerIndex];
      if (!a) return '攻击';
      if (action.targetKind === 'LEADER') {
        return `[${action.attackerIndex + 1}] ${a.attack}/${a.health} 打主战者 → 对手血 ${opp.health}→${next.opponent.health}`;
      }
      const d = opp.board[action.targetIndex];
      if (!d) return '攻击单位';
      const still = next.opponent.board.find((x) => x.uid === d.uid);
      return `[${action.attackerIndex + 1}] ${a.attack}/${a.health} 攻击 [对手${action.targetIndex + 1}] ${d.attack}/${d.health} → ${
        still ? `其剩 ${still.health} 血` : '其被破坏'
      }`;
    }
    case 'EVOLVE': {
      const a = me.board[action.attackerIndex];
      if (!a) return '进化';
      const after = next.me.board.find((x) => x.uid === a.uid);
      const label = action.mode === 'super' ? '超进化' : '进化';
      const left = action.mode === 'super' ? next.me.sepRemaining : next.me.epRemaining;
      const leftLabel = action.mode === 'super' ? 'SEP' : 'EP';
      return `[${action.attackerIndex + 1}] ${a.name} ${a.attack}/${a.health} ${label} → ${
        after ? `${after.attack}/${after.health}` : '?'
      } (${leftLabel} 剩 ${left}, 余 ${next.me.resource} ${res})`;
    }
    case 'FUSION': {
      const target = me.hand[action.handIndex];
      const mat = me.hand[action.materialIndex];
      if (!target) return '融合';
      const fus = effectsOf(target)?.fusion;
      const after = next.me.hand.find((c) => c.cardId === target.cardId && c.name === target.name);
      const mark = after ? `已融合 ${after.fused ?? 0} 种` : '';
      const spawned = next.me.board.length - me.board.length;
      const tail = [mark, spawned > 0 ? `铺 ${spawned} 个` : '', `余 ${next.me.resource} ${res}`]
        .filter(Boolean)
        .join(', ');
      return `${target.name} ← 融掉 [手牌${action.materialIndex + 1}] ${mat?.name ?? '?'}(${mat?.cost ?? '?'}费${
        fus?.cost ? `, 付${fus.cost}${res}` : ''
      }) ${tail}`;
    }
    case 'ACTIVATE': {
      const idx = action.amuletIndex ?? action.attackerIndex;
      const u = me.amulets?.[idx] ?? me.board[idx];
      if (!u) return '启动';
      const act = effectsOf(u)?.activate;
      const gone = !(next.me.amulets ?? []).some((x) => x.uid === u.uid);
      // 启动也可能是「选择 1 个随从」，摘要同样要写出指向谁。
      const aim = aimOf(me, opp, action);
      return `[护符${idx + 1}] ${u.name} 启动${act?.cost ? `(${act.cost}${res})` : '(免费)'}${aim} → ${
        gone ? '自身被破坏' : '留在场上'
      }, 余 ${next.me.resource} ${res}`;
    }
    case 'END_TURN':
      return '结束回合';
    default:
      return String(action.type);
  }
}

/**
 * 语义去重：手牌里有两张一模一样的卡时，枚举会产生两个语义等价的候选。
 * 给 LLM 看两行完全相同的内容既浪费 token 又降低信噪比。
 *
 * ⚠️ 去重键必须带目标索引：加入「这张伤害法术打谁」之后，同一张卡的不同目标
 *    是**不同**的合法选项，只按 cardId 去重会把它们全删掉，只剩一个。
 *
 * ⚠️ 同理必须带 modeIndex：一张【模式】卡的两个分支是**不同**的打法，只按
 *    cardId 去重会让第 2..N 个分支凭空消失——枚举层产出 3 个分支，到这里只剩 1 个，
 *    而且消失的是评分更低的那几个，从日志上完全看不出来。
 *
 * ⚠️ 键里还要带爆能强化位：同一张卡在「够爆能」和「不够爆能」两种 PP 下效果不同，
 *    但它们不可能同时合法（爆能是强制的），所以进不了同一个候选表，这里只作保险。
 */
function dedupeBySemantics(state, actions) {
  const seen = new Set();
  return actions.filter((a) => {
    if (a.type !== 'PLAY_CARD') return true;
    const c = state.me.hand[a.handIndex];
    // 取值区也进键：`x1` 在对手区和自己区指的不是同一张卡，不区分就会把其中一条
    // 静默删掉（而删掉的往往是评分更低的那条，日志上完全看不出来）。
    const zone = a.targetZone && a.targetZone !== 'foe' ? a.targetZone : '';
    // 多选【模式】把整组选择写进键：只留 modeIndex 时「选(1,2)」与「选(1,3)」会撞键，
    // 其中一组被静默删掉（而删掉的往往是评分更高的那条）。
    const modeTag = Array.isArray(a.modeIndexes) && a.modeIndexes.length > 0
      ? a.modeIndexes.join('+')
      : (a.modeIndex ?? '-');
    // 打出模式（激奏/结晶）必须进键：同一张手牌的「普通打出」与「激奏打出」
    // 是两条完全不同的动作，只差 playMode 一个字段。不进键的话后一条会被
    // 当成重复静默删掉，而删掉的往往是评分更高的那条，日志上完全看不出来。
    const playTag = a.playMode ?? 'n';
    const key = `PLAY:${c?.cardId ?? '?'}:${zone}${a.targetIndex ?? '-'}:m${modeTag}:e${a.enhance ? 1 : 0}:p${playTag}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 枚举 → 评分 → 排序 → 编号 → 截断。
 * 返回的 candidates 可直接交给 observe/render 和 llm-decider。
 *
 * @param {import('../core/types.js').GameState} state
 * @param {object} ruleset 动作类型与进化门槛由它声明
 * @returns {Array<{id: string, action: Object, score: number, summary: string}>}
 */
export function buildCandidates(state, ruleset, limit = config.maxCandidates) {
  if (!ruleset) throw new Error('buildCandidates 需要 ruleset：动作类型由规则集声明');

  const actions = dedupeBySemantics(state, enumerateActions(state, ruleset));

  const scored = actions.map((action) => {
    // 本地浅模拟只为算摘要和打分，不用于判断合法性
    let next;
    try {
      next = applyActionLocally(state, action, ruleset);
    } catch {
      next = state; // 模拟失败不致命，退化为零分候选
    }
    return {
      action,
      score: scoreAction(state, action, next),
      summary: summarize(state, action, next, ruleset),
    };
  });

  scored.sort((a, b) => b.score - a.score);

  const top = scored.slice(0, limit);

  // END_TURN 必须始终在候选里，否则 LLM 可能无法收手。
  // 取 ruleset 声明的 alwaysLegal 动作名，而不是硬编码。
  const endType =
    Object.entries(ruleset.raw.actionTypes ?? {}).find(([k, v]) => !k.startsWith('_') && v.alwaysLegal)?.[0] ??
    'END_TURN';
  if (!top.some((c) => c.action.type === endType)) {
    const end = scored.find((c) => c.action.type === endType);
    if (end) top[top.length - 1] = end;
  }

  return top.map((c, i) => ({ ...c, id: `A${i + 1}` }));
}
