# Rust 单线程回合搜索基准

在仓库根目录使用 PowerShell。先构建 Release 绑定。首次采集使用一个尚不存在的输出文件，后续复测直接读取同一文件。若要跨清理构建目录保留样本，请把路径改到 `target` 外。

```powershell
Push-Location native/cardbot-core
npm.cmd run build
Pop-Location
$sample = 'native/cardbot-core/target/c8000.json'
node tools/verify-rust-phase3.mjs --freeze-bench $sample
$env:CARDBOT_BENCH_REPEAT = '8'
node tools/verify-rust-phase3.mjs --replay-bench $sample
```

复测时关闭 `CARDBOT_PROF`。脚本检查模型、规则、纹章与卡库文件的 SHA-256。每次串行搜索同一组请求，用 Rust 返回的 `searchMsTotal` 除以局面数，统计首轮和 8 次重复的中位数。该时间不含请求解码、模型加载、结果编码或 JS 对照计算。对比两个版本时，同时核对节点总数和结果摘要。摘要仅排除各局面的耗时字段。

## 2026-12-12 实测

本机 i7-12700KF，340 个局面，`nodeCap=8000`、`perFirstCap=600`、`dedupe=1`、`prune=0`。两版均搜索 385,495 个节点，结果摘要均为 `be75bd52c427b9b494c298a12913ef892ae14322bebc05712844681951f13e53`。

| 构建 | 每轮平均毫秒数，按运行顺序 | 中位数 |
| --- | --- | --- |
| 优化前 | 7.772, 7.280, 7.372, 13.810, 14.435, 14.255, 7.919, 7.708, 7.446 | 7.772 |
| 优化后 | 3.853, 3.689, 3.704, 3.732, 3.743, 3.742, 6.958, 6.876, 6.906 | 3.743 |

旧交接记录平均 888 节点，本批平均 1,134 节点。历史样本未冻结，不能据此单独归因于代码变化。2.0 ms 目标仍未达到。运行完整的 `node tools/verify-rust-phase3.mjs` 可另外检查 JS 对照和性能门槛。
