# SVWB 实机自动打牌与对局日志采集 — 交接与开发文档

> **用途**：供新会话（建议在交互式桌面终端使用 `agy` CLI 或配合桌面伴侣）独立推进 **实机全自动对战、界面状态机联调、以及对局 Log / 差分采集**。  
> **分工边界**：
> - **本流（实机自动化 & 数据采集）**：负责 `tools/live_host/*`、`src/adapter/svwb-live.js`、抓屏识别、全自动开局/换牌/出牌/攻击/进化/启动/结算续局，以及把自动打牌运行日志写入 `logs/auto_play/`、把真实对局快照与异常差分写入 `logs/collect/matches/` 与 `logs/collect/diff/`。
> - **主会话（引擎 & 训练）**：负责 `src/core/*`、`src/decide/*`、卡牌效果修 Bug、构筑优化与 Pairwise V 表训练。两条线通过 `logs/collect/matches/*.jsonl` 和 `logs/collect/diff/*.jsonl` 解耦对接，**本流不要随意修改 `src/core/*` 或 `src/decide/*` 的核心规则与评分逻辑**。

---

## 1. 本机运行环境与客户端实测配置

### 1.1 工具链与依赖（均已就绪）
- **项目根目录**：`E:\dswork\cardbot`
- **Python 解释器**：`E:\dswork\cardbot\.tools\python\python.exe`
  - 已安装依赖：`mss`、`opencv-python`、`onnxruntime`、`rapidocr_onnxruntime`、`pyyaml`、`Pillow`
- **Node.js**：v24+（ESM 模块）
- **虚拟手柄驱动**：本机已安装 `ViGEmBus`，官方签名 x64 DLL 已提取至 `tools/live_host/bin/ViGEmClient.dll`（纯 `ctypes` 零依赖直连已验证通过）。
- **默认推荐卡组与已上线专属 V 表**：
  - `--deck-index 156`（`zzzz-meta-巫师-拉拉土4.json`，100% 第 10 弹指定轮换合法，当前最新实机主力），自动加载专属 V 表 `data/phi-learned-d156-pw.json`；`153`（拉拉土3，加载 `data/phi-learned-d153-pw.json`，根目录 `.bat` 默认仍为 `153`）。
  - 其他已上线专属 V 表卡组：`155`（愚者增幅4）、`152`（连击妖终极4）、`151`、`129`、`145`、`63`。

### 1.2 游戏窗口实测规格
- **窗口标题**：`MuMu模拟器x影之诗高清版`
- **客户区物理像素（Per-Monitor DPI Aware V2）**：`2482 × 1304`（`aspect = 1.903`）
- **UI 锚点规律**：Unity Canvas Scaler（Match Height），左/中/右三锚点以客户区高度 `H` 为单位归一化，兼容 2K/4K 与 16:9 / 19:10 比例。

### 1.3 游戏内实测键鼠/手柄黄金设置（**核心依赖，请勿随意改动**）
已在游戏内实测确认的「设置 → 操作 → 对战」配置：

| 游戏功能 | 鼠标/键盘后端（`--backend mouse`，**默认推荐**） | 虚拟手柄后端（`--backend gamepad`） |
| :--- | :--- | :--- |
| **使用卡牌** | **单击右键**（移到手牌中心直接右键，无需拖拽） | `X`（左摇杆移光标悬停） |
| **进化 / 启动护符** | **单击右键**（移到己方随从/护符直接右键） | `X` |
| **选择（攻击 / 目标 / 模式 / 按钮）** | **单击左键**（已设为纯单击，**不要拖拽**） | `A` |
| **显示卡牌信息窗口** | 单击左键 / 悬停 | 悬停自动弹出左上详情框 |
| **额外能量点（后手）** | 点击右侧橙色 `能量点+1`（或 `F`） | `Y` |
| **结束回合 / 换牌决定** | 点击右侧蓝色圆球（或 `Space`） | `RT` |
| **对战记录** | `Tab` | `BACK (View)` |
| **展开/收起手牌** | 鼠标悬停手牌区自动展开 | `LB` |

> **实测结论**：`--backend mouse`（Win32 `SendInput` 拟人贝塞尔曲线 + 右键出牌/进化/启动 + 左键单击选目标与攻击）最稳定、零误触，已设为默认后端；`--backend gamepad`（ViGEmBus + 蓝宝石光标模板伺服）作为无鼠键备选保留。

