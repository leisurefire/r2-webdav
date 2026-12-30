# 本地开发

仓库是 npm workspaces 管理的 TypeScript monorepo。

```text
apps/dav-worker/    WebDAV、CalDAV、JSON API Worker
apps/web/           Vite SPA 与 Pages Functions
packages/shared-types/  前后端共享 API 类型
```

## 环境准备

使用仓库固定的 Node.js 22.22.2（工具链也支持 Node.js 24.15.0+ 和 Node.js 26+）：

```bash
npm ci
```

创建 `apps/dav-worker/.dev.vars`：

```dotenv
USERNAME=admin
PASSWORD=change-me
```

如 Worker 不在 Vite 默认预期地址，创建 `apps/web/.env.local`：

```dotenv
VITE_API_BASE=http://localhost:8787
```

## 启动 Worker 与前端

在两个终端中运行：

```bash
npm run dev
```

```bash
npm run dev:web
```

默认地址：

- Worker：`http://localhost:8787`
- Vite：`http://localhost:5173`

Vite 开发服务器不会执行 Pages Functions，因此本地测试 Notes API 时，应先构建前端，再从 `apps/web` 启动 Pages 开发服务器：

```bash
npm run build -w @r2-webdav/web
cd apps/web
npx wrangler pages dev dist
```

## 数据与绑定

Worker 的本地 R2 由 Wrangler 模拟。D1 schema 以 `apps/dav-worker/migrations/` 为准，不要只依赖运行时幂等初始化，因为 Pages Functions 不负责建表。

新增 migration 后同时检查：

- Worker 测试环境能应用 schema
- Pages Functions 类型与查询兼容
- 旧版本代码是否仍能读取迁移后的数据库

## 质量检查

```bash
npm run audit
npm run verify
```

发布门禁依次检查格式、所有 workspace 的 TypeScript 类型和测试，并实际构建独立根路径站点、GitHub Pages 子路径站点、Web App 内嵌站点与 SPA。Worker 集成测试运行在 Cloudflare Workers Vitest pool，并使用隔离的 R2 binding。GitHub Actions 会在 push 和 pull request 上运行该门禁，并拒绝 npm 所有严重级别的依赖公告，包括开发依赖。WebDAV 的 `basic`、`copymove`、`props` 与 `locks` Litmus 套件需要已部署的预发布端点，当前仍属于发布前检查而非 CI workflow；编辑器基准测试只在 `MODE=benchmark` 时运行，不属于默认门禁。

本地安装命令须在仓库根目录执行，以同时安装 Web 构建使用的站点 workspace。Cloudflare Pages 的构建目录为 `apps/web` 时只安装 Web workspace，因此 Web 包也须声明站点使用的固定 VitePress 版本。升级 Node 时须同步更新根目录与 `apps/web` 中的 `.node-version`。依赖变更须同步提交 `package-lock.json`。根目录 `overrides` 只为固定版本的 jsdom 和 Workers 测试池 Miniflare 覆盖安全补丁；父依赖已锁定修复版本且审计、发布门禁通过后再移除。升级 esbuild 或 workerd 时，还须检查 `allowScripts` 中固定版本的安装脚本声明。

## 模块边界

- `apps/dav-worker/src/webdav`：WebDAV 方法与 XML 响应
- `apps/dav-worker/src/caldav`：CalDAV 发现、REPORT 与 iCalendar
- `apps/dav-worker/src/api`：浏览器使用的 JSON API
- `apps/dav-worker/src/auth`：Basic、Cookie、Bearer 与会话
- `apps/web/src/pages`：文件、日历、登录、设备、设置页面
- `apps/web/src/notes`：便签缓存、同步、搜索、目录树与编辑器

JSON API 应复用协议层相同的存储与鉴权逻辑，避免形成两套行为不一致的数据实现。
