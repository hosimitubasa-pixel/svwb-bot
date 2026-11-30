# 唤灵 / 土之印·土之秘术 实施方案（排期第 1 项）

> 现状核实日期：本文件写入前用 `_probe_mech.mjs` + 卡库直读复核过，不是凭记忆。
> **状态：已实现并收官（smoke 270/0）**，落地结果与剩余缺口见 §9。

## 0. 一句话结论

**30 张卡当时是「空壳」**：`effects` 里只有一条 `quest` 标注，真实效果一句都没解析出来。这不是「缺个门槛」而是「整段效果静默丢失」——引擎认为这些卡没有入场曲，RL 会系统性低估梦魇/巫师。现已修好：`唤灵_N` / `土之秘术_N` 作为**消耗型门槛**进入 `GATE_MARKS`，与 `奥义`/`协作` 共用同一套分段机制，只在结尾多一步扣款。

```
10153130 瞑地的天宫·穆甘（原文：入场曲 + 唤灵_8：本随从进化 / 进化时召唤怨灵）
        effects: {"quest":[{"kind":"唤灵","need":8,"implemented":false}]}     ← 效果全丢
10133130 理光的天宫·艾德薇诗（原文：入场曲 + 土之秘术_2：本随从进化 / 进化时 4 点伤害 + 回复 2 PP）
        effects: {"quest":[{"kind":"土之秘术","need":2,"implemented":false}]}  ← 效果全丢
```

## 1. 为什么当初被排除，现在为什么能做

`tools/wb/extract-effects.js` L219-224 的注释写得很清楚：

> 只有「读型」门槛能进 gate。消耗型门槛（【唤灵_N】要扣墓地、【土之秘术_N】要破坏护符）用一个布尔的「成不成立」表达不了——**它带副作用**，必须与判定绑在一起提交，否则要么白嫖、要么永久性错账。

这个判断本身是对的。**它缺的只是「判定与扣款的事务边界」**。本轮方案的核心就是补这个边界：给一次结算一个 `spent` 去重表，门槛从「纯函数」升级为「函数 + 幂等扣款」。

顺带能白捡的东西：

| 已有资产 | 状态 |
|---|---|
| `ruleset.counters.shadow` | **已在工作**：`{scope:'game', inc:{on:'UNIT_DEATH'}}`，两引擎死亡点都在调 `bumpCounters`（`mock-game.js:652/707`）。唤灵的素材池不用从零建。 |
| `ruleset.counters.earthRite` | 已声明但 `desc` 是错的（见 §2.1）、无 `inc`、代码零实现 |
| `effects.quest` | 52 张卡已经带着它，格式 `{kind, need, implemented}`——就是为这一天留的坑位，但 `src/` 里**零读取**（`grep quest src/` 无命中） |
| `ACTIVATE` | 已实现（`legality.js:364-380` 读 `effects.activate`，phase `onActivate`），土之印护符的【启动】有落点 |
| 护符区 `amulets[]` | 两引擎都有；但**没有 `stack` 字段** |

## 2. 三条机制的真实语义（含 2 个需要你拍板的裁决点）

### 2.1 【土之印】是护符上的可堆叠计数（模型 A，已裁决）

`ruleset.counters.earthRite.desc` 原来写的「**场上土之印护符的数量**」是错的，已按模型 A 改写。

| 证据 | 数字 |
|---|---|
| 全库带【土之印】标记的护符 | **2 张**（`10031210 魔女的炼金炉`、`90031210 大地之魔片`，均 1 费） |
| 卡面出现「使自己的战场上的土之印**+N**」的卡 | **27 张**，N 最高 4（`10132310 理光的证明` 模式(1)、`10732310 暴食的零嘴`），无负值 |
| 带【土之秘术_N】的卡 | **19 张**，N 最高 3 |

**模型 A（per-护符 stack）——已实现**

