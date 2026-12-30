import { defineMessages } from '../i18n';
export const testAccountText = defineMessages({
	binaryUpload: {
		zh: '请在测试账户上传 UTF-8 编码的文本、Markdown、JSON 或 XML 文件。',
		en: 'Choose a UTF-8 text, Markdown, JSON or XML file for the test workspace.',
	},
	fileLimit: {
		zh: '测试账户的单个文件上限为 2 MiB，请选择较小的文件。',
		en: 'Choose a file up to 2 MiB for the test workspace.',
	},
	storageLimit: {
		zh: '本机测试空间已满，请整理测试数据后重试。',
		en: 'Test storage is full. Free up space in the test workspace and try again.',
	},
	nameConflict: {
		zh: '这里已有同名项目，请换个名称。',
		en: 'An item with this name already exists here. Choose another name.',
	},
	folderConflict: {
		zh: '请先移动或重命名同名子目录，再解散这个目录。',
		en: 'Move or rename the conflicting subfolders before dissolving this folder.',
	},
	chooseDestination: {
		zh: '请在当前目录及其子目录之外选择一个目标。',
		en: 'Choose a destination outside the current folder and its subfolders.',
	},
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
