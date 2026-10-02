# MCP 接入与安全边界

第一阶段提供 Worker 上的 `https://dav.example.com/mcp`，让第三方 AI 通过明确授予的权限上传小文件、管理便签和修改日程。当前生产配置已设置 `MCP_ENABLED = "true"`；部署前必须先完成数据库迁移。未配置该变量或设置为 `"false"` 时，MCP 入口关闭。

## 架构选择

- 使用官方 `@modelcontextprotocol/sdk@1.31.0` 的 Web Standard Streamable HTTP transport。每个请求创建独立 server/transport，返回 JSON，结束后关闭，不保留连接或会话，也不需要 Durable Objects。锁定的 SDK 协商 `2025-11-25` 及其支持的旧版本；本阶段没有实现 `2026-07-28` 的新发现协议。
- MCP 是现有业务服务的权限适配层。文件写入仍通过 DAV 的锁、租约和条件写入；日程复用 JSON API；便签服务从 Pages 路由提取到 `apps/dav-worker/src/notes/index.ts`，Pages 与 MCP 共享版本冲突校验。
- 使用手动签发的独立 bearer token。本阶段没有 OAuth 授权页面或动态客户端注册，不宣称支持必须使用 OAuth 的客户端。第三方 AI 不应得到账号密码或浏览器 session。
- 服务不访问工具参数中的外部网址、不执行 shell，也不读取 AI 客户端本机路径。上传内容由客户端读取后传入。

## 部署与签发

先对本地或预发布环境验证，再启用生产环境。以下命令需要在仓库根目录执行；它们是操作说明，不代表已经部署。

```sh
# 本地迁移、启动
npx wrangler d1 migrations apply notes --local
npm run dev

# 部署环境先执行迁移（包含 0009_mcp_tokens.sql）
npx wrangler d1 migrations apply notes --remote
```

将目标 Worker 配置的 `MCP_ENABLED` 改为 `"true"` 后部署。缺少迁移时 MCP 返回 503，拒绝执行；不会在 AI 请求中自动建表。已有浏览器登录仍负责令牌管理。

| 方法和路径                           | 用途                                 |
| ------------------------------------ | ------------------------------------ |
| `POST /api/v1/auth/mcp-tokens`       | 签发，明文 token 仅返回一次          |
| `GET /api/v1/auth/mcp-tokens`        | 查询名称、授权、有效期和最近使用时间 |
| `DELETE /api/v1/auth/mcp-tokens/:id` | 撤销，后续请求立即失效               |

管理接口使用现有浏览器 session cookie 或 session bearer；MCP token 无法访问这些接口。Cookie 写请求必须通过现有 Origin 校验。可通过已经登录的网页/API 调用签发接口，请求体示例：

```json
{
	"name": "my-codex",
	"scopes": ["files:read", "files:write", "notes:read", "notes:write", "calendar:read", "calendar:write"],
	"filePrefix": "ai",
	"calendarIds": ["default"],
	"expiresInDays": 7
}
```

响应的 `data.token` 应保存在客户端进程环境变量 `R2_WEBDAV_MCP_TOKEN` 中；勿写入 Git、聊天内容或 URL。不同 AI 客户端分别签发，便于独立撤销。默认有效期 7 天，允许 1–90 天；每个账号最多 20 个有效令牌。数据库仅存储 SHA-256 摘要，令牌包含 256 位随机秘密。撤销不取消已经开始执行的请求。

## 客户端配置

Codex 的 `~/.codex/config.toml`：

```toml
[mcp_servers.r2_webdav]
url = "https://dav.example.com/mcp"
bearer_token_env_var = "R2_WEBDAV_MCP_TOKEN"
```

Claude Code 的 `.mcp.json`（配置中仅保留环境变量引用）：

```json
{
	"mcpServers": {
		"r2-webdav": {
			"type": "http",
			"url": "https://dav.example.com/mcp",
			"headers": {
				"Authorization": "Bearer ${R2_WEBDAV_MCP_TOKEN}"
			}
		}
	}
}
```

