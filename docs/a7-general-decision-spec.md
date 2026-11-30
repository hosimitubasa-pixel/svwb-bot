# A7 通用决策规范（卡组无关）

> **定位**：仅沉淀真正卡组无关的两大底层决策模型——**随从交换八原则（T1–T8）**与**威胁度解场模型**——以及 A7 回合末枚举的通用工程纪律。
> **边界**：过牌双档、进化/超进化保值与目标质量、纹章收益与触发、后手额外 PP、突进/1 费保值、连击门槛等依赖节奏型/特定体系的策略，均放在各卡组专有决策文档中。
> **权威代码**：[te-leaf.js](file:///E:/dswork/cardbot/src/decide/te-leaf.js)（威胁度与解场叶项）、[turn-ends.js](file:///E:/dswork/cardbot/src/decide/turn-ends.js)（回合末枚举与去重）、[te-defaults.mjs](file:///E:/dswork/cardbot/tools/train/te-defaults.mjs) + [bench.mjs](file:///E:/dswork/cardbot/tools/train/bench.mjs)（装配口径）。
> **卡组专有映射**：连击妖见 [deck-142-decision-map.md](file:///E:/dswork/cardbot/docs/deck-142-decision-map.md)；土片巫师见 [deck-63-earthrite-decision-map.md](file:///E:/dswork/cardbot/docs/deck-63-earthrite-decision-map.md)。

---

## 一、随从交换八原则（T1–T8）

以下八条原则适用于绝大多数非纯速攻卡组，定义「换不换、先换谁、何时才能打脸」的通用准则（其中 **T5** 的核心是不无视对手场面强行抢血——只有速攻卡组会无视场面强行打脸）：

| # | 原则 | 核心语义 | 当前 A7 落点 | 状态 |
|---|---|---|---|---|
| **T1** | **价值交换** | 用低价值单位/资源换掉敌方高价值单位才算赚；交换比 = 敌方威胁度 ÷ 我方投入成本 | ① `bigLeftW 1` + `unitThreat` | ✅ 已覆盖 |
| **T2** | **白吃优先** | 能无伤/低伤白吃 ≫ 互换；必杀、守护、高攻低血单位的白吃溢价最高 | ——（候选 `freeTradeW`） | ❌ 待补 |
| **T3** | **血线判据** | 是否必解的核心判据是「对手**下回合**最大爆发能否威胁我方血线」，而非场面看起来大不大 | ⑬ `mustClearAtkW 12`（当前用 `敌场攻 × 2 ≥ 我血`） | ⚠️ 偏保守，缺可见直伤估算 |
| **T4** | **解不干净比不解更亏** | 残血怪照样能打满攻击力/触发效果，宁可调整方案也要清完致命威胁，避免半途而废 | ①-b `halfClearW 8` | ✅ 已覆盖 |
| **T5** | **不无视敌方场面强行抢血** | 非速攻卡组只在三个合法窗口打脸：① 本回合可斩杀或压进明确斩杀线；② 敌方场面解不掉或解了明显血亏；③ 竞速对局必须抢血。对手场上有威胁时优先做有利交换与清场 | ① / ①-b / ⑬ 威慑 + 终局斩杀硬夹 `lethal 1000` | ⚠️ 仅覆盖斩杀硬夹与解场压制，缺显式竞速/解不动判据 |
| **T6** | **不卖解场牌** | 突进/疾驰/必杀等功能性解场随从，在无收益时不白白送掉或裸撞 | 由各卡组专有层按具体牌实现（如连击妖 `rushKeepW`） | ✅ 按卡组落地 |
| **T7** | **先手滚雪球、后手用资源换场面** | 先手凭费用领先滚场面优势；后手利用多 1 张手牌、更早进化回合与额外 PP 抹平前期场面差 | 规则层先/后手进化与额外 PP；尚未加显式 `secondSeatTradeW` | ⚠️ 待补显式权重 |
| **T8** | **先解带收益单位** | 带回合末持续效果 / 攻击时触发 / 谢幕曲 / 回血 / 加攻等功能收益的随从 ≫ 同身材白板 | ① `persistMul` / `attackMul` / `lastWordsMul` | ✅ 已覆盖 |

> **说明**：此前文档曾单列「斩杀与进化前不抢血（`facePreEvoMul = 0`）」，现已移除——其本意只是 **T5「不无视对方场面强行抢血」**，并不应写成一刀切的「进化前禁止打脸」（当敌方空场或场面无威胁时，合法打脸蹭血并不违规）。

---

## 二、威胁度解场模型

A7 采用 **回合内动作树全枚举 → 回合末局面打分 → 反推首步**，在基础价值 `Φ(s) + λV(s) - threatWeight · opponentSwing(s)` 之上叠加威胁度解场模型，且**终局硬夹（`|baseFn(s)| >= lethal`，默认 `1000`）高于一切**（本回合能直接斩杀时直接取胜，跳过全部解场修正）。

### 2.1 单体威胁度公式 `unitThreat(u)`

$$\text{threat}(u) = (\text{atk} + 0.5 \cdot \text{hp}) \times M_{\text{persist}} \times M_{\text{super}} \times M_{\text{immune}} \times M_{\text{scary}} \times M_{\text{trash}} + \max(0,\; \text{atk} - 5) \cdot 1$$

| 因子 | 代码键 | 默认值 | 含义与设计意图 |
|---|---|---|---|
| 门槛过滤 | `minThreat` | `6` | 低于 6（约 4/4 白板以下）的杂鱼不进入单怪威胁罚分，防过度交解牌 |
| 回合末持续效果 | `persistMul` | `3.0` | 如 `冰界鹿王` 等每回合末持续产出收益/扫场的随从（被沉默时失效） |
| 攻击时触发 | `attackMul` | `1.5` | 带 `onAttack` 效果的单位 |
| 谢幕曲 | `lastWordsMul` | `1.2` | 带 `lastWords` 效果的单位 |
| 已超进化 | `superMul` | `1.5` | 超进化大怪威胁度显著高于同身材普通怪 |
| 双免（解不掉） | `immuneMul` | `0.3` | 同时具备「免伤 + 免破坏」时大幅折价，避免本回合根本解不掉却强逼 AI 乱交牌 |
| 威胁异能 | `scaryMul` | `1.5` | 毁灭 / 必杀 / 剧毒 / 吸血 / 守护 / 疾驰 / 突进 |
| 1 攻杂鱼折扣 | `trashMul` | `0.35` | 1 攻且无威胁异能的单位压低威胁，允许留场 |
| 高攻加性尾巴 | `highAtkFrom` / `highAtkW` | `5` / `1` | 超过 5 攻的每点攻击力额外 +1 威胁（同总身材优先解高攻） |

### 2.2 威胁度解场三叶项

| # | 决策 | 判据与语义 | 默认权重 | 说明与边界 |
|---|---|---|---|---|
| **①** | **按威胁度解场** | 回合末敌方存活单位按 `unitThreat` 加权求和，仅 `threat >= minThreat` 计入罚分 | `bigLeftW 1`、`minThreat 6` | 按总威胁量连续计价（两只 4/4 共 12 ＜ 一只 8/8 的 15） |
| **①-b** | **解一半加罚** | 回合起点有 `N > 0` 个达标威胁，回合末残存 `1..N-1` 个 ⇒ 追加定额罚 | `halfClearW 8` | 落地 T4：全清（0）或确实解不动（≥N）不追加，只罚半途而废 |
| **⑬** | **没斩杀必清致命场** | 非斩杀局面且 `foeBoardAtk × mustClearHpMul >= myHp` ⇒ 按残留敌方**总场攻**罚 | `mustClearAtkW 12`、`mustClearHpMul 2` | 补 ① 盲区：防止 4/2 + 2/2 + 1/1 这种单体均 `< minThreat` 但合攻致命的小怪群被放过 |

### 2.3 通用待补候选（尚未实装）

1. **`freeTradeW`（对应 T2 白吃优先）**：本回合阵亡交换中「敌方阵亡威胁度之和 > 我方阵亡威胁度之和」按差额给奖。
2. **`nextBurstHpMul`（对应 T3 血线判据）**：把 ⑬ 的 `敌场攻 × 2 ≥ 我血` 升级为「敌方场攻 + 可见直伤/疾驰 ≥ 我血」。
3. **`secondSeatTradeW`（对应 T7 后手换场）**：后手进化回合前适度提高交换与场面权重（需 8 seed 全量验证）。

---

## 三、A7 通用搜索与工程纪律

1. **搜索默认口径（`TE_OPTS_DEFAULTS`）**：`nodeCap: 20000`、`perFirstCap: 600`、`maxMoves: 20`、`dedupe: 1`、`prune: 0`、`threatWeight: 1.0`；超预算（`exact: false`）一律回退 A4，不提交截断残树动作。
2. **去重键 `hashState` 完备性**：必须读取真实字段 `epRemaining` / `sepRemaining`，并包含 `superEvolved`、`evolvedThisTurn`、`extraPp.uses`、`deckCount`、活跃 `emblems`，以及路径相关计数（如连击门槛 `gateFire`）。
3. **步进重规划与 `root` 双装配点同步**：每步动作后重搜；任何依赖决策起点状态的叶项必须通过 `root` getter 注入，且 **`tools/train/te-defaults.mjs` 与 `tools/train/bench.mjs` 必须同步维护**，不得用回合末状态反推「之前有没有做对」。
4. **验收纪律**：交叉对战统一开 `--seat-split 1`；改默认口径必过 `node tools/train/tmp_teleaf.mjs` 与 `node test/smoke.js`。
