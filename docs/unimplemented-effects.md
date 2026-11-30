# 卡牌效果未实现清单与实现方案

> 只覆盖**卡牌效果**层面（提取 / 结算 / 双引擎同步 / 测试）。
> 不含引擎性能、评分权重、RL 相关的内容——那些在 `docs/performance.md` 与评分线里另说。
>
> 本文所有数字由 `logs\_probe_mech.mjs` 实测产出，复现命令：
> `node logs\_probe_mech.mjs`（只读 `data/cards/sv-cards.json`，不写任何文件）。
> 判定口径是**结构存在性**（effects 里有没有对应阶段 / 计数器 / gate），
> 不是「卡面文字里有没有这个词」——后者会把 `【爆能强化】` 这类已支持项误报成缺。

---

## 0. 先分清三种「未实现」

混淆这三种是本项目最容易走偏的地方，逐条方案必须先归位：

| 类型 | 定义 | 判据 | 危害 |
|---|---|---|---|
| **A 无结构** | 引擎里**没有**承载它的数据结构与结算入口 | 全文搜不到阶段名 / op 名 | 这类卡等于白板，评分会系统性低估整条卡组 |
| **B 有结构、提取没铺到** | core 已能结算，但提取器没产出 op | effects 里该阶段缺失 | 单卡强度错，但不会造出不存在的收益 |
| **C 有结构、语义被降级** | 能跑，但用的是近似规则 | 代码里有 `_limit` / `简化` / `降级` 注释 | 偏差方向已知（多为低估），但会掩盖真实强度 |

本清单按 A/B/C 分组，每组内按**天梯出现权重 × 缺口比例**排序。

---

## 1. 总览

### 1.1 触发时点（卡面声明了该时点 → effects 里有无对应阶段）

| 机制 | 声明张数 | 缺 | 类型 | 现状说明 |
|---|---:|---:|---|---|
| 入场曲 | 395 | 99 | B | core 已支持（`onPlay`）；缺口多为纯关键词卡与未识别条件句 |
| 进化时（`evoText` 正文） | 180 | 101 | B | `onEvolve` 已有 78 张；101 张里含大量「仅 +2/+2 与突进」的规则内置文本 |
| 超进化时（`<sev>` 专用文本） | 95 | 49 | B | `onSuperEvolve` 已有 46 张。按 `keywords['超进化时']` 统计则是声明 94 / 缺 40，两个口径都不为 0 |
| 谢幕曲 | 84 | 14 | B | `lastWords` 已有 70 张，是覆盖最好的一项 |
| 启动 | 44 | 28 | B | `activate.onActivate` 已有 16 张；剩余 28 张含护符「土之印」起始动作 |
| 攻击时 | 13 | 3 | B | `onAttack` 已有 10 张 |
| 交战时 | 5 | **0** | ✅ 已实现 | `effects.onClash` 独立时点，双引擎对称结算（先攻方后守方、只在随从对随从）；验收 `logs\_probe_clash.mjs` 14/14 |
| 魔力增幅时 | 19 | — | **不做** | 触发时点按需求**不做**；魔力增幅的**数值**消费见 §2.2（那里才是真缺口） |
| ~~**瞬念召唤**~~ | 2 | **0** | ✅ 已实现 | `effects.transcend` + `effects.onTranscend`，结算在 `adapter/mock-game.js` 的 `resolveTranscend`：`ownTurnStart` 在 `beginTurn` 尾部、`ownTurnEnd` 在 `resolveTurnEnd` 的 (a2)。两个时点各 1 张：`10404110 圣德芬`（进化 6 次）、`10904110 泽勒尔`（原始费用覆盖 1~8）。验收 smoke `[46]` |

> 另：`onTurnEnd`（回合结束时）已提取 22 张并已结算；该词不在卡库 `keywords` 里，故不在上表。
> 每项「缺」都是**上界**：含「纯关键词说明」「规则内置文本（+2/+2 与突进）」的卡也在分母里，
> 真正可解的量见各节的分层办法。

### 1.2 条件 / 资源关键词（gate 是否被结构表达）

| 机制 | 声明张数 | 缺 | 类型 | 承载方式 |
|---|---:|---:|---|---|
| 爆能强化 | 53 | 0 | — | `effects.enhance.onPlay`，已全通 |
| 模式 | 48 | 6 | B | `modes` / `pickedFrom`，已通 42 张 |
| 亡者召还 | 12 | 1 | B | `op:'undeadReturn'`（`mock-game.js` L500 起已结算） |
| 连击 | 32 | 18 | B | `counter:'combo'`（`ruleset.counters.combo`） |
| 协作 | 6 | **0** | ✅ 已实现 | `counter:'collab'`（`ruleset.counters.collab`，打出随从时 +1）；6 张全通，验收 `logs\_probe_collab.mjs` |
| 觉醒 | 17 | 6 | B | `gate.src:'maxPp'`（判 PP 上限，非计数器） |
| 融合 | 12 | 5 | B | `effects.fusion` |
| 土之秘术 | 19 | **0** | ✅ 已实现 | 消耗型门槛 `gate:{src:'earthSigil', keyword:'土之印', min, consume:true}`，扣的是护符上的 `stack`；19 张全通，验收 smoke `[43]` + `logs\_probe_earthrite_evolver.mjs`（28 项）、`logs\_probe_cat_trick.mjs`（23 项）。门槛判定统一走 `gateSatisfied`（见 §4.7），付过的账记在 `ctx.spent` 里 |
| 唤灵 | 9 | **0** | ✅ 已实现 | 消耗型门槛 `gate:{src:'counter', key:'shadow', min, consume:true}`，扣 `counters.shadow`；9 张全通，验收 smoke `[44]` + `logs\_probe_handcost.mjs`（16 项） |
| 随机发动 N 个 | 1 | **0** | ✅ 已实现 | `effects.<phase>.randomPick{count, gate, modes}` → `core/randompick.js` 的 `resolveRandomPickOps`：同组同签名只抽一次、记在 `ctx.pickBook`，非选中分支整支丢弃；无 rng 时确定性取前 N 个分支 |
| ~~奥义 / 解放奥义~~ | 10 / 10 | **0 / 0** | ✅ 已实现 | `gate:{src:'ougi', min}`，判据 = `counters.evolved + counters.ougiSlot`（奥义槽由 `10471120` 这类卡自己加）。门槛 **10 / 15**；同一张卡两段都用时靠 `range:{all:[{min:10},{min:15,negate:true}]}` 分层，**不能**只写 `negate`——那样 10 以下也会触发。17 张全通，验收 `logs\_probe_ougi_cards.mjs`（47 项） |
| **土之印** | 2 | **2** | **A** | 护符的「土之印」标记位（`makeUnit` 无此字段） |

