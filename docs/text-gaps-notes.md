# 缺口台账的处理结论（人工维护）

> `docs/text-gaps.md` 由 `logs/_audit_text_gaps.mjs --write` **整文件生成**，只记「还剩多少张、每张归哪类」。
> 本文件记「这轮动了什么、为什么某些缺口是刻意不做的」——脚本不会覆盖它。
> 每补齐一批缺口，在这里追加一节。

## 2026-02 · 女仆的礼仪 `10021310` + `extraPp` 透支 PP 落地

这一批只有两张「东西」，但性质完全不同：一张是**卡数据补全**，一个是**规则机制补全**。
后者动了 `ACTION_TYPES`，属于本轮最大的一次契约变更，所以写在前面。

### `extraPp`：后攻方的透支 PP —— 必须先做，不能拖

`docs/swb-rl-findings.md` §1.1 已经从 `swb/engine/resolution.py` 抠出了完整语义，并用 300 局
自对弈日志验过（零违规），但 core 一直没实现。它必须**在 M2 BC 数据生成之前**落地，因为它
新增了一个动作类型，会改掉候选 `type` one-hot 的宽度——先产 10–20 万局标签再改，等于让那批
数据整批作废。M2 尚未开工，所以现在改的代价是零。

落点（全部是增量，没动任何既有规则）：

| 文件 | 改动 |
| --- | --- |
| `data/rulesets/svwb.json` | `actionTypes` 加 `USE_EXTRA_PP`（带 `requiresExtraPp: true`）。core **不硬编码这个字符串**，而是扫 `actionTypes` 找带该标记的键——以后换规则集不用改代码 |
| `src/adapter/mock-game.js` | 侧状态 `extraPp{uses,pending,available,usedThisTurn}`；`applyUseExtraPp()` 六道守卫；`payResource()` 统一三处扣费；`beginTurn()` 退款 + 重置 + 第 6 回合重解锁 |
| `src/core/legality.js` | §5.5 枚举候选；`applyActionLocally` 同步侧状态 |
| `src/train/obs.js` | 全局段 `+24..27` 四位（pending / available / usedThisTurn / 剩余额度） |
| `src/decide/heuristic.js` | 教师评分：只在这一步能立刻凑出一张手牌的费用时才启用，按 `VALUE.extraPpDiscount: 0.8` 折价 |

三个容易做错的地方，都是靠 300 局证据钉住的：

1. **`available` 不在回合开始时因 `uses < total` 自动恢复。** 只有两条路会重新给钥匙：回合开始时
   发现上一回合 `pending` 还悬着（退款），以及**自己第 6 回合**的一次性解锁。证据是「第 2 次使用
   时自己的回合数 min 6 / max 10，早于 6 的 0 次」——若写成无条件恢复，第 2 次会提前到场。
2. **重解锁用 `===` 而不是 `>=`。** 否则「一局 2 次」会悄悄变成「第 6 回合起每回合 1 次」。
3. **`uses += 1` 只在「真花到透支那 1 点」时发生**（`cost > 余额 - 1`）。1077 次激活里有 728 次
   被退还，说明「先启用、后决定」是常规操作——所以它必须是**独立动作**，不能做成打出时自动启用。

先攻方的侧状态也存在（`available` 初始化成 `false`），而不是干脆不给：`project()` 里给它的
`total` 是 `0`，于是 obs 的「剩余额度」位自然落 0，编码端不必再判一次座位。守卫顺序也有讲究——
先攻方拿到的是 `extra_pp_not_this_seat` 而不是 `extra_pp_not_available`，后者会让「机制不属于我」
看起来像「我这回合已经用过了」。

对手侧的投影是 `null`（隐藏信息），但 `resource` 在 `pending` 时会 `+1`：既要让「对手现在能花
多少」诚实，又不能把对手的额度白送给策略。

探针：`test/eval_extra_pp_live.js`（6 块 / 40 断言，含「先攻方全局段全 0」的正反两面）。

### `10021310` 女仆的礼仪（3 套次）：原本被归错了类

它在 `docs/effects-coverage.md` 里挂的是「需要一个手牌 → 牌组的 op」，实际上
`src/core/effects.js` 早就会产出 `returnHand` 配 `to:'selfDeck'`，`10621120` 懒惰女仆带的是
同一份 payload 且一直能跑。**缺的只有卡数据本身。**

写进 `data/cards/sv-cards.json` 时用抽取器的规范形状：

```json
"effects": { "onPlay": { "returnHand": [{ "count": 1 }],
                         "draw": [{ "count": 2, "type": "minion", "cls": "皇家护卫" }] } }
```

两个坑：

1. `draw` 的 `type` 必须写 `"minion"`，写引擎内部的 `"follower"` 会静默抽不到——`draw.js`
   拿 `String(entry.type)` 直接和卡表里的 `type` 比。
2. **回牌库不重置已获得的强化。** `resolveReturnHandOps` 现在经 `withHandUpgrades` 把
   `atk/health/keywords/grants` 一起搬进牌库条目（没被改过就保持原引用，不白复制一份）。
   返回**手牌**的路径是重建 `toHandCard`，那本来就会重置——两条路径的语义不同，不是不一致。
   这是用户点名的硬要求：「返回卡组的卡，本身获得的效果和身材不会被重置」。

探针：`test/eval_maid_live.js`（5 块 / 13 断言）。

### 这一批刻意没做

`10461110` 英雄幻视·托路(7)、`10062120` 神圣狮鹫(2)、`10464110` 土之法则·伽莱翁(1) —— 用户明确
跳过。它们真正的根因是引擎缺通道（护符【启动】的 watcher、按攻击史过滤），不是数据问题，
所以留在 `docs/effects-coverage.md` 的「剩余真缺 3 张 / 10 套次」里。

### 回归

`test/smoke.js` 290/0；`test/bench.js` random 74/25/1、heuristic 93/7/0（与基线逐位一致）；
`tools/train/schema.json` 重导出为 version 2（`OBS_DIM 532` / `CAND_TOTAL 1600` / `CAND_DIM 25`），
`tools/train/*.py` 全部从 schema 派生，无硬编码维数。


## 2026-10-29 · 衍生卡（token）7 张落地 + 新通道 `effects.selfTiming`

这批的病根和以往的「提取不出句子」完全不同：**数据早就写在卡库里，引擎侧没有任何一条通用
结算去读它**。token 不在任何卡组里，所以卡组权重口径一辈子看不到它们；但局面照样会被它们
污染——一张「对手的回合结束时破坏本卡牌」的傀儡永久留在场上，会把随从数、场面攻击力、
斩杀线全部算错，而且**不会报错**。所以这批用「局面差值」验收，不看「有没有打出」。

### 补了哪 7 张（按危害排序，不是按卡号）

| id | 名称 | 通道 | 危害 |
|---|---|---|---|
| 90034130 | 安的巨大英灵 | `selfTiming.expire`（`opponentTurnEnd` / `destroy`） | 场面永久膨胀 |
| 90071110 | 悬丝傀儡 | 同上 | 同上，宿主 5 张 |
| 90071120 | 改良型·悬丝傀儡 | 同上 | 同上，宿主 9 张 |
| 90051130 | 怨灵 | `selfTiming.expire`（`ownTurnEnd` / `vanish`）+ `vanishOnLeave` | 宿主 12 张；且「消失」不能进墓地 |
| 90004330 | 涸绝的甘露 | `onPlay.damage` 两条独立目标 | 5 点直伤完全消失 |
| 90034350 | 宏大的回归 | `onPlay.attackTimes` | 少一次攻击 |
| 90054320 | 爱绝的飞翔 | `onPlay.grant` + `cardId` 限定 | 见下「守卫」 |

设计取舍：到期标记写在**token 卡自己**身上（`effects.selfTiming`），**不是**写成宿主的
`summon` 参数。理由是怨灵有 12 张宿主、傀儡各 5/9 张，逐个宿主加参数意味着以后新增宿主会
静默漏掉；写在卡上则 `effectsOf(cardId)` 一处生效，`makeUnit` 就能读到，不用改 `toHandCard`。

### 引擎侧三处改动（都是增量，不动既有规则）

| 段 | 位置 | 职责 |
|---|---|---|
| 入场 | `mock-game.js` · `makeUnit` | 读 `effectsOf(card)?.selfTiming`，把 `expire` / `vanishOnLeave` 抄到单位上 |
| 结算 | `mock-game.js` · `resolveTurnEnd` | 新增 **(a1b)** 段：对手侧战场的 `opponentTurnEnd`；(e) 段原有 `ownTurnEnd`。两段都是「扫场 → 置 0 血 → `settleDeaths`」 |
| 分流 | `mock-game.js` · `settleDeaths` | `vanishOnLeave === true` 的单位死亡时打 `vanished`，走「不进墓地、不发动谢幕曲」 |

`expireMarkedDeaths` 只置 0 血、**不负责从场地摘掉**，两段都必须显式 `filter`，否则 0 血单位
留在 board 上继续参与场面计数。`at` 的取值只有 `ownTurnEnd` / `opponentTurnEnd` 两个，
匹配是**精确相等**——测试里必须钉死这一点（见下「观测不到中间态」）。

### 顺手修掉的一处静默放大：`op.cardId` / `op.name`

`applyGrantOp` 的 `selfFollowerChosen` 在没有钉定目标时会降级成「场上最强的那个」。因此
「选择自己的战场上的 1 个『本体』，使其获得【疾驰】」若不限定卡号，疾驰就贴到了别的随从
身上——**凭空多出一次攻击**，方向是多算，这正是纪律里最不能接受的一侧。

修法是在 `tag(u)` 里加一道**只挡不改**的守卫（`cardId` / `name` 对不上就整条不结算，绝不改成
「那就贴给别人」）。但真正的坑在上一层：`core/effects.js` 的 grant 归一化只从数据里搬
`to`/`keyword`/`count`/`limit`/`where`/`cls`/`until`/`when`，**`cardId`/`name` 被直接丢掉**，
守卫读了永远是 `undefined`，等于没加。提取期少搬一个筛选字段，结算期就把范围放大——
和 `limit` / `cls` / `where` 是同一类陷阱，所以这条搬运必须与守卫同批落地。

> 验收时踩到过一次假阳性：填充随从选了 `10021110 须臾剑士`，它**自带** `keywords:['疾驰']`，
> 于是「这个随从有没有被授予疾驰」的判据从根上失效。填充卡必须用无关键词、无 effects 的
> （本次用 `10311120`）。

### ⚠ 数据持久性：`extract-effects.js --write` 会把这些手写数据全部抹掉

`tools/wb/extract-effects.js` 是**整表重算**：L3208 读入 `sv-cards.json`，L3257 无条件
`delete card.effects`，L3262 写回。也就是说这 7 张手写的 effects（4 条 `selfTiming` + 3 条
token `onPlay`）在下一次带 `--write` 重跑时会被**静默删除**（提取器不认这两个形状，不会重新产出）。

处理口径：数据先用手写方式写进 `sv-cards.json`（单一来源、零新增加载代码），但**重跑提取器
之前必须先补对应的提取规则**；只跑 dry-run（不带 `--write`）是安全的。将来若要重算，先在
提取器里实现 `selfTiming` 与这几条 token 正文的产出，再执行写回。

### 观测不到中间态：mock 的 `END_TURN` 一次结算双方

`turnCounts` 会 `{me:1,opponent:0}` → `{me:2,opponent:1}`，`activePlayer` 仍是我。所以
「我结束 → 停住看场面 → 对手结束」这种三段式在探针里**根本写不出来**，`ownTurnEnd` 与
`opponentTurnEnd` 在端到端都在同一次 `END_TURN` 里兑现，把 `at` 写反了也照样「爆」。
因此时点语义只能下沉到 `expireMarkedDeaths` 的单元断言里钉死（`test/eval_token_live.js` 第 6 块），
端到端只验「标记被抄上」「到点消失」「destroy 进墓地 / vanish 不进」。

### 刻意没做（9 张，附理由）

| id | 名称 | 卡在哪 |
|---|---|---|
| 90014310 | 蔷薇之闪击 | 目标词「选择的随从**或主战者**」，系统性缺口（全库 13 张，含 10123310 触手撕咬、10153310 蛇神之怒），不做一次性补丁 |
| 90021310 | 黄金短剑 | 同上 |
| 90044310 | 银冰吐息 | 模式 1 可写（`destroy` + `where:{damaged:true}`）；模式 2「敌方手牌费用 +1」卡在 `applyHandCostOp` 只管自己手牌 |
| 90064320 | 天书深渊 | 需要「被选目标的护符/随从类型」内省 |
| 90074320 | 天斧深渊 | 同名复制入手 + 费用 −3，`applyToHandOps` 的 `from` 不支持动态 |
| 90074120 | 洛伊德 | 「对手能力只能选择本卡牌」的**重定向**语义 |
| 90034120 | 式神·贵人 | 已在入场曲台账，不重复计入 |
| 90004310 | 阿斯塔罗特的宣判 | 零宿主，不可达 |
| 90034310 | 绝尽的伪证 | 零宿主，不可达 |

## 2026-10-25 · 【启动】4 张 → 2 张

| id | 名称 | 结论 |
|---|---|---|
| 10362210 | 安息的神殿 | ✅ 已补齐，见下「`amuletCountdown` 通道」 |
| 10363210 | 闪耀的失意 | ✅ 已补齐，同上 |
| 10332210 | 真理的研究设施 | ⏸ 需「手牌目标维度」：要选**手牌里的** 1 张随从并同时改其费用与身材。手牌**索引**通道已有（`targetHandIndex`，见文末「列表选择」），但只接在 `summonHandCopy` 上；且手牌身材增益整条通道都不存在（`applyHandCostOp` 只管费用）。属于新机制，不是补句子 |
| 10602210 | 被侵略的世界 | ❌ 不可实现：「变身为对手的牌组中的随机 1 张卡牌的复制」要读对手**牌库内容**，属隐藏信息，全知化等于作弊 |

### 新增通道：`amuletCountdown`（本护符的倒计数 ±N）

卡面自有的「本护符的倒计数 ±N」（主语不是纹章、不是具名护符）此前**完全没有落点**，
后果是启动类吟唱护符**付了费用却什么都不发生**。三段接通：

| 段 | 位置 | 职责 |
|---|---|---|
| 提取 | `tools/wb/extract-effects.js` · `extractAmuletCountdown` | 只认主语是「本护符」的句子；`打出时` 相位**刻意不收** |
| 展开 | `src/core/effects.js` · `expandEffects` | 数组 → `{op:'amuletCountdown', delta}`；`times` → `countSpec` 走已有物化通道 |
| 结算 | `src/core/damage.js` · `applyDamageOps` | 只改 `selfUnit` 自己那张护符；归零则移出护符区并**压入 `selfDeaths`**（护符归零 = 被破坏，要触发【谢幕曲】） |

`打出时` 必须排除的原因：主文本扫描用 `isOnPlayClause` 判入场曲，它**不区分【启动】正文**，
于是「【启动】…本护符的倒计数-1」会被当成【入场曲】收进 `onPlay`，
护符登场瞬间就白减格数。提取器注册处用 `when === '打出时' ? [] : …` 挡掉。

与纹章通道的**刻意差别**：纹章归零是「时间到」——移出纹章区 + `expired`，**不进** `selfDeaths`；
护符归零是被破坏——进 `selfDeaths`，走收尸路径，触发【谢幕曲】、给对手记破坏数。

覆盖到的卡（12 张，其中 2 张不在缺口台账里，属普查的额外收获）：

| 形态 | 卡 |
|---|---|
| 倒计数 -N（固定值） | 10061210 投影鸟像(-2)、10062210 羽翼石像(-1)、10161210 祥和的教会(-1)、10163210 野兽公主的誓约(-1)、10362220 羽翼狮子像(-1)、10661210 污浊的圣水(-1)、10961210 咆哮圣堂(-3) |
| 倒计数 +N | 10703210 巴别隆城(+1) |
| 倒计数 -X，X = 自己的纹章数 | 10362210 安息的神殿、10363210 闪耀的失意 |
| 其他时点（非启动） | 10503210 大游戏世界（自己使用其他卡牌时 -1）、90021210 令人战栗的海盗旗（自己使用法术时 -1） |

刻意**不收**的三类主语（它们各有承载者，塞本护符会改错对象）：
`自己的『纹章：X』的倒计数±N`、`自己的所有纹章的倒计数+N`、`自己的战场上的(随机1张|所有)『X』的倒计数±N`。

### 顺带发现（未修，已记档）

主文本扫描不分【启动】正文，导致 8 张启动卡把启动效果也写进了 `onPlay`。
其中 `10463210 蕾·菲耶的宝石`（`【启动】破坏本卡牌。【模式】…`）最可疑：
它没有任何【入场曲】标记，`onPlay.modes` 会在**打出时**就被结算，而启动时还要再破坏自己一次。
修它需要对【启动】块做时点切分，超出本轮范围。

## 2026-10-25 · 【谢幕曲】5 张 → 0 张

| id | 名称 | 卡面 | 落点 |
|---|---|---|---|
| 10162130 | 大地守护神·米维 | 谢幕曲：召唤名册中费用最高的护符 | `lastWords.summonAmuletByRoster [{pickCount:1,count:1,pickMode:'maxCost'}]` |
| 10663210 | 崇高的天书 | 吟唱 2；谢幕曲：召唤名册中 2 费以下且带【谢幕曲】的护符 | `lastWords.summonAmuletByRoster [{…,costMax:2,keyword:'谢幕曲'}]` + `countdown:2` |
| 10152130 | 怪奇探索者·尤娜 | 谢幕曲：怨灵 + 蝙蝠入手 | `lastWords.toHand`（2 张具名） |
| 10312120 | 树海的战士 | 谢幕曲：森林的奥秘 + 妖精入手 | `lastWords.toHand`（2 张具名） |
| 90054130 | 一尾狐 | 谢幕曲：随机 1 个『双轮夜行·吟雪&夕月』+1/+0 | `lastWords.buff {where.name}` |
| 10664110 | 崇高的憎恶·康蒂玛 | 入场曲（非谢幕曲）：召唤名册中 2 费以下带【谢幕曲】的护符 | `onPlay.summonAmuletByRoster`（此卡原已入库，本轮只修提取器） |

### 新增能力：`pickMode:'maxCost'`

「名册中**费用最高**的 1 张」既不是固定 `costMax`（那是有上限，不是取最高），也不能靠随机填补：
省略 `costMax` 语义是「不限费用」，随机抽一张等于算错。故新增取法维度，三层接通：

| 段 | 位置 | 职责 |
|---|---|---|
| 提取 | `extractSummonAmuletByRoster` | 只有「费用最高的」这一句式产出 `pickMode:'maxCost'` |
| 展开 | `src/core/effects.js:850-859` | **白名单校验**：只认 `'maxCost'`，其余丢弃而不是透传（防止卡面笔误变成静默乱抽） |
| 结算 | `src/adapter/mock-game.js:638-650` | 先 `Math.max` 求出费用上限那一档，把候选池收窄到同档再随机 |

`src/core/legality.js` 依旧**故意不结算** `summonAmuletByRoster`（与 `deckAdd`/`fromDestroyed` 同列）：
浅模拟不填这个 op，只影响 mock 回放保真度，不影响 AI 评分。

### 本轮同时清掉的 A 类（13 张）

A 类 = 提取器早已能产出、只是库里的 `effects` 没跟上。dry-run 逐条比对卡面后一次性 merge：

| 时点 | 卡 |
|---|---|
| `onPlay`（『』卡名 toHand） | 10171320 创造物充能、10172110 抗争领袖·露琪娜、10173110 决心之誓·米莉亚姆、10173140 改境的天宫·阿洛艾特、10271210 创造物弹射器、10323110 篡夺的团结者 |
| `onPlay`（护符数 ≥3 门槛） | 10761110 营利支援者（召唤自身）、10762110 神圣策划人（选定敌随从 5 伤）、10763110 审理的守卫（自进化 + 【屏障】） |
| `onEvolve` | 10324120 空绝的显现·奥克托丽丝（黄金短剑 + 黄金项链） |
| `lastWords` | 10152130、10312120、90054130（见上表） |

归零后共 148 张缺口（入场曲 96 / 进化时 30 / 超进化时 20 / 启动 2），A 类 0 张。
连带收益：`10852120`、`10912120` 成了**仅剩的两张**「指针型却缺 `onPlay`」的卡（`10173110` 已补）。

## 2026-10-26 · 【超进化时】7 张 → 0 张

