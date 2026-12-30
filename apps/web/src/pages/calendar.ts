import { workspaceText } from '../i18n/workspace';
import { createModalDialog, showModalDialog } from '../ui/dialogs';
import { calendarText } from '../i18n/calendar';
import { formatNumber, formatYears, formatDate, formatTime, dateFormatter } from '../i18n/format';
import { mapConcurrent, type CalendarEvent, type CalendarSummary } from '@r2-webdav/shared-types';
import '../styles/calendar.css';
import { api } from '../api/client';
import { locale } from '../i18n';
import { errorMessage, html, pageFromPath, refreshIcons, shell, sidebarContext, toast } from '../shell';
import {
	assistantActionButtonMarkup,
	buttonMarkup,
	controlButtonMarkup,
	dialogActionsMarkup,
	formFieldMarkup,
	emptyStateMarkup,
	errorBannerMarkup,
	iconButtonMarkup,
	iconMarkup,
	inputMarkup,
	segmentControlMarkup,
	syncStatusMarkup,
	workspaceSidebarMarkup,
} from '../ui/helpers';
import { mountBottomSheet, type BottomSheetHandle } from '../ui/bottomSheet';
import { setControlPressed, setSyncStatus } from '../ui/controls';
import { onDisconnect } from '../ui/lifecycle';
import { bindPagination, listPage, paginationMarkup } from '../ui/pagination';
import { MOBILE_VIEWPORT_QUERY } from '../ui/viewport';
import { tryGetLocalStorage, tryRemoveLocalStorage, trySetLocalStorage } from '../utils/storage';
import { MAX_CALENDAR_SUMMARIES, normalizeCalendarEvents, normalizeCalendarSummaries } from '../calendarValidation';
import {
	eventDayPosition,
	groupCalendarDays,
	orderedCalendarEvents,
	type CalendarDay,
	eventOverlapsRange,
	layoutTimedEvents,
} from './calendarLayout';
import {
	calendarDateRangeLabel,
	calendarGridNavigationDate,
	chinaCalendarDay,
	isoWeekNumber,
	lunarDate,
	lunarRangeLabel,
	startOfCalendarWeek,
	type CalendarWeekStart,
} from './calendarDates';
import { fitMonthPreviews, MONTH_PREVIEW_LIMIT } from './calendarMonth';
import { CHINA_HOLIDAY_YEARS } from './calendarHolidayData';
import { registerSessionDataReset } from '../sessionLifecycle';

export { inputDate, lunarDate } from './calendarDates';

export async function eventDialog(
	calendar: CalendarSummary,
	existing?: CalendarEvent,
	defaultDate?: Date,
): Promise<'saved' | 'deleted' | null> {
	return (await import('./calendarEventDialog')).eventDialog(calendar, existing, defaultDate);
}

type CalendarView = 'month' | 'week' | 'day' | 'agenda';
let agendaPage = { start: 0, index: 0 };
const storedView = tryGetLocalStorage('r2_calendar_view');
let calendarView: CalendarView =
	storedView === 'week' || storedView === 'day' || storedView === 'agenda' ? storedView : 'month';
let showLunar = tryGetLocalStorage('r2_calendar_lunar') !== '0';
let showChinaHolidays = tryGetLocalStorage('r2_calendar_china_holidays') !== '0';
let weekStartsOn: CalendarWeekStart = tryGetLocalStorage('r2_calendar_week_start') === 'sunday' ? 0 : 1;
export let calendarCursor = new Date();
calendarCursor.setHours(0, 0, 0, 0);
let miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);

export type DateRange = { from: number; to: number };
export const calendarCache: {
	calendars: CalendarSummary[] | null;
	events: Map<string, CalendarEvent>;
	loadedRanges: DateRange[];
} = { calendars: null, events: new Map(), loadedRanges: [] };
let calendarRequest = 0;
let calendarSummaryRequest: Promise<CalendarSummary[]> | null = null;
let calendarSummariesValidated = false;
let calendarEventsAbort: AbortController | null = null;
const calendarValidatedRanges: DateRange[] = [];
const storedCalendarSources = tryGetLocalStorage('r2_calendar_sources');
const activeCalendarIds = new Set<string>(
	storedCalendarSources && storedCalendarSources.length <= 64 * 1024
		? storedCalendarSources
				.split(',')
				.slice(0, 500)
				.filter((id) => id.length > 0 && id.length <= 512 && !/[\u0000-\u001f\u007f]/.test(id))
		: [],
);
let calendarSidebarSheet: BottomSheetHandle | null = null;
let calendarSidebarAfterClose: (() => void) | null = null;
let currentTimeTimer: number | null = null;
let calendarTransitionDirection: -1 | 0 | 1 = 0;
let calendarWheelDistance = 0;
let calendarWheelResetTimer: number | null = null;
let calendarWheelLockedUntil = 0;
const MAX_CALENDAR_CACHE_CHARACTERS = 1_000_000;
const MAX_CALENDAR_CACHE_EVENTS = 500;
export const MAX_CALENDAR_MEMORY_EVENTS = 5_000;
export const MAX_CALENDAR_MEMORY_CHARACTERS = 8 * 1024 * 1024;
const MAX_CALENDAR_SOURCES = MAX_CALENDAR_SUMMARIES;
const MAX_ACTIVE_CALENDAR_SOURCES = 100;
const DEFAULT_ACTIVE_CALENDAR_SOURCES = 10;
const MAX_CALENDAR_RANGES = 1_000;
let calendarOwnerRoot: HTMLElement | null = null;
registerSessionDataReset(() => {
	agendaPage = { start: 0, index: 0 };
	calendarRequest += 1;
	calendarSummaryRequest = null;
	calendarSummariesValidated = false;
	calendarCache.calendars = null;
	calendarCache.events.clear();
	calendarCache.loadedRanges.length = 0;
	calendarValidatedRanges.length = 0;
	activeCalendarIds.clear();
	tryRemoveLocalStorage('r2_calendar_cache');
	tryRemoveLocalStorage('r2_calendar_sources');
	teardownCalendarResources();
});

