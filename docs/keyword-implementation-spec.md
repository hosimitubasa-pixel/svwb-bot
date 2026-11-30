# 关键词实现规格（规则确认版）

> 来源：2026-XX 用户口述规则 + 本轮源码/卡库核实。
> 每条给：规则 → 现状 → 改法（文件 + 位置）→ 待确认。
> **本文只写规格，不改代码。**

## 0 前置事实（本轮核实）

| 事实 | 核实方式 |
|---|---|
| 卡库 904 张，`grants` 字段**全量 0 个** | 脚本统计；关键词只存在于 `keywords[]` |
| 无「首领」字段/对象：主战者就是 `side.health` | 用户指出 + `BattleStatePlayerMpo` 无首领结构 |
| 免疫类表述实际是「**不会被能力破坏**」（不是「不受其他卡牌效果影响」） | 卡库仅 4 张命中：`10374110`／`10374120`／`10654110`／`10273110`（后者为进化时赋予手牌随从） |
| `ruleset.counters.evolved` 口径与真实奥义规则**不符** | 见 §3 |
| 亡者召还实现为「费用**相等**」，与「X 费或以下」冲突 | `mock-game.js` L527 `Number(r.cost) === Number(o.cost)` |

探针：`logs/_probe_keywords.mjs`、`logs/_probe_bracket.mjs`（均只读）。

---

## 1 逐条规格

### 1.1 毁灭（38 张，无结算）

- **规则**：交战后、**伤害结算后**，破坏对方随从。交战伤害照常结算。只有「不会被能力破坏」「不会被效果破坏」类能力能幸免。
- **现状**：`heuristic.js` L51 定价 1.5；`core` 与 `mock-game` 的攻击分支**零实现** ⇒ 评分虚高、结算为零。
- **改法**：
  - `legality.js` ATTACK 分支 L674-683：`damageUnit(d, a.attack)` / `damageUnit(a, d.attack)` 之后，若 `d` 仍存活且 `has(a,'destroy')` → 走 `applyDestroyOp([d], via:'destroy')`，再 `simLastWords`。
  - `mock-game.js` 攻击分支同位置对称加一份（`applyToSide` 附近）。
  - `damage.js` `applyDestroyOp` L174：入口先查 `has(target,'immuneDestroy')`（见 1.11），有则跳过。
- **待确认**：攻方在反击中已死，其毁灭是否仍破坏守方？

### 1.2 虹吸（11 张，无结算）

- **规则**：造成伤害即回血；**过量伤害按全额算**；打随从、打主战者都回。被屏障抵消不算造成伤害。
- **现状**：`heuristic.js` L52 定价 0.8；无结算。
- **改法**：`legality.js` ATTACK 两分支（L644-656 打脸 / L674-683 打随从）在伤害落地后加
  `if (has(a,'drain')) me.health += a.attack`（**用 `a.attack` 全额，不用 `min(attack, d.health)`**，因为过量也算）。
  `damageUnit` 内部不加（它不知道归属方）。`mock-game.js` 对称。
- **待确认**：屏障完全抵消时是否回血（按「造成伤害」字面 ⇒ 不回，需你确认）。

### 1.3 交战时（5 张，无阶段）

- **规则**：**伤害结算之前**触发；双方都有时**先攻方**。
- **现状**：`effects.js` phase 派发（L303-327）无 `onClash`；两引擎攻击分支无插桩。
- **改法**：
  - `effects.js`：新增 `onClash` 到 phase 白名单 + `CLASH_RULES`（`tools/wb/extract-effects.js` 同步）。
  - `legality.js` L660-673（打随从分支）：`onAttack` 之后、`damageUnit` 之前插两段——
    先 `expandEffects(effectsFor(a.cardId), { phase:'onClash' })`（攻方），再对 `d` 结算守方 `onClash`。
  - `mock-game.js` 同位置对称。
- **待确认**：交战时效果把守方打死时，战斗伤害是否整笔不发生？（现有 `onAttack` 的处理是「目标已死则伤害不发生」，是否同规则）

### 1.4 瞬念召唤（用户确认 2 张；卡库统计到 3 次出现）

- **规则**：满足条件后从**卡组直接召唤到战场**，卡组减少，**不触发入场曲**；卡组没有该卡则不触发。节点写在卡面。
  - 卡① 圣德芬：条件＝进化 6 次以上；节点＝**回合开始**；效果＝被瞬念召唤后**返回手牌**并**获得纹章**。
  - 卡② 断绝的轮回：条件＝**使用过原始费用 1~8 的卡牌**（增幅等改费不算，按改费前原始费用）。