### 1.3 语义降级（C 类，能跑但不真实）

| 机制 | 影响面 | 降级方式 | 偏差方向 |
|---|---|---|---|
| ~~魔力增幅~~ | 全部巫师卡 | **已实现**：计数挂在每张带增幅字段的手牌上（`inc.to='hand'`），「使所有手牌发动 N 次增幅」逐张 +N；玩家级 `counters.spellboost` 已废弃 | — |
| 伤害「选择 N 个」 | 数十张 | 降级为「打血量最少的 N 个」 | 偏弱，不会虚高 |
| 光环 `aura` | `effects.aura` 只提取到 1 张 | `makeUnit` 构造时不查场上光环源 | 完全失效 |
| ~~纹章（emblem）~~ | 全部 63 个 | **已实现纹章区**（`src/core/emblem.js`）：玩家级持久区、上限 5、**不占场地格**、同名不叠（IGNORE）、`countdown:null` 为永久、归零走【谢幕曲】；回合时点 `onTurnStart`/`onTurnEnd`/`onOpponentTurnEnd` 已接入（`settleTimingPhase`），结构化 `effects` 覆盖 **63/63**（`logs\_audit_emblem_gaps.mjs` 反推核对 0 缺口）。数据 63/63 正文，`extractor` 已对 **63/63** 张卡 emit `emblemGain`（含 `to: foe/both` 5 张）；曾卡在引擎门槛上的 2 张已全部打通（【瞬念召唤】`10404110`、「牌组无重复卡」`10974110`），见 §4.1 | — |
| ~~分配伤害~~ | 全部已提取 | **已实现**：`distribute` 标记 + `distributeDamage()`，逐点按登场顺序结算，见 §4.5 | — |
| 目标筛选 | 3 套次 | 不能按「攻最高的」「费用最低的」挑目标 | 低估 |
| 手牌操作 | 12 套次 | 变身 / 复制 / 返回牌组 未做（奥义槽已实现：`10471120` 的 `counter:{name:'ougiSlot'}`） | 低估 |

---

## 2. A 类：需要新增结构（优先做，收益最高）

### 2.1 【交战时】 ✅ 已实现（P2）

落地形态（与原方案有两处不同，值得记下来）：

- 数据：`effects.onClash`，与 `onPlay` 同构。
- **两桶拆分**：卡面里「交战时」和「攻击时」是**两个不同时点**，不能合并成 `onAttack`。提取器对 `<indent=1>【交战时】` 段单独切桶，`onAttack` 只留攻击宣告那一刻的效果。
- 结算顺序（双引擎一致）：**【攻击时】→【交战时】→ 战斗伤害**。交战时只在随从对随从时发动（打主战者不发动），双方各自用**自己**当 `self` 展开，攻方先、守方后。
- **前置条件**：交战时的伤害先落地；任一方因此离场时，**整场战斗伤害不再结算**（但攻击次数照常消耗）。这条用 fixture 钉在 `logs\_probe_clash.mjs`（14/14）。
- 打主战者不算交战：`attackLeader:true` 时不进 `onClash` 分支。

### 2.2 魔力增幅的**数值**（【魔力增幅】X）

**口径（已定）**：不做【魔力增幅时】**触发时点**（那是逐张手牌的计数，引擎做不到，硬做会凭空虚增伤害）；要保证的是**数值**——卡面的 `【魔力增幅】X` 是这张卡的 X 随增幅次数增长，减费、伤害、回复都吃这个值。

**现状**

- 减费：`effectiveCost` 已支持（`cost - spellboost` 一类写法）。
- 伤害/回复的 `X`：走 `X_SPECS` + `resolveValue`。已有 `{ ref:'spellboost' }` 与 `{ base, per }` 两种形态，`DAMAGE_X_RULES` 覆盖常见句式。
- 缺口一：`resolveValue` 遇到 `{ base, per }` 时需要先取 `base` 再吃 `per`（`spec.base` 早退分支，已核对 `dynamic.js` 未实现）。
- 缺口二：`findXSpec` 认不出「X起始为N。【魔力增幅时】使本卡牌的X+N。」这种**两句话组成一个 X 定义**的写法。
- 缺口三：`10232310 混沌赤焰` 的分配伤害**已可结算**（见 §4.5），只剩缺口二那两句话的 X 定义没认出来。

**为什么不升级为逐卡计数**：需要 `HandCard` 增 `boostCount`、`forkSide` 深拷贝、`effectiveCost` 改读单卡、抽牌继承增幅数。改动面横跨抽牌/费用/展开三层，而收益是「少数几张卡的伤害差 1–2 点」——先用 `logs` 统计偏差量级，有数据再决定。

### 2.3 【瞬念召唤】（2 / 2 张已实现）