export function localDateKey(date: Date): string {
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function eventCacheKey(event: CalendarEvent): string {
	return `${event.calendarId}:${event.resourceName ?? `uid:${event.uid}`}@${event.start}`;
}

export function mergeRangeInto(target: DateRange[], range: DateRange): void {
	const ranges = [...target, range].sort((a, b) => a.from - b.from);
	const merged = ranges.reduce<DateRange[]>((result, current) => {
		const last = result.at(-1);
		if (!last || current.from > last.to) result.push({ ...current });
		else last.to = Math.max(last.to, current.to);
		return result;
	}, []);
	target.splice(0, target.length, ...merged);
}

export function mergeLoadedRange(range: DateRange): void {
	mergeRangeInto(calendarCache.loadedRanges, range);
	mergeRangeInto(calendarValidatedRanges, range);
}

export function missingRanges(loadedRanges: DateRange[], range: DateRange): DateRange[] {
	const missing: DateRange[] = [];
	let cursor = range.from;
	for (const loaded of loadedRanges) {
		if (loaded.to <= cursor || loaded.from >= range.to) continue;
		if (loaded.from > cursor) missing.push({ from: cursor, to: Math.min(loaded.from, range.to) });
		cursor = Math.max(cursor, loaded.to);
		if (cursor >= range.to) break;
	}
	if (cursor < range.to) missing.push({ from: cursor, to: range.to });
	return missing;
}

export function persistCalendarCache(): void {
	let events = [...calendarCache.events.values()];
	let loadedRanges = calendarCache.loadedRanges;
	if (events.length > MAX_CALENDAR_CACHE_EVENTS) {
		const now = Date.now();
		events = events
			.sort((left, right) => Math.abs(Date.parse(left.start) - now) - Math.abs(Date.parse(right.start) - now))
			.slice(0, MAX_CALENDAR_CACHE_EVENTS);
		// A partial event set must never claim that a date range is fully cached.
		loadedRanges = [];
	}
	let serialized = JSON.stringify({ calendars: calendarCache.calendars, events, loadedRanges });
	while (serialized.length > MAX_CALENDAR_CACHE_CHARACTERS && events.length > 0) {
		events = events.slice(0, Math.floor(events.length / 2));
		loadedRanges = [];
		serialized = JSON.stringify({ calendars: calendarCache.calendars, events, loadedRanges });
	}
	if (!trySetLocalStorage('r2_calendar_cache', serialized)) tryRemoveLocalStorage('r2_calendar_cache');
}

export function hydrateCalendarCache(): void {
	try {
		const stored = tryGetLocalStorage('r2_calendar_cache');
		if (!stored) return;
		if (stored.length > MAX_CALENDAR_CACHE_CHARACTERS) {
			tryRemoveLocalStorage('r2_calendar_cache');
			return;
		}
		const cached = JSON.parse(stored) as {
			calendars?: CalendarSummary[];
			events?: CalendarEvent[];
			loadedRanges?: DateRange[];
		} | null;
		if (!cached) throw new Error('Invalid calendar cache');
		const calendars = normalizeCalendarSummaries(cached.calendars, MAX_CALENDAR_SOURCES);
		if (!calendars) throw new Error('Invalid calendar sources');
		const calendarIds = new Set(calendars.map((calendar) => calendar.id));
		const normalizedEvents = normalizeCalendarEvents(cached.events, undefined, MAX_CALENDAR_CACHE_EVENTS);
		if (!normalizedEvents || normalizedEvents.some((event) => !calendarIds.has(event.calendarId)))
			throw new Error('Invalid calendar events');
		const events = new Map(normalizedEvents.map((event) => [eventCacheKey(event), event]));
		if (events.size !== normalizedEvents.length) throw new Error('Duplicate calendar events');
		const ranges: DateRange[] = [];
		if (!Array.isArray(cached.loadedRanges) || cached.loadedRanges.length > MAX_CALENDAR_RANGES)
			throw new Error('Invalid calendar ranges');
		for (const range of cached.loadedRanges) {
			if (
				!range ||
				typeof range.from !== 'number' ||
				typeof range.to !== 'number' ||
				!Number.isFinite(range.from) ||
				!Number.isFinite(range.to) ||
				range.from >= range.to ||
				Math.abs(range.from) > 8_640_000_000_000_000 ||
				Math.abs(range.to) > 8_640_000_000_000_000
			)
				throw new Error('Invalid calendar range');
			mergeRangeInto(ranges, range);
		}
		calendarCache.calendars = calendars;
		calendarCache.events = events;
		calendarCache.loadedRanges = ranges;
	} catch {
		tryRemoveLocalStorage('r2_calendar_cache');
	}
}

function trimCalendarMemory(visibleRange: DateRange): void {
	if (calendarCache.events.size <= MAX_CALENDAR_MEMORY_EVENTS) return;
	const center = (visibleRange.from + visibleRange.to) / 2;
	const removable = [...calendarCache.events.entries()]
		.filter(([, event]) => !eventOverlapsRange(event, visibleRange.from, visibleRange.to))
		.sort(
			([, left], [, right]) => Math.abs(Date.parse(right.start) - center) - Math.abs(Date.parse(left.start) - center),
		);
	for (const [key] of removable) {
		if (calendarCache.events.size <= MAX_CALENDAR_MEMORY_EVENTS) break;
		calendarCache.events.delete(key);
	}
	if (calendarCache.events.size > MAX_CALENDAR_MEMORY_EVENTS)
		throw new Error(`Visible calendar data exceeds the ${MAX_CALENDAR_MEMORY_EVENTS}-event safety limit`);
	calendarCache.loadedRanges.length = 0;
	calendarValidatedRanges.length = 0;
}

export function reconcileCalendarSummaries(calendars: CalendarSummary[]): void {
	const previous = new Map((calendarCache.calendars ?? []).map((calendar) => [calendar.id, calendar.ctag]));
	const next = new Map(calendars.map((calendar) => [calendar.id, calendar.ctag]));
	const changed =
		previous.size !== next.size || [...previous].some(([id, ctag]) => !next.has(id) || next.get(id) !== ctag);
	calendarCache.calendars = calendars;
	if (!changed) return;
	for (const [key, event] of calendarCache.events) {
		if (!next.has(event.calendarId) || previous.get(event.calendarId) !== next.get(event.calendarId))
			calendarCache.events.delete(key);
	}
	calendarCache.loadedRanges.length = 0;
	calendarValidatedRanges.length = 0;
}

export function mergeBoundedCalendarEvents(
	existing: ReadonlyMap<string, CalendarEvent>,
	responses: readonly (readonly CalendarEvent[])[],
	visibleRange: DateRange,
): Map<string, CalendarEvent> {
	const merged = new Map(existing);
	for (const response of responses) mergeCalendarEventBatchBounded(merged, response, visibleRange);
	return merged;
}

function calendarEventCharacterCount(event: CalendarEvent): number {
	return (
		128 +
		event.uid.length +
		(event.resourceName?.length ?? 0) +
		event.title.length +
		event.start.length +
		event.end.length +
		event.calendarId.length +
		(event.description?.length ?? 0) +
		(event.location?.length ?? 0) +
		(event.etag?.length ?? 0) +
		(event.seriesStart?.length ?? 0)
	);
}

function calendarEventCharacters(events: ReadonlyMap<string, CalendarEvent>): number {
	let total = 0;
	for (const event of events.values()) total += calendarEventCharacterCount(event);
	return total;
}

/** Merge one normalized response without retaining every source response in memory. */
export function mergeCalendarEventBatchBounded(
	merged: Map<string, CalendarEvent>,
	response: readonly CalendarEvent[],
	visibleRange: DateRange,
): boolean {
	for (const event of response) merged.set(eventCacheKey(event), event);
	let characters = calendarEventCharacters(merged);
	if (merged.size <= MAX_CALENDAR_MEMORY_EVENTS && characters <= MAX_CALENDAR_MEMORY_CHARACTERS) return false;
	let evicted = false;
	const center = (visibleRange.from + visibleRange.to) / 2;
	const outside = [...merged.entries()]
		.filter(([, event]) => !eventOverlapsRange(event, visibleRange.from, visibleRange.to))
		.sort(
			([, left], [, right]) => Math.abs(Date.parse(right.start) - center) - Math.abs(Date.parse(left.start) - center),
		);
	for (const [key] of outside) {
		if (merged.size <= MAX_CALENDAR_MEMORY_EVENTS && characters <= MAX_CALENDAR_MEMORY_CHARACTERS) break;
		const removed = merged.get(key);
		if (removed && merged.delete(key)) {
			characters -= calendarEventCharacterCount(removed);
			evicted = true;
		}
	}
	if (merged.size > MAX_CALENDAR_MEMORY_EVENTS || characters > MAX_CALENDAR_MEMORY_CHARACTERS)
		throw new Error(
			`Visible calendar data exceeds the ${MAX_CALENDAR_MEMORY_EVENTS}-event or 8 MiB browser safety limit`,
		);
	return evicted;
}

export function invalidateCalendarCache(): void {
	calendarValidatedRanges.length = 0;
}

hydrateCalendarCache();

function startOfWeek(date: Date): Date {
	return startOfCalendarWeek(date, weekStartsOn);
}

function addDays(date: Date, days: number): Date {
	const result = new Date(date);
	result.setDate(result.getDate() + days);
	return result;
}

function visibleWindow(): { start: Date; end: Date } {
	if (calendarView === 'month') {
		const first = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
		const start = startOfWeek(first);
		return { start, end: addDays(start, 42) };
	}
	if (calendarView === 'week') {
		const start = startOfWeek(calendarCursor);
		return { start, end: addDays(start, 7) };
	}
	if (calendarView === 'day') {
		const start = new Date(calendarCursor);
		start.setHours(0, 0, 0, 0);
		return { start, end: addDays(start, 1) };
	}
	const start = new Date(calendarCursor);
	start.setHours(0, 0, 0, 0);
	return { start, end: addDays(start, 31) };
}

function safeColor(calendar: CalendarSummary): string {
	return /^#[0-9a-f]{6}$/i.test(calendar.color) ? calendar.color : 'var(--calendar-accent)';
}

function calendarForEvent(event: CalendarEvent): CalendarSummary | undefined {
	return calendarCache.calendars?.find((calendar) => calendar.id === event.calendarId);
}

function eventColor(event: CalendarEvent, fallback: CalendarSummary): string {
	return safeColor(calendarForEvent(event) ?? fallback);
}

function selectedCalendars(): CalendarSummary[] {
	const calendars = calendarCache.calendars ?? [];
	return calendars.filter((calendar) => activeCalendarIds.has(calendar.id));
}

export function initializeCalendarSources(calendars: CalendarSummary[]): void {
	const known = new Set(calendars.map((calendar) => calendar.id));
	for (const id of activeCalendarIds) if (!known.has(id)) activeCalendarIds.delete(id);
	if (!activeCalendarIds.size)
		calendars.slice(0, DEFAULT_ACTIVE_CALENDAR_SOURCES).forEach((calendar) => activeCalendarIds.add(calendar.id));
	if (activeCalendarIds.size > MAX_ACTIVE_CALENDAR_SOURCES) {
		const keep = new Set([...activeCalendarIds].slice(0, MAX_ACTIVE_CALENDAR_SOURCES));
		for (const id of activeCalendarIds) if (!keep.has(id)) activeCalendarIds.delete(id);
	}
	trySetLocalStorage('r2_calendar_sources', [...activeCalendarIds].join(','));
}

export function activeCalendarSourceCount(): number {
	return activeCalendarIds.size;
}

function activeEvents() {
	return orderedCalendarEvents(
		[...calendarCache.events.values()].filter((event) => activeCalendarIds.has(event.calendarId)),
	);
}

function clockFormatter() {
	return dateFormatter({ hour: '2-digit', minute: '2-digit' });
}

function eventButton(
	event: CalendarEvent,
	calendar: CalendarSummary,
	clock: Intl.DateTimeFormat,
	compact: boolean,
	date: Date,
): string {
	const position = eventDayPosition(event, date);
	const time = event.allDay || position.continuesBefore ? '' : clock.format(new Date(event.start));
	return controlButtonMarkup({
		content: `<span class="event-chip-title">${time ? `<time>${html(time)}</time>` : ''}${html(event.title)}</span><span class="event-chip-edit" aria-hidden="true">${iconMarkup('pencil')}</span>`,
		className: `event-chip ${event.kind === 'birthday' ? 'birthday' : ''} ${compact ? 'compact' : ''} ${position.continuesBefore ? 'continues-before' : ''} ${position.continuesAfter ? 'continues-after' : ''}`,
		title: event.title,
		attributes: { style: `--event-color:${eventColor(event, calendar)}`, 'data-event': eventCacheKey(event) },
	});
}

function agendaEventTime(event: CalendarEvent, date: Date, clock: Intl.DateTimeFormat): string {
	if (event.allDay) return calendarText('allDay');
	if (eventDayPosition(event, date).continuesBefore) return calendarText('continues');
	return clock.format(new Date(event.start));
}

function holidayMarkup(date: Date, compact = false): string {
	if (!showChinaHolidays) return '';
	const day = chinaCalendarDay(date);
	if (!day) return '';
	const name = holidayName(day);
	const status = day.kind === 'holiday' ? calendarText('off') : calendarText('work');
	return `<div class="holiday-chip ${day.kind} ${compact ? 'compact' : ''}" title="${html(`${name} · ${status}`)}"><span>${html(name)}</span><strong>${status}</strong></div>`;
}

function rowWeekNumber(rowStart: Date): number {
	return isoWeekNumber(addDays(rowStart, weekStartsOn === 0 ? 1 : 0));
}

function miniCalendarMarkup(): string {
	const first = new Date(miniCalendarCursor.getFullYear(), miniCalendarCursor.getMonth(), 1);
	const start = startOfWeek(first);
	const selected = localDateKey(calendarCursor);
	const today = localDateKey(new Date());
	const weekdays = weekdayLabels(weekStartsOn, 'narrow');
	const weeks = Array.from({ length: 6 }, (_, row) => {
		const rowStart = addDays(start, row * 7);
		const weekNumber = rowWeekNumber(rowStart);
		const weekLabel = calendarText('openWeek', { week: formatNumber(weekNumber) });
		return `${controlButtonMarkup({ content: String(weekNumber), className: 'mini-week-number', title: weekLabel, label: weekLabel, attributes: { 'data-mini-week': localDateKey(rowStart) } })}${Array.from(
			{ length: 7 },
			(_, column) => {
				const date = addDays(rowStart, column);
				const key = localDateKey(date);
				const holiday = showChinaHolidays ? chinaCalendarDay(date) : null;
				const holidayLabel = holiday ? (holiday.kind === 'holiday' ? calendarText('off') : calendarText('work')) : '';
				return controlButtonMarkup({
					content: `<span>${date.getDate()}</span>${holiday ? `<small>${holidayLabel}</small>` : ''}`,
					className: `mini-day ${date.getMonth() !== first.getMonth() ? 'outside' : ''} ${key === selected ? 'selected' : ''} ${key === today ? 'today' : ''} ${holiday ? `calendar-${holiday.kind}` : ''}`,
					title: holiday ? holidayName(holiday) : undefined,
					attributes: { 'data-mini-day': key },
				});
			},
		).join('')}`;
	}).join('');
	return `<div class="mini-calendar"><div class="mini-calendar-head"><strong>${formatDate(miniCalendarCursor, { month: 'long', year: 'numeric' })}</strong><span>${iconButtonMarkup({ icon: 'chevron-left', label: calendarText('previousMonth'), attributes: { 'data-mini-prev': true } })}${iconButtonMarkup({ icon: 'chevron-right', label: calendarText('nextMonth'), attributes: { 'data-mini-next': true } })}</span></div><div class="mini-calendar-grid"><span class="mini-weekday mini-week-label">${calendarText('weekShort')}</span>${weekdays.map((day) => `<span class="mini-weekday">${day}</span>`).join('')}${weeks}</div></div>`;
}

function paintMiniCalendar(): void {
	const container = document.querySelector<HTMLElement>('#calendar-picker');
	if (!container) return;
	container.innerHTML = miniCalendarMarkup();
	container.querySelector('[data-mini-prev]')?.addEventListener('click', () => {
		miniCalendarCursor = new Date(miniCalendarCursor.getFullYear(), miniCalendarCursor.getMonth() - 1, 1);
		paintMiniCalendar();
		refreshIcons();
	});
	container.querySelector('[data-mini-next]')?.addEventListener('click', () => {
		miniCalendarCursor = new Date(miniCalendarCursor.getFullYear(), miniCalendarCursor.getMonth() + 1, 1);
		paintMiniCalendar();
		refreshIcons();
	});
	container.querySelectorAll<HTMLButtonElement>('[data-mini-day]').forEach((button) =>
		button.addEventListener('click', () => {
			calendarCursor = new Date(`${button.dataset.miniDay}T00:00:00`);
			miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
			calendarView = 'day';
			trySetLocalStorage('r2_calendar_view', calendarView);
			runAfterCalendarSidebar(() => void renderCalendar());
		}),
	);
	container.querySelectorAll<HTMLButtonElement>('[data-mini-week]').forEach((button) =>
		button.addEventListener('click', () => {
			calendarCursor = new Date(`${button.dataset.miniWeek}T00:00:00`);
			miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
			calendarView = 'week';
			trySetLocalStorage('r2_calendar_view', calendarView);
			runAfterCalendarSidebar(() => void renderCalendar());
		}),
	);
}

function holidayName(day: NonNullable<ReturnType<typeof chinaCalendarDay>>): string {
	return { zh: day.nameZh, en: day.nameEn }[locale];
}

function weekdayLabels(firstDay: number, width: 'narrow' | 'short'): string[] {
	const format = dateFormatter({ weekday: width });
	// 1 January 2023 was a Sunday. Local noon avoids DST transitions.
	return Array.from({ length: 7 }, (_, offset) => format.format(new Date(2023, 0, 1 + firstDay + offset, 12)));
}

function monthMarkup(calendar: CalendarSummary, days: CalendarDay[]): string {
	const clock = clockFormatter();
	const longDate = dateFormatter({ year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
	const cursor = localDateKey(calendarCursor);
	const today = localDateKey(new Date());
	const weekdays = weekdayLabels(weekStartsOn, 'short');
	return `<div class="calendar month-view"><div class="weekday-row" role="row">${weekdays.map((day) => `<div class="weekday" role="columnheader">${day}</div>`).join('')}</div><div class="month-grid" id="month-grid" role="grid" aria-label="${calendarText('monthGrid')}" aria-colcount="7" aria-rowcount="6">${days
		.map(({ date, events: dayEvents }, offset) => {
			const key = localDateKey(date);
			const lunar = showLunar ? lunarDate(date, locale) : null;
			const holiday = showChinaHolidays ? chinaCalendarDay(date) : null;
			const selected = key === cursor;
			const dateLabel = longDate.format(date);
			const accessibleLabel = [
				dateLabel,
				lunar?.full,
				holiday ? `${holidayName(holiday)} · ${calendarText(holiday.kind === 'holiday' ? 'off' : 'work')}` : '',
				calendarText(dayEvents.length === 1 ? 'eventCountOne' : 'eventCount', {
					count: formatNumber(dayEvents.length),
				}),
			]
				.filter(Boolean)
				.join(' · ');
			const quickAdd = controlButtonMarkup({
				content: iconMarkup('plus'),
				className: 'day-quick-add',
				label: calendarText('createOnDay'),
				attributes: { 'data-day-create': key },
			});
			const more = dayEvents.length
				? controlButtonMarkup({
						content: formatNumber(dayEvents.length),
						label: calendarText('viewEvents', { day: dateLabel, count: formatNumber(dayEvents.length) }),
						className: 'day-more',
						attributes: {
							'data-agenda-day': key,
							'data-event-count': dayEvents.length,
							style: `--event-color:${eventColor(dayEvents[0], calendar)}`,
						},
					})
				: '';
			return `<div class="day-cell ${date.getMonth() !== calendarCursor.getMonth() ? 'outside' : ''} ${key === today ? 'today' : ''} ${selected ? 'selected' : ''} ${holiday ? `calendar-${holiday.kind}` : ''}" data-day="${key}" role="gridcell" aria-rowindex="${Math.floor(offset / 7) + 1}" aria-colindex="${(offset % 7) + 1}" tabindex="${selected ? '0' : '-1'}" aria-selected="${selected}" aria-label="${html(accessibleLabel)}"${key === today ? ' aria-current="date"' : ''}><div class="day-meta" ${lunar ? `title="${html(lunar.full)}"` : ''}><span class="day-number">${date.getDate()}</span>${lunar ? `<span class="lunar-day">${html(lunar.short)}</span>` : ''}${quickAdd}</div><div class="day-events">${holidayMarkup(date)}${dayEvents
				.slice(0, MONTH_PREVIEW_LIMIT)
				.map((event) => eventButton(event, calendar, clock, false, date))
				.join('')}${more}</div></div>`;
		})
		.join('')}</div></div>`;
}

function currentTimeMarkup(days: Date[]): string {
	const now = new Date();
	if (!days.some((date) => localDateKey(date) === localDateKey(now))) return '';
	const minutes = now.getHours() * 60 + now.getMinutes();
	const label = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
	return `<div class="calendar-current-time" data-current-time style="--current-minute:${minutes}"><time>${label}</time><span></span></div>`;
}

function timeViewMarkup(calendar: CalendarSummary, groups: CalendarDay[]): string {
	const today = localDateKey(new Date());
	const hourFormatter = dateFormatter({ hour: 'numeric' });
	const clock = clockFormatter();
	const hours = Array.from({ length: 24 }, (_, hour) => hour);
	const days = groups.map((group) => group.date);
	const dayCount = days.length;
	return `<div class="calendar time-view ${dayCount === 1 ? 'day-view' : 'week-view'}" style="--calendar-day-count:${dayCount}"><div class="week-header-viewport"><div class="week-days-head"><div class="week-time-zone">${Intl.DateTimeFormat().resolvedOptions().timeZone.replaceAll('_', ' ')}</div>${days
		.map((date) => {
			const lunar = showLunar ? lunarDate(date, locale) : null;
			return controlButtonMarkup({
				content: `<span>${formatDate(date, { weekday: 'short' })}</span><strong>${date.getDate()}</strong>${lunar ? `<small>${html(lunar.short)}</small>` : ''}`,
				title: lunar?.full,
				className: `week-day-head ${localDateKey(date) === today ? 'today' : ''}`,
				attributes: { 'data-focus-day': localDateKey(date) },
			});
		})
		.join('')}</div><div class="week-all-day"><span>${calendarText('allDayRow')}</span>${groups
		.map(
			({ date, events }) =>
				`<div>${holidayMarkup(date, true)}${events
					.filter((event) => event.allDay)
					.map((event) => eventButton(event, calendar, clock, true, date))
					.join('')}</div>`,
		)
		.join(
			'',
		)}</div></div><div class="week-scroll" id="week-scroll"><div class="week-time-grid"><div class="week-hours">${hours.map((hour) => `<time>${hourFormatter.format(new Date(2000, 0, 1, hour))}</time>`).join('')}</div>${groups
		.map(({ date, events }) => {
			const key = localDateKey(date);
			return `<div class="week-day-column ${key === today ? 'today' : ''}" data-week-day="${key}">${layoutTimedEvents(
				events,
				date,
			)
				.map((layout) => {
					const starts = new Date(date);
					starts.setHours(0, layout.top, 0, 0);
					return controlButtonMarkup({
						content: `<time>${clock.format(starts)}</time><strong>${html(layout.event.title)}</strong>${layout.event.location ? `<small>${html(layout.event.location)}</small>` : ''}<span class="event-chip-edit">${iconMarkup('pencil')}</span>`,
						className: 'week-event',
						attributes: {
							style: `--event-color:${eventColor(layout.event, calendar)};--event-top:${layout.top};--event-height:${layout.duration};--event-lane:${layout.lane};--event-columns:${layout.columns}`,
							'data-event': eventCacheKey(layout.event),
						},
					});
				})
				.join('')}</div>`;
		})
		.join('')}${currentTimeMarkup(days)}</div></div></div>`;
}

function agendaMarkup(calendar: CalendarSummary, start: Date, groups: CalendarDay[]): string {
	if (agendaPage.start !== start.getTime()) agendaPage = { start: start.getTime(), index: 0 };
	const clock = clockFormatter();
	const month = dateFormatter({ month: 'long' });
	const weekday = dateFormatter({ weekday: 'long' });
	// Count occurrences per date, but materialize only the visible page.
	const counts = groups.map(
		({ date, events }) => events.length || (showChinaHolidays && chinaCalendarDay(date) ? 1 : 0),
	);
	const page = listPage(
		counts.reduce((total, count) => total + count, 0),
		agendaPage.index,
	);
	agendaPage.index = page.index;
	const days: CalendarDay[] = [];
	let offset = 0;
	for (const [index, { date, events }] of groups.entries()) {
		const count = counts[index];
		if (offset >= page.end) break;
		if (count && offset + count > page.start)
			days.push({ date, events: events.slice(Math.max(0, page.start - offset), page.end - offset) });
		offset += count;
	}
	if (days.length === 0)
		return `<div class="calendar agenda-view"><div class="calendar-empty"><i data-lucide="calendar-check-2"></i><h3>${calendarText('clear')}</h3><p>${calendarText('empty')}</p>${buttonMarkup({ label: calendarText('addEvent'), tone: 'primary', attributes: { 'data-day-create': localDateKey(start) } })}</div></div>`;
	return `<div class="calendar agenda-view"><div class="agenda-list">${days
		.map(({ date, events }) => {
			const key = localDateKey(date);
			const lunar = showLunar ? lunarDate(date, locale) : null;
			return `<section class="agenda-day ${key === localDateKey(new Date()) ? 'today' : ''}"><header><time><strong>${date.getDate()}</strong><span>${month.format(date)} · ${weekday.format(date)}</span></time>${lunar ? `<small title="${html(lunar.full)}">${html(lunar.full)}</small>` : ''}</header><div>${holidayMarkup(date)}${events
				.map((event) =>
					controlButtonMarkup({
						content: `<span class="agenda-event-time">${html(agendaEventTime(event, date, clock))}</span><span><strong>${html(event.title)}</strong>${event.location ? `<small>${iconMarkup('map-pin')}${html(event.location)}</small>` : ''}</span>${iconMarkup('pencil')}`,
						className: 'agenda-event',
						attributes: { style: `--event-color:${eventColor(event, calendar)}`, 'data-event': eventCacheKey(event) },
					}),
				)
				.join(
					'',
				)}${controlButtonMarkup({ content: `${iconMarkup('plus')}${calendarText('add')}`, className: 'agenda-add', attributes: { 'data-day-create': key } })}</div></section>`;
		})
		.join('')}</div>${paginationMarkup('agenda', page)}</div>`;
}

async function openAndRefresh(calendar: CalendarSummary, existing?: CalendarEvent, defaultDate?: Date): Promise<void> {
	const targetCalendar = (existing && calendarForEvent(existing)) || calendar;
	if (await eventDialog(targetCalendar, existing, defaultDate)) {
		invalidateCalendarCache();
		await renderCalendar(true);
	}
}

function bindSurface(calendar: CalendarSummary): void {
	const surface = document.querySelector<HTMLElement>('#calendar-view');
	if (!surface) return;
	surface.querySelectorAll<HTMLElement>('[data-event]').forEach((button) =>
		button.addEventListener('click', () => {
			const event = calendarCache.events.get(button.dataset.event!);
			if (event) void openAndRefresh(calendar, event);
		}),
	);
	surface.querySelectorAll<HTMLElement>('[data-day-create]').forEach((button) =>
		button.addEventListener('click', (event) => {
			event.stopPropagation();
			void openAndRefresh(calendar, undefined, new Date(`${button.dataset.dayCreate}T09:00:00`));
		}),
	);
	fitMonthPreviews(surface);
	const cells = [...surface.querySelectorAll<HTMLElement>('[data-day]')];
	const selectDay = (target: HTMLElement) => {
		calendarCursor = new Date(`${target.dataset.day}T00:00:00`);
		miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
		updateCalendarToolbar();
		document
			.querySelectorAll<HTMLElement>('[data-mini-day]')
			.forEach((day) => day.classList.toggle('selected', day.dataset.miniDay === target.dataset.day));
		cells.forEach((day) => {
			const selected = day === target;
			day.classList.toggle('selected', selected);
			day.tabIndex = selected ? 0 : -1;
			day.setAttribute('aria-selected', String(selected));
		});
	};
	cells.forEach((cell) =>
		cell.addEventListener('click', (event) => {
			if ((event.target as HTMLElement).closest('button')) return;
			selectDay(cell);
			if (cell.classList.contains('outside')) void renderCalendar();
		}),
	);
	cells.forEach((cell) =>
		cell.addEventListener('keydown', (event) => {
			if (event.target !== cell) return;
			const cellIndex = cells.indexOf(cell);
			const current = new Date(`${cell.dataset.day}T00:00:00`);
			const navigationTarget = calendarGridNavigationDate(current, event.key, Math.max(0, cellIndex % 7));
			if (navigationTarget) {
				event.preventDefault();
				calendarCursor = navigationTarget;
				miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
				const key = localDateKey(navigationTarget);
				const target = cells.find((candidate) => candidate.dataset.day === key);
				if (target && !target.classList.contains('outside')) {
					selectDay(target);
					target.focus();
				} else {
					void renderCalendar().then(() =>
						document.querySelector<HTMLElement>(`#month-grid [data-day="${key}"]`)?.focus(),
					);
				}
				return;
			}
			if (event.key !== 'Enter' && event.key !== ' ') return;
			event.preventDefault();
			selectDay(cell);
			if (event.key === 'Enter') void openAndRefresh(calendar, undefined, new Date(`${cell.dataset.day}T09:00:00`));
		}),
	);
	cells.forEach((cell) =>
		cell.addEventListener('dblclick', (event) => {
			if ((event.target as HTMLElement).closest('button')) return;
			void openAndRefresh(calendar, undefined, new Date(`${cell.dataset.day}T09:00:00`));
		}),
	);
	surface.querySelectorAll<HTMLElement>('[data-focus-day]').forEach((button) =>
		button.addEventListener('click', () => {
			calendarCursor = new Date(`${button.dataset.focusDay}T00:00:00`);
			calendarView = 'day';
			trySetLocalStorage('r2_calendar_view', calendarView);
			void renderCalendar();
		}),
	);
	surface.querySelectorAll<HTMLElement>('[data-agenda-day]').forEach((button) =>
		button.addEventListener('click', () => {
			calendarCursor = new Date(`${button.dataset.agendaDay}T00:00:00`);
			calendarView = 'agenda';
			miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
			agendaPage.index = 0;
			trySetLocalStorage('r2_calendar_view', calendarView);
			void renderCalendar();
		}),
	);
	if (calendarView === 'week' || calendarView === 'day') {
		const scroll = surface.querySelector<HTMLElement>('#week-scroll');
		const timeView = surface.querySelector<HTMLElement>('.time-view');
		const head = surface.querySelector<HTMLElement>('.week-days-head');
		const allDay = surface.querySelector<HTMLElement>('.week-all-day');
		if (scroll && scroll.dataset.positioned !== '1') {
			scroll.dataset.positioned = '1';
			const now = new Date();
			scroll.scrollTop = surface.querySelector('[data-current-time]')
				? Math.max(0, (now.getHours() - 2 + now.getMinutes() / 60) * 56)
				: 7 * 56;
		}
		const alignHeader = () => {
			if (!scroll || !timeView) return;
			timeView.style.setProperty('--week-scrollbar-width', `${Math.max(0, scroll.offsetWidth - scroll.clientWidth)}px`);
			const transform = `translateX(${-scroll.scrollLeft}px)`;
			if (head) head.style.transform = transform;
			if (allDay) allDay.style.transform = transform;
		};
		alignHeader();
		scroll?.addEventListener('scroll', alignHeader, { passive: true });
	}
	startCurrentTimeClock();
	refreshIcons();
}

function startCurrentTimeClock(): void {
	if (currentTimeTimer !== null) window.clearInterval(currentTimeTimer);
	currentTimeTimer = null;
	const update = () => {
		const indicator = document.querySelector<HTMLElement>('[data-current-time]');
		if (!indicator) return;
		const now = new Date();
		indicator.style.setProperty('--current-minute', String(now.getHours() * 60 + now.getMinutes()));
		const time = indicator.querySelector('time');
		if (time)
			time.textContent = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
	};
	update();
	if (document.querySelector('[data-current-time]')) currentTimeTimer = window.setInterval(update, 30_000);
}

/** Kept as a public paint hook for cache-oriented tests and integrations. */
export function paintCalendarGrid(calendar: CalendarSummary, gridStart: Date): void {
	const surface = document.querySelector<HTMLElement>('#calendar-view');
	if (!surface) return;
	const previousScroll = surface.querySelector<HTMLElement>('#week-scroll');
	const scrollPosition = previousScroll ? { top: previousScroll.scrollTop, left: previousScroll.scrollLeft } : null;
	const events = activeEvents();
	const days = groupCalendarDays(events, gridStart, { month: 42, week: 7, day: 1, agenda: 31 }[calendarView]);
	surface.innerHTML =
		calendarView === 'month'
			? monthMarkup(calendar, days)
			: calendarView === 'agenda'
				? agendaMarkup(calendar, gridStart, days)
				: timeViewMarkup(calendar, days);
	if (calendarTransitionDirection) {
		const transitionClass = calendarTransitionDirection > 0 ? 'calendar-slide-from-right' : 'calendar-slide-from-left';
		calendarTransitionDirection = 0;
		surface.classList.remove('calendar-slide-from-left', 'calendar-slide-from-right');
		// Restart the directional animation when navigation happens again before it settles.
		void surface.offsetWidth;
		surface.classList.add(transitionClass);
		surface.addEventListener(
			'animationend',
			() => surface.classList.remove('calendar-slide-from-left', 'calendar-slide-from-right'),
			{ once: true },
		);
	}
	bindSurface(calendar);
	bindPagination(surface, (_key, index) => {
		agendaPage.index = index;
		paintCalendarGrid(calendar, gridStart);
		surface.scrollTo?.(0, 0);
	});
	if (scrollPosition) {
		const nextScroll = surface.querySelector<HTMLElement>('#week-scroll');
		if (nextScroll) {
			nextScroll.scrollTop = scrollPosition.top;
			nextScroll.scrollLeft = scrollPosition.left;
			nextScroll.dispatchEvent(new Event('scroll'));
		}
	}
	paintCalendarSidebar(calendar, events);
}

export function paintCalendarSidebar(calendar: CalendarSummary, events = activeEvents()): void {
	const context = sidebarContext();
	if (!context || pageFromPath() !== 'calendar') return;
	const now = Date.now();
	const recent: CalendarEvent[] = [];
	for (const interval of events) {
		if (interval.end >= now) recent.push(interval.event);
		if (recent.length === 8) break;
	}
	const showPast = recent.length === 0 && events.length > 0;
	if (showPast)
		recent.push(
			...events
				.slice(-8)
				.reverse()
				.map((item) => item.event),
		);
	const sourceMarkup = (calendarCache.calendars ?? [])
		.map(
			(source) =>
				`<label>${inputMarkup({ type: 'checkbox', attributes: { 'data-calendar-source': source.id, checked: activeCalendarIds.has(source.id) } })}<span class="calendar-source-color" style="--event-color:${safeColor(source)}"></span><strong>${html(source.displayName)}</strong></label>`,
		)
		.join('');
	const tools = `<div class="sidebar-context-tools">${iconButtonMarkup({ icon: 'plus', label: calendarText('newEvent'), attributes: { 'data-cal-new': true } })}${iconButtonMarkup({ icon: 'refresh-cw', label: calendarText('sync'), attributes: { 'data-cal-refresh': true } })}${iconButtonMarkup({ icon: 'x', label: calendarText('close'), className: 'row-action calendar-sidebar-close', attributes: { 'data-cal-sidebar-close': true } })}</div>`;
	const recentMarkup = recent.length
		? recent
				.map((event) => {
					const startsAt = new Date(event.start);
					return controlButtonMarkup({
						content: `<span class="recent-event-dot" style="--event-color:${eventColor(event, calendar)}"></span><span class="recent-event-copy"><strong>${html(event.title)}</strong><small>${event.allDay ? calendarText('allDay') : formatTime(startsAt)}</small></span><time class="recent-event-date">${formatDate(startsAt, { month: 'short', day: 'numeric' })}</time>`,
						className: 'recent-event collection-tree-row',
						attributes: { 'data-recent-event': eventCacheKey(event) },
					});
				})
				.join('')
		: emptyStateMarkup(calendarText('noEvents'), { compact: true });
	context.innerHTML = workspaceSidebarMarkup({
		label: calendarText('calendar'),
		tools,
		body: `<div id="calendar-picker"></div><div class="calendar-source-list"><p>${calendarText('sources')}</p>${sourceMarkup}<label>${inputMarkup({ type: 'checkbox', attributes: { id: 'calendar-lunar-toggle', checked: showLunar } })}<span class="calendar-source-icon">${iconMarkup('moon-star')}</span><strong>${calendarText('lunar')}</strong></label><label title="${calendarText('verified', { years: formatYears(CHINA_HOLIDAY_YEARS) })}">${inputMarkup({ type: 'checkbox', attributes: { id: 'calendar-holiday-toggle', checked: showChinaHolidays } })}<span class="calendar-source-icon holiday">${iconMarkup('flag')}</span><strong>${calendarText('holidays', { years: formatYears(CHINA_HOLIDAY_YEARS) })}</strong></label></div><section class="calendar-up-next"><h3>${calendarText(showPast ? 'recent' : 'upNext')}</h3><div class="recent-events calendar-agenda-tree">${recentMarkup}</div></section>`,
		treeClass: 'calendar-sidebar-content',
		treeAttributes: { 'data-bottom-sheet-scroll': true },
	});
	paintMiniCalendar();
	context.querySelectorAll<HTMLElement>('[data-recent-event]').forEach((item) =>
		item.addEventListener('click', () => {
			const event = calendarCache.events.get(item.dataset.recentEvent!);
			if (event) runAfterCalendarSidebar(() => void openAndRefresh(calendar, event));
		}),
	);
	context.querySelector('[data-cal-new]')?.addEventListener('click', () => {
		runAfterCalendarSidebar(createCalendarEvent);
	});
	context.querySelector('[data-cal-refresh]')?.addEventListener('click', () => {
		invalidateCalendarCache();
		void renderCalendar(true);
	});
	context.querySelector<HTMLInputElement>('#calendar-lunar-toggle')?.addEventListener('change', (event) => {
		showLunar = (event.currentTarget as HTMLInputElement).checked;
		trySetLocalStorage('r2_calendar_lunar', showLunar ? '1' : '0');
		void renderCalendar();
	});
	context.querySelector<HTMLInputElement>('#calendar-holiday-toggle')?.addEventListener('change', (event) => {
		showChinaHolidays = (event.currentTarget as HTMLInputElement).checked;
		trySetLocalStorage('r2_calendar_china_holidays', showChinaHolidays ? '1' : '0');
		void renderCalendar();
	});
	context.querySelectorAll<HTMLInputElement>('[data-calendar-source]').forEach((input) =>
		input.addEventListener('change', () => {
			const id = input.dataset.calendarSource!;
			if (input.checked) activeCalendarIds.add(id);
			else if (activeCalendarIds.size === 1) {
				input.checked = true;
				toast(calendarText('keepSource'));
				return;
			} else activeCalendarIds.delete(id);
			trySetLocalStorage('r2_calendar_sources', [...activeCalendarIds].join(','));
			invalidateCalendarCache();
			void renderCalendar(true);
		}),
	);
	context
		.querySelector('[data-cal-sidebar-close]')
		?.addEventListener('click', () => calendarSidebarSheet?.requestClose());
	refreshIcons();
}

function runAfterCalendarSidebar(action: () => void): void {
	if (!calendarSidebarSheet) {
		action();
		return;
	}
	calendarSidebarAfterClose = action;
	calendarSidebarSheet.requestClose();
}

function openCalendarSidebar(): void {
	const context = sidebarContext();
	if (!context || !matchMedia(MOBILE_VIEWPORT_QUERY).matches) return;
	calendarSidebarSheet?.destroy();
	const close = () => {
		calendarSidebarSheet?.destroy();
		calendarSidebarSheet = null;
		context.classList.remove('calendar-sidebar-sheet');
		const afterClose = calendarSidebarAfterClose;
		calendarSidebarAfterClose = null;
		if (afterClose) window.setTimeout(afterClose, 0);
	};
	context.classList.add('calendar-sidebar-sheet');
	calendarSidebarSheet = mountBottomSheet(context, close);
	context.querySelector<HTMLElement>('[data-cal-new]')?.focus();
}

function titleForCursor(): string {
	if (calendarView === 'week') {
		const start = startOfWeek(calendarCursor);
		const end = addDays(start, 6);
		return calendarDateRangeLabel(start, end, locale);
	}
	if (calendarView === 'day') {
		const date = formatDate(calendarCursor, {
			year: 'numeric',
			month: 'long',
			day: 'numeric',
		});
		const weekday = formatDate(calendarCursor, { weekday: 'short' });
		return `${date} · ${weekday}`;
	}
	if (calendarView === 'agenda') return calendarDateRangeLabel(calendarCursor, addDays(calendarCursor, 30), locale);
	return formatDate(calendarCursor, { month: 'long', year: 'numeric' });
}

function lunarTitleForCursor(): string {
	if (!showLunar) return '';
	if (calendarView === 'day') return lunarDate(calendarCursor, locale).full;
	let start: Date;
	let end: Date;
	if (calendarView === 'month') {
		start = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
		end = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth() + 1, 0);
	} else if (calendarView === 'week') {
		start = startOfWeek(calendarCursor);
		end = addDays(start, 6);
	} else {
		start = calendarCursor;
		end = addDays(calendarCursor, 30);
	}
	return lunarRangeLabel(start, end, locale, calendarView === 'month');
}

function updateCalendarToolbar(): void {
	const title = document.querySelector<HTMLElement>('#calendar-title');
	const lunar = document.querySelector<HTMLElement>('#calendar-lunar-title');
	const week = document.querySelector<HTMLElement>('#calendar-week-title');
	if (title) title.textContent = titleForCursor();
	if (lunar) {
		lunar.textContent = lunarTitleForCursor();
		lunar.title = lunar.textContent;
		lunar.hidden = !lunar.textContent;
	}
	if (week) {
		const displayWeek =
			calendarView === 'week' ? rowWeekNumber(startOfWeek(calendarCursor)) : isoWeekNumber(calendarCursor);
		week.textContent = calendarText('weekNumber', { week: formatNumber(displayWeek) });
	}
}

function moveCursor(direction: -1 | 1): void {
	if (calendarView === 'month')
		calendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth() + direction, 1);
	else if (calendarView === 'week') calendarCursor = addDays(calendarCursor, direction * 7);
	else if (calendarView === 'day') calendarCursor = addDays(calendarCursor, direction);
	else calendarCursor = addDays(calendarCursor, direction * 31);
	miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
}

function navigateCalendar(direction: -1 | 1): void {
	calendarTransitionDirection = direction;
	moveCursor(direction);
	void renderCalendar();
}

// Only page the month grid. Leave vertical scrolling, pinch zoom and event taps to the browser.
function bindMonthSwipe(stage: HTMLElement, layout: MediaQueryList): void {
	let start: PointerEvent | undefined;
	stage.addEventListener('pointerdown', (event) => {
		const target = event.target as Element;
		start =
			layout.matches &&
			event.pointerType === 'touch' &&
			event.isPrimary &&
			target.closest('#month-grid') &&
			!target.closest('button')
				? event
				: undefined;
	});
	stage.addEventListener('pointercancel', () => {
		start = undefined;
	});
	stage.addEventListener('pointerup', (event) => {
		const origin = start;
		start = undefined;
		if (!origin || origin.pointerId !== event.pointerId || calendarView !== 'month' || !layout.matches) return;
		const dx = event.clientX - origin.clientX;
		const dy = event.clientY - origin.clientY;
		if (Math.abs(dx) >= 56 && Math.abs(dx) > 2 * Math.abs(dy)) navigateCalendar(dx < 0 ? 1 : -1);
	});
}

function moveCalendarSelection(days: number): void {
	calendarCursor = addDays(calendarCursor, days);
	miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
	const key = localDateKey(calendarCursor);
	void renderCalendar().then(() => {
		document.querySelector<HTMLElement>(`[data-day="${CSS.escape(key)}"]`)?.focus();
	});
}

function handleCalendarWheel(event: WheelEvent): void {
	if (calendarView !== 'month' || event.ctrlKey || event.metaKey) return;
	if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.25) return;
	const rawDistance = event.deltaX;
	if (Math.abs(rawDistance) < 1) return;
	event.preventDefault();
	if (performance.now() < calendarWheelLockedUntil) return;
	const scale =
		event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 120 : 1;
	calendarWheelDistance += rawDistance * scale;
	if (calendarWheelResetTimer !== null) window.clearTimeout(calendarWheelResetTimer);
	calendarWheelResetTimer = window.setTimeout(() => {
		calendarWheelDistance = 0;
		calendarWheelResetTimer = null;
	}, 180);
	if (Math.abs(calendarWheelDistance) < 48) return;
	const direction = calendarWheelDistance > 0 ? 1 : -1;
	calendarWheelDistance = 0;
	calendarWheelLockedUntil = performance.now() + 480;
	navigateCalendar(direction);
}