- **现状**：无任何通道。
- **改法**：新 `src/core/transcendent.js`，在两引擎的 `beginTurn` 调用；需要新状态字段（§2 的 3、4 项）。
  召唤用 `makeUnit(..., player=null)`（与 `resolveSummonDeckOps` 同，不触发入场曲）。
- **依赖**：卡① 的「获得纹章」要求 §2-5 的纹章区，否则只能实现「回手」半段。
- **待确认**：卡库 `瞬念召唤` 出现 3 次而你说是 2 张——第 3 处是什么（重复文本？进化后重复？）

### 1.5 奥义 / 解放奥义（各 10 张）

- **规则**：`计数 = 自己的回合数 + 该卡在手牌中期间的自己进化次数（含主动/被动）`；奥义 = 10，解放奥义 = 15；两段都有时，够 10 触发奥义、够 15 两段都触发。
- **现状**：`gatePasses` 无该判据；`counters.evolved` 是**全局**进化次数（口径不符）。
- **改法**：
  - 手牌卡新增 `ougiInHand`；每次进化（EVOLVE 动作 + `byEffect` 路径）对**己方全部手牌** `+1`。
  - `dynamic.js` `gatePasses` 新增 `src:'ougi'`（阈值 10）与 `'superOugi'`（阈值 15），取值 `(me.turn ?? 0) + (card.ougiInHand ?? 0)`。
  - 「回合数」取**己方回合数**（`side.turn`），非全局回合数——按标准规则，若你要用全局请说。
- **注意**：不要复用 `counters.evolved`，那会算进「这张卡还不在手牌时」的进化。

### 1.6 土之印（2 张）+ 土之秘术（19 张）

- **规则**：土之印是**护符**，占场上一个位置；**计数 ≥1 就保留，消耗完消失**。土之秘术：有该字段则消耗土之印发动；不足则**既不消耗也不触发**。
- **现状**：`makeUnit` 无该标记位；`amulets` 无 `stack`；`counters.earthRite` 只有定义、无消费方；标记实际写作 `【土之秘术_1】`（带消耗数值）。
- **改法**：
  - `amulets` 元素加 `isEarthSigil` + `stack`（内存侧 `BattleFieldCardMpo.stack @0x3C` 已有）。
  - 新 `consumeEarthRite(side, n)`：找 `stack ≥ n` 的土之印 → `stack -= n`，归 0 则移出场并触发谢幕曲。
  - `gatePasses` 新增 `src:'earthRite'`（存在 ≥n 的土之印）；`expandEffects` 里土之秘术段改成 `{gate:{src:'earthRite',need}, consume:n}`。
  - 提取器：`【土之秘术(?:_(\d+))?】`，下划线数字即消耗量。
- **待确认**：同一玩家能否同时有多个土之印护符（按「各自计数」实现，需你点头）。

### 1.7 唤灵（9 张）

- **规则**：消耗墓地计数，不满足则不触发。
- **现状**：`counters.shadow` 已按 `UNIT_DEATH` 累加，但无消费方；标记写作 `【唤灵_4】`。
- **改法**：`gatePasses` 新增 `src:'shadow', need`；结算时 `me.counters.shadow -= need`。提取器同 1.6 处理下划线数字。

### 1.8 亡者召还（16 张，口径冲突）

- **规则**：复活**被破坏的**、X 费**或以下**的随从，**优先费用高的**。
- **现状**：`mock-game.js` L527 是 `cost === N`（全等），且 `names` 随机取（L537），无「费用高优先」；`legality.js` 有意不结算（L546-552，方向安全的漏算）。
- **改法**：L527 改 `Number(r.cost) <= Number(o.cost)`；`L537` 改为按 `cost` 降序取首个（而非随机）。
- **待确认**：卡面写「费用为 N 的随从」，你说是「X 费**或以下**」——以哪个为准？（改前者会放开候选集，属**放大**方向）

### 1.9 协作（6 张，缺 4）

