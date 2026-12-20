# 引擎维护方向

唯一维护的对战引擎是 `native/cardbot-core`。卡牌规则、动作、状态推进、估值、搜索和模拟的新功能与修复统一写在 Rust，并补充 Rust 回归测试。默认构建应能脱离 Node 运行。

迁移期间，旧 JS 实现仅用于兼容和差异比对。逐项迁移调用方和测试，验证通过且没有调用方后移除相应 JS 实现。不要新增 JS 引擎逻辑或静默回退到 JS。

在仓库根目录可执行以下 PowerShell 命令。

```powershell
Push-Location native/cardbot-core
cargo test
cargo build
Pop-Location
native/cardbot-core/target/debug/cardbot-core.exe init_engine
'{"states":[{}]}' | native/cardbot-core/target/debug/cardbot-core.exe enumerate_actions_batch
```

命令名见 `native/cardbot-core/src/main.rs`。第二个参数可传初始化配置 JSON 文件路径，模型路径放在配置的 `models` 映射中。请求从标准输入读取，结果写入标准输出。旧 Node 绑定通过该 crate 的 `npm run build` 启用。
