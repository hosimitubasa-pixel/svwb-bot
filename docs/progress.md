# 工作进度交接（当前状态）

> 更新时间：2026-11-30，基于工作区实测状态。
> **注意**：连击妖（deck 142）与 A7+V 调优细节请看根目录 `STATUS.md` 与 `docs/a7-general-decision-spec.md`；实机自动化联调请看 `docs/live-automation-handoff.md` 与 `docs/live-error-decision-set.md`；第 10 弹卡组清单请看 `docs/meta-decks-index.md`。

## 1. 一句话状态

双规则引擎（`src/core/*` + `src/adapter/mock-game.js`）+ SVWB 第 10 弹全卡库（**982 卡**）+ 卡组先验库（**157 套**）+ A7 回合末枚举决策引擎 + 多卡组 Pairwise V 表 + 实机视觉自动对战采集闭环均已落地。
- `node test/smoke.js`：**288 通过 / 3 失败**（3 项为已知引擎保真缺口）；
- `node tools/train/tmp_teleaf.mjs`：**236 通过 / 0 失败**（A7 叶值与卡组专有规则单测）；
- `node logs/_audit_text_gaps.mjs`：`effects` 时点缺口已从早期的 43 → 24 → 15 降到 **12**（4 入场曲 + 7 进化时 + 1 启动；详见 `docs/text-gaps.md` 与 `docs/text-gaps-blocked.md`）。

## 2. 项目规模（2026-11-30 实测）

| 项 | 值 |
|---|---|
| `src/` | **51** 个 `.js` 文件（含 `core/` 17、`decide/` 14、`adapter/` 4、`knowledge/` 5、`memory/` 4、`train/` 3、`loop/` 2、`observe/` 1、`llm/` 1） |
| `test/` | 冒烟测试 `smoke.js`（291 项）及各机制专项评测脚本 |
| `docs/` | 规范、决策映射、卡组索引、实机交接与错误决策集（见 `docs/README.md`） |
| `data/` | `sv-cards.json`（**982 卡**）+ `rulesets/svwb.json` + `decks/`（**157 套**，`0..156`）+ `emblems.json` + 各卡组 `phi-learned-*.json` |
| `tools/` | `live_host/`（实机抓屏/OCR/鼠键手柄自动化）、`train/`（`bench.mjs` / `tmp_teleaf.mjs` / `live_feedback_fork.mjs` 等）、`wb/`（数据管线） |
| `logs/` | `auto_play/`（自动打牌运行日志与截图）、`collect/{matches,diff}/`（实机对局采集与差分）、`_probe_*` 与 `_audit_*` 回归资产 |

## 3. 核心模块分布

| 模块 | 职责 |
|---|---|
| `src/adapter/mock-game.js` | 多回合离线真对局模拟（双规则解释器之一） |
| `src/adapter/svwb-live.js` | SVWB 实机视觉适配器 + Shadow Sim Diff + 分局录盘 |
| `src/core/damage.js` / `effects.js` / `legality.js` / `dynamic.js` | 伤害结算、op 展开、合法动作枚举与浅模拟、动态费用/计数器 |
| `src/decide/turn-ends.js` / `te-leaf.js` | A7 回合末动作树全枚举与威胁度/卡组专有叶项 |
| `src/decide/rollout.js` / `heuristic.js` / `phi-vector.js` / `phi-learned.js` / `deploy.js` | A4/rollout、32 维 Φ 特征、Pairwise V 表加载与部署 |

## 4. 当前 effects 覆盖缺口：12（由 `node logs/_audit_text_gaps.mjs --write` 生成）

| 时点 | 卡面有此词 | effects 键 | 缺口 |
|---|---|---|---|
| 入场曲 | 482 | `onPlay` | **4** |
| 谢幕曲 | 89 | `lastWords` | **0** |
| 进化时 | 199 | `onEvolve` | **7** |
| 超进化时 | 105 | `onSuperEvolve` | **0** |
| 攻击时 | 16 | `onAttack` | **0** |
| 交战时 | 5 | `onClash` | **0** |
| 启动 | 42 | `activate` | **1** |
| 合计 | | | **12** |

（其余 `docs/text-gaps-blocked.md` 记录这 12 张的边界/暂缓分类与反向 4 条。）

> **历史过程（2026-10-27 留存，供追溯）**：
> 初版 43 → 修判据 40 → B1 32 → B2 25 → G1 24 → 苍穹六龙 15 → 第10弹补齐后 **12**。
> 判据三段（段首匹配、`费用N` 前缀、`PLAIN_HEADS` 无括号写法）均仍在 `logs/_audit_text_gaps.mjs` 中生效。

## 5. 每批补卡的标准流程（照抄，别省步骤）

1. **备份** `data/cards/sv-cards.json.bak-<batch>-<UTC 时间戳>`。
2. **只追加、不覆盖**：新键追加在原有键之后（如 onPlay 追加在原 onSuperEvolve 之后），原键逐字节不动。
3. **全字段 diff**（参考 `logs/_tmp_onplay_c6d_diff.mjs`）：卡数不变、唯一差异卡恰为目标卡、其它字段逐字未变、无 CR / BOM。
4. **探针** `logs/_probe_*.mjs`：正例 / 反例 / 沉默面 / 边界值（0、负数、`'x'`、`null`、缺省）。
   **正例过不算完**——必须至少有一条只有「数据真的生效」才会过的反例（B2 的 `10633110` 就是靠反例才发现 `buff.where` 在展开层被吞掉）。
