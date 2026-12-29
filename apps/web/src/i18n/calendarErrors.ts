import { defineMessages } from '../i18n';
import { errorMessage } from './errors';

const planError = defineMessages({
	invalid: {
		zh: '未能读懂日程方案，请用简短的描述重新生成。',
		en: 'The calendar plan was invalid. Try again with a shorter description.',
	},
	limit: {
		zh: '每次最多修改 20 项日程，请缩小日期范围。',
		en: 'Change up to 20 events at a time. Choose a shorter date range.',
	},
	date: { zh: '日期或时间无效，请写明开始和结束时间。', en: 'Specify a valid start and end time.' },
	range: {
		zh: '结束时间需要晚于开始时间，请调整时间后重试。',
		en: 'The end must be after the start. Check both times and try again.',
	},
	title: { zh: '请填写日程标题，最多 200 个字符。', en: 'Enter an event title of up to 200 characters.' },
	details: { zh: '请缩短日程地点或备注后重试。', en: 'Shorten the location or notes and try again.' },
	unknown: {
		zh: '找不到对应日程，请刷新日历并注明日程名称和日期。',
		en: 'Event not found. Refresh the calendar and specify its name and date.',
	},
	ambiguous: { zh: '多个日程匹配，请指定日历和日期。', en: 'Multiple events match. Specify the calendar and date.' },
	duplicate: {
		zh: '同一日程有多次修改，请合并成一次。',
		en: 'Combine the changes for each event into a single request.',
	},
	unsupported: {
		zh: '暂不支持这项修改，请说明要新建、修改或删除的日程。',
		en: 'Specify which events to create, update or delete.',
	},
});

export class CalendarPlanError extends Error {
	constructor(
		readonly code: Parameters<typeof planError>[0],
		diagnostic: string,
	) {
		super(diagnostic);
	}
}
export function calendarErrorMessage(error: unknown): string {
	return error instanceof CalendarPlanError ? planError(error.code) : errorMessage(error, 'ai');
}
