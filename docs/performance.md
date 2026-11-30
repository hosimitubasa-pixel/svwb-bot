# 性能：决策路径热点与已落地的优化（P3）

结论先说：引擎本身**已经不慢**（60 局启发式对战约 0.21 s，即 ~3.5 ms/局），
所以 P3 没有做「扁平状态 + 全量重写」那种伤筋动骨的改造，只做了四处**实测有收益**的局部优化，
总样本时长降 **15.4 %**，且语义零漂移（当时冒烟 235/0，密度与基准则完全相同；该次优化的验收基线是 235，当前基线已到 270）。

## 复现命令

```powershell
cd E:\dswork\cardbot

# 采样（60 局，启发式）
Remove-Item logs\prof\*.cpuprofile -ErrorAction SilentlyContinue
node --cpu-prof --cpu-prof-dir=logs\prof test\bench.js --n 60 --policy heuristic

# 解析（自用时 self time 前 N）
node logs\_prof.mjs logs\prof 10

# 回归三件套
node test\smoke.js
node test\bench.js --n 100 --policy random
node test\bench.js --n 100 --policy heuristic
node test\eval_density.js
```

## 结果

| 指标 | 优化前 | 优化后 | 变化 |
| --- | --- | --- | --- |
| profile 样本总时长（60 局启发式） | 248.3 ms | 210.1 ms | **−15.4 %** |
| `expandEffects` self | 18.22 ms / 7.3 % | 9.63 ms / 4.6 % | −47 % |
| `forkForSim` 侧拷贝（闭包 + map） | 26.99 ms / 10.9 % | 14.42 ms / 6.9 % | −47 % |
| `bumpCounters` self | 5.54 ms / 2.2 % | 掉出前 10 | — |
| `resetTurnCounters` self | 7.83 ms / 3.5 % | 掉出前 10 | — |
| `actionKey` self | 6.17 ms / 2.9 % | 掉出前 10 | — |
| 随机策略 动作/局、回合/局 | 41.4 / 11.3 | 41.4 / 11.3 | 一致 |
| 启发式 动作/局、回合/局 | 28.6 / 10.3 | 28.5 / 9.9 | 一致（噪声内） |
| 我方动作密度 median / p90 / max | 3 / 5 / 9 | 3 / 5 / 9 | 一致 |
| 对手回合动作数 mean / max | 3.48 / 18 | 3.48 / 18 | 一致 |
| 冒烟 | 235 通过 / 0 失败 | 235 通过 / 0 失败 | 一致（235 是优化当时的基线，当前 270） |

## 四处改动

### 1. `expandEffects` 展开结果缓存（`src/core/effects.js`）

同一个「声明来源对象」（`effects.onPlay`、`effects.lastWords` …）在**不传 `chosenTarget` / `chosenZone` / `enhance`** 时，
展开结果只由该对象决定——`pin()` 全程 no-op，没有任何结算期信息参与。
但每个候选动作都要把同一张卡的正文重新走一遍词表校验。

于是按 `WeakMap<声明来源对象, Map<'phase|who|modeIndex', op 模板[]>>` 缓存。

纪律三条：

1. **键是声明来源，不是 `effects` 根对象**——`【模式】`分支递归展开时传的是临时对象，用根对象做键永远命不中。
2. **只在无选择 / 无爆能时启用**：带 `chosenTarget` 的调用结果与结算期相关，缓存它会串味。
3. **缓存里存克隆体，命中后交克隆体**：结算方会就地写 op（`buff` 结算补字段），
   首次调用方拿到的 `ops` 本体与模板必须不共享引用。

### 2. `ruleset.counters` 派生表缓存（`src/core/dynamic.js`）

`bumpCounters` 每次动作、`resetTurnCounters` 每个回合结束都要 `Object.entries(ruleset.counters)` 全枚举一遍，
而声明式表本身不可变。改成 `WeakMap<ruleset, Map<actionType, [[名, inc], …]>>` 与 `WeakMap<ruleset, 名[]>`。

### 3. `forkSide` 提为模块级（`src/core/legality.js`）

`forkForSim` 里原本每次调用都新建一个 `side` 闭包，现在拆成模块级 `forkSide(p)`。
拷贝范围**未变**（PlayerState / hand 卡对象 / board 单位 / amulets / counters / 每单位 grants），
只是省掉每候选一个函数对象。

### 4. `actionKey` 改直接拼串（`src/core/types.js`）

原来先 `parts` 数组再 `join(':')`，现在直接 `+=`。键的格式逐字保持不变（`:h0`、`:a1`、`:xfoe2` …），
所以去重行为完全一致。

## 为什么不做「扁平状态 + 去深拷贝」的重写