5. **回归**：`node test/smoke.js`（270 项）+ `node logs/_sweep.mjs`（214 项）+ 重新生成 `docs/text-gaps.md`。
   补卡会让「干净素材」变少，所以 `_probe_c2_evolve.mjs` 的常量（当前 163 / 17 / 121）与少数探针的素材查找需要同步——sweep 红的时候先怀疑这个，再怀疑卡库。

## 6. 下一步

- 按 `docs/text-gaps.md` 明细看 **12 个剩余缺口**：`onEvolve` **7** 张、`onPlay` **4** 张、`activate` **1** 张。
- **这 12 张的边界/暂缓分类见 `docs/text-gaps-blocked.md`**：4 张边界、8 张旧包暂缓。
  原则不变：**宁漏算不虚高**。
- **实机联调与训练主线**：当前主要迭代已转向 A7+V 决策调优（`STATUS.md` / `docs/a7-general-decision-spec.md`）与实机视觉自动化采集中暴露的错误决策修复（`docs/live-error-decision-set.md`）。

## 7. 不可违反的纪律

- `core/` 不 import `knowledge/`，规则集 `ruleset` 靠**参数注入**。
- 不认识的 target **跳过而不是猜**——漏结算只是低估强度，猜错会让斩杀虚高。
- 随机数走 `ctx.rng`（LCG），不用 `Math.random`，否则同 seed 回放会分叉。
- 探针必须覆盖「静默失败面」（词表外值、缺字段、类型不对），否则数据写错也不会报错。
- 数据里 `where` 的**限定词**（`name` / `tribe` / `nameIncludes` / `damaged` / `maxAttack`…）只有在**每一层都搬运**时才生效：
  卡库 → `expandEffects` → `filterPool`。任何一层漏搬都是静默失效（正例照过，反例才露）。
  当前已核对过的三个搬运点：`grant`（L1390）、`destroy`/`vanish`（L1423）、`buff`（L1313 附近）。

## 8. 常用命令

```bash
node test/smoke.js                      # 主回归（288/3，3 项为已知保真缺口）
node tools/train/tmp_teleaf.mjs         # A7 叶值与专有规则单测（236/0）
node logs/_audit_text_gaps.mjs --write  # 重新生成 docs/text-gaps.md
node logs/_sweep.mjs                    # 扫全库回归探针
node src/loop/game-loop.js --dry        # 试跑决策链
```

## 9. 已知坑

- 规则解释器有**两套**（`core/legality.js` 浅模拟 vs `adapter/mock-game.js` 真对局），改一套要对照另一套。
- `mock-game.js` 只认入场曲效果；进化 / 启动等在真对局里仍无效果（见文件头「诚实边界」）。
- **浅模拟看不到牌库内容**（`legality.js` 开头说明，`project` 只透出 `deckCount`），所以 `draw` 在浅模拟里只被
  `simulateDrawCounts` 拿去算数量，**不会真往手里塞牌**。凡是结算结果依赖抽牌/牌库内容的卡（如 `10854110`
  的【模式】二选一），浅模拟验不了，探针里显式记为**跳过**而不是通过，覆盖交给真引擎。
- `modes`（【模式】二选一）在 `expandEffects` 里只展开**第一个**模式，不会保留 `modes` 这个名字，也不会两个都算。
  探针断言要按「模式成员之一」写。
- **探针里手牌实体的 `type` 必须是 `'follower'`，不是 `'minion'`。** `legality.js` L709 判的是
  `asCard.type === 'follower'`，写成 `'minion'` 时**不报错、不拒绝、`ok`/`note` 全是 `undefined`，但 PP 照扣、牌照删**，
  随从永远进不了 `me.board`。这个坑曾让 `10313110` 的探针「场上出现 2 个 → 0」查了半天。
  根因是卡库用 `type:'minion'`，引擎内部词表是 `follower`（`tohand.js` L21 有映射表，`matchWhere` 只认引擎词）。
- **`selfCopy` 的产物拿不到 `entrant` 身份。** `entrant` 指向「打出去的那张本体」（`damage.js` L1024–1027 读 `opts.entrant`），
  而 `selfCopy` 的落点在 `summon.js` L74–91，**全程不改写 `opts.entrant`** ⇒ `selfCopy + buff{to:'entrant'}` 改不到复制体。
  需要「复制体再变形」的卡只能把身材写成常数（`10313110` 就是这么处理的，「复制当前身材」的语义丢失）。
- 数据里卡牌 `type` 用的是**卡库词表**（`minion` / `spell` / `amulet`），而 `core/tohand.js` 的 `matchWhere` 比的是
  **引擎词表**（`follower` / `spell` / `amulet`）。所以 `transformHand` / `draw` 的 `where.type` 写 `minion` 会**静默筛空**，
  要筛随从请改用 `where.tribe`。
- `logs/` 下大量 `_tmp_*` / `tmp*` 过程产物已做过清理（2026-11-30）；`_probe_*` 与 `_audit_*` 是回归资产，别删。