function teardownCalendarResources(): void {
	calendarEventsAbort?.abort();
	calendarEventsAbort = null;
	if (currentTimeTimer !== null) window.clearInterval(currentTimeTimer);
	currentTimeTimer = null;
	if (calendarWheelResetTimer !== null) window.clearTimeout(calendarWheelResetTimer);
	calendarWheelResetTimer = null;
	calendarSidebarAfterClose = null;
	calendarSidebarSheet?.destroy();
	calendarSidebarSheet = null;
}

function jumpToDate(owner: HTMLElement): void {
	const dialog = createModalDialog('small', 'calendar-jump-dialog');
	dialog.setAttribute('aria-labelledby', 'calendar-jump-title');
	dialog.innerHTML = `<form class="dialog-body"><h2 id="calendar-jump-title">${html(calendarText('jump'))}</h2>
		${formFieldMarkup({ label: calendarText('date'), controlId: 'calendar-jump-date', control: inputMarkup({ type: 'date', className: 'input', value: localDateKey(calendarCursor), attributes: { id: 'calendar-jump-date', required: true, min: '1000-01-01', max: '9999-12-31' } }) })}
		${dialogActionsMarkup([buttonMarkup({ label: workspaceText('cancel'), attributes: { 'data-jump-cancel': true } }), buttonMarkup({ label: calendarText('go'), tone: 'primary', type: 'submit' })])}</form>`;
	const input = dialog.querySelector<HTMLInputElement>('#calendar-jump-date')!;
	dialog.querySelector('[data-jump-cancel]')!.addEventListener('click', () => dialog.close());
	dialog.querySelector('form')!.addEventListener('submit', (event) => {
		event.preventDefault();
		if (!input.reportValidity() || !owner.isConnected) return;
		const date = new Date(`${input.value}T00:00:00`);
		if (!Number.isFinite(date.getTime()) || localDateKey(date) !== input.value) return;
		calendarCursor = date;
		miniCalendarCursor = new Date(date.getFullYear(), date.getMonth(), 1);
		agendaPage.index = 0;
		dialog.close();
		void renderCalendar();
	});
	const stop = onDisconnect(owner, () => dialog.close());
	showModalDialog(dialog, { dismissOnBackdrop: true, onClose: stop });
	input.focus();
}

