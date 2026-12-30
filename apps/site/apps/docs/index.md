---
layout: home

hero:
  name: TrueSpace
  text: 文档中心
  tagline: 部署个人工作区，连接常用设备，管理文件、日历、便签和书签。
  actions:
    - theme: brand
      text: 快速开始
      link: /quick-start
    - theme: alt
      text: 部署指南
      link: /deploy

features:
  - title: 快速开始
    details: 准备 Cloudflare 资源，完成首次登录并试用四个工作区入口。
    link: /quick-start
    linkText: 开始阅读
  - title: 客户端连接
    details: 配置 WebDAV、CalDAV、rclone、DAVx5 与 Apple Calendar。
    link: /clients
    linkText: 查看地址
  - title: 开发参考
    details: 本地运行 Worker、Vite 与 Pages Functions，执行测试和数据库迁移。
    link: /development
    linkText: 进入开发
---

# 项目概览

TrueSpace 把文件、日历、便签和书签放在同一个工作区。每套部署供一个人使用，服务和数据都在你的 Cloudflare 账户中。你可以使用浏览器或 Windows 客户端，也可以用 WebDAV 和 CalDAV 连接常用设备。

## 组成

| 组件            | 职责                                          | 数据                             |
| --------------- | --------------------------------------------- | -------------------------------- |
| DAV Worker      | WebDAV、CalDAV、文件/日历/会话 JSON API、鉴权 | 读写 R2 与 D1                    |
| Pages SPA       | 文件、日历、便签、书签、设备与设置界面        | 通过 API 访问                    |
| Pages Functions | 同源 Notes API                                | D1 中的便签和目录                |
| R2 Bucket       | 文件对象、目录元数据与 `.ics` 日历对象        | `fs/default/`、`caldav/default/` |
| D1              | 会话、便签、便签目录与 AI 对话                | `NOTES_DB`                       |

## 连接与存储

- WebDAV 客户端从 `/` 访问文件，对应 R2 的 `fs/default/`。导入的书签备份保存在该目录下的 `bookmarkhub.json`。
- CalDAV 客户端通过 HTTPS 连接 Worker，发现日历、查询和同步日程。
- 在「设置」的「设备管理」中查看最近访问时间，或让其他设备退出登录。浏览器会话连续 30 天没有活动时过期。
- 便签由 Pages Functions 读写。请为 Worker 和 Pages 绑定同一个 D1 数据库，并随网页发布便签接口。
- 网页上传每个文件时使用一次请求。传输大文件前，请核对 Cloudflare 的单次请求大小限制和客户端设置。

## 下一步

首次部署请阅读[快速开始](/quick-start)。[部署指南](/deploy)介绍资源绑定、自定义域名、CORS 和数据迁移。
