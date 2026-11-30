# 效果提取覆盖现状（A / B 类收官快照）

复现命令：

```powershell
node tools\wb\extract-effects.js                # 只看 dry-run：哪些卡提不出句子（⚠ 加 --write 会删掉手写 effects，见文末）
node logs\_probe_cover3.mjs                     # 覆盖率口径（卡组权重）
node logs\_probe_p2rest.mjs [偏移]              # 真缺清单（按套次排序，带原句）
node test\smoke.js                              # 冒烟 290 项
node test\eval_token_live.js                    # 衍生卡 6 块
node test\bench.js                              # 性能基线
```

## 数字

| 口径 | 结果 |
| --- | --- |
| 卡表总卡数 | 982 张 |
| 已写入 effects 的卡 | **896 张**（86 张为空） |
| 卡组权重总套次 | 2062 |
| 缺 effects 套次 | 44（纯关键词 34 + 真缺 10） |
| 覆盖率（旧口径，缺 effects 即算缺） | **97.9 %** |
| 覆盖率（新口径，剥掉纯关键词卡） | **99.5 %** |
| 纯关键词卡 | 11 张 |
| 真缺卡 | **3 张 / 10 套次** |

> 口径分两套，别混：「卡表 982 张」含**不可达的衍生卡（token）**，不进任何卡组；
> `_probe_cover3` / `_probe_p2rest` 量的是**卡组权重**（2062 个套次），所以 token 在这套口径里
> 权重为 0——它们的效果缺不缺，只能靠局面探针验（`test/eval_token_live.js`）。

口径纪律：一张卡若 `effects` 为空、但正文剥掉 `【…】` 与「可以无视守护进行攻击。」
「1回合可以攻击N次。」后不剩任何句子，**不算缺**。

## 剩余真缺 3 张 / 10 套次

| 卡（套次） | 缺什么 |
| --- | --- |
| 10461110 英雄幻视·托路(7) | 事件监听 watcher：「自己【启动】护符时，本随从获得【虹吸】」——护符【启动】这个事件源不存在 |
| 10062120 神圣狮鹫(2) | 同 10461110（同一个 watcher，只是换成【疾驰】） |
| 10464110 土之法则·伽莱翁(1) | 目标筛选：「本回合中没有进行过攻击的进化前的随从」需要按攻击史过滤 |

> 这 3 张的根因都不在提取器，而在**引擎缺通道**；补法见 `docs/c-class-gaps.md`。
> 加一条 watcher（「护符启动时」）就能一次清掉托路 + 神圣狮鹫两张 / 9 套次，是剩余里性价比最高的。
> 这 3 张经用户确认**跳过**（不是「没时间做」，是明确不做），所以上面的覆盖率就是当前口径下的终点。

### 已清掉的最后一张：10021310 女仆的礼仪（3 套次）

「选择自己的 1 张手牌，使其返回牌组，抽 2 张」原先被列为「需要一个手牌 → 牌组的 op」，
实际上 `src/core/effects.js` 早就会产出 `returnHand` 配 `to:'selfDeck'` —— 缺的只有卡数据本身
（`10621120` 懒惰女仆带的是同一份 payload，一直能跑）。写进 `data/cards/sv-cards.json` 时
用的是抽取器生成的规范形状：

```json
"effects": { "onPlay": { "returnHand": [{ "count": 1 }],
                         "draw": [{ "count": 2, "type": "minion", "cls": "皇家护卫" }] } }
```

两个坑值得记：

1. `draw` 的 `type` 必须写 `"minion"`，不能写引擎内部的 `"follower"` —— `draw.js` 拿
   `String(entry.type)` 直接和卡表里的 `type` 比，写错就静默抽不到。
2. 返回牌组**不清空这张卡已获得的强化**：`resolveReturnHandOps` 用 `withHandUpgrades`
   把 `atk/health/keywords/grants` 一起搬进牌库条目（只在真被改过时才复制，没改过保持原引用）。
   返回**手牌**的路径是重建 `toHandCard`，那才会重置 —— 两条路径的语义本来就不同。

## 已实现但曾长期记账的机制（留档，勿重复排查）

- **纹章 emblem**：玩家级持久区 `src/core/emblem.js`（上限 5、同名不叠、`countdown:null` 永久），
  正文来自 `data/emblems.json` 63 条。纹章**不占**场地格（护符占、与随从共享 5 格）。
  提取器对 63/63 张卡 emit `emblemGain`。回合时点由 `settleTimingPhase` 统一结算：
  `onTurnStart`（`beginTurn` 尾）、`onTurnEnd`、`onOpponentTurnEnd`（**独立相位**，在对手侧结算，
  不能拿 `onTurnEnd` 顶替），另接 `onUnitEnter` / `onAttack` / `onPlayMinion` / `onSpellCast` /
  `onFuse` / `onDamaged` / `onEnhanceUse` / `onDraw` 与 `lastWords` / `statics`。
  对账脚本 `logs\_audit_emblem_gaps.mjs`，当前 **0 缺口**。
- **分配伤害**：`distributeDamage()` 按登场顺序逐点扣，余量顺延下一个随从，随从结算完才轮到
  主战者。10943310 利牙只剩「则改为分配 6 点」的条件分支未做。
