import { defineMessages } from '../i18n';
import { ApiError } from '../api/client';
import { isTestSession } from '../api/localTestAccount';

const errorText = defineMessages({
	network: {
		zh: '请检查网络连接后重试。',
		en: 'Network request failed. Check your connection and try again.',
	},
	credentials: { zh: '用户名或密码有误，请重新输入。', en: 'Check your username and password and try again.' },
	session: { zh: '登录已过期，请重新登录。', en: 'Your session expired. Sign in again.' },
	local: {
		zh: '请登录个人账户，使用云端同步和 AI 功能。',
		en: 'Sign in to your own account for sync and AI features.',
	},
	persist: {
		zh: '本机保存失败，请检查可用空间和浏览器的存储权限。',
		en: 'Saving failed. Check free space and browser storage permissions.',
	},
	storage: {
		zh: '请允许浏览器保存本地数据，再打开测试账户。',
		en: 'Allow browser storage and try opening the test account again.',
	},
	forbidden: { zh: '当前账户无权执行此操作。', en: 'Your account does not have permission for this action.' },
	missing: { zh: '找不到此项目，请刷新后重试。', en: 'Item not found. Refresh and try again.' },
	conflict: {
		zh: '内容已更改，请先保留你的修改，再刷新核对最新版本。',
		en: 'This item changed. Keep a copy of your edits, then refresh to review the latest version.',
	},
	locked: { zh: '此项目已锁定，请稍后重试。', en: 'This item is locked. Try again later.' },
	large: {
		zh: '内容超出大小限制，请缩小范围后重试。',
		en: 'The content is too large. Try a smaller selection or file.',
	},
	rate: { zh: '请求过于频繁，请稍后重试。', en: 'Too many requests. Wait a moment and try again.' },
	invalid: { zh: '请检查填写的内容后重试。', en: 'Check your input and try again.' },
	failed: { zh: '请求失败，请稍后重试。', en: 'Request failed. Try again later.' },
	ai: {
		zh: 'AI 服务暂时不可用，请检查模型设置或稍后重试。',
		en: 'AI is unavailable. Check your model settings or try again later.',
	},
	startup: { zh: 'TrueSpace 启动失败，请重新打开应用。', en: 'TrueSpace could not start. Reopen the app.' },
});

const byStatus: Partial<Record<number, Parameters<typeof errorText>[0]>> = {
	400: 'invalid',
	401: 'session',
	403: 'forbidden',
	404: 'missing',
	409: 'conflict',
	412: 'conflict',
	413: 'large',
	423: 'locked',
	429: 'rate',
};

export function errorMessage(error: unknown, context?: 'login' | 'testLogin' | 'ai' | 'startup'): string {
	if (context === 'startup') return errorText('startup');
	if (context === 'testLogin') return errorText('storage');
	if (error instanceof ApiError) {
		if (error.code === 'NETWORK_ERROR' || error.status === 0) return errorText('network');
		if (error.status === 401 && context === 'login') return errorText('credentials');
		if (error.status === 507 && isTestSession()) return errorText('persist');
		if (error.status === 403 && isTestSession()) return errorText('local');
		const key = byStatus[error.status];
		return errorText(key ?? (context === 'ai' ? 'ai' : 'failed'));
	}
	if (error instanceof Error && /failed to fetch|network request failed|networkerror|load failed/i.test(error.message))
		return errorText('network');
	if (context === 'ai') return errorText('ai');
	// Local validation messages are produced at the point where the input is known.
	return !context && error instanceof Error && error.message ? error.message : errorText('failed');
}
