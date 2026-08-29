import ICAL from 'ical.js';
import type { CalendarEvent } from '@r2-webdav/shared-types';
import { Lunar } from 'lunar-typescript';

const encoder = new TextEncoder();
const MAX_ICS_SOURCE_BYTES = 1024 * 1024;
const MAX_EVENT_UID_LENGTH = 200;
const MAX_EVENT_TITLE_LENGTH = 200;
const MAX_EVENT_DESCRIPTION_LENGTH = 20_000;
const MAX_EVENT_LOCATION_LENGTH = 500;
const MAX_VEVENTS_PER_RESOURCE = 100;
const COMPLEX_RECURRENCE = Symbol('complex-recurrence');

type ParsedCalendarEvent = CalendarEvent & { [COMPLEX_RECURRENCE]?: true };

/** Complex recurrence resources cannot be losslessly round-tripped by createIcs. */
export function isComplexCalendarEvent(event: CalendarEvent): boolean {
	return (event as ParsedCalendarEvent)[COMPLEX_RECURRENCE] === true;
}

function toIcalText(value: string): string {
	return value
		.replaceAll('\\', '\\\\')
		.replace(/\r\n?|\n/g, '\\n')
		.replaceAll(',', '\\,')
		.replaceAll(';', '\\;');
}

function formatUtc(value: string): string {
	return new Date(value)
		.toISOString()
		.replace(/[-:]/g, '')
		.replace(/\.\d{3}Z$/, 'Z');
}

function formatDate(value: string): string {
	return value.slice(0, 10).replaceAll('-', '');
}

function foldLine(value: string): string {
	const chunks: string[] = [];
	let chunk = '';
	let chunkBytes = 0;
	let limit = 75;
	for (const character of value) {
		const characterBytes = encoder.encode(character).byteLength;
		if (chunk && chunkBytes + characterBytes > limit) {
			chunks.push(chunk);
			chunk = '';
			chunkBytes = 0;
			// The leading folding whitespace occupies one octet.
			limit = 74;
		}
		chunk += character;
		chunkBytes += characterBytes;
	}
	chunks.push(chunk);
	return chunks.join('\r\n ');
}

const EVENT_START_METADATA = 'eventStart';
const EVENT_END_METADATA = 'eventEnd';
const EVENT_RECURRENCE_METADATA = 'eventRecurrence';

/** Store range hints beside an ICS object so range queries can skip unrelated bodies. */
export function calendarEventMetadata(event: CalendarEvent): Record<string, string> {
	return {
		[EVENT_START_METADATA]: event.start,
		[EVENT_END_METADATA]: event.end,
		...((event as ParsedCalendarEvent)[COMPLEX_RECURRENCE]
			? { [EVENT_RECURRENCE_METADATA]: 'complex' }
			: event.recurrence
				? { [EVENT_RECURRENCE_METADATA]: event.recurrence }
				: {}),
	};
}

/** `null` means a legacy object has no trustworthy range metadata and must be parsed. */
export function calendarEventMetadataOverlaps(
	metadata: Readonly<Record<string, string>> | undefined,
	fromTime: number,
	toTime: number,
): boolean | null {
	if (!metadata) return null;
	if (metadata[EVENT_RECURRENCE_METADATA] === 'yearly' || metadata[EVENT_RECURRENCE_METADATA] === 'complex') {
		return true;
	}
	const start = Date.parse(metadata[EVENT_START_METADATA] ?? '');
	const end = Date.parse(metadata[EVENT_END_METADATA] ?? '');
	if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
	return end > fromTime && start < toTime;
}

