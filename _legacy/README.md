# 归档：影之诗一代（shadowverse-portal.com）资产

**这里的任何文件都不要运行。** 保留只是为了留档，以及记录下面这个已消除的隐患。

## 为什么单独隔离

本项目已全面转向**二代 / Worlds Beyond**（`shadowverse-wb.com`，904 张卡，8 职业，8 位卡牌 ID）。
一代（`shadowverse-portal.com`，5933 张卡，9 个职业，9 位卡牌 ID）是**另一个游戏**，
原作已于 2026-07-01 停服。两者卡池、职业划分、卡牌 ID 全部不兼容。

一代脚本原先与二代脚本放在同一个 `tools/` 目录下，其中有一个**会静默造成数据损坏**的问题：

> `tools/build-cards.js`（一代）与 `tools/wb/build-cards.js`（二代）
> **输出到同一个文件** `data/cards/sv-cards.json`。

也就是说，只要误跑一次一代的构建脚本，二代卡表就会被 5933 张一代卡覆盖。
而且**运行时不报错**：`loadCards()` 照样返回一张表，只是所有二代 `cardId` 都查不到、
卡名全错，渲染与推断拿到的是空信息。这类失效没有任何提示。

现在一代脚本已移出 `tools/`，二代与一代的构建入口不再可能混淆。

## 内容

| 路径 | 是什么 |
|---|---|
| `tools/fetch-cards.js` | 一代抓取脚本，抓 `shadowverse-portal.com` |
| `tools/build-cards.js` | 一代构建脚本。**就是上面说的那个，输出路径与二代撞车** |
| `tools/probe-cards.js` | 读一代原始档做探查 |
| `raw/sv-cards-raw.json` | 一代全卡原始档，14 MB，5933 条 |
| `raw/wb-chunks/` | 二代站点前端 bundle，探查接口时下载的，**不是数据** |
| `raw/_wb-*.json` / `raw/_wb-*.html` | 二代接口探查过程的临时产物，已被权威原始档取代 |

## 权威原始档在哪

二代的两个权威原始档在 `data/cards/raw/`（该目录已 gitignore）：

| 文件 | 来源 | 对应的构建脚本 |
|---|---|---|
| `sv-wb-cards-raw.json` | `GET /web/CardList/cardList?offset=N` | `tools/wb/build-cards.js` → `data/cards/sv-cards.json` |
| `sv-wb-decks-raw.json` | `POST /web/DeckSearch/index` | `tools/wb/build-decks.js` → `data/decks/svwb-*.json` |

构建脚本**只读这两份归档，不发网络请求**。抓取与构建分离是刻意的：
抓取低频一次性完成，之后所有重建都在离线进行。

> 注意 `data/cards/sv-cards.json` 这个**文件名是一代时期留下的**，内容已是二代卡表
> （904 张、8 位 ID、`type` 为 `minion`/`amulet`/`spell`）。
> `config.paths.cards` 指向它，`tools/wb/build-decks.js` 也读它。改名需要同时改动这两处。
