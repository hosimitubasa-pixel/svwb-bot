# MCTS / RL 引擎实现方案

> **定位：这套引擎的第一目标不是「把某一步决策算得更准」，而是「让 RL 训练更快」**——高吞吐、可并行、确定性、可批量。真机操作只是它下游的一个可选消费者。
>
> 本文自包含，新窗口可直接照做。所有数字给出口径，标注「实测」的来自既有跑分，「目标」的是 M0 要达成的验收值。

---

## 1. 目标与指标

唯一主指标：

```
训练吞吐 (samples/s) = 并行 env 数 × steps/s ÷ 每样本 sims
```

| 指标 | 现状（实测） | M0 目标 | M3 目标 |
|---|---|---|---|
| 单进程 steps/s | ~2.7 万（678 局/s × 40 步） | **≥ 8 万**（单步 ≤ 12 µs） | 30–100 万 |
| 8 进程线性度 | 4 进程 2713 局/s（≈2.5×） | **≥ 2.8×** | ≥ 3.5× |
| 连续 1 小时吞吐衰减 | 未测 | **< 10%**（GC 抖动上限） | < 5% |
| 单步决策墙钟（600 sims） | — | ≤ 300 ms | ≤ 100 ms |

> 注意「单步决策墙钟」只是**部署**的舒适度指标，不参与训练吞吐。训练时只看前三条。

## 2. 现状盘点

可复用（不要重写）：

| 资产 | 位置 | 说明 |
|---|---|---|
| 规则结算 | `src/core/damage.js` / `dynamic.js` / `effects.js` | op 派发、动态数值、门条件，两引擎共用 |
| 状态推进 | `src/core/legality.js` `applyActionLocally(state, action, ruleset)` L450 | **已是「不改入参、返回新状态」的纯函数** |
| 深拷贝 | `legality.js` `forkForSim` L115 / `forkSide` L120 | 每步重建 hand/board/amulet/counters（**当前最大成本项**） |
| 动作枚举 | `src/decide/heuristic.js` `buildCandidates` L266 | 需上移为引擎级 `legalActions()` |
| 估值 | `heuristic.js` `VALUE` L14 / `scoreAction` L80 | 直接当 MCTS prior 与 reward shaping |
| 卡组语料 | 98 套 / 447 名称 / 2044 套次 | PIMC 采样先验的唯一来源 |
| 真机状态 | `src/adapter/mock-game.js` | 只作为 `env.load()` 的一种输入来源 |

必须改：

1. **状态来源耦合**：现在状态由 adapter 从 Unity 内存构造，训练时无法并行/无法 seed 复现。必须把「构造状态」与「推进状态」彻底分开。
2. **动作枚举在 decide 层**：MCTS 需要引擎权威的 `legalActions()`，否则搜索会生成非法动作，等于引入规则漂移。
3. **RNG 不可控**：洗牌与随机效果必须走同一个可拷贝的 RNG 状态。
4. **无 clone 契约**：`forkForSim` 是内部函数，需上升为 env 契约并加测试（L112-114 的纪律注释：新增任何就地修改字段必须同时加副本）。
5. **每步分配过多**：单步 ~37 µs 里大部分是新建 ~20 个对象，这是吞吐的第一瓶颈。

## 3. 优化优先级（按对吞吐的杠杆排序）

| 顺位 | 事项 | 收益 | 与语言相关 |
|---|---|---|---|
| 1 | **定长 state + 对象池 / undo 栈**（不再每步深拷贝） | **3–4×** | ❌ JS 也能做 |
| 2 | **多进程/多 worker 线性伸缩**（独立 env 池，不共享写） | 2–4× | ❌ JS 也能做 |
| 3 | **语言**（AOT 无 GC 停顿、SIMD） | 再 2–3× | ✅ 只有换语言能拿 |
| 4 | 每样本 sims 调低（训练早期 50–100，中后期 200） | 3–10× | ❌ 策略选择 |
| 5 | 观测编码只在根节点/采样点做（搜索内部用原生 state） | 避免每 sim 一次 tensor 化 | ❌ |

