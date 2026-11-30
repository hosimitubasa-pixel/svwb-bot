# PPO 端到端吞吐（M3 验收项之一）

目标：`docs/rl-human-level-plan.md` M3 —— **端到端 ≥5,000 步/s（含前向）**。
本文只谈吞吐，不谈胜率。胜率口径见文末「这份数据不能证明什么」。

## 现状

| 配置 | 步/秒 | 其中更新占比 |
|---|---|---|
| K=64, rollout=32, mb=512, epochs=4 | 3,183 | 44% |
| K=64, mb=1024, epochs=4 | 3,875 | 41% |
| K=128, mb=2048, epochs=3 | 5,221 | 33% |
| K=256, mb=2048, epochs=3（**默认**） | **6,584** | 33% |
| K=512, mb=4096, epochs=3 | 6,868 | 25% |
| K=1024, mb=8192, epochs=3 | 6,422 | 24% |
| K=2048, mb=16384, epochs=3 | **7,000** | 16% |

对照基线：SWB-RL 原版 Python PPO **72.4 步/s**（串行环境，无 JS env 池）。

## 天花板在哪

`tools/train/bench_e2e.py --k 256 --policy net`：

```
步/秒                     12503
前向+采样                  11.4%  9.10 us/步
往返+环境                  88.5%  70.75 us/步
```

纯 env + IPC + 前向是 **12.5k 步/s**，其中前向几乎免费（9 µs/步，K=256 时一批
256 个候选打分被摊到每步）。剩下 70 µs/步全在 **cardbot 的 JS 侧推进 + IPC 往返**。
所以 12.5k 是这套架构当前的上限，PPO 的 backward 把它拉到 6.5k–7k。

要继续往上只有一个方向：**优化 `src/core` 的单步推进成本**（70 µs/步），
或者上多 worker 进程池（K 再大也绕不开单线程 JS）。加 GPU、缩网络都无效——
前向已经是噪音。

## 为什么 K 越大越快，但不宜无限放大

K 增大摊薄的是每轮的固定开销（IPC 往返、kernel launch、更新启动）。但每轮
rollout 样本数 = K × rollout，minibatch 太大会让每次更新的**参数更新步数**变少
（K=2048、mb=16384 时每个 epoch 只有 2 次 backward），样本效率下降、学习变慢。
K=256 + mb=2048 是吞吐与更新次数的折中，也是默认值。

## 这一轮改了什么

1. **读缓冲复用**（`env_client.py`）：`_read_exact` 改用 `readinto` 写进预分配的
   `bytearray`，不再每帧新建再 `bytes(buf)` 全量拷一遍。副作用是 `np.frombuffer`
   拿到的不再是只读数组，`torch.from_numpy` 的「非可写张量」警告一并消失。
2. **采样搬回 CPU**（`ppo_train.py: cpu_act`）：K=64 时 GPU 上的
   `log_softmax→exp→multinomial→gather` 是四五个 kernel launch，每个约 5 µs，
   比 64×64 的逆 CDF 贵得多。GPU 只做大矩阵乘。
3. **minibatch 512 → 2048、epochs 4 → 3**：小 minibatch 在 3080 Ti 上跑不出
   算力，47% 的时间花在更新里。

### 途中踩到的两个坑（都已修，都值得记住）

- **logp 不能从截断后的概率反推**。`log(max(p, 1e-30))` 在策略给出极小概率时
  返回 −69，而训练侧 `masked_log_softmax` 给的是有限值，ratio 直接 `exp(有限−(−69))`
  → `kl=+inf`、`clip=0.78`。必须在两边都用 log_softmax 算 logp。
- **读缓冲复用会让帧变成别名**。`frame = cli.cur` 的 ndarray 指向 `self._payload`，
  `cli.step()` 的下一次 `_recv` **原地覆盖**它。原来「先 step 再落库」的写法因此
  把 s_{t+1} 的数据配上了 s_t 的 logp —— 不崩、不报错，只是 ratio 整体漂移、
  训练学不动。现在拆成 `add_obs()`（step 前，带拷贝）和 `add_outcome()`（step 后）。

## 这份数据不能证明什么

训练对手是 `mock-game.js` 内置的 `chooseOpponentAction` 脚本 AI。400k 步
（K=256）后哨兵评估对它是 90.1% → 91.5%，但**这个数字不是 M3 的验收证据**：

- 对手是**训练时同款**脚本，不是 M3 要求的「启发式 1-ply 搜索」；
- 种子取自 `900001` 段，只用来判断「有没有崩」，不是留出集性能声明；
- 90% 的起点说明这个对手太弱，区分不出「学会了」和「没退化」。

M3 的 ≥60% 必须在外部对手池天梯上测，最好接 SWB-RL 的
`heuristic_search_opponent`。在那之前，本文的成绩只能算「吞吐达标」。