- **瞬念召唤 transcend**：`effects.transcend`（`from:deck`）+ `effects.onTranscend`（被召唤时的
  能力，与 `onPlay` 隔离、**可以为空**）；结算在 `adapter/mock-game.js` 的 `resolveTranscend`——
  `ownTurnStart` 在 `beginTurn` 尾部、`ownTurnEnd` 在 `resolveTurnEnd` 的 (a2)。条件走
  `core/dynamic.js` 的 `gatePasses`：`counter:'evolved'` 与 `costCoverage`（判本局用过的原始费用
  是否逐值覆盖，由 `counters.costUsed` 位掩码承载）。场面满则不发动；`returnToHand` 在结算后
  执行。浅模拟 `legality.js` 有意不做（没有回合开始阶段）。已接 10404110 圣德芬、10904110 泽勒尔。
- **随机 N 个能力**：三种形态各自落地——①「随机发动 N 个效果分支」= `randomPick`；
  ②「随机取 N 个关键词」= `randomPick.count` + `modes` 各带一条 `grant`（10603110 彷徨于黑暗之兽）；
  ③「【模式】选 2 个」= `action.modeIndexes` + `modeCount`（10852310 启程的退场，六种组合各是一条
  候选）；④「按护符死亡名册随机取 N 种同名护符」= `summonAmuletByRoster` + `ctx.destroyedAmulets`
  （10664110 康蒂玛）。验收：`logs\_probe_c1a_random_kw.mjs` / `_probe_c1b_modes2.mjs` /
  `_probe_c1c_amulet_roster.mjs`。
- **衍生卡到期标记**：`effects.selfTiming`（新，2026-10-29）。见 `docs/text-gaps-notes.md` 同名节。

## 仍未实现（按机制归堆，不在当前排期）

| 机制 | 卡（套次） | 缺什么 |
| --- | --- | --- |
| 跨回合种类计数 | 10774110 斯卡雷特(8) | 「本次对战中进入战场的创造物**种类**」需要 Set 语义，`counters` 现在全是整数 |
| 授予谢幕曲 | 10953310 驱逐死神(8) | grant 只支持关键词名，谢幕曲的**内容**无结构 |
| 手牌操作 | 10602210 被侵略的世界(6)、10912120 温泉度假猴(4)、10932120(1)、10621120 懒惰女仆(1) | 变身、复制对手手牌两个 op 不存在（**「返回牌组」已支持**，见上文女仆的礼仪）；「复制对手手牌」还需对手手牌名册（现只有 `handCount`），属隐藏信息 |
| 静态减伤 / 主战者级静态 | 卡塔莉娜、佐伊、薇拉、10711110 巨型熊(2)、10474120 别西卜(3) | 「受到的 N 点或以上伤害变为 M 点」全库 4 张**完全没提取**；`effects.aura` 仅 1 处且 `makeUnit` 不查光环源；没有 `silence`（失去所有能力）op |
| 其它 | 10513310 虫风花(3)、10541310 裁决(2)、10543110 屠戮者(3)、10862120 维切(3)、10441120 玛丽亲(1)、10671120 聪明的创造者(1)、10701110 纯真孩童(1) | op 之间没有「本 op 产物供下一条 op 引用」的通道；「在手牌中发动」的被动没有卡级监听；进化时正文未挂时点 |

## 已支持但值得记住的坑

- 「消失」= `destroy` + `via:'vanish'`：清场流程同一套，只是打 `vanished` 标记，
  由 `settleDeaths` / `simLastWords` 分流成「不进墓地、不发动谢幕曲」。
- 死亡名册是**两份**：随从走 `ctx.destroyed`（对外投影成 `cemetery`），护符走
  `ctx.destroyedAmulets`。`settleDeaths` 按 `cardType` 分流（倒计数归零也走同一条路）。
  混用会让「亡者召还 / 同名入手」凭空造出护符，也让康蒂玛召出随从。
- 护符与随从**共享** `ruleset.boardMax`（5）格，纹章区不占场地。场地满时召唤类效果
  **截断**（不是挤掉一个），所以「4 张护符 + 1 个随从」的场面等于召唤全落空。
- 「若攻击随从，则…」「若攻击主战者，则…」是**结算目标标记**（`requiresUnitTarget` /
  `requiresLeaderTarget`），不是 gate。`splitByGate` 前必须先 mask 掉，否则整句丢失。
- 「回合结束前，本随从+1/+0」必须记成 `until:'endOfTurn'`，adapter 与浅模拟各自在
  自己的回合结束时 `revertTempBuffs`；当永久增益会让斩杀线随回合数线性膨胀。
- 「上一回合攻击过主战者」不算无从判定：条件落成 `gate.attackedLeaderLastTurn`，
  adapter 在回合结束归档 `attackedLeaderLastTurn`，core 由 `gatePasses` 判。
- 提取期**少搬一个筛选字段** = 结算期把范围放大（多算）。已踩过的：`limit`（全体缩成 N 个的
  反面）、`cls`（「皇家护卫·随从」退化成全队）、`where`、`until`，以及 2026-10-29 的
  `cardId`/`name`（「指定的那个随从」退化成「场上最强的那个」）。加筛选字段时**守卫与搬运必须同批**。

## ⚠ `--write` 的破坏性

`tools/wb/extract-effects.js` 是整表重算：读入 `sv-cards.json` → 无条件 `delete card.effects`
→ 写回。任何**手写**的 effects（如 2026-10-29 补的 `selfTiming` 与 7 张 token 的 `onPlay`）都会
被静默删除，且不会报错。**重跑提取器前先补对应的提取规则；只跑 dry-run 是安全的。**