启动客户端前设置环境变量，替换为自己的 Worker 域名。此阶段验证了官方 SDK 客户端的握手、工具发现和调用；上述两款产品的实际登录环境仍需要端到端验收。配置依据：[Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli)、[Claude Code MCP](https://code.claude.com/docs/en/mcp)。

## 权限与工具

| 授权              | 可见工具                                         | 资源范围                           |
| ----------------- | ------------------------------------------------ | ---------------------------------- |
| `files:read`      | `files_list`                                     | 指定 `filePrefix` 目录及子目录     |
| `files:write`     | `files_upload`, `files_create_directory`         | 同上；不能覆盖目录根节点           |
| `notes:read`      | `notes_list`, `notes_get`                        | 该账号全部便签，含归档便签         |
| `notes:write`     | `notes_create`, `notes_update`                   | 该账号全部便签，可归档、置顶、移动 |
| `notes:delete`    | `notes_delete`                                   | 单独授权永久删除                   |
| `calendar:read`   | `calendar_list`, `calendar_list_events`          | 明确列出的 `calendarIds`           |
| `calendar:write`  | `calendar_create_event`, `calendar_update_event` | 同上                               |
| `calendar:delete` | `calendar_delete_event`                          | 同上，单独授权永久删除             |

未授权工具不出现在列表中，直接调用同样被拒绝。文件权限要求非根目录、规范化的路径；日程权限要求显式日历列表。便签尚无文件夹级授权，只有需要访问全部便签时才授予对应权限。写授权不自动授予读取或删除授权。

文件覆盖必须给出当前精确 ETag，省略则仅允许新建。便签修改和删除必须给出最近读取的 `updatedAt`。日程修改和删除必须同时给出 UID、resourceName 和精确 ETag；拒绝 `*` 或多值 ETag。日程修改是 patch，保留未指定字段，复杂循环事件交由 CalDAV 编辑。创建日程只支持普通公历事件。

新便签和日程要求客户端生成 UUID。响应丢失后可用同一个 ID 检查已有结果，避免重复创建。条件失败时应重新读取并让用户决定如何合并，不能用新版本号盲目覆盖。网络超时可能发生在写入提交后，因此不承诺 exactly-once，也不自动重试写入。

工具的 `destructiveHint` 和服务端说明帮助客户端展示确认，但不能强制第三方客户端弹窗。实际强制边界是 token scope、目录/日历限制和版本校验。读取内容被视为不可信数据；这些机制不能保证模型不受提示注入影响，敏感账号宜从只读 token 开始。

## 工作量与稳定性限制

| 项目         | 第一阶段限制                                                    |
| ------------ | --------------------------------------------------------------- |
| 调用频率     | 每令牌每固定分钟 60 个已认证请求，D1 原子更新，返回 Retry-After |
| JSON 请求体  | 512 KiB，读取流时计数，不依赖 Content-Length                    |
| 文件上传     | 解码后最多 256 KiB，标准 base64，仅适合小文件                   |
| 文件列表     | 每页最多 100 项，一次 R2 list，支持 cursor                      |
| 便签列表     | 仅元数据，每页最多 50 项，正文按需读取                          |
| 日程查询     | 必须指定不超过 93 天的范围，继承现有扫描/读取字节和并发上限     |
| 工具结果     | 序列化业务结果最多 1 MiB；文本与 structuredContent 各含一份     |
| 连接和批处理 | 不提供 GET SSE 流、不保留 MCP session、不接受 JSON-RPC batch    |

所有 MCP 请求仅接受独立 Authorization bearer；拒绝浏览器 cookie、Basic 和普通 session。远程要求 HTTPS；本地开发仅允许 loopback HTTP。只要请求携带 Origin 就进行精确校验，包括预检和只读请求。响应为 no-store。

每个工具执行记录 token ID、固定工具名、耗时和成功/失败状态，不记录令牌、参数或正文。日志沿用 Worker observability，不构成事务性审计账本。令牌查询实时访问 D1，无权限缓存；认证和限流存储不可用时拒绝执行。每令牌限流不是全站 DDoS 防护，公网生产仍需按实际流量配置边缘防护。

本地集成测试不能证明生产吞吐量或端到端延迟。本阶段没有对远程 R2/D1 进行负载测试；部署前应测量冷启动、p95 延迟、D1 查询量和 R2 操作量，再决定是否需要调整限额。

## 后续阶段

1. 设置页增加令牌签发、范围选择、撤销和调用记录界面；增加便签文件夹级授权。
2. 大文件采用短期、单用途、路径/大小绑定的上传凭证与流式数据通道，避免 base64 进入模型上下文。需要支持重试、上传校验、取消和过期清理。
3. 增加 OAuth 2.1/PKCE 与明确的授权界面，以及新协议版本协商测试。
4. 完成 Codex、Claude Code 真实客户端验收、并发负载测试和生产监控基线后再扩大使用范围。

协议依据：[Streamable HTTP 2025-11-25](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。
