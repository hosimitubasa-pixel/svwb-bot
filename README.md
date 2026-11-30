# cardbot —— 影之诗 Worlds Beyond AI 对战框架与实机自动化

一个面向《影之诗：超凡世界》（Shadowverse: Worlds Beyond / SVWB）的离线模拟、A7+V 决策搜索、Pairwise 价值表训练与实机视觉自动化框架。

> **当前阶段（2026-11-30）**：
> - **双规则引擎已落地**：`src/core/`（17 个模块，浅模拟与规则结算）+ `src/adapter/mock-game.js`（多回合完整对局引擎），`ruleset` 参数注入保持领域层游戏无关；
> - **决策引擎已演进为 A7+V**：回合内动作树全枚举搜索（`src/decide/turn-ends.js` + `src/decide/te-leaf.js`）+ 32 维手工特征 Φ（`src/decide/phi-vector.js` / `heuristic.js`）+ 离线 Pairwise V 表（`src/decide/phi-learned.js` / `deploy.js`）；早期的 LLM 决策文档已归档至 `logs/_archive-llm-docs/`；
> - **数据规模**：SVWB 全卡库 **982 张**（`data/cards/sv-cards.json`），卡组库 **157 套**（`0..156`，见 `docs/meta-decks-index.md`），纹章库 `data/emblems.json`；
> - **实机全自动闭环已打通**：纯外部抓屏 OCR + Win32 拟人鼠键 / ViGEm 手柄（`tools/live_host/` + `src/adapter/svwb-live.js`），已在真实客户端跑通换牌、出牌（含模式/指向）、攻击、进化/超进化、额外 PP、护符启动与自动开局/结算录盘。

---

## 核心架构与五条硬不变量

```
               ┌────────────────────────────────────┐
               │ data/rulesets/svwb.json            │
               │ 纯数据：动作类型 / 数值门槛 /       │
               │ 资源池名 / 关键词分类 / 职业表      │
               └──────────────┬─────────────────────┘
                              │ loadRuleset()
                              ▼
               ┌────────────────────────────────────┐
               │ src/knowledge/                     │
               │ ruleset / cards / decks / emblems  │
               │ + 对手卡组贝叶斯推断 (infer.js)     │
               └──────────────┬─────────────────────┘
                              │ 作为参数注入
┌─────────────────────────────┴──────────────────────────────┐
▼                                                            ▼
┌───────────────────────────┐    ┌───────────────────────────┐
│ src/core/ (游戏无关领域层) │    │ src/adapter/              │
│ legality / effects /      │    │ mock-game.js (离线多回合)  │
│ damage / dynamic / summon │    │ svwb-live.js (实机视觉桥)  │
└─────────────┬─────────────┘    └─────────────┬─────────────┘
              └──────────────┬─────────────────┘
                             ▼
              ┌─────────────────────────────────┐
              │ src/decide/ (A7 + Φ + V 决策层) │
              │ turn-ends.js / te-leaf.js /     │
              │ heuristic.js / phi-learned.js / │
              │ rollout.js / deploy.js          │
              └──────────────┬──────────────────┘
                             ▼
              ┌─────────────────────────────────┐
              │ tools/live_host/ & tools/train/ │
              │ 实机自动对战采集 / 交叉压测与训练 │
              └─────────────────────────────────┘
```

1. **I1 引擎无关**：`core/` 以下不认识任何具体引擎（官方客户端 / mock-game）。
2. **I2 动作必然合法**：决策层只在 `enumerateActions()` 枚举出的合法动作内搜索。
3. **I3 有时限内完成**：A7 搜索带 `nodeCap` / `perFirstCap` 硬预算与超限回退。
4. **I4 决策可追溯**：每次实机与离线决策均落盘 JSONL（含局面快照、候选评分、Shadow Sim Diff）。
5. **I5 游戏无关**：`core/` 与 `observe/` 不硬编码具体游戏专名，规则能力通过 `ruleset` 参数注入。

---

## 目录结构