---

## 2. 已有代码文件清单与职责

| 文件路径 | 职责说明 |
| :--- | :--- |
| `tools/live_host/window_capture.py` | Per-Monitor DPI Aware V2 抓屏（`mss`）、窗口搜索前置（`AttachThreadInput`）、Unity 三锚点 ROI 定义（含收起态/展开态手牌细条、双红盾、`my_counts`、战场槽位等）。 |
| `tools/live_host/card_matcher.py` | 基于 `data/cards/sv-cards.json`（982 张卡，优先匹配我方卡组 40 张 `prefer_deck_ids`）的 OCR 卡名模糊对齐，已修复读取 `life` 字段。 |
| `tools/live_host/state_reader.py` | RapidOCR（`use_cls=False`, 4 线程原分辨率紧凑拼图）+ 像素特征融合解析器。支持 5 种页面状态（`lobby` / `loading` / `mulligan` / `battle` / `result`）、收起/展开双态手牌与实时减费、双方 HP/PP/EP/SEP/手库墓、战场随从（攻/血/可攻击绿光）与护符（`stack`/可启动黄光）像素中心坐标 `(_cx, _cy)`。 |
| `tools/live_host/mouse_driver.py` | 标准 Win32 `SendInput` 拟人鼠标驱动（二次贝塞尔曲线 + Smoothstep + 物理像素绝对坐标 + `F12` 急停）。 |
| `tools/live_host/gamepad_driver.py` | 纯 `ctypes` 直连 `ViGEmClient.dll` 的虚拟 Xbox 360 手柄驱动 + `VirtualCursorTracker`（带前景掩码蓝宝石光标模板匹配 `assets/svwb_cursor.png`）+ `GamepadCursorServo` 左摇杆视觉闭环伺服。 |
| `tools/live_host/live_bridge.py` | Python 宿主进程（stdin/stdout UTF-8 JSON Lines 协议：`ping` / `state` / `do` / `quit`），封装 `mouse` 与 `gamepad` 双后端全部动作：`PLAY_CARD`（无目标/模式/指向）、`ATTACK`、`EVOLVE`、`ACTIVATE`、`USE_EXTRA_PP`、`END_TURN`、`MULLIGAN`、`MULLIGAN_CONFIRM`、`CLICK_POINT`、`DISMISS_UI`。 |
| `src/adapter/svwb-live.js` | Node.js 实战适配器。遵循 `docs/adapter-contract.md`（强制 `assertNoHiddenInfo` 确保 `opponent.hand === null`）；内置 **对手卡组推断**、**Shadow Sim Diff**（本地浅模拟预测 vs 真实结算比对写入 `logs/collect/diff/`）、**分局快照录制**（`logs/collect/matches/live_<id>.jsonl`）及 `finishMatchAndRotate()` 自动记录胜负汇总到 `logs/collect/matches/summary.jsonl` 并轮转下一局日志。 |
| `tools/live_host/run_live_bot.mjs` | **无人值守全自动多局主程序**：自动开局/续局（`lobby`/`result`）→ 自动起手换牌（`mulligan`）→ A7+V 专属模型自动战斗（`battle`）→ 防卡死护栏（连续 3 次无进展 `DISMISS_UI`，5 次兜底 `END_TURN`）→ 结算记胜负并自动开下一局。支持 `--mode auto|hud`、`--backend mouse|gamepad`、`--max-games N`、`--offline-image <png>`。 |
| `tools/live_host/action_smoke.py` | 逐项单步动作实机验收 CLI（每次自动保存 `logs/auto_play/action_before.png` 与 `logs/auto_play/action_after.png` 并打印前后状态变化）。 |
| `tools/live_host/calibrate.py` | 窗口枚举（`--list-windows`）、离线/实时单帧解析与标注图生成工具。 |
| `tools/live_host/desktop_companion.py` | 严格白名单桌面联调伴侣（监听 `logs/auto_play/companion_task.json`），配套控制台 `console_ui.html` 与命令行客户端 `companion_cli.py`。 |
| `tools/train/live_feedback_fork.mjs` | **与训练主会话的对接桥**：读取 `logs/collect/matches/*.jsonl` 真局快照 → 反事实分叉生成 Pairwise 训练数据（`.x.f32` / `.y.f32`）供重训 V 表。 |
| `启动_全自动对战采集.bat` | 项目根目录双击一键启动全自动多局对战采集。 |
| `启动_桌面联调伴侣.bat` | 项目根目录双击一键启动白名单桌面联调伴侣。 |

