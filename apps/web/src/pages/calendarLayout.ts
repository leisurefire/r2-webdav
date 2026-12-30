import type { CalendarEvent } from '@r2-webdav/shared-types';

export interface TimedEventLayout {
	event: CalendarEvent;
	top: number;
	duration: number;
	lane: number;
	columns: number;
}

export function startOfLocalDay(date: Date): Date {
	const result = new Date(date);
	result.setHours(0, 0, 0, 0);
	return result;
}

export function eventOverlapsRange(event: CalendarEvent, from: number, to: number): boolean {
	const eventStart = Date.parse(event.start);
	const eventEnd = Date.parse(event.end);
	if (eventEnd === eventStart) return eventStart >= from && eventStart < to;
	return eventStart < to && eventEnd > from;
}

interface CalendarInterval {
	event: CalendarEvent;
	start: number;
	end: number;
}

export function orderedCalendarEvents(events: Iterable<CalendarEvent>): CalendarInterval[] {
	const ordered: CalendarInterval[] = [];
	for (const event of events) {
		const start = Date.parse(event.start);
		const end = Date.parse(event.end);
		if (end >= start) ordered.push({ event, start, end });
	}
	return ordered.sort((a, b) => a.start - b.start);
}

export interface CalendarDay {
	date: Date;
	events: CalendarEvent[];
}

/** Sweep in start order. Only visit the local dates each event actually covers. */
export function groupCalendarDays(ordered: readonly CalendarInterval[], first: Date, count: number): CalendarDay[] {
	const start = startOfLocalDay(first);
	const days: CalendarDay[] = [];
	const boundaries = [start.getTime()];
	for (let index = 0; index < count; index++) {
		days.push({ date: new Date(boundaries[index]), events: [] });
		const next = new Date(start);
		next.setDate(start.getDate() + index + 1);
		boundaries.push(next.getTime());
	}
	let firstDay = 0;
	for (const { event, start, end } of ordered) {
		while (firstDay < count && boundaries[firstDay + 1] <= start) firstDay++;
		if (firstDay === count) break;
		// CalDAV permits an instant. It belongs to its start day, even at midnight.
		const exclusiveEnd = end === start ? start + 1 : end;
		for (let index = firstDay; index < count && boundaries[index] < exclusiveEnd; index++) {
			days[index].events.push(event);
		}
	}
	return days;
}

export function eventOccursOnDay(event: CalendarEvent, date: Date): boolean {
	const start = startOfLocalDay(date).getTime();
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	return eventOverlapsRange(event, start, end.getTime());
}

export function eventDayPosition(
	event: CalendarEvent,
	date: Date,
): { continuesBefore: boolean; continuesAfter: boolean } {
	const start = startOfLocalDay(date).getTime();
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	return {
		continuesBefore: Date.parse(event.start) < start,
		continuesAfter: Date.parse(event.end) > end.getTime(),
	};
}

export function normalizeAllDayRange(start: Date, end: Date, fallbackSpan = 1): { start: Date; end: Date } {
	const normalizedStart = startOfLocalDay(start);
	let normalizedEnd = startOfLocalDay(end);
	if (normalizedEnd <= normalizedStart) {
		normalizedEnd = new Date(normalizedStart);
		normalizedEnd.setDate(normalizedEnd.getDate() + Math.max(1, fallbackSpan));
	}
	return { start: normalizedStart, end: normalizedEnd };
}

export function layoutTimedEvents(events: CalendarEvent[], date: Date): TimedEventLayout[] {
	const dayStart = startOfLocalDay(date).getTime();
	const dayEndDate = new Date(dayStart);
	dayEndDate.setDate(dayEndDate.getDate() + 1);
	const dayEnd = dayEndDate.getTime();
	const entries = events
		.filter((event) => !event.allDay)
		.map((event) => {
			const start = Date.parse(event.start);
			return {
				event,
				start: Math.max(dayStart, start),
				end: Math.min(dayEnd, Math.max(start + 1, Date.parse(event.end))),
			};
		})
		.filter((entry) => entry.end > entry.start)
		.sort((left, right) => left.start - right.start || right.end - left.end);
	const result: TimedEventLayout[] = [];
	let group: typeof entries = [];
	let groupEnd = 0;
	const flush = () => {
		if (!group.length) return;
		type ActiveLane = { end: number; lane: number };
		const active: ActiveLane[] = [];
		const available: number[] = [];
		const pushHeap = <T>(heap: T[], value: T, compare: (left: T, right: T) => number) => {
			heap.push(value);
			let index = heap.length - 1;
			while (index > 0) {
				const parent = (index - 1) >>> 1;
				if (compare(heap[parent], value) <= 0) break;
				heap[index] = heap[parent];
				index = parent;
			}
			heap[index] = value;
		};
		const popHeap = <T>(heap: T[], compare: (left: T, right: T) => number): T | undefined => {
			const first = heap[0];
			const tail = heap.pop();
			if (heap.length && tail !== undefined) {
				let index = 0;
				while (true) {
					const left = index * 2 + 1;
					if (left >= heap.length) break;
					const right = left + 1;
					const child = right < heap.length && compare(heap[right], heap[left]) < 0 ? right : left;
					if (compare(heap[child], tail) >= 0) break;
					heap[index] = heap[child];
					index = child;
				}
				heap[index] = tail;
			}
			return first;
		};
		const byEnd = (left: ActiveLane, right: ActiveLane) => left.end - right.end || left.lane - right.lane;
		const byLane = (left: number, right: number) => left - right;
		let laneCount = 0;
		const placed = group.map((entry) => {
			while (active[0]?.end <= entry.start) {
				const released = popHeap(active, byEnd)!;
				pushHeap(available, released.lane, byLane);
			}
			const lane = popHeap(available, byLane) ?? laneCount++;
			pushHeap(active, { end: entry.end, lane }, byEnd);
			return { entry, lane };
		});
		const columns = Math.max(1, laneCount);
		for (const { entry, lane } of placed) {
			const top = (entry.start - dayStart) / 60_000;
			result.push({
				event: entry.event,
				top,
				duration: Math.max(24, Math.min(24 * 60 - top, (entry.end - entry.start) / 60_000)),
				lane,
				columns,
			});
		}
		group = [];
		groupEnd = 0;
	};
	for (const entry of entries) {
		if (group.length && entry.start >= groupEnd) flush();
		group.push(entry);
		groupEnd = Math.max(groupEnd, entry.end);
	}
	flush();
	return result;
}
