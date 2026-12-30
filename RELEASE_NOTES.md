### 本次更新内容（v2.0.6-4-txyh）

- **自定义内核更新默认绕开 `api.github.com`（零 Token 不限流）**：`getLatestCustomMihomoRelease` 优先通过 `github.com/Txyh-21/mihomo/releases/latest/download/SHA256SUMS.txt`（支持下载镜像代理）解析最新版本号、下载链接与 SHA-256 校验值，无需消耗 GitHub API 60 次/小时匿名配额；失败时自动回退至 `api.github.com`。
- **本体更新校验优先使用 `.sha256` 文件**：`autoUpdater` 优先下载 Release 附件 `.sha256` 并校验格式，仅在校验文件缺失或无效时回退至 `api.github.com`。
- **测活转向“连通性优先、宁慢勿误判”**：
  - 默认测速并发从 `50` 降至 `6`，默认超时从 `5000ms` 放宽至 `8000ms`，默认关闭 `unified-delay`（并同步更新 7 国语言设置占位符），减少测速风暴与二次 `HEAD` 假超时。
  - 代理组测速改为两轮复核：首轮失败节点保持 loading 不立即写入 `0`（避免被提前隐藏或误判），自动以 `min(2, concurrency)` 低并发复核一次，两轮皆败才判不可用。
  - 放宽节点延迟配色阈值：`<1000ms` 绿色、`1000–2500ms` 黄色、`>2500ms` 橙色，仅确认失败显示红色。