- 每张土之印护符自带 `unit.stack`，入场时 `stack = 1`（`initEarthSigil`）。
- 「使自己的战场上的土之印+N」→ 给**每张**土之印护符 `stack += N`；场上没有承载者时什么都不发生（无池可加）。
- 护符数 ≠ 土之印数：**`stack ≥ 1` 的护符只占 1 个场地位**。所以「土之印+4」是「一张护符、4 层」而不是 4 张护符——场地不会被凭空吃掉。
- 【土之秘术_N】→ 判定 `earthSigilTotal >= N`（所有护符 stack 之和），成立则扣 N 层；某张护符 stack 归零即移出 `amulets[]`。

**为什么不是池模型 B（全局整数计数）**：池模型下「土之印+N」与场上有没有护符无关，等于允许「0 张护符却有 4 层土之印」，破坏与护符绑定的场面语义（破坏护符就该带走它承载的土之印）。已按你的裁决改为 A。

### 2.2 【唤灵_N】是消耗，不是「达到即可」

- 判定 `counters.shadow >= N`，成立则 `shadow -= N`（一次）。
- 不成立 → **整段跳过**（卡面就是这么写的：唤灵不足则这句不发动)。
- 素材池已在工作，所以唤灵这条是三条里最便宜的。

### 2.3 「门槛管多远」——一段还是半句

卡面两种形态都有，门槛的**覆盖范围**不同：

| 形态 | 例 | 覆盖 |
|---|---|---|
| 门槛在句首，管整段 | `10051130`【唤灵_4】本随从获得【疾驰】 | 整段 |
| 门槛在段中，只管后半 | `10154110` 召唤米米和可可。**【唤灵_6】** 使其他所有随从+2/+2 | 只覆盖后半 |

现有 `effects` 的 `gate` 是 **op 级**的，天然支持第二种（只要门槛后面的 op 各自带同一 gate）。第一种也只需让被管辖的 op 都带同一 gate。**所以不需要发明「段」这个概念**——只需要解决「同一 gate 被 N 条 op 共享时只扣一次」。

### 2.4 已确认的其它语义

- 土之秘术不足 → 整句不发动（`10532310 魔猫戏法`「随机发动2个」也不发动）。
- 唤灵与亡者召还共现（`10454110`：唤灵_6 发动亡者召还_2 和 _1 并使其进化）——亡者召还已有实现，串起来即可。
- 同一张卡上可能有多个 quest（`10132310` 模式里带土之秘术_3），quest 需要能挂到**具体分支**上，不是整卡一个。

## 3. 数据模型改动

### 3.1 `effects.quest` 升级（保留字段名，向后兼容 52 张卡）

```js
// 现在（纯标注）
quest: [{ kind:'唤灵', need:8, implemented:false }]

// 目标
quest: [{ kind:'唤灵', need:8, consume:true, src:'counter', key:'shadow', phase:'onPlay' }]
```

- `src/key` 由提取器在**构建期**物化（`唤灵 → {src:'counter', key:'shadow'}`，`土之秘术 → {src:'earthSigil', keyword:'土之印'}`），引擎仍然不认识「唤灵」这个词——延续 `GATE_MARKS` 的既有纪律。
- 展开时机：`effects.js` 的 `expandEffects` 把 quest 编成 gate 下发给该 phase 的 op，`consume:true` 一并带上。这样 `damage.js` / `summon.js` / `tohand.js` 三处 gate 判定点不用改结构。
- 分支级 quest：`onPlay.modes[i]` 里出现的门槛写到该模式自己的 ops 上（提取器已在切模式，落点明确）。

### 3.2 护符与土之印

- `amulets[].stack` 是模型 A 的核心字段：带【土之印】的护符入场时 `initEarthSigil` 写入 `stack = 1`，三个落场点全部覆盖：
  - `src/core/legality.js`（打出护符）
  - `src/adapter/mock-game.js`（打出护符，`aug.cardType = 'amulet'` 之后）
  - `src/core/summon.js`（效果召唤护符，`op.type === 'amulet'` 分支）
