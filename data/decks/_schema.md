# 卡组库数据格式

`data/decks/` 下每个 `.json` 文件 = 一套卡组。

**文件名约定**：

| 模式 | 含义 |
|---|---|
| `svwb-<职业>-NN.json` | 二代卡组，如 `svwb-梦魇-01.json` |
| `_index.json` / `_schema.md` | 索引与本文档，非卡组 |
| `_generic.json` | 卡组未识别时的兜底策略，非卡组 |
| 其他 | **不加载**。`loadDecks()` 只跳过 `_` 开头的文件（不递归子目录） |

> `_samples/` 存放早期作为格式样本保留的其它卡组 JSON，**不参与运行时**。
> 它们曾直接放在 `data/decks/` 顶层，被 `loadDecks()` 当成候选载入，
> 导致 IDF 的卡组总数被虚增、所有权重被系统性压低。移动后自识别率明显回升。

## 字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 唯一标识，与文件名去掉前缀一致，如 `梦魇-01` |
| `name` | string | 卡组名，会出现在 prompt 里 |
| `class` | string | 职业中文名，**必须与规则集的 `classNames` 逐字一致**，否则推断静默退化 |
| `archetype` | string | 原型名。二代无官方原型标签，取簇内代表卡组的名字 |
| `source` | object | 数据来源，见下 |
| `prior` | number | 该原型在采样中的出场率（簇内卡组数 / 采样总数） |
| `signature` | string[] | 特征卡，1~5 张。命中即强加分（`config.signatureBonus`，默认 3.0） |
| `costCurve` | object | 费用分布，键是费用字符串、值是该费用的张数 |
| `avgCost` | number | 平均费用 |
| `decklist` | object[] | **代表视图**：某一套真实 40 张卡表 |
| `cards` | object[] | **并集视图**：簇内出现过的所有卡的统计 |
| `winCondition` | string \| null | 靠什么赢。当前为 `null`，留给策略层 |
| `counterplay` | string[] | 应对要点，按置信度分级注入 prompt。当前为 `[]`，由 `deriveLines()` 现场推导 |

### source

```json
{
  "sampleDecks": 28,
  "representative": {
    "deckId": 113545, "hash": "1.5.cM8E...", "viewCount": 561,
    "creatorName": "あああ", "playerName": "ラストワードナイトメア"
  },
  "deckIds": [113545, 132824, 163407]
}
```

`sampleDecks` 是这个簇聚合了多少套真实卡组。它和 `prior` 一起决定该原型的可信度——
只由 2 套卡组聚成的簇，其 `presence` 统计没有意义。

### cards[] 与 decklist[] 是两种不同的视图

**这是本数据集最容易搞错的地方。**

```json
// cards[] —— 并集视图，驱动推断
{ "id": "10751120", "name": "恶魔鼓手·拉兹", "cost": 2, "type": "minion",
  "presence": 0.929, "avgCount": 2.61, "expectedTurn": 2, "count": 3 }

// decklist[] —— 代表视图，驱动展示与模拟
{ "id": "10052110", "name": "魅惑的魅魔·莉莉姆", "count": 3 }
```

| 字段 | 含义 |
|---|---|
| `presence` | 簇内**有多少比例的卡组**带了这张卡，0~1。第三层似然的核心输入 |
| `avgCount` | 簇内平均投入张数 |
| `expectedTurn` | 正常出牌回合（≈ 费用）。用于时间窗反证（见 `docs/deck-inference.md` 第 4 节） |
| `count` | `cards[]` 里该卡在代表卡表中的张数；`decklist[]` 里就是投入张数（1~3） |
| `type` | `minion` \| `amulet` \| `spell`，由规则集的 `cardTypes` 映射 |

**只用代表视图会让 `presence` 退化成 0/1**（要么在代表卡组里，要么不在），
推断就退化成「数命中几张」——正是 `docs/deck-inference.md` 第 2 节批评的错误做法。
两者必须并存：**推断与历史统计走 `cards`，渲染与模拟走 `decklist`**。

`decklist` 合计必须恰好 40 张（二代卡组规模由规则集声明）。

## 维护纪律

1. **全部统计量由脚本生成，不要手写。**
   `presence` / `signature` / `costCurve` / `avgCost` / `expectedTurn` / `prior`
   都是从真实卡组列表算出来的统计量。手写或让 LLM 生成会让整个推断层失效，
   而且**失效是静默的**——数字看起来总是合理的。

2. **`cards` 保留全部出现过的卡，不要只留「有区分度的」。**
   这是二代管线与早期设计的一处不同：IDF 权重在 `decks.js` 里按出现次数自动算，
   通用卡的权重会自然趋近 0，不需要在数据层预先裁剪。
   预先裁剪反而会让 `presence` 失真。

3. **`signature` 的选择标准是跨原型区分度**，不是簇内频率。
   完整打分方式见 `docs/deck-inference.md` 第 6 节「`signature` 的选择纪律」。
   把职业内人人在带的通用强卡选进 `signature`，是最典型也最有害的错误。

4. **`class` 字段必须与规则集的 `classNames` 完全一致。**
   不一致时 `candidatesForClass` 会回退到全库，
   推断仍然出结果、只是置信度普遍偏低——**不报错**。
   `test/smoke.js` 有一条断言专门守这个。

5. **`counterplay` 写可执行的指令，不写局势描述。**
   写「留解牌给对面的 4/4」，不写「对面有 4/4 随从」。
   当前该字段为空，由 `deriveLines()` 从统计量现场推导，内容同样遵守这条规则。