- **规则**：本局**随从登场的数量**——手牌打出、效果召唤、瞬念召唤都算；护符不算。
- **现状**：✅ 已完成。`counters.collab` 的 `inc = { on:'UNIT_ENTER' }`（不带 `cardType`，因为召唤产物没有 `type` 字段），
  三个落点统一 bump：`adapter/mock-game.js`（手牌打出）、`core/legality.js`（手牌打出）、`core/summon.js`（一切效果召唤 / 瞬念召唤 / 亡者召还）；
  6 张卡的提取全通，验收 `logs\_probe_collab.mjs` + `logs\_probe_cnt.mjs` + `logs\_probe_cnt_real.mjs`。
- **坑**：`bumpCounters` 认的是**引擎词汇** `follower`，而卡库 `type` 是 `minion`——手造 fixture 或探针必须走 `tohand.js` 的 `ENGINE_TYPE` 映射，否则计数器不涨、随从也不上场，症状是「门槛永远不成立」。

### 1.10 魔力增幅时（19 张）——**按你的决定不做时点**

只保留数值消费（`refreshX` / X 值），不加 `onSpellBoost` 阶段。

但**计数本身**要按真实规则落地：增幅数不是玩家级全局值，而是挂在**每张带增幅字段的手牌**上
（`ruleset.counters.spellboost.inc = { on:'PLAY_CARD', cardType:'spell', to:'hand' }`，
`dynamic.js#bumpHandCounters` 逐卡 +1，「使所有手牌发动 N 次增幅」逐张 +N）。
读侧用 spec 的 `from:'card'` 取 `owner.counters.spellboost`；`player.counters.spellboost` 已废弃。

### 1.11 免疫类（4 张）

- **规则**：毁灭等「能力破坏」被以下能力挡住：`不会被能力破坏`（卡库实际表述）、`不会被效果破坏`。
- **现状**：无字段、无提取、无判定。`ruleset.evolution.superEvolve.immuneToDestroy` 只覆盖超进化当回合。
- **改法**：`keywords.legality` 新增 `不会被能力破坏 → grants: immuneDestroy`；提取器把该句收进 `grants`（首次给卡库引入 `grants` 字段）；`applyDestroyOp` 先查 `has(target,'immuneDestroy')`。

### 1.12 效果授予的关键词（grant op）——✅ 已落地

卡面「使其获得『X』」是**运行期授予**，不是卡库 `keywords[]` 里静态列着的关键词。承载方式：

| 项 | 落点 |
|---|---|
| op | `effects.onPlay.grant[] = { to, keyword, count, until? , gate? }` |
| 数据 | `ruleset.keywords.legality[keyword].grants` 给出标记名（如 `无法攻击随从或主战者 → cannotAttack`） |
| 永久 | 写 `unit.grants[]` |
| 有时限 | `until: 'opponentTurnEnd'` 写 `unit.tempGrants[]`，由**持有者自己回合结束时**的 `revertTempBuffs` 清掉（不需要第二个计时器） |
| 判定 | `has(unit, mark)` 同时读 `grants` 与 `tempGrants`；`attackableIndices` / `canHitLeader` / 两引擎的 ATTACK 分支都走它 |

**纪律**：`until` 必须由授予方的措辞决定，不能一律按「本回合」清——「对手的回合结束前」的标记要活到我方下一个回合结束。写错方向只会让控制晚一回合失效，不会报错。

---

## 2 需要新增的状态字段

| # | 字段 | 位置 | 服务于 | fork 代价 |
|---|---|---|---|---|
| 1 | `handCard.ougiInHand` | `me.hand[]` | 奥义 / 解放奥义 | 已在 `forkSide` 的 `hand.map` 覆盖范围内 |
| 2 | `side.evolveTotal` | side | 圣德芬（进化 6 次） | 数值，随 `{...p}` 复制 |
| 3 | `side.playedOriginalCosts` | side | 断绝的轮回（原始费用 1~8） | 数组，需显式拷贝 |
| 4 | `unit.isEarthSigil` / `unit.stack` | `amulets[]` | 土之印 / 土之秘术 | 已在 `forkSide` 的 amulet `.map` 内 |
| 5 | `side.emblems[]`（纹章区） | side | 圣德芬回手后获得纹章 | **新持久区，必须深拷贝** |
| 6 | `unit.immuneDestroy` | `grants[]` | 免疫破坏 | 走 grants 已有拷贝 |

## 3 三处口径冲突（必须裁决）