**现状**：两个时点都已实现（用户口径：满足条件直接召唤到场上）。

- 数据：`effects.transcend = { from:'deck', timing, cond, returnToHand }`；被召唤时的能力单独存 `effects.onTranscend`（与 `onPlay` 隔离，否则从手牌打出会白送一次）。`onTranscend` **可以为空**——泽勒尔被瞬念召唤时没有任何额外能力，空着才是对的。
- 时点：`timing: 'ownTurnStart'` 的走 `beginTurn` 尾部（抽牌之后），`'ownTurnEnd'` 的走 `resolveTurnEnd` 的 (a2)。两种写法是同一机制的两个触发点，不是两条实现。
- 结算：`adapter/mock-game.js` 的 `resolveTranscend`。命中则从牌库取出该卡 → `makeUnit(..., canActNow=false, player=null)`（不触发入场曲）→ 进 `board` → 记 `TRANSCEND` 事件 → 单独跑 `onTranscend` 结算 → 最后才执行 `returnToHand`。
- 条件两种句式，都落在 `core/dynamic.js` 的 `gatePasses`：`{src:'counter', key:'evolved', min}`（「自己的随从的进化次数为 N 次或以上」）与 `{src:'costCoverage', from, to}`（「原始费用包含 1 到 8 所有数值」）。后者判的是**本局用过的原始费用是否逐值覆盖**，由 `counters.costUsed` 位掩码承载（打出时按 `card.originalCost ?? card.cost` 置位，游戏级累计，不随回合清零）。
- 三条护栏（写进函数头注释）：① 场面已满就**不发动**，否则这张卡被静默从牌库丢掉；② `onTranscend` 不借 `onPlay`；③ `returnToHand` 在结算**之后**，否则这张卡来不及结算自己的能力。
- 纪律：牌库是隐藏信息 ⇒ 只在**对局内部**结算，对外只记「瞬念召唤发动」，不泄露牌库顺序。
- 双引擎：`core/legality.js` 的浅模拟**有意不做**瞬念召唤——它没有「回合开始」阶段（不抽牌、不涨费），硬塞进 `END_TURN` 会让发动时点提前一轮。已在 `END_TURN` 末尾写明原因。
- 验收：`logs\_probe_transcend_live.mjs`（负向 2 项 + 正向 5 项全过）、`logs\_probe_zel_end.mjs`（回合结束时的负向 / 正向 / 无条件三分支）、`test\smoke.js` `[33]` + `[46]`。

---

## 3. B 类：core 已支持，把提取铺满

这一类的共同套路（**每一项都照这个顺序做**）：

1. 跑 `node logs\_probe_mech.mjs` 拿到缺口名单；
2. 抽 5 张缺卡，把 `rawSkillText` 打出来看**具体是哪句话没被识别**（不外乎：未识别的条件前缀、未识别的动词、纯关键词卡）；
3. 只在 `GATE_MARKS`（L248）/ `COND_MARKS`（L262）/ 对应 `*_RULES` 表里**加词**，不改 `splitByGate`（L328）的切分逻辑；
4. `--write` 前先备份 `sv-cards.json`，写后 diff 证明 0 回归；
5. `node test\smoke.js` 必须回到 **270 通过 / 0 失败**（当前基线，只增不减）；
6. 重跑 `_probe_mech.mjs` 确认数字下降。

### 3.1 入场曲残留 101 张
- 先分类（**别一律当缺口**）：纯关键词卡（只有【守护】【突进】等标记）、条件句未识别、动词未识别。
- 预期结果：真正可解的约 20–30 张，其余属于「条件句解析不了」这个已知天花板（`mock-game.js` 头部 L26 已声明）。
- 工作量：半天，收益分散但**每张都是对手卡组里的常见卡**。

### 3.2 进化时 180 张（已挂 165，剩 15）/ 超进化时 95 张（已挂 95，剩 0）

> **当前实测（2026-10-27，批次 B1/B2/G1 之后）**：`node logs\_probe_mech.mjs` 报
> 「有进化正文 180 张，其中无 `onEvolve` **15** 张」「`<sev>` 95 张，其中无 `onSuperEvolve` **0** 张」。
> 下面这段是当时的原始记录（147 / 70 / 33 / 25），保留以对照演化过程，**不要当现状引用**。
> 另注：本节按 `evoText` 判「有没有挂键」，`docs/text-gaps.md` 按卡面有没有「【进化时】」判，
> 两者口径不同（当前分别是 15 与 17），差异来自「正文型但卡面不写时点词」的那两张。

- 现状（当时）：`evoText` 非空 **180** 张，`onEvolve` 已挂 **147**（42 指针型 + 105 正文型）；卡面含 `<sev>` 的 **95** 张，`onSuperEvolve` 已挂 **70**（61 原有 + 本轮 9）。剩余 33 / 25 张都是**缺 op 或需新筛选**，属 C4–C6 账，不是漏铺（见 §4.9 / §4.10）。
- 关键区分：`evoText` 里「+2/+2 并获得【突进】」是 `ruleset.evolve` 内置，**不是效果**，不能算缺。
- 做法：脚本先把 `evoText` 去掉 `+N/+N`、`获得【…】` 等规则模板后看**剩余文本**是否为空；非空的才进缺口名单。
- 提取：`<ev>` / `<sev>` 之间的片段走与 `onPlay` 相同的 `*_RULES`（`expandEffects` 已支持 `onSuperEvolve` 的 `replayOnPlay` 指针复用）。
- 双引擎：`mock-game.js` 的 EVOLVE 分支必须调用 `expandEffects(..., {phase:'onEvolve'})`，`legality.js` 的 `applyActionLocally` EVOLVE 分支对称；`bumpCounters(...,'EVOLVE')` 两侧都要打。
- 工作量：1 天（含分类脚本）。

