/** @vitest-environment jsdom */

import type { CalendarEvent } from '@r2-webdav/shared-types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { eventDialog } from './calendarEventDialog';
import { calendarCache, calendarCursor, eventCacheKey, mergeLoadedRange, renderCalendar } from './calendar';

const calendar = { id: 'default', displayName: 'Calendar', color: '#0f6fec', ctag: '1' };

beforeEach(() => {
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
	vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
	Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
		configurable: true,
		value() {
			this.setAttribute('open', '');
		},
	});
	Object.defineProperty(HTMLDialogElement.prototype, 'close', {
		configurable: true,
		value(returnValue = '') {
			this.returnValue = returnValue;
			this.removeAttribute('open');
			this.dispatchEvent(new Event('close'));
		},
	});
});

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('preserves yearly recurrence when editing an ordinary recurring event', async () => {
	const existing: CalendarEvent = {
		uid: 'annual-review',
		title: 'Annual review',
		calendarId: calendar.id,
		start: '2027-08-10T09:00:00.000Z',
		end: '2027-08-10T10:00:00.000Z',
		seriesStart: '2020-08-10T09:00:00.000Z',
		recurrence: 'yearly',
		kind: 'event',
		allDay: false,
	};
	const save = vi.spyOn(api, 'putEvent').mockResolvedValue(existing);
	const done = eventDialog(calendar, existing);
	const form = document.querySelector<HTMLFormElement>('#event-form')!;
	form.querySelector<HTMLInputElement>('#event-title')!.value = 'Updated annual review';
	form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
	await expect(done).resolves.toBe('saved');
	expect(save).toHaveBeenCalledWith(
		calendar.id,
		expect.objectContaining({
			title: 'Updated annual review',
			recurrence: 'yearly',
			start: '2020-08-10T09:00:00.000Z',
			end: '2020-08-10T10:00:00.000Z',
		}),
	);
});

it('invalidates ranges after cache eviction and refreshes zero-duration events at the visible boundary', async () => {
	history.replaceState({}, '', '/calendar');
	document.body.innerHTML =
		'<div id="page-content"><div class="calendar-app"><span id="calendar-sync"></span><main id="calendar-view"></main></div></div>';
	calendarCursor.setFullYear(2027, 8, 1);
	calendarCache.calendars = [calendar];
	const old: CalendarEvent = {
		uid: 'old',
		title: 'Old event',
		calendarId: calendar.id,
		start: '2020-01-01T09:00:00.000Z',
		end: '2020-01-01T10:00:00.000Z',
		allDay: false,
	};
	calendarCache.events = new Map(
		Array.from({ length: 5_000 }, (_, index) => {
			const event = { ...old, uid: `old-${index}` };
			return [eventCacheKey(event), event];
		}),
	);
	const oldRange = { from: Date.UTC(2019, 0, 1), to: Date.UTC(2021, 0, 1) };
	mergeLoadedRange(oldRange);
	vi.spyOn(api, 'calendars').mockResolvedValue([calendar]);
	const fetchEvents = vi.spyOn(api, 'events').mockImplementation(async (_id, from) => [
		{
			...old,
			uid: 'instant',
			title: 'Instant at range start',
			start: from,
			end: from,
		},
	]);
	await renderCalendar();
	expect(fetchEvents).toHaveBeenCalledTimes(1);
	expect(calendarCache.events.size).toBe(5_000);
	expect(calendarCache.loadedRanges).not.toContainEqual(oldRange);
	expect(document.querySelector('#calendar-view')?.textContent).toContain('Instant at range start');
	fetchEvents.mockResolvedValue([]);
	await renderCalendar(true);
	expect([...calendarCache.events.values()].some((event) => event.uid === 'instant')).toBe(false);
	calendarCursor.setFullYear(2020, 0, 1);
	await renderCalendar();
	expect(fetchEvents).toHaveBeenCalledTimes(3);
});
