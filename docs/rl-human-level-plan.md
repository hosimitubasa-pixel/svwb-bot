# 从 JS 引擎到「真人实力」：落地方案（本机 RTX 3080 Ti）

结论先说：**本机硬件够用，不用一开始就租卡**。采样瓶颈不在硬件——cardbot 实测多进程 **1,738 局/s ≈ 6.4 万步/s**（仓库任意文档里都没有这个数），训练端一台 3080 Ti 12 GB 足够跑 BC / PPO / 小规模 AlphaZero 验证；真正的成本是 **4–6 个月人力 + 规则保真的最后 24 张卡**，不是机器。

---

## 0. 硬件账（实测，2026-10-27）

| 项 | 实测值 | 对 RL 的意义 |
|---|---|---|
| CPU | i7-12700KF，12 物理核 / 20 线程 | 8–12 个 JS env worker 够用 |
| 采样 | 8 进程 × 500 局 random：**1,738 局/s，0.095 ms/动作，36.9 动作/局** ⇒ **≈6.4 万 steps/s** | 约为 mcts-plan M0 目标（≥8 万）的 80%，多进程接近线性（6.1×/8） |
| GPU | **RTX 3080 Ti 12 GB**（nvidia-smi 610.47，CUDA 12.x 可用） | 5–15 M 参数的策略/价值网络，batch 2048 够 |
| Python | torch **2.13.0+cpu**（CUDA 不可用） | **唯一前置：重装 CUDA 版 torch**；C 盘仅剩 4 GB，venv 必须放 D 盘 |
| 内存 | 32 GB（当前可用 13.6 GB） | 训练时关掉闲进程即可；采样/训练分进程，不会同机争内存 |
| 磁盘 | E 盘剩 48 GB | 够放 3080 Ti 训 2–3 个月的数据与 checkpoint；人类对局谱另算 |

**租卡触发条件**（M4 起才考虑）：MCTS 自博弈要 10⁸–10⁹ 级步数，单卡 3080 Ti 只能验证方法论，不能复现 AlphaZero 论文规模。租卡建议 A10 24G / 4090 24G（≈2–4 元/时），按 300–600 小时预算 **1,000–2,500 元**；A100 级只有在模型/网络确定要放大时才上。

---

## 1. 架构（一句话）

```
Python 训练端（torch，3080 Ti）
   ⇅  本地 IPC（socket / 批量 JSONL）
JS env 进程池（cardbot，8–12 worker）
   → 每步：obs 向量 + 合法动作表 + mask → 策略网络 → 选动作 → env.step → 新 obs
```

- **env 用 cardbot（快）**：`applyActionLocally` 已纯、`forkForSim` 已优化、规则都在 `core/`，`mcts-engine-plan.md` 已算清「env 语言不是瓶颈」（AlphaZero 单 sim 的 ~99% 是网络前向）。
- **训练栈移植 SWB-RL 的 PPO**：它的 rollout / checkpoint / 多 worker 代码现成，obs 编码器可抄 `observation-v4.1` 的**形状思路**（固定上下文 + 动态候选 + mask），但数值不照抄——两边卡池同为 904 张，规则可交叉校验（SWB-RL 的 865 条条款当 JS effects 的对照源）。
- **推理侧二选一**：M2 用 Python 推理服务（最省事）；M3 起导出 ONNX 给 JS 侧用 `onnxruntime-node`（省 IPC 往返，便于并行自博弈）。

---

## 2. 阶段、验收与工期（1 人，含真实调试）

| 里程碑 | 做什么 | 量化验收 | 工期 |
|---|---|---|---|
| **M0 基线** | D 盘 venv 装 CUDA torch，验证 3080 Ti；复现 8 worker=1,738 局/s；SWB-RL 重新 `prepare` 后 GPU 跑 `train_ppo` 500k steps，记录 steps/s | `torch.cuda.is_available()==True`；GPU PPO 500k 跑完并落盘基线 | 1 周（**2026-10-28 已搭好：venv+cu126，PPO 10k 步 72.4 steps/s 见 `env-setup-report.md`；500k 全量与 prepare 迁移待补**） |
| **M1 env 契约** | cardbot 侧：`legalActions()` 上移、clone/RNG 契约、obs 编码器（版本化 schema）、8–12 worker 进程池、seed 回放 | 单步 ≤12 µs；8 worker ≥6 万步/s；同 seed 两进程结果逐字节一致 | 3–4 周 |
| **M2 BC 基线** | **教师 = 现成 `decide/heuristic.js` 枚举+评分（不引入 LLM）**：写 `tools/bc-gen.mjs` 产 10–20 万局带标签数据（70% argmax + 20% 温度采样 + 10% ε-随机，保证状态多样性）；学生网输入同一套候选特征、输出每候选 logit（KL 或 CE），3080 Ti 训练 | 对**教师同款**（换 seed）≥70%；对 **1-ply 搜索版教师** ≥55%；跨职业/后手不塌 | **≤2 周（已完成：10 万局 / 442 万步 / 5.78 GB；换 seed 一致率 81.3%、对搜索版教师 78.5%、逐卡组 77.5–84.5%、先手/后手 81.8/80.9，见 `docs/bc-baseline.md`）** |
| **M3 PPO 在线** | JS env 池 + 移植 PPO；奖励 = 终局+shaping（血量/斩杀线/资源）；自博弈 vs 历史 checkpoint 池 | 对**启发式 1-ply 搜索** ≥60%（注意：不是打 random）；端到端 ≥5,000 步/s（含前向） | 4–6 周（**吞吐已达标：`tools/train/ppo_train.py` 默认 K=256 实测 6,584 步/s、K=2048 峰值 7,000 步/s，见 `docs/ppo-throughput.md`；**胜率口径未达标：±1 稀疏奖励下热启动/从零/高熵三组 500 万步级均停在 30–37%，且热启动无优势；另发现 1-ply 教师因对手手牌不可见自身仅 54.3% 胜率，纯模仿路线上限即在此，见 `docs/m3-ppo-baseline.md`**） |
| **M4 AlphaZero** | 策略+价值联合网络，MCTS 200–600 sims，自博弈+蒸馏，league；此阶段评估租卡 | 对 M3 冠军 ≥60%；对**SWB-RL 跨项目对手**（heuristic_search_opponent 1-ply）≥55% | 4–8 周 |
| **M5 真人门槛** | 人类谱微调（需采集）、ELO、留出集；24 张卡收尾确认 | 对公开人类谱/天梯机器人 ≥50%；留出集不退步；无规则漏洞利用 | 持续 |