function buildCalendarShell(): void {
	const content = document.querySelector<HTMLDivElement>('#page-content')!;
	// MutationObserver disconnect callbacks run in a later microtask. Tear down
	// the previous owner's global handles synchronously before replacing it.
	teardownCalendarResources();
	calendarOwnerRoot = null;
	const viewNames: Record<CalendarView, string> = {
		month: calendarText('month'),
		week: calendarText('week'),
		day: calendarText('day'),
		agenda: calendarText('agenda'),
	};
	const viewSwitch = segmentControlMarkup({
		label: calendarText('view'),
		className: 'calendar-view-switch',
		items: (['month', 'week', 'day', 'agenda'] as const).map((view) => ({
			label: viewNames[view],
			compactIcon: { month: 'calendar-days', week: 'calendar-range', day: 'calendar', agenda: 'list' }[view],
			active: calendarView === view,
			attributes: { 'data-calendar-view': view, 'data-command-id': `calendar.view-${view}` },
		})),
	});
	const assistantButton = assistantActionButtonMarkup({
		label: calendarText('ai'),
		attributes: { 'data-calendar-ai': true },
	});
	const navigation = `<div class="calendar-nav">${iconButtonMarkup({ icon: 'chevron-left', label: calendarText('previous'), attributes: { id: 'cal-prev', 'data-command-id': 'calendar.previous' } })}${buttonMarkup({ label: calendarText('today'), attributes: { id: 'cal-today', 'data-command-id': 'calendar.today' } })}${iconButtonMarkup({ icon: 'chevron-right', label: calendarText('next'), attributes: { id: 'cal-next', 'data-command-id': 'calendar.next' } })}</div>`;
	const createButton = buttonMarkup({
		label: calendarText('newEvent'),
		icon: 'plus',
		tone: 'primary',
		attributes: { 'data-calendar-create': true, 'data-command-id': 'calendar.create' },
	});
	content.innerHTML = `<div class="calendar-app"><header class="calendar-toolbar workspace-top-row">${iconButtonMarkup({ icon: 'panel-left', label: calendarText('openSidebar'), className: 'row-action calendar-sidebar-button', attributes: { 'data-calendar-sidebar': true } })}<div class="calendar-heading"><div><h2>${controlButtonMarkup({ content: `<span id="calendar-title"></span>${iconMarkup('chevron-down')}`, className: 'calendar-jump', title: calendarText('jump'), attributes: { 'data-calendar-jump': true, 'aria-haspopup': 'dialog' } })}</h2><span class="calendar-week-badge" id="calendar-week-title"></span></div><small id="calendar-lunar-title"></small></div><span class="calendar-toolbar-spacer"></span><div class="calendar-toolbar-actions">${syncStatusMarkup({ label: calendarText('cached'), id: 'calendar-sync' })}${viewSwitch}${navigation}${assistantButton}</div></header><div class="calendar-workbench"><main class="calendar-stage" id="calendar-view"></main></div><footer class="calendar-touch-actions">${createButton}</footer></div>`;
	const ownerRoot = content.querySelector<HTMLElement>('.calendar-app')!;
	calendarOwnerRoot = ownerRoot;
	const touchLayout = matchMedia(MOBILE_VIEWPORT_QUERY);
	bindMonthSwipe(ownerRoot.querySelector<HTMLElement>('#calendar-view')!, touchLayout);
	const dates = ownerRoot.querySelector<HTMLElement>('.calendar-nav')!;
	const touchActions = ownerRoot.querySelector<HTMLElement>('.calendar-touch-actions')!;
	const assistant = ownerRoot.querySelector<HTMLElement>('[data-calendar-ai]')!;
	const placeNavigation = () => {
		if (touchLayout.matches) touchActions.prepend(dates);
		else assistant.before(dates);
	};
	placeNavigation();
	touchLayout.addEventListener?.('change', placeNavigation);
	touchActions.querySelector('[data-calendar-create]')?.addEventListener('click', createCalendarEvent);
	onDisconnect(ownerRoot, () => {
		touchLayout.removeEventListener?.('change', placeNavigation);
		if (calendarOwnerRoot !== ownerRoot) return;
		calendarOwnerRoot = null;
		teardownCalendarResources();
	});
	content
		.querySelector<HTMLElement>('#calendar-view')
		?.addEventListener('wheel', handleCalendarWheel, { passive: false });
	content.querySelector('[data-calendar-sidebar]')?.addEventListener('click', openCalendarSidebar);
	content.querySelector('[data-calendar-ai]')?.addEventListener('click', () => {
		void (async () => {
			const { openCalendarAi } = await import('./calendarAi');
			if (!ownerRoot.isConnected) return;
			const targetCalendar = selectedCalendars()[0] ?? calendarCache.calendars?.[0];
			if (!targetCalendar) return;
			await openCalendarAi(targetCalendar, [...calendarCache.events.values()], async () => {
				invalidateCalendarCache();
				await renderCalendar(true);
			});
		})().catch((error) => toast(errorMessage(error)));
	});
	content.querySelector('[data-calendar-jump]')?.addEventListener('click', () => jumpToDate(ownerRoot));
	content.querySelector('#cal-prev')?.addEventListener('click', () => {
		navigateCalendar(-1);
	});
	content.querySelector('#cal-next')?.addEventListener('click', () => {
		navigateCalendar(1);
	});
	content.querySelector('#cal-today')?.addEventListener('click', () => {
		calendarCursor = new Date();
		calendarCursor.setHours(0, 0, 0, 0);
		miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
		void renderCalendar();
	});
	content.querySelectorAll<HTMLButtonElement>('[data-calendar-view]').forEach((button) =>
		button.addEventListener('click', () => {
			calendarView = button.dataset.calendarView as CalendarView;
			trySetLocalStorage('r2_calendar_view', calendarView);
			content
				.querySelectorAll<HTMLElement>('[data-calendar-view]')
				.forEach((item) => setControlPressed(item, item === button));
			void renderCalendar();
		}),
	);
	updateCalendarToolbar();
	refreshIcons();
}

