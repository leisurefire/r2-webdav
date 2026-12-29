import { pseudoLocalize } from './i18n/pseudo';
import { tryGetLocalStorage } from './utils/storage';

export type Locale = 'en' | 'zh';
export function readLocale(): Locale {
	const stored = tryGetLocalStorage('r2_locale');
	if (stored === 'en' || stored === 'zh') return stored;
	for (const tag of [navigator.language, ...(navigator.languages ?? [])]) {
		const language = tag?.split('-')[0]?.toLowerCase();
		if (language === 'zh' || language === 'en') return language;
	}
	return 'en';
}

export let locale: Locale;
export function setLocale(next: Locale): void {
	locale = next;
	if (typeof document !== 'undefined') document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
}
type Translation = Record<Locale, string>;
type Fields<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Fields<Rest> : never;
type MatchingFields<T extends Translation> = [Fields<T['en']>] extends [Fields<T['zh']>]
	? [Fields<T['zh']>] extends [Fields<T['en']>]
		? T
		: never
	: never;
type Values = Record<string, string | number>;

// Keep each translation next to its counterpart. The compiler checks both languages,
// matching placeholder names and the arguments at every call site.
export function defineMessages<const T extends Record<string, Translation>>(
	entries: T & { [K in keyof T]: MatchingFields<T[K]> },
	language?: Locale,
) {
	function translate<K extends keyof T>(
		key: K,
		...args: Fields<T[K]['en']> extends never ? [] : [Record<Fields<T[K]['en']>, string | number>]
	): string {
		const text = entries[key][language ?? locale];
		const pattern = import.meta.env.MODE === 'pseudo' ? pseudoLocalize(text) : text;
		const values: Values | undefined = args[0];
		return values ? pattern.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) : pattern;
	}
	return translate;
}

const common = {
	workspace: { en: 'TrueSpace', zh: 'TrueSpace' },
	files: { en: 'Files', zh: '文件' },
	calendar: { en: 'Calendar', zh: '日历' },
	notes: { en: 'Notes', zh: '便签' },
	links: { en: 'Bookmarks', zh: '书签' },
	devices: { en: 'Devices', zh: '设备' },
	settings: { en: 'Settings', zh: '设置' },
	about: { en: 'About', zh: '关于' },
	filesDesc: { en: 'Browse and manage everything in your file space.', zh: '浏览和管理文件空间中的全部内容。' },
	calendarDesc: { en: 'Plan your schedule and keep your calendars in sync.', zh: '规划日程，并在不同设备间保持同步。' },
	notesDesc: { en: 'Capture ideas and keep the important ones close.', zh: '随手记录想法，并将重要内容置顶。' },
	devicesDesc: {
		en: 'Review and revoke every device signed in to this account.',
		zh: '查看并撤销此账户已登录的所有设备。',
	},
	settingsDesc: {
		en: 'Connection details and preferences for TrueSpace.',
		zh: '管理 TrueSpace 的连接信息与使用偏好。',
	},
	settingsConnection: { en: 'Connection', zh: '连接' },
	settingsLanguage: { en: 'Language', zh: '语言' },
	settingsLanguageHint: { en: 'Choose the language used across TrueSpace.', zh: '选择工作区界面使用的语言。' },
	settingsAi: { en: 'AI assistant', zh: 'AI 助手' },
	settingsAiHint: {
		en: 'Choose which model handles each AI action in the note editor.',
		zh: '为便签编辑器中的不同 AI 任务分别选择模型。',
	},
	aiActionCalendar: { zh: '日程规划', en: 'Calendar planning' },
	aiActionChat: { zh: '便签问答', en: 'Note Q&A' },
	aiActionGenerate: { en: 'Writing', zh: '写作' },
	aiActionSummarize: { en: 'Summarize', zh: '总结' },
	aiActionPolish: { en: 'Polish', zh: '润色' },
	aiActionRewrite: { en: 'Edit with AI', zh: '修改' },
	aiPullModels: { en: 'Refresh models', zh: '刷新模型' },
	aiPullModelsBusy: { en: 'Refreshing…', zh: '正在刷新…' },
	aiPullModelsDone: { en: 'Model list updated', zh: '模型列表已更新' },
	webdavUrl: { en: 'WebDAV URL', zh: 'WebDAV 地址' },
	caldavUrl: { en: 'CalDAV URL', zh: 'CalDAV 地址' },
	copy: { en: 'Copy', zh: '复制' },
	copyCode: { en: 'Copy code', zh: '复制代码' },
	copyFailed: { en: 'Copy failed', zh: '复制失败' },
	copied: { en: 'Copied', zh: '已复制' },
	english: { en: 'English', zh: 'English' },
	chinese: { en: 'Chinese', zh: '中文' },
	connected: { en: 'Your space is ready', zh: '空间已就绪' },
	logout: { en: 'Log out', zh: '退出登录' },
	account: { en: 'Account', zh: '账户' },
	logoutConfirm: { en: 'Are you sure you want to log out?', zh: '确定要退出当前账户吗？' },
	loading: { en: 'Loading…', zh: '加载中…' },
	language: { en: '中文', zh: 'English' },
	newNote: { en: 'New note', zh: '新建便签' },
	active: { en: 'Active', zh: '便签' },
	archived: { en: 'Archived', zh: '已归档' },
	noNotes: { en: 'No notes here yet', zh: '这里还没有便签' },
	save: { en: 'Save changes', zh: '保存更改' },
	pin: { en: 'Pin', zh: '置顶' },
	unpin: { en: 'Unpin', zh: '取消置顶' },
	archive: { en: 'Archive', zh: '归档' },
	restore: { en: 'Restore', zh: '恢复' },
	delete: { en: 'Delete', zh: '删除' },
	preview: { en: 'Preview', zh: '预览' },
	markdown: { en: 'Markdown', zh: 'Markdown' },
	previous: { en: 'Previous', zh: '上一页' },
	next: { en: 'Next', zh: '下一页' },
	page: { en: 'Page', zh: '第' },
	currentDevice: { en: 'Current device', zh: '当前设备' },
	lastActive: { en: 'Last active', zh: '最近访问' },
	expires: { en: 'Expires', zh: '到期时间' },
	revoke: { en: 'Revoke', zh: '移除' },
	welcome: { en: 'Welcome back', zh: '欢迎回来' },
	signIn: { en: 'Sign in to continue to TrueSpace.', zh: '登录后继续访问 TrueSpace。' },
	username: { en: 'Username', zh: '用户名' },
	password: { en: 'Password', zh: '密码' },
	continue: { en: 'Sign in', zh: '登录' },
	signingIn: { en: 'Signing in…', zh: '登录中…' },
	secureAccess: { en: 'Secure access', zh: '安全访问' },
	hero: { en: 'Your files, notes, and time—together.', zh: '文件、便签与日程，尽在一处。' },
	heroCopy: { en: 'Save bookmarks, organize files, and plan your day.', zh: '保存书签，整理文件，安排每天的日程。' },
} as const;
export type MessageKey = keyof typeof common;
export const t = defineMessages(common);
setLocale(readLocale());