### 3.3 启动 28 张
- 28 张里大部分是**护符启动**（`amuletIndex` 路径）与带条件的启动。
- 先查 `onActivate === null` 是真没提取到，还是提取到了但 op 词表不认（`expandEffects` 会静默丢掉不认识的 op —— 这是最容易漏的地方，建议临时给 `expandEffects` 加一个 `DEBUG_UNKNOWN_OP` 开关打印被丢掉的 op 名）。
- 工作量：半天。

### 3.4 谢幕曲 14 张 / 攻击时 3 张 / 模式 6 张 / 融合 5 张 / 连击 18 张 / 觉醒 6 张
- 同一套路；谢幕曲与攻击时体量小，可顺手做掉。
- 连击 18 张里要先确认是「gate 没挂上」还是「卡本身只有连击关键词说明」。
- 工作量：合计约 1 天。

---

## 4. C 类：语义升级（改动大，收益要先量化）

### 4.1 纹章（emblem）— 14 套次 —— **已闭环（数据 + 区域 + 回合时点）**
**为什么难**：纹章是**玩家级持久区**，`sv-cards.json` 里没有纹章对象。
**数据现状（63/63，缺正文 0）**：纹章正文来自官网 CardList API 的 `data.specific_effect_card_info`，**id 恒为授予卡 id + 2**，`specific_effect_type: 1`；`【吟唱_N】` 前缀给出倒计数，无前缀即**永久**（`countdown: null`，不是「未知」）。结果落在 `data/emblems.json`：**63 个纹章**全部有授予卡与正文，其中 **38 个有倒计数、25 个永久**。
**效果落地（36/63 = 57.1%）**：已写出结构化 `effects` 的有 36 个，按结算时点分布 `onTurnStart` 6 / `onTurnEnd` 17 / 其他（含 `onPlay` 即时类）15。**正文写得出、`effects` 写不出的那 27 个不是漏了，是引擎还没有能承载它的 op**（`resurrect`、【纹章数】当 X、随机 1/3、被拆随从的谢幕曲等），按「宁漏算不虚高」留空。
**规则裁定（用户给定）**：① 护符**占用场地**，与随从共享 5 个上限；② 纹章区是**独立的 5 格玩家级区域**，纹章**不占场地**；③ 纹章**不一定有倒计数**，永久纹章永不消灭；④ 叠加规则为「不会获得第二个」⇒ `stacking: 'IGNORE'`。
**方案（已实现）**：① 数据就绪；② `PlayerState` 增 `emblems: []`（上限 5）；③ 纹章在生成时 push，结算时遍历；④ `forkSide` 深拷贝 `emblems`（**漏了会出现跨模拟污染**，这是最容易踩的坑）；⑤ `emblemGain` op 接入 `applyDamageOps` 分派链；⑥ `countdown === null` 走「永不结算倒计数」分支，不按 0 处理；⑦ **回合时点**：`settleTimingPhase(g, ctx, ruleset, side, phase)` 统一结算 `onTurnStart`（在 `beginTurn` 更新资源/纹章倒计数**之后**）与 `onTurnEnd`，`expandEffects` 的 phase 白名单显式列入 `onTurnStart`——**漏了这一支就会静默掉进 `onPlay ?? null` 兜底**，与 `onTranscend` 当年踩的是同一个坑；⑧ 「若本回合未攻击」需要 `attackedThisTurn`，由攻击分支置位、`beginTurn` 清零，并作为公开信息透出到投影。
**残留（不影响已实现部分）**：焦灰/灼热两条「主战者回复时每回合 1 次」的二次触发缺一个**回复监听时点**；「使自己的『X』的倒计数 ±N」「破坏自己的『X』」「使所有纹章消失」三类改倒计数的子句尚无 op。


### 4.2 奥义 / 解放奥义 — 各 10 张 — ✅ 已实现
**规则口径**：奥义 = **自己回合数 + 该卡在手牌中时的进化次数**（主动/被动都算）；门槛 **奥义 10 / 解放奥义 15**，够 15 时两段同时成立。
**落地方式**：`dynamic.js` 的 `gatePasses` 新增 `src:'ougi'`，判据 = `counters.evolved + counters.ougiSlot`（`ougiSlot` 由「使自己的奥义槽+N」这类卡牌效果写入，见 `10471120`）。**没有**把 `ougiSlot` 并进 `counters.evolved`：`evolved` 还被「本次对战中自己的进化次数为 N 次以上」的条件句与【瞬念召唤】的 `cond` 直接读，并进去会让它们一并虚高。门槛值 10 / 15 写死在提取器 `GATE_MARKS`（全库 17 张卡面都不带数字）。
**已知近似（偏差方向：偏宽松）**：判据用的是**本局进化总次数**，而规则是「回合数 + 该卡在手牌期间的进化次数」。刚上手的奥义牌会因早先的进化而提前满足门槛；靠 `ougiSlot` 抵消也不完整。要精确得上 per-card `ougiInHand`（`handCard` 级计数，每次 EVOLVE 对己方全部手牌 +1）＋ `turn` 基准，属后续优化，不影响当前 17 张的提取与结算正确性。
**两段并存**：同一张卡同时有奥义与解放奥义时用 `range:{all:[{min:10},{min:15,negate:true}]}` 分层取值，**不能**只写 `gate.negate`——只否定 `ougi>=10` 会让 10 以下的场面也满足条件。验收 `logs\_probe_ougi_cards.mjs`（11 段 47 项全绿）。

