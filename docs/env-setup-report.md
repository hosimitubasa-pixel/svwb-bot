# 训练环境验收报告（M0，2026-10-28）

结论：**GPU 训练栈已搭好并验证通过**——CUDA torch 装进 D 盘 venv，3080 Ti 可用，SWB-RL PPO 在 GPU 上跑通 10k 步基线（72.4 steps/s）。引擎缺口（24 张卡、`extraPp`）按用户指示**跳过**，不影响本报告结论。

## 1. 环境

| 项 | 值 |
|---|---|
| venv | `D:\dswork\.venv-cuda`（3.96 GB；D 盘剩余 45.8 GB） |
| Python | 3.11.9（`py -m venv --system-site-packages`，继承系统 site-packages） |
| torch | **2.13.0+cu126**（`torch.version.cuda == "12.6"`） |
| GPU | NVIDIA GeForce RTX 3080 Ti，12.0 GiB，sm_86 |
| 系统 Python | 仍是 `2.13.0+cpu`（训练不要用系统 python） |

安装命令（可复现）：

```powershell
py -m venv D:\dswork\.venv-cuda --system-site-packages
D:\dswork\.venv-cuda\Scripts\python.exe -m pip install "torch==2.13.0+cu126" `
  --index-url https://download.pytorch.org/whl/cu126 `
  --extra-index-url https://pypi.org/simple --no-cache-dir
```

注意：cu128 索引没有 2.13.0 匹配，用 cu126；`swb-rl` pyproject 的 `train` extra 锁 `torch>=2.6,<2.14`，2.13.0 是正确上界，不要让 pip 升到 2.14+。

## 2. 验证

- `torch.cuda.is_available() == True`，device_count=1
- 2048×2048 matmul ×20：71.5 ms（3.58 ms/op）
- 依赖继承正常（numpy / gymnasium / pettingzoo 来自系统 site-packages）

## 3. PPO GPU 训练基线（observation v4.1，official match setup，data/cards.sqlite3）

| 配置 | 步数 | 局数 | steps/s | 结果 |
|---|---|---|---|---|
| w1（smoke） | 2,048 | 31 | 72.28 | exit 0 |
| w1（10k 基线） | 10,240 | 141 | **72.36** | exit 0 |
| w2（5k） | 5,337 | 68 | 69.13 | exit 0（无提升） |
| w4（5k） | — | — | 单次 update 505 s | 不可用，kill |

- w4 必须先加 `--opponent-current-weight 1.0 --opponent-random-weight 0 --opponent-fixed-weight 0` 才允许启动；即便启动，Windows 上 4 个 rollout worker 的 update 会异常膨胀（backward 443 s / 单次 update 505 s），暂不采用，**用 w1**。
- collect ≈ 6 s / 512 步 vs update ≈ 1–2 s：瓶颈在 rollout（CPU 侧），GPU 空闲（utilization ~10%）——与「env 语言不是瓶颈、瓶颈在采样」的判断一致。
- 500k 步估算：500,000 / 72.4 ≈ **1.9 小时**（w1，单机），可后台跑。

## 4. 产出物（新增文件）

- checkpoint：`data/checkpoints/ppo_smoke_cuda.pt`、`ppo_10k_cuda.pt`、`ppo_5k_cuda_w2.pt`（各 ~65.8 MB）
- metrics：`data/reports/ppo_smoke_cuda.json`、`ppo_10k_cuda.json`、`ppo_5k_cuda_w2.json`
- 日志：`logs/_cuda_torch_install.log`、`logs/_train_ppo_cuda_smoke.log`、`logs/_train_ppo_cuda_10k.log`、`logs/_train_ppo_cuda_5k_w2.log`、`logs/_train_ppo_cuda_5k_w4.log`

## 5. 未做（按用户指示跳过）

- 24 张卡解锁、`mock-game.js` 过期注释（引擎缺口，M1 再补）
  - 其中 **`extraPp` 已于 2026-02 补齐**（独立动作 `USE_EXTRA_PP`，见 `docs/swb-rl-findings.md` §1.1）。它改了 `ACTION_TYPES` 与候选维数，`schema.json` 已升到 version 2 —— 本报告里 M3 短训的网络形状随之作废、旧权重不可复用，但吞吐结论（6,584 steps/s）不受影响。
- SWB-RL `prepare_checkpoint` 版本迁移（旧冻结 checkpoint 与 76 卡规则不兼容；本次验证从头短训，不受影响）
- 500k 全量基线（短训已证明训练栈；需要时后台补跑）

## 6. 后续入口

```powershell
# 训练（GPU，单 worker 推荐）
D:\dswork\.venv-cuda\Scripts\python.exe -m scripts.train_ppo `
  --device cuda --observation-version v4.1 --total-agent-steps 500000 `
  --checkpoint data/checkpoints/ppo_500k_cuda.pt --metrics-output data/reports/ppo_500k_cuda.json
```
工作目录：`E:\dswork\cardbot\data\cards\raw\swb-rl\src`
