# 词条与卡号复核清单 · 2026-12-12

后续结果见 [苍穹六龙之后的逐卡复核](苍穹六龙后卡牌复核.md)。本文保留首轮扫描口径。

共 982 张卡，34 种词条。强敌池 14 套，直接使用 126 个不同卡号，其中 8 个被标记。统计按卡号去重，同一张卡可有多个词条。标记用于筛选，详见 [效果审计](Rust引擎效果审计.md)。

## 词条分布

“状态标记”列只列出规则集直接授予的状态。空白词条需走事件、资源、门槛或其他逻辑，不能据此判断为未实现。

| 词条 | 全库卡数 | 强敌池卡数 | 状态标记 |
|---|---:|---:|---|
| 亡者召还 | 12 | 1 |  |
| 交战时 | 5 | 0 |  |
| 入场曲 | 475 | 75 |  |
| 协作 | 6 | 3 |  |
| 吟唱 | 25 | 4 |  |
| 启动 | 57 | 16 |  |
| 唤灵 | 12 | 2 |  |
| 土之印 | 2 | 1 |  |
| 土之秘术 | 22 | 7 |  |
| 奥义 | 10 | 0 |  |
| 威慑 | 13 | 0 | ward |
| 守护 | 119 | 11 | guard |
| 屏障 | 13 | 0 | barrier |
| 攻击时 | 16 | 3 |  |
| 无法攻击随从或主战者 | 1 | 0 | cannotAttack |
| 无视守护 | 2 | 2 | ignoreGuard |
| 模式 | 52 | 13 |  |
| 毁灭 | 26 | 7 | destroy |
| 潜行 | 18 | 1 | stealth |
| 灵气 | 18 | 4 | aura |
| 爆能强化 | 59 | 7 |  |
| 疾驰 | 56 | 19 | rush, canHitLeader |
| 瞬念召唤 | 2 | 0 |  |
| 突进 | 90 | 12 | rush |
| 虹吸 | 6 | 2 | drain |
| 融合 | 18 | 0 |  |
| 觉醒 | 18 | 0 |  |
| 解放奥义 | 10 | 0 |  |
| 证据 | 2 | 1 |  |
| 谢幕曲 | 94 | 16 |  |
| 超进化时 | 105 | 19 |  |
| 进化时 | 185 | 31 |  |
| 连击 | 32 | 8 |  |
| 魔力增幅时 | 20 | 0 |  |

## 按卡号排查

先列强敌池直接使用的卡，再列其他卡。标记含义如下。

- `noEffectDeclaration` 表示去掉常驻词条后仍有文本，但没有通用声明。
- `checkGrant` 和 `checkPhase` 表示卡面出现的授予词条或触发时点，在声明中没有找到对应标识。
- `costOnlyEnhance` 表示爆能只有费用。
- `compiler` 表示编译统计未识别的字段，需对照运行时路径。
- `questMetadata` 表示原始元数据带有未实现标记。

