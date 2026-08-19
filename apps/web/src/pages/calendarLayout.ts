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

export function eventOccursOnDay(event: CalendarEvent, date: Date): boolean {
	const start = startOfLocalDay(date).getTime();
	const end = new Date(start);
	end.setDate(end.getDate() + 1);
	return Date.parse(event.start) < end.getTime() && Date.parse(event.end) > start;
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
		.filter((event) => !event.allDay && eventOccursOnDay(event, date))
		.map((event) => ({
			event,
			start: Math.max(dayStart, Date.parse(event.start)),
			end: Math.min(dayEnd, Date.parse(event.end)),
		}))
		.filter((entry) => entry.end > entry.start)
		.sort((left, right) => left.start - right.start || right.end - left.end);
	const result: TimedEventLayout[] = [];
	let group: typeof entries = [];
	let groupEnd = 0;
	const flush = () => {
		if (!group.length) return;
		const laneEnds: number[] = [];
		const placed = group.map((entry) => {
			let lane = laneEnds.findIndex((end) => end <= entry.start);
			if (lane < 0) lane = laneEnds.length;
			laneEnds[lane] = entry.end;
			return { entry, lane };
		});
		const columns = Math.max(1, laneEnds.length);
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