> M2 教师口径：直接用现成 `enumerateActions`（完整合法动作集）+ `scoreAction`（20 维 VALUE），确定性、可复现、零成本，不引入 LLM。教师的盲区（现存 3 张卡/光环/进化第三条路径）会原样遗传给学生——这是 M2 只求「不退化」、M3 才要求「超过教师」的原因；规则保真收尾是硬前提。（`extraPp` 已不再是盲区：教师会给「透支 PP」按 `VALUE.extraPpDiscount` 折价，只在这一步能立刻凑出一张手牌费用时才启用。）

**总工期：4–6 个月到「显著超过强基线」（M3/M4 早期），6–9 个月到可对标人类 ELO 的证据（M4/M5）。** 这不是乐观值——AlphaZero 类方法在 40 张卡组、5 格场地的游戏上，单卡验证方法论约 1–2 个月，真人强度通常再翻倍。

---

## 3. 必须提前处理的三个坑

1. **规则保真（24 张卡 + 5 机制）**：`extraPp` 必须最先补（后攻方资源失真会教会策略「后手偏弱」）——**已补完**（独立动作 `USE_EXTRA_PP`、可退还、第 6 回合重解锁；schema 因此升到 version 2，旧权重与旧 BC 标签一并作废，好在 M2 尚未开工，代价为零）。其余 24 张按 `text-gaps-blocked.md` §10 的解锁排序补，现存 3 张。**24 张卡中低出现率（卡组权重）的可以推迟**，但不能不补——真人玩家会专盯无效卡。同时修正 `mock-game.js` 头部已过期的「诚实边界」注释。
2. **C 盘只剩 4 GB**：CUDA torch（wheel + cuDNN/cuBLAS 约 4–5 GB）装不下。用 `py -m venv D:\dswork\.venv-cuda` 建环境，`pip install torch --index-url https://download.pytorch.org/whl/cu126` 装进 D 盘 venv。
3. **评估污染**：禁止拿 selfplay 自评（今天 selfplay 3/0 全胜、bench 94% 都是木偶对手）。每个里程碑的验收必须对**外部强基线**（启发式搜索 1-ply、跨项目 SWB-RL 对手、人类谱），并保留跨 seed 留出集。

---

## 4. 预算

| 项 | 估算 |
|---|---|
| 本机（M0–M3 全部） | 0 元（电费） |
| 租 GPU（M4 视情况） | 1,000–2,500 元（A10/4090，300–600 h） |
| 人力 | 1 人 × 4–6 个月（主要是 M1/M3 的工程与调参；M2 已压到 ≤2 周） |
| 数据 | 人类对局谱需额外来源（公开对局录像/自己打），M5 前必须到位 |

---

## 5. 今天就能做的三件事

1. ✅ **建 venv 装 CUDA torch**（D 盘）：2026-10-28 完成，`D:\dswork\.venv-cuda` + torch 2.13.0+cu126，3080 Ti 可用。
2. ⏳ **跑 SWB-RL GPU 基线**：短训已验证（10k 步 72.4 steps/s，见 `env-setup-report.md`）；500k 全量与旧 checkpoint 的 `prepare` 迁移待补跑。
3. ⏳ **写 env 契约清单与 obs schema 初稿**（照抄 `observation-v4.1` 的固定上下文 + 候选表 + mask 思路），与 cardbot 现有 `enumerateActions`/`sideView` 对齐。

> 纪律不变：`smoke.js` 270 项 + 214 个探针是双引擎一致性的护栏，任何 `core/legality.js` 或 `mock-game.js` 的改动都必须全绿才算过。