### 4.3 土之印（2 张）— ✅ 已实现
**落地方式**：不加 `isEarthSigil` 布尔位，改为 `makeUnit` 后 `initEarthSigil(unit, ruleset)` 写入 `stack = 1`，由 `unitHasEarthSigil`（`cardType === 'amulet' && keywords.includes('土之印')`）判定。`stack ≥ 1` 只占 1 格场地，「土之印+N」加的是 `stack` 而不是多铺护符；`consumeEarthSigil` 扣到 0 就把护符移出 `amulets[]`（不跑死亡/【谢幕曲】，已知简化）。三处落场点（`legality` 打出、`mock-game` 打出、`summon` 效果召唤）都已接入。

### 4.4 光环 aura（1 张已提取）
**方案**：`makeUnit` 构造时收集己方 `board + amulets` 里的 `effects.aura` 并非递归展开（只一层，防自引用），产物合并进 `grants`/`atk`/`life`。**必须在 `forkSide` 之外**——光环是派生值，不进 `PlayerState`。
**工作量**：3 小时。风险：中（改 `makeUnit` 会动所有单位的身材，需全量 smoke 对照）。

### 4.5 分配伤害 ✅ 已实现 / 目标筛选（3 套次）/ 手牌操作（13 套次）
- 分配伤害**已完成**（裁定：一个总量为 N 的池，按登场先后顺序逐点结算，前一个随从死亡后余量打到下一个；卡面含主战者时，随从全部结算完的余量才打到主战者）。落地形态：
  - 数据：`damage[].distribute = true`，由提取器 `分配_敌方随从与主战者` / `分配_敌方随从全部`（及 `DAMAGE_X_RULES` 的对应两条）写入，共 10 张卡。
  - 展开：`expandEffects` 把 `distribute` 原样透传给 op，不参与词表校验。
  - 结算：`core/damage.js` 的 `distributeDamage(board, pool, leader)` 逐点 `find(u => u.health > 0)` → `damageUnit(target, 1)`，`enemyAll` 传主战者、`enemyFollowerAll` 不传。
  - 屏障天然正确：逐点结算，屏障只挡第 1 点后碎裂，余下点数继续打同一个随从。
  - 验收：`logs/_probe_dist2.mjs`（22 项全 PASS）。
- **不打折的附带结论**：森绿的恩惠（`10831110`）在对手空场时仍可打出，「所有手牌发动 1 次魔力增幅」照常生效——目标缺失只让伤害那半句不结算，不否决整卡（同 probe 的 6、7 组）。
- 目标筛选：`chosenTarget` 已有插槽（`expandEffects` 的 `chosenTarget`/`chosenZone`），只需给候选枚举加「按 atk 降序 / cost 升序」两种筛选器。
- 手牌操作：`HandCard` 增 `origin`（用于「变身/复制」），`toHand` / `deckAdd` 通道已在（`core/tohand.js`），主要是补 op 词表。
- 工作量：合计 2–3 天。

### 4.6 魔力增幅的手牌级实现
**已完成**（原计划「先不做」被需求推翻）。做法：`ruleset.counters.spellboost.inc = { on:'PLAY_CARD', cardType:'spell', to:'hand' }`，
`dynamic.js` 的 `cardCounterNames()` 逐卡扫 `effects` 里所有 `counter` 字段名，`bumpHandCounters()` 只给**带该字段的手牌** +1；
「使自己的所有手牌发动 N 次魔力增幅」走 `counter` op 的 `to:'hand'` 通道逐张 +N。
读取侧靠 spec 的 `from:'card'`（`resolveValue` 用 `owner` 取计数），`effectiveCost` 天然吃卡级减费。
玩家级 `player.counters.spellboost` **已废弃**，不得再写。

### 4.7 P4 收官时的「4 个能力缺口」——现已全部落地

这四张当初是逐张读过卡面 + 跑过提取器确认的：门槛/句式都已认出来，卡在**引擎没有对应的结算通道**。B 类工作把它们逐一补齐了，现在没有剩余缺口。

| 卡 | 卡面 | 当初卡在哪 | 现在怎么做 | 验收 |
|---|---|---|---|---|
| `10854120 日月的蔷薇·赛蕾丝` | 【唤灵_20】使自己的手牌中所有梦魇·卡牌的费用-2 | 手牌全体减费 op 不存在 | `handCost` op：按 `cls` 过滤手牌、写卡级 `costDelta`，`withOwnHand` 包住整段保证只作用于自己手牌（回归：曾因平行通道静默不生效） | `logs\_probe_handcost.mjs` 16/16 |
| `10432120 荆棘旅途·米蕾耶&莉赛特` | 【土之秘术_2】该随从和本随从进化 | 进化 op 没有「指向前一句产物」的通道 | 召唤 op 内联 `evolve` / `evolveGate` / `alsoSelf`：「该随从」= 刚召唤的衍生物，「本随从」= 被打出的本体，两次进化都进奥义槽 | `logs\_probe_summon_evolve.mjs` 22/22 |
| `10533110 元素支配者` | 自己的巨像·随从进入战场时，【土之秘术_1】使其进化 | 「使其…」的目标词表里没有 entrant | 监听器通道 `sweepWatchers` 把 entrant 作为 `selfUnit` 传进结算段，门槛由 `gateSatisfied` 判、`payConsumeGate` 扣 | `logs\_probe_earthrite_evolver.mjs` 28/28 |
| `10532310 魔猫戏法` | 【土之秘术_2】从以下能力中**随机**发动 2 个能力 | `<ridx>` 随机组整体不提取 | `randomPick`：提取器保留分支，`core/randompick.js` 抽签并丢弃非选中分支 | `logs\_probe_cat_trick.mjs` 23/23 |

**顺带立下的一条硬纪律（门槛记账）**：消耗型门槛（`consume:true`）的「判定」与「扣款」必须分开。