**关键判断：现在慢的不是语言，是我们写的深拷贝。** 同一份「每步新建 20 个对象」搬到 Rust 也一样慢。先把与语言无关的 3–4× 拿到。

### 语言判据（唯一）

AlphaZero 式 MCTS 每个 sim 要过一次策略/价值网络：

| 环节 | 耗时量级 | 占单 sim |
|---|---|---|
| env 单步（JS，优化后） | 10 µs | ~1% |
| 网络前向（CPU，batch=1） | 0.5–2 ms | **~99%** |

⇒ **走 AlphaZero 路线时，env 用 JS 还是 Rust 对总吞吐几乎没有影响**；瓶颈在推理，解法是 GPU batch（每次凑 64–256 个叶节点），不是换 env 语言。只有「大量无网络 rollout」或「纯 env 自博弈产数据」时，env 才成为主角。

## 4. 语言决策（两段，数字触发）

| 阶段 | 语言 | 目标 | 迁出条件 |
|---|---|---|---|
| **现在 → 训练闭环跑通** | **JS**（Node ESM + worker_threads） | 单进程 ≥8 万 steps/s；验证「RL 真能学到东西」 | 训练稳定 **且**（profile 显示 env 占墙钟 **>30%** 或 需要 **>50 万 steps/s**） |
| 满足触发条件后 | **Rust（napi-rs）** + JS 版保留为 oracle | 单进程 30–100 万 steps/s | — |

不在现在迁的理由：**最贵的不是性能代码，是规则保真**（739/904 张有效果、两引擎互为近似）。现在迁 = 把同样的错误用两种语言各写一遍，而 RL 会主动利用这些错误。JS 版已过 247 条断言，是唯一可信的 oracle——迁移时逐 seed 对拍，是唯一低风险的路径。

## 5. 目标架构

```
data/ (卡库、ruleset、卡组语料)
  └─ core/    规则纯函数：effects 展开、op 结算、动态数值、门条件        ← 已有
       └─ env/     RL 契约：reset/step/observe/legalActions/clone/hash   ← M0 新增
            └─ search/  MCTS：PUCT、树复用、PIMC、prior/value 接口        ← M1 新增
                 └─ policy/ 启发式（M1）/ 网络前向（M2）
consumers/  ← 与引擎平行，不是上下游
  ├─ train/    自博弈数据生成（worker 池）
  ├─ click/    真机执行（可选消费者）
  ├─ hint/     屏幕提示（可选消费者）
  └─ log/      只写日志（默认）
```

**依赖纪律（硬性）**：`search` 与 `core` **不得 import `consumers/`**。训练循环、真机点击、屏幕提示都只能消费 `Action`，不能反向进入引擎。

## 6. 核心设计决策

### D1 状态表示：定长化优先，M0 内必须完成成本分解

- 先 profile 单次 `applyActionLocally` 的耗时分解：`fork / 结算 / 观测编码`。
- **若 fork > 50%（按现状大概率成立）→ M0 内改，不留到 M1。** 理由：MCTS 每个 sim 都要付一次 clone，这是乘数级指标。
- 升级首选 **make/unmake**（undo 栈）：把就地修改点记成 undo 记录。当前 mutation 点：`hand` splice、`board` push/splice、`Unit.attack/health/grants/evolved/tempBuffs`、`counters` 键、`resource`、`life`、`amuletIndex.hasActivatedThisTurn`。
- 次选：结构化整数 state（TypedArray + 自由索引表），`clone` 变成一次 `memcpy`。
- **风险**：漏记一个 mutation 就是跨分支污染。守住办法：测试「同 seed 下，深拷贝路线与 undo 路线的终局 hash 必须相同」。
- 禁止：为快而让 step 就地改传入状态（会同时污染树与真机状态）。

### D2 确定性 RNG

- State 内保存 `rng`（xorshift128+ / PCG32），所有随机点（洗牌、随机目标、「随机 N 个」、PIMC 采样）只走 `env.rand()`。
- `grep -r "Math.random" src/` 必须为 0。
- `clone` 连 rng 一起拷；`hash()` 不含 rng。
- 并行 worker 用**不同 seed 流**（避免样本相关）。

