# Deploy

TrueSpace 由两个独立部署组成：DAV Worker 和 Pages Web App。推荐分别使用 `dav.example.com` 与 `app.example.com`，职责和故障边界最清晰。

## 资源清单

| 资源            | Binding / 变量         | 使用方                      |
| --------------- | ---------------------- | --------------------------- |
| R2 Bucket       | `bucket`               | DAV Worker                  |
| D1 Database     | `NOTES_DB`             | DAV Worker、Pages Functions |
| Worker Secret   | `USERNAME`、`PASSWORD` | DAV Worker                  |
| Worker Variable | `CORS_ORIGIN`          | DAV Worker                  |
| Build Variable  | `VITE_API_BASE`        | Pages 前端                  |

`binding` 名称是代码契约，不要随意更改。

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

`CORS_ORIGIN` 支持逗号分隔的多个精确 Origin。使用 Cookie 的跨域请求不能配置为 `*`。

## D1 迁移

首次部署和每次新增 migration 后执行：

```bash
npm run db:migrate -w @r2-webdav/dav-worker
```

该命令会按文件名顺序应用全部待处理 migration；当前基线为 `0001`–`0008`。其中后续迁移除会话、便签、目录和 AI 对话 schema 外，还包含目录表重建与同级名称约束、登录限流、稳定排序索引、并发 lease、AI 限流、安全索引，以及目录父级、循环和 100 层总深度校验 trigger。不要只挑选早期文件执行。

检查远端状态：

```bash
npx wrangler d1 migrations list notes --remote --config wrangler.toml
```

升级已有部署前先创建可恢复的 D1 备份或导出；`0005` 会重建目录表，`0008` 会增加 trigger。升级顺序应为：应用全部待处理 migration，再次检查远端列表已清空，然后部署 Worker，最后部署 Pages。运行时幂等初始化和 Pages Functions 都不能替代这一步。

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

::: danger 不要只上传静态目录
在仓库根目录直接运行 `wrangler pages deploy apps/web/dist` 可能遗漏 Pages Functions，导致笔记 API 不存在。
:::

## AI 数据出站

Notes 与 Calendar AI 是可选功能；启用时需在 Pages 项目中将 `API_KEY` 配置为加密 Secret。Pages Function 当前固定请求第三方上游 `https://newapi.127631.xyz/v1`。生成请求会向该服务发送用户选区、指令、相关笔记上下文（可能包括编辑上下文和近期对话）或日历请求及事件上下文，并以 Bearer 方式携带 `API_KEY`。

::: warning 启用前完成隐私与密钥评估
部署者应评估第三方的数据保留、隐私、合规和可用性边界，向用户披露数据出站行为，并使用可撤销、权限受限且不与其他系统共用的密钥。不要向 AI 功能提交密码、访问令牌等秘密。未配置 `API_KEY` 时 AI 接口保持禁用。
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

所有 DAV 客户端都应使用 HTTPS。Basic 凭据会被每个请求携带，不要通过明文 HTTP 连接。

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
└── r2_webdav_ai_rate_limits
```

Worker 会在第一次认证请求时懒创建文件根集合与默认日历。

## 旧 Bucket 迁移

早期版本把 WebDAV 对象放在 Bucket 根目录。升级前需要将这些对象复制到 `fs/default/`，并保留 HTTP metadata 与 custom metadata。

不要移动以下内容：

- `caldav/default/` 下的日历对象
- 任何系统前缀或 D1 数据

建议先复制到临时 Bucket 或预发布前缀，验证 PROPFIND、目录、锁与下载，再切换正式 Worker。项目不会自动移动旧数据，因为批量移动难以安全回滚。

## 上线检查

```bash
npm run typecheck
npm test
npm run build
npm run format:check
```

手工检查：

1. 网页登录与退出
2. 文件上传、下载、目录、移动和删除
3. 笔记创建、编辑、刷新与目录移动
4. 网页日历与 CalDAV 客户端双向同步
5. WebDAV 客户端的上传、重命名和锁
6. 设备页面撤销其他会话

## 回滚原则

- Worker 与 Pages 可以分别回滚到上一部署。
- D1 migration 默认只做向前变更；上线前应确认变更兼容旧代码。
- R2 数据迁移优先复制验证，不要直接批量移动或删除生产对象。