决策路径总成本约 3.5 ms/局，剩余头部热点已经扁平：

| self ms | % | 函数 |
| --- | --- | --- |
| 16.23 | 7.7 % | `applyActionLocally @ src/core/legality.js:450` |
| 9.63 | 4.6 % | `expandEffects @ src/core/effects.js:252`（现在是克隆分配为主） |
| 8.28 | 3.9 % | `(garbage collector)` |
| 8.03 | 3.8 % | `(program)` |
| 7.48 | 3.6 % | `applyToSide @ src/adapter/mock-game.js:816` |
| 6.01 | 2.9 % | `readFileSync`（卡库一次性加载） |

再往下压需要改结算链的数据形状（把单位/手牌改成并行的 TypedArray 或 SOA），
收益的量级是毫秒，代价是「读代码不再等于读规则」——与双引擎一致性纪律直接冲突，不划算。
真要继续提速，方向是**减少模拟次数**（例如对 `END_TURN` 之外的候选做增量枚举），而不是让每个模拟更便宜。

---

## 复测：warm 基线、目录分布、fork 消融

### 1. 早先的 197.93 / 353.19 是冷启动读数，不能当基线

同一台机器上把 `--n` 提上去，JIT 预热摊薄后数字稳定在 311 局/秒附近：

| 命令 | 局/秒 | ms/局 | ms/动作 |
| --- | --- | --- | --- |
| `--n 100 --policy heuristic` | ≈198 | ≈5.1 | — |
| `--n 300 --policy heuristic` | ≈261 | ≈3.8 | 0.137 |
| `--n 1000 --policy heuristic` | **311.43** | **3.2** | 0.119 |

**今后基准一律用 `--n 1000`**，否则量到的是预热成本而不是结算成本。

### 2. 一次 profile 的分布（`--n 1000 --policy heuristic`，总 3437.3 ms）

| 目录 | ms | 占比 |
| --- | --- | --- |
| `src/core` | 2127.4 | **61.9 %** |
| `src/adapter` | 743.0 | 21.6 % |
| `src/decide` | 302.0 | 8.8 % |
| VM | 190.6 | 5.5 % |
| 库 | 61.2 | 1.8 % |
| `src/knowledge` | 13.2 | 0.4 % |

自时间头部：`expandEffects` 329.2 (9.6 %)、`forkSide` 323.7 (9.4 %)、
`applyActionLocally` 224.3 (6.5 %)、`buildCandidates` 177.8 (5.2 %)、
`simSweepWatchers` 166.4 (4.8 %)、`enumerateActions` 123.1 (3.6 %)、
`sideView` 115.1 (3.3 %)、`applyToSide` 109.8 (3.2 %)、GC 97.3 (2.8 %)。

包含时间：`buildCandidates` 1975.5 (57.5 %)、`applyActionLocally` 1418.8 (41.3 %)、
`doAction` 986.5 (28.7 %)、`applyToSide` 875.7 (25.5 %)、`runOpponentTurn` 473.6 (13.8 %)、
`forkForSim` 371.0 (10.8 %)、`simSweepWatchers` 304.3 (8.9 %)、`withOwnHand` 279.9 (8.1 %)。

两条可直接用的结论：

- `sideView` + `project` + `withOwnHand` ≈ 190 ms / 5.5 % 全是**拷贝成本**。这段换个语言写也要付同样的拷贝，语言迁移对它无效。
- GC 只有 2.8 %。把对象改成数字池 / TypedArray 是想省 GC 的话，天花板就在这儿。

### 3. fork 消融：把 `forkForSim` 改成 `return s` 能省多少

| 配置 | n | 局/秒 | ms/动作 | 动作/局 |
| --- | --- | --- | --- | --- |
| 有 fork | 300 | 260.80 | 0.137 | 27.9 |
| 无 fork | 300 | 273.58 | 0.113 | 32.4 |
| 有 fork | 1000 | **311.43** | 0.119 | 27.1 |
| 无 fork | 1000 | **328.92** | 0.094 | 32.4 |

**结论：整块删掉深拷贝只买到 1.056× 局/秒（n=1000）、1.266× 每动作。**

而且这是**上界**：消融版语义已经坏了（不 fork 会让模拟写脏真实状态，动作数从 27.1 涨到 32.4，
说明走的路都不一样），真实收益只会更低。

所以 `docs/mcts-engine-plan.md` 里「make/unmake 省 3–4×」的假设不成立，
不值得为它改数据形状。fork 家族确实吃掉 10.8 % 的挂钟时间、占 `applyActionLocally` 的 26.1 %，
但它是**单点最大的可省项也才 5 %** 的量级——真要提速还是回到「减少模拟次数」。