最后 7 张超进化时空缺全部补上。顺带发现 `10214120 缠绕密林·丽梅格` 的【入场曲】也一直
没落库（之前的批次只注意到它的超进化时那句），所以本轮实际动了 **8 个槽位**：
`onSuperEvolve` 7 张 + `onPlay` 1 张。合计缺口 100 → 92（入场曲 55 → 54 / 超进化时 7 → 0，
其余时点不动，新增缺口 0）。

| id | 名称 | 卡面（`<sev>` 段） | 落点 |
|---|---|---|---|
| 10052120 | 多情的唤灵师 | 使其获得【虹吸】 | `onSuperEvolve.grant` `to:selfFollowerAll` `where:{nameIncludes:'怨灵'}` `count:2` `limit:2` |
| 10214120 | 缠绕密林·丽梅格 | 选择对手战场 2 个随从，使其获得「回合结束时对本方主战者 1 伤、对本随从 2 伤」 | `onSuperEvolve.grantTurnEnd` `to:enemyFollowerChosen` `count:2` `leader:1` `unit:2`；另补 `onPlay.grant` `keyword:'无法攻击随从或主战者'` `until:'foeTurnEnd'` |
| 10543110 | 破灭屠戮者 | 使自己牌组中费用 1/3/5/7/9 的卡**消失**；对敌全场分配 X 伤，X＝因本能力消失的张数 | `onSuperEvolve.vanishDeck {costs:[1,3,5,7,9]}` + `damage {to:'enemyFollowerAll', distribute:true, amountSpec:{ref:'deckVanished'}}` |
| 10572110 | 新时代地理学者 | 选择自己手牌中 1 张 5 费以下创造物·随从，召唤对应数量的**复制**随从 | `onSuperEvolve.summonHandCopy` `where:{maxCost:5, tribe:'创造物'}` `count:1` |
| 10664110 | 崇高的憎恶·康蒂玛 | 选择战场上 1 张其他卡牌破坏；**若选了〔自己的护符〕**则对敌全场 3 伤 | `onSuperEvolve.destroy {to:'boardCardChosen', count:1, selfAmuletFirst:true}` + `damage {requiresPrevSelfAmulet:true}` |
| 10774120 | 奋厉追赶·米乌 | 若本场对战中**进入战场的**自己的创造物·随从为 3 种以上，本随从获得【疾驰】 | `onSuperEvolve.grant {to:'selfUnit', gate:{src:'enterTribeDistinct', tribe:'创造物', min:3}}` |
| 10933110 | 陶醉的才女 | 若已与本卡【融合】，选择自己战场 1 个『沉溺的实验体』使其获得【虹吸】 | `onSuperEvolve.grant {to:'selfFollowerChosen', where:{name:'沉溺的实验体'}, count:1, gate:{src:'sourceFused', min:1}}` |

**这 8 个槽位是人工判定后直接写进 `data/cards/sv-cards.json` 的**：`tools/wb/extract-effects.js`
不认识这些句式（`vanishDeck` / `summonHandCopy` / `selfAmuletFirst` 在提取器里搜不到），因此
dry-run/merge 路径既不会重复产出、也不会覆盖它们——反过来，日后若要重跑 merge，必须确认
这四个键与两个新 gate 不会被抹掉。

### 新增通道：`vanishDeck`（牌库消失，且能当 X 用）

| 段 | 位置 | 职责 |
|---|---|---|
| 提取 | 无（人工写库） | 只有 `{costs:[…]}` 一种形态；费用读 `originalCost ?? cost` |
| 展开 | `src/core/effects.js` · `expandEffects` | 数组 → `{op:'vanishDeck', to:'selfDeck', costs}`；分支插在 `expire` 之前（发射顺序固定） |
| 结算 | `src/core/deck.js` · `applyDeckOps` | `vanishByCost` 倒序 splice 直接删卡，返回消失张数 |
| 人数 | `src/core/damage.js` · `evalAmount` | 新 ref `'deckVanished'`，值经 `applyDamageOps` 的 `opts.extras` 传入 |

三条硬约束：

1. **消失 ≠ 破坏**。不进墓地、不触发【谢幕曲】、不计入「被破坏」，所以 `vanishByCost` 直接
   对牌堆 splice，绝不能绕进 `settleDeaths`/破坏流水线。
2. **同一条能力的 X 必须先结算**。`onSuperEvolve` 的两个键之间没有顺序保证，而伤害要读
   本能力刚产生的 X，所以 `resolveEvolveOps` 先单独跑一遍 `applyDeckOps(..., {only:'vanishDeck'})`
   取 `vanished`，再把它当 `extras` 喂给伤害结算。`only` 过滤器存在的唯一目的就是防止
   这一跑把 `deckBuff` 结算两次——不是通用开关。
3. **`src/core/legality.js` 故意不镜像牌库**（文件头已声明：浅模拟只看 `deckCount`），
   所以 `deckVanished` 在浅模拟里恒为 0。两个引擎同样低估这一句，属于已知取舍。

### 新增通道：`summonHandCopy`（召唤手牌同名复制，**不消耗手牌**）

卡面是「召唤…复制随从」，手牌那张卡仍然留在手里——这是玩家给定的语义，所以
`summonHandCopy` 与 `summonHand`（会把手牌里的卡拿走）必须是两个 op。字段：
`where:{maxCost, tribe}` 选牌、`count` 张数。选不到合格手牌时整条 op 静默不结算。

### 新增 gate 来源：`enterTribeDistinct`（本场对战入场种类数）

`player.enterLog`：`卡名 → 入场那一刻的种族数组`，挂在 `bumpCounters` 的 `UNIT_ENTER`
分支上（所以召唤/亡者召还/瞬念召唤都算，与【协作】同源）。种族在入场时抄一份，因为单位
后来的 `tribe` 可能被效果改掉。

**为什么不复用 `enter:卡名` 计数**：那个数的是「从手牌打出这张卡的次数」，而这里要的是
**去重后的种类数**——同一张创造物进两次仍然只算 1 种，用 +1 计数会把种类数放大。
`gatePasses` 的 `enterTribeDistinct` 遍历 `enterLog` 求集合大小。两个引擎共用
`bumpCounters`，所以 `legality.js` 自动同步。

### 复用的既有机制（本批没写新引擎代码）

- **康蒂玛**：`destroy.to:'boardCardChosen'` + 每卡开关 `selfAmuletFirst`（自动降级时优先拆
  自己的护符，玩家显式 `chosenTarget` 仍然优先），后续伤害用 `requiresPrevSelfAmulet` 读
  「上一句是否真拆了自己的护符」。护符 `life` 恒为 0，判存活一律看 `destroyed` 标记。
- **丽梅格**：「对手的回合结束前」= `applyGrantOp` 的 `until` → `tempGrants`，由
  `revertTempBuffs` 在持有者自己回合结束时清掉；「回合结束时对自己 1 伤」= `grantTurnEnd`
  的一次性债务（`turnEndHurt`），在持有者回合结束、`onTurnEnd` 之前结算。
- **陶醉的才女**：【融合】门槛走既有 `sourceFused`（读单位上的 `fusedCount`）。
- **多情的唤灵师**：「其」= 那句召唤出来的两个怨灵（玩家明确指定），用 `where.nameIncludes`
  圈定怨灵，`count:2` + `limit:2` 防止把别的随从也加上【虹吸】。

### 顺带修掉两处 AI 引擎缺陷（探针 `_probe_sev7_d.mjs` 逼出来的）

1. `chooseOpponentAction` 会挑一个攻击被（刚获得的）「无法攻击随从或主战者」封死的单位，
   造成假 AI 做出非法动作。
2. `runOpponentTurn` 在动作失败时 `break` 直接返回，**从不发 `END_TURN`**，于是
   `resolveTurnEnd(…, 'opponent')` 永不执行——`revertTempBuffs`、`turnEndHurt` 这些回合结束
   结算全部静默跳过。

结论写进引擎：一个 AI 回合的 `END_TURN` 结算是**规则**而不是 AI 的选择，所以循环提前退出时
强制补发 `{type:'END_TURN'}`。这两处只有在探针真正驱动一遍对手回合时才会暴露。

### 门禁

`smoke.js` 270/0、`_sweep.mjs` 194 探针 / 0 失败；本批新增 `_probe_sev7_e.mjs`（16/0，
牌库 1/3/5/7/9 消失 6 张 → X=6 全部落到随从、主战者不掉血、消失卡不进自己墓地，以及
牌库无合格卡时 X=0 零伤害）。

---

## 2026-10-26 · 【入场曲】54 张缺口分档

`docs/text-gaps.md` 里入场曲缺口从 55 降到 54 之后，把剩下这 54 张按「差什么」分档。
判据只有一条：**引擎侧现在有没有这条通道**。分档不是难度排队，而是「补之前要先动哪一层」。
明细正文见 `logs/_gaps_onplay_dump.md`（54 张的卡面原文 + 现有 effects 键）。

| 档 | 张数 | 含义 |
| --- | --- | --- |
| A | 12 | 词表 / ref / op 全都现成，只写 JSON |
| B | 20 | 加一个 ref / gate / 目标词，或一个窄 op |
| C | 13 | 要新机制或牌库·墓地操作 |
| D | 5 | 要「手牌目标维度」整条通道（通道形状已落地，缺 `handCardChosen` 类 op，见文末） |
| E | 3 | 判定不做（缺规则层或属隐藏信息） |
| F | 1 | bounce 家族，已有裁决在等 |

### A 档：零引擎改动（12）

`10261120` 恶意的神谕·达姆斯（`expire{mode:'destroy'}`）、`10274120` 精神武艺·迦尔拉
（`summonHandCopy`）、`10301110` 涸绝的使徒（`buff` + `boardCardChosen`）、
`10371110` 破坏的肯定者（`selfOtherCardCount` + `selfOtherCardAll`）、
`10372210` 破坏的荒野、`10573110` 神经遮蔽者（`restore{what:'pp'}` + `selfOtherCardCount`）、
`10622120` 猫人水手（`where.minHealth/maxHealth`）、`10663210` 崇高的天书、
`10664120` 古旧天书·莲妥丝、`10671120` 聪明的创造者（`summon.keywords`）、
`10672120` 胆小鬼先锋（`where.maxHealth`）、`10963210` 神纹誓言（`destroy:allFollower`）。

### B 档：加一个 ref / gate / 目标词（20）

新 `evalAmount` ref：`10114130` 起源剑师·阿玛兹（手牌妖精随从数）、
`10132130` 玛纳利亚的学生·威廉 与 `10834110` 恩爱的大地（魔力增幅 `x`）、
`10133110` 黎明炼金术师·诺诺（土之印数，`dynamic.js` 已有 `earthSigilTotal`）、
`10774110` 虚刻的安纳提玛·斯卡雷特（创造物种类，`enterLog` 已有）、
`10844110` 反照的赤红（其他同名张数，`enter:卡名` 已有但含自身）。

新 gate：`10521120` 烟管美玉（手牌法术数）、`10304120` 涸绝的显现·吉尔内莉莎（双方 PP）、
`10331110` / `10333110` 真理的肯定者·团结者（本卡费用不为 N）、`10113110` 纯洁冰晶·莉莉
（【连击_3】，`combo` 目前没有 gate 源）。

新 op / 词：`10011120` 流浪兽人（连击+1）、`10152210` 瞑地的陵园 与 `10153120` 燃烧魔剑·欧特鲁斯
（墓场+N）、`10113110`（生命值变为 1，缺 `setHealth`）、`10711110` 巨型熊 与 `10333110`（召唤自身复制，
缺 `selfCopy`）、`10341120` 风雪龙人（`where.damaged`）、`10553110` 致命掠夺者
（`transform:otherFollowerAll`）、`10852120` 黑暗骑士·玛莎 与 `90004130` 边狱的邪祟
（「随从 + 主战者」复合目标词）、`10174130` 增幅加速·洛拉米亚（`summonHandCopy` 的 count 放宽到 3）。

### C 档：要新机制（13）

牌库动作：`10244120` 绚丽凤凰·小凤（牌组全体费用减半）、`10303210` 试炼的石板（牌组去重）、
`10111140` 勤劳的蚂蚱（按费用检索抽取）、`10971110` / `10972110`（牌组无重复卡 gate，浅模拟读不到牌库）、
`10932120` 高洁哲学家 与 `10554120` 奥夜花·释藤（手牌全部返回牌组 + 抽 X，X=返回张数）。

X 的取值来源：`10163110` 终焉的白骨圣堂之主（X=本能力破坏的护符数，要走 `deckVanished` 那种
`extras` 通道）、`10324110` 篡夺的继承者·辛瑟莱兹（融合**种类**数，现在只有张数）、
`10373110` 破坏的团结者（随机 X 个的 count 动态化）。

新概念：`10433110` 缅怀之火·埃尔默特 与 `10474120` 唯一王者·别西卜（「失去所有能力」= silence）、
`10474120` 还有主战者「受到的伤害+1」易伤标记、`10604110` 恐惧的象征（4 选 2 随机 + 递归发动入场曲）。

### D 档：手牌目标维度（5）

`10114120` 丰丽的玫瑰皇后、`10272110` 心灵屠戮者·菲亚、`10334120` 绝尽的显现·莱奥
（三张都是**手牌变身**）、`10473110` 卡西乌斯（选手牌创造物并读它的攻击力）、
`10621120` 懒惰女仆（选手牌 1 张回牌组 + 按职业和类型抽）。
这条通道的价值不在 5 张卡，而在「选一张手牌」此后会成为一类常见句式。

> 2026-10-26 更新：**通道形状已落地**（见文末「列表选择」一节）——动作字段
> `targetHandIndex` + `summonHandCopyPool` 共享池 + `splice` 下标换算。
> 但 D 档本身**没解锁**：它们要的是手牌变身 / 读手牌攻击力 / 把手牌洗回牌组，
> 也就是一个新的 `handCardChosen` op 及其结算，而不是「召唤手牌复制」那条已有通道。

### E 档：判定不做（3）

- `10104120` 终极之罪·深渊之主：牌组变为『启示录牌组』——那张牌表没有任何来源，写不出来。
- `10354110` 混融的继承者·莎木·纳克雅：信仰值 / 【模式】是侵蚀者职业的独立规则层，引擎里没有。
- `10912120` 温泉度假猴：把**对手手牌**的复制加入手牌——要读对手手牌内容，属隐藏信息。
  与「被侵略的世界」同一裁决：全知不是效果。

### F 档：已有裁决（1）

`10112130` 年幼宝石兽：「选择自己的战场上的其他卡牌返回手牌」——目标区跨 `board`/`amulets`
两个数组，`chosenTarget` 索引会有两义，等跨区的 `selfCardChosen` 落地后与
`10012310` / `10112130` / `10113210` / `10412110` 一起收。

## 2026-10-26 · A 档 12 张落地（含**并非零引擎改动**的更正）

入场曲缺口 54 → **42**，合计 92 → **80**（`docs/text-gaps.md` 已重生成）。
12 张全部写入卡库，探针 `logs/_probe_onplay_a.mjs` 12 组 32 项全绿，
回归：`test/smoke.js` 270/0、`logs/_sweep.mjs` 195/0、`logs/_probe_effect_consumers.mjs` 17/0。

### 更正：这一批最初按「零引擎改动」报给你，是错的

当时只核了「`expandEffects` 有没有对应的展开分支」，漏核了**结算侧会不会读**。
`expandEffects` 是白名单式构造器——不认识的来源键会静默产出 0 条 op，反过来
「展得出来、没人消费」同样静默无效。这一批实际改了引擎 6 处：

1. **`seq`（`src/core/effects.js` + `damage.js`）**：同一批 op 的结算顺序原本固定为
   展开顺序（damage → setAttack → destroy → …），`10371110` 破坏的肯定者要求
   「X=其他卡牌数」在**毁场之前**求值，数据层无解（X 的 op 被求值时场面已空 → X=0）。
   加 `seq` 数字后由 `applyDamageOps` 稳定排序（无 `seq` 的批次顺序字节不变）。
2. **`zone:'own'`（destroy）**：`10372210` 破坏的荒野是「自己的战场上的 1 张其他卡牌」，
   原来的 `boardCardChosen` 一律挑对手随从，方向是反的。
3. **`excludeSelf`（destroy）**：同一张卡的「其他」必须排除入场者本身。
4. **`restore.amountSpec`**：`10573110` 神经遮蔽者的「回复X点，X=其他随从数」——
   回复分支原来只吃字面 amount，`amount=0` 还会提前 return，X 根本没有物化时机。
   现在 `ppSpec` 与伤害类 X 同一条 `evalAmount` 通道。
5. **`evalAmount` 新增来源 `selfOtherFollowerCount`**：只数随从、排除自己，不等于
   `selfBoardCount`（后者含护符/含自己）。
6. **mock 结算通道补两处漏**（`src/adapter/mock-game.js`）：
   - `resolveSummonHandCopyOps` 原来只在 `resolveEvolveOps`（进化时）里被调用，
     **入场曲路径没有消费者** → `10274120` 精神武艺·迦尔拉会是一张纯哑弹。
   - 护符打出时 `selfUnit` 一直是 `null`（只有随从分支赋过值），
     `selfAmuletFirst` 的「其他」因此无从排除自己 → `10663210` 崇高的天书会把自己炸掉。

### 顺带记录的语义

- `10261120` 恶意的神谕·达姆斯的到期债挂在**被标记的那个单位**上，`at:'ownTurnEnd'`
  相对它自己的回合结束；`mode:'destroy'` 走破坏口径（进墓地、能触发谢幕曲），
  要消失就写 `mode:'vanish'`。探针断言因此分两段：打出后当场不破坏、回合结束后才落地。
- `10274120` 的「复制」语义已定：**不拿走手牌**。这条 op 只在 adapter 有实现，
  浅模拟（`core/legality.js`）不读手牌内容，按「漏算」处理，不按「算错」。
- `10664120` 古旧天书·莲妥丝 `count:3` 走的是 `boardCardChosen` 的自动降级池
  （残血优先），比卡面的「自由选择 3 张」**更强**。已知偏差，等手牌/跨区选择通道落地时一起收。

## 2026-10-26 · 列表选择：「从手牌里挑哪一张」成为决策维度

卡面「选择自己的手牌中的 1 张…」此前是**引擎替玩家挑**（费用最高的那张）。
现在它是和「选哪个战场随从」并列的独立决策维度：

| 落点 | 内容 |
| --- | --- |
| 动作字段 | `targetHandIndex`（打出**前**的手牌下标） |
| 去重键 | `types.js:actionKey` 追加 `:H<n>`（大写 `H`，与融合材料的小写 `:h<handIndex>` 不相撞） |
| 共享池 | `core/dynamic.js:summonHandCopyPool(entries, where)`——浅模拟与真引擎**必须**共用，否则会出现「候选认为这张合格、引擎挑那张」的静默分叉 |
| 枚举 | `core/legality.js:handCopyChoicesOf`，与战场目标取**笛卡尔积**（每个战场目标 × 每张合格手牌） |
| 结算 | `mock-game.js:resolveSummonHandCopyOps(..., chosenHandIndex)`：把选中的条目提到池首，非法/越界静默回落 |

### 为什么不新增一个目标词

`summonHandCopy` 是一个 **op kind**，不是 `to` 目标词。走词表要同时改
`expandEffects` 的展开白名单与 `DESTROY_TARGETS` 之类的冻结词表，而收益只是换个名字；
加动作字段则一行 `actionKey` 就够，且老的「不带选择」动作形状依然有效。

### 两个必须记住的坑

1. **下标会挪位。** `PLAY_CARD` 在结算入场曲**之前**就把打出的那张从手牌 `splice` 掉了，
   所以动作里记的下标必须先换算：`targetHandIndex > action.handIndex ? -1 : 原值`。
   漏了这步，「挑右边那张」会静默指向左边那张，而且不报错——探针专门锁了这一点。
2. **假 AI 不受影响。** `chooseOpponentAction` 构造的 `PLAY_CARD` 不带 `targetHandIndex`，
   走的是「费用最高」的默认口径；`applyToSide` 不查合法集，所以不会像当年
   「AI 挑了个被拒绝的动作 → 整回合停摆」那样连锁崩掉。

### 边界（刻意不做）

- 只接了 `effects.onPlay.summonHandCopy`。爆能段 / 模式分支里的同名 op 没有活卡，
  不猜——「漏一个维度是已知偏差，编一个假维度是算错」。
- `count > 1` 仍是「池前 N 张各 1 张」，卡面「该随从的 N 个复制」这个偏差原样保留，
  不借这次改动顺手重定义。
