# Cardbot 核心引擎 Rust + N-API 一步到位迁移交接文档

> 本文档面向**新会话（新对话上下文）**直接接手执行：目标是将当前纯 Node.js（V8）承载的**规则引擎 + 模拟器 + A7 回合末枚举 + Φ/MLP V 表估值**热路径整体迁移至 **Rust + `napi-rs` + `rayon`** 原生扩展，在不丢失现有规则完整性与双引擎不变量的前提下，实现 **`15× ~ 40×` 端到端吞吐跃升**，全面解锁高 `nodeCap` 搜索、万局级反事实采样与快速多代联赛进化。

---

## 1. 背景与性能动机（为什么必须走方案 4）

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
- **消除 V8 Worker 通信与内存翻倍开销**：当前靠 `node:worker_threads` 开 18 个独立 V8 Isolate，每个进程各自复制卡库与模型；迁入 Rust 后全池共享一份只读静态卡库与模型权重，由 `rayon` 线程池零拷贝调度。

---

## 2. 本机环境盘点与 Phase 0 前置安装

### 2.1 当前实测工具链状态（2026-12-07 盘点）
| 工具/路径 | 当前状态 | 说明 |
|---|---|---|
| OS / CPU | Windows / 20 逻辑核 | 本地开发环境 |
| `node` / `npm` | **已安装** (`v24.20.0`) | 位于 `C:\Program Files\nodejs\` |
| `python` | **已安装** (`Python 3.11` + `.tools/python`) | `.tools/python` 已含 PyTorch，负责训练端 `tmp_fit_pw_mlp.py` |
| `rustc` / `cargo` | **未安装 (`NOT_FOUND`)** | `C:\Users\Administrator\.cargo\bin` 不存在 |
| C/C++ 工具链 (`cl`/`clang`/`g++`/`cmake`) | **未安装 (`NOT_FOUND`)** | `C:\Program Files (x86)\Microsoft Visual Studio` 下目前仅有 `Installer` |

### 2.2 Phase 0 安装步骤（新会话开工前必做）
Rust `x86_64-pc-windows-msvc` 与 `napi-rs` 编译链需要 **MSVC Linker + Windows SDK** 和 **Rust 工具链**：
1. 打开 `C:\Program Files (x86)\Microsoft Visual Studio\Installer\setup.exe`（或下载 `vs_buildtools.exe`），安装 **Visual Studio Build Tools**，仅勾选：
   - **「使用 C++ 的桌面开发」**（至少包含 MSVC v143 生成工具 + Windows 10/11 SDK）。
   > 若希望免装 VS，也可备选安装 `rustup` + `stable-x86_64-pc-windows-gnu`（配合 MSYS2/MinGW-w64 `gcc`），但 MSVC 生态与 Node N-API 二进制兼容性最稳，强烈优先用 MSVC。
2. 安装 Rust（`rustup-init.exe`）并配置稳定版：
   ```powershell
   rustup toolchain install stable-x86_64-pc-windows-msvc
   rustup default stable-x86_64-pc-windows-msvc
   rustc --version
   cargo --version
   ```
3. 安装 `@napi-rs/cli`（建议仅作为 devDependency 装在原生子目录）：
   ```powershell
   npm --version
   ```

---

## 3. 现役代码规模盘点与迁移边界

截至 2026-12-07 实测 `src/` 各模块精确行数与迁移划分：

### 3.1 需要下沉到 Rust 的核心模块（合计 19,879 行 JS）

| 分层 | 文件（实测行数） | 行数小计 | Rust 目标模块 |
|---|---|---:|---|
| **模拟器适配器** | `src/adapter/mock-game.js` (2488) | 2,488 | `sim::game`（与合法性引擎共享内核） |
| **核心规则层** | `src/core/damage.js` (2023), `effects.js` (1715), `legality.js` (1313), `dynamic.js` (1294), `step-engine.js` (622), `draw.js` (242), `summon.js` (241), `tohand.js` (197), `deck.js` (159), `state-diff.js` (157), `emblem.js` (118), `states.js` (107), `types.js` (96), `randompick.js` (89), `unfired.js` (48), `transcend.js` (40) | 8,461 | `core::state`, `core::effects`, `core::ops`, `core::legality`, `core::sim`, `core::dynamic` |
| **决策与估值层** | `src/decide/rollout.js` (3801), `te-leaf.js` (1335), `heuristic.js` (776), `turn-ends.js` (651), `clear-plan.js` (478), `deck-phi.js` (341), `phi-vector.js` (204), `search.js` (199), `evolve-target.js` (158), `combo-gate.js` (155), `deepsearch.js` (151), `deploy.js` (148), `lethal.js` (145), `allocator.js` (145), `phi-learned.js` (122), `mulligan.js` (121) | 8,930 | `decide::phi`, `decide::phi_vec`, `decide::mlp`, `decide::te_leaf`, `decide::turn_ends`, `decide::rollout`, `decide::mulligan` |

> **说明**：19,879 行 JS 包含大量中文注释、JSDoc 及双引擎重复样板；合并双解释器并转写为编译型结构体后，预计 Rust 有效代码量约 **9,000 ~ 13,000 行**。

### 3.2 保留在 Node.js / Python 的编排层（不重写）
- **保留 Node.js 编排与 CLI**：
  - [tools/train/train-deck-v.mjs](file:///e:/dswork/cardbot/tools/train/train-deck-v.mjs)、[league-evolve.mjs](file:///e:/dswork/cardbot/tools/train/league-evolve.mjs)、[auto-build.mjs](file:///e:/dswork/cardbot/tools/train/auto-build.mjs)、[meta-pool.mjs](file:///e:/dswork/cardbot/tools/train/meta-pool.mjs)、[parallel-eval.mjs](file:///e:/dswork/cardbot/tools/train/parallel-eval.mjs)（新增 `--backend js|rust` 切换调度到底层 N-API）、[decider-factory.mjs](file:///e:/dswork/cardbot/tools/train/decider-factory.mjs)。
  - [src/knowledge/](file:///e:/dswork/cardbot/src/knowledge/cards.js)、[src/observe/render.js](file:///e:/dswork/cardbot/src/observe/render.js)、[src/memory/](file:///e:/dswork/cardbot/src/memory/lessons.js)、[src/llm/deepseek.js](file:///e:/dswork/cardbot/src/llm/deepseek.js)、[src/loop/game-loop.js](file:///e:/dswork/cardbot/src/loop/game-loop.js)、[src/adapter/svwb-live.js](file:///e:/dswork/cardbot/src/adapter/svwb-live.js)。
- **保留 Python 训练器**：
  - [tools/train/tmp_fit_pw_mlp.py](file:///e:/dswork/cardbot/tools/train/tmp_fit_pw_mlp.py)（直接继续消费 Rust 输出的 `.x.f32` / `.y.f32` / `.json`，顺带后续可降 `BATCH`、加 `CosineAnnealingLR`）。

---

## 4. Rust + N-API 架构与关键设计规范

建议目录布局：`native/cardbot-core/`（含 `Cargo.toml`、`package.json`、`src/`、`npm/`），构建产出 `native/cardbot-core/cardbot_core.win32-x64-msvc.node` 供 Node ESM 直接 `createRequire` 加载。

### 4.1 依赖选型（最小且高确定性）
- `napi` + `napi-derive`（v2/v3，生成 `.node` 扩展）
- `rayon`（多线程数据并行跑 `evalBatch` / `harvestCounterfactualBatch` / `pairBatch`）
- `serde` + `serde_json`（仅在冷边界初始化和批量入口/出口反序列化）
- `arrayvec` / `smallvec`（栈上定长集合，零堆分配克隆）
- `rustc-hash` 或 `ahash`（高速确定性 64-bit 状态哈希 `hash_state`）
- `rand_chacha` / 与 JS `mock-game.js` **逐位对齐的 PRNG**（见 §4.6 对拍要求）

### 4.2 五大核心性能工程设计

1. **平铺栈结构 `GameState`（消灭克隆与 GC 开销）**
   - 影之诗盘面天然有硬上限：随从区 `≤ 5`、手牌 `≤ 9`、护符区 `≤ 5`、纹章区 `≤ 8`、牌库 `≤ 40`。
   - 用连续紧凑结构体 `#[derive(Clone)]`（`UnitSlot`, `HandCard`, `AmuletSlot`, `EmblemSlot`, `PlayerState`, `GameState`）与 `ArrayVec` 表示，单局核心状态控制在约 `3~4 KB`，整棵状态复制简化为一次 `memcpy`（**< 200 ns**），彻底替代当前 [turn-ends.js](file:///e:/dswork/cardbot/src/decide/turn-ends.js#L56-L62) 每次进入搜索都要 `JSON.parse(JSON.stringify(st))` 的巨额开销。
   - **卡牌静态数据全整型索引化**：启动时从 `data/sv-cards.json` 与 `data/emblems.json` 生成只读共享 `CardRegistry`（`card_idx: u16`，预置 `Vec<StaticCard>`），所有单位/手牌仅携带 `card_idx` 与运行时可变字段（攻血、费用、增幅计数、`grants` bitflags、`marks` bitflags 等），绝不在模拟途中反复查字符串表。