### D3 动作空间：原子动作 + 定长 slot + mask

- `legalActions()` 返回 `{ list, slots, mask }`；`slots` 上限 512，`mask: Uint8Array(512)`。
- 类型沿用现有 `actionTypes`：`PLAY_CARD | ATTACK | EVOLVE | FUSION | ACTIVATE | END_TURN`。
- 复合动作在编码里**展开**（不做两段式决策，否则 UCB 无法比较跨阶段分支）：
  `{ type:'PLAY_CARD', handIndex, target?:{zone:'unit'|'leader', side, index}, targetHandIndex?:n, mode?:n, enhance?:bool }`
  —— `targetHandIndex` 是「从手牌/列表里挑一张」的选择（如 `10274120` 选哪张创造物复制），
  现已是独立维度并进了 `actionKey`；编码时要和 `target` 一样按维度展开，不能当默认值丢掉。
- 候选超 512 时按 prior 截断，截断数写进 `info` 供审计。
- `END_TURN` 必须恒在 mask 内（否则搜索会卡死）。

### D4 不完全信息：PIMC，不做 belief-MCTS

- `env.determinize(k)` 用「卡组语料先验 + 已见牌剔除」重采样 K 组隐藏信息（对手手牌 + 双方牌库顺序）。
- 每次决策对 K 个局面各跑一次搜索，**按访问次数加权合并**选手（单局面最优在 PIMC 里过拟合严重）。
- 默认 `K=4`（早期 2，残局 8）；`sims_total = sims_per_step × K` 控制预算。
- 先验来源：98 套卡组语料 + 本局已见牌（`played_cards` / 墓地 / 已揭示手牌）。
- **禁线**：任何形式读对手手牌（`sideView` 已置空，保持）。

### D5 rollout 与价值

- rollout 用现有 `heuristic.js`（**不要随机 rollout**：方差会吃掉全部搜索收益）。
- `evaluate(state, playerIdx) -> [-1,1]`：M1 用启发式（生命差 + 场面价值，`VALUE` 表）；M2 换网络前向。
- prior = 候选评分 softmax（T=0.5）。**这是 M1 立刻超过纯启发式的关键**——均匀先验下 600 sims 在 10+ 分支几乎搜不动。

### D6 搜索

- PUCT：`a* = argmax Q + c·prior·sqrt(N)/(1+N_a)`，`c = 1.5`。
- 树复用：同一我方回合内复用（对手回合后丢弃，因 PIMC 抽样已变）；键 = `hash(state)`。
- `maxSims` 与 `deadlineMs` 双限制，先到者停；记录实际 sims 供调参。
- 前 N 次访问强制覆盖 mask 内所有动作（防 prior 过强退化为贪心）。

### D7 并行

- 阶段一：`worker_threads` **根并行**（每 worker 独立树 + 独立 PIMC 种子，主线程合并访问次数）。
- 阶段二（仅当需要）：叶并行（风险高，不在 M1/M2 范围）。
- 验收：4 worker 墙钟 ≈ 单 worker / 3。

### D8 消费者分层（真机点击只是其中一种）

`search` 只产出 `Action`，落地方式由消费者决定：

| 消费者 | 作用 | 是否需要真机 |
|---|---|---|
| `train/` | 自博弈产数据（**训练循环，绝不允许出现读内存+点击**） | ❌ |
| `click/` | 真机执行（`SetCursorPos`/`SendInput`） | ✅ |
| `hint/` | 屏幕提示「建议打这张」，人自己点 | ❌ |
| `log/` | 只写日志 | ❌ |

真机每次点击约 100 ms，远大于搜索时间——所以部署侧预算给到 300 ms 不影响手感；但这**不是**训练侧指标。

## 7. RL 前置：规则缺口（训练前必须清理）

