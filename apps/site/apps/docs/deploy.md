# 部署指南

TrueSpace 分别部署 DAV Worker 和 Pages Web App。以下示例用 `dav.example.com` 提供 DAV 与文件、日历接口，用 `app.example.com` 提供工作区网页和便签接口。

## 资源清单

| 资源            | Binding / 变量         | 使用方                      |
| --------------- | ---------------------- | --------------------------- |
| R2 Bucket       | `bucket`               | DAV Worker                  |
| D1 Database     | `NOTES_DB`             | DAV Worker、Pages Functions |
| Worker Secret   | `USERNAME`、`PASSWORD` | DAV Worker                  |
| Worker Variable | `CORS_ORIGIN`          | DAV Worker                  |
| Build Variable  | `VITE_API_BASE`        | Pages 前端                  |

请沿用表中的绑定和变量名称，按实际资源填写 Bucket 名称、数据库 ID 和域名。

## Worker 配置

根目录 `wrangler.toml` 的最小生产配置：

```toml
name = "my-r2-webdav"
main = "apps/dav-worker/src/index.ts"
compatibility_date = "2026-01-01"
compatibility_flags = ["nodejs_compat"]

[[r2_buckets]]
binding = "bucket"
bucket_name = "my-r2-webdav"

[[d1_databases]]
binding = "NOTES_DB"
database_name = "notes"
database_id = "<database-id>"

[vars]
CORS_ORIGIN = "https://app.example.com"
```

写入 Secret：

```bash
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
```

`CORS_ORIGIN` 接受一个或多个完整的源地址，多个地址用逗号隔开。使用 Cookie 的跨域请求需要逐个列出允许访问的源，通配符 `*` 对这类请求无效。

## D1 迁移

首次部署和升级时都要应用所有待处理的迁移。升级已有数据库前，请先创建可恢复的备份或导出。`0005` 会重建目录表，`0008` 会添加校验触发器。

```bash
npm run db:migrate -w @r2-webdav/dav-worker
```

命令按文件名顺序执行 `apps/dav-worker/migrations` 下的迁移。`0001` 至 `0008` 创建会话、便签、嵌套目录和 AI 对话所需的数据结构，补充同级目录名称约束、排序与安全索引、并发控制和限流，并校验目录父级、循环引用和 100 层深度上限。`0009` 创建 MCP 令牌表。

运行以下命令检查远端状态。确认待处理列表为空后，先部署 Worker，再部署 Pages。

```bash
npx wrangler d1 migrations list notes --remote --config wrangler.toml
```

## Pages 配置

`apps/web/wrangler.toml` 需要绑定同一 D1：

```toml
name = "my-r2-webdav-ui"
pages_build_output_dir = "dist"
compatibility_date = "2026-01-01"

[[d1_databases]]
binding = "NOTES_DB"
database_name = "notes"
database_id = "<same-database-id>"
```

构建时通过环境变量告诉前端 Worker 地址：

```dotenv
VITE_API_BASE=https://dav.example.com
```

部署必须从 `apps/web` workspace 执行，使 Wrangler 同时发现 `dist` 与 `functions`：

```bash
npm run build -w @r2-webdav/web
npm run deploy:web -- --project-name my-r2-webdav-ui
```

::: warning 一起发布网页和便签接口
上述命令会在 `apps/web` 中部署 `dist` 和 `functions`。单独上传静态目录会遗漏便签读写、搜索等接口。部署后用个人账户登录，选择「搜索全部便签」验证接口。
:::

## AI 数据出站

启用便签或日历 AI 时，在 Pages 项目中将 `API_KEY` 配置为加密 Secret。留空时 AI 接口保持关闭。

Pages Functions 固定请求第三方服务 `https://newapi.127631.xyz/v1`，使用 Bearer 方式携带 `API_KEY`。便签生成请求会发送选区、指令和相关便签内容，可能包含编辑上下文和近期对话。日历请求会发送用户指令和相关日程。

::: warning 启用前检查数据和密钥
请评估第三方的数据保留、隐私、合规和可用性，向使用者说明会发送的内容。使用可撤销、权限受限的专用密钥。提交前请从选区和上下文中移除密码、访问令牌等敏感信息。
:::

## 自定义域名

推荐域名分配：

```text
https://dav.example.com  -> DAV Worker
https://app.example.com  -> Pages
```

域名绑定后同时更新：

1. Worker 的 `CORS_ORIGIN=https://app.example.com`
2. Pages 构建变量 `VITE_API_BASE=https://dav.example.com`
3. 重新部署 Worker 和 Pages

使用 Basic 认证时，每次请求都会携带凭据。请为所有 DAV 客户端配置 HTTPS 地址。

## 存储布局

```text
R2 Bucket
├── fs/default/                              # WebDAV 文件
└── caldav/default/calendars/{calendarId}/   # 元数据与 .ics

D1
├── r2_webdav_sessions
├── r2_webdav_notes                    # 包含 ai_chats 字段
├── r2_webdav_note_folders
├── r2_webdav_login_attempts
├── r2_webdav_metadata_leases
├── r2_webdav_ai_rate_limits
└── r2_webdav_mcp_tokens
```

首次通过认证时，Worker 会自动创建文件根集合与默认日历。

## 旧 Bucket 迁移

早期版本把 WebDAV 对象放在 Bucket 根目录。升级前需要将这些对象复制到 `fs/default/`，并保留 HTTP metadata 与 custom metadata。

以下内容保留在原位置。

- `caldav/default/` 下的日历对象
- 任何系统前缀或 D1 数据

请手动将旧数据复制到新前缀。建议先在临时 Bucket 中验证 PROPFIND、目录、锁与下载，再切换正式 Worker。保留原始文件用于回滚。

## 上线检查

```bash
npm run typecheck
npm test
npm run build
npm run format:check
```

部署后按以下清单验证工作区。

1. 网页登录与退出
2. 文件上传、下载、目录、移动和删除
3. 便签创建、编辑、刷新、目录移动与归档搜索
4. 网页日历与 CalDAV 客户端双向同步
5. WebDAV 客户端的上传、重命名和锁
6. 在「设备管理」中让其他设备退出登录
7. 用示例数据导入、搜索和下载书签备份

## 回滚原则

- Worker 与 Pages 可以分别回滚到上一部署。
- D1 迁移默认向前执行。上线前请确认新结构兼容旧版代码。
- 迁移 R2 数据时保留原对象，先复制到目标位置并验证副本。
