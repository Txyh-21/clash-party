### 本次更新内容（v2.0.6-4-txyh）

- **自定义内核更新默认绕开 `api.github.com`（零 Token 不限流）**：`getLatestCustomMihomoRelease` 优先通过 `github.com/Txyh-21/mihomo/releases/latest/download/SHA256SUMS.txt`（支持下载镜像代理）解析最新版本号、下载链接与 SHA-256 校验值，无需消耗 GitHub API 60 次/小时匿名配额；失败时自动回退至 `api.github.com`。
- **本体更新校验优先使用 `.sha256` 文件**：`autoUpdater` 优先下载 Release 附件 `.sha256` 并校验格式，仅在校验文件缺失或无效时回退至 `api.github.com`。
