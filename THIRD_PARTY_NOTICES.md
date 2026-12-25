# 第三方来源与致谢

TrueSpace 使用了下列第三方代码、素材和工具。本文件说明各项内容的来源及适用范围，不为 TrueSpace 整体选择或变更许可证。各第三方内容继续遵循其自身的授权条款。

## 历史代码来源

早期 WebDAV 实现参考并沿用了 [abersheeran/r2-webdav](https://github.com/abersheeran/r2-webdav) 的部分代码。TrueSpace 此后已在架构、界面和功能上大幅演进；这项致谢仅说明相应代码的历史来源。

- 本仓库保留了始于 `9a772f7733e189af7164f076edc27691f71b130c`（2023-11-27）的历史。`apps/dav-worker/src/webdav/index.ts` 仍有可以通过 Git 历史追溯的实现。
- 当前 Worker 已修改文件键空间、认证、路径校验、条件写入、复制/移动、锁及错误处理，不能视为原项目的原样分发。
- 上游于 `172e24245065fa3b84538a40a0cbe398007290fc`（2026-09-30）添加 Apache-2.0 文本；历史导入时没有独立 LICENSE 文件。这里保留[当前上游文本](third-party/upstream/r2-webdav-Apache-2.0.txt)，不据此给新模块整体标注 Apache-2.0。

## 复制的图标与字体

| 项目                                                                                                  | 使用范围                                                               | 许可与证据                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Lobe Icons](https://github.com/lobehub/lobe-icons)                                                   | `apps/web/public/ai-providers/` 的 17 个 SVG                           | MIT，Copyright (c) 2023 LobeHub。逐文件与 `bcdb7c82792a854c2967f7328e11a30205ea584d` 的 `packages/static-svg/icons/` 比对，去除首尾空白后完全一致；本地 `amazon.svg` 对应上游 `bedrock.svg`。 |
| [Lucide](https://github.com/lucide-icons/lucide) / [Feather](https://github.com/feathericons/feather) | 界面图标，以及 Markdown callout 中与 Feather 相同或改写的内联 SVG 路径 | Lucide ISC；Feather MIT。保留 Lucide 许可中的 Feather 版权说明，并附 Feather 完整 MIT 文本。                                                                                                  |
| [KaTeX](https://github.com/KaTeX/KaTeX)                                                               | 公式渲染及其随包字体                                                   | MIT，按已安装版本保留版权及许可全文。                                                                                                                                                         |
| [Inter](https://github.com/rsms/inter)                                                                | VitePress 默认主题携带的文档字体                                       | SIL Open Font License 1.1；附 Inter 上游文本。                                                                                                                                                |

AI 服务商图标及 GitHub 等品牌名称、标识用于识别相应产品，商标权仍归各自权利人所有，不表示其认可或背书。本次在本地历史中未找到 TrueSpace 标识的第三方来源记录，未为其虚构开源素材归属。兼容 Obsidian 风格的 Markdown 语法、通用界面风格或协议实现本身不等于使用了对方代码；本次没有据此虚构许可证归属。

## 软件依赖

| 项目                              | 使用范围                             | 上游声明                                   |
| --------------------------------- | ------------------------------------ | ------------------------------------------ |
| CodeMirror 6、Lezer               | 便签编辑、Markdown 语法树及高亮      | MIT                                        |
| Marked                            | Markdown 渲染                        | MIT                                        |
| DOMPurify                         | HTML 净化                            | MPL-2.0 OR Apache-2.0                      |
| lunar-typescript                  | 农历、节气                           | MIT                                        |
| ical.js                           | Worker 的 iCalendar 解析与生成       | MPL-2.0                                    |
| xmldom                            | DAV XML 处理                         | MIT                                        |
| MCP TypeScript SDK、Zod           | MCP 协议与输入校验                   | MIT                                        |
| Tauri 及官方插件、window-vibrancy | Windows 宿主、原生窗口与系统集成     | MIT OR Apache-2.0                          |
| reqwest、Tokio、serde、keyring 等 | 原生网络、异步任务、序列化及凭据存储 | 具体版本与授权表达式见原生依赖全文         |
| VitePress、Vue、Shiki 等          | 产品文档及高亮                       | 具体版本与授权表达式见 JavaScript 依赖全文 |

完整清单保留原始版权人、许可证正文、版本和源代码链接；并列的 `OR` 表示上游提供的许可选择，`AND` 表示同时适用，不应一律简化成 MIT。

- [JavaScript 依赖全文](third-party/npm-licenses.txt)：锁定的生产依赖及传递依赖，另含 VitePress/Vue 的常规依赖闭包。排除可选的平台构建二进制及无关的测试/构建工具；清单包含服务端、文档及打包时可能被裁剪的组件，不表示它们都进入每个客户端。
- [Windows 原生依赖全文](third-party/native-licenses.txt)：Cargo 锁定的 Windows x64 解析图，含构建依赖；不将其他操作系统的专有依赖误报为 Windows 分发内容。
- [参考项目、素材及补充文本](third-party/references-licenses.txt)：原始上游授权副本；[来源索引](third-party/upstream/sources.json) 记录固定版本或提交。

未直接修改 npm / Cargo 包中的第三方实现。MPL 组件的可获取源码通过清单中的精确版本链接提供，例如 [ical.js 2.2.1](https://www.npmjs.com/package/ical.js/v/2.2.1) 和 [selectors 0.41.0](https://crates.io/crates/selectors/0.41.0)。分发改过的 MPL 覆盖文件时，应同步提供相应修改源码，不能只链接原版。

## 展示与维护

- Web 和 Windows 客户端：**设置 → 关于与致谢**，显示用途、项目链接和可展开的本地授权全文。
- 产品站与文档：页脚的**关于与致谢**入口，提供相同声明及全文下载。
- 源码：本文件和 `third-party/`；桌面安装包携带同一份前端资源，不依赖在线 GitHub 页面显示许可。

更新依赖后执行 `npm ci`，然后运行：

```sh
npm run licenses:generate
# 已安装锁定 Rust 工具链并 cargo fetch --locked 后，在 Windows 上生成原生清单：
npm run licenses:generate:native
npm run licenses:check
```

生成器遇到缺少授权正文会失败。少数上游包未随包附 LICENSE，使用 `third-party/*-overrides.json` 指向已核对的上游副本；不要仅凭 SPDX 名称捏造版权信息。CI 校验输入与全文摘要；更新生成器、引用素材或补充授权后也应重新生成并复核清单。