- `gatePasses` 只**判**，`payConsumeGate` 才**扣**，`consumeGateSig` 给出这本账的 key。
- 一段结算里既要判又要扣时，一律用 `gateSatisfied`（= 已付过该 key，或 `gatePasses`），否则会出现「前半段付款把资源扣干 → 后半段回头再判一次、判不成立 → 整句静默失效」这类 bug（`10532310` 实测踩中：召唤段的门槛检查把 3 层土之印扣到 1 层，随后召唤段自己再判一次就不成立了）。
- 同一次出牌的所有分段（伤害 / 召唤 / 检索 / 抽牌 / 牌组）共用**同一本账** `batchSpent(ctx)`，保证整张牌只扣一次。

---

### 4.8 C 类第 1 组的三种「随机 / 多选」形态 —— 已全部落地

「随机 N 个能力」这句话在卡面上有三种完全不同的形状，共 7 套次（康蒂玛 4、启程的退场 2、彷徨于黑暗之兽 1）。三者不能互相顶替，也不能靠一套通道硬套。

| 卡片 | 卡面形状 | 落地方案 | 验收 |
|---|---|---|---|
| `10603110 彷徨于黑暗之兽` | 【入场曲】**随机取 3 个能力**（在 疾驰/毁灭/威慑/虹吸/灵气/屏障 里抽） | 引擎侧本来就支持（`randomPick` + 每支一条 `grant`），缺的只是数据：卡库补 `randomPick{count:3, modes:[6 条]}`。**`keywords` 必须收窄成 `["入场曲"]`**——官方字段列的是卡面出现的全部关键词，`grantsFor` 却按「固有关键词」解释，不收窄等于白送六个关键词 | `logs\_probe_c1a_random_kw.mjs` 22/22 |
| `10852310 启程的退场` | 【模式】**选择 2 个**能力发动（4 支里选 2） | `action.modeIndexes`（整组选择）+ 数据侧 `modeCount:2`。枚举层把 C(4,2)=6 种组合各算一条候选（动作空间 +6）；去重键与展开缓存键都必须带**整组选择**，否则六组撞成一个键、评分最高的五组被静默删掉。引擎**不**替玩家补足短选 | `logs\_probe_c1b_modes2.mjs` 40/40 |
| `10664110 崇高的憎恶·康蒂玛` | 【入场曲】**按死亡名册随机取 2 种**同名护符各 1 张 | 新 op `summonAmuletByRoster` + 新名册 `ctx.destroyedAmulets`（与随从名册分开，`DESTROYED_CAP = 40`）。双维过滤（`costMax` 原始费用上限 + `keyword: 谢幕曲`）→ 按**名去重**成「种」→ 抽 `pickCount` 种 → 落 `amulets` 区、`player=null` 故**不发动入场曲**、与随从共享 5 格 | `logs\_probe_c1c_amulet_roster.mjs` 41/41 |

三条共同的设计裁定：

- **数据的 `--write` 回滚**：`randomPick` / `modeCount` / `summonAmuletByRoster` 都没有提取规则（`10852310` 正文含 `<ridx=`，提取器直接拒收整卡）。这三处是手写，跑提取器 `--write` 前必须补规则，否则静默回退。
- **浅模拟的偏差要写明白**：`legality.js` 不建护符名册，`summonAmuletByRoster` 与 `deckAdd`/`fromDestroyed`/`undeadReturn` 一样是有意的 no-op（当回合无影响）。**不要拿浅模拟验康蒂玛**。
- **康蒂玛还有半句没做**：`<sev>`【超进化时】破坏护符的部分归 C 类第 2 组（进化时正文挂时点）。

---

### 4.9 C 类第 2-A 组：【进化时】正文的两种形状 —— 已落地

`evoText` 非空的卡 **180 张**（`evoText` 只装【进化时】，`<sev>` 只出现在 `text`/`rawSkillText`），原来只有 93 张挂了 `onEvolve`。剩下的不是一种缺口，是**两种形状**，必须分开处理：

| 形状 | 判据 | 张数 | 落地方案 | 验收 |
|---|---|---|---|---|
| **指针型** | 卡面写「【进化时】发动与【入场曲】相同的能力。」 | 42 | 数据只落 `{ replayOnPlay: true }`（**不复制** `onPlay` 正文，避免两处漂移）；`expandEffects` 在 `phase === 'onEvolve' \|\| 'onSuperEvolve'` 时把 `src` 换成 `effects.onPlay` | `_probe_c2_evolve` [1]/[2]/[3a] |
| **正文型** | 「本随从进化时，<效果>。」或「【进化时】<效果>。」 | 54（本轮新增 12，另 42 张原本就有） | 提取器把这两句都归一成【入场曲】再走同一套 op 抽取；`evo !== text` 是防重复的守门条件 | `_probe_c2_evolve` [0]/[3b]/[3c] |

四条设计裁定：

- **两个进化阶段共用一个键**：卡面只写了一次「同入场曲」，拆成 `replayOnPlayOnEvolve` / `replayOnPlayOnSuperEvolve` 只是把一个键复制两份，两个键永远同值。
- **「本随从进化时，」不是「本卡牌进化时，」**：随从用「本随从」，正则两种都收（`本(随从|卡牌)进化时[，,]`）。
- **效果造成的进化不触发它**：`ruleset.evolution.byEffect.triggersAbilities === false`，所以 `selfEvolve` 出来的进化看不到 `onEvolve`。`_probe_c2_evolve` [3e] 拿穆甘（入场曲 selfEvolve + 进化时召唤怨灵）当反例守这条。
- **3 张指针型的入场曲本身是空的**（`10173110`『』卡名字典、`10852120`「所有随从和所有主战者」、`10912120` 复制对手手牌）：`onEvolve` 结构对，但重放的是空的 `onPlay`，效果落空。不是 C2 的账，随组 4/目标词表修。