| 冲突 | 现有实现 | 你给的规则 | 影响方向 |
|---|---|---|---|
| `counters.evolved` vs 奥义 | 全局进化次数 | 回合数 + **该卡在手牌中**的进化次数 | 现实现会**高估**（算进卡不在手牌时的进化） |
| 亡者召还费用 | **全等** | **X 费或以下** | 改成 ≤ 会**放大**候选集 |
| 免疫表述 | 无 | 「不会被能力破坏」 | 新增结构 |

## 4 实施顺序与工作量

| 批次 | 内容 | 估时 | 风险 |
|---|---|---|---|
| P1 | 虹吸 + 毁灭 + 免疫标记（1.1／1.2／1.11） | 3 h | 低：纯增量判定，两引擎对称加 |
| P2 | 交战时（1.3） | 2 h | 中：新 phase，需提取器配合 |
| P3 | 亡者召还口径 + 协作补提取（1.8／1.9） | 1 h | 低 |
| P4 | 唤灵 + 土之印/土之秘术（1.6／1.7） | 5 h | 中：护符 stack 结构 |
| P5 | 奥义 / 解放奥义（1.5） | 3 h | 中：per-card 计数 + 全手牌遍历 |
| P6 | 瞬念召唤（1.4） | 3 h | 高：依赖纹章区 |

合计约 **17 h**（≈2 个工作日）。P1 先做，因为它是「评分虚拟高」这个既存 bug 的直接修复。

## 5 裁决记录（已确认，正文「待确认」行以本节为准）

| # | 问题 | 裁决 |
|---|---|---|
| 1 | 毁灭：攻方反击中已死是否仍破坏守方？ | **会**。只要交战中造成攻击伤害就触发，**含 0 点**。但**卡牌效果造成的伤害不触发**（不算攻击伤害） |
| 2 | 交战时：交战时效果打死一方后还结算战斗伤害吗？ | **不触发**。结算完交战效果后，任一方被破坏则整场交战伤害都不发生 |
| 3 | 虹吸：被屏障完全抵消时回血吗？ | **不回**（没造成伤害） |
| 4 | 亡者召还：费用全等 vs X 费或以下 | **以你说的为准**：X 费或以下 + 优先费用高 |
| 5 | 瞬念召唤出现 3 次 vs 2 张 | **只有 2 张卡**有此效果；第 3 处是文本重复，不做额外处理 |

### P1 已完成（虹吸 / 毁灭 / 免疫 Hook）

- `src/core/legality.js` ATTACK 两分支 + `src/adapter/mock-game.js` 对称位置：虹吸回血（按攻击力全额、屏障不回）、毁灭破坏（伤害后判定、攻击者已死照样结算）。
- `src/core/damage.js` `applyDestroyOp` 的 `kill()`：`immuneDestroy` 直接免破坏。数据链（提取器产出该 grant）尚未建，见 §1.11。

### 按裁决校正后的实现要点

- 毁灭的判定**不看伤害数值**：`if (!defenderDied && has(a,'destroy'))`——因此 0 伤害、屏障抵消都照样破坏。
- 毁灭**不在** `applyDamageOps`（效果伤害路径）里加判定，否则效果伤害会误触发。
- 交战时（§1.3）落地时，`damageUnit` 之前要加「任一方已死亡 ⇒ 伤害整笔不发生」。✅ 已按此实现。

### P1 / P2 / P3 已完成小结

| 批次 | 内容 | 验收 |
|---|---|---|
| P1 | 虹吸 / 毁灭 / 亡者召还口径 | `logs\_probe_p1.mjs`、`_probe_p1_real.mjs`（0 抛错、主战者血量 ≤ 20） |
| P2 | 交战时（`onClash` 独立时点） | `logs\_probe_clash.mjs` 14/14 |
| P3 | 协作 6 张 + 临时关键词授予 | `logs\_probe_collab.mjs` 全绿 |
| P4.5 | 计数器口径修正：协作=随从登场次数（含效果召唤/瞬念召唤）、魔力增幅=逐卡计数 | `logs\_probe_cnt.mjs`（浅模拟 12 项）、`logs\_probe_cnt_real.mjs`（真引擎 8 局 collab 精确等于登场次数） |

三批都要求 `node test\smoke.js` 只增不减；当前基线 **270 通过 / 0 失败**（P2/P3/P4 已各自落地用例 [41] [42] [43] [44]，其后 C2 进化时·超进化时、纹章等继续累加）。