---

## 3. 当前实机验收进度总览（2026-11-29 实测更新）

### 3.1 已实机跑通（✅）
- [x] **窗口锁定与 2K DPI 无偏移抓屏**：精准识别 `MuMu模拟器x影之诗高清版` (`2482×1304`)。
- [x] **全局核心状态与战场/纹章识别**：收起/展开态手牌、双方 HP/PP/EP/SEP/手库墓、敌方护符与纹章（`诺茵华薇儿的审讯` / `迷歌侦探`）、敌方随从卡名与 `[守]` / `[潜]` / `[进]` 标签。
- [x] **端到端 A7+V 决策**：真实截图 → `1~85ms` 输出 `153` / `156` 专属 V 表最优出牌顺序。
- [x] **全套基础与进阶动作已实机跑通**：
  - 无目标/模式选择出牌（`PLAY_CARD`，含 `戏法女巫 模式2`）
  - 启动护符（`ACTIVATE`，右键 / 点击 `启动` 按钮）
  - 随从攻击（`ATTACK` 打随从与打主战者）
  - 普通进化 & 超进化（`EVOLVE` / `SUPER_EVOLVE`，弹窗精确点击 `进化`/`超进化` 按钮）
  - 后手额外能量点（`USE_EXTRA_PP`，快捷键 `F`）
  - 拖拽起手换牌（`MULLIGAN`，`mouse_mulligan_drag_replace`）
  - 结束回合（`END_TURN`）与大厅/结算自动点击开局（`LOBBY` / `RESULT` 胜负识别并写入 `summary.jsonl`：已录得 `153` T5 `win`、`156` T10 `win` 且 `diffs=0`）。

### 3.2 实机暴露的待修缺陷（🟡，详见 `docs/live-error-decision-set.md`）
根据 2026-11-29 最新 `logs/auto_play/live_bot.log` 与 `logs/collect/matches/` / `logs/collect/diff/`，当前优先修以下 4 类问题：

1. **OCR 数值误读（最高优先级）**：随从攻防粘连（如 `2/2` 读成 `22/2`、`21/3`、`12/3`、`1/0`）、主战者 HP 丢位（`20` 读成 `2`、`17` 读成 `1`）、回合号跳变（`T10→T7`）、护符堆叠数异常（`神域的物证 stack=12`）。这些幻觉会直接触发 A7 虚假斩杀（`score=1000.00`）或恐慌解场（`score=-1237`）。
2. **Shadow Sim Diff 同步与执行稳定性**：`live_diff` 显示部分 `PLAY_CARD`/`ACTIVATE` 后帧读取过快导致 `myPP` 未扣除、`戏法女巫 mode=1` 回费差（`pred=0 real=2`），以及多起 `ATTACK LEADER` 未扣减敌血（疑为未检出的守护或拖拽未生效）。
3. **A7+V 纯决策细节**：敌方低血多单位铺场时 `2/2` 随从仍偶尔放弃交换直接打脸（违反 T5）；敌方空场压倒性优势时仍浪费超进化点（SEP）。
4. **日志渲染下标错位**：`run_live_bot.mjs` 打印预测序列时使用根节点手牌下标描述后续步骤，导致如 `拉拉安瑟姆 (模式2)` 的错位显示。

---

## 4. 数据采集 Log 规范（供主会话训练与排错使用）

所有实机运行自动落盘至以下两套目录（自动打牌日志在 `logs/auto_play/`，采集数据在 `logs/collect/`，UTF-8 JSON Lines）：

1. **单局全量快照与动作流**：`logs/collect/matches/live_<timestamp>.jsonl`
   - `{"kind": "STATE", "ts": ..., "deckIndex": 153, "inferredOpp": {...}, "state": { ...GameState... }}`
   - `{"kind": "ACTION", "ts": ..., "action": {...}, "result": {"ok": true, "note": "..."}}`
   - `{"kind": "MATCH_END", "ts": ..., "matchId": "...", "deckIndex": 153, "result": "win|loss|draw|unknown", "turns": 8, "diffs": 0, "logFile": "..."}`