- 判定「这张护符带土之印」→ `unitHasEarthSigil`：要求 `cardType === 'amulet'` **且** `keywords.includes('土之印')`。卡面关键词与 `ruleset.keywords` 同一份来源，不新增标记。
- `earthSigilTotal(player)` 把场上所有土之印护符的 `stack` 求和，供 `gatePasses` 与提示/日志读取；**不要**在 `player.counters` 里再维护一个镜像整数，两处会漂移。
- 护符栈归零即出局：`consumeEarthSigil` 在扣完 N 层后把 `stack <= 0` 的护符从 `amulets[]` splice 掉。**已知简化**：这一步不跑死亡/【谢幕曲】结算（土之印耗尽不是「被破坏」）。
- `ruleset.counters.earthRite.desc` 已改为「土之印层数：带【土之印】的护符自带 stack，效果可 +N，【土之秘术_N】消耗 N 层，归零则护符离场」。

### 3.3 新 op：`earthSigil`

```js
earthSigil: [{ delta: 4 }]   // 「使自己的战场上的土之印+4」
```

落点 `src/core/damage.js:applyDamageOps` 的 `op.op === 'earthSigil'` 分支（调用 `addEarthSigil`），与 `restore` / `discard` 同层；`effects.js` 只负责按 gate 展开，无需特殊处理。

## 4. 执行层落点（文件级）

| 文件 | 改动 | 风险 |
|---|---|---|
| `src/core/dynamic.js` | ① `gatePasses` 新增 `src:'earthSigil'` 分支（判 `earthSigilTotal >= min`）② `payConsumeGate(ctx, gate, ...)`：按 `gate` 签名（`counter|key|min` / `earthSigil|kw|min`）在 `ctx.spent` 里去重，未扣过才扣款 ③ 新增 `addEarthSigil` / `consumeEarthSigil` / `earthSigilTotal` / `initEarthSigil` | 中：`gatePasses` 是热路径，必须保持纯函数不变式——扣款放**调用方**，不放进 `gatePasses` |
| `src/core/damage.js` | `applyDamageOps` 建立 `const ctx = opts.ctx ?? { spent: new Set() }`；L583 的 gate 判定改为「`gatePasses` 且 `consumeGate` 通过」；新增 `applyEarthSigilOp` | 中：`ctx` 必须由**结算入口**创建并沿递归传递（`applyDamageOps` 内部会递归处理子效果），否则去重失效 → 会多扣 |
| `src/core/summon.js:40`、`src/core/tohand.js:44` | 同一 `ctx` 传入；`opts` 里新增 `ctx` | 低 |
| `src/core/effects.js` | quest → gate 下发（§3.1）；`onActivate` 相位已存在，土之印护符的启动 op 走这里 | 低 |
| `src/core/legality.js`、`src/adapter/mock-game.js`、`src/core/summon.js` | 三处护符落场点都要 `initEarthSigil(aug, ruleset)`；**双引擎纪律**：`legality` 与 `mock-game` 必须同源调 `dynamic` 的同一函数 | 中 |
| `data/rulesets/svwb.json` | `counters.earthRite.desc` 修正（§3.2） | 低 |

## 5. 提取器改动（`tools/wb/extract-effects.js`）

1. **不新增 `QUEST_MARKS`——直接扩 `GATE_MARKS`**。原计划想要一张独立的门槛表，实现时发现 `splitByGate` 的分段机制对两者完全一样，唯一的区别是「要不要扣钱」，所以只在既有条目上加一个 `consume: true` 标记：

```js
{ id:'唤灵',     re:/【唤灵_?(\d*)】/,      gate:(m)=>({src:'counter',    key:'shadow',  min:Number(m[1])||1, consume:true}) },
{ id:'土之秘术', re:/【土之秘术_?(\d*)】/, gate:(m)=>({src:'earthSigil', keyword:'土之印', min:Number(m[1])||1, consume:true}) },
```
   卡面**经常不带数字**（`【土之秘术】` = 1），默认值取 1。