2. **60+ Effect 词表预编译为 `CompiledOp`（字节码式直跑）**
   - 加载卡库时将每张卡的 `effects`（各时机如 `fanfare`, `evolve`, `superEvolve`, `strike`, `lastWords`, `onTurnEnd`, `spell` 等）一次性编译为紧凑 `enum CompiledOp` 数组，**保留“词表外 op 静默跳过，同时只计数不崩”的语义**（与 [docs/cpp-port-estimate.md](file:///e:/dswork/cardbot/docs/cpp-port-estimate.md#L78-L80) 保持一致，避免改变强度估计误差方向）。
   - 关键词（`guard`, `rush`, `canHitLeader`, `drain`, `bane/destroy`, `ward`, `barrier`, `aura` 等）统一用 `u32` bitmask 存储，`has_grant()` / `add_grant()` 降为单条 CPU 位指令。

3. **统一规则内核：合并 `legality.js` 与 `mock-game.js`**
   - JS 时代最大的隐患是 `legality.js` 浅模拟与 `mock-game.js` 真对局存在双解释器漂移风险。
   - 在 Rust 中抽为**单一规则执行器**：
     ```rust
     pub enum SimMode {
         Shallow, // A7/Rollout 用：不透视对手手牌、抽牌只扣 deckCount（或近似标记）
         Full,    // 真实模拟局用：严格执行发牌、真实随机目标、牌库消耗与记录
     }
     pub fn step_action(st: &mut GameState, act: &Action, reg: &CardRegistry, mode: SimMode, rng: Option<&mut Rng>) -> StepResult;
     ```
   - 两条路径共用 100% 相同的合法性校验、进化门槛（普通先5后4 / 超进化先7后6）、伤害/破坏清算、纹章倒数与融合结算逻辑。

4. **A7 极速搜索 + 64-bit 结构化哈希 + 回合内 Plan 缓存**
   - 将 [turn-ends.js](file:///e:/dswork/cardbot/src/decide/turn-ends.js#L79-L120) 的字符串拼接 `hashState` 改为 **FNV / FxHasher 增量哈希计算 `u64`**（顺序无关手牌与随从可对少量固定元素做排序/XOR-multiset 混合哈希）。
   - Rust 版 `TeDecider` 默认内置我们在 `eval-worker.mjs` 已验证的**回合内 Plan 缓存**：若本回合没有从牌库抽牌/入手新牌，直接按 `r.moves` 依次出牌，不再每打一张牌都重新展开整棵 A7 树。
   - 趁本次重写在 Rust `te_leaf` 中顺手补全目前 JS 缺少的**快攻/控制通用 `teProfile` 兜底分支**（按卡组 `category: aggro | control | quest | midrange` 配置默认 `faceW / bigLeftW / controlHealW / handGrowW`，覆盖海盗皇、快攻梦魇、打脸龙、跳费龙与后续新增控制卡组）。

5. **36 维 `PhiVec` + MLP `V` 原生计算与粗粒度 N-API 边界**
   - `PhiVec`（固定 `f32` 数组，名称顺序与 [phi-vector.js](file:///e:/dswork/cardbot/src/decide/phi-vector.js) 严格 1:1 对齐）与 32/64 隐层 `ReLU` MLP 前向打分直接在栈上完成（几百纳秒）。
   - **黄金法则：绝不在搜树循环内逐个动作或逐个节点跨 FFI 调 Rust！** N-API 边界必须放在**单次决策、整批评测或整批采样**之上，只暴露以下 5 个粗粒度接口：

| N-API 导出接口 | 用途 | 并发模型 | 输入 / 输出（边界一次 JSON 或二进制文件） |
|---|---|---|---|
| `initEngine(cfgJson)` | 加载 `sv-cards.json`、`emblems.json`、rulesets 与常用 MLP V 表进全局 `OnceLock` 只读内存 | 单次冷启动 | 返回卡库编译统计（已编译 op 数、未识别 op 统计） |
| `decideTurnEnd(stateJson, deckCfgJson)` | **实盘外挂**（`svwb-live.js` / `game-loop.js`）与 **JS↔Rust 单步对拍** | 单局同步 | 返回 `{ action, bestValue, nodes, moves, ms }` |
| `evalBatch(reqJson)` | 替代 `parallel-eval.mjs` 的 `evaluate()`（含 blind validate 与构筑评估） | `rayon` 全核并行 | 返回与 JS `aggregateResults` 同构的结果数组 |
| `harvestCounterfactualBatch(reqJson)` | 替代 `cmd: 'harvest'`，全核反事实分叉采集 | `rayon` 全核并行 | 直接写出 `.x.f32` / `.y.f32` / `.json` 到磁盘并返回摘要 |
| `pairBatch(reqJson)` | 替代 `league-evolve.mjs` 的 10 强全循环与进化 R1/R2/R3 评测 | `rayon` 全核并行 | 返回每局胜负、先后手、回合数与单卡归因数据 |

---

## 5. 五阶段实施路线与硬验收门禁

每完成一个 Phase 必须通过对应硬门禁，绝不允许跳过对拍直接切线上：

### Phase 0：本机工具链就绪
- **动作**：安装 VS Build Tools（C++ 桌面开发）+ `rustup`（MSVC）+ `@napi-rs/cli`。
- **门禁**：新建 `native/cardbot-core` 最小脚手架并 `npm run build` 编译出 `.node`，Node.js 成功 `require` 并调用 `ping()`。

### Phase 1：静态数据加载 + `PhiVec` 36 维 & MLP `V` 与 JS 逐维对拍
- **动作**：实现 `CardRegistry`、`CompiledOp` 词表解析、`PhiVec`（36 维）、`positionValue`、`loadPhiModel` / `learnedPhiValue`。
- **对拍验证**：抽取 500 个真实保存局面（覆盖 7 职业、融合、纹章、土印、增幅、进化、超进化、手牌数变化）同时跑 JS 与 Rust。
- **门禁**：
  - 36 维 `PhiVec` 逐维误差 `max |rust - js| < 1e-4`；
  - 现役 10 套 `data/phi-learned-*.json` 前向打分与 JS `learnedPhiValue` 误差 `< 1e-4`。

### Phase 2：`GameState`、`SimMode::Shallow` + 合法动作枚举对齐
- **动作**：移植 `legality.js`、`dynamic.js`、`effects.js`、`damage.js`、`summon/draw/tohand/emblem` 全部 op。
- **对拍验证**：写 `tools/verify-rust-parity.mjs`，在 500 个状态上对比 `enumerateActions` 列表与 `applyActionLocally` 后继状态。
- **门禁**：
  - 合法动作集合 `actionKey` 100% 集合一致（不漏、不多、不出现非法动作）；
  - 浅模拟后双方血量、费用、手牌数、场面随从攻血、纹章计数 100% 一致；
  - 将 [test/smoke.js](file:///e:/dswork/cardbot/test/smoke.js) 核心规则断言迁一份到 `cargo test` 作为常驻单元测试。

### Phase 3：`A7 TurnEnds` + `TeLeaf` + `R12 Rollout` 对齐
- **动作**：移植 `turn-ends.js`、`te-leaf.js`、`clear-plan.js`、`evolve-target.js`、`combo-gate.js`、`rollout.js`。
- **对拍验证**：在固定节点预算与全枚举局面（`exact = true` 且 `pruneBoard/dedupe` 同配置）下，对拍最优动作与最终 `stopVal`。
- **门禁**：
  - 所有无截断局面的最优叶值差 `|rust.value - js.value| < 1e-3`，最优首步动作匹配率 ≥ 99%（仅允许严格同分 tie-break 差异）；
  - 单回合 `nodeCap = 8000` 平均耗时目标从 JS 的几十毫秒降至 **≤ 2 ms**。

### Phase 4：`SimMode::Full` 整局对弈 + N-API 批量接口 + 分布一致性验证
- **动作**：完成 `mock-game` 整局流（先手 1 抽 / 后手额外 PP / Mulligan / 进化点解锁 / 对手 AI 驱动），打通 `evalBatch`、`pairBatch`、`harvestCounterfactualBatch`。
- **对拍验证**：
  - 先用同种子 10 套卡组在 JS 后端 vs Rust 后端跑 **200~400 局**，对比每套卡组的分布胜率、平均回合数、T1-2 卡手率与 `rejects`/`errors`；
  - 随后在 `parallel-eval.mjs` / `train-deck-v.mjs` / `league-evolve.mjs` 增加 `--backend js|rust`（默认保留兼容切换）。
- **门禁**：
  - `rejects === 0`、`deciderErrors === 0`、`replayFails === 0`；
  - 各卡组分布胜率与 JS 基线一致（偏差在统计 SE 范围内，无系统性规则偏差）；
  - 实测 320 局反事实采集与 216 局双边 `te(6000)` 评测端到端提速 **≥ 15×**。

### Phase 5：红利兑现（高 `nodeCap` + 万局重训 + 进化提速）
- 利用 Rust 提速后的算力做三件立竿见影的升级：
  1. 用 `1000+` 局反事实采样 + 修复 `tmp_fit_pw_mlp.py`（`BATCH = 256` + `CosineAnnealingLR` + `100 epochs`）重训全池 `V` 表；
  2. 为快攻/控制补齐 Rust `te_leaf` 通用原型分支；
  3. 以 `--backend rust --te-node-cap 20000` 启动下一代全职业构筑进化。

---

## 6. 风险控制与黄金参考（Oracle）纪律

1. **绝不删除 JS 引擎代码**：现役 `src/core/`、`src/decide/`、`src/adapter/mock-game.js` 永久保留作为 **Oracle（黄金参考基准）**。任何时候发现胜率异常，第一时间用 JS vs Rust 对拍脚本定位分歧节点。
2. **禁止先“大改规则再对齐”**：Phase 1~4 必须**100% 忠实复刻现役 JS 规则语义**（哪怕个别边界行为看似怪异）；如对某条效果或 `te-leaf` 有改善想法（例如补通用快攻/控制 `teProfile`），一律放到 Phase 4 对拍完全通过后的 Phase 5 作为独立 A/B 变量验证上线。
3. **重点盯着 5 类易漂移复杂卡牌/机制做专项对拍**：
   - `effects.js` 的随机目标选择、条件分支（`if/combo/spellboost/earthRite/necromancy/fusion`）；
   - **人灭仇（融合仇）**：融合 mark 累计、最大生命值减半（`oppMaxHp`）；
   - **愚者增幅法**：洗入卡库（`deck` 插入与牌序）、`handSpellboostSum`、超进化前不先抽牌约束（`foolSevoBeforeDrawW`）；
   - **拉拉土法**：护符栈计数、`onOpponentTurnEnd` 纹章触发；
   - **连击妖 / 节奏妖 / 兔教**：`comboGate`、替死鬼守护过滤与直伤优先级。
4. **现有测试防线不可退化**：保留 `node test/smoke.js`（308/0）与 `node tools/train/tmp_teleaf.mjs`（253/0）全绿；Rust 侧同步维护 `cargo test` 回归集。

---

## 7. 当前仓库基线快照（交接时刻最新状态）

截至 2026-12-07 14:48，项目已完成 **Φ 分原型调优 + 反事实决策点分叉 + 双路线专用 MLP `V` 表上线**：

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
- **正在运行的 JS 长跑任务**（新会话如发现仍在跑，需确认用户是否暂停让出 CPU 给编译）：
  - `node tools/train/league-evolve.mjs --cycles 100 ... --workers 18 --out-dir logs/league/fullpower-v2-20261207`
  - 若需查看当时积分榜，可先读 `logs/league/fullpower-v2-20261207/matrix.md`。

---

## 8. 新会话一键启动 Prompt（直接复制发送即可）

```markdown
请先完整阅读 `docs/rust-engine-migration-handoff.md`，我们要按文档一步到位把核心规则模拟器与 A7+Φ+V 引擎迁移到 Rust + napi-rs（保留 JS 侧作为黄金对照基准，并维持 `--backend js|rust` 双引擎切换与严格对拍验证）。

当前优先级请按文档中的 Phase 0 -> Phase 1 -> Phase 2 -> Phase 3 -> Phase 4 严格推进：
1. 先检查本机 `rustc`/`cargo`/`cl` 是否已安装就绪（如未安装，先指导或协助完成 Phase 0 MSVC + Rust + napi-rs 脚手架验证）；
2. Phase 0 通过后，先完成 Phase 1（静态卡库/CompiledOp + 36 维 PhiVec + MLP V 前向）并与 JS 做 500 局面逐维对拍验证（误差 < 1e-4），通过门禁后再进入 Phase 2；
3. 注意不要删改 JS 现役代码作为 Oracle，也先不改规则策略，所有改动严格遵循“每个 Phase 对拍全绿再进下一阶段”。
```