2. **多局战绩汇总**：`logs/collect/matches/summary.jsonl`（每局追加一行 `MATCH_END` 摘要）。
3. **规则/视觉偏差报警（Shadow Sim Diff）**：`logs/collect/diff/live_<timestamp>_diff.jsonl`
   - 每执行完一步动作，本地用 `applyActionLocally` 预测下一帧 `myPP / myHP / opHP` 与真实抓屏对比，凡不一致立刻把 `prevState / action / nextRealState / diffs` 落盘，方便主会话精准修引擎或卡牌 Bug。

> **采够对局数据后，交回主会话或运行以下管线生成 Pairwise V 表增量训练集**：
> ```powershell
> node tools/train/live_feedback_fork.mjs --log logs/collect/matches/live_xxxx.jsonl --deck-index 153 --out logs/train/pw_live_d153
> ```

---

## 5. 合规安全红线与已踩坑备忘

### 严守红线
1. **纯外部视觉 + 标准输入**：只允许 `mss` 抓屏 + Win32 `SendInput` / 标准 `ViGEmBus` 虚拟手柄；**严禁**任何内存读取、DLL/Frida 注入、封包拦截、客户端文件篡改或绕过系统隔离。
2. **零隐藏信息泄露**：`opponent.hand` 必须恒为 `null`，由 `assertNoHiddenInfo()` 强校验。
3. **安全测试范围**：所有新动作与无人值守连续挂机必须先在**单人练习 / AI 对战**验证稳定后再考虑其他模式；始终保留 **`F12` 急停** 与 **连续 5 次无进展自动 `END_TURN` 防烧绳护栏**。

### 已修复的历史坑（避免走回头路）
1. **中文输出乱码**：Node `spawn` Python 必须带 `PYTHONIOENCODING=utf-8` & `PYTHONUTF8=1`，且 Python 端需 `reconfigure(encoding="utf-8")`。
2. **64 位 Windows `ctypes` HWND 溢出**：所有 `user32` 函数必须显式声明 `argtypes` / `restype`。
3. **左下 `my_counts` 与双红盾**：`my_counts` 正确区域是 `y = 0.922..0.974`（避开上方蓝条）；我方血量在收起态与展开态有上下两处红盾，通过红像素得分自动择优切换。
4. **RapidOCR 速度与精度平衡**：必须 `use_cls=False, intra_op_num_threads=4`，绝不能把手牌细条缩放后拼进大图（会触发 DBNet 缩放导致小字糊掉）；保持 HUD 拼图 + 独立 65px 手牌细条原分辨率。
5. **非交互后台会话限制**：在 Antigravity 2.0 Windows 桌面端中 `run_command` 处于无界面后台会话（`EnumWindows = 0`）。新会话建议在桌面 PowerShell 直接使用 **`agy` CLI** 运行，或双击 `启动_桌面联调伴侣.bat` 配合联调。

---

## 6. 新会话开场 Prompt 模板（直接复制即可无缝衔接）

```text
请先完整阅读 docs/live-automation-handoff.md。
我们正在推进 SVWB（MuMu模拟器x影之诗高清版 2482x1304）的全自动打牌与对局日志采集闭环。
注意分工：本会话只负责实机感知、自动操作、自动开局/换牌/战斗/结算续局和 logs/collect/ 数据采集，不要修改 src/core/ 或 src/decide/ 引擎规则和 V 表训练代码。
当前已完成无目标出牌、启动护符、结束回合 3 项实机验收。请按文档第 3.2 节优先级：
1. 先确认当前终端能否直接枚举并抓取游戏窗口（calibrate.py --list-windows）；
2. 逐项实机测通并精修：模式选择出牌、指向目标出牌、随从攻击、进化/超进化、额外 PP、起手换牌；
3. 补齐敌方守护识别与复杂场面稳定度，并在单人练习中连续跑通 3~5 局无人值守自动开局->对战->结算->再战，验收 logs/collect/matches/ 完整对局日志与 summary.jsonl。
```