```
cardbot/
├── README.md                        本文件：项目定位、架构与常用命令
├── config.js                        超时预算、模型、ruleset 路径配置
├── 启动_全自动对战采集.bat           一键启动 SVWB 实机自动对战与采集
├── 启动_桌面联调伴侣.bat             一键启动桌面联调伴侣控制台
├── docs/                            架构、决策规范、卡组索引与实机交接文档（见 docs/README.md）
├── src/                             核心源码（51 个 .js 文件）
│   ├── core/                        游戏无关领域层（legality/effects/damage/dynamic/emblem/summon/tohand 等）
│   ├── adapter/                     适配器（mock-game.js / svwb-live.js / mock.js / index.js）
│   ├── decide/                      决策层（turn-ends.js / te-leaf.js / rollout.js / heuristic.js / phi-vector.js / deploy.js 等）
│   ├── knowledge/                   全卡库、卡组库、纹章库、规则集加载与卡组推断
│   ├── observe/                     局面文本渲染（render.js）
│   ├── train/                       向量化环境与观测导出（obs.js / schema.js / vec_env.js）
│   ├── memory/                      经验规则与复盘校验（store.js / lessons.js / judge.js / verify.js）
│   ├── loop/                        对局循环（game-loop.js / prepare.js）
│   └── llm/                         早期 LLM provider 留存（deepseek.js）
├── tools/
│   ├── live_host/                   SVWB 实机视觉抓屏、OCR 状态读取、鼠键/手柄驱动与无人值守主循环
│   ├── train/                       离线基准测试（bench.mjs）、A7 叶值单测（tmp_teleaf.mjs）、训练与回放工具
│   └── wb/                          SVWB 官方数据抓取与离线清洗/聚类管线
├── data/
│   ├── rulesets/svwb.json           SVWB 规则集（纯数据）
│   ├── cards/sv-cards.json          清洗后全卡库（982 张）
│   ├── emblems.json                 纹章效果库
│   ├── decks/                       157 套卡组先验库（0..156，见 docs/meta-decks-index.md）
│   └── phi-learned-*.json           各主力卡组训练得到的 Pairwise V 表
├── test/                            冒烟与专项评测脚本（smoke.js 等）
├── logs/                            auto_play（自动打牌日志/截图）、collect（采集对局与差分）、回归探针（_probe_* / _audit_*）
└── _legacy/                         影之诗一代归档（不可运行，见其中 README）
```

---

## 快速开始

Node.js 18+（建议 v24+），核心运行时零第三方依赖；实机视觉模块使用项目内置 `.tools/python/python.exe`。

```bash
cd cardbot
node test/smoke.js                 # 主冒烟测试（当前实测 288 通过 / 3 失败）
node tools/train/tmp_teleaf.mjs    # A7 叶值与专有规则单测（236 通过 / 0 失败）
node logs/_audit_text_gaps.mjs     # 卡面时点覆盖审计（当前 12 缺口 / 4 反向）
node src/loop/game-loop.js --dry   # 用 mock 局面跑一回合决策

# 离线交叉压测示例（参数口径以 tools/train/bench.mjs 为准）
node tools/train/bench.mjs --deck-index 156 --games 60 --arms te --opp heur

# 实机自动对战与数据采集（详见 docs/live-automation-handoff.md）
node tools/live_host/run_live_bot.mjs --deck-index 156 --mode auto --backend mouse

# 数据管线：只在需要重建时才跑，日常开发不必执行
node tools/wb/fetch-cards.js       # 抓官方全卡 → data/cards/raw/
node tools/wb/build-cards.js       # 离线清洗 → data/cards/sv-cards.json
```

---

## 当前实现状态

| 模块 | 状态 |
|---|---|
| `core/`（17 个模块） | ✅ 双端共享的合法动作枚举、浅模拟、伤害/召唤/检索/纹章/土之秘术/唤灵/模式等结算 |
| `adapter/mock-game.js` | ✅ 多回合离线真对局模拟引擎 |
| `adapter/svwb-live.js` | ✅ SVWB 实机视觉适配器 + Shadow Sim Diff + 分局录盘（强制 `opponent.hand === null`） |
| `decide/`（`turn-ends.js` / `te-leaf.js` / `rollout.js` / `phi-learned.js`） | ✅ A7 回合末搜索 + Φ + Pairwise V 表部署 |
| `data/cards/sv-cards.json` | ✅ SVWB 第 10 弹 **982 张全卡**，`effects` 时点缺口仅剩 12 项（4 边界 + 8 旧包暂缓） |
| `data/decks/` | ✅ **157 套**卡组（`0..156`，见 `docs/meta-decks-index.md`）+ 通用兜底 |
| `tools/live_host/` | ✅ 鼠键/手柄双后端全自动闭环已实机跑通对战与结算；当前迭代重点为 OCR 容错与差分修复（见 `docs/live-error-decision-set.md`） |

---

## 文档索引

完整文档分类与时效说明见 `docs/README.md`，常用入口如下：

| 文档 | 内容 |
|---|---|
| `docs/README.md` | 文档目录总索引与过时判别规则 |
| `docs/a7-general-decision-spec.md` | **A7 通用决策规范**（随从交换八原则 T1–T8 与威胁度解场模型） |
| `docs/meta-decks-index.md` | **第 10 弹全 7 职业 157 套卡组索引**（含 142/152/153/155/156 等主力配置） |
| `docs/deck-*-decision-map.md` | 连击妖、土片巫师、兔教、证据皇家的专有 A7 决策映射 |
| `docs/live-automation-handoff.md` | **SVWB 实机自动化交接文档**（环境、键鼠配置、验收进度、采集规范） |
| `docs/live-error-decision-set.md` | **最新实机对局错误决策集**（基于 2026-11-29 实机 log 整理） |
| `docs/architecture.md` | 系统分层与五条不变量 |
| `docs/adapter-contract.md` | 适配器契约（`{ name, readState, doAction }` + 隐藏信息隔离） |
| `docs/progress.md` | 仓库能力进度交接与常用命令 |
