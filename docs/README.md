# docs 索引

> 这个目录随着项目演进持续补充，**不是所有文档都在描述同一版代码**。
> 读之前先看下面的分组，避免把历史数字或早期路线当现状。

## 一、现状与主力决策文档（当前有效）

| 文件 | 是什么 | 什么时候读 |
|---|---|---|
| `a7-general-decision-spec.md` | **A7 通用决策规范**（随从交换八原则 T1–T8 与威胁度解场模型） | 改 A7 通用叶值/搜索口径前 |
| `deck-142-decision-map.md` | 连击妖（deck 142）专有 A7 决策映射 | 改连击妖决策或调参前 |
| `deck-63-earthrite-decision-map.md` | 土片巫师（证据土 / 拉拉土）专有 A7 决策映射 | 改土法决策或调参前 |
| `deck-bishop-rabbit-decision-map.md` | 兔教（deck 29 / 33）专有 A7 决策映射 | 改兔教决策前 |
| `deck-royal-evidence-decision-map.md` | 证据皇家（deck 94 / 96 / 129）专有 A7 决策映射 | 改证据皇家决策前 |
| `meta-decks-index.md` | **第 10 弹最新环境卡组索引**（157 套，含 142/152/153/155/156） | 查卡组下标与构筑前 |
| `live-automation-handoff.md` | **SVWB 实机自动打牌与对局日志采集交接文档** | 联调实机自动化/视觉识别前 |
| `live-error-decision-set.md` | **最新实机对局错误决策集**（基于 2026-11-29 实机 log 整理） | 修实机 OCR / A7 / 差分前 |
| `progress.md` | 仓库能力进度交接与常用回归命令 | 开工总览仓库现状 |
| `architecture.md` | 五条不变量、分层与依赖方向、双引擎为什么并存 | 动引擎结构前 |
| `adapter-contract.md` | `{ name, readState, doAction }` 契约（含 `svwb-live.js` 隔离边界） | 接新游戏/新适配器前 |
| `text-gaps.md` | **当前**缺口账：卡面写了某时点词但 `effects` 缺该键（当前 **12 张**） | 补卡前 |

## 二、缺口三件套（配套读，不要只读一份）

| 文件 | 回答什么 |
|---|---|
| `text-gaps.md` | **还有哪些卡缺？** 机器生成，`node logs/_audit_text_gaps.mjs --write` 覆写，**不要手改** |
| `text-gaps-blocked.md` | **剩余缺口为什么暂缓或受边界限制？** 逐张判到 op 维度，附补齐成本排序 |
| `text-gaps-notes.md` | **过去怎么补的、为什么这么写？** 人工维护，含每批的取舍、反例与踩坑 |

三者口径不同，**不要互相校对历史数字**：`text-gaps.md` 问「有没有键」，`blocked` 问「键能不能写」，`notes` 问「当时怎么写的」。

## 三、训练路线、实验与机制文档

| 文件 | 状态 |
|---|---|
| `train-route-phi-to-v.md` | Φ → Pairwise V 表训练主路线与尺子设计 |
| `trade-scoring-report.md` | 连击妖场面交换定价实测报告 |
| `unimplemented-effects.md` | 三种「未实现」分类与早期机制分析（部分章节为历史记录） |
| `c-class-gaps.md` | C 类缺口（机制在、但说不到卡面那一层）总结 |
| `effects-coverage.md` | A / B 类收官时的覆盖率快照（历史） |
| `keyword-implementation-spec.md` | 关键词的规则确认版，逐个 keyword 的判据与边界 |
| `earthrite-necro-plan.md` | 唤灵 / 土之秘术的实施方案（已落地，留存作参照） |
| `tournament-decks.md` | **第 9 弹历史快照**（第 10 弹最新卡组清单请看 `meta-decks-index.md`） |

## 四、性能与早期 RL 探索（历史 / 参考）

| 文件 | 用途 |
|---|---|
| `performance.md` | 决策路径热点与优化记录 |
| `mcts-engine-plan.md` / `m4-preflight.md` | 早期 MCTS 预研（当前生产未启用 MCTS，改用 A7+Φ+V） |
| `bc-baseline.md` / `m3-ppo-baseline.md` / `m3-reward-shaping.md` / `m3-gap-analysis.md` / `env-setup-report.md` / `ppo-throughput.md` / `rl-human-level-plan.md` | 早期 BC/PPO 训练路线记录（历史参考） |
| `cpp-port-estimate.md` | 改 C++ 的成本评估（结论：语言不是瓶颈，收益 < 1%） |

> 「LLM 决策路线」的四份旧文档（`state-format.md`、`deck-inference.md`、`sv2-quickstart.md`、`swb-rl-findings.md`）已移出 `docs/`，归档在 `logs/_archive-llm-docs/`。
> 现在的决策路线是「A7 回合末枚举 → Φ + λ·V(s') 打分」，不含 LLM 调用。

## 五、怎么判断一份文档是不是过时

1. 文件名带 `.bak-` / `.bak` → 快照，不是文档（已清理）。
2. 文首有「当时」「原始记录」「已收官」「历史」→ 数字可能是历史值。
3. 正文写「剩余 N 张」但没写日期 → **先跑一次对应脚本核对**：
   - 缺口数：`node logs/_audit_text_gaps.mjs`（只读）或加 `--write` 覆写 `text-gaps.md`
   - A7 叶值单测：`node tools/train/tmp_teleaf.mjs`
   - 回归：`node test/smoke.js`
4. 数字对不上时，**以脚本输出为准**，文档只用来理解「为什么是这样」。