> **`--write` 教训（已实证）**：`tools/wb/extract-effects.js --write` 会把整库 743 张卡的 `effects` 重新生成，本次实测除 `onEvolve` 之外还抹掉 **35 处**字段——C1 手写的三处（`10603110 randomPick`、`10852310 modes+modeCount`、`10664110 summonAmuletByRoster`，都还没有提取规则）全在其中，靠 `logs\_diag_c2a_diff.mjs` 的结构比对才发现。**增量改数据不得走 `--write`**，必须走「读库 → 深拷贝 → 只加缺的字段 → 写回」的字段合并脚本（`logs\_diag_c2a_merge.mjs`），改完按**解析后的结构**比对（`logs\_diag_c2a_diff.mjs`：张数不变、无 `\r`、roundtrip 一致）。根治办法是补提取规则（第 10 组）。

---

### 4.10 C 类第 2-B 组：【超进化时】的两种形状 —— 已落地（可做的 9 张）

卡面含 `<sev>` 的 **95 张**，原来只有 61 张挂了 `onSuperEvolve`。`<sev>` 段里的正文按「与【进化时】什么关系」分三种形状，**只有前两种能靠现有 op 通道承载**：

| 形状 | 判据（`<sev>` 段内） | 张数 | 落地方案 | 验收 |
|---|---|---|---|---|
| **替换型** | 段首「改为 / 改成 X」，即超进化**顶掉**【进化时】 | 6（本轮做 5） | `onSuperEvolve.replacesOnEvolve = true`，`evolutionPhases()` 只返回 `['onSuperEvolve']` | `_probe_c2b_super` [1]/[3a–3e] |
| **追加型** | 独立一句，两个相位都该跑 | 28（本轮做 4） | 不写标记，`evolutionPhases()` 返回 `['onEvolve','onSuperEvolve']` | `_probe_c2b_super` [1]/[3f–3h] |
| **句首「之后，」** | 显式「之后」串联 | 0 | — | — |

**为什么替换必须逐卡标记，不能做成相位规则**：追加型有 65 张，它们**本来就该两个相位都跑**；一刀切成「超进化只跑 `onSuperEvolve`」会把这 65 张的【进化时】整段吃掉。所以标记落在卡上（`effects.onSuperEvolve.replacesOnEvolve === true`），`replacesOnEvolve: false` 与非对象值一律等同「没写」。

**双引擎同源**：`core/effects.js` 导出 `evolutionPhases(effects, mode)`，`mock-game.js` 的 EVOLVE 分支与 `legality.js` 的 EVOLVE 分支**都调它**，不各写一份 if。

**本轮落地的 9 张**：替换型 5 —— `10002110`（回复 2→4）、`10072120`（召唤 1→2）、`10173120`（破坏 1→2）、`10541110`（5 伤打 1→2 个）、`10644120`（检索 1→3 张天刀深渊）；追加型 4 —— `10162120` / `10274120` / `10654110`（攻击次数 +1/+1/+2）、`10923110`（进化时重放入场曲 + 超进化时 2 张费用改 0 的宝物）。

**剩 25 张不是漏铺，是缺通道**（**当前状态：这 25 张已全部挂上 `onSuperEvolve` 键，`_probe_mech.mjs` 报「缺 0」；此处说的是「有键但通道不足」，口径见 `docs/c-class-gaps.md` 头部**），按归属登记在 `docs/c-class-gaps.md`：纹章倒计数按名定位 `10454120`/`10744120`（C4）；缺部落 `where` 与同名筛选 `10124120`/`10134110`/`10144130`/`10513110`/`10334110`（C5/C6）；动态 X 与 `evolveBoard` 无族群筛选 `10374110`/`10674110`/`10032110`/`10104110`（C6）；`destroy` 的 All 分支不认 `op.where`（`10062110`，改它会影响已上线的卡，故只记账）；其余缺 op 13 张（C4/C5/C6）。

三条实测教训：

- **手牌上限 9 会吞掉 `toHand` 的差异**：7 回合自然抽牌会把 9 张手牌塞满，此时「替换 3 张」和「叠加 4 张」都只能进 3 张，探针会假绿。`_probe_c2b_super` 因此在打牌前先把基数压到 ≤5，并显式断言 `base <= 6`。
- **对手空场时破坏/伤害探针没有判别力**：`destroy` / `damage` 的「替换 2 个 vs 叠加 3 个」只有在对手站着 ≥3 个随从时才分得开。清手牌时若顺手打出法术，可能把对手的场面一起清掉（实测就从 5 个变成 0 个），所以清手牌只在「验证加入手牌」的用例里开。
- **`delta` 是增量不是终值**：`applyAttackTimesOp` 的 `delta` 加在基线 1 上，「攻击 2 次」写 `delta:1`、「攻击 3 次」写 `delta:2`。

---

## 5. 建议排期（按「对决策正确性的影响 / 成本」）

