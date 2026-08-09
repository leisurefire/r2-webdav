import type { CalendarEvent } from '@r2-webdav/shared-types';
import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', {
	getItem: () => null,
	setItem: () => undefined,
	removeItem: () => undefined,
});
vi.stubGlobal('navigator', { language: 'en-US' });
vi.stubGlobal('document', {
	documentElement: { lang: '' },
	querySelector: () => null,
	addEventListener: () => undefined,
});
const { parseCalendarAiPlan } = await import('./calendarAi');

const event: CalendarEvent = {
	uid: 'existing-1',
	title: 'Project review',
	start: '2026-08-10T07:00:00.000Z',
	end: '2026-08-10T08:00:00.000Z',
	allDay: false,
	calendarId: 'default',
};

describe('parseCalendarAiPlan', () => {
	it('normalizes a fenced create/update/delete plan', () => {
		const plan = parseCalendarAiPlan(
			'```json\n' +
				JSON.stringify({
					summary: 'Move the review and add focus time.',
					operations: [
						{
							action: 'update',
							uid: event.uid,
							changes: { start: '2026-08-10T08:00:00+00:00', end: '2026-08-10T09:00:00+00:00' },
						},
						{
							action: 'create',
							event: { title: 'Focus time', start: '2026-08-11T01:00:00Z', end: '2026-08-11T03:00:00Z', allDay: false },
						},
					],
				}) +
				'\n```',
			[event],
			'default',
		);
		expect(plan.operations).toHaveLength(2);
		expect(plan.operations[0]).toMatchObject({
			action: 'update',
			uid: 'existing-1',
			event: { title: 'Project review', start: '2026-08-10T08:00:00.000Z' },
		});
		expect(plan.operations[1]).toMatchObject({
			action: 'create',
			event: { title: 'Focus time', calendarId: 'default' },
		});
	});

	it('rejects unknown UIDs and invalid ranges', () => {
		expect(() =>
			parseCalendarAiPlan(JSON.stringify({ operations: [{ action: 'delete', uid: 'invented' }] }), [event], 'default'),
		).toThrow(/not in the calendar/);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [
						{
							action: 'create',
							event: { title: 'Broken', start: '2026-08-10T10:00:00Z', end: '2026-08-10T09:00:00Z' },
						},
					],
				}),
				[event],
				'default',
			),
		).toThrow(/end after/);
	});

	it('rejects duplicate mutations and oversized plans', () => {
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({
					operations: [
						{ action: 'update', uid: event.uid, changes: { title: 'First' } },
						{ action: 'delete', uid: event.uid },
					],
				}),
				[event],
				'default',
			),
		).toThrow(/twice/);
		expect(() =>
			parseCalendarAiPlan(
				JSON.stringify({ operations: Array.from({ length: 21 }, () => ({ action: 'create' })) }),
				[event],
				'default',
			),
		).toThrow(/at most 20/);
	});

	it('updates the series start without stretching a recurring occurrence', () => {
		const occurrence: CalendarEvent = {
			...event,
			uid: 'birthday-1',
			start: '2026-08-10T00:00:00.000Z',
			end: '2026-08-11T00:00:00.000Z',
			seriesStart: '2020-08-10T00:00:00.000Z',
			recurrence: 'yearly',
		};
		const plan = parseCalendarAiPlan(
			JSON.stringify({ operations: [{ action: 'update', uid: occurrence.uid, changes: { title: 'Birthday' } }] }),
			[occurrence],
			'default',
		);
		expect(plan.operations[0]).toMatchObject({
			action: 'update',
			event: {
				start: '2020-08-10T00:00:00.000Z',
				end: '2020-08-11T00:00:00.000Z',
			},
		});
	});
});