数字来自 `docs/unimplemented-effects.md`（`node logs\_probe_mech.mjs` 实测，口径 = 结构存在性）。904 张卡中 739 张已有 `effects`，165 张为空。

| 缺口 | 数量 | 类型 | 为什么 RL 之前必须处理 |
|---|---|---|---|
| 【交战时】`onClash` | 5 张全缺 | **A** | 无阶段 → 白板；搜索会低估这些卡 |
| ~~【瞬念召唤】~~ | ✅ **2/2 已实现** | ✅ | `resolveTranscend` 按 `timing` 两个落点结算：`ownTurnStart` 在 `beginTurn` 尾部、`ownTurnEnd` 在 `resolveTurnEnd` 的 (a2)；条件走 `gatePasses`（`evolved` / `costCoverage` 位掩码）；场面满则不发动；浅模拟有意不做（无回合开始阶段） |
| 奥义 / 解放奥义 | 10 / 10 全缺 | **A** | 无「奥义槽」判据 |
| 土之印 | 2 张全缺 | **A** | `makeUnit` 无该标记位 |
| ~~纹章~~ | ✅ **63/63 已实现** | ✅ | 玩家级持久区 `src/core/emblem.js`（不占场地格、上限 5、同名不叠）；正文来自 `data/emblems.json`（官网 CardList API，id = 授予卡 id + 2）；回合时点已接入 `settleTimingPhase` |
| 土之秘术 / 唤灵 | 19 / 9（口径待核） | ⚠ | 计数器存在但提取产物未见键 |
| 魔力增幅 | 全部巫师卡 | ✅ | 计数挂**每张带增幅字段的手牌**（`inc.to='hand'`），非全局；数值消费已通，**时点按需求不做** |
| 分配伤害 / 目标筛选 / 手牌操作 | 3 / 3 / 13 套次 | **C** | 近似规则，偏差方向多为低估 |
| 觉醒 / 融合 / 模式 / 连击 / 协作 | 缺 6 / 5 / 6 / 18 / 4 | **B** | core 已支持，提取没铺到。协作的**计数**已完整（含效果召唤与瞬念召唤），剩下的是门槛句式提取 |

**为什么这不只是「几% 的卡不准」**：RL 会**主动搜索并利用**引擎的错误（reward hacking）。人类玩家遇到近似只会保守；搜索会把「引擎算错的地方」变成确定的刷分策略。所以 A 类缺口是训练前的地基，B 类可以在训练期间并行补。

## 8. 阶段计划

### M0（5 天）：env 契约 + 吞吐基线
1. 抽 `src/env/`：state 构造（从 `sideView` 反向映射）+ 纯函数 step（包 `applyActionLocally`）。
2. `legalActions()` 从 `heuristic.buildCandidates` 上移，`heuristic` 改为消费它（避免两份枚举）。
3. 全库随机源替换为 `env.rand()`。
4. `clone()` / `hash()` / 单步成本分解（D1 的决策依据）。
5. 闭环自测：用 `random` 策略不经 MCTS 跑通 100 局。
6. 按 profile 结果做第一轮吞吐优化（目标单进程 ≥8 万 steps/s）。

### M1（4 天）：MCTS + 启发式
1. PUCT + 紧凑 node 结构（数组，不用 Map→对象）。
2. prior = 评分 softmax；value = 启发式归一化；rollout = heuristic。
3. `determinize(k)` + 加权合并。
4. 每步日志（sims、耗时、top-3 动作与 Q）——**这份日志格式就是以后的训练数据格式**。

### M2（5 天）：网络接入
1. 观测编码 → tensor；动作 mask 对齐。
2. Python 侧自博弈 + PPO，消费 M1 日志格式（离线闭环：JS 产数据 → Python 训练 → JS 推理）。
3. 网络不可用时自动回退启发式（线上不因权重损坏瘫痪）。
4. 若此时 env 占墙钟 >30% → 触发 §4 的 Rust 迁移。

### M3（条件触发）：Rust env
把 `step`/`clone` 下沉 napi-rs，JS 版保留为 oracle，逐 seed 对拍。

## 9. 验收闸门

