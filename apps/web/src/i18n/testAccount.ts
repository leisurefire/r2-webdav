import { defineMessages } from '../i18n';
export const testAccountText = defineMessages({
	calendar: { zh: '本地日历', en: 'Local calendar' },
	localOnly: { zh: '测试数据仅保存在此浏览器中。', en: 'This test workspace is stored only in this browser.' },
	title: { zh: '本地测试空间', en: 'Test workspace' },
	intro: {
		zh: '更改仅保存在此浏览器中。测试账户不会连接后端或 AI 服务。',
		en: 'Changes stay in this browser. The test account never connects to the backend or AI services.',
	},
});