- 浅模拟只用**快照**手牌判合格性（`cost`/`type`/`tribe`/`cls` 都在 `HandCard` 里，
  不需要卡库），但仍不结算召唤本身——复制不出现在浅模拟的场面上，按漏算处理。

### D 档 5 张并没有因此解锁

D 档要的是别的东西：三张**手牌变身**、`10473110` 要**读手牌里那张的攻击力**、
`10621120` 要**把指定手牌洗回牌组**。这些都需要一个 `handCardChosen` 类的 op 及其结算，
而不是「召唤手牌复制」这条已经存在的通道。这次落地的是**通道形状**（动作字段 + 共享池 +
下标换算），D 档复用它即可，但 op 与结算还得逐个写。

回归：`logs/_probe_handchoose.mjs` 13/0（枚举/结算/向后兼容/无合格手牌四段）、
`test/smoke.js` 270/0、`logs/_sweep.mjs` 196/0（新探针被自动纳入）、
`logs/_probe_onplay_a.mjs` 32/0。

## 2026-10-26 · B 档 1–15 张落地（三批）

入场曲缺口 54 → **28**，合计 80 → **66**（`docs/text-gaps.md` 已重生成）。
15 张写入卡库，分三批打补丁（`sv-cards.json.bak-onplay-b1-*` / `-b2a-*` / `-b2b-*`），
每批都做了「全字段 diff vs 备份」：只允许 `effects.onPlay` 变，其余字段零改动。

回归：`logs/_probe_onplay_b2a.mjs` 22/0、`logs/_probe_onplay_b2b.mjs` 20/0、
`test/smoke.js` 270/0、`logs/_sweep.mjs` 199/0。

### 引擎改动 3 处（都不是零改动）

1. **`cardCostNot` 的位置是错的**（`core/dynamic.js`）。它原本排在
   `const min = Number(gate.min); if (!Number.isFinite(min)) return false;` **之后**，
   而这个门槛判的是 `value` 不是 `min` → 恒 false，永远不成立而且**不报错**。
   已把它整段上移到 min 守卫之前，并留注释。`10331110` / `10333110` 靠它才活。
2. **`selfCopy` 首版探针是假阴性**。`expandEffects(effects, opts)` 的第一个参数是
   **整张卡的效果对象**，时点由 `opts.phase` 选；直接传 `{selfCopy:[…]}` 会静默返回 `[]`
   ——和「分支没写」看起来一模一样。诊断脚本同时测 `{summon:…}` 也返回 `[]`，
   才把它定位成调用约定问题而不是死分支。
3. **新 op `setHealth`**（莉莉「使其生命值变为1」）：
   `effects.js` 展开分支 + `damage.js:applySetHealthOp` + 派发 + `legality.js:CHOSEN_FIELDS`
   追加 `'setHealth'`（否则浅模拟枚举不到这个目标维度）。

### `pin` 是选择通道的唯一入口（新坑）

`expandEffects` **不会**把玩家的 `chosenTarget` 自动贴到每个 op 上，每个分支得自己调
`pin(op, to)`。`setHealth` 第一版漏了它：op 里没有 `chosenTarget`，结算端静默降级成
「替玩家挑攻击力最高的那只」——探针里表现为「`targetIndex=1` 却改了第 1 只」。
现已补上，`targetIndex=0/1` 双向锁死。

顺带发现：**`setAttack` 分支至今没有 `pin`**。它词表里带 `*Chosen` 目标，但展开结果
永远不带选择，一律降级。目前没有活卡用 `setAttack` + `*Chosen`（库里只有
`enemyFollowerAll` 类用法），所以按「无活卡不猜」记账，等第一张真卡出现时一起修。

### 语义裁决（写进数据的理由）

- **「墓场 +N」= `counter shadow`**。`data/rulesets/svwb.json` 里 `shadow` 的 `label`
  就是「墓地」，`inc` 是 `UNIT_DEATH`、`scope` 是 game——它就是墓场计数器本身，
  所以 `10153120` 不需要任何新 op，只写 `counter`。
- **「【连击】+1」的净增量是 +2**。`combo` 的 `inc: PLAY_CARD` 在入场曲**之后**累加，
  所以 `10011120` 打出时效果先 +1、本卡再 +1。探针锁的是净结果（0 → 2、5 → 7），
  不是「效果那一次到底加没加」——后者会被累加顺序掩盖。
- **`setHealth` 不动 `maxHealth`**。卡面写的是生命值，不是上限；压上限会让之后任何
  「回复生命值」被上限挡住，是**误算**而不是漏算。`health < 1` 一律不展开：
  卡面没有「变为 0」的句式，遇到就是数据错，宁可不结算，也不留 0 血僵尸。

### 本批仍然存在的已知偏差

- `10304120` / `10664120` 这类 `boardCardChosen` 的「其他随从」（敌我各半）只从
  对手随从里挑，与 `10301110` 同一条管线，等跨区选择通道。
- `10711110` 巨型熊的「受到的 4 点或以上伤害变为 3 点」是静态能力，不在本批
  （入场曲只管召唤复制），库里也没有对应字段——复制体与本体因此都不减伤。

### 剩下的 5 张

`10152210` 瞑地的陵园实际是【启动】（不在入场曲批内，转启动档）；
`10341120` / `10553110` / `10852120` / `90004130` / `10174130` 在下一批，
分别需要「受伤随从」破坏目标词、`otherFollowerAll` 的 transform、复合目标
（随从全体 + 主战者）、`summonHandCopy` 的池过滤 + `count`。

## 2026-10-26 · B 档 16–20 张 + 陵园的入场曲（B3 批）

入场曲缺口 28 → **22**，合计 66 → **60**（`docs/text-gaps.md` 已重生成）。
6 张写入卡库（`sv-cards.json.bak-onplay-b3-2026-10-26T11-35-42-193Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变，`10152210` 的 `effects.activate` 原样保留。

`10152210` 瞑地的陵园是**护符**，卡面同时有【入场曲】（墓场 +2）与【启动】（破坏本卡＋召唤 2 怨灵）。
本轮只补入场曲，「启动」仍留在启动档的 6 张缺口里——**这不是把那张卡标成已完成**。

回归：`logs/_probe_onplay_b3.mjs` 39/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 200/0、
`logs/_probe_c2_evolve.mjs` 53/0（该探针里「指针型缺 onPlay」的清单随之过期，已从 2 张改成 1 张，
并加了一条反向守卫，防止补齐的卡退回空重放）。

### 引擎改动 3 处

1. **`where.damaged` 谓词**（`core/effects.js:whereOf` + `core/damage.js:filterPool`）。
   「受伤的随从」此前没有任何表达方式：`where` 的白名单只有攻/血上下限、`lastWords`、`tribe`、
   `name`、`nameIncludes`，写别的键会被**静默忽略**——过滤条件整体失效，`destroy.enemyFollowerAll`
   就会从「只拆受伤的」变成「拆光对手全场」，是**放大**方向的静默错误，比漏算危险。
   语义取 `hp < maxHealth`；**缺 `maxHealth` 时判为「未受伤」**（少算方向：宁可不拆，也不多拆）。
2. **`otherFollowerAll` 进 `TRANSFORM_TARGETS`**，`applyTransformOp` 抽出内层 `morph(u)` 后新增一支：
   遍历 `self.board + foe.board`，按**对象引用**排除入场者本身（不用 uid 判等，理由同
   `damage.otherFollowerAll`：浅模拟与引擎的 uid 命名规则不同，撞名会静默漏掉一半）。
   顺带记账：`applyDestroyOp` 里同名的 `otherFollowerAll` 至今**不查 `poolForCls`**，
   与 transform 这一支行为不一致——目前没有活卡踩到，留到跨区选择通道一起收。
3. **`damage` 的「指定目标 + `count`」补足**（`core/damage.js:applyDamageOp`）。
   `count` 原先只在**没有**玩家选择时（自动降级路径）被读取；一旦 `chosenUnit` 命中就直接
   `strike(pinned)` 然后 `break`，「选择 2 个随从造成 6 点」因此只打死 1 只——目标**数量**
   是卡面写死的硬规则，这属于纯粹的少算，已改为「打 pinned + 从剩余池里补 `count-1` 只」。
   补的是**挨打的是谁**（沿用 `pickTargets` 的低血优先），不是猜玩家本想选谁。
   枚举侧的偏差仍在：浅模拟 `targetChoicesOf` 只给单索引，玩家侧「选 2 只」这个决策维度
   还没有——记作已知偏差，等 `count > 1` 的多选通道一起做。

### 新增探针口子：`setUnitHealth(side, index, value)`

「受伤的随从」这类卡面**必须**有受伤样本才能验，而满血摆上去的单位怎么打都造不出这个状态；
靠真实战斗去蹭伤会让断言跟着攻击结算、屏障、交战顺序一起漂移。这个口子只写**当前**血量、
不动上限（动上限就不是「受伤」而是「被削弱」，测的就不是同一件事），与 `setLeaderHealth`
同一性质，只在 mock adapter 里存在，不改任何规则。

### 已知偏差（本批新增，均为静默型）

- **`10852120` 玛莎的 `keywords` 是空数组**，卡面 `text` 却以「【入场曲】」开头。这是元数据缺陷，
  不是数据补丁能顺手改的：`keywords` 是提取器的产物，手改会让「关键词 ↔ effects」一致性台账失真。
  判据一律取 `text`（`logs/_audit_text_gaps.mjs` 就是这么数的），所以缺口台账不受影响。
- **`10553110` 掠夺者的静态能力没实现**：「『骸骨士兵』被破坏时，回复自己的主战者 1 点生命值。」
  引擎没有「成为某 token 的死亡监听者」这种静态触发通道，变身产生的骸骨士兵也不带效果。
  它与入场曲同批出现但**不属于入场曲**，按「无通道不猜」记账。
- **`10174130` 洛拉米娅的超进化时 `cls:'创造物'` 是静默 no-op**。「创造物」是 **tribe**
  （`tribeIds:[14]`），不是职业名，而 `cls` 比的是职业（复仇者/皇家/…）→ 零匹配。
  这张卡是既有数据，不属本轮改动范围，但它和本轮入场曲的 `tribe` 过滤正好是同一个坑的两面，
  留作待修项（改法：buff 的 `selfFollowerAll` 支持 `where.tribe`）。

## 2026-10-26 · C 档 1–3 张的入场曲（C1 批）

入场曲缺口 22 → **19**，合计 60 → **57**（`docs/text-gaps.md` 已重生成）。
3 张写入卡库（`sv-cards.json.bak-onplay-c1-2026-10-26T15-50-33-529Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变，`10324110` 的 `effects.fusion` 与
`onSuperEvolve.replayOnPlay` 原样保留。

| 卡 | 效果 | 门槛/参数 |
| --- | --- | --- |
| `10971110` 青锈小卒 | 对 1 个对手随从 5 伤 | `gate:{src:'deckUnique'}` |
| `10972110` 锻磨保镖 | 对 1 个对手随从 4 伤 + 主战者回复 4 | 两条 op **都**挂 `deckUnique` |
| `10324110` 篡夺的继承者·辛瑟莱兹 | 对手随从全体 X 伤 + 对手主战者 X 伤 | `amountSpec:{ref:'fusionKindCount'}` |

### 引擎改动 4 处

1. **`deckUnique` 投影**（`adapter/mock-game.js:project` + 新 `deckIdsAreUnique` + `syncDeckProjection`）。
   「若自己的牌组中没有重复卡牌」这类条件必须读牌库，但把牌库当成**有序数组**透给决策层
   等于泄漏抽牌顺序——那是隐藏信息。所以只透一个布尔：卡牌**集合**对拥有者是可见信息，
   **顺序**不是。对手侧恒为 `null`（`project` 的 `isMe` 分支）。
   判定口径按 `cardId`（不是卡名）：任一张 id 缺失 → `false`（认不出就当有重复，漏算方向）；
   空牌库 → `true`（没有重复卡这件事为真）。同步点两处——`PLAY_CARD` 结算前与
   `settleTimingPhase` 里，各自读**当时**的牌堆，避免拿到上一步的旧值。
2. **`gateCore` 新增 `deckUnique`**（`core/dynamic.js`）。分支插在 `const min` 数值守卫**之上**：
   放它下面且判的是布尔时，会比较 `undefined >= NaN` 恒假，症状是「门槛永远不成立」且不报错。
   投影缺失同样返回 `false`——与 `handSameCost` 同一套「浅模拟只读投影」的写法。
3. **融合**种类**记账**（`card.fusedKinds`）。真引擎（mock `FUSION` 分支）与浅模拟
   （`core/legality.js` 的 `FUSION` 分支）各写一份，因为两边结算路径独立；单位生成时复制成
   `selfUnit.fusedKindCount`（`legality.js:FOLLOW` 与 adapter 的单位拷贝都要写，否则
   浅模拟里的候选评估与真对局引擎会给出不同数字，而且谁都不报错）。
   种类按 `cardId` 去重：融两张同种材料 → `fusedCount:2` 而 `fusedKindCount:1`。
4. **`evalAmount` 新增 `fusionKindCount`**（`core/damage.js`）。缺字段 → `0`（漏算方向）。
   未知 `ref` 本来就返回 `0`，所以这条 ref 若写错名字，症状是「效果静默变成 0 伤」。

### 判断：`10972110` 的回复也吃门槛

卡面第二句「回复自己的主战者 4 点生命值」在文本上可能与前半句并列（不共享条件），
本轮**选择挂上同一门槛**。理由：反向判断（无条件回复）会把 4 点回复白送给牌组有重复的局，
属**放大**方向；而挂门槛最多是少算 4 点。若日后有实卡口径证明第二句独立，
改法只需删掉 `heal` 那条 op 的 `gate`，并同步改掉 `logs/_probe_onplay_c1.mjs` 的 [2B] 断言。

### 探针：`logs/_probe_onplay_c1.mjs`（21/0）

关键的一条是**区分「种类」与「张数」**：融合 1 种 → 1 伤；跨回合再融**另一种** → 2 伤；
跨回合再融**同一种** → 仍 1 伤且 `fusedCount:2`。若把 `fused` 当 X，最后一条会变成 2 伤。
三张卡都跑正反两面（门槛成立/不成立），因为门槛类效果最常见的偏差是
「只挡伤害不挡回复」，只测正面是测不出来的。

顺带确认：`fusedThisTurn` 只限制**同一回合**内同一张卡重复融合，靠 `END_TURN` 推进到下个
我方回合后可以继续对同一张手牌融合——这符合卡面「与本卡牌融合」的多次语义，
但**单局累计上限**在规则里没有依据，记作待确认项。

### 过期基线改写（smoke 1 处）

`test/smoke.js` 里那条「认不出的条件句整段丢弃」原本就是拿「牌组中没有重复卡牌」当例子，
断言这类句子必须整段消失。C1 之后该条件**已可判定**，断言必然失败。
改法不是回退数据，而是把不变量升级成两条：该卡的效果必须提取且**每条都挂 `deckUnique`**；
再加一条引擎级守卫——认不出的 `gate.src` 必须判为**不成立**（静默 `false`，不是静默 `true`）。
后者钉的是引擎行为而不是某张卡的文本，比原来更稳。

回归：`logs/_probe_onplay_c1.mjs` 21/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 201/0。

## 2026-10-26 · C 档 4–5 张的入场曲（C2 批）

入场曲缺口 19 → **17**，合计 57 → **55**（`docs/text-gaps.md` 已重生成）。
2 张写入卡库（`sv-cards.json.bak-onplay-c2-2026-10-26T16-11-04-164Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变，`10303210` 的 `effects.activate`（费用1【启动】抽 1 张）原样保留。

| 卡 | 效果 | 新机制 |
| --- | --- | --- |
| `10303210` 试炼的石板 | 入场曲：牌组中的重复卡牌消失，各保留 1 张 | 新 op `dedupeDeck` |
| `10111140` 勤劳的蚂蚱 | 入场曲：抽取 1 张费用为 X 的随从，X =【连击】 | `draw` 的 X 费用化（`costEqSpec`） |

### 引擎改动 5 处

1. **`dedupeDeck` 展开**（`core/effects.js`）：与 `vanishDeck` 同族的新来源键，
   写成 `[{ }]` 数组只为将来能逐条挂 `gate`（与 `gateOf` 的既有写法一致）。
   注意它**必须**同时有展开分支与结算消费者——少任何一边都是静默零效果。
2. **`dedupePile`**（`core/deck.js`）：按 `cardId` 分组、**保留靠前的那张**、静默移除
   （不是破坏，不进墓地、不触发谢幕曲）。正着扫并不是随手选的：倒着扫会变成「保留靠后的那张」，
   而那会改变抽牌顺序里被保留卡的位置，属于没有依据的偏差。`applyDeckOps` 的返回值因此多一个
   `deduped`（与 `buffed` / `vanished` 并列），否则调用方无法知道实际删了几张。
3. **`costEqSpec` 搬运**（`core/effects.js` 的 `draw` 分支）：`costEq` 是等值过滤，
   X 要等结算那一刻才知道，所以展开期只记「这笔费用从哪来」，不写死数字。
4. **`costEqOf` 物化**（`core/draw.js`）：三态返回值——`undefined` 表示这条 op 没有动态费用
   （原样透传）、数字表示已物化、`null` 表示**放弃这条 op**。
   `null` 这一态是必须的：`resolveValue` 对**认不出的计数器返回 0 而不是 undefined**，
   若照抄这个值，「计数器名拼错」就会静默变成「检索 0 费随从」——把随机检索换成具体检索，
   是**算错**而不是漏算。所以先拿 `ruleset.counters`（对象，键即计数器名）做
   `hasOwnProperty` 校验，认不出整条不结算。
5. **词汇边界**：抽牌通道只认 `{counter:'…'}`，`{ref:'…'}` 是伤害通道（`evalAmount`）的词汇。
   两个通道各自带`ref`/`counter` 会让同一个 X 有两套名字要维护，所以刻意不统一；
   探针里锁了「`ref` 形式喂给抽牌通道 ⇒ 整条不结算」。

### 判断：连击的读取时点（不要「修」这个）

`mock-game.js` 的入场曲分段顺序是 `伤害/召唤 → bumpCounters('PLAY_CARD') → 检索/to-hand → resolveDrawOps`。
`resolveDrawOps` 在计数器之后，所以 `10111140` 结算抽牌时【连击】**已经含本卡**——这与真实规则
（「使用这张卡时连击+N」）一致，是**对的**。曾经看着像 off-by-one，但把抽牌段挪到 bump 之前
反而会少算 1 连击。已写进探针（连击 0 → 抽 1 费；连击 2 → 抽 3 费）。

同一段的伤害通道读的是 bump **之前**的值（历史上就存在的「漏算 1」偏差），
这条**没有**在本批改动，两批之间不要顺手对齐——一动就会改掉所有既有
「连击 N 造成伤害」卡的实际数字。

### 刻意不做 / 已知偏差

- **浅模拟不结算 `dedupeDeck`**（`core/legality.js` 不读牌库内容），与 `deckBuff` / `vanishDeck`
  同族处理。后果：在浅模拟里评估「先打石板、再打 `10971110`」时，`deckUnique` 仍是旧值（`false`），
  门槛看起来不成立——**漏算**方向。真引擎里的顺序是对的（探针 [1] 末条已验：去重后 5 点伤害落地）。
- **去重不筛选「值得留的那张」**。卡面只说「只保留 1 张」，没说留哪张；按 cardId 等价，
  留前留后规则上无差别，取「最不扰动抽牌顺序」的前一张。若日后有实卡口径要求保留特定张
  （例如保留同名里费用更低的那张），只需改 `dedupePile` 的比较函数。
- `10303210` 是**护符**，入场曲与【启动】共存；本轮只补入场曲，启动档的缺口清单不受影响。

### 探针：`logs/_probe_onplay_c2.mjs`（18/0）

四段：[0] 展开期形状 + 两条「认不出就一张都不抽」的反例（用假条目直喂 `applyDrawOps`，
不依赖卡库）；[1] 去重（4 张含 2 张重复 → 剩 2 张且 `deckUnique` 翻真、本就唯一时零删除、
空牌库不崩、与 C1 门槛联动打满 5 点）；[2] 按费用检索（连击 0/2 两个方向、
找不到匹配时不抽也不疲劳、同费用的法术不算、`costEq=0` 不等于「不过滤」）。

两条踩过的坑记在这里：**0 费随从在卡库里只有 token**（`pick` 对 0 费一档必须放开 `isToken`），
以及**靶子血量**——`10113110` 只有 3 血，挨 5 点伤害会被打死，用「血量差 = 5」去断言只会得到 3。
探针改用卡库里 `life >= 6` 的随从当靶子，并实时读初始血量（ruleset 的主战者上限是 20 而不是 30，
血线一律不许写死）。

回归：`logs/_probe_onplay_c2.mjs` 18/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 201/0。

## 2026-10-26 · C 档 6–7 张的入场曲（C3 批）

入场曲缺口 17 → **15**，合计 55 → **53**（`docs/text-gaps.md` 已重生成）。
2 张写入卡库（`sv-cards.json.bak-onplay-c3-2026-10-26T16-31-47-154Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变，`10554120` 原有的
`onSuperEvolve:{replayOnPlay:true}` 原样保留。

