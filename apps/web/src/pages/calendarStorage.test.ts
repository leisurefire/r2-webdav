/** @vitest-environment jsdom */

import { afterEach, expect, it, vi } from 'vitest';
import { calendarText } from '../i18n/calendar';
import { formatNumber } from '../i18n/format';
import { normalizeCalendarEvents, normalizeCalendarSummaries } from '../calendarValidation';

afterEach(() => {
	vi.unstubAllGlobals();
	document.body.replaceChildren();
});

it('loads and maintains calendar caches when browser storage is unavailable', async () => {
	vi.stubGlobal('localStorage', {
		getItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		setItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
		removeItem: () => {
			throw new DOMException('Access denied', 'SecurityError');
		},
	});
	document.body.innerHTML = '<div id="app"></div>';

	const { hydrateCalendarCache, localDateKey, persistCalendarCache } = await import('./calendar');
	expect(localDateKey(new Date(2026, 7, 20))).toBe('2026-08-20');
	expect(() => hydrateCalendarCache()).not.toThrow();
	expect(() => persistCalendarCache()).not.toThrow();
});

it('hydrates only bounded, structurally valid calendar cache records', async () => {
	const values = new Map<string, string>();
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => values.set(key, value),
		removeItem: (key: string) => values.delete(key),
	});
	const { calendarCache, hydrateCalendarCache } = await import('./calendar');
	const payload = {
		calendars: [{ id: 'default', displayName: 'Calendar', color: '#0f6fec', ctag: '1' }],
		events: [
			{
				uid: 'event-1',
				title: 'Safe',
				start: '2026-08-20T09:00:00.000Z',
				end: '2026-08-20T10:00:00.000Z',
				allDay: false,
				calendarId: 'default',
			},
		],
		loadedRanges: [{ from: Date.UTC(2026, 7, 20), to: Date.UTC(2026, 7, 21) }],
	};
	values.set('r2_calendar_cache', JSON.stringify(payload));
	hydrateCalendarCache();
	expect(calendarCache.events.size).toBe(1);
	expect(calendarCache.loadedRanges).toEqual(payload.loadedRanges);

	calendarCache.calendars = null;
	calendarCache.events.clear();
	calendarCache.loadedRanges.length = 0;
	values.set('r2_calendar_cache', JSON.stringify({ ...payload, loadedRanges: [{ from: 10, to: 5 }] }));
	hydrateCalendarCache();
	expect(calendarCache.calendars).toBeNull();
	expect(calendarCache.events.size).toBe(0);
});

it('invalidates cached ranges and source events when calendar ctags change', async () => {
	const { calendarCache, eventCacheKey, reconcileCalendarSummaries } = await import('./calendar');
	const event = {
		uid: 'changed',
		title: 'Changed',
		start: '2026-08-20T09:00:00.000Z',
		end: '2026-08-20T10:00:00.000Z',
		allDay: false,
		calendarId: 'default',
	};
	calendarCache.calendars = [{ id: 'default', displayName: 'Calendar', color: '#0f6fec', ctag: '1' }];
	calendarCache.events = new Map([[eventCacheKey(event), event]]);
	calendarCache.loadedRanges = [{ from: 1, to: 2 }];
	reconcileCalendarSummaries([{ id: 'default', displayName: 'Calendar', color: '#0f6fec', ctag: '2' }]);
	expect(calendarCache.events.size).toBe(0);
	expect(calendarCache.loadedRanges).toEqual([]);
});

it('defaults a huge source list to a small active set and rejects more than 5k visible events', async () => {
	const {
		activeCalendarSourceCount,
		initializeCalendarSources,
		MAX_CALENDAR_MEMORY_EVENTS,
		mergeBoundedCalendarEvents,
	} = await import('./calendar');
	initializeCalendarSources(
		Array.from({ length: 1_000 }, (_, index) => ({
			id: `source-${index}`,
			displayName: `Source ${index}`,
			color: '#0f6fec',
			ctag: '1',
		})),
	);
	expect(activeCalendarSourceCount()).toBe(10);
	const from = Date.UTC(2026, 7, 20);
	const events = Array.from({ length: MAX_CALENDAR_MEMORY_EVENTS + 1 }, (_, index) => ({
		uid: `event-${index}`,
		title: `Event ${index}`,
		start: new Date(from + index).toISOString(),
		end: new Date(from + 60_000 + index).toISOString(),
		allDay: false,
		calendarId: 'source-0',
	}));
	const existing = new Map();
	const range = { from, to: from + 86_400_000 };
	expect(MAX_CALENDAR_MEMORY_EVENTS).toBe(5000);
	expect(mergeBoundedCalendarEvents(existing, [events.slice(0, -1)], range).size).toBe(MAX_CALENDAR_MEMORY_EVENTS);
	expect(() => mergeBoundedCalendarEvents(existing, [events], range)).toThrow(
		calendarText('eventLimit', { count: formatNumber(MAX_CALENDAR_MEMORY_EVENTS) }),
	);
	expect(existing.size).toBe(0);
});

it('merges source responses incrementally and stops at the global character budget', async () => {
	const { MAX_CALENDAR_MEMORY_CHARACTERS, mergeCalendarEventBatchBounded } = await import('./calendar');
	expect(MAX_CALENDAR_MEMORY_CHARACTERS).toBe(8 * 1024 * 1024);
	const from = Date.UTC(2026, 7, 20);
	const merged = new Map();
	const events = (offset: number, length: number) =>
		Array.from({ length }, (_, index) => ({
			uid: `event-${offset + index}`,
			title: 'Large event',
			description: 'x'.repeat(20_000),
			start: new Date(from + offset + index).toISOString(),
			end: new Date(from + 60_000 + offset + index).toISOString(),
			allDay: false,
			calendarId: 'source-0',
		}));
	const visibleRange = { from, to: from + 86_400_000 };
	mergeCalendarEventBatchBounded(merged, events(0, 400), visibleRange);
	expect(merged.size).toBe(400);
	expect(() => mergeCalendarEventBatchBounded(merged, events(400, 20), visibleRange)).toThrow(
		calendarText('contentLimit'),
	);
});

it('normalizes bounded network calendar data without rejecting valid CalDAV identifiers', () => {
	expect(
		normalizeCalendarSummaries(
			Array.from({ length: 401 }, (_, index) => ({
				id: `source-${index}`,
				displayName: 'Calendar',
				color: '#0f6fec',
				ctag: '1',
			})),
		),
	).toBeNull();
	const event = {
		uid: '第三方逻辑标识',
		resourceName: 'client-item.ics',
		title: 'Zero duration from CalDAV',
		start: '2026-08-20T09:00:00.000Z',
		end: '2026-08-20T09:00:00.000Z',
		allDay: false,
		calendarId: 'default',
	};
	expect(normalizeCalendarEvents([event], 'default')).toMatchObject([
		{ uid: '第三方逻辑标识', resourceName: 'client-item.ics' },
	]);
	expect(normalizeCalendarEvents([event, event], 'default')).toBeNull();
	expect(normalizeCalendarEvents([event, { ...event, resourceName: 'second-item.ics' }], 'default')).toHaveLength(2);
	expect(normalizeCalendarEvents([{ ...event, title: 'x'.repeat(201) }], 'default')).toBeNull();
	expect(
		normalizeCalendarEvents(Array.from({ length: 401 }, (_, index) => ({ ...event, uid: `event-${index}` }))),
	).toBeNull();
});