2. **不需要单独「解除守卫」**：门槛句走 `splitByGate` 拆段后，`gate` 被摘到段级、正文里不再有 `【…】`，原有的 `/若|如果|则/`、「句中还有别的 `【…】`」两个守卫自然不再误伤。这也是把门槛塞进 `GATE_MARKS` 而不是另起一套的主要收益。

3. **新 op 提取**：`extractEarthSigil`（仿 `extractGrant` L972-1020）——
   `/使自己的战场上的土之印\+(\d+)/` → `{delta:N}`；同时把「土之印+1」这些句子从「未识别」清单里消掉。

4. **土之印护符标记**：`10031210`/`90031210` 的【土之印】是**护符自身属性**（独立一行的 `【土之印】`），需写进 `effects.amulet = {earthSigil:true}` 或在 `keywords` 里保留（现有 `keywords[]` 已含它，可直接读，优先选这条，零改动）。

5. **需要人工核对的例外（4 张）**：
   - `10731310 召唤仆从` / `10733310 饕餮魔咒`：「**在手牌中发动**。自己发动【土之秘术】时，使本卡牌的费用-1」——这是「土之秘术事件」触发器，需要新事件 `EARTH_RITE`，**本轮不做**，标注 `implemented:false`。
   - `10233310 帕梅拉的舞蹈` / `10434120 卡莉奥丝特罗`：产出**纹章**，依赖 §P6 的纹章区，本轮只做土之印 +N 部分。
   - `10532310 魔猫戏法`：土之秘术_2 后「**随机**发动 2 个能力」——当时模式机制只有「选 1 个」，随机 N 个需要扩展。**已实现**（B 类）：`randomPick` + `core/randompick.js`，验收 `logs\_probe_cat_trick.mjs`。

## 6. 分 4 步执行，每步独立验收

| 步 | 内容 | 预估 | 验收 |
|---|---|---|---|
| 1 | 唤灵全链路：`QUEST_MARKS` 唤灵 + `consumeGate` + `ctx.spent` + 提取器解守卫 | 1.5 h | `_probe_p4.mjs` 唤灵段全绿；10 张卡的 effects 从空壳变为有内容；smoke `[43]` |
| 2 | 土之印叠层：`amulets[].stack`、`earthSigil` op、27 张「土之印+N」 | 1.5 h | `[43]`；`_probe_mech` 的「土之印+」未识别项下降 |
| 3 | 土之秘术全链路：`GATE_MARKS` 土之秘术 + 与步 1 共用 `payConsumeGate` | 1 h | 19 张卡解禁；`_probe_mech` 土之秘术 19 → 3 |
| 4 | 收尾：4 张例外卡标注、`ruleset` desc 修正、`docs/unimplemented-effects.md` §3 更新、双引擎对照 fixture | 1 h | 全套基线 |

**总量约 5 h**，与 `docs/unimplemented-effects.md` §5 排期一致。

## 7. 每步必过的门（沿用既有纪律）

1. `node --check` 所有改动文件。
2. `node test\smoke.js`：基线 **237 / 0** → 收官 **247 / 0**（+10 条：唤灵读够/不够/只扣一次/连带召唤不发动；土之印叠层、占位、归零离场；土之秘术消耗/不足整句不发动）。
3. `logs\_probe_p4.mjs` 新探针逐条断言（唤灵 4 条 + 土之印 4 条 + 土之秘术 5 条）。
4. `node logs\_probe_mech.mjs`：唤灵 9 → 1、土之秘术 19 → 3，**其他机制不得上升**。剩余缺口逐张核对过，全部是引擎侧不支撑（§9 表）。
5. `--write` 前备份 `data/cards/sv-cards.json`，diff 逐卡核对：预期 30 张从「只有 quest」变成含真实 effects，**不允许**任何原有数值变化。
6. 双引擎对照：护符出入场与土之秘术消耗，`mock-game.js` 与 `legality.applyActionLocally` 各跑同一 fixture，断言 `amulets[].stack` 与手牌/场面完全一致。

