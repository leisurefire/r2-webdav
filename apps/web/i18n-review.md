# TrueSpace 中英文界面评审

Web 和 Windows 桌面端共用前端。界面使用分模块的 TypeScript 词表和原生 `Intl`。本轮调整将 Web 源码中直接比较 `locale` 与中英文常量的表达式从 278 处减至 12 处。剩下的判断用于语言选择、地区格式和农历等规则。该统计仅衡量分散的语言判断。

## 文案与布局

| 场景       | 中文                   | English                           | 布局与交互                                         |
| ---------- | ---------------------- | --------------------------------- | -------------------------------------------------- |
| 侧栏标题   | 文件、日历、便签、书签 | Files, Calendar, Notes, Bookmarks | 模块名单行显示，操作按钮保留完整的可访问名称。     |
| 设置标签   | 设备、关于             | Devices, About                    | 详情放在面板内，窄屏切换时让当前标签滚入视区。     |
| 登录       | 使用测试账户           | Try a test account                | 数据存放位置单独说明。语言入口显示目标语言的自称。 |
| 上传结果   | 已上传 1 个文件        | Uploaded 1 file                   | 按语言生成整句，覆盖 0、1、多个及部分失败。        |
| 便签工具栏 | 总结、润色             | Summarize, Polish                 | 窄屏先省去重复装饰图标，保留操作名和触控区域。     |

短词翻译后可能增长数倍。导航优先选短词，正文、错误和确认提示允许自然换行。长文件名可以在列表中省略，详情中须能读取完整值。增加更长的语言时，可将低频操作收入更多菜单，避免挤掉标题或缩小字体。[W3C 关于翻译长度](https://www.w3.org/International/articles/article-text-size.en.html)

## 实现与维护

- **词表**。公共词条放在 [i18n.ts](src/i18n.ts)，业务词条按模块放在 [i18n/](src/i18n/)。每个键同时声明中英文，类型检查会核对两种语言的参数名以及调用时传入的参数。按整句翻译，允许调整语序。向 HTML 插入含用户输入的翻译结果时仍需转义。[W3C 关于组合消息](https://www.w3.org/International/articles/composite-messages/index.en.html)
- **错误提示**。[日历方案校验](src/i18n/calendarErrors.ts)使用稳定的错误码，保留内部诊断。请求失败、无效方案、全部失败、部分应用以及写入后刷新失败分别处理。常见接口错误通过[共享提示](src/i18n/errors.ts)显示。
- **语言和地区**。用户保存的选择优先，其次按浏览器偏好依次查找支持的语言，默认英文。切换时同步页面的 `lang`。展示时间和数值时，[格式化入口](src/i18n/format.ts)优先沿用匹配语言的地区和时钟偏好，例如 en-GB 或 en-US-u-hc-h23。协议日期、DAV 路径、事件标识与用户内容保持原值。[W3C 页面语言声明](https://www.w3.org/International/questions/qa-html-language-declarations.en.html) · [ECMA-402](https://tc39.es/ecma402/)
- **布局**。侧栏标题保持单行，空间不足时操作组可换到下一行。导航栏保留所有图标，较长的活动标签可省略，按钮保留完整可访问名称。移动编辑器让格式和 AI 操作按组换行。
- **工具取舍**。当前中英文界面可用类型化词表和原生格式化完成。需要第三种语言、词表回退或翻译平台集成时优先评估 [i18next](https://www.i18next.com/overview/typescript)。若需要译者直接维护多种复数和嵌套选择分支，可采用 [ICU MessageFormat](https://unicode-org.github.io/icu/userguide/format_parse/messages/) 与 [FormatJS](https://formatjs.github.io/docs/intl-messageformat/)。本次保留现有两种界面语言。

## 回归检查

在仓库根目录执行 `npm run verify` 做类型检查、单元测试和构建。另执行 `npm run test:i18n -w @r2-webdav/web` 检查真实浏览器排版。GitHub CI 包含这两步。

- 布局脚本通过开发依赖 playwright-core 调用已有的 Chrome、Chromium 或 Edge。非标准路径可设置 `CHROME_PATH`。默认不写截图，设置 `I18N_SCREENSHOTS` 可输出到本次验证目录。
- 使用隔离浏览器上下文和本地测试账户，阻断后端请求。测试英语、中文以及加长的伪本地化英语。短词字母加倍，较长文案约扩展一半。命名参数在扩展之后插入。
- 检查 320 CSS 像素登录页、设置和编辑器，检查触屏及窄桌面侧栏，覆盖长文件名、连续网址、明暗模式、强制配色、焦点和语言切换持久化。桌面布局通过浏览器加载桌面样式验证。[WCAG 2.2 重排](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html)