| 顺序 | 事项 | 类型 | 成本 | 理由 |
|---|---|---|---|---|
| ~~1~~ | ~~魔力增幅时（触发时点）~~ **不做** | — | — | 口径改为只做数值 X（§2.2），触发时点按需求废弃 |
| ~~2~~ | ~~交战时~~ **✅ P2 已完成** | A | 0.5 天 | `onClash` 独立时点，5 张全通 |
| ~~—~~ | ~~协作~~ **✅ P3 已完成** | B | 0.5 天 | 6 张全通；顺带落地「临时关键词授予」（`tempGrants` + `until`） |
| ~~1~~ | ~~唤灵 + 土之印 / 土之秘术~~ **✅ P4 已完成** | A | 0.5 天 | 19+9 张：唤灵 8/9、土之秘术 16/19 通；剩 1+3 张卡在引擎侧（§4.7） |
| ~~2~~ | ~~奥义 / 解放奥义（`ougiInHand`）~~ **✅ A 类已完成** | — | 0.5 天 | 17 张全通，验收 `logs\_probe_ougi_cards.mjs`（47 项） |
| ~~2b~~ | ~~P4 遗留的 4 个能力缺口~~ **✅ B 类已完成** | — | 1 天 | 见 §4.7：手牌全体减费 / 召唤即进化 / entrant 进化 / 随机发动 N 个，逐张 probe 全绿 |
| ~~1c~~ | ~~C 类第 1 组：随机 N 个能力 / 模式（三种形态）~~ **✅ 已完成** | C | 2 天 | 见 §4.8：康蒂玛（护符名册）/ 启程的退场（模式选 2）/ 彷徨于黑暗之兽（随机关键词），`_probe_c1a/c1b/c1c` 全绿 |
| ~~2a~~ | ~~C 类第 2-A 组：【进化时】补铺（指针型 + 正文型）~~ **✅ 已完成** | C | 0.5 天 | 见 §4.9：`onEvolve` 93 → **147**（缺口 87 → 33），`_probe_c2_evolve` 52/0 |
| ~~2b~~ | ~~C 类第 2-B 组：【超进化时】补铺（`<sev>` 34 张）~~ **✅ 已完成** | C | 0.4 天 | 见 §4.10：`onSuperEvolve` 61 → **70**（缺口 95 → 25），可做的 9 张全部落地，`_probe_c2b_super` 59/0 |
| 4 | 入场曲残留（先分类） | B | 0.5 天 | 天梯每套卡组都有 |
| 5 | 启动 28 张（先加 DEBUG_UNKNOWN_OP） | B | 0.5 天 | 顺手能捡出其它机制的静默丢 op |
| 6 | 谢幕曲 / 攻击时 / 模式 / 融合 / 连击 / 觉醒 | B | 1 天 | 收尾，风险低 |
| ~~7~~ | ~~瞬念召唤~~ **✅ 已完成** | A | 0.5 天 | 2 张全通：`ownTurnStart`（圣德芬）与 `ownTurnEnd`（泽勒尔）两个时点，后者靠 `counters.costUsed` 位掩码判「原始费用逐值覆盖」 |
| ~~8~~ | ~~纹章（先补数据）~~ **✅ 已完成** | — | ~~2 天~~ | 原估 14 套次 C 类，实际全做：`data/emblems.json` 63 条正文（官网 CardList API，id = 授予卡 id + 2）+ `src/core/emblem.js` 玩家级持久区 + 回合时点接入，`effects` 覆盖 **63/63**。见 §4.1 |
| 9 | 光环 / 目标筛选 / 手牌操作 | C | 2.5 天 | 涉及 `makeUnit` 与目标枚举，风险高（~~分配伤害~~ 已实现） |
| ~~10~~ | ~~手牌级魔力增幅~~ **✅ 已完成** | B | 0.5 天 | 卡级计数器 + `to:'hand'` 通道，见 §4.6 |
| ~~—~~ | ~~协作计入效果召唤 / 瞬念召唤~~ **✅ 已完成** | A | 0.5 天 | 三处落点统一 bump `UNIT_ENTER`，护符不计 |

---

## 6. 每一项都必须过的验收门

1. `node test\smoke.js` → **270 通过 / 0 失败**（当前基线；由此前 247 + 分配伤害 4 条 + 瞬念召唤 + C1 三种随机形态 + C2 进化时·超进化时 + 纹章等后续用例累加而来；任何一项机制落地都要加 ≥3 条用例，总数只增不减）。
1b. 机制专用探针全绿：交战时 `logs\_probe_clash.mjs`、虹吸/毁灭/亡者召还 `logs\_probe_p1.mjs` + `_probe_p1_real.mjs`、协作 `logs\_probe_collab.mjs`、计数器口径 `logs\_probe_cnt.mjs` + `_probe_cnt_real.mjs`、分配伤害 `logs\_probe_dist2.mjs`、C1 三支 `logs\_probe_c1a_random_kw.mjs` / `_probe_c1b_modes2.mjs` / `_probe_c1c_amulet_roster.mjs`、C2-A `logs\_probe_c2_evolve.mjs`、C2-B `logs\_probe_c2b_super.mjs`。唤灵/土之秘术的用例在 smoke `[43]`/`[44]`，分配伤害在 smoke `[45]`（含双引擎对照），瞬念召唤在 smoke `[33]`/`[46]` 与 `logs\_probe_zel_end.mjs`，进化时在 smoke `[17i]`/`[40]`。探针跑的是**手造盘面的逐条断言**，比 smoke 更细；两者都要过；全量扫用 `node logs\_sweep.mjs`（当前 **176** 个探针 / 0 失败）。
2. `node logs\_probe_mech.mjs` → 对应机制的「缺」下降，且**没有别的机制上升**（上升说明提取器改动产生了副作用）。
3. `--write` 前后 diff `sv-cards.json`：只允许「新增 op / 新增阶段 / 修正已知错值」，**不允许**已有 op 的数值或门槛意外变化。每次 `--write` 都要把 diff 逐卡看一遍——P3 那次就因为顺手核对，发现奥义默认门槛写成了 5/10（应为 10/15），影响 7 张卡。
4. 双引擎对照：同一 fixture 分别用 `mock-game.js` 与 `legality.applyActionLocally` 跑，断言「谁吃多少伤害、谁触发什么」完全一致。这是本项目唯一真正的正确性来源。
5. 得分不变性抽查：`node test\bench.js --n 300 --policy heuristic` 的胜率不应因为「补了一个机制」而剧烈波动（剧烈波动通常意味着补错了方向）。
