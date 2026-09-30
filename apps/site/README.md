# TrueSpace Site

项目官网为静态 HTML，文档由 VitePress 构建。官网与文档站共用 `apps/site/assets/theme.css` 和 `apps/site/assets/site-shell.js`，设计令牌与主应用保持一致。

## 目录

- `apps/site`：官网、共享主题、品牌组件与 404 模板
- `apps/docs`：VitePress 文档与 OpenAPI 源文件
- `scripts/assemble.mjs`：将文档构建产物组装到 `apps/site/docs`
- `scripts/build-root.mjs`：生成根路径部署产物
- `scripts/build-gh.mjs`：生成 GitHub Project Pages 产物

## 路由

- `/about/`：产品介绍（与 Web App 同一 Pages 项目）
- `/about/docs/`：文档首页
- `/about/docs/quick-start`：Quick Start
- `/about/docs/deploy`：Deploy
- `/about/docs/clients`：客户端连接
- `/about/docs/development`：本地开发
- `/about/docs/api/server`：JSON API

## 命令

```bash
# 先在仓库根目录执行 npm ci，再进入 apps/site 运行以下命令
npm run dev          # 独立构建后在 http://127.0.0.1:4321 预览
npm run docs:dev     # 在 http://127.0.0.1:5173 单独开发文档
npm run build        # 根路径部署
npm run build:embed  # 构建到 /about 并交给 apps/web 的 public 目录
npm run build:gh     # GitHub Pages，默认 SITE_BASE=/r2-webdav
```

常规部署无需单独发布本目录。根目录的 `npm run build` 会先执行 `build:embed`，将生成结果同步到 `apps/web/public/about`，再构建 Web App。

Cloudflare 将 Root Directory 设为 `apps/web` 时，只安装 Web workspace 的依赖。Web 包保留与站点包相同版本的 VitePress devDependency，以便在 `npm run build` 开始时执行站点 workspace 的 `build:embed`。不要移除这一部署所需的声明。`apps/web/.node-version` 为 Pages 固定 Node 版本，升级时须与根目录 `.node-version` 同步。因此只需提交 Markdown 源文件，不要提交 `apps/web/public/about` 生成目录。

VitePress 只用于构建；部署结果是纯 HTML、CSS 和 JavaScript，不需要常驻 Node 服务。

“打开应用”入口由 `apps/site/apps/site/assets/site-config.js` 统一配置。留空时，根路径和 `/about` 嵌入构建会指向当前域名的
`/files`，GitHub Project Pages 等其他子路径构建会隐藏入口；若介绍站与应用不在同一域名，请配置绝对 HTTP(S) URL
或以 `/` 开头的站内路径。