export function parseIcs(source: string, calendarId: string): CalendarEvent {
	if (encoder.encode(source).byteLength > MAX_ICS_SOURCE_BYTES) throw new Error('iCalendar payload is too large');
	const component = new ICAL.Component(ICAL.parse(source));
	const vevents = component.getAllSubcomponents('vevent');
	if (vevents.length === 0 || vevents.length > MAX_VEVENTS_PER_RESOURCE) {
		throw new Error('The iCalendar payload contains an invalid number of VEVENTs');
	}
	const parsedComponents = vevents.map((vevent) => {
		const parsed = new ICAL.Event(vevent);
		if (!parsed.uid || !parsed.startDate) throw new Error('VEVENT requires UID and DTSTART');
		const uid = String(parsed.uid);
		const title = String(parsed.summary || '(Untitled)');
		const description = parsed.description ? String(parsed.description) : undefined;
		const location = parsed.location ? String(parsed.location) : undefined;
		if (
			/[\u0000-\u001f\u007f-\u009f]/.test(uid) ||
			uid.length > MAX_EVENT_UID_LENGTH ||
			title.length > MAX_EVENT_TITLE_LENGTH ||
			(description?.length ?? 0) > MAX_EVENT_DESCRIPTION_LENGTH ||
			(location?.length ?? 0) > MAX_EVENT_LOCATION_LENGTH
		)
			throw new Error('VEVENT contains an oversized field');
		return { vevent, parsed, uid, title, description, location };
	});
	const uid = parsedComponents[0].uid;
	if (parsedComponents.some((item) => item.uid !== uid)) {
		throw new Error('Every VEVENT in one calendar object must use the same UID');
	}
	const masters = parsedComponents.filter(({ vevent }) => vevent.getFirstProperty('recurrence-id') === null);
	if (parsedComponents.length > 1 && masters.length !== 1) {
		throw new Error('A recurring calendar object requires exactly one master VEVENT');
	}
	const primary = masters[0] ?? parsedComponents[0];
	const { vevent, parsed: event, title, description, location } = primary;
	const toDate = (value: ICAL.Time): Date =>
		value.isDate ? new Date(Date.UTC(value.year, value.month - 1, value.day)) : value.toJSDate();
	for (const { parsed } of parsedComponents) {
		const componentStart = toDate(parsed.startDate);
		const componentEnd = parsed.endDate
			? toDate(parsed.endDate)
			: parsed.startDate.isDate
				? new Date(componentStart.getTime() + 24 * 60 * 60_000)
				: componentStart;
		if (Number.isNaN(componentStart.getTime()) || Number.isNaN(componentEnd.getTime()) || componentEnd < componentStart)
			throw new Error('VEVENT contains an invalid date');
	}
	const start = toDate(event.startDate);
	const end = event.endDate
		? toDate(event.endDate)
		: event.startDate.isDate
			? new Date(start.getTime() + 24 * 60 * 60_000)
			: start;
	const kind = vevent.getFirstPropertyValue('x-truespace-event-kind');
	const calendarSystem = vevent.getFirstPropertyValue('x-truespace-calendar-system');
	const lunarYear = Number(vevent.getFirstPropertyValue('x-truespace-lunar-year'));
	const lunarMonth = Number(vevent.getFirstPropertyValue('x-truespace-lunar-month'));
	const lunarDay = Number(vevent.getFirstPropertyValue('x-truespace-lunar-day'));
	const recurrenceRule = String(vevent.getFirstPropertyValue('rrule') ?? '');
	const lunarDate =
		Number.isInteger(lunarYear) &&
		Number.isInteger(lunarMonth) &&
		Number.isInteger(lunarDay) &&
		lunarMonth >= 1 &&
		lunarMonth <= 12 &&
		lunarDay >= 1 &&
		lunarDay <= 30
			? {
					year: lunarYear,
					month: lunarMonth,
					day: lunarDay,
					leap: vevent.getFirstPropertyValue('x-truespace-lunar-leap') === 'TRUE',
				}
			: undefined;
	const result: ParsedCalendarEvent = {
		uid,
		title,
		start: start.toISOString(),
		end: end.toISOString(),
		allDay: event.startDate.isDate,
		description,
		location,
		calendarId,
		kind: kind === 'BIRTHDAY' ? 'birthday' : undefined,
		calendarSystem: calendarSystem === 'LUNAR' ? 'lunar' : calendarSystem === 'SOLAR' ? 'solar' : undefined,
		recurrence: /(?:^|;)FREQ=YEARLY(?:;|$)/i.test(recurrenceRule) || kind === 'BIRTHDAY' ? 'yearly' : undefined,
		lunarDate,
	};
	const hasProperty = (name: string) => vevents.some((item) => item.getFirstProperty(name) !== null);
	const hasRecurrenceProperties = ['recurrence-id', 'rrule', 'rdate', 'exdate', 'exrule'].some(hasProperty);
	const isSupportedSimpleYearly =
		vevents.length === 1 &&
		hasProperty('rrule') &&
		!hasProperty('recurrence-id') &&
		!hasProperty('rdate') &&
		!hasProperty('exdate') &&
		!hasProperty('exrule') &&
		/^FREQ=YEARLY$/i.test(recurrenceRule);
	const isSupportedLunarBirthday =
		vevents.length === 1 &&
		result.kind === 'birthday' &&
		result.calendarSystem === 'lunar' &&
		Boolean(result.lunarDate) &&
		hasProperty('rdate') &&
		!hasProperty('recurrence-id') &&
		!hasProperty('rrule') &&
		!hasProperty('exdate') &&
		!hasProperty('exrule');
	if (hasRecurrenceProperties && !isSupportedSimpleYearly && !isSupportedLunarBirthday) {
		result[COMPLEX_RECURRENCE] = true;
	}
	return result;
}

