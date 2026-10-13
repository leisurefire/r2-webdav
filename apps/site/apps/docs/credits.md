---
title: 关于与致谢
description: TrueSpace 使用的开源项目、图标、字体及授权说明
---

<script setup>
import { withBase } from 'vitepress';
</script>

# 关于与致谢

TrueSpace 是文件、便签与日历工作区。感谢开源社区提供的代码、图标和基础能力。以下许可适用于对应的第三方内容。

## 使用的项目

| 项目                                                                                                           | 用途                       | 许可                  |
| -------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------- |
| [Lobe Icons](https://github.com/lobehub/lobe-icons)                                                            | AI 服务商图标              | MIT                   |
| [Lucide](https://github.com/lucide-icons/lucide) / [Feather](https://github.com/feathericons/feather)          | 界面及提示框图标           | ISC / MIT             |
| [CodeMirror](https://github.com/codemirror/dev) / [Lezer](https://github.com/lezer-parser)                     | 便签编辑与语法解析         | MIT                   |
| [Marked](https://github.com/markedjs/marked)                                                                   | Markdown 渲染              | MIT                   |
| [DOMPurify](https://github.com/cure53/DOMPurify)                                                               | HTML 安全净化              | MPL-2.0 OR Apache-2.0 |
| [KaTeX](https://github.com/KaTeX/KaTeX)                                                                        | 数学公式与字体             | MIT                   |
| [lunar-typescript](https://github.com/6tail/lunar-typescript)                                                  | 农历与节气                 | MIT                   |
| [ical.js](https://github.com/kewisch/ical.js)                                                                  | iCalendar 数据处理         | MPL-2.0               |
| [xmldom](https://github.com/xmldom/xmldom)                                                                     | DAV XML 解析               | MIT                   |
| [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)、[Zod](https://github.com/colinhacks/zod)    | MCP 工具与校验             | MIT                   |
| [Tauri](https://github.com/tauri-apps/tauri)、[window-vibrancy](https://github.com/tauri-apps/window-vibrancy) | Windows 桌面宿主与窗口材质 | MIT OR Apache-2.0     |
| [VitePress](https://github.com/vuejs/vitepress)、[Vue](https://github.com/vuejs/core)                          | 产品文档                   | MIT                   |
| [Inter](https://github.com/rsms/inter)                                                                         | 文档字体                   | OFL-1.1               |

## 历史参考

早期 WebDAV 实现参考并沿用了 [abersheeran/r2-webdav](https://github.com/abersheeran/r2-webdav) 的部分代码（上游目前采用 Apache-2.0）。TrueSpace 的架构与功能此后已大幅演进；此处仅标注相应代码的历史来源，不将整个项目套用上游许可证。

## 版权与许可全文

品牌名称与标识归各自权利人所有，不表示其认可或背书。下列文件保留版权信息、完整许可、依赖版本及源码链接，涵盖运行时和相关构建依赖，具体范围见文件开头。MPL 组件源码可通过其中的精确版本链接获取。

- <a :href="withBase('/legal/references-licenses.txt')">参考项目、图标、字体及补充授权全文</a>
- <a :href="withBase('/legal/npm-licenses.txt')">JavaScript 依赖授权全文</a>
- <a :href="withBase('/legal/native-licenses.txt')">Windows 原生依赖授权全文</a>
- <a :href="withBase('/legal/THIRD_PARTY_NOTICES.md')">来源核对、适用范围与维护说明</a>

网页版和 Windows 客户端都可通过 **设置 → 关于与致谢** 查看许可全文。Windows 安装包内附这些文本，可离线阅读。