| 卡 | 效果 | 新机制 |
| --- | --- | --- |
| `10932120` 高洁哲学家 | 入场曲：自己所有手牌返回牌组，抽 X 张，X = 返回张数 | 新 op `returnHand`（返回+抽合段） |
| `10554120` 奥夜花·释藤 | 入场曲：**发动 2 次**「返回全部手牌并抽 X 张；之后若手牌中有 4 张以上同费卡，对对手全体随从与主战者造成 4 点伤害」 | `returnHand.repeat` + `handSameCost` 门槛 |

### 判断：返回与抽牌必须是**一条** op

这是本批唯一有争议的设计，写清理由，以免日后有人「顺手拆成两条更内聚」。

1. **X 是返回的结果**。`draw` 通道拿不到「刚刚返回了几张」这个数——它只会读计数器与常量。
   若拆成 `returnHand` + `draw:{count:X}`，X 只能写死或猜，属**算错**。
2. **「发动 2 次」会算错**。合成一条 op 时 `repeat` 在 op 内部展开成
   返回→抽→返回→抽（每轮都拿满手牌返回）；若拆成两条各带 `repeat:2`，
   按通道顺序就变成 返回→返回→抽→抽，第二轮返回时手牌**已经是空的**，X 变 0，
   最终手牌停在 0 张。探针 [4] 的「打完仍是 4 张」正是钉这一条。
3. 合段后 op 内部要按序做三件事（返回进牌库 → 洗牌 → 抽等量），
   三件事都落在这张 op 的结算里，不需要跨通道传值。

### 引擎改动 3 处

1. **`returnHandToDeck` 展开**（`core/effects.js`，紧跟 `dedupeDeck` 分支）：
   产出 `{op:'returnHand', to:'selfDeck', drawSame, gate}`，走既有的 `gateOf` + `carrySettleConds`。
   `drawSame` **缺省 false**：卡面没写「抽取」时，默认抽牌会让所有「牌返回牌组」类效果凭空多抽一手牌，
   属放大方向。探针 [0] 用 `[{}]` 直喂锁住这条默认值。
2. **`resolveReturnHandOps`**（`adapter/mock-game.js`，`PLAY_CARD` 的入场曲最前段）：
   这段只能在 adapter 里算——返回要动 `ctx.hands`（手牌内容不挂在 side 上，见 `withOwnHand`
   的隐藏信息约定）、洗牌要动 `ctx.piles`、抽牌还要接疲劳与主战者死亡判定，三样都只有这里有。
   手牌里是 `HandCard`（决策层形状）、牌库里是卡库条目，所以返回时按 `cardId` 折回卡库条目；
   折不回的（衍生物 / 已删卡）**不放回**，方向是少一张，不凭空造卡。
   洗牌复用 `shuffle(ctx.piles[side], ctx.rng)`（同种子可复现）。
3. **投影重算**：函数末尾 `syncHandProjection` + `syncDeckProjection`。
   `10554120` 尾段的 `handSameCost` 门槛读 `self.handCosts`，不重算就会判**返回前**的手牌——
   而「返回并抽牌」恰恰会换掉整手牌，这个门槛的正反两面都会被算错（不是漏算一种方向）。

### 判断：洗牌是「规则」不是「随便」

「返回牌组」在规则上就是洗入。牌库**顺序**对决策层是隐藏信息（`project` 只给张数），
但它决定接下来抽到什么，所以必须真的打乱：不洗的话返回的牌还在原处，
等于「把刚打出的那几张原封不动抽回来」，X 张白抽。这一步没有卡面依据（卡面只说返回牌组），
但两者相比，「不洗」是明确的**算错**，「洗」只是引入了引擎自身的随机实现选择。
随机源用对局种子的 LCG，重放可复现。

### 已知偏差（刻意保留）

- **`10554120` 的伤害门槛判的是两轮之后的牌手**。真实规则里第一轮的「4 点伤害」应当用
  第一轮抽完的手牌判，第二轮再判一次。当前实现把 `damage` 放在展开期由 `repeat:2` 摊平，
  两次判定都发生在 `returnHand` 的两轮全部走完之后，于是读的是同一份（第二轮后的）手牌。
  影响面：只有「第一轮凑够 4 张同费、第二轮凑不够（或反之）」的局才会差 4~8 点。
  不做修正的原因是修正它需要一个跨通道的「每轮回调」机制，而这条只影响 1 张卡；
  真要修的话，`returnHand` op 里挂一个 `afterEach` 的回调键是可行方向，但那是引擎级改造。
- **浅模拟不结算 `returnHand`**：与 `deckBuff` / `vanishDeck` / `dedupeDeck` 同族，
  `core/legality.js` 不读牌库内容，所以浅模拟里「先返回再判手牌」的后续条件句仍按原手牌算。
  方向不确定（可能多算也可能少算），但只影响候选评估，且这类卡在评估里本就被当作条件效果处理。
- `returnHand` 目前**没有疲劳可能**：X 恒等于刚放进牌库的张数，牌库至少有那么几张。
  `applyFatigue` 那一段是防御性代码（若将来出现「返回 N 张但抽 M 张」的句式才会用上），
  探针 [1]/[2]/[3] 三个用例都断言了血量不变。

### 探针：`logs/_probe_onplay_c3.mjs`（34/0）

五段：[0] 展开期形状 + `drawSame` 缺省 + 认不出的形状整段丢弃；[1] 手牌 2 张的基本盘
（手牌守恒、牌库守恒、`RETURN_HAND`/`DRAW` 事件各一条且 `count` 相等）；
[2] 手上没别的牌（X=0，一张都不抽、不发事件、不掉血）；[3] 牌库为空（X 由手牌定、不由牌库定，
不误扣疲劳）；[4] 4 张同费（两轮走完后手牌仍是 4 张 + `RETURN_HAND` 两条 + 主战者与随从各掉 8 点）；
[5] 返回后凑不够 4 张同费（返回抽牌照做，伤害整段不结算）。

踩坑记录：`Get-Content -Raw | Set-Content` 复制脚本会破坏中文源文件（本次直接把一个 `.mjs`
写成了语法错误的乱码），永远改用 `write` 重建或 `[System.IO.File]::WriteAllText`。
另外 `(Get-Content x).Count` 报的行数不可信（同一文件 `read` 报 592 行、PowerShell 报 316 行），
行数以 `read` 工具为准。

回归：`logs/_probe_onplay_c3.mjs` 34/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 203/0、
C1/C2/B2/B3 探针与 `_probe_c2_evolve`（53/0）、`_probe_effect_consumers`（17/0）全部 0 失败。

## 2026-10-26 · C 档 8–9 张的入场曲（C4 批）