function lunarOccurrenceDates(event: CalendarEvent): string[] {
	if (event.calendarSystem !== 'lunar' || !event.lunarDate) return [];
	const values: string[] = [];
	for (let year = Math.max(event.lunarDate.year, 1900); year <= 2100; year += 1) {
		let lunarDay = event.lunarDate.day;
		let solar: ReturnType<Lunar['getSolar']> | null = null;
		while (lunarDay >= 1 && solar === null) {
			try {
				solar = Lunar.fromYmd(
					year,
					event.lunarDate.leap ? -event.lunarDate.month : event.lunarDate.month,
					lunarDay,
				).getSolar();
			} catch {
				lunarDay -= 1;
			}
		}
		if (!solar && event.lunarDate.leap) {
			for (let day = event.lunarDate.day; day >= Math.max(1, event.lunarDate.day - 1); day -= 1) {
				try {
					solar = Lunar.fromYmd(year, event.lunarDate.month, day).getSolar();
					break;
				} catch {
					// Years without the selected leap month fall back to the regular month when possible.
				}
			}
		}
		if (solar) {
			values.push(
				`${String(solar.getYear()).padStart(4, '0')}${String(solar.getMonth()).padStart(2, '0')}${String(solar.getDay()).padStart(2, '0')}`,
			);
		}
	}
	return values;
}

export function createIcs(event: CalendarEvent): string {
	if (
		!event.uid ||
		event.uid.length > MAX_EVENT_UID_LENGTH ||
		/[\u0000-\u001f\u007f-\u009f]/.test(event.uid) ||
		!event.title ||
		event.title.length > MAX_EVENT_TITLE_LENGTH ||
		(event.description?.length ?? 0) > MAX_EVENT_DESCRIPTION_LENGTH ||
		(event.location?.length ?? 0) > MAX_EVENT_LOCATION_LENGTH
	)
		throw new Error('Calendar event contains an invalid or oversized field');
	const now = formatUtc(new Date().toISOString());
	const dateType = event.allDay ? ';VALUE=DATE' : '';
	const start = event.allDay ? formatDate(event.start) : formatUtc(event.start);
	const end = event.allDay ? formatDate(event.end) : formatUtc(event.end);
	const lines = [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'PRODID:-//TrueSpace//CalDAV//EN',
		'CALSCALE:GREGORIAN',
		'BEGIN:VEVENT',
		`UID:${toIcalText(event.uid)}`,
		`DTSTAMP:${now}`,
		`DTSTART${dateType}:${start}`,
		`DTEND${dateType}:${end}`,
		`SUMMARY:${toIcalText(event.title)}`,
	];
	if (event.description) lines.push(`DESCRIPTION:${toIcalText(event.description)}`);
	if (event.location) lines.push(`LOCATION:${toIcalText(event.location)}`);
	if (event.kind === 'birthday') {
		lines.push('X-TRUESPACE-EVENT-KIND:BIRTHDAY', 'TRANSP:TRANSPARENT');
	}
	if (event.calendarSystem) lines.push(`X-TRUESPACE-CALENDAR-SYSTEM:${event.calendarSystem.toUpperCase()}`);
	if (event.lunarDate) {
		lines.push(
			`X-TRUESPACE-LUNAR-YEAR:${event.lunarDate.year}`,
			`X-TRUESPACE-LUNAR-MONTH:${event.lunarDate.month}`,
			`X-TRUESPACE-LUNAR-DAY:${event.lunarDate.day}`,
			`X-TRUESPACE-LUNAR-LEAP:${event.lunarDate.leap ? 'TRUE' : 'FALSE'}`,
		);
	}
	if (event.recurrence === 'yearly' && event.calendarSystem !== 'lunar') lines.push('RRULE:FREQ=YEARLY');
	if (event.recurrence === 'yearly' && event.calendarSystem === 'lunar') {
		const occurrences = lunarOccurrenceDates(event);
		if (occurrences.length) lines.push(`RDATE;VALUE=DATE:${occurrences.join(',')}`);
	}
	lines.push('END:VEVENT', 'END:VCALENDAR', '');
	const source = lines.map(foldLine).join('\r\n');
	if (encoder.encode(source).byteLength > MAX_ICS_SOURCE_BYTES)
		throw new Error('Generated iCalendar payload is too large');
	parseIcs(source, event.calendarId);
	return source;
}
