import { defineMessages } from '../i18n';
export const testAccountText = defineMessages({
	calendar: { zh: '本地日历', en: 'Local calendar' },
	localOnly: {
		zh: '欢迎使用 TrueSpace！\n\n新建一个文件夹，把这份文件移进去，再试试重命名和下载。\n\n测试数据保存在本机，退出测试账户时清空。',
		en: 'Welcome to TrueSpace!\n\nCreate a folder, move this file into it, then try renaming and downloading it.\n\nTest data is stored on this device and cleared when you sign out.',
	},
	title: { zh: '我的第一张便签', en: 'My first note' },
	intro: {
		zh: '## 今日计划\n\n- [ ] 写下今天最重要的一件事\n- [ ] 给它留出一段专注时间\n\n## 随手记\n\n在这里记下一个想法。用 **粗体** 标出重点，再试试勾选上面的任务。',
		en: '## Today’s plan\n\n- [ ] Pick a priority for today\n- [ ] Set aside time to focus on it\n\n## Quick notes\n\nJot down an idea here. Use **bold** for emphasis and try checking off a task above.',
	},
});