入场曲缺口 15 → **13**，合计 53 → **51**（`docs/text-gaps.md` 已重生成）。
2 张写入卡库（`sv-cards.json.bak-onplay-c4-2026-10-26T16-45-24-814Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变（两张原本都是 `effects: null`）。

| 卡 | 效果 | 新机制 |
| --- | --- | --- |
| `10163110` 终焉的白骨圣堂之主 | 入场曲：破坏自己所有护符 → 对对手全体随从与主战者造成 X 点，X = 因本能力破坏的张数 | `evalAmount` 新 ref `prevDestroyed` + `seq` 提序 |
| `10373110` 破坏的团结者 | 入场曲：破坏对手随机 X 个随从（X = 自己场上其他卡牌张数）→ 破坏自己场上其他所有卡牌 | `countSpec`（已有）+ 两条 destroy 定序 |

### 判断：`prevDestroyed` 只能从「同一批的返回值」来

`10163110` 的 X 是**同一段能力前半句**的执行结果，既不在场面上、也不是任何计数器的账。
`applyDamageOps` 本来就有一个批次局部变量 `prevDestroyed`（`op.requiresPrevDestroy` 用它串线），
但它**没有**进 `evalAmount` 的视野——物化动态字段时传的是 `opts.extras`。
所以改动只有两处：`evalAmount` 加一条 `ref === 'prevDestroyed'` 读 `extras.prevDestroyed`，
物化时把局部变量并进 extras（`{...(opts.extras ?? {}), prevDestroyed}`）。

为何不把它做成「数一下场上还剩几张护符」：那样 `immuneDestroy` 的护符、破坏时被替换的护符
都会算错，而且是**算错**不是漏算。同理也不读「护符区长度差」——破坏段本身就可能被 gate 拦下。

### 判断：这里必须给 `damage` 分支加 `seq`

`effects.js` 先展开 `damage` 再展开 `destroy`，所以缺省顺序里**伤害段排在破坏段之前**。
`10163110` 恰好要求反过来（先拆护符才有 X）。原本 `seq` 只在 destroy 与 buff 分支搬运，
damage 分支不搬——不补这一行，X 恒为 0，整段伤害**静默消失**（既不报错也不缺张数统计）。
本批给 damage 分支加 `seq` 搬运，缺省仍为 `undefined`：`applyDamageOps` 只在「批次里有任何
op 带有限 seq」时才按 seq 稳定排序，没写 seq 的卡完全不受影响（探针 [0] 末条锁住这条）。

顺带记一个**不能**顺手改的相邻假设：`effects.js` 里关于「破坏段排在伤害段之后」的两处注释
（`requiresPrevSelfAmulet` 走批首预判、`willBreakSelfAmulet` 预判）都不依赖真实执行顺序，
只看「这批里有没有要拆护符的 op」，所以加 seq 不破坏它们。

### 判断：团结者的 X 数的是「卡牌」不是「随从」

`selfOtherCardCount`（其他随从 + 未过期护符，排除正在结算的这一张自己）就是卡面写的
「自己的战场上的其他卡牌张数」。若图省事只数 `board`，在带护符的场面上 X 会偏小——
**算错**。探针 [3] 特意摆 2 随从 + 1 护符、对手 4 个随从：X 含护符 → 剩 1 个；只数随从 → 剩 2 个。

顺序同理是硬规则：先按自己的场面数出 X 去打对手，再清自己的场。反过来自己先空场，X 恒为 0。
两条都是 destroy，数组顺序已对，仍显式写 seq 防止以后同批加 op 时被插队。

`pickTargets` 本身会 clamp（`i < count && pool.length > 0`），所以 X 大于对手随从数时
只破坏到没有为止，不会越界也不会把「不够」当成 0 个。

### 已知偏差（刻意保留）

- **`selfAmuletAll` / `selfOtherCardAll` 的 `killed` 直接按数组长度累加**，不像 `kill(u)` 那样
  跳过 `immuneDestroy`。当前 `data/rulesets/svwb.json` 没有任何 `immuneDestroy` 授予来源
  （全库 grep 只有消费点，没有 grant），所以今天不产生偏差；这是既有实现，本批不改，
  已记进待办。
- 团结者「随机 X 个」沿用 `pickTargets` 的按血量升序取前 X 个，不是真随机——与所有
  「随机 N 个」卡同一条保守口径（宁可少杀高血随从，不偷看 RNG）。

### 探针：`logs/_probe_onplay_c4.mjs`（26/0）

四段：[0] 展开期形状（seq 是否真的搬到 damage 上、X 的来源、以及「不写 seq 就不带 seq」的反例）；
[1] 拆 2 张护符 → 主战者与两个随从各吃 2 点，**且旁边那个自己的随从没被算进 X**（否则会打 3 点）；
[2] 没有护符 → X=0，主战者与随从一滴血都不掉（区分「按破坏数」与「按固定值」）；
[3] 团结者 X=3（2 随从 + 1 护符）→ 对手 4 个随从剩 1 个、自己只剩团结者；
[4] 自己空场 → X=0，对手两个随从一个都不死。

回归：`logs/_probe_onplay_c4.mjs` 26/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 204/0、
C1/C2/C3/B2A/B2B/B3 探针与 `_probe_c2_evolve`（53/0）、`_probe_effect_consumers`（17/0）全部 0 失败。

## 2026-10-26 · C 档第 10 张的入场曲（C5a 批：沉默机制）

入场曲缺口 13 → **12**，合计 51 → **50**（`docs/text-gaps.md` 已重生成）。
1 张写入卡库（`sv-cards.json.bak-onplay-c5a-2026-10-27T02-04-32-309Z`），
全字段 diff vs 备份：只允许 `effects.onPlay` 变，`10433110` 原有的
`onSuperEvolve.emblemGain` 原样保留（探针 [7] 双向锁住）。

| 卡 | 效果 | 新机制 |
| --- | --- | --- |
| `10433110` 缅怀之火·埃尔默特 | 入场曲：选择对手 1 个随从，使其**失去所有能力**，对其造成 3 点伤害 | 新 op `silence`（`SILENCE_TARGETS` 词表） |

这是 C5 四张里的第一张，专门先把「沉默」这条**底层状态**做出来，因为 C5b 的
`10474120`（「使 2 个随从失去所有能力，并对其造成 9 点伤害」＋「使对手主战者受到的伤害+1」）
复用的是同一套。顺序按机制、不按卡序。

### 判断：「失去所有能力」有三处承载，少堵一处就是静默失效

沉默看起来只是「把关键词删掉」，但引擎里有三套互不相干的能力来源，必须同时关掉：

1. **`grants` / `keywords`（运行期关键词）**——守护/屏障/疾驰…全在
   `const has = (u, mark) => (u.grants ?? []).includes(mark)` 这一层判断。
   清空这两个数组即可，**不需要**在 20 多个读取点各加一次判断（那是漏一处就错一处的改法）。
   `attacksPerTurn`/`attacksLeft` 也在此列：「1 回合可以攻击 N 次」是关键词能力，
   不清就会让被沉默的随从照旧连击（**多算**），所以一并 clamp 到 1。
2. **卡面时点能力（谢幕曲/攻击时/交战时/启动/进化时/纹章）**——这些不看 `grants`，
   而是临时用 `effectsOf(unit)` 现读卡面。所以短路点必须放在 `effectsOf` 里面：
   它是所有卡面能力查询的**唯一入口**，一处短路等于六种时点全覆盖。
   放在任何单个调用点（例如只堵谢幕曲）都会漏掉其余五个时点。
3. **投影**——`mock-game` 的 `project` 把单位 `{...u}` 摊平后再克隆 `grants`/`keywords`，
   `silenced` 跟着展开自然带出，所以决策层看得到沉默状态，不需要改投影。

**`silenced` 是可恢复的状态标记，不是删除。** `u.effects` 与 `u.cardId` 都刻意保留：
删掉它们会让「沉默前是什么卡」不可还原，而沉默到期/被还原时得重新查库。

### 判断：沉默必须排在同一批的伤害**之前**

`damageUnit` 是**一次性**扣血（屏障在则整段返回、一点血都不掉），逐点扣血只发生在
`distributeDamage`。所以「先沉默再打 3 点」与「先打再沉默」在【屏障】随从上差 3 点血，
不是差 1 点。`effects.js` 里 silence 分支**必须 push 在 damage 分支之前**，
`applyDamageOps` 缺省按 push 顺序结算；探针 [0] 直接比两条 op 的索引，[2] 用
4/4【屏障】随从钉结果（沉默后 4→1；不沉默时 4→4）。

反过来，**不需要**给 silence 写 `seq`：它天生就该在最前面，而 `seq` 是「调用方要改顺序」
才用的手段。乱加 `seq` 会让别的 op 的排序跟着漂移。

### 判断：未指定目标时，沉默与伤害必须落在**同一只**

两段各自降级（各自 `pickTargets`）时，只要池子没变就会挑到同一只——但这是巧合而不是保证。
`applySilenceOp` 的降级路径刻意照抄 damage 通道的写法：先 `chosenUnit`，再
`pickTargets(alive, want)` 按**血量升序**补足。`applySetHealthOp` 那套「挑攻击力最高的」
没有照抄，就是因为口径不一致会导致「沉默了 A、却打了 B」。探针 [5b] 拿两只都吃得下
3 点伤害的随从钉「掉血的下标 === 被沉默的下标」。

（踩坑：第一版 [5b] 用了 2 血随从，它被打死退场后 `board` 下标错位，「谁被沉默」
根本观测不到。教训是**用于观测下标的沙包必须能活过结算**。）

### 词表与静默失败

`SILENCE_TARGETS` = `enemyFollowerChosen` / `selfFollowerChosen` / `boardCardChosen` /
`enemyFollowerAll` / `selfFollowerAll` / `selfUnit`。词表外的目标**整条丢弃**，不猜
（与 destroy/transform 同一条纪律）：`silence` 若退化成「沉默全场」是把对局结果算错，
比不结算危险得多。

已知的静默失败面（探针都测了正反两面）：

- `expandEffects` 的 src 键拼错 / 词表缺项 → 0 条 op，卡**看着像打出去了但什么都没发生**；
- silence 分支漏了 `pin(op, to)` → 玩家点的目标被忽略，静默降级成自动挑；
- silence 排在 damage 之后 → 屏障把整段伤害吞掉，症状是「这张卡打不动带屏障的随从」；
- `silenced` 判断写成 `!== false` 或不判 `=== true` → 所有单位都被当成沉默；
- 短路点放在调用点而非 `effectsOf` → 该时点照旧发动。

### 已知偏差（刻意保留）

- **浅模拟不认 `silence`**：`core/legality.js` 的候选评估不模拟「能力被剥夺」，
  所以评估「先沉默再攻击」时仍按对方带关键词算——**保守方向**（宁可少算斩杀）。
  与 `deckBuff`/`returnHand` 同族记账。
- **`selfUnit` 目标没有活卡使用**，但保留在词表里：它是「本卡自身失去能力」的唯一表达，
  没有它将来只能临时加分支。
- **`silence` 不处理纹章（emblem）**：纹章不是单位，卡面「使随从失去所有能力」也不涉及它。
  C5b 的「主战者受到伤害+1」是另一条通道（`damageUp` 家族），本轮**没有**做。

### 探针：`logs/_probe_onplay_c5a.mjs`（52/0）

七段：[0] 展开期（沉默段在伤害段之前、词表外目标整条丢弃、`chosenZone` 不匹配时不贴）；
[1] 真实引擎（6 血沙包掉 3 血 + `silenced` + 关键词清空 + 不误判破坏）；
[2] 【屏障】顺序（沉默后全额落地 / 不沉默时整段被吞 / 同批先沉默再打）；
[3] 【谢幕曲】被压制，且带**未沉默的正控**（用 `10232120` 3 点无门槛伤害打死同一只 →
照常抽 2 张）；[4] `effectsOf` 短路（`silenced:true` 查不到能力、缺省不误伤、直接传 cardId 照常）；
[5] 目标指定与降级（指定 index 1 只打那只 / 不指定时沉默与伤害同一只）；
[6] 不外溢（自己场上关键词不变）+ 收回「1 回合攻击 N 次」+ `enemyFollowerAll` 真扫全场；
[7] 原有 `onSuperEvolve` 纹章能力未被覆盖。

踩坑记录：正控卡**不能动态按「名字/字段里含 3 点伤害」挑**——第一版挑到 `10012110`，
它的 3 点伤害挂在 `combo>=3` 门槛下，于是正控静默失效（沙包没死，抽牌当然没发生），
看起来像「谢幕曲被沉默压制」的真阳性。正控必须选**无 gate / 无 amountSpec** 的固定伤害卡。

回归：`logs/_probe_onplay_c5a.mjs` 52/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 205/0、
C1/C2/C3/C4/B2A/B2B/B3 探针与 `_probe_c2_evolve`（53/0）、`_probe_effect_consumers`（17/0）全部 0 失败。

## 2026-10-27 · C 档第 11 张的入场曲（C5b 批：主战者「受到的伤害+1」）

卡面：`10474120` 唯一王者·别西卜（9 费 复仇者 随从）
——【入场曲】选择对手的战场上的 2 个随从，使其失去所有能力，对其造成 9 点伤害。
使对手的主战者获得「受到的伤害 +1」。

数据：

```json
"effects": { "onPlay": {
  "silence":         [{ "to": "enemyFollowerChosen", "count": 2 }],
  "damage":          [{ "to": "enemyFollowerChosen", "amount": 9, "count": 2 }],
  "leaderDamageUp":  [{ "to": "foeLeader", "amount": 1 }]
} }
```

### 判断：这是**规则层状态**，载体是主战者而不是某个随从

用户的口径（沿用 C5a 那次澄清）：「加状态是规则层面的。攻击限制状态，谢幕区有无状态。」
所以「受到的伤害 +1」不能挂在随从的 `grants` 上——它属于主战者，生命期与随从无关。
载体定为 `side.damageUp`（单调累加的数），读取集中在 `core/states.js`：

```js
export function leaderDamageUpOf(side) { /* 截断整数、负值→0、上限 20 */ }
```

四个受影响点全部改走 `core/damage.js` 的 `hurtLeader(side, amount)`：效果伤害
（`enemyLeader` / `selfLeader` / `bothLeader` / `lowestLeader` / `enemyAll` /
`enemyTargetRandom` 的落空部分 / `distributeDamage` 溢出）、真实攻击（`mock-game.js`）、
浅模拟攻击（`legality.js`）、以及回合结束的债务 `TURN_END_HURT`。**只要漏一处，
症状就是「效果吃加伤、战斗不吃」这种静默分叉**——两个引擎算得不一样而且不报错。

`hurtLeader` 返回**实际**伤害而不是面板值：`【虹吸】` 回血量与 `ATTACK` 事件的
`damage` 字段都读它。按面板值记会让「加伤后的吸血」少回 1 点。

### 判断：加伤按**每次伤害实例**算，不按点数

这是最容易写错的一条。一次 5 点伤害只 +1（→6），不是 +5；而「随机打 N 次」的
N 次落空各是独立实例，各 +1。所以 `enemyTargetRandom` 的剩余部分必须**逐次**
调 `hurtLeader(foe, op.amount)`，不能写成 `hurtLeader(foe, op.amount * rest)`。
探针 [3] 三小段分别钉：单次多点 5→6、3 次落空 2+1 打三次=9（而不是 6+1=7）、
`bothLeader` 两侧各按自己的加伤算。

### 判断：加伤分支排在 `damage` 之后（保守下界）

同一张卡若既「让对手受到伤害+1」又「当回合对主战者造成伤害」，卡面顺序决定伤害是否被放大。
`expandEffects` 的分支顺序是**代码里写死的**，不随数据键顺序变化。本轮把
`leaderDamageUp` 插在 `damage` 之后，等于默认「本批伤害不吃本批加伤」——**保守方向**
（宁可少算斩杀）。真正需要反向顺序的卡面必须显式写 `seq`（分支已透传 `seq`，
探针 [0] 钉住）。

### 判断：上限钳在 0–20

`leaderDamageUpOf` 把值钳到 `[0, LEADER_DAMAGE_UP_MAX]`（20）。理由有二：
负值若不钳会变成**治疗**（脏数据反向生效）；无上限则一次脏数据能造出「一击 25 点」的
假斩杀线，直接误导整个决策层。钳制放在**读取端**而不是写入端，这样写入路径
（`applyLeaderDamageUpOp`）与卡库脏数据都被同一处兜住。

### 已知偏差（刻意保留）

- **多目标没有表示**：「选择 2 个随从」在动作协议里只有一个 `targetIndex`。
  指定时那只必中，其余由 `pickTargets` 按血量升序补齐（`count - 1` 只）。
  探针 [1] / [1c] 两条路径都钉了「指定必中」「不指定也满额」「沉默与伤害同一批」。
- **疲劳伤害没有改造**：「抽牌抽空受的伤害」仍直接扣 `s.health`，不吃加伤。
  官方规则里疲劳也是主战者受到的伤害，按理该吃；但它几乎总是自己抽空造成的，
  不改造是**保守方向**（不会凭空多算对手的死亡），已在代码处注明。
- **浅模拟认这个状态**（与 C5a 的沉默不同）：`damageUp` 通过 `forkSide` 的 `...p`
  天然带进模拟态，且攻击分支改走同一个 `hurtLeader`。探针 [4b] 用同一局面
  对比两引擎的数值，钉「算得一样」。
- **`effects.js` 之外还有第二条写入路径**的说法不成立：`applyLeaderDamageUpOp` 是
  唯一写 `side.damageUp` 的地方，词表外的 `to` 静默丢弃（探针 [5] 正反两面）。

### 静默失败面（探针都测了正反两面）

- `LEADER_DAMAGE_UP_SET` 缺项 → 卡**看着打出去了但什么都没发生**；
- 只改真实引擎不改浅模拟（或反之）→ 评分按旧口径估斩杀线，多打或少打一整回合；
- `hurtLeader` 记成面板值 → 虹吸少回血、`ATTACK` 事件数字与实际掉血不符；
- `enemyTargetRandom` 写成 `amount * rest` → 随机伤害被放大 N 倍；
- `damageUp` 不写进 `project()` 的 sideView → 决策层看不到这个状态，
  斩杀线永远少算 1 点（已加，并注明它是公开信息）。

### 探针：`logs/_probe_onplay_c5b.mjs`（57/0）

七段：[0] 展开期（三段顺序 `silence → damage → leaderDamageUp`、两段都带 `count: 2`、
词表外落点整条不展开而同批合法条目照常、`amount` 为 0/缺失不展开、`seq` 透传）；
[1] 真实引擎（两只 10 血沙包各掉 9 且都被沉默、对手主战者 `damageUp === 1`、
我方主战者不被误贴、本批自身不伤主战者）；[1c] 不指定目标时的降级（两只满额、
沉默与伤害同一批）；[2] 效果伤害吃加伤（含**无加伤对照组**、`selfLeader` 方向、
`hurtLeader` 返回值）；[3] 按实例而非点数；[4] 普通攻击吃加伤（跨一个回合让沙包解除
召唤失调，对手空手空牌库保证它不会插进来）；[4b] 浅模拟与真实引擎同值；
[5] 状态读取的脏数据（缺失/负值/上限/字符串/小数/叠加 25 次）；[6] 数据完整性。

踩坑记录：卡库的**攻击力字段是 `atk` 而不是 `attack`**（`life` 才是 `life`）。
第一版按 `Number(c.attack) >= 2` 筛沙包，直接抛「卡库找不到符合条件的卡」。
另外沙包必须同时排除【灵气】（免指定会让 `count: 2` 补不满）、【交战时】/【谢幕曲】/
【启动】（会自己结算，污染断言）与自带 `onPlay`（`putUnit` 落场时会触发）。

回归：`logs/_probe_onplay_c5b.mjs` 57/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 206/0。

## 2026-10-27 · C 档第 12 张的入场曲（C5c 批：牌库全体费用减半）

### 卡面

`10244120` 绚丽凤凰·小凤（8 费 龙 随从）：
**【入场曲】使自己的牌组中的所有卡牌的费用变为一半。**

### 为什么值得单开一批

这是**第一条改「费用」的牌库通道**。此前的 `deckBuff`（身材）、`vanishDeck`（消失）、
`dedupeDeck`（去重）都只动「卡还在不在/有多大」，费用是第一次被改写，而费用被
`applyActionLocally` 用来判「能不能打出来」——写错一个数字，浅模拟的动作空间会直接变形。

### 关键决定

- **不就地改卡库对象，槽位换新对象。** `core/deck.js` 文件头早就把这条写成不变量，
  原因是真实引擎的 `buildPile` / `putDeck` 把卡库条目**直接塞进牌库**（`pile.push(c)`）。
  原地写 `cost` 会让「半价」泄漏到之后每一局、每一条断言。探针为此专门用
  「同 seed 新开一局、费用必须回到原样」来钉——只看当前局面查不出这类污染。
- **`originalCost` 必须留下来。** 减半改的是当前费用；而「原始费用为 N」的门槛
  （`dynamic.js` 的 `ownUnitCost` / `ownCardCost` / 手牌费用判定、`deck.js` 的
  `vanishByCost`）判的是**卡面数字**。漏记不会报错，只会让门槛悄悄放宽
  （5 费卡被当成 2 费，从「费用为 5 的卡牌消失」清单里漏掉）。只在**第一次**减半时
  记 `originalCost`，二次减半不会把它改小。
- **`Math.floor` 向下取整（5 → 2）**，且 `Math.max(0, …)` 兜底：宁可少算也不造出
  「凭空更便宜的手牌」。真实的「变为一半」遇到奇数费用怎么取整，卡面不写；
  取小是保守方向（半价后的手牌打不出来只会少一个候选，不会凭空多出一次 OTK 线）。
- **落点由展开器固定成 `selfDeck`，数据里不填 `to`。** 数据多一个可填字段就多一处
  填错的机会，而填错的后果是「把对手牌库半价」。结算侧对词表外的 `to` 静默不结算。
- **浅模拟是空操作，这是刻意偏差**（同 `deckBuff` / `vanishDeck` / `dedupeDeck`）：
  浅模拟只有 `deckCount`、没有牌库内容，凭数量造假牌会立刻污染动作空间。
  代价是减半带来的延迟收益要到**抽上来之后**才影响候选评分。
- **adapter / `legality.js` 里的 `originalCost` 一律读 `card.originalCost ?? card.cost`。**
  共四处（`toHandCard`、`makeUnit`、follower 模拟、amulet 模拟），改漏任何一处，
  都会让「减半后的手牌打出来就忘了原价」。

### 静默失败面（探针都测了正反两面）

- 新 kind 进了 `applyDeckOps` 却漏加白名单（`deck.js` 的 `kind !== …` 那行）→
  这条 op **永远不结算**，卡看着打出、牌库纹丝不动；
- 就地改 `cost` → 污染跨局（当前局面完全正常，下一局才炸）；
- 不写 `originalCost` → 门槛放宽、`vanishDeck` 清单漏卡；
- 展开器里把 `deckCostHalf` 写进别的分支（例如学 `deckBuff` 塞进 `for … of group`）→
  形状不匹配，静默 0 条；
- 数据里多填一个 `to: 'foeDeck'` → 对手牌库被减半；
- 忘了 `gateOf(h)` → 「有条件减半」变成无条件减半。

### 探针：`logs/_probe_onplay_c5c.mjs`（50/0）

六段：[0] 展开期（恰好一条、落点 `selfDeck`、`gate` 原样透传、拼错键静默 0 条、
非对象元素跳过）；[1] 结算期（`5/4/3/2/1/0 → 2/2/1/1/0/0`、**传入对象一个字节都没被改**、
槽位引用全换新、`halved` 只数真正变了的 5 张、二次减半后 `originalCost` 不变、
空牌库/非数组不抛、`foeDeck` 不动、`only:'deckBuff'` 时不结算、门槛正反两面）；
[1b] `originalCost` 被 `vanishByCost` 正反两组消费（按 5 费认得出、按 2 费不误杀）；
[2] 真实引擎整副 36 张全减半、张数不变、对手牌库分文未动、**同 seed 新开一局费用回到原样**；
[3] `putDeck` 一张 5 费随从 → 打小凤 → 牌库 `[2]` → 推一回合抽上手，手牌 `cost 2` /
`originalCost 5`，且**卡库源对象仍是 5 费**；[4] 浅模拟打这张牌不抛、正常落场、
`deckCount` 不变、分叉态里 `cost 2` 与 `originalCost 8` 分开记；[5] 脏数据
（字符串 `'6'`、缺失、`NaN`、负数归 0、小数、`null` 元素）；[6] 数据完整性
（数组长度 1、条目 `{}`、全库只有小凤带这条）。

### 数据改动

`data/cards/sv-cards.json` 的 `10244120` 新增
`effects = { "onPlay": { "deckCostHalf": [{}] } }`。
这张卡原本**连 `effects` 键都没有**（不像 C5b 那张是显式 `null`），所以 diff 门
第一版报「字段集合变了」；判定放宽为「唯一新增键是 `effects`、且没有任何键被移除」。
备份：`sv-cards.json.bak-onplay-c5c-2026-10-27T02-46-17`（1587424 → 1587523 字节）。

### 顺带

`docs/text-gaps.md` 重新生成后【入场曲】缺口 11 → **10**，合计 49 → **48**。

回归：`logs/_probe_onplay_c5c.mjs` 50/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 207/0。

## 2026-10-27 · C 档 13 张的入场曲（C5d 批）

入场曲缺口 10 → **9**，合计 48 → **47**（`docs/text-gaps.md` 已重生成）。
1 张写入卡库，全字段 diff vs 备份：唯一变更卡 `10604110`，唯一变更字段 `effects`，
顶层键恰好 `onPlay` + `onSuperEvolve`，`onSuperEvolve` 与改动前**逐字节相同**。

| 卡 | 效果 |
| --- | --- |
| `10604110` 恐惧的象征·欧米伽奥提普 | 入场曲：从 4 个能力中随机发动 2 个（破坏对手随机 1 个随从 / 对手主战者 2 伤 / 回复 2 点能量点 / 本体 +4/+4 并**再次发动本随从的【入场曲】**）；超进化时发动与入场曲相同的能力 |

这是全库第 3 张用 `randomPick` 的卡（前两张：`10532310` 魔猫戏法、`10603110` 彷徨于黑暗之兽），
但它是第一张**在分支里指回自己所在时点**的卡——第（4）项把控制流绕回了入场曲本身。

### 引擎改动 3 处 + 数据 1 处

1. **`core/effects.js`：`randomPick` 分支支持分支内的 `replayOnPlay`。**
   分支展开出 `inner` 之后，若该模式带 `replayOnPlay: true`，把整份 `effects` 按
   `{ phase: 'onPlay', replayDepth: depth + 1 }` 再展开一遍追加进 `inner`。
   同时 `cacheable` 加一条 `!opts.replayDepth`：带深度的展开结果**不进缓存**，
   否则第二层会命中第一层的缓存、拿到同一套组号（两组撞成一组的后果是
   「8 支里抽 2 支」，随机性静默失效）。
2. **`REPLAY_ON_PLAY_LIMIT = 2`（即最多 3 层）。** 牌面是无界自指，引擎必须有上限。
   取 2 而不是更大，方向是**漏算**：真实上限大概率是「无限直到抽不中第（4）项」，
   而我们只铺到第 3 层。理由是自指的收益按 2 的幂膨胀，多铺一层带来的偏差比少铺一层更危险，
   与全项目一贯的「宁可少算也不能算错」一致。1 层 = 12 条 op（4 支 × 3 层），
   见探针 `[0]` 与 `[7]`。要临时关掉重放，把这个常量改成 `0` 即可。
3. **`core/randompick.js`：子组用父链（`pickParents`）而不是覆写组号。**
   重放出来的那批 op 自带新的 `pickGroup`，但**只在父组抽中第（4）项时才该生效**。
   若沿用「给 op 打上父组标签」的做法，内层的 4 支会被当成父组的成员，
   结果变成「8 支里抽 2 支」，且第（4）项一旦没抽中，重放分支仍会无条件结算。
   现在的写法：内层 op 在 `pickParents` 里追加一条 `{ group, sig, count, index }`，
   `resolveRandomPickOps` 先算本组、再逐条检查父链——父组没抽中它的 `index` 就丢掉这条 op。
   `cloneOp` 因此要**复制** `pickParents` 数组（浅拷贝会让父链被逐次结算越堆越长，
   探针 `[1]` 专门用「反复结算后父链长度不变」钉这一条）。
4. **数据**：`onPlay.randomPick = { count: 2, modes: [破坏, 打脸, 回能, 加身材 + replayOnPlay] }`；
   `onSuperEvolve` 保持原有的 `{ replayOnPlay: true }` 指针不动——`effects.js:742-749` 的
   指针在**展开期**就把它重定向到 `onPlay`，所以超进化时自动拿到同一条入场曲，
   不需要把四个分支抄第二遍（抄了就是两处真相，改一处漏一处）。

### 判断：第（4）项的「再次发动」是新的一次独立抽签

牌面写「发动本随从的【入场曲】」，入场曲本身写「**随机**发动 2 个能力」。若重放复用第一次的
抽签结果，等于「随机发动 2 个能力，然后把同样的 2 个再发动一遍」——那不是随机发动，是复制。
所以重放的每一层都是**新的一组组号 + 新的一次抽签**。探针 `[1]` 用 400 个种子钉了两条因果：

- 每层恰好 2 支（组内 `pickIndex` 去重后大小恒为 2）；
- 重放层存在 ⇔ 至少有一层抽中了第（4）项。这条把「父链过滤」和「重放触发」绑在一起，
  少了任何一半都会露馅：过滤写错 → 重放层无条件出现；触发写错 → 抽中第（4）项却什么都没发生。

顺带确认：`drawBranchIndexes` 抽的是**不同**的 `index`，所以「随机发动 2 个」不会抽到同一个能力两次。
牌面没写「不同」，但「从以下 N 个能力中随机发动 2 个」的常规读法是不重复；若日后确认可重复，
改的是 `drawBranchIndexes` 一处。

### 静默失败面（探针都测了正反两面）

- 重放展开时忘了带 `phase: 'onPlay'` → `expandEffects` 默认走 `onPlay`，这条**恰好**不会错；
  但若写成 `phase: 'onSuperEvolve'` 就会在入场曲里展开超进化时，循环抄错时点；
- 递归里不递增 `replayDepth` → 深度恒 0，永远命中缓存或永远在同一层，重放要么重复要么不出现；
- `cacheable` 不加 `!opts.replayDepth` → 各层拿到同一组号，探针 `[0]` 的「3 个独立组」会变成 1 组；
- 内层 op 覆写父组标签 → 父组 8 支抽 2 支，随机性静默失效；
- `cloneOp` 不复制 `pickParents` → 父链逐次变长，抽几轮后重放分支再也抽不中（表现为「偶尔能重放」）；
- 某个模式展开成 0 条 op（例如只写了 `replayOnPlay`、没有任何实际效果）→ 该分支**静默退出抽签池**，
  组里只剩 n−1 支。探针 `[7]` 拿纯自指数据钉它不爆栈、且展开成 0 条而不是造出空 op；
- 数据里把 `replayOnPlay` 挂到别的分支（例如挂到打脸那支）→ 每次打脸都重放，产生 2 的幂级伤害。

### 探针：`logs/_probe_onplay_c5d.mjs`（164/0）

九段：[0] 展开期（12 条 / 3 个独立组 / 每层 4 支 / 每层 `pickCount 2` / 四种 op 落点逐个核对 /
超进化时展开出同样的 12 条 / 词表外落点整条不展开而同批合法照常 / 拼错键静默 0 条）；
[1] 择签（400 个种子的两条因果、无 rng 时只取每组前 2 支且**不会凭空重放**、
同一 `pickBook` 内重复结算结果稳定、反复结算不改脏 `pickParents`）；
[2] 四个分支各自落地（`count` 真的是破坏个数而不是「全部」、空场静默无事、打脸 2 点、
回能 8→10 / 满 10 不溢出 / 9→10、本体 4/4→8/8 且 `maxHealth` 同步、叠加 3 次→16/16）；
[3] 真实引擎 12 个种子（破坏 0~3 / 打脸 2 的倍数 0~6 / 回能 2 的倍数 0~6 / 身材增幅攻血同量且 4 的倍数 0~12 /
落地支数 2~6 / 场上只有 1 个本体 / 破坏数与身材增幅在不同种子下真的不一样）；
[4] 对手空场时第（1）项静默跳过；[5] 【超进化时】走 `EVOLVE{mode:'super'}` 真跑一遍
（已扣掉超进化本身的 +3 再看 4 的倍数）；[6] 浅模拟不抛、本体落场、真实局面不被改动；
[7] 自指有界；[8] 数据完整性（全库只有这一张带自指的随机入场曲）。

### 一个坑：种子必须是数字

`adapter/mock-game.js` 的 `makeRng(seed)` 做 `let s = (seed >>> 0) || 1`，
字符串 `'c5d-1a'` 走 `>>> 0` 得 **0**，于是退回 `1`——十几个「不同种子」其实是同一局，
随机通道看起来纹丝不动。探针第一版就是这么写的，症状是「12 个种子的收益完全一致」。
要么传数字，要么自己先把字符串 hash 成数字。已在探针里写明。

### 数据改动

`10604110` 新增 `effects.onPlay.randomPick`（原卡只有 `onSuperEvolve`，无 `onPlay`）。
备份：`sv-cards.json.bak-onplay-c5d-<UTC ts>`（1587424 → 1588446 字节）。无 CR、无 BOM、尾换行保留。

### 顺带

`docs/text-gaps.md` 重新生成后【入场曲】缺口 10 → **9**，合计 48 → **47**。

回归：`logs/_probe_onplay_c5d.mjs` 164/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 208/0。

## 2026-10-26 · C 档 14 张的入场曲（C6a 批）

入场曲缺口 9 → **8**，合计 47 → **46**（`docs/text-gaps.md` 已重生成）。
1 张写入卡库，全字段 diff vs 备份：唯一变更卡 `10621120`，唯一变更字段 `effects`。

| 卡 | 效果 |
| --- | --- |
| `10621120` 懒惰女仆 | 入场曲：选择自己的 1 张手牌使其返回牌组，抽取 2 张皇家护卫·随从 |

这张卡的句式平平无奇，但它**同时踩在两条既有通道的边界上**，而两条边界的失效方式
都是「不报错、只是静默做错」：

1. `returnHandToDeck` 此前的唯一语义是「使自己的**所有**手牌返回牌组」（整手 `splice` 干净）。
   这张卡要的是「**选择** 1 张」，这是同一个键的第二种语义。
2. `draw` 此前没有任何职业过滤。卡面上写「皇家护卫·随从」，而卡库 `cls` 字段写的是
   **「皇家」**——两个词不同。若过滤用精确相等，结果不是抛错，而是**一张也抽不到**。

### 引擎改动 4 处 + 数据 1 处

1. **`core/effects.js`：`returnHandToDeck` 支持可选的 `count`。**
   只在 `Number(count)` 是正有限数时才写进 op（并 `trunc`）；`0` / 负数 / `'x'` / `null`
   一律**不写这个字段**，回落到「整手返回」的旧语义。
   这个方向是刻意选的：写坏时表现为「一张都不返回」（少做），而不是「返回 N 张」里 N 变成
   `NaN` 之后被当成 0 或 Infinity（多送 / 多吞）。同批 `carrySettleConds(op, r)` 照常调用。
2. **`adapter/mock-game.js`：`resolveReturnHandOps` 真的分选取。**
   旧实现 `hand.splice(0, hand.length)` 把整手搬走；现在先算 `want`（缺省 = Infinity，
   即「全部」），把 `hand` 内容 `splice` 出来当 pool，`want >= pool.length` 时取全部，
   否则用 `ctx.rng` 洗一遍取前 `want` 张。**没被选中的牌按原顺序 `push` 回手牌**——
   这一步漏了就是静默吞牌，而吞牌在真实对局里表现为「我明明有 5 张手牌，打完只剩 4 张」。
   选哪张由引擎用 `ctx.rng` 决定：牌面写「选择」，选择权是玩家的，引擎只能给一个
   可复现的合法选择；这与全项目对「指定目标类效果」的一贯处理相同。
   另加 `if (returned === 0) break;`：一张都没返回时不必再走「抽回同数」。
3. **`core/draw.js`：`drawMatches` 支持 `op.cls`，用 `clsNameMatches` 做前缀比对。**
   `filterPool` 的 `filtered` 谓词同时补上 `op.cls != null`——这半条比匹配逻辑更容易漏：
   谓词不认 `cls`，则过滤条件被**整个忽略**，`cls` 写了等于没写，抽牌静默退化成
   「任意卡里挑 N 张」。用 `dynamic.js` 已导出的 `clsNameMatches`（双向前缀、空值恒 false），
   而不是在 `draw.js` 里复制一份比较逻辑——`damage.js` 里的 `clsPrefixMatch` 是私有的，
   再抄一份就是第三处真相。
4. **`core/effects.js`：`draw` 分支透传 `cls`。** 与 `type` 同样只在是**非空字符串**时才写，
   `''` / `123` / `{}` / `null` 一律不写（退化成不过滤，而不是不抽）。

### 判断 3 条

- **返回的牌进牌库时洗切。** 牌面写「返回牌组」，不是「放到牌库顶」。洗切方向是漏算：
  玩家无法保证下次抽到它。
- **定向抽牌没命中 ≠ 疲劳。** 疲劳的触发条件是「牌库空了还要抽一张」。牌库还有牌、
  只是没有符合条件的那一张时，什么都不发生（探针 `[1]`/`[3]` 用「血量不变、无疲劳事件」钉住）。
  这条很容易写反：若复用普通抽牌的「抽不到就疲劳」分支，这张卡在牌库里没有皇家随从时
  会静默掉血。
- **浅模拟里这条入场曲是空操作。** 浅模拟看不到牌库内容（与 `deckBuff` 同族的刻意偏差，
  牌库顺序是隐藏信息），所以分叉态既不返回手牌也不抽牌。探针 `[5]` 只钉「不抛异常、
  不改真实牌库」，不钉结果——在决策层这张卡的收益只能靠启发式估值。

### 静默失败面（探针都测了正反两面）

- `count` 写成 `0` / 负数 / 非数字 → 不写字段 → **整手返回**（本想返回 1 张，实际全返回）；
- `count` 没有 `trunc` → 小数进 `slice`，行为随实现漂移；
- `resolveReturnHandOps` 不把未选中的牌 push 回 → 手牌静默流失；
- `drawMatches` 用精确相等 → 「皇家」≠「皇家护卫」，**0 命中**，抽牌静默不发生；
- `filtered` 谓词漏了 `op.cls` → 过滤被整个忽略，静默退化成普通抽牌（比 0 命中更隐蔽）；
- `cls` 传 `''` 或乱写值 → `clsNameMatches` 恒 false → 0 命中，而不是匹配全部；
- 没命中却复用疲劳分支 → 空牌库假象导致静默掉血；
- 真实牌库里只按 `type` 过滤（漏 `cls`）→ 抽到别的职业的随从。

### 探针：`logs/_probe_onplay_c6a.mjs`（72/0）

七段：[0] 展开期（恰好 2 条、顺序 = 卡面顺序「先返回后抽牌」、落点 `selfDeck`、
`count 1` / `count 2` + `type: minion` + `cls: '皇家护卫'`、`drawSame` 为 false）；
[0b] 反向（`count` 为 `0/-1/'x'/null` 时**不写** `count`，`'3'` 解析成 3；
`cls` 为 `''/null/123/{}/undefined` 时**不透传**）；
[1] `drawMatches` 的职业过滤（结论双向 `clsNameMatches`、不同职业不匹配、空值不匹配、
卡面写法与卡库写法各抽一次、法术与别职业随从留在牌库、无 `cls` 时仍是「任意随从」、
牌库无该职业 → 0 张且**不算疲劳**、没命中时牌库一张不少）；
[2] 真实对局（5 张牌库素材费用互不相同且与手牌 7..10 费完全错开、手牌 4 → 5、
牌库 5 → 4、多出 2 张皇家随从、**4 张手牌只走了 1 张**、牌库里多出恰好 1 张高费卡、
法术与梦魇随从仍在、皇家随从被抽走 2 张、对手手牌仍是隐藏的 `null` + `handCount 0`、
对手牌库分文未动）；[3] 牌库里没有皇家护卫（手牌只少 1 张、血量不变、牌库 2−2+1=3）；
[4] 旧语义没被改坏（`10932120` 高洁哲学家仍展开出**不带** `count` 的整手返回 +
`drawSame: true`，实际打出后手牌张数不变、牌库为空）；
[5] 浅模拟（用**真实投影手牌**里的 `follower`、不抛异常、返回结果对象、不改真实牌库）；
[6] 数据完整性（职业/类型/费用、卡面句式、展开稳定 2 条、进化时/超进化时/谢幕曲均为空）。

### 一个坑：`'lastWords'` 不是合法的 phase 名

`expandEffects` 的 `opts.phase` 只认 `onPlay/onEvolve/onSuperEvolve/onTranscend/onActivate/
onDeath/onTurnEnd/onTurnStart/onOpponentTurnEnd/onUnitEnter/onSpellCast/onPlayMinion/
onEnhanceUse/onDamaged/onClash/onDraw/onFuse`，谢幕曲的**数据键**叫 `lastWords` 但 **phase 叫
`onDeath`**。写成 `phase: 'lastWords'` 时它匹配不到任何分支、**静默回落到 `onPlay`**——
探针 `[6]` 第一版就是这么写的，症状是「谢幕曲展开出 2 条」（正好是入场曲的那两条），
看起来像数据里多写了一段。断言输出必须带实际值，否则这种「回落到默认值」的失败会被
`=== 0` 的布尔断言掩盖成一个纯粹的对错。

### 数据改动

`10621120` 新增
`effects = { "onPlay": { "returnHandToDeck": [{ "count": 1 }], "draw": [{ "count": 2, "type": "minion", "cls": "皇家护卫" }] } }`
（该卡改动前 `effects` 为 `null`）。
备份：`sv-cards.json.bak-onplay-c6a-20261026T184821Z`（1588446 → 1588724 字节）。
全字段 diff：卡数 904 → 904，差异卡恰好 `['10621120']`。无 CR、无 BOM、尾换行保留。

### 顺带

回归：`logs/_probe_onplay_c6a.mjs` 72/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 209/0。

## 2026-10-27 · C 档 15 张的入场曲（C6b 批）

入场曲缺口 8 → **7**，合计 46 → **45**（`docs/text-gaps.md` 已重生成）。
1 张写入卡库，全字段 diff vs 备份：唯一变更卡 `10112130`，唯一变更字段 `effects`
（仅在原有 `onSuperEvolve` **之后**追加 `onPlay`，`onSuperEvolve` 逐字节未变）。

| 卡 | 效果 |
| --- | --- |
| `10112130` 年幼宝石兽（精灵 2 费 2/2） | 入场曲：选择自己的战场上的 1 张**其他卡牌**，使其返回手牌 |

### 为什么这一张要单独开一个 target 词

`bounce` 原本有 4 个 `to`（`enemyFollowerChosen` / `selfFollowerChosen` /
`enemyFollowerAll` / `selfCard`），全部只覆盖 **战场随从** 这一个数组。
这张卡写的是「1 张其他**卡牌**」——护符也算卡牌，
而护符不在 `side.board` 里，它在 `side.amulets`，摘除走的是另一个数组。

于是新增 `selfOtherCardChosen`，两处改动：

1. **`core/effects.js`：`BOUNCE_TARGETS` 增一个词。** 没有这个词，展开期就是 0 条 op，
   结算层根本不会被调用——数据写对了也等于没写。这是本批唯一的数据可见改动面。
2. **`core/damage.js`：`applyBounceOp` 的收集器带区标记。**
   `take(u, owner, zone)` 现在 `push({ unit, owner, zone })`，摘除时
   `const arr = zone === 'amulet' ? side.amulets : side.board;`。
   旧写法一律去 `board` 里 `indexOf` 再 `splice`——护符被挑中会**找不到 → 跳过**，
   而函数返回值仍然是「挑了 1 张」。这是最典型的静默错：挑中了、却什么都没发生。

### 判断 4 条

- **这个词刻意不接 `pin`。** 其余 `*Chosen` 词都能让玩家指定「弹哪一只」，
  因为它们在单一数组里有唯一索引。这个词跨 `board` 与 `amulets` 两个数组，
  「第 0 张」有两义（第 0 个随从？还是第 0 个护符？）。`pinZone` 对它返回 `null`，
  选谁由引擎自动挑——即「能不能弹」被建模，「精确弹哪一张」不被建模（漏算方向）。
  探针 [1] 用 `chosenTarget` + 四种 `chosenZone` 逐一确认 op 上不会出现选择字段。
- **自动挑的顺序是「先随从、后护符」，不是合成一个池。**
  `pickTargets` 按 `health` 升序、同血按 `attack` 升序。护符在卡库里 `life` 恒为 0，
  adapter 的 `makeUnit` 兜底成 `health = 1`、`attack = 0`——**0 攻击永远排在前面**。
  合成一个池去挑，「1/1 随从 + 护符」的场面会先弹护符。而弹自己的护符通常比弹一个
  1/1 的损失更大（护符往往是资源载体）。所以顺序固定成两段：随从用满额度后，
  剩余的额度才落到护符上，保证「场上只有护符」时不退化成空操作。探针 [2a] 用
  这个精确对局钉住顺序。
- **护符的存活判定不另立标准。** 护符 `health = 1 > 0`，沿用 `alive()` 与 `take()`
  里同一个守卫即可，没有为护符开特例分支。（顺带记一笔：adapter 里 `putAmulet` 写的
  `countdown`、`canAttack = false` 与这里无关；护符的 `health` 是 `makeUnit` 给的 1。）
- **`excludeSelf` 是数据侧参数，不是这个词的固有语义。** 卡面写「其他」，所以数据里
  显式写 `excludeSelf: true`；漏写时这条 op 会把自己也弹回手牌。探针 [2d] 专门跑
  「不传 `excludeSelf`」的反证，防止以后有人以为这个词天生排除自己、从而在数据里
  省掉这个字段。

### 沉默失败面（探针各钉一条）

- 词表里没这个词 → 展开期 0 条 op，卡安静地什么都不做（[1b] 用拼错/少字的三个词反证）。
- `to` 有但不写 `to` → 同样 0 条（[1b]）。
- 合法与非法混在一批 → 非法那条被丢弃，合法那条照常展开，不连坐（[1b]）。
- `count` 写 0 / 负数 / `'x'` / `null` → 缺省 1，不是 0（[1b]）。
- 结算层去 `board` 找护符 → 找不到就跳过但仍报「挑了 1 张」（[2b] 只看护符区的长度变化）。
- `selfUnit` 没传进来 → 把自己弹回手牌（[3c] 用「场上只有本卡」验证：手牌必须为空、
  战场必须仍只有本卡、事件流里不能有 `BOUNCE`）。
- 浅模拟（不传 `bounced` 收集器）→ 只离场、不抛异常（[2f]）。

### 顺带确认

`onSuperEvolve`（回复 3 点能量点）与本批无关，但同一张卡的两个时点最容易在写数据时
互相压掉。探针 [0] 断言 `effects` 恰好两个键、`onSuperEvolve` 仍展开出唯一一条
`restore`；[4] 扫全库确认新词只被这一张卡使用（防止别的卡意外带上）。

### 数据

`10112130` 新增
`effects = { "onSuperEvolve": { "restore": [{ "what": "pp", "amount": 3 }] }, "onPlay": { "bounce": [{ "to": "selfOtherCardChosen", "count": 1, "excludeSelf": true }] } }`
（该卡改动前 `effects` 只有 `onSuperEvolve`）。
备份：`sv-cards.json.bak-onplay-c6b-20261027T040158Z`（1588724 → 1588902 字节）。
全字段 diff：卡数 904 → 904，差异卡恰好 `['10112130']`，无 CR、无 BOM、尾换行保留。

### 顺带

回归：`logs/_probe_onplay_c6b.mjs` 78/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 210/0。

## 2026-10-27 · C 档 16 张的入场曲（C6c 批：复制对手手牌）

入场曲缺口 7 → **6**，合计 45 → **44**（`docs/text-gaps.md` 已重生成）。
1 张写入卡库，全字段 diff vs 备份：唯一变更卡 `10912120`，唯一变更字段 `effects`
（仅在原有 `onEvolve` **之后**追加 `onPlay`，`onEvolve` 逐字节未变）。

| 卡 | 效果 |
| --- | --- |
| `10912120` 温泉度假猴（精灵 3 费 3/3） | 入场曲：将对手手牌中随机 1 张卡牌的**复制**以非公开形式加入自己手牌 |

### 这一张是第一个跨信息边界的效果

此前所有 op 都在 core 里能算完：core 看得见双方的战场、护符、墓地、牌库，
也看得见**自己**的手牌。这一张要的是**对手手牌的内容**——core 拿到的是
`readState()` 视角，对手 `hand: null`、只有 `handCount`。于是三件事 core 都做不到：

1. 读不到对手某张手牌是什么卡；
2. 不认识卡库，造不出「一张可打出的手牌条目」；
3. 不该用 `Math.random`，「随机 1 张」必须走 `ctx.rng`，否则同 seed 回放会分叉。

所以这条 op 只**登记意图**，落地全在 adapter——与 `bounce` 用的同一套桥：
`applyDamageOps` 把 `{ from, to, count }` push 进 `opts.copied`，
adapter 的 `settleCopied()` 再用 `ctx.rng` + `ctx.hands` 真正把副本塞进手牌。
**没有收集器时（浅模拟）什么都不发生**——这是漏算方向，绝不会凭空多给自己一张牌。

### 判断 6 条

- **`from` 是白名单，只认 `'foeHand'`（省略=默认）。** 不做「非 foeHand 就取反」的推断：
  `other(side)` 反推会允许写出「复制自己手牌」这种对着卡面完全对不上的效果，
  而这类错误不会报错、只会安静地给 AI 多一张牌。词表外的值一律丢弃，探针 [1]
  用 `selfHand` / `deckTop` / 空串 / 大小写不同的 `foehand` / `123` / `true` 六个反证钉住。
- **复制 ≠ 夺取。** 挑牌用 `pool.slice()` 再 `shuffle`，不动对手真实手牌数组的顺序；
  原卡仍留在对手手里。探针 [3a] 断言对手 `handCount` 前后不变，[2a] 断言 core 侧
  对手 `hand` 的内容与顺序都没被动过。
- **副本必须按卡库条目重建（`cardEntry` + `toHandCard`）。** 手牌里的类型词是
  legality 侧词汇（随从在手里叫 `follower`，卡库里叫 `minion`），照抄卡库字段会得到
  一张「打不出去的空壳」。这一条是实测撞出来的：探针 [3a] 第一版断言副本的
  `type === src.type`，得到 `follower ≠ minion` — 断言改的是探针，不是数据。
- **手牌上限 9 是落地时的判断，core 不做。** 满了就不加（与回手同口径），
  不抛异常、也不写事件。`count` 原样透传到 adapter（[2d] 确认 `count: 3` 不被 core 截断）。
- **没有卡库条目的 token 被跳过。** `cardEntry` 找不到就 `continue`——宁可少一张副作用，
  也不能往手牌里塞一个没有费用/类型的幽灵。
- **两条路径都得接线。** 入场曲走 `resolveDamageOps`，这张卡的【进化时】走
  `resolveEvolveOps`（`replayOnPlay` 在展开期把 onPlay 借过去）。只接一条的话效果是：
  入场曲照常复制、进化时安静地不复制——正是最容易漏测的那一半。

### 新分支别忘了 `carrySettleConds`

第一版分支写的是 `{ ..., ...gateOf(s) }` 就直接 push。`gateOf` 只搬**条件门** `gate`，
而 `requiresUnitTarget` / `requiresLeaderTarget` / `requiresDamagedTarget` / `repeat`
要单独过 `carrySettleConds(op, s)`。漏了的后果是「有目标才发动」退化成无条件发动。
探针 [1] 的 gate 透传断言当场报红（`effects.js` 该处已修）。这条记在这里是因为
**它是这一片最容易复发的错**：新加分支时人只记得 `gateOf`，因为它在每个分支里都出现；
`carrySettleConds` 只出现在需要结算前置条件的那几个分支里。

### 静默失败面（探针各钉一条）

- `copyFoeHandCard` 压根没展开分支 → 0 条 op，数据写对也等于没写（[1] 的基准断言）。
- `from` 词表外 → 整条丢弃（[1] 六连反证）。
- `count` 为 0 / 负数 / `NaN` / `'x'` → 丢弃（不多算）；`null` / 缺省 → 1；`2.7` → 2（[1]）。
- 条目不是对象（`null` / `'x'` / `5`）、空数组、`null` 源 → 0 条，不抛（[1]）。
- 无收集器 → 不抛、双方手牌都不变（[2b]）；收集器类型不对（`null` / `{}` / `0` / `'x'`）同样不抛（[2c]）。
- op 名拼错（`copyCards`）→ 不会被 `copyCard` 分支误命中（[2e]）。
- 对手手牌为空 → 不复制、不抛、本体照常入场（[3b]）。
- 手牌满 9 → 不加入第 10 张，也不写事件（[4b]）。
- 别把「随机」写成 `Math.random` → 同 seed 两次必须挑中同一张（[3c]）。

### 顺带确认

`onEvolve` 的 `replayOnPlay` 指针没被压掉（[0] 断言 `effects` 恰好两个键、
`replayOnPlay === true`），且**进化时确实会再复制一张**——[4a] 用「打出时对手手牌为空、
进化前才塞牌」把两次复制分开观察，避免「一次复制被当成两次」。
[5] 扫全库确认 `copyFoeHandCard` 只被这一张卡使用。

连带收益：`replayOnPlay` 的 42 张里最后一处「空重放」归零。
`logs/_probe_c2_evolve.mjs` 里那条已知缺口断言从「只剩 1 张：`10912120`」改成
「必须是 0 张」，并把 `10912120` 加进逐张反向守卫（点名盯着它别退回空重放）。
按纪律改的是断言，不是数据。

### 数据

`10912120` 新增
`"onPlay": { "copyFoeHandCard": [{ "from": "foeHand", "count": 1 }] }`
（该卡改动前 `effects` 只有 `onEvolve: { "replayOnPlay": true }`；卡面里的
「以非公开形式」不生成额外字段——手牌内容本来就对对手不可见，没有第二层要建模）。
备份：`sv-cards.json.bak-onplay-c6c-20261026T191528Z`（1588902 → 1589046 字节）。
全字段 diff：卡数 904 → 904，差异卡恰好 `['10912120']`，无 CR、无 BOM、尾换行保留。

### 顺带

回归：`logs/_probe_onplay_c6c.mjs` 85/0、`test/smoke.js` 270/0、`logs/_sweep.mjs` 211/0。

---

## 批次 B1 + B2 + G1（15 + 1 张，2026-10-26 / 27）

三批合并记录。B1、B2 当时为连续推进没有逐批落笔，事后按 `sv-cards.json.bak-fill-*` 的
effects 全字段 diff 回填卡号，判定口径与前面各批一致：**卡面写了该时点、`effects` 里缺该键**。
（回溯方法：拿 `bak-fill-b1` 与 `bak-fill-b2fix` 逐卡比 `JSON.stringify(effects)`，差集即 15 张。）

### 批次 B1（8 张，全部 `onEvolve`）

| id | 名称 | 写入 |
|---|---|---|
| `10062110` | 铁拳神父 | `onEvolve.vanish`（`onSuperEvolve.vanish` 同批补，卡面两段同句） |
| `10203110` | 联结的天使·蕾娜 | `onEvolve.evolveBoard` |
| `10304120` | 涸绝的显现·吉尔内莉莎 | `onPlay.buff` + `onPlay.toHand` + `onEvolve.buff` |
| `10461120` | 克己复礼的修女·拉姆蕾达 | `onEvolve.grant`（`onTurnEnd.damage` 同批） |
| `10532110` | 失眠女巫 | `onPlay.emblemGain` + `onEvolve.emblemRemove` |
| `10701110` | 纯真孩童 | `onEvolve.draw` |
| `10861110` | 图书室的魔女·莉莉尤姆 | `onEvolve.silence` + `onEvolve.damage`（`lastWords.draw` 同批） |
| `10964120` | 翼天的变貌·奥梅里欧 | `onEvolve.destroy` |

### 批次 B2（7 张）

| id | 名称 | 写入 |
|---|---|---|
| `10272110` | 心灵屠戮者·菲亚 | `onPlay.transformHand` |
| `10431120` | 流浪的家庭教师·斯芙拉玛尔 | `onEvolve.grant` |
| `10633110` | 魔醉的教师 | `onPlay.summon` + `onEvolve.buff` |
| `10821120` | 寡言的刺客·夏伊莉 | `onEvolve.grant` |
| `10854110` | 出发的憧憬·苇剑&武津御 | `onPlay.modes` + `onEvolve.modes`（**探针显式 skip，见下**） |
| `10874120` | 你的前辈·欧丝 | `onPlay.toHand` + `onEvolve.selfEvolve` |
| `10932110` | 心醉的研究者 | `onPlay.summon` + `enhance.cost` + `onEvolve.grant` |

### 批次 G1（1 张）

| id | 名称 | 写入 |
|---|---|---|
| `10313110` | 不弑的团结者 | `onPlay.summon`（常数身材，见下「selfCopy 拿不到 entrant」） |

### 同批修掉的两处引擎缺陷

两处都是 B2 的**反例断言**逼出来的——正例全绿，反例才露馅：

1. **`applyBuffOp` 的 `enemyFollowerAll` / `selfFollowerAll` / `otherSelfFollowerAll` 分支忽略 `where` 和 `cls`。**
   卡面写「己方其它随从」，结算成了「己方全部随从」。修法：三个分支统一走 `dynamic.js` 的
   `poolForCls(pool, op)`（= `filterPool(pool, op.where)` + 职业前缀匹配），`damage.js` L1039–1047。
   露馅的卡是 `10633110`（断言「没波及其它随从」）。
2. **`expandEffects` 的 `buff` 展开循环从不转发 `where`。**
   数据里写了 `where`，展开出的 op 上没有 —— 于是第 1 条修好了照样不生效。
   修法：`const buffWhere = whereOf(b.where); if (buffWhere) op.where = buffWhere;`，`effects.js` L1313 附近。
   这是 `progress.md` §7「限定词必须每一层都搬运」的第二个实例。

### 四个坑（起因；结论已写进 `progress.md` §9）

| 坑 | 现象 | 起因 |
|---|---|---|
| `where.type: 'minion'` 静默失效 | `10272110` 变身出「屠戮人偶」而非「人偶随从」 | 卡库用 `type:'minion'`，`tohand.js` L21 的 `ENGINE_TYPE` 映射到 `follower`，`matchWhere` 只认引擎词 ⇒ 该 where 筛空全部候选。改用 `tribe` 或不写 `type` |
| 探针手牌实体 `type` 必须 `'follower'` | `10313110` 探针「场上 2 个复制 → 0」，**不报错、PP 照扣、牌照删** | `legality.js` L709 判 `asCard.type === 'follower'`；`playAsCard`（`dynamic.js` L171–187）对 `'normal'` 原样返回手牌实体，不改写 type |
| `selfCopy` 的产物拿不到 `entrant` | `10313110` 的 `selfCopy + buff{to:'entrant',deltaHealth:-1}` 把本体改成 4/6，复制体仍 4/5 | `entrant` 指打出的本体（`damage.js` L1024–1027 读 `opts.entrant`，L1782 赋值），`summon.js` L74–91 的 selfCopy 落点**不改写 `opts.entrant`** |
| 浅模拟验不了 `modes` | `10854110` 两个模式都靠抽牌 | `legality.js` L24 只透出 `deckCount`，不往手里塞牌。按「假绿比不测更危险」写成 `⊘ skip` |

### 关于 `10313110` 的取舍（写清楚，免得下次又试一遍）

卡面是「召唤 1 个自身的复制，**使其-0/-1**」。直觉写法 `selfCopy + buff{to:'entrant'}` 不可行
（见上表第 3 条）。最终写成常数：
`summon:[{cardId:"10313110", name:"不弑的团结者", attack:4, health:5, count:1, keywords:["突进","守护"]}]`。

**丢失的语义**：卡面是「复制**当前**身材」，常数写法下若本体被 buff 过，复制体仍是 4/5。
**为什么还是这么写**：不写的代价是 AI 完全不知道这张卡能铺场（严重低估）；常数写法的代价只在
本体被 buff 的少数局面下偏差 1 点身材。**宁漏算不虚高**在此处的判断是「少算一点身材」<「整张卡看不见」。
**下次遇到同类卡**：不要继续堆常数，应当新增「前一个 op 的产物」通道——否则第二张、第三张会越写越偏。
这条已写进 `docs/text-gaps-blocked.md` §9。

### 收尾事实

- 备份链：`bak-fill-b1-20261026T222248Z` → `bak-fill-b2-20261026T223218Z` → `bak-fill-b2fix-…223736Z` → `bak-fill-g1-…224836Z`。
- 每批都做了全字段 diff：卡数恒为 904、非 `effects` 字段变更 0 处、无 CR、尾换行保留、
  `JSON.stringify(JSON.parse(s),null,2)+'\n'` 回环字节一致。
- 回归：`test/smoke.js` 270/0、`logs/_sweep.mjs` **214/0**（`_probe_gap_10313110.mjs` 8/0 已入网）。
- 缺口：`logs/_audit_text_gaps.mjs --write` 后 **24 张**（入场曲 5 / 进化时 17 / 启动 2），逐张判定见 `docs/text-gaps-blocked.md`。

---

## 苍穹六龙批（9 张 + 5 边界判定，2026-10-27）

目标：补齐「苍穹六龙（`setId ≥ 10004`）及之后 + token」的 14 张缺口。
24 张缺口里 10 张是苍穹六龙以前（`setId < 10004`），按用户指示「可暂时放弃」；剩 14 张
= 9 张可补 + 5 张边界。本轮补全 9 张，5 张边界与 10 张暂缓重新归类进 `docs/text-gaps-blocked.md`。

### 9 张已补

| id | 名称 | setId | 写入 | 新机制 |
|---|---|---|---|---|
| `10473110` | 向往天空的回归者·卡西乌斯 | 10004 | `onPlay.damage` enemyFollowerAll，`amountSpec:{ref:'handTribeFollowerMaxAttack',tribe:'创造物'}` | `evalAmount` 新 ref（读不到取 0） |
| `10544110` | 约束的《正义》·伊兰翠 | 10005 | `onEvolve.removeKeyword` selfUnit 守护 + `onEvolve.grant` selfUnit 威慑 | 新 op `removeKeyword` |
| `10554110` | 充实的《恋人与节制》·米路缇欧&卢泽 | 10005 | `onEvolve.destroy` `{to:'otherFollowerRandom',count:6}` | `DESTROY_TARGETS` 新目标（跨双方，排除自身） |
| `10741120` | 载运飞龙 | 10007 | `onEvolve.handBuff` `{deltaAttack:2,deltaHealth:2,count:1}` | 新 op `handBuff`（保守取最高攻击） |
| `10764110` | 裁神的安纳提玛·罗德欧 | 10007 | `onEvolve.amuletCountdown` `{delta:1,name:'月影指环',count:1}` | `amuletCountdown` 具名分支（挑场上同名护符） |
| `10833110` | 玛纳利亚文书官·琪可 | 10008 | `onEvolve.handCost` `{delta:-1,permanent:true,type:'spell',tribe:'玛纳利亚'}` | `handCost` 加 type/tribe 过滤 |
| `10853110` | 诚实的诅咒师·丝姬 | 10008 | `onEvolve.handBuff` `{deltaAttack:3,deltaHealth:0,count:1}` | `handBuff` |
| `10874110` | 决断的交错·亚修雷&莉缇雅 | 10008 | `onEvolve.destroy` `{to:'enemyFollowerRandom',count:2,where:{keyword:'守护'}}` | `filterPool` 关键词维度（对手侧） |
| `10931120` | 钥灵 | 10009 | `onEvolve.counter` `{name:'spellboost',amount:4,to:'handOne'}` | `counter` `to:'handOne'`（取当前计数最低那张） |

### 新增/扩展的引擎通道（8 项）

| 通道 | 位置 | 说明 |
|---|---|---|
| `handBuff` | `effects.js` 解析 + `damage.js` 结算 | 「选手牌 1 张随从 ±X/±Y」；type 缺省 `follower` |
| `removeKeyword` | `effects.js` + `damage.js` | 「失去指定关键词」，只删一个，不 silence 全体 |
| `otherFollowerRandom` | `effects.js` `DESTROY_TARGETS` + `damage.js` | 跨双方随机 N、排除自身 |
| `where.keyword` | `effects.js` `whereOf` + `damage.js` `filterPool` | 「拥有【守护】的随从」 |
| `amuletCountdown` 具名 | `effects.js` 转发 `name/count` + `damage.js` | 「使场上随机 1 张『月影指环』倒计数+1」 |
| `handCost` type/tribe | `effects.js` 转发 + `damage.js` | 「玛纳利亚·法术费用-1」，`permanent` 表常驻 |
| `counter to:'handOne'` | `damage.js` | 「选手牌 1 张发动 4 次魔力增幅」，取当前计数最低 |
| `evalAmount handTribeFollowerMaxAttack` | `damage.js` | X = 手牌中创造物随从最大攻击力，读不到取 0 |

### 保守口径（漏算优于误算）

- `handBuff` / `counter handOne` 的「选手牌 1 张」：不偷看 RNG，`handBuff` 取最高攻击、
  `counter handOne` 取当前计数最低——宁可少算收益，不虚高。
- `10473110` 的 X 读手牌里创造物随从的最大攻击力，读不到（手牌无该类型）取 0，不是报错。
- `10874110` 只打**对手**的守护随从（`enemyFollowerRandom`），不是双方。
- `10554110` 的「随机 6 个其他随从」用 `pickTargets` 按血量升序取前 6，与所有「随机 N 个」同口径。

### 5 张边界（不补，setId ≥ 10004 或 token）

`90034120` 式神·贵人（被破坏者原始数值累计）、`10502120` 军配团扇（对手手牌 top-3 费用）、
`10514110` 倒吊人（对手牌库复制）、`10602210` 被侵略的世界（对手牌库复制）、
`10624120` 古旧天剑（信仰系统）。其中 3 张碰对手私有信息边界，逐卡见 `docs/text-gaps-blocked.md` §1。

### 10 张暂缓（苍穹六龙前 setId < 10004）

`10104120` `10113120` `10161110` `10173130` `10173140`（10001 传说揭幕）、
`10272120` `10273110`（10002 无限进化）、`10332210` `10334120` `10354110`（10003 灾杰的继承者）。
逐卡「缺什么」见 `docs/text-gaps-blocked.md` §2。

### 回归

- `docs/text-gaps.md` 重生成：**24 → 15**（入场曲 4 / 进化时 9 / 启动 2）。
- `test/smoke.js` 270/0、`logs/_sweep.mjs` 214/0。
- `logs/_probe_c2_evolve.mjs` 三处进度断言更新（补 8 张 onEvolve 所致）：
  已有 onEvolve `163→171`、真缺口 `17→9`、正文型 `121→129`；探针自身 53/0。
- 备份：`sv-cards.json.bak-skybound-20261027T102119Z`（本轮完成态快照，供后续 diff）。

## 2026-10-28 · set 10010 涅格尔赫亚弑神事件：19 张补齐（入场曲 12 → 0）

新卡包 10010（76 张，其中 12 张带【入场曲】却无 `onPlay`）全部落地，缺口台账 **23 → 15**
（入场曲 4 / 进化时 9 / 启动 2，剩下的全是苍穹六龙（10004）及更早的卡包与衍生物，按用户裁定不再补）。

### 三批数据

| 批 | 卡 | 要点 |
|---|---|---|
| 1–2（11 张） | `11074110` 人灭三恶·兰佩吉、`11012110` 好奇的老鼠、`90061140` 地害之兔、`11042120` 侦察龙人、`11052120` 桀骜半人马、`11044120` 龙惧·吉尔沃、`11034120` 劫焰奇美拉、`11022120` 变心卫士、`11011110` 优雅看护者、`11013110` 传心搭档犬、`11072110` 人灭富豪 | 入场曲/进化时/超进化时/攻击时/谢幕曲/融合六类 |
| 3（8 张） | `11021120` 宝石淑女、`11024120` 千金大参谋·阿尔梅莉洁、`11032120` 风暴支配者、`11052110` 永住守墓人、`11053110` 鬼录护士、`11054110` 残思侦探·诺克坦、`11062120` 有翼奏者、`11072120` 发射器猫人 | 入场曲里几乎全是「召唤 1 个具名衍生物」，另有 3 张卡面写「**消失时**」 |

### 新增/修正的引擎通道（4 项）

| 通道 | 位置 | 说明 |
|---|---|---|
| `onVanish` 时点 | `effects.js` 分派 + `mock-game.js` `settleVanishWatchers` + `legality.js` 镜像 | 见下「消失时点的口径」 |
| `grant` 的 `seq` 转发 | `effects.js` `grant` 分支 | 见下「buff 与 grant 的同一目标」 |
| `summon` 的 `gate.consume` 扣款 | `summon.js` `applySummonOps` | 原来**只判不付**：土之印留在场上，后续所有土之秘术/土之印判据都高估一遍。改用与伤害通道同一套 `gateSatisfied` + `payConsumeGate`，非消耗型 gate 行为不变 |
| `10774120` 补 `tribe:['创造物']` | 数据 | 它自己的「自己的创造物·随从进入战场时」监听与 `enterTribeDistinct:创造物` 门槛都读入场者的 `tribe`，缺了它整段永久不成立。普查脚本 `logs/_survey_summon_tribe.mjs` 现在报 0 处 |

### 消失时点的口径（`onVanish`）

卡面「**消失时**」在引擎里就是既有的 `vanished` 标记，不新造状态。三个约束：

1. **只在自己的回合广播**。「若为自己的回合」写成 `settleVanishWatchers` 的早退
   （`g.activePlayer !== ownerSide` 直接 return），而不是 `gate.src`——它管的是「这个时点发不发生」，
   不是「这条 op 成不成立」。
2. **只对 `vanished === true` 的死亡广播**。普通破坏/战斗死亡走 `onDeath`，两条时点不能混。
3. **`settleDeaths` 是唯一收口**：真对局在 `mock-game.js`，浅模拟镜像在 `legality.js` `simLastWords`，
   同一个 `vanished` 过滤 + 同一个 `sweepWatchers('onVanish', ['ally'])` 口径。
   护符侧的缺口**已接线**（见下「批 5」）：护符离场统一走 `markGone`，由 `sweepZone` 排进 deaths。

监听桶返回 `effects.onVanish?.[opts.who]`，与其它监听时点同构，所以走查器**必须**带上 `who`
（缺 `who` 时返回空，不会掉进 `onPlay` 兜底——`test/smoke.js` 里有一条专门的回归守卫）。

**两种形状**：以上是「自己的卡牌消失时」的**监听式**（`effects.onVanish` 下按 `ally`/`allyOther`/`enemy`
分桶，且带「若为自己的回合」早退）。另有「**本卡牌**在战场上消失时」的**自指式**——ops 直接写在
`effects.onVanish` 顶层、无桶、无回合限定（`11003210` 理想国·涅格尔赫亚）。两者共用同一个键，
分派时靠 `opts.who === 'self'` 区分：`selfPhaseOps(effects.onVanish)` 剥掉桶键，剩余为空则返回 `null`
（**必须返回 `null`**，否则会掉进 `onPlay` 兜底把入场曲再跑一遍）。结算侧对应
`mock-game.js` 的 `resolveSelfVanish`（排在 `activePlayer` 早退**之前**——自指式没有回合限定）
与 `legality.js` 的镜像循环。

### buff 与 grant 的同一目标（`seq`）

`11052110` 卡面是「使 1 个亡者随从获得【突进】，并 +2/+2」——两条 op 必须落在**同一只**身上。
`expandEffects` 的固有顺序是 buff 在前、grant 在后，而 `pickTargets` 按血量升序挑目标：
先 +2/+2 会把 1 血的那只抬到 3 血，第二支就漂到另一只身上。修法是把 `buff` 早已有的 `seq`
转发也接到 `grant` 上（`effects.js` ~L1458），由 `applyDamageOps` 的既有排序统一重排。
只对带有限 `seq` 的 op 生效，存量 963 张卡没有任何 grant 带 `seq`，行为逐字不变。

### 刻意偏差（漏算优于误算）

| # | 偏差 | 位置 |
|---|---|---|
| 1 | 【进化时】「随机 1 个随从」取血量最低而非随机（`11042120`） | `evolveBoard` |
| 2 | 【模式】`pickMode:'minCost'` 平局取第一条（`90061140`） | `effects.js` |
| 3 | 「主战者生命值上限变为 X」（ratio）向下取整但不低于 1 | `leaderMaxHealth` |
| 4 | `entrantMatches` 的 `when.type` 在入场者类型未知时判 false（`11072110` 的融合材料） | `damage.js` |
| 5 | `chosenUnitEvenIfDead` 只看「选过」不看血量（成对 op 的第二条不许因第一条打死而失效） | `damage.js` |
| 6 | 所有「随机 N 个」一律 `pickTargets` 血量升序（确定性，对局可复现，不偷看 RNG） | `pickTargets` |
| 7 | `summon` 的 `tribe`/`atk`/`life`/`keywords` 必须内联进 op——核心不查卡库（构建期由 `extract-effects.js` 内联） | `summon.js` |
| 8 | `summon` 的 `keywords` 是**整表覆盖**，不是追加（所以衍生物的【疾驰】要原样重述一遍） | `summon.js` |
| 9 | `onVanish` 不带入场者过滤（`entrant` 恒为 `null`），也没有递归保护 | `mock-game.js` |

### 回归

- `docs/text-gaps.md` 重生成：**23 → 15**（入场曲 4 / 进化时 9 / 启动 2）。
- `test/smoke.js` **286/0**（`[49]` 组新增 6 条：`onVanish` 分派与兜底守卫、护士回血/诺克坦召唤、
  守墓人的 `seq` 同目标、土之秘术召唤扣款、巨像监听种族过滤，并把「11 张补齐卡」的键表扩到 19 张）。
- `logs/_check_drop.mjs`：19 张全部条目都能展开（走查器修正：监听桶必须传 `who`，否则整桶漏算成 0）。
- `logs/_sweep.mjs` **221/0**。三处探针随之更新：
  - `_probe_effect_consumers.mjs` 登记新顶层键：`onVanish` 进 `PHASE_KEYS` / `BUCKET_PHASES` / `PHASE_ARGS`，
    `oncePerTurn` 进 `META_KEYS`（消费者是 `mock-game.js` 的 `sweepWatchers`）。
  - `_probe_c2_evolve.mjs` 分母更新（口径未变，是分母变大）：evoText 180→**199**、onEvolve 171→**190**、
    指针型 42→**45**、正文型 129→**145**。真缺口仍是 **9**（旧卡包）。
  - `_probe_c2b_super.mjs` 分母更新：`<sev>` 95→**105**、onSuperEvolve 95→**105**、追加型 90→**100**，真缺口仍 **0**。
- 备份：`.bak-fill-10010b3-20261028T103611Z`、`.bak-fix-10774120-20261028T103904Z`。

### 批 4 · 最后 6 张（19 → 25，set 10010 实质清零）

| 卡 | 卡面 | 落点 |
|---|---|---|
| `11012120` 花园精灵 | 回合结束时，将 1 张「森林的奥秘」和 1 张妖精加入手牌 | `onTurnEnd.toHand` ×2 |
| `11021310` 突击号令 | 召唤 2 个进化的「铁甲骑士」 | `onPlay.summon`（`evolve:'normal'`、`count:2`、`keywords:['屏障']`） |
| `11043310` 俯瞰的目光 | 【模式】召唤 1 个好奇的老鼠／给对手随从伤害／从左起 2 个随从 +1/+0／检索 3 张神域的物证 | `onPlay.modes` + `modeCount` |
| `11051310` 灵魂逃亡 | 将 1 张怨灵加入手牌 | `onPlay.toHand` |
| `11053310` 诺克坦的审讯 | 对所有对手随从造成 X 点伤害；X = 自己场上「证据」数。随后让自己场上证据全部**消失** | `damage.amountSpec{ref:'boardTribeCount'}` + `destroy{via:'vanish'}` |
| `11071310` 组装失败 | 将 1 张「改良型·悬丝傀儡」加入手牌，随机获得【突进】+【毁灭】或【突进】+【守护】 | `toHand` 分支对 + `randomPick` |

`11071120` 异界来访者（6 费 4/4，正文只有【疾驰】【灵气】）**不写 `effects`**：两个关键词已在
`keywords` 里由引擎直接生效，为它编一份空效果只会让评分以为它有多余收益。它是 set 10010 里
唯一「有正文无 effects」的一张，也是**非缺口**——所以覆盖表里的 75/76 就是 100%。

### 新增/扩展的引擎通道（2 项，均为追加式分支）

1. **`selfFollowerLeftmost`**（`11043310` 模式(2)「从左起的 2 个随从」）。
   原先 `BUFF_TARGETS` 只有 `selfFollowerRandom/Chosen/All` + `otherSelfFollowerAll`，
   最接近的退化选择是「随机 2 个」——但那会算错目标。改为在 `BUFF_TARGETS` 与 `GRANT_TARGETS`
   **两张表**同时加入该落点（位置都在 `selfFollowerRandom` 之后），并在 `damage.js` 的
   `applyBuffOp` / `applyGrantOp` 各加一个 `case`，取 `poolForCls(...).slice(0, count)`。
   两张表必须同步增删：只加一张时另一支会被 `expandEffects` 静默丢弃，`test/smoke.js` 有守卫。

2. **`boardTribeCount`**（`11053310` 的 X＝场上「证据」数）。
   `evalAmount` 新增一支：数 `self.board` 里 `health > 0` 的随从 + `self.amulets` 里未 `expired`
   的护符，条件是 `card.tribe` 含 `spec.tribe`。**注意 X 必须写成 `amountSpec`**：
   伤害段的动态值只读 `d.amountSpec`，把对象塞进 `d.amount` 会因 `Number.isFinite` 失败而
   **整条 op 被丢弃**（这条坑实测踩过一次）。

### 两处数据修正（不是效果，是 `keywords`）

`11021310` 突击号令 与 `11071310` 组装失败 都是**法术**，但 `keywords` 字段里曾被写进
`["屏障"]` / `["毁灭","守护"]`——那是效果文本里的词，引擎却会把 `keywords` 当成「这张牌
自带的能力」读：屏障会进守护判定，毁灭会影响战斗结算，等于凭空多两个关键词。两张已清成 `[]`。
`11043310` 的 `["模式"]` 是合法元数据（标记这张牌有【模式】选择），保留。

### 回归（批 4）

- `logs/_probe_10010c.mjs`（新增，7 段）：数据形状 + 真实结算。**48/0**。
  覆盖：`onTurnEnd` 真在回合结束时发牌、2 个铁甲骑士都 `evolved` 且带屏障、
  `modeIndexes:[1,3]` 双选模式、`selfFollowerLeftmost` 只涨前 2 只（第 3 只不动）、
  2 张证据护符全消失且对手 3 个随从各吃 2 点（X 现数）、6 个 seed 覆盖到两种随机分支。
  - **坑**：`makeRng` 是 LCG，相邻 seed 的整条序列只差一个常量，连续取 `9107..9114` 会在
    同一消耗位置上全部落到同一半区，看起来像「随机不生效」。seed 必须跨大取。
- `test/smoke.js` **290/0**（`[49]` 新增 4 条：6 张卡的键表 + 纯关键词卡不算缺口、
  法术 `keywords` 回归、`selfFollowerLeftmost` 双表守卫、`boardTribeCount` 的 0/3 两档）。
- `logs/_sweep.mjs` **222/0**。
- 备份：`.bak-fill-10010c-20261028T110536Z`（写入前）。

## 未补的 8 张（set 10005–10009，2026-10-28 收尾留档）

批 4 之后全库复查：**set 10007 / 10010 已 100%**，剩下的「有正文无 effects」共 55 张，
其中 28 张是 set ≤ 10004（苍穹六龙及更早，已定不补）、18 张是 set 90000 衍生物（越界）、
1 张 `10851110` 是纯关键词卡（非缺口）。**真正待补的只有 8 张**：

| 卡 | 包 | 卡面 | 卡在哪 |
|---|---|---|---|
| `10924120` 武皇的变貌·贝尔铁佐 | 10009 | 关键词 + 「1 回合可以攻击 3 次」 | 只需 `attackTimes`，**零风险，随时可加** |
| `10513310` 优雅的虫风花 | 10005 | 抽 X 张，X = 自己的【连击】 | `draw.count` 只收固定数；需加 `countSpec`（与 `draw` 已有的 `costEqSpec` 同构） |
| `10961110` 条规成员 | 10009 | 主战者回复时，若为自己回合则本随从进化 | 缺「主战者回复」监听时点，需新开一个 `sweepWatchers` 桶 |
| `10502120` 手持军配团扇的伟丈夫 | 10005 | 双方手牌「原始费用最高 3 张」费用合计比较 → 破坏对手全场 | 缺「双方手牌费用合计比较」这类 gate（现有 gate 只有 `handCount/handSameCost/ownCardCost…`） |
| `10533310` 壮美的明越花 | 10005 | 全场随从变身为自己牌组**随机** 1 张随从的复制 | `transform` 的 `into` 是展开期内联的固定卡，不能结算期从牌组抽 |
| `10602210` 被侵略的世界 | 10006 | 【启动】选 1 张手牌，变身为对手牌组**随机** 1 张卡的复制 | 同 `transformHand` 的 `into` 固定卡限制 |
| `10862120` 深渊探究者·维切 | 10008 | 在手牌中发动：自己随从超进化时费用 -3 | 缺「手牌中被动触发」通道（`onSuperEvolve` 只监听自己超进化那一下） |
| `10953310` 驱逐死神 | 10009 | 给 1 个随从**动态赋予**「谢幕曲：召唤同名随从」 | 引擎能 `grant` 关键词，但不能把一段效果挂到已有单位上 |

共同点：后 5 张不是「补数据」而是**新机制**（结算期随机变身 ×2、手牌内被动触发、动态效果赋予、
跨方手牌比较），按既定口径「引擎只做小的、追加式、向后兼容的扩展」需要单独立项评估，
不适合在补数据批次里顺手加。前 3 张是安全的增量。

### 收尾后回查（批 5 之后）

上表已清掉 2 张：

| 卡 | 结论 |
|---|---|
| `10862120` 深渊探究者·维切 | **已补**——「在手牌中发动」的通用通道 `applyHandPassives` 落地后，它只是 `handActive.onAllySuperEvolve.cost` 一条数据 |
| `10924120` 武皇的变貌·贝尔铁佐 | **非缺口**——`attackTimes: 3` 早已在卡库顶层，引擎 `mock-game.js` 直接读（与 `11071120` 同类：纯关键词/纯静态能力，不该写空 `effects`） |

真剩余 **6 张**：`10513310`（draw 需 countSpec）、`10961110`（需「主战者回复」监听时点）、
`10502120`（需跨方手牌费用合计比较 gate，且浅模拟不偷看对手手牌、会与真实引擎不同口径）、
`10533310` / `10602210`（结算期从牌组随机变身，`transform.into` 是展开期内联的固定卡）、
`10953310`（动态给已有单位挂一段谢幕曲）。

## 批 5 · 自指消失时点 + 护符离场收口 + 证据卡组（2026-10-28 收尾）

| 通道 | 位置 | 说明 |
|---|---|---|
| 自指 `onVanish` | `effects.js` `selfPhaseOps` / `mock-game.js` `resolveSelfVanish` / `legality.js` 镜像 | 见上「消失时点的口径」 |
| `markGone` + `sweepZone` | `damage.js` `applyDestroyOp` | 护符离场不再立即 splice，改为打 `destroyed`（消失时加 `vanished`）标记，由 `applyDamageOps` 尾部的 `sweepZone(owner,'amulets',deaths)` 排进 deaths。**护符的 `life` 在卡库恒为 0**，`health <= 0` 永远判不出它们的死亡，所以只能走标记 |
| `selfAmuletPick` 进 `DESTROY_TARGETS` | `effects.js` | 原先不在词表里 → op 在展开期被静默丢弃：启动照抽，证据却不减，`11003210` 的回血也就永远不触发 |

**语义口径**：`selfAmuletPick` **不排除**承载启动的那张自己——卡面写「使自己的战场上的证据-1」，
没有「其他」。场上只摆 1 张物证时启动即自消，这正是 `11003210`「本卡牌消失时回血 2」的设计前提。
`test/eval_evidence_live.js` 的对应断言按此改写（原断言写的是「原 1 张 + 召唤 1 张 = 2」，那是旧口径）。

**数据**：

- 8 个 set-10010 纹章本体全部落地（`data/emblems.json` 72 条现在全部有 `effects`）。
  `quest` 键是注解元数据（`{kind, need, implemented}`），不是运行时效果，**不需要引擎支持**；
  真正的门槛写在同一条纹章的 `onTurnEnd.gate` 里（`earthSigil` + `consume`）。
- `handActive` 覆盖 23 张，含 `10862120`。
- 新增卡组 `data/decks/svwb-精灵-13.json`（40 张：10 精灵证据 + 6 中立证据 + 2+2 普通随从）。
  文件名排在 `svwb-精灵-01.json` **之后**，`test/bench.js`「每职业取第一套」的选项不变，
  所以 bench 基线不动；证据机制通过 `test/eval_evidence_deck_live.js` 单独进真实对局验证。

**回归**：

- `test/smoke.js` **290/0**。
- `test/bench.js --policy random` **74/25/1**、`--policy heuristic` **94/6/0**，卡组告警 0 条（与 98 套时逐字相同）。
- 6 个定向探针全绿：`eval_evidence_live` / `eval_evidence_hand_live`（`statsFrom` 取本体身材、
  `handTribeAmulet` 门槛 + 按 tribe 弃牌 + `discard.all`）/ `eval_evidence_deck_live`
  （16 种证据卡进入真实对局，137 个动作，0 告警）/ `eval_emblem10010_live` /
  `eval_handactive_live`（17/17）/ `eval_density`。

探针踩到的两个坑，记下来免得下次重犯：

- **PP 上限 10 封顶**：`setResourceTo(side, 10)` 之后「能量点最大值 +1」会被夹住，读数不动。
  验 ramp 类效果要把 PP 写在 7 之类的中段值上。
- `restore.what = 'maxPp'` 的结算点在 `damage.js` `applyRestoreOp`（同时抬高上限并补当回合余额），
  与 `'pp'`（只补余额、不得越过上限）是两条不同路径。


## 批 6 · 最后 6 张「需新机制」卡（2026-10-28）

6 张全部落地，对应 6 条新开通道。共同前提：**引擎先有通道，数据才落地**——数据里写了引擎不认的键，
读出来就是 0，卡面会静默变成空效果（这正是「需新机制」这一类卡此前的状态）。

| 卡 | 通道 | 位置 |
|---|---|---|
| `10513310` 优雅的虫风花 | `draw[].countSpec`（X 取计数器） | `core/draw.js` `countOf` / `countDraws` |
| `10961110` 静谧的舞者 | 新时点 `onLeaderHeal`「主战者回复时」 | `mock-game.js` `settleLeaderHealWatchers` |
| `10533310` 壮美的明越花 | `transformRandom`（结算期从牌组随机变身） | `effects.js` `src.transformRandom` / `damage.js` `applyTransformRandomOp` |
| `10602210` 被侵略的世界 | `transformHand[].into.fromDeck`（手牌变身） | `core/tohand.js` `fromDeck` 分支 |
| `10953310` 咒具厂的长 | `grantDeathSummon`（动态给已有单位挂谢幕曲） | `effects.js` `grantDeathSummon` |
| `10502120` 手持军配团扇的伟丈夫 | 新 gate `handTopCostSumGtFoe`（跨方手牌费用合计比较） | `core/dynamic.js` + `opts.handCards` 通道 |

### `draw.countSpec` 与连击的读取时点

两条动态 spec 通道并存，**词表刻意不同**：

- `costEqSpec`（既有）与 `countSpec`（新）都只认 `{counter:'<名>'}`，名 ∈ `ruleset.counters`
  （`combo / spellboost / collab / evolved / ougiSlot / shadow / earthRite`）。
- 伤害通道的 `countSpec` 认 `{ref:...}`（`selfOtherCardCount` / `boardDiff` / `lastDiscard`）。
  抽牌通道**故意不开** `ref` 词表：这里只需要计数器，多一个词表就多一处静默算错的机会。

`countOf` 三种返回严格区分：`undefined` = 没写 spec（照旧按字面 `count` 走）、
`number` = 合法（**0 也是合法值**，即「抽 0 张」，整条 op 由调用方跳过）、
`null` = spec 形状非法（同样跳过整条 op，不猜）。

**连击口径（不要「修」）**：`PLAY_CARD` 的计数器在 `mock-game.js` 的 `withOwnHand(...)` 里、
排在 `resolveToHandOps / resolveDrawOps / resolveDeckOps` **之前**累加，所以抽牌通道看到的
【连击】已经包含刚打出的这一张，而 `ruleset.counters.combo` 的描述写的是「本卡自身不计入」。
这是**既有的不一致**，且伤害通道（计数器累加在 onPlay 效果之后）看到的是相反口径。
两端都有卡依赖，改动会连带翻转一批已落地卡的行为，所以只记录、不修改。

### 新时点 `onLeaderHeal`（主战者回复时）

只在**净血量上升**时触发——`settleLeaderHealWatchers` 比较回复前后的 `health`，先扣伤害再回复
不算一次回复事件。三个调用点都在 `mock-game.js`（onPlay 治疗批、法术治疗批、监听器自身的治疗批）。

### 结算期变身：`transformRandom` 与 `fromDeck`

- `transformRandom`：`{to, deck, filter}`。`to` 走 `TRANSFORM_TARGETS`（本批新增 `selfFollowerAll`），
  `filter` 只认字面 `'minion'`，其它值等于「不筛」。每个目标**各自独立**从当前牌组随机取副本，
  **副本不消耗牌组**（`10533310` 的 FAQ 口径就是如此）。
- 手牌变身：`transformHand[].into = { fromDeck:'foe' }`，`pick:'chosen'` 由
  `ACTIVATE` 的 `handIndex` → `opts.chosenHandIndex` 选中；决策层不给值时退化为确定挑选
  （`legality.js` 不枚举手牌选择这一维，见下）。
- 两者共用 `morphUnit` 这唯一的落地实现，身材/关键词全部取副本。

**已知偏差（刻意的）**：变身来源读 `opts.piles`。浅模拟与部分通道不挂 `piles` 时，
这两条 op 会被整条跳过——方向是漏算，不会凭空造一个单位或一张牌。

### `grantDeathSummon`（动态挂谢幕曲）

`{to:'selfFollowerChosen'}` 之类，在结算期把「被破坏时召唤…」挂到**已存在**的单位上，
而不是卡表里静态的 `lastWords`。载体与静态谢幕曲同一个（`deathSummon` 字段 + `settleDeaths` 分流），
所以只写一次实现，不新增第二条死亡处理路径。

### 跨方手牌比较：gate `handTopCostSumGtFoe` + `opts.handCards`

卡面：「若自己的手牌中原始费用最大的3张卡牌的费用合计 **大于** 对手的……」。

- **不是 `handCount` 能表达的**：side 对象只带张数，正文在 `ctx.hands` 里；而 core 不认
  `'me'/'opponent'`。所以照 `deckPiles` 的先例，在 adapter 里翻译一次：
  `handCards(ctx, side) => { own, foe }`，经 `opts.handCards` 挂进 `ctx`。
  9 处 `applyDamageOps` 调用点 + 4 条其它通道（`draw/tohand/deck/summon` 的 gate ctx）都已接上。
- **`readState()` 里对手 `hand` 恒为 `null` 与此不冲突**：那是**决策层的信息集**；
  这里是**结算期的规则判定**——「对手手牌原始费用合计」是规则事实，不是被隐藏的信息。
- 读**原始**费用（`originalCost` 优先于 `cost`）：减费后的手牌不能因此掉出「最大的3张」。
- 手牌不足 3 张时按实有张数求和；「大于」不含相等。
- 拿不到 `ctx.handCards` 时门槛一律 **false**。浅模拟的合法性枚举没有手牌投影，
  于是这张牌在枚举期被当成「不发动」——有意保守，宁可低估它。
- 顺带把 `gatePasses` / `gateCore` 加了一个可选第 5 参 `ctx`（并透传 `all`/`any` 递归），
  否则 `gateSatisfied` 里的 `ctx` 到不了 gate 判定；不传即 `null`，既有调用点（如 `transcend.js`）不变。

### 决策层缺口（记档，未做）

`ACTIVATE` 的手牌选择维度仍未进 `legality.js`：动作里带 `handIndex`，引擎认，
但候选枚举不产出这一维，所以 bench/真实 AI 只会走「退化确定挑选」那条路。
补它会给每个启动式动作多出一串候选（候选面膨胀），留作单独评估。

### 回归

- `test/smoke.js` **290/0**。
- `test/bench.js --policy random` **74/25/1**（38.0 动作/局、10.9 回合/局）——与批 5 逐字相同。
- `test/bench.js --policy heuristic` **93/7/0**（28.5 动作/局、9.8 回合/局），卡组告警 0 条。
  **基线由 94/6/0 更新为 93/7/0，原因是可解释的**：`10513310` 在 bench 的
  「组合妖（进化妖）」卡组里，本批给了它真实效果（抽 X 张，X=连击）之后，这条线的胜负就动了。
  把它的 `effects.onPlay` 临时清空能**逐字复现** 94/6/0，确认差异全部来自这张卡，不是回归。
- `test/eval_density.js` 与 `tools/_probe-consistency.js`（「卡表 982 张，卡组 99 套（样本合计 647 套）」）无漂移。
- 定向探针 `test/eval_remaining_live.js`：6 张卡 5 块、共 74 条断言全绿。

### 一个必须记住的坑（本批踩到）

adapter 里三处 `settleLeaderHealWatchers(...)` 语句被**同行尾随注释**吞掉过（历史文件重建的产物），
表现是「监听器一声不响」而不是报错。凡是「时点不响应」，先确认调用语句没被注释吃掉
（`node --check` 通过不代表语句还在）。





