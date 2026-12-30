# 快速开始

本指南带你部署 TrueSpace，登录后可以管理文件、日历、便签和书签。自定义域名、旧数据迁移和上线检查见[部署指南](/deploy)。

::: tip 先体验工作区
在已部署的登录页选择「使用测试账户」即可试用。测试数据保存在当前设备，退出测试账户时会清空。需要跨设备访问时，请使用个人账户登录。
:::

## 前置条件

- Cloudflare 账号
- Node.js 22.22.2+（22.x）、Node.js 24.15.0+（24.x），或 Node.js 26+
- 一个 R2 Bucket
- 一个 D1 数据库
- 本仓库源码

::: warning 每套部署供一个人使用
固定用户 `default` 拥有这套部署的全部数据。请妥善保管登录凭据，为其他使用者各自部署独立的工作区。
:::

## 1. 安装依赖

```bash
git clone https://github.com/leisurefire/r2-webdav.git
cd r2-webdav
npm ci
npx wrangler login
```

## 2. 创建云端资源

```bash
npx wrangler r2 bucket create my-r2-webdav
npx wrangler d1 create notes
```

在仓库根目录的 `wrangler.toml` 中填写 R2 的 `bucket_name`。把 D1 返回的 `database_id` 同时写入该文件和 `apps/web/wrangler.toml`。Worker 和 Pages 都使用 `NOTES_DB` 绑定同一个数据库。

## 3. 设置登录凭据

```bash
npx wrangler secret put USERNAME
npx wrangler secret put PASSWORD
```

使用独立的长密码。WebDAV 与 CalDAV 客户端通过 HTTPS 使用这组凭据登录，网页登录后会获得随机会话令牌。

## 4. 迁移 D1

首次部署时，迁移会创建会话、便签、目录等数据表及相关索引。升级已有工作区时，请先按[迁移指南](/deploy#d1-迁移)备份数据库。

```bash
npm run db:migrate -w @r2-webdav/dav-worker
```

## 5. 部署 Worker

根目录 `wrangler.toml` 中的 R2、D1 和前端地址配置示例如下。

```toml
[[r2_buckets]]
binding = "bucket"
bucket_name = "my-r2-webdav"

[[d1_databases]]
binding = "NOTES_DB"
database_name = "notes"
database_id = "<your-database-id>"

[vars]
CORS_ORIGIN = "https://my-r2-webdav-ui.pages.dev"
```

```bash
npm run deploy:worker
```

记录 Worker 地址，例如 `https://my-r2-webdav.<subdomain>.workers.dev`。

## 6. 部署 Pages

把 Worker 地址写入 `apps/web/.env.production.local`。

```dotenv
VITE_API_BASE=https://my-r2-webdav.<subdomain>.workers.dev
```

从仓库根目录运行以下命令，一起发布网页和 Pages Functions。

```bash
npm run build -w @r2-webdav/web
npm run deploy:web -- --project-name my-r2-webdav-ui
```

打开 `https://my-r2-webdav-ui.pages.dev/login`，使用刚才设置的用户名和密码登录。

## 7. 验证

```bash
curl https://my-r2-webdav.<subdomain>.workers.dev/api/v1/health
```

服务运行正常时会返回以下内容。

```json
{ "ok": true, "data": { "status": "ok" } }
```

登录个人账户后，可以用示例数据试一试四个入口。

- **文件**　新建一个文件夹，在根目录上传文件。打开文件菜单，选择「移动到…」，进入新文件夹并点击「移动到这里」。刷新后打开文件查看内容。
- **日历**　点击日期标题跳转到指定日期，新建一条安排，切换到「日程」查看。
- **便签**　新建一条便签，在正文里写入关键词，保存后归档。输入关键词并选择「搜索全部便签」，打开归档结果查看正文。
- **书签**　已有书签时，先选择「下载书签备份」。选择「导入书签」，打开 BookmarkHub 导出的 JSON 备份。确认「替换并导入」会覆盖「我的文件」中的 `bookmarkhub.json` 和当前书签列表。导入后可按标题或网址搜索。

接下来可以按[客户端连接](/clients)配置 WebDAV 或 CalDAV。

## 常见问题

### 网页提示 CORS 错误

将 `CORS_ORIGIN` 设为浏览器地址栏中的 Pages 源地址，例如 `https://my-r2-webdav-ui.pages.dev`。填写到主机名或端口为止，修改后重新部署 Worker。

### 便签请求返回 500

先确认 Pages 和 Worker 绑定了同一个 `NOTES_DB`，再确认远端迁移已全部应用。

### 搜索全部便签时返回 404

确认部署产物包含 `apps/web/functions`。使用第 6 步的命令重新发布同一版本的网页和 Pages Functions，然后刷新页面。

### 能登录但看不到旧文件

当前文件前缀是 `fs/default/`。旧版直接保存在 Bucket 根目录的数据需要按[旧 Bucket 迁移](/deploy#旧-bucket-迁移)处理。
