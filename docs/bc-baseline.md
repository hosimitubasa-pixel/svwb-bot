# M2 BC 基线报告

学生网的目的是把「现成的 `decide/heuristic.js` 教师」蒸馏成一个可微的策略，
给 M3 的 PPO 一个不退化（不是随机乱打）的起点。这里记录数据、训练、验收
的完整口径与实测数字。

## 1. 验收口径：一致率，不是胜率

M2 的三条验收线用的是 **action-agreement rate**（学生 argmax 与教师在同一
状态下的选择是否相同），不是对局胜率。理由：

- 计划里写明 M2 只求「不退化」、M3 才要求「超过教师」（见 `rl-human-level-plan.md`
  L48）。若 BC 学生的胜率就已达到教师的 70%，M3「对搜索版教师 ≥60%」就失去意义。
- 三条线的数值结构（同款 70% > 搜索版 55%）天然对应「越强的教师越难模仿」，
  只有在一致率口径下才说得通。
- 胜率仍测，仅作参考，见第 5 节。

## 2. 数据

生成器 `tools/bc-gen.mjs`（教师 = `scoreCandidates(state, ruleset, mode)`）：

```
node tools/bc-gen.mjs --games 100000 --out E:/bc/m2_100k.bcx
```

- 行为策略推进对局（保证状态多样性）：70% argmax + 20% 温度 2.0 采样 + 10% ε-随机。
- **标签永远是教师 argmax**，探索只影响走到哪些状态，不会污染目标。
- 候选顺序用 `enumerateActions` 原序（不是 `buildCandidates` 的分数排序，
  否则标签恒为 0）。
- 主循环 seed 与对局 seed 分离：`seed = args.seed * 1000003 + gi * 7919`。

实测（10 万局）：

| 项 | 值 |
|---|---|
| 局数 / 步数 | 100,000 局 / 4,421,906 步 |
| 文件 | `E:/bc/m2_100k.bcx` 5,782.5 MB（1,371 B/步） |
| 均候选 | 6.06（中位 5，最大 53；`CAND_SLOTS=64` 从未截断） |
| 胜/负/平（我方=教师） | 32,826 / 66,507 / 667 |
| 非法动作 / 截断 | 0 / 0 |
| 生成耗时 | 13.9 ms/局 → 10 万局约 23 分钟 |

格式 `BCX1` v1：44 B 头 + 每局 16 B（`seed, seatFirst, winner, turns, nSteps, deckIdx`）
+ 每步 `u16 n, u16 label, f16[OBS_DIM] state, f16[n*CAND_DIM] cand`。
`--with-scores` 写 v2（步尾多 `f16[n]` 教师分数），**训练不读**，只用于 tie 感知评估。

## 3. 训练

`tools/train/bc_train.py`：按候选数 `n` 分桶（每桶连续存），逐 epoch 打散。
网络 `tools/train/env_client.py: build_net`：状态 MLP(532→512→256) + 每候选
MLP(25→128)，logit = 状态向量与候选向量的点积；**457,217 参数**。

```
python tools/train/bc_train.py --src E:/bc/m2_100k.bcx --cache E:/bc/cache_100k \
       --out E:/bc/bc_100k.pt --epochs 10 --batch 2048 --lr 8e-4
```

