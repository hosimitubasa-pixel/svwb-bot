# Cardbot 核心引擎 C++20 + Node-API 一步到位迁移交接文档

> 本文档面向**新会话（新对话上下文）**直接接手执行：目标是将当前纯 Node.js（V8）承载的**规则引擎 + 模拟器 + A7 回合末枚举 + Φ/MLP V 表估值**热路径整体迁移至 **C++20 + Node-API (`node-addon-api`) + 原生线程池** 扩展，在不丢失现有规则完整性与双引擎不变量的前提下，实现 **`15× ~ 40×` 端到端吞吐跃升**，全面解锁高 `nodeCap` 搜索、万局级反事实采样与快速多代联赛进化。

---

## 1. 背景与性能动机（为什么现在改写 C++20）

### 1.1 旧前提已经过时
早期的 [docs/cpp-port-estimate.md](file:///e:/dswork/cardbot/docs/cpp-port-estimate.md) 基于「启发式对战 `3.5 ms/局`」得出了“无需原生改写”的结论。但当前系统架构已经发生根本变化：
1. **决策引擎升级为 A7 回合末枚举 + 36 维 `PhiVec` + MLP `V` 表**：对局双方均开启 `te(nodeCap = 6000~8000)`，每局执行数百次局面枚举、动态属性重算、效果展开与神经网络前向打分。
2. **训练升级为反事实决策点分叉（Counterfactual Forking）**：单卡组 320 局 × 4 决策点 × topK=4 ≈ `5,300` 条全残局推演 + 216 局双边 `te(6000)` 盲测验证。
3. **现役真实瓶颈（18 workers 并行实测）**：
   - 快攻/中速（如 `rabbit`）320 局反事实采样耗时约 `272.7s`；
   - 复杂融合/增幅套路（如 `rampage` `392.7s`、`tempoelf` `405.3s`、`fool` `829.4s`）单套采样即需 `6~14` 分钟，全池 8 套训练验证约 `1.5` 小时；
   - 10 强全循环联赛 `450` 局/轮，双边 `te(8000)` + 进化筛选单代耗时长；
   - **PyTorch MLP 训练本身每套仅需 `2~3` 秒，99% 算力耗死在 V8 JS 对象克隆与动态派发上**（例如 `turn-ends.js` 的 `JSON.parse(JSON.stringify(st))`、`hashState` 大量数组拼接、`effects` 动态对象遍历与高频 GC）。

### 1.2 迁移目标收益
- **端到端模拟/采样速度提升 `15× ~ 40×`**：320 局反事实采样压到 **`10~30` 秒**内，1000+ 局高质量采样压到 **1 分钟**内。
- **线上/联赛棋力上限直接打开**：同耗时预算下，`A7 nodeCap` 可从 `6000~8000` 轻松抬升到 `20000~40000`，中后期复杂融合/增幅回合几乎零截断。
- **消除 V8 Worker 通信与内存翻倍开销**：当前靠 `node:worker_threads` 开 18 个独立 V8 Isolate，每个进程各自复制卡库与模型；迁入 C++20 后全池共享一份只读静态卡库与模型权重，由原生 `std::thread` 线程池无锁调度。
- **工具链更精简**：无需额外安装 `rustup` / `cargo`，仅装一次本机已有 `Visual Studio Installer` 里的 C++ 桌面开发工具链即可。

---

## 2. 本机环境盘点与 Phase 0 前置安装

### 2.1 当前实测工具链状态（2026-12-07 盘点）
| 工具/路径 | 当前状态 | 说明 |
|---|---|---|
| OS / CPU | Windows / 20 逻辑核 | 本地开发环境 |
| `node` / `npm` | **已安装** (`v24.20.0`) | 位于 `C:\Program Files\nodejs\` |
| `python` | **已安装** (`Python 3.11` + `.tools/python`) | `.tools/python` 已含 PyTorch，负责训练端 `tmp_fit_pw_mlp.py` |
| `cl` / `clang` / `g++` / `cmake` | **未安装 (`NOT_FOUND`)** | `C:\Program Files (x86)\Microsoft Visual Studio` 下目前仅有 `Installer` |

### 2.2 Phase 0 安装步骤（新会话开工前必做）
1. 直接启动本机已有的 `C:\Program Files (x86)\Microsoft Visual Studio\Installer\setup.exe`（或下载 `vs_buildtools.exe`），安装 **Visual Studio Build Tools**，仅勾选：
   - **「使用 C++ 的桌面开发」**（务必包含 MSVC v143 生成工具、Windows 10/11 SDK 与 **适用于 Windows 的 C++ CMake 工具**）。
2. 在新建的 **x64 Native Tools Command Prompt** 或刷新 PATH 后的 PowerShell 中核验：
   ```powershell
   cl
   cmake --version
   node -v
   ```
3. 在 `native/cardbot-core/` 下初始化 CMake + `cmake-js` + `node-addon-api`（构建产物 `.node` 二进制直接供 Node.js 加载）：
   - 编译参数开启 `/O2 /std:c++20 /arch:AVX2 /DNDEBUG`（Release 构建）。
   - 三方头文件全部 **vendored 到 `native/cardbot-core/third_party/`**（单头文件 `nlohmann/json.hpp` + `doctest.h` + `node-addon-api`），实现零外部二进制依赖、秒级编译。

---

## 3. 现役代码规模盘点与迁移边界

截至 2026-12-07 实测 `src/` 各模块精确行数与迁移划分：

### 3.1 需要下沉到 C++20 的核心模块（合计 19,879 行 JS）

| 分层 | 文件（实测行数） | 行数小计 | C++ 目标模块 |
|---|---|---:|---|
| **模拟器适配器** | `src/adapter/mock-game.js` (2488) | 2,488 | `sim/game_engine.*`（与合法性引擎共享内核） |
| **核心规则层** | `src/core/damage.js` (2023), `effects.js` (1715), `legality.js` (1313), `dynamic.js` (1294), `step-engine.js` (622), `draw.js` (242), `summon.js` (241), `tohand.js` (197), `deck.js` (159), `state-diff.js` (157), `emblem.js` (118), `states.js` (107), `types.js` (96), `randompick.js` (89), `unfired.js` (48), `transcend.js` (40) | 8,461 | `core/state.hpp`, `core/registry.*`, `core/ops.*`, `core/legality.*`, `core/dynamic.*` |
| **决策与估值层** | `src/decide/rollout.js` (3801), `te-leaf.js` (1335), `heuristic.js` (776), `turn-ends.js` (651), `clear-plan.js` (478), `deck-phi.js` (341), `phi-vector.js` (204), `search.js` (199), `evolve-target.js` (158), `combo-gate.js` (155), `deepsearch.js` (151), `deploy.js` (148), `lethal.js` (145), `allocator.js` (145), `phi-learned.js` (122), `mulligan.js` (121) | 8,930 | `decide/phi.*`, `decide/mlp.*`, `decide/te_leaf.*`, `decide/turn_ends.*`, `decide/rollout.*` |

> **说明**：19,879 行 JS 包含大量中文注释、JSDoc 及双引擎重复样板；合并双解释器并改用栈结构与紧凑枚举后，预计 C++ 有效代码量约 **9,500 ~ 13,500 行**（`.hpp` + `.cpp`）。

### 3.2 保留在 Node.js / Python 的编排层（不重写）
- **保留 Node.js 编排与 CLI**：
  - [tools/train/train-deck-v.mjs](file:///e:/dswork/cardbot/tools/train/train-deck-v.mjs)、[league-evolve.mjs](file:///e:/dswork/cardbot/tools/train/league-evolve.mjs)、[auto-build.mjs](file:///e:/dswork/cardbot/tools/train/auto-build.mjs)、[meta-pool.mjs](file:///e:/dswork/cardbot/tools/train/meta-pool.mjs)、[parallel-eval.mjs](file:///e:/dswork/cardbot/tools/train/parallel-eval.mjs)（新增 `--backend js|cpp` 切换调度到底层 N-API）、[decider-factory.mjs](file:///e:/dswork/cardbot/tools/train/decider-factory.mjs)。
  - [src/knowledge/](file:///e:/dswork/cardbot/src/knowledge/cards.js)、[src/observe/render.js](file:///e:/dswork/cardbot/src/observe/render.js)、[src/memory/](file:///e:/dswork/cardbot/src/memory/lessons.js)、[src/llm/deepseek.js](file:///e:/dswork/cardbot/src/llm/deepseek.js)、[src/loop/game-loop.js](file:///e:/dswork/cardbot/src/loop/game-loop.js)、[src/adapter/svwb-live.js](file:///e:/dswork/cardbot/src/adapter/svwb-live.js)。
- **保留 Python 训练器**：
  - [tools/train/tmp_fit_pw_mlp.py](file:///e:/dswork/cardbot/tools/train/tmp_fit_pw_mlp.py)（直接继续消费 C++ 输出的 `.x.f32` / `.y.f32` / `.json`，后续可降 `BATCH`、加 `CosineAnnealingLR`）。

---

## 4. C++20 + Node-API 架构与关键设计规范

建议目录布局：`native/cardbot-core/`（含 `CMakeLists.txt`、`package.json`、`include/`、`src/`、`tests/`、`third_party/`），编译生成 `native/cardbot-core/build/Release/cardbot_core.node` 供 Node.js ESM 通过 `createRequire` 加载。

### 4.1 依赖选型（零系统外库依赖，全单头文件 vendored）
- `node-addon-api`（C++ Node-API 封装，N-API v8/v9 ABI 稳定，升级 Node 版本无需重编）
- `nlohmann/json.hpp`（单头文件，仅用于冷边界初始化与批量请求解析）
- `doctest.h`（单头文件，C++ 侧单元测试 `cardbot_core_tests.exe`）
- 标准库 `<thread>`, `<atomic>`, `<vector>`, `<array>`, `<cstdint>`（内置多线程工作池，无需 OpenMP/TBB 外部 DLL）

### 4.2 五大核心性能工程设计

1. **`std::is_trivially_copyable_v<GameState>` 极速栈状态（零堆分配、零 GC）**
   - 影之诗盘面有天然固定上限：`board[5]`、`hand[9]`、`amulets[5]`、`emblems[8]`、`deck[40]`。
   - 用纯 POD 定长结构体 `UnitSlot`, `HandCard`, `AmuletSlot`, `EmblemSlot`, `PlayerState`, `GameState`（加 `static_assert(std::is_trivially_copyable_v<GameState>)` 编译器强保证！）。
   - 单份 `GameState` 控制在约 `3~4 KB`，A7 搜索展开一次 `next = st` 仅是一条单周期 `memcpy`（**< 150 ns**），彻底消灭 [turn-ends.js](file:///e:/dswork/cardbot/src/decide/turn-ends.js#L56-L62) 的 `JSON.parse(JSON.stringify(st))` 与 V8 堆内存抖动。
   - **静态卡库全整型索引化**：冷启动时将 `data/sv-cards.json` 与 `data/emblems.json` 编译为全局只读 `CardRegistry`（`uint16_t card_idx` 下标直访 `std::vector<StaticCard>`），所有运行时对象绝不存字符串或动态 `std::unordered_map`。

2. **60+ Effect 词表预编译为扁平 `CompiledOp` 指令流**
   - 启动加载卡库时一次性把所有卡牌的效果列表展开编译成连续 `CompiledOp` 字节码数组（`uint8_t op_code`, target 掩码, numeric args, condition 标志），以 `{ offset, len }` 索引挂在每张 `StaticCard` 上：
     - **保持“词表外 op 静默跳过，只统计不崩溃”的语义**（与 [docs/cpp-port-estimate.md](file:///e:/dswork/cardbot/docs/cpp-port-estimate.md#L78-L80) 完全对齐）。
   - 所有关键词（`guard`, `rush`, `canHitLeader`, `drain`, `destroy/bane`, `ward`, `barrier`, `aura` 等）压缩进 `uint32_t grant_mask`，判定降为单条 CPU `&` 位运算。

3. **单一规则内核消除双解释器漂移**
   - 把长期各自维护的 `core/legality.js`（浅模拟）和 `adapter/mock-game.js`（真对局）在 C++ 中合并为同一份参数化规则函数：
     ```cpp
     enum class SimMode : uint8_t { Shallow, Full };
     StepResult step_action(GameState& st, const Action& act, const CardRegistry& reg, SimMode mode, Rng* rng);
     ```
   - 两条路径共享 100% 同一份合法动作枚举、进化/超进化费用与门槛（先5后4 / 先7后6）、伤害/破坏清算、护符/纹章倒数及融合逻辑。

4. **A7 极速搜索 + 64-bit 结构化哈希 + 回合内 Plan 缓存**
   - 将 [turn-ends.js](file:///e:/dswork/cardbot/src/decide/turn-ends.js#L79-L120) 中高开销字符串拼接 `hashState` 改为 **`uint64_t` 增量 SplitMix64/WyHash 状态指纹**（无序手牌/随从仅对 ≤9/≤5 个元素做轻量排序/对称混合，热路径零堆分配）。
   - C++ `TeDecider` 原生内置回合内 **Plan 缓存**（只要没有新牌入手或牌库抽牌变化，沿用上一步 `r.moves` 序列，直接省掉 `2.5×~4×` 无用枚举）。
   - 趁本次迁移在 Phase 5 顺手给 C++ `te_leaf` 补上目前 JS 缺少的 **快攻/控制通用 `teProfile` 兜底模板**（支持海盗皇、快攻梦魇、打脸龙、跳费龙与任意后续控制卡组）。

5. **AVX2 加速的 36 维 `PhiVec` + MLP `V` 前向推理与粗粒度 N-API 边界**
   - `PhiVec`（固定 `alignas(32) float[36]`，顺序与 [phi-vector.js](file:///e:/dswork/cardbot/src/decide/phi-vector.js) 严格 1:1 对齐）与 32/64 隐层 `ReLU` 矩阵乘在 `/O2 /arch:AVX2` 下全内联展开，单次评估几十纳秒完成。
   - **黄金法则：绝不在搜树循环内逐节点跨 N-API！** Node.js 与 C++ 之间只保留以下 5 个粗粒度接口（N-API `AsyncWorker` 配合原生线程池执行）：

| N-API 导出接口 | 用途 | 并发模型 | 输入 / 输出（边界一次 JSON 或二进制文件） |
|---|---|---|---|
| `initEngine(cfgJson)` | 读取 `sv-cards.json`、`emblems.json`、rulesets 与 MLP V 表进全局只读静态区 | 单次冷启动 | 返回 `{ cardCount, opCount, unknownOps }` |
| `decideTurnEnd(stateJson, deckCfgJson)` | **实盘外挂**（`svwb-live.js` / `game-loop.js`）与 **JS↔C++ 单步对拍** | 单局同步 | 返回 `{ action, bestValue, nodes, moves, ms }` |
| `evalBatch(reqJson)` | 替代 `parallel-eval.mjs` 的 `evaluate()`（盲测/构筑评估） | C++ 原生线程池全核 | 返回与 JS `aggregateResults` 同构的战绩数组 |
| `harvestCounterfactualBatch(reqJson)` | 替代 `cmd: 'harvest'`，全核反事实决策点分叉采样 | C++ 原生线程池全核 | 直接二进制写出 `.x.f32` / `.y.f32` / `.json` 并返回统计 |
| `pairBatch(reqJson)` | 替代 `league-evolve.mjs` 的 10 强全循环与进化 R1/R2/R3 评测 | C++ 原生线程池全核 | 返回对局明细与单卡统计 |

---

## 5. 五阶段实施路线与硬验收门禁

每完成一个 Phase 必须通过对应硬门禁，绝不允许跳过对拍直接切线上：

### Phase 0：本机 MSVC + CMake + `node-addon-api` 脚手架就绪
- **动作**：通过 Visual Studio Installer 安装「使用 C++ 的桌面开发」（含 CMake）；创建 `native/cardbot-core` 最小脚手架并 `cmake-js compile`。
- **门禁**：产出 `cardbot_core.node`，Node.js 成功加载并调用 `ping()`；`doctest` 编译通过并跑通。

### Phase 1：静态数据加载 + `PhiVec` 36 维 & MLP `V` 与 JS 逐维对拍
- **动作**：实现 `CardRegistry`、`CompiledOp` 词表解析、`PhiVec`（36 维）、`positionValue`、`loadPhiModel` / `learnedPhiValue`。
- **对拍验证**：抽取 500 个真实保存局面（覆盖 7 职业、融合、纹章、土印、增幅、进化、超进化、手牌数变化）同时跑 JS 与 C++。
- **门禁**：
  - 36 维 `PhiVec` 逐维误差 `max |cpp - js| < 1e-4`；
  - 现役 10 套 `data/phi-learned-*.json` 前向打分与 JS `learnedPhiValue` 误差 `< 1e-4`。

### Phase 2：`GameState`、`SimMode::Shallow` + 合法动作枚举对齐
- **动作**：移植 `legality.js`、`dynamic.js`、`effects.js`、`damage.js`、`summon/draw/tohand/emblem` 全部 op。
- **对拍验证**：编写 `tools/verify-cpp-parity.mjs`，在 500 个真实对局状态上对比 `enumerateActions` 与 `applyActionLocally` 后继状态。
- **门禁**：
  - 合法动作集合 `actionKey` 100% 集合一致（不漏、不多、无非法动作）；
  - 浅模拟后双方血量、费用、手牌数、场面随从攻血、纹章计数 100% 一致；
  - 将 [test/smoke.js](file:///e:/dswork/cardbot/test/smoke.js) 核心规则断言迁一份进 C++ `doctest` 常驻测试集。

### Phase 3：`A7 TurnEnds` + `TeLeaf` + `R12 Rollout` 对齐
- **动作**：移植 `turn-ends.js`、`te-leaf.js`、`clear-plan.js`、`evolve-target.js`、`combo-gate.js`、`rollout.js`。
- **对拍验证**：在固定节点预算与全枚举局面（`exact = true` 且 `pruneBoard/dedupe` 同配置）下，对拍最优动作与最终 `stopVal`。
- **门禁**：
  - 无截断局面的最优叶值差 `|cpp.value - js.value| < 1e-3`，最优首步动作匹配率 ≥ 99%（仅允许严格同分 tie-break 差异）；
  - 单回合 `nodeCap = 8000` 平均耗时压降至 **≤ 2 ms**。

### Phase 4：`SimMode::Full` 整局对弈 + Node-API 批量接口 + 分布一致性验证
- **动作**：完成 `mock-game` 全流（先手 1 抽 / 后手额外 PP / Mulligan / 进化点解锁 / 对手驱动），打通 `evalBatch`、`pairBatch`、`harvestCounterfactualBatch`，并在 `parallel-eval.mjs` / `train-deck-v.mjs` / `league-evolve.mjs` 加入 `--backend js|cpp`。
- **对拍验证**：用同一批种子在 10 套主力卡组上跑 `js` vs `cpp` 各 200~400 局盲测对比。
- **门禁**：
  - `rejects === 0`、`deciderErrors === 0`、`replayFails === 0`；
  - 10 套卡组在 C++ 后端下的胜率、先后手分布、平均回合数、T1-2 卡手率与 JS 后端无系统性偏差（均在统计 SE 范围内）；
  - 实测 320 局反事实采集与 216 局双边 `te(6000)` 评测端到端提速 **≥ 15×**。

### Phase 5：红利兑现（高 `nodeCap` + 万局重训 + 通用原型 `TeProfile` + 快速进化）
1. 用 **1000+ 局反事实采样** + 升级 [tmp_fit_pw_mlp.py](file:///e:/dswork/cardbot/tools/train/tmp_fit_pw_mlp.py)（`BATCH = 256` + `CosineAnnealingLR` + `100 epochs`）重训全池 `V` 表；
2. 为快攻/控制补齐 C++ `te_leaf` 通用原型兜底分支；
3. 以 `--backend cpp --te-node-cap 20000` 启动下一代全职业构筑进化长跑。

---

## 6. 风险控制与黄金参考（Oracle）纪律

1. **绝不删除 JS 引擎代码**：现役 `src/core/`、`src/decide/`、`src/adapter/mock-game.js` 永久保留作为 **Oracle（黄金参考基准）**。发现胜率波动时立即用 JS vs C++ 对拍脚本精确定位分歧回合与动作。
2. **严禁边迁移边改规则**：Phase 1~4 必须 **100% 忠实复刻现役 JS 规则语义**；一切新规则或新权重调优（包括通用快攻/控制 `teProfile`）必须放到 Phase 4 对拍全过后的 Phase 5 再独立验证上线。
3. **重点盯防 5 类高频易漂移机制的专项对拍**：
   - `effects.js` 的随机目标抽取与条件分支（`if/combo/spellboost/earthRite/necromancy/fusion`）；
   - **人灭仇（融合仇）**：融合 mark 累计、最大生命值减半（`oppMaxHp`）；
   - **愚者增幅法**：洗入卡库、`handSpellboostSum`、超进化前不先抽牌约束（`foolSevoBeforeDrawW`）；
   - **拉拉土法**：护符栈消耗、`onOpponentTurnEnd` 纹章触发；
   - **连击妖 / 节奏妖 / 兔教**：`comboGate`、替死鬼守护过滤与直伤优先级。
4. **现有测试防线不可退化**：保留 `node test/smoke.js`（308/0）与 `node tools/train/tmp_teleaf.mjs`（253/0）全绿；C++ 侧同步维护 `doctest` 回归集。

---

## 7. 当前仓库基线快照（交接时刻最新状态）

截至 2026-12-07 14:37，项目已完成 **Φ 分原型调优 + 反事实决策点分叉 + 双路线专用 MLP `V` 表全池上线**：

- **回归基线全绿**：
  - [test/smoke.js](file:///e:/dswork/cardbot/test/smoke.js)：`通过 308 项，失败 0 项`
  - [tools/train/tmp_teleaf.mjs](file:///e:/dswork/cardbot/tools/train/tmp_teleaf.mjs)：`通过 253，失败 0`
- **全套 10 强专用 MLP `V` 表已全部就绪并经过 216 局双边 `te(6000)` 盲测验收（8/8 ACCEPTED，完整见 [logs/train_v/summary.md](file:///e:/dswork/cardbot/logs/train_v/summary.md)）**：
  - [phi-learned-rampage-pw.json](file:///e:/dswork/cardbot/data/phi-learned-rampage-pw.json)（人灭仇，`reg λ=0.5`，`+5.47pp`, `t=1.88`）
  - [phi-learned-tempoelf-pw.json](file:///e:/dswork/cardbot/data/phi-learned-tempoelf-pw.json)（节奏妖2，`pw λ=0.5`，`+11.58pp`, `t=3.95`）
  - [phi-learned-fool-v2-pw.json](file:///e:/dswork/cardbot/data/phi-learned-fool-v2-pw.json)（愚者增幅4，`reg λ=1`，`+4.69pp`, `t=1.64`）
  - [phi-learned-rampdragon-pw.json](file:///e:/dswork/cardbot/data/phi-learned-rampdragon-pw.json)（跳费龙，`reg λ=0.5`，`+4.52pp`, `t=1.49`）
  - [phi-learned-pirate-pw.json](file:///e:/dswork/cardbot/data/phi-learned-pirate-pw.json)（海盗皇家，`pw λ=0.5`，`+7.83pp`, `t=2.84`）
  - [phi-learned-midnm-pw.json](file:///e:/dswork/cardbot/data/phi-learned-midnm-pw.json)（中速梦魇，`pw λ=0.5`，`+11.65pp`, `t=3.93`）
  - [phi-learned-comboelf-v2-pw.json](file:///e:/dswork/cardbot/data/phi-learned-comboelf-v2-pw.json)（连击妖终极4，`pw λ=0.25`，`+4.86pp`, `t=1.41`）
  - [phi-learned-rabbit-v2-pw.json](file:///e:/dswork/cardbot/data/phi-learned-rabbit-v2-pw.json)（兔教2，`pw λ=0.5`，`+16.47pp`, `t=4.64`）
  - 以及原有的 [phi-learned-d156-pw.json](file:///e:/dswork/cardbot/data/phi-learned-d156-pw.json)（拉拉土）与 [phi-learned-d129-pw.json](file:///e:/dswork/cardbot/data/phi-learned-d129-pw.json)（证据皇）。
- **正在运行的 JS 长跑任务**（新会话如发现 CPU 占用高，确认是否需先保存停掉以腾出编译与测试算力）：
  - `node tools/train/league-evolve.mjs --cycles 100 ... --workers 18 --out-dir logs/league/fullpower-v2-20261207`
  - 若需查看实时积分榜，可先读 `logs/league/fullpower-v2-20261207/matrix.md`。

---

## 8. 新会话一键启动 Prompt（直接复制发送即可）

```markdown
请先完整阅读 `docs/cpp-engine-migration-handoff.md`，我们要按文档一步到位把核心规则模拟器与 A7+Φ+V 引擎迁移到 C++20 + Node-API (`node-addon-api`)（保留 JS 侧作为黄金对照基准，并维持 `--backend js|cpp` 双引擎切换与严格对拍验证）。

当前优先级请严格按文档中的 Phase 0 -> Phase 1 -> Phase 2 -> Phase 3 -> Phase 4 推进：
1. 先检查本机 MSVC `cl` 与 `cmake` 是否已安装就绪（如未就绪，先协助通过本机 VS Installer 完成「使用 C++ 的桌面开发」与 Phase 0 脚手架编译验证）；
2. Phase 0 通过后，先完成 Phase 1（静态卡库/CompiledOp + 36 维 PhiVec + AVX2 MLP V 前向）并与 JS 做 500 局面逐维对拍验证（误差 < 1e-4），通过门禁后再进入 Phase 2；
3. 注意不要删改 JS 现役代码作为 Oracle，也先不改规则策略，所有改动严格遵循“每个 Phase 对拍全绿再进下一阶段”。
```
