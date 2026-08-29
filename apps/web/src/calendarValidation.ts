import { isRecord, type CalendarEvent, type CalendarSummary } from '@r2-webdav/shared-types';

export const MAX_CALENDAR_SUMMARIES = 400;
export const MAX_CALENDAR_EVENTS_PER_RESPONSE = 400;
export const MAX_EVENT_TITLE_CHARACTERS = 200;
export const MAX_EVENT_DESCRIPTION_CHARACTERS = 20_000;
export const MAX_EVENT_LOCATION_CHARACTERS = 500;

const CALENDAR_ID = /^[A-Za-z0-9._-]{1,100}$/;
const EVENT_RESOURCE_NAME = /^[A-Za-z0-9._@-]{1,204}\.ics$/;

export function validCalendarId(value: unknown): value is string {
	return typeof value === 'string' && CALENDAR_ID.test(value);
}

export function normalizeCalendarSummary(value: unknown): CalendarSummary | null {
	if (
		!isRecord(value) ||
		!validCalendarId(value.id) ||
		typeof value.displayName !== 'string' ||
		value.displayName.length > 512 ||
		typeof value.color !== 'string' ||
		value.color.length > 64 ||
		typeof value.ctag !== 'string' ||
		value.ctag.length > 1_024
	)
		return null;
	return { id: value.id, displayName: value.displayName, color: value.color, ctag: value.ctag };
}

export function normalizeCalendarSummaries(value: unknown, limit = MAX_CALENDAR_SUMMARIES): CalendarSummary[] | null {
	if (!Array.isArray(value) || value.length > limit) return null;
	const calendars = value.map(normalizeCalendarSummary);
	if (calendars.some((calendar) => calendar === null)) return null;
	const normalized = calendars as CalendarSummary[];
	if (new Set(normalized.map((calendar) => calendar.id)).size !== normalized.length) return null;
	return normalized;
}

export function normalizeCalendarEvent(value: unknown, expectedCalendarId?: string): CalendarEvent | null {
	if (!isRecord(value)) return null;
	const title = typeof value.title === 'string' ? value.title.trim() : '';
	const start = typeof value.start === 'string' ? Date.parse(value.start) : Number.NaN;
	const end = typeof value.end === 'string' ? Date.parse(value.end) : Number.NaN;
	const lunarDate = isRecord(value.lunarDate) ? value.lunarDate : null;
	if (
		typeof value.uid !== 'string' ||
		!value.uid ||
		value.uid.length > 200 ||
		/[\u0000-\u001f\u007f-\u009f]/.test(value.uid) ||
		!title ||
		title.length > MAX_EVENT_TITLE_CHARACTERS ||
		!validCalendarId(value.calendarId) ||
		(expectedCalendarId !== undefined && value.calendarId !== expectedCalendarId) ||
		!Number.isFinite(start) ||
		!Number.isFinite(end) ||
		end < start ||
		typeof value.allDay !== 'boolean' ||
		(value.description !== undefined &&
			(typeof value.description !== 'string' || value.description.length > MAX_EVENT_DESCRIPTION_CHARACTERS)) ||
		(value.location !== undefined &&
			(typeof value.location !== 'string' || value.location.length > MAX_EVENT_LOCATION_CHARACTERS)) ||
		(value.etag !== undefined && (typeof value.etag !== 'string' || value.etag.length > 1_024)) ||
		(value.kind !== undefined && value.kind !== 'event' && value.kind !== 'birthday') ||
		(value.calendarSystem !== undefined && value.calendarSystem !== 'solar' && value.calendarSystem !== 'lunar') ||
		(value.recurrence !== undefined && value.recurrence !== 'yearly') ||
		(value.seriesStart !== undefined &&
			(typeof value.seriesStart !== 'string' || !Number.isFinite(Date.parse(value.seriesStart)))) ||
		(value.resourceName !== undefined &&
			(typeof value.resourceName !== 'string' || !EVENT_RESOURCE_NAME.test(value.resourceName))) ||
		(value.lunarDate !== undefined &&
			(!lunarDate ||
				!Number.isInteger(lunarDate.year) ||
				(lunarDate.year as number) < 1 ||
				(lunarDate.year as number) > 9_999 ||
				!Number.isInteger(lunarDate.month) ||
				(lunarDate.month as number) < 1 ||
				(lunarDate.month as number) > 12 ||
				!Number.isInteger(lunarDate.day) ||
				(lunarDate.day as number) < 1 ||
				(lunarDate.day as number) > 30 ||
				(lunarDate.leap !== undefined && typeof lunarDate.leap !== 'boolean')))
	)
		return null;
	return {
		uid: value.uid as string,
		title,
		start: new Date(start).toISOString(),
		end: new Date(end).toISOString(),
		allDay: value.allDay,
		calendarId: value.calendarId,
		...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
		...(typeof value.location === 'string' && value.location ? { location: value.location } : {}),
		...(typeof value.etag === 'string' ? { etag: value.etag } : {}),
		...(value.kind === 'event' || value.kind === 'birthday' ? { kind: value.kind } : {}),
		...(value.calendarSystem === 'solar' || value.calendarSystem === 'lunar'
			? { calendarSystem: value.calendarSystem }
			: {}),
		...(value.recurrence === 'yearly' ? { recurrence: value.recurrence } : {}),
		...(typeof value.seriesStart === 'string' ? { seriesStart: new Date(value.seriesStart).toISOString() } : {}),
		...(typeof value.resourceName === 'string' ? { resourceName: value.resourceName } : {}),
		...(lunarDate
			? {
					lunarDate: {
						year: lunarDate.year as number,
						month: lunarDate.month as number,
						day: lunarDate.day as number,
						leap: lunarDate.leap === true,
					},
				}
			: {}),
	};
}

export function normalizeCalendarEvents(
	value: unknown,
	expectedCalendarId?: string,
	limit = MAX_CALENDAR_EVENTS_PER_RESPONSE,
): CalendarEvent[] | null {
	if (!Array.isArray(value) || value.length > limit) return null;
	const events = value.map((event) => normalizeCalendarEvent(event, expectedCalendarId));
	if (events.some((event) => event === null)) return null;
	const normalized = events as CalendarEvent[];
	if (
		new Set(
			normalized.map((event) => `${event.calendarId}\0${event.resourceName ?? `uid:${event.uid}`}\0${event.start}`),
		).size !== normalized.length
	)
		return null;
	return normalized;
}
