# TrueSpace 中英文界面评审

Web 和 Windows 桌面端共用前端。当前建议保留 TypeScript 词表和浏览器原生 `Intl`，先统一术语、整句消息和布局测试。已有文案按功能逐步迁移。

## 文案与布局

| 场景       | 中文                   | English                           | 布局与交互                                         |
| ---------- | ---------------------- | --------------------------------- | -------------------------------------------------- |
| 侧栏标题   | 文件、日历、便签、书签 | Files, Calendar, Notes, Bookmarks | 模块名单行显示，操作按钮保留完整的可访问名称。     |
| 设置标签   | 设备、关于             | Devices, About                    | 详情放在面板内，窄屏切换时让当前标签滚入视区。     |
| 登录       | 使用测试账户           | Try a test account                | 数据存放位置单独说明。语言入口显示目标语言的自称。 |
| 上传结果   | 已上传 1 个文件        | Uploaded 1 file                   | 按语言生成整句，覆盖 0、1、多个及部分失败。        |
| 便签工具栏 | 总结、润色             | Summarize, Polish                 | 窄屏先省去重复装饰图标，保留操作名和触控区域。     |

短词翻译后可能增长数倍。导航优先选短词，正文、错误和确认提示允许自然换行。长文件名可以在列表中省略，详情中须能读取完整值。增加更长的语言时，可将低频操作收入更多菜单，避免挤掉标题或缩小字体。[W3C 关于翻译长度](https://www.w3.org/International/articles/article-text-size.en.html)

## 后续优先级

1. **优先处理用户会看到的错误。** `src/pages/calendarAi.ts` 在解析失败时可把英文校验详情传给界面。建议由解析器提供稳定错误码，界面按语言提示下一步。例如计划超过上限时，显示“每次最多修改 20 项日程，请缩小日期范围。”区分请求失败、计划无效和部分应用。
2. **按模块收拢消息。** 本次扫描在 32 个非测试文件中发现 278 处直接比较 `locale` 与中英文常量的表达式，其中包含日期格式等逻辑。优先整理文件、便签编辑器、侧栏和日历。公共词汇通过 `src/i18n.ts` 读取，动态句子参照 `src/pages/fileMessages.ts` 传入数量、名称等参数，允许各语言调整语序。给词表增加双向键一致性检查。[W3C 关于组合消息](https://www.w3.org/International/articles/composite-messages/index.en.html)
3. **分开管理界面语言与地区格式。** 沿用“用户选择优先，浏览器偏好其次，默认英文”，切换时同步根元素的 `lang`。统一日期、时间与数字的格式化入口，同语言时尽量保留用户地区与时钟偏好，例如 en-GB。协议日期、DAV 路径、事件标识和已保存内容保持原值。[W3C 页面语言声明](https://www.w3.org/International/questions/qa-html-language-declarations.en.html) · [ECMA-402](https://tc39.es/ecma402/)
4. **按需求引入工具。** 增加多语种、按页加载词表或需要回退机制时，评估 [i18next](https://www.i18next.com/overview/typescript)。若译者需要维护复杂的复数、选择分支和参数语序，评估 [ICU MessageFormat](https://unicode-org.github.io/icu/userguide/format_parse/messages/) 与 [FormatJS](https://formatjs.github.io/docs/intl-messageformat/)。当前两种语言无需同时引入两套运行库。

## 回归检查

- 在英文系统上切到中文并反向测试。检查登录页、设置、代码复制、日期、日程校验与上传提示，确认刷新后仍使用所选语言。
- 以 320 CSS 像素检查登录页、设置与编辑器，再测窄桌面侧栏和触屏侧栏。检查页面横向溢出、标题行数、按钮可见性和键盘焦点。需要二维布局的日历网格与普通表单分开评估。[WCAG 2.2 重排](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html)
- 后续在测试构建中加入伪本地化。先将标签加长约一半，对极短词另测数倍长度，并覆盖长文件名和连续网址。检查浅色、深色及强制配色下的标志、文字和选中态。