- 分桶 53 个（n=1 有 683,306 train / 13,945 val，n=53 只有 1 步）。
- 占位 10.5%（n=1 步 15.5%）——单候选步的标签白送，所以单独报「多候选(≥2)」。
- 每 epoch 14 秒（442 万步 ≈ 2,159 次更新）。`train_acc / val_acc`：
  ep1 0.665/0.624 → ep5 0.802/0.743 → ep10 0.814/**0.810**，10 个 epoch 仍未饱和。
- 注意 `val_acc` 是**同一批生成运行**的随机留出切片，轨迹与训练集同源，
  不能替代「换 seed」验收。

## 4. 验收结果

评估器 `tools/train/bc_eval.py --ckpt ... --data ...`：

| 口径 | 主数据集（seed 777, 2000 局 / 88,999 步） | 搜索版教师（seed 778, 400 局 / 17,592 步） | 线 |
|---|---|---|---|
| **全部步一致率** | **0.8132** | **0.7845** | ≥0.70 / ≥0.55 |
| 多候选(≥2) | 0.7779 | 0.7408 | — |
| 先手 | 0.8175 | 0.7891 | 不塌 |
| 后手 | 0.8092 | 0.7803 | 不塌 |
| 逐卡组最弱 / 最强 | 0.7754 / 0.8446 | 0.7431 / 0.8276 | 不塌 |
| tie 感知（宽容） | 0.8248 | 0.7960 | — |

- 与训练集的 0.8142（train_acc）几乎相同 → 没有过拟合，泛化到新 seed 无损耗。
- 后手比先手低 0.8–0.9pp，逐卡组最弱（0.775/0.743）仍高于对应验收线 → 三条线全部达成。
- 对照组：5,000 局数据训练出的学生只有 0.6606 / 0.5965（多候选），说明
  验收线主要靠**数据量**拿到，不是靠网络容量。

## 5. tie 感知口径（为什么 70% 之外还要看它）

实测教师在自己走出的多候选步里，**23.4% 的步 top1 与 top2 同分**（60 局 / 1,203 步；
分差分位 p10 0.00、p25 0.10、中位 0.90）。同分步上学生选了另一个同分候选，
动作完全等价却算「不一致」。所以另算一个宽容口径：学生所选候选的教师分数
≥ 该步最高分（留 f16 量化余量）。宽容口径比严格口径高 1.0–1.2pp，
说明学生的错误主要发生在**教师确实区分开**的步上，不是同分抖动。

## 6. 胜率（辅助，不作验收）

`bc_eval.py --games 60 --k 8`，mirror 卡组、两座位各一批、argmax：

| 对手 | 先手 | 后手 | 平均 |
|---|---|---|---|
| 教师 heuristic | 18.3% | 26.7% | **22.5%** |
| 教师 search | 25.0% | 28.3% | **26.7%** |

即：学生能复刻教师 81% 的决策，却只能拿到对教师 22% 的胜率。原因是纯 BC 的
已知短板——argmax 策略没有探索与前瞻，教师那 19% 的分歧恰好集中在影响
胜负的回合；M2 不要求跨过这条线，这正是 M3 用 PPO 要解决的事。

## 7. 复现

```powershell
# 数据（约 23 分钟，5.8 GB，落在 E: 盘）
node tools/bc-gen.mjs --games 100000 --out E:/bc/m2_100k.bcx

# 训练（约 3 分钟 & 写 6 GB 缓存）
& 'D:\dswork\.venv-cuda\Scripts\python.exe' tools/train/bc_train.py `
    --src E:/bc/m2_100k.bcx --cache E:/bc/cache_100k --out E:/bc/bc_100k.pt `
    --epochs 10 --batch 2048 --lr 8e-4

# 换 seed 验收集（带分数段，供 tie 口径）
node tools/bc-gen.mjs --games 2000 --seed 777 --with-scores --out E:/bc/heldout_2k.bcx
node tools/bc-gen.mjs --games 400 --seed 778 --teacher search --with-scores --out E:/bc/heldout_search.bcx

# 一致率 / 逐卡组 / 座位
& 'D:\dswork\.venv-cuda\Scripts\python.exe' tools/train/bc_eval.py --ckpt E:/bc/bc_100k.pt --data E:/bc/heldout_2k.bcx

# 胜率（辅助）
& 'D:\dswork\.venv-cuda\Scripts\python.exe' tools/train/bc_eval.py --ckpt E:/bc/bc_100k.pt --games 60 --k 8 --opponent heuristic
```

## 8. 已知限制与 M3 衔接

- **候选顺序已核对一致**：BC 与 `src/train/vec_env.js` 都用 `enumerateActions` 的
  原序（`buildCandidates` 的分数排序只服务人类 UI / 搜索路径），网络结构同为
  `build_net` 的 457,217 参数，因此 BC 权重可以按 `state_dict` 直接热启动 PPO。
- 教师的盲区（3 张未实装卡、光环、进化第三条路径）原样遗传给学生。
- `--with-scores`（v2 格式）只给评估用；训练用 v1 数据即可，读取端按 `version` 分支。
- 数据/缓存放 E: 盘（单份 5.8 GB + 6 GB 缓存），换目录要同步改 `--out/--cache`。