| # | 闸门 | 判据 |
|---|---|---|
| 1 | 规则不回归 | `node test\smoke.js` = **270 通过 / 0 失败** |
| 2 | env 对拍 | 同 seed、同策略，env 与 `mock-game`（简化对手）各跑 100 局，终局 `life/board/deck` 完全一致 |
| 3 | 确定性 | 同 seed 两次运行，动作序列 ==、终局 `hash()` == |
| 4 | 隐藏信息 | `observe(0/1)` 均不含对手手牌（断言恒空） |
| 5 | **吞吐** | 单进程 ≥8 万 steps/s；8 进程线性度 ≥2.8×；连跑 1 小时衰减 <10% |
| 6 | 速度 | 600 sims/步 ≤300 ms（单线程）；4 worker 墙钟 ≈ /3 |
| 7 | 强度 | M1 的 MCTS(600) vs 纯 heuristic：500 局胜率 **≥75%** |
| 8 | 迁移闸门 | profile 证明 env 占墙钟 >30% 或需要 >50 万 steps/s（才做 M3） |

闸门 7 是唯一真正的**算法**验收：MCTS 打不过启发式时，先查 prior/value/rollout，不要去做网络。

## 10. 风险

| 风险 | 表现 | 对策 |
|---|---|---|
| 模拟器保真度成为上限 | 搜索学会利用引擎错误 | 先清 §7 的 A 类；抽样审计 50 局人工核对 |
| 深拷贝拖住吞吐 | 单步 >20 µs，吞吐上不去 | D1 在 M0 内解决；用「深拷贝 vs undo 终局 hash 相同」守正确性 |
| GC 抖动 | 长时间训练吞吐缓慢下降 | 定长/池化 state；闸门 5 的 1 小时衰减项 |
| prior 过强 → 退化为贪心 | sims 增加但强度不涨 | 温度调高 + 强制覆盖探索 |
| 动作编码漂移 | 选出的动作真机非法 | `legalActions()` 单一来源 + 执行前二次校验，非法则回退启发式并记日志 |
| PIMC 过拟合 | 单局面最优、实战偏差 | 只信加权和；K 随残局增大 |

## 11. 需要人类提供的资料（引擎无法自行推导的）

卡库里**已经有的**，不要人工再发：`type`（随从/法术/护符三类）、`tribe[]`、`cls`（职业）、`typeId`、`keywords[]`、`cost/atk/life`、`rawSkillText`/`evoText`、以及 739 张已提取的 `effects`。

真正需要的只有下面 4 项（都是**规则知识**，卡库与卡面文本里没有）:

| # | 需要什么 | 最小格式 | 用途 | 优先级 |
|---|---|---|---|---|
| 1 | **能力（op）原子表**：引擎还没有结算入口的那些 | `能力名 │ 参数 │ 目标域 │ 数值来源 │ 前置条件` | 建 op 派发表（§7 A 类） | 高 |
| 2 | **时点表**：全部发动时机 + 结算顺序 | `时点名 │ 触发条件 │ 谁触发（攻/守/双方） │ 与其他时点的先后` | 定 `PHASES` 白名单与两引擎插桩点 | 高 |
| 3 | **关键词完整规则**：每个关键词的确切效果 | `关键词 │ 效果 │ 与其它关键词的交互例外` | 校 `ruleset.grantsOf` 与 legality | 中 |
| 4 | ~~**纹章正文**~~ | — | — | ✅ **已不需要**：63 条纹章正文已从官网 CardList API 抓全并结构化（`data/emblems.json`），`effects` 覆盖 63/63 |
| 5 | 天梯卡组流行度更新 | 职业 × 卡组 × 套次权重 | PIMC 采样先验 | 低（可后补） |

优先级 1、2 是 M0/M1 的阻塞项；3、4 可以在训练期间补。

**发的时候不必排版**，但每条务必带「触发条件 + 目标 + 数值来源」——缺任何一项，提取器只能整句丢弃（现有 101 张入场曲缺口，多数就是缺这三样中的某一样）。