export async function renderCalendar(forceSync = false): Promise<void> {
	if (pageFromPath() !== 'calendar') return;
	const requestId = ++calendarRequest;
	calendarEventsAbort?.abort();
	calendarEventsAbort = null;
	if (!document.querySelector('#calendar-view')) shell('calendar');
	const content = document.querySelector<HTMLDivElement>('#page-content')!;
	try {
		if (!calendarCache.calendars || !calendarSummariesValidated || forceSync) {
			calendarSummaryRequest ??= api.calendars().then((value) => {
				const calendars = normalizeCalendarSummaries(value);
				if (!calendars) throw new Error('The server returned invalid calendar sources');
				return calendars;
			});
			const summaryRequest = calendarSummaryRequest;
			try {
				const summaries = await summaryRequest;
				if (requestId !== calendarRequest || pageFromPath() !== 'calendar') return;
				reconcileCalendarSummaries(summaries);
				calendarSummariesValidated = true;
			} finally {
				if (calendarSummaryRequest === summaryRequest) calendarSummaryRequest = null;
			}
		}
		if (requestId !== calendarRequest || pageFromPath() !== 'calendar') return;
		const calendars = calendarCache.calendars;
		if (!calendars) throw new Error('Calendar sources are unavailable');
		initializeCalendarSources(calendars);
		if (calendars.length === 0) {
			content.innerHTML = emptyStateMarkup(calendarText('noCalendars'), {
				icon: 'calendar-days',
				className: 'empty-state--fill',
			});
			refreshIcons();
			return;
		}
		const activeCalendars = selectedCalendars();
		const calendar = activeCalendars[0] ?? calendars[0];
		if (!content.querySelector('.calendar-app')) buildCalendarShell();
		content
			.querySelectorAll<HTMLElement>('[data-calendar-view]')
			.forEach((item) => setControlPressed(item, item.dataset.calendarView === calendarView));
		updateCalendarToolbar();
		const window = visibleWindow();
		paintCalendarGrid(calendar, window.start);

		const visibleRange = { from: window.start.getTime(), to: window.end.getTime() };
		const ranges = forceSync ? [visibleRange] : missingRanges(calendarValidatedRanges, visibleRange);
		const syncStatus = document.querySelector<HTMLSpanElement>('#calendar-sync');
		if (!syncStatus) return;
		if (ranges.length === 0) {
			setSyncStatus(syncStatus, calendarText('cached'), 'idle');
			return;
		}
		setSyncStatus(syncStatus, calendarText('syncing'), 'syncing');
		const eventsAbort = new AbortController();
		calendarEventsAbort = eventsAbort;
		const baseEvents = new Map(calendarCache.events);
		let evictedCachedEvents = false;
		if (forceSync) {
			for (const [uid, event] of baseEvents) {
				if (activeCalendarIds.has(event.calendarId) && eventOverlapsRange(event, visibleRange.from, visibleRange.to))
					baseEvents.delete(uid);
			}
		}
		try {
			const requests = activeCalendars.flatMap((source) => ranges.map((range) => ({ source, range })));
			await mapConcurrent(requests, 4, async ({ source, range }) => {
				if (eventsAbort.signal.aborted) throw new DOMException('Calendar sync cancelled', 'AbortError');
				const response = await api.events(
					source.id,
					new Date(range.from).toISOString(),
					new Date(range.to).toISOString(),
					eventsAbort.signal,
				);
				const events = normalizeCalendarEvents(response, source.id);
				if (!events) throw new Error('The server returned invalid calendar events');
				if (mergeCalendarEventBatchBounded(baseEvents, events, visibleRange)) evictedCachedEvents = true;
			});
		} catch (error) {
			eventsAbort.abort();
			throw error;
		} finally {
			if (calendarEventsAbort === eventsAbort) calendarEventsAbort = null;
		}
		if (requestId !== calendarRequest || pageFromPath() !== 'calendar') return;
		calendarCache.events = baseEvents;
		if (evictedCachedEvents) {
			// Evicted events make previous ranges incomplete; revisiting them must fetch again.
			calendarCache.loadedRanges.length = 0;
			calendarValidatedRanges.length = 0;
		}
		ranges.forEach(mergeLoadedRange);
		trimCalendarMemory(visibleRange);
		persistCalendarCache();
		if (requestId !== calendarRequest || pageFromPath() !== 'calendar') return;
		paintCalendarGrid(calendar, window.start);
		setSyncStatus(syncStatus, calendarText('synced'), 'success');
	} catch (error) {
		if (requestId !== calendarRequest || pageFromPath() !== 'calendar') return;
		const syncStatus = document.querySelector<HTMLSpanElement>('#calendar-sync');
		if (syncStatus) {
			setSyncStatus(syncStatus, calendarText('syncFailed'), 'failed');
			toast(errorMessage(error));
		} else content.innerHTML = errorBannerMarkup(errorMessage(error));
	}
}

