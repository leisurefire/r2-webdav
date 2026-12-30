import type { CalendarEvent } from '@r2-webdav/shared-types';
import { describe, expect, it } from 'vitest';
import {
	groupCalendarDays,
	orderedCalendarEvents,
	eventDayPosition,
	eventOccursOnDay,
	layoutTimedEvents,
	normalizeAllDayRange,
} from './calendarLayout';

function event(start: Date, end: Date, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
	return {
		uid: crypto.randomUUID(),
		title: 'Event',
		start: start.toISOString(),
		end: end.toISOString(),
		allDay: false,
		calendarId: 'calendar-1',
		...overrides,
	};
}

describe('calendar event layout', () => {
	it.each([new Date(2026, 2, 6, 12), new Date(2026, 9, 30, 12)])(
		'groups instants, half-open intervals and all-day events by local calendar day from %s',
		(first) => {
			const date = (offset: number, hour = 0) =>
				new Date(first.getFullYear(), first.getMonth(), first.getDate() + offset, hour);
			const items = [
				event(date(1), date(1)),
				event(date(-4), date(2), { allDay: true }),
				event(date(-1), date(0)),
				event(date(1, 23), date(3, 1)),
				event(date(3), date(4)),
				event(date(0, 2), date(1)),
				event(date(4), date(5)),
				event(date(0), date(0)),
				event(date(2), date(2)),
			];
			const ordered = orderedCalendarEvents(items);
			const days = groupCalendarDays(ordered, first, 4);
			expect(days).toHaveLength(4);
			for (const [offset, day] of days.entries()) {
				expect(day.date).toEqual(date(offset));
				expect(day.events).toEqual(
					items
						.filter((item) => eventOccursOnDay(item, day.date))
						.sort((a, b) => Date.parse(a.start) - Date.parse(b.start)),
				);
			}
			expect(groupCalendarDays(ordered, first, 0)).toEqual([]);
		},
	);
	it('uses absolute times for events with different offsets and preserves ties', () => {
		const early = event(new Date(), new Date(), {
			start: '2026-12-01T09:00:00+08:00',
			end: '2026-12-01T09:30:00+08:00',
		});
		const late = { ...early, start: '2026-12-01T05:00:00Z', end: '2026-12-01T06:00:00Z' };
		const same = { ...early, uid: 'same' };
		expect(orderedCalendarEvents([late, early, same]).map((x) => x.event)).toEqual([early, same, late]);
	});

	it('shows an all-day event on every covered day with continuation state', () => {
		const item = event(new Date(2026, 7, 20), new Date(2026, 7, 23), { allDay: true });
		expect(eventOccursOnDay(item, new Date(2026, 7, 19))).toBe(false);
		expect(eventOccursOnDay(item, new Date(2026, 7, 20))).toBe(true);
		expect(eventOccursOnDay(item, new Date(2026, 7, 21))).toBe(true);
		expect(eventOccursOnDay(item, new Date(2026, 7, 22))).toBe(true);
		expect(eventOccursOnDay(item, new Date(2026, 7, 23))).toBe(false);
		expect(eventDayPosition(item, new Date(2026, 7, 21))).toEqual({
			continuesBefore: true,
			continuesAfter: true,
		});
	});

	it('keeps an existing multi-day span when an invalid end needs normalization', () => {
		const normalized = normalizeAllDayRange(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 10), 3);
		expect(normalized.start).toEqual(new Date(2026, 7, 20));
		expect(normalized.end).toEqual(new Date(2026, 7, 23));
	});

	it('assigns overlapping timed events to separate lanes', () => {
		const date = new Date(2026, 7, 20);
		const items = [
			event(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 11)),
			event(new Date(2026, 7, 20, 10), new Date(2026, 7, 20, 12)),
			event(new Date(2026, 7, 20, 10, 30), new Date(2026, 7, 20, 10, 45)),
			event(new Date(2026, 7, 20, 12), new Date(2026, 7, 20, 13)),
		];
		const layout = layoutTimedEvents(items, date);
		expect(layout.slice(0, 3).map((item) => item.lane)).toEqual([0, 1, 2]);
		expect(layout.slice(0, 3).every((item) => item.columns === 3)).toBe(true);
		expect(layout[3].columns).toBe(1);
	});

	it('lays out a large fully-overlapping group without quadratic lane scans', () => {
		const date = new Date(2026, 7, 20);
		const items = Array.from({ length: 5_000 }, (_, index) =>
			event(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 10), { uid: `event-${index}` }),
		);
		const layout = layoutTimedEvents(items, date);
		expect(layout).toHaveLength(items.length);
		expect(layout.map((item) => item.lane)).toEqual(Array.from({ length: items.length }, (_, index) => index));
		expect(layout.every((item) => item.columns === items.length)).toBe(true);
	});

	it('reuses the lowest free lane for chained overlaps', () => {
		const date = new Date(2026, 7, 20);
		const layout = layoutTimedEvents(
			[
				event(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 12)),
				event(new Date(2026, 7, 20, 9), new Date(2026, 7, 20, 10)),
				event(new Date(2026, 7, 20, 10), new Date(2026, 7, 20, 11)),
			],
			date,
		);
		expect(layout.map((item) => item.lane)).toEqual([0, 1, 1]);
		expect(layout.every((item) => item.columns === 2)).toBe(true);
	});

	it('renders a zero-duration CalDAV event with a minimum visible height', () => {
		const date = new Date(2026, 7, 20);
		const instant = new Date(2026, 7, 20, 9);
		const item = event(instant, instant);
		expect(eventOccursOnDay(item, date)).toBe(true);
		expect(layoutTimedEvents([item], date)).toMatchObject([{ top: 9 * 60, duration: 24 }]);
	});
});