| 卡号 | 名称 | 强敌池 | 待核对 |
|---|---|---|---|
| 10624120 | 古旧天剑·伊德梅塔 | 是 | checkPhase/onEvolve |
| 10773110 | 狂野播报员 | 是 | compiler/when |
| 10774120 | 奋厉追赶·米乌 | 是 | compiler/when |
| 10824120 | 焦灼炎将·玛尔斯 | 是 | compiler/when |
| 10851110 | 通透的信念·安瑟珠 | 是 | noEffectDeclaration |
| 10924120 | 武皇的变貌·贝尔铁佐 | 是 | noEffectDeclaration |
| 10962120 | 奇迹独角兔 | 是 | compiler/activate, compiler/lastWords |
| 11024110 | 表里侦探·诺·莱芙 | 是 | checkGrant/守护, checkGrant/毁灭, checkGrant/疾驰, checkGrant/虹吸 |
| 10104120 | 终极之罪·深渊之主 |  | checkPhase/onPlay, noEffectDeclaration |
| 10113120 | 薰交的天宫·巴克伍德 |  | checkPhase/onEvolve |
| 10122120 | 卓越的鲁米那斯法师 |  | checkGrant/守护 |
| 10122130 | 勇猛的鲁米那斯枪士 |  | compiler/when |
| 10123140 | 煌刃勇者·阿玛利亚 |  | compiler/when |
| 10142110 | 煌牙的义勇·基德 |  | noEffectDeclaration |
| 10151110 | 午夜眷属·埃拉尔 |  | checkGrant/疾驰 |
| 10153110 | 蓝蔷薇千金·赛蕾丝 |  | checkGrant/屏障 |
| 10153130 | 瞑地的天宫·穆甘 |  | checkGrant/毁灭 |
| 10161110 | 圣心光棱牧师 |  | checkPhase/onEvolve |
| 10171140 | 自动机械刺客 |  | checkGrant/毁灭 |
| 10172320 | 改境的重启 |  | noEffectDeclaration |
| 10173130 | 疯狂的创造者·历亚姆 |  | checkGrant/守护, checkPhase/lastWords, checkPhase/onEvolve |
| 10173140 | 改境的天宫·阿洛艾特 |  | checkPhase/onEvolve |
| 10174120 | 迈进之心·奥契丝 |  | checkGrant/疾驰 |
| 10223110 | 剑士公主·萝泽 |  | costOnlyEnhance |
| 10252110 | 爆破之翼·圮尤拉 |  | noEffectDeclaration |
| 10254120 | 流动堕落的冥河·凯伦 |  | checkGrant/守护 |
| 10262310 | 神圣守护 |  | noEffectDeclaration |
| 10272310 | 伊卡洛斯的飞翔 |  | checkGrant/突进 |
| 10273110 | 暗狱的余晖·贾丝珀 |  | checkGrant/守护, checkPhase/onEvolve |
| 10274110 | 交响之心·枷薇 |  | checkGrant/守护 |
| 10313310 | 驱逐的死矢 |  | noEffectDeclaration |
| 10334120 | 绝尽的显现·莱奥 |  | checkPhase/onPlay, noEffectDeclaration |
| 10341110 | 侮蔑的肯定者 |  | noEffectDeclaration |
| 10341310 | 雷霆之怒 |  | noEffectDeclaration |
| 10342110 | 侮蔑的祈祷者 |  | noEffectDeclaration |
| 10342120 | 海洋骑手 |  | checkGrant/守护 |
| 10353310 | 叫唤与憎恶 |  | noEffectDeclaration |
| 10354110 | 混融的继承者·莎木·纳克雅 |  | checkPhase/onPlay |
| 10361120 | 圣骑士团员 |  | noEffectDeclaration |
| 10362210 | 安息的神殿 |  | checkGrant/屏障 |
| 10401110 | 驰骋天空的守护者·卡塔莉娜 |  | questMetadata/奥义 |
| 10403110 | 征服苍空的骑空士·古兰&姬塔 |  | questMetadata/奥义 |
| 10412110 | 美妆少女·克洛伊 |  | costOnlyEnhance |
| 10413110 | 幻彩弓手·丘比丹 |  | questMetadata/奥义, questMetadata/解放奥义 |
| 10414110 | 风之法则·艾云尼亚 |  | questMetadata/奥义 |
| 10423110 | 真王之刃·黄金骑士 |  | costOnlyEnhance |
| 10423310 | 骁勇骑士 |  | checkGrant/屏障 |
| 10424110 | 真红与群青·塞达&贝阿朵丽丝 |  | costOnlyEnhance |
| 10433310 | 炼金炎爆 |  | questMetadata/奥义 |
| 10434120 | 天才美少女炼金术士·卡莉奥丝特罗 |  | questMetadata/奥义, questMetadata/解放奥义 |
| 10442120 | 淳朴的钢铁之躯·无限 |  | questMetadata/解放奥义 |
| 10443110 | 平平无奇的女孩·梅格 |  | checkGrant/守护, questMetadata/奥义 |
| 10454120 | 狡诈的堕天司·彼列 |  | questMetadata/解放奥义 |
| 10464120 | 威严的星晶骑士·薇拉 |  | questMetadata/解放奥义 |
| 10474110 | 光之法则·龙敖 |  | questMetadata/奥义 |
| 10514110 | 脚踩天穹的《倒吊人》·罗弗拉德 |  | checkPhase/onEvolve |
| 10521120 | 烟管美玉 |  | checkGrant/守护 |
| 10522310 | 温柔援军 |  | costOnlyEnhance |
| 10523310 | 荣耀的丽金花 |  | costOnlyEnhance |
| 10551110 | 鼓舞之狼 |  | checkGrant/毁灭, costOnlyEnhance |
| 10561120 | 连结的使徒 |  | checkGrant/突进 |
| 10571110 | 舞台缔造者 |  | checkGrant/疾驰, costOnlyEnhance |
| 10621310 | 天剑授予 |  | costOnlyEnhance |
| 10622310 | 威风的行军 |  | costOnlyEnhance |
| 10661110 | 崇奉的懦者 |  | compiler/lastWords |
| 10662110 | 崇敬的涂描者 |  | compiler/lastWords |
| 10663110 | 崇拜的圣骑士 |  | compiler/lastWords |
| 10664110 | 崇高的憎恶·康蒂玛 |  | checkPhase/lastWords |
| 10753110 | 骸骨驯兽师 |  | checkGrant/疾驰 |
| 10852110 | 母爱恶魔·菲欧蕾 |  | compiler/when |
| 10862310 | 威胁的残渣 |  | costOnlyEnhance |
| 10921310 | 方阵 |  | costOnlyEnhance |
| 10932110 | 心醉的研究者 |  | checkGrant/守护, costOnlyEnhance |
| 10952110 | 渊底上校 |  | compiler/lastWords |
| 10952310 | 锁链相连 |  | costOnlyEnhance |
| 10953310 | 驱逐死神 |  | checkPhase/lastWords |
| 10973110 | 铸铁亲信 |  | checkGrant/疾驰 |
| 11011310 | 自然的再生 |  | costOnlyEnhance |
| 11013310 | 诺榭的审讯 |  | checkGrant/疾驰 |
| 11031310 | 工坊搬迁 |  | checkGrant/疾驰, costOnlyEnhance |
| 11032120 | 风暴支配者 |  | compiler/when |
| 11041120 | 冰锥蜥蜴 |  | costOnlyEnhance |
| 11061120 | 斗志修行僧 |  | checkGrant/屏障 |
| 11061310 | 孤高的锻炼 |  | checkGrant/屏障 |
| 11074120 | 次元异客 |  | checkGrant/突进 |
| 90021340 | 黄金项链 |  | checkGrant/守护 |
| 90034120 | 式神·贵人 |  | noEffectDeclaration |
| 90044310 | 银冰吐息 |  | noEffectDeclaration |
| 90064320 | 天书深渊 |  | noEffectDeclaration |
| 90071210 | 未来核心 |  | noEffectDeclaration |
| 90071220 | 过往核心 |  | noEffectDeclaration |
| 90074120 | 洛伊德 |  | noEffectDeclaration |
| 90074320 | 天斧深渊 |  | noEffectDeclaration |
