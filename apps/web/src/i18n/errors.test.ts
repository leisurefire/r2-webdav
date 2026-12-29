/** @vitest-environment jsdom */
import { expect, it, afterEach } from 'vitest';
import { ApiError } from '../api/client';
import { setLocale } from '../i18n';
import { errorMessage } from './errors';
import { CalendarPlanError, calendarErrorMessage } from './calendarErrors';
import { parseCalendarAiPlan } from '../pages/calendarAi';

afterEach(() => setLocale('en'));

it('keeps API diagnostics out of login, calendar and service errors', () => {
	setLocale('zh');
	const expired = new ApiError('server details', 401, 'UNAUTHORIZED');
	expect(errorMessage(expired, 'login')).toContain('密码');
	expect(errorMessage(expired)).toContain('登录已过期');
	expect(errorMessage(new ApiError('server details', 412))).toContain('内容已更改');
	expect(calendarErrorMessage(new ApiError('server details', 429))).toContain('频繁');
	expect(calendarErrorMessage(new Error('invalid model payload'))).toContain('模型设置');
	setLocale('en');
	expect(calendarErrorMessage(new ApiError('server details', 502))).toContain('AI is unavailable');
	expect(errorMessage(new ApiError('server details', 500))).not.toContain('server details');
});

it.each([
	['{broken}', 'invalid', '重新生成'],
	[JSON.stringify({ operations: Array(21).fill({}) }), 'limit', '20 项'],
	[JSON.stringify({ operations: [{ action: 'delete', uid: 'unknown' }] }), 'unknown', '刷新日历'],
])('translates plan errors at display time (%s)', (input, code, part) => {
	const error = (() => {
		try {
			parseCalendarAiPlan(input, [], 'test');
		} catch (err) {
			return err;
		}
	})();
	expect(error).toBeInstanceOf(CalendarPlanError);
	expect(error).toMatchObject({ code });
	setLocale('zh');
	expect(calendarErrorMessage(error)).toContain(part);
	setLocale('en');
	expect(calendarErrorMessage(error)).not.toMatch(/[\u4e00-\u9fff]/);
});