## 8. 两个裁决点（已裁决，均已落地）

1. **土之印 → per-护符 stack（模型 A）**。「土之印+4」解释为**一张护符叠 4 层**，`stack ≥ 1` 只占 1 个场地位，不凭空多占场地；场上没有土之印护符时「+N」什么都不发生。已实现为 `unit.stack` + `earthSigilTotal` + `consumeEarthSigil`。
2. **土之秘术不足 → 整句不发动**。判定与扣款在同一次 op 结算里（`gatePasses` + `payConsumeGate`），不足则这一句管辖的所有 op 全部跳过，不做「部分发动」。

## 9. 实际落地结果（收尾记录）

| 项 | 计划 | 实际 |
|---|---|---|
| smoke 基线 | 237 / 0 → ≥243 | **247 / 0** |
| 唤灵卡 | 10 张 | **9 张**声明，**9 张有 op**（`10854120` 的「手牌全体减费」由 B 类 `handCost` 补齐） |
| 土之秘术卡 | 19–20 张 | **19 张**声明，**19 张有 op**（原 3 张引擎缺口由 B 类补齐） |
| 土之印+N | 20 张 | **27 张**提取成功（最高 +4） |
| `_probe_mech` 土之秘术 | 19 → 0 | 19 → **0** |

顺带修掉的一个真 bug：`cutPhase` 把「时点标记后紧跟的门槛标记」当段落边界，导致 `【谢幕曲】【土之秘术_2】…`、`回合结束时，【连击_3】…` 这类句子被整句丢弃。修好后 **7 张卡**恢复内容（`10234110`/`10234120`/`10733110`/`10113210`/`10713110`/`10732110`/`10734120`），且卡库 diff 显示新增 effects 0、丢失 0。模式分支现在也会继承【模式】之前的门槛（`modeGateLead`）。

P4 收官时列的 4 个已知缺口，已由 B 类工作**全部补齐**（逐张验收）：

| 卡 | 卡面 | 补法 | 验收 |
|---|---|---|---|
| `10854120 日月的蔷薇·赛蕾丝` | 【唤灵_20】使自己的手牌中所有梦魇·卡牌费用-2 | `handCost` op（按 `cls` 过滤、写卡级 `costDelta`，`withOwnHand` 保证只作用于己方手牌） | `logs\_probe_handcost.mjs` 16/16 |
| `10432120 荆棘旅途·米蕾耶&莉赛特` | 【土之秘术_2】该随从和本随从进化 | 召唤 op 内联 `evolve`/`evolveGate`/`alsoSelf` | `logs\_probe_summon_evolve.mjs` 22/22 |
| `10533110 元素支配者` | 巨像进入战场时【土之秘术_1】使其进化 | 监听器把 entrant 作为 `selfUnit` 传入结算段 | `logs\_probe_earthrite_evolver.mjs` 28/28 |
| `10532310 魔猫戏法` | 【土之秘术_2】**随机**发动 2 个能力 | `randomPick` + `resolveRandomPickOps` | `logs\_probe_cat_trick.mjs` 23/23 |

### 9.1 门槛记账的一条硬纪律（B 类踩出来的）

消耗型门槛（`consume:true`）的**判定**与**扣款**必须分开：`gatePasses` 只判、`payConsumeGate` 才扣、`consumeGateSig` 给出账本 key。一段结算里既要判又要扣时，一律用 `gateSatisfied`（已付过 → 直接算成立）。

否则会出现实测过的 bug：`10532310` 的召唤段在 op 循环顶部就判门槛并**扣掉 2 层土之印**（3→1），紧接着召唤段自己再判一次，此时场上只剩 1 层、门槛不成立 → 整段静默不发动，而代价已经付了。同一次出牌的所有分段（伤害 / 召唤 / 检索 / 抽牌 / 牌组）必须共用同一本账 `batchSpent(ctx)`。