document.addEventListener('truespace:calendar-settings-changed', () => {
	showLunar = tryGetLocalStorage('r2_calendar_lunar') !== '0';
	showChinaHolidays = tryGetLocalStorage('r2_calendar_china_holidays') !== '0';
	weekStartsOn = tryGetLocalStorage('r2_calendar_week_start') === 'sunday' ? 0 : 1;
	miniCalendarCursor = new Date(calendarCursor.getFullYear(), calendarCursor.getMonth(), 1);
	if (pageFromPath() === 'calendar') void renderCalendar();
});

document.addEventListener('truespace:command:calendar-today', () =>
	document.querySelector<HTMLElement>('#cal-today')?.click(),
);
document.addEventListener('truespace:command:calendar-previous', () =>
	document.querySelector<HTMLElement>('#cal-prev')?.click(),
);
document.addEventListener('truespace:command:calendar-next', () =>
	document.querySelector<HTMLElement>('#cal-next')?.click(),
);
for (const view of ['month', 'week', 'day', 'agenda'] as const) {
	document.addEventListener(`truespace:command:calendar-view-${view}`, () =>
		document.querySelector<HTMLElement>(`[data-calendar-view="${view}"]`)?.click(),
	);
}
for (const days of [-7, -1, 1, 7]) {
	document.addEventListener(`truespace:command:calendar-move-${days}`, () => moveCalendarSelection(days));
}
function createCalendarEvent() {
	const calendar = selectedCalendars()[0] ?? calendarCache.calendars?.[0];
	if (!calendar) return;
	const start = new Date(calendarCursor);
	start.setHours(9, 0, 0, 0);
	void openAndRefresh(calendar, undefined, start);
}
document.addEventListener('truespace:command:calendar-create', createCalendarEvent);
