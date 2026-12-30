/** @vitest-environment jsdom */

import type { CalendarEvent } from '@r2-webdav/shared-types';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../api/client';
import { eventDialog } from './calendarEventDialog';
import {
	calendarCache,
	calendarCursor,
	eventCacheKey,
	invalidateCalendarCache,
	mergeLoadedRange,
	renderCalendar,
} from './calendar';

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
	invalidateCalendarCache();
	document.body.replaceChildren();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
	Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
});

it('keeps one date navigator across phone and desktop and creates on the tapped day', async () => {
	const viewport = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
	vi.stubGlobal('matchMedia', () => viewport);
	history.replaceState({}, '', '/calendar');
	document.body.innerHTML = '<div id="page-content"><main id="calendar-view"></main></div>';
	calendarCursor.setFullYear(2027, 8, 1);
	vi.spyOn(api, 'calendars').mockResolvedValue([calendar]);
	vi.spyOn(api, 'events').mockResolvedValue([]);
	await renderCalendar(true);
	document.querySelector<HTMLButtonElement>('[data-calendar-view="month"]')!.click();
	const touch = document.querySelector('.calendar-touch-actions')!;
	const today = touch.querySelector('#cal-today');
	expect(today).toBeTruthy();
	document.querySelector<HTMLElement>('[data-day="2027-09-12"]')!.click();
	touch.querySelector<HTMLButtonElement>('[data-calendar-create]')!.click();
	await vi.waitFor(() =>
		expect(document.querySelector<HTMLInputElement>('#event-start')?.value).toBe('2027-09-12T09:00'),
	);
	document.querySelector<HTMLDialogElement>('dialog')!.close();
	viewport.matches = false;
	viewport.addEventListener.mock.calls.find(([type]) => type === 'change')![1]();
	expect(document.querySelector('.calendar-toolbar #cal-today')).toBe(today);
	expect(document.querySelectorAll('#cal-today')).toHaveLength(1);
});

it('jumps across years, keeps the selected view, and ignores cancel and an empty date', async () => {
	history.replaceState({}, '', '/calendar');
	document.body.innerHTML = '<div id="page-content"><main id="calendar-view"></main></div>';
	vi.spyOn(api, 'calendars').mockResolvedValue([calendar]);
	vi.spyOn(api, 'events').mockResolvedValue([]);
	await renderCalendar(true);
	document.querySelector<HTMLButtonElement>('[data-calendar-view="month"]')!.click();
	const open = () => document.querySelector<HTMLButtonElement>('[data-calendar-jump]')!.click();
	open();
	const date = document.querySelector<HTMLInputElement>('#calendar-jump-date')!;
	const submit = () => date.form!.dispatchEvent(new Event('submit', { cancelable: true }));
	date.value = '';
	submit();
	expect(document.querySelector('dialog[open]')).toBeTruthy();
	date.value = '2028-02-29';
	submit();
	await vi.waitFor(() => expect(document.querySelector('[data-day="2028-02-29"][aria-selected="true"]')).toBeTruthy());
	open();
	expect(document.querySelector<HTMLInputElement>('#calendar-jump-date')!.value).toBe('2028-02-29');
	document.querySelector<HTMLInputElement>('#calendar-jump-date')!.value = '2029-02-20';
	document.querySelector<HTMLButtonElement>('[data-jump-cancel]')!.click();
	expect(document.querySelector('[data-day="2028-02-29"][aria-selected="true"]')).toBeTruthy();
	expect(document.querySelector('dialog[open]')).toBeNull();
});

it('pages a dense agenda without dropping repeated daily occurrences', async () => {
	history.replaceState({}, '', '/calendar');
	document.body.innerHTML = '<div id="page-content"></div>';
	calendarCursor.setFullYear(2027, 8, 1);
	calendarCache.calendars = [calendar];
	calendarCache.events.clear();
	vi.spyOn(api, 'calendars').mockResolvedValue([calendar]);
	const events = Array.from(
		{ length: 205 },
		(_, index): CalendarEvent => ({
			uid: `dense-${index}`,
			title: `Dense ${index}`,
			calendarId: calendar.id,
			start: new Date(2027, 8, 1, 9).toISOString(),
			end: new Date(2027, 8, 1, 10).toISOString(),
			allDay: false,
		}),
	);
	vi.spyOn(api, 'events').mockResolvedValue(events);
	// Use an existing view host so the test can mount the shell with its normal controls.
	document.querySelector('#page-content')!.innerHTML = '<main id="calendar-view"></main>';
	await renderCalendar(true);
	document.querySelector<HTMLButtonElement>('[data-calendar-view="agenda"]')!.click();
	await vi.waitFor(() => expect(document.querySelectorAll('.agenda-event')).toHaveLength(100));
	const seen = new Set<string>();
	for (let page = 0; page < 3; page += 1) {
		document.querySelectorAll<HTMLElement>('.agenda-event').forEach((entry) => seen.add(entry.dataset.event!));
		if (page < 2)
			document.querySelector<HTMLButtonElement>(`[data-page-key="agenda"][data-page-index="${page + 1}"]`)!.click();
	}
	expect(seen.size).toBe(205);
	expect(document.querySelectorAll('.agenda-event')).toHaveLength(5);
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
